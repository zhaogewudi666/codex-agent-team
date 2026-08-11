// Claude Code provider adapter.
//
// This module is a passive translation layer over the official Claude Code
// CLI. It never chooses a provider, model, operation, or fallback, never
// substitutes an alternative runner, never inherits ambient MCP configuration
// or environment, and never performs an integration action.
//
// Frozen contract: docs/contracts/provider-adapter.md
// Frozen result shape: schemas/worker-result.schema.json

import { spawn as spawnChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {performance} from "node:perf_hooks";

import {
  DEFAULT_CLI_PATH,
  isWriteOperation,
  PROTOCOL,
  PROVIDER_NAME
} from "./constants.mjs";
import { buildErrorPayload, providerError, REMEDIATION, safeToken } from "./errors.mjs";
import {
  buildAllowedTools,
  buildChildEnvironment,
  buildCliArguments,
  buildScopedAgents,
  buildTaskBriefing
} from "./invocation.mjs";
import { planSpawn } from "./request.mjs";
import { ClaudeSession } from "./session.mjs";
import {buildNativeContinuationCanaryPacket, captureDirectoryDigest, createNativeCanaryFixture, runNativeWriterCanary, verifyNativeWriterProof} from "../../shared/native-canary.mjs";
import {createWorktreeObserver} from "../../shared/worktree-observer.mjs";
import {computePacketDigest, resolvePacketRuntimeLimits, resolveTurnPolicy} from "../../contract/index.mjs";
import {claudeRepoMcpConfig, WORKER_REPO_MCP_NAME} from "../../repo-commands/provider-config.mjs";
import {inspectRouteEvidence} from "../../routing/index.mjs";

const VERSION_PROBE_TIMEOUT_MS = 15_000;
const VERSION_PATTERN = /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/;
const NATIVE_CANARY_MARKER = "CODEX_AGENT_TEAM_CLAUDE_OK";
const NATIVE_CONTINUATION_MARKER = "CODEX_AGENT_TEAM_CLAUDE_CONTINUATION_OK";
const ONE_SHOT_CONTINUATIONS = Object.freeze(["poll", "restart-with-handoff"]);
const PROVEN_CONTINUATIONS = Object.freeze([...ONE_SHOT_CONTINUATIONS, "send"]);
const ROUTE_CAPABILITIES = Object.freeze({
  operations: Object.freeze(["readonly", "worker", "ask", "review", "challenge"]),
  model_policy: "packet-exact",
  version_policy: "detected-no-exact-pin",
  repo_tools: Object.freeze(["search", "test", "lint", "build", "diff", "typecheck"]),
  claude_flags: Object.freeze({
    enabled: Object.freeze(["autocompact", "include-partial-messages", "forward-subagent-text", "prompt-suggestions=false"]),
    excluded: Object.freeze(["bare", "background", "json-schema", "ultrareview"])
  })
});

const routeCapabilities = (continuationProven = false) => Object.freeze({
  ...ROUTE_CAPABILITIES,
  continuations: continuationProven ? PROVEN_CONTINUATIONS : ONE_SHOT_CONTINUATIONS
});

const tick = () => new Promise((resolve) => setImmediate(resolve));
const defaultClock = Object.freeze({
  now: () => performance.now(),
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (timer) => clearTimeout(timer)
});

/**
 * A C0 or C1 control code other than tab, line feed, and carriage return.
 * The check is expressed over code points so the adapter source never has to
 * carry a raw control character.
 */
const isControlCode = (code) =>
  code !== 0x09 && code !== 0x0a && code !== 0x0d
    && (code <= 0x1f || (code >= 0x80 && code <= 0x9f));

const containsControlCode = (value) => {
  for (const character of value) {
    if (isControlCode(character.codePointAt(0))) return true;
  }
  return false;
};

/** Default launcher: the official binary, never through a shell. */
const defaultLaunchProcess = async ({ command, args, cwd, env, stdio }) =>
  spawnChildProcess(command, args, { cwd, env, stdio, shell: false, windowsHide: true });

export function createClaudeProvider(options = {}) {
  const launchProcess =
    typeof options.launchProcess === "function" ? options.launchProcess : defaultLaunchProcess;
  const cliPath =
    typeof options.cliPath === "string" && options.cliPath.length > 0 ? options.cliPath : DEFAULT_CLI_PATH;
  const baseEnvironment =
    options.env && typeof options.env === "object" ? options.env : process.env;
  const rawIdentity = options.identity && typeof options.identity === "object"
    ? options.identity
    : options.buildInfo && typeof options.buildInfo === "object"
      ? {
          plugin_version: options.buildInfo.version,
          build_commit: options.buildInfo.commit,
          facade_digest: options.buildInfo.digest
        }
      : options.identity;
  const nativeModel = typeof options.nativeModel === "string" && options.nativeModel.length > 0
    ? options.nativeModel
    : process.env.CODEX_AGENT_TEAM_CLAUDE_MODEL || null;
  const configuredNativeCanaryCwd = typeof options.nativeCanaryCwd === "string" && options.nativeCanaryCwd.length > 0
    ? options.nativeCanaryCwd
    : null;
  const nativeTimeoutSeconds = Math.min(Math.max(Number(options.nativeTimeoutSeconds || 180), 30), 1800);
  const killGraceMs = Math.min(Math.max(Number(options.killGraceMs ?? 1500), 1), 30_000);
  const worktreeObserverFactory = typeof options.worktreeObserverFactory === "function"
    ? options.worktreeObserverFactory
    : createWorktreeObserver;
  const clock = options.clock
    && typeof options.clock.now === "function"
    && typeof options.clock.setTimeout === "function"
    && typeof options.clock.clearTimeout === "function"
      ? options.clock
      : defaultClock;
  const routeAdmission = typeof options.admitRoute === "function" ? options.admitRoute : null;
  const onAvailabilitySignal = typeof options.onAvailabilitySignal === "function"
    ? options.onAvailabilitySignal
    : null;
  const nativeWriterCanary = typeof options.nativeWriterCanary === "function"
    ? options.nativeWriterCanary
    : runNativeWriterCanary;

  /** @type {Map<string, ClaudeSession>} */
  const sessions = new Map();
  /** Session identifiers whose retained state was released by close(). */
  const released = new Set();
  const routePackets = new Map();
  const availabilityReported = new Set();
  /** Set by the adapter-wide close() overload; it is never cleared. */
  let shuttingDown = false;

  let providerVersion = null;

  const routeFailure = (error, operation, method) => {
    const failure = providerError({
      errorClass: error?.kind === "configuration" ? "configuration" : "capability",
      operation,
      method,
      providerErrorCode: safeToken(error?.code) ?? "route_evidence_unavailable",
      safeParameterKeys: Array.isArray(error?.parameterKeys) ? error.parameterKeys : ["packet.dispatch"],
      remediation: typeof error?.remediation === "string" ? error.remediation : REMEDIATION.capability,
      message: typeof error?.message === "string" ? error.message : "The frozen route evidence could not be admitted."
    });
    if (error?.next_route && typeof error.next_route === "object") failure.next_route = structuredClone(error.next_route);
    return failure;
  };

  async function admitPacketRoute(packet, {operation, method, phase, quotaReserveOverride = null}) {
    const evidence = inspectRouteEvidence(packet);
    if (evidence.legacy) return {admitted: true, legacy: true};
    if (!evidence.complete) {
      throw routeFailure(Object.assign(new Error("Route evidence is partially bound; all three digests are required."), {
        kind: "configuration",
        code: "route_evidence_incomplete",
        parameterKeys: evidence.missing.map((key) => `packet.dispatch.${key}`)
      }), operation, method);
    }
    if (routeAdmission === null) {
      throw routeFailure(Object.assign(new Error("No live RoutingEngine can verify this route evidence."), {
        kind: "configuration",
        code: "route_evidence_unavailable"
      }), operation, method);
    }
    try {
      return await routeAdmission({packet, phase, quotaReserveOverride});
    } catch (error) {
      throw routeFailure(error, operation, method);
    }
  }

  function assertExpectedRouteIdentity(admission, {operation, model, providerVersion: observedProviderVersion}) {
    if (admission?.legacy === true) return;
    const expected = admission?.expected_identity;
    if (expected?.provider === PROVIDER_NAME
      && expected?.model === model
      && typeof expected?.provider_version === "string"
      && expected.provider_version === observedProviderVersion) return;
    throw providerError({
      errorClass: "stale_activation",
      operation,
      method: "spawn",
      providerErrorCode: "route_provider_version_mismatch",
      safeParameterKeys: ["packet.dispatch.route_decision_digest"],
      remediation: "Resolve a fresh route against the exact installed Claude Code identity before starting a new task.",
      message: "The installed Claude Code identity does not match the frozen route decision."
    });
  }

  async function reportAvailability(session, snapshot) {
    const failureReason = snapshot?.error?.failure_reason;
    if (onAvailabilitySignal === null || typeof failureReason !== "string" || availabilityReported.has(session.id)) return;
    availabilityReported.add(session.id);
    const packet = routePackets.get(session.id);
    try {
      await onAvailabilitySignal({
        kind: "provider_availability",
        provider: PROVIDER_NAME,
        model: session.attestation.model,
        failure_reason: failureReason,
        route_decision_digest: packet?.dispatch?.route_decision_digest ?? null
      });
    } catch {
      // Availability recording is cache-only evidence and cannot rewrite the failed session.
    }
  }

  const sessionError = ({ sessionId, method, errorClass, remediation, message }) =>
    providerError({
      errorClass,
      operation: sessions.get(sessionId)?.operation ?? null,
      method,
      providerErrorCode: null,
      safeParameterKeys: ["sessionId"],
      remediation,
      message
    });

  /** Resolves a provider-local session or throws the typed lookup failure. */
  const requireSession = (request, method) => {
    const sessionId = typeof request?.sessionId === "string"
      ? request.sessionId
      : typeof request?.session_id === "string"
        ? request.session_id
        : null;
    if (sessionId === null || sessionId.length === 0) {
      throw providerError({
        errorClass: "configuration",
        operation: null,
        method,
        providerErrorCode: null,
        safeParameterKeys: ["sessionId"],
        remediation: REMEDIATION.unknown_session,
        message: "A provider-local session identifier is required."
      });
    }
    const session = sessions.get(sessionId);
    if (session !== undefined) {
      return session;
    }
    if (released.has(sessionId)) {
      throw sessionError({
        sessionId,
        method,
        errorClass: "stale_activation",
        remediation: REMEDIATION.stale_session,
        message: "Retained state for this session was already released."
      });
    }
    throw sessionError({
      sessionId,
      method,
      errorClass: "configuration",
      remediation: REMEDIATION.unknown_session,
      message: "Unknown provider-local session identifier."
    });
  };

  async function health({ native = false, model, operation = "readonly" } = {}) {
    if (operation === "worker") {
      if (native !== true) {
        return {
          provider: PROVIDER_NAME,
          healthy: false,
          available: false,
          provider_version: providerVersion,
          protocol: PROTOCOL,
          inherited_mcp_count: 0,
          injected_mcp_servers: [WORKER_REPO_MCP_NAME],
          candidate_kind: "external-provider",
          capabilities: routeCapabilities(),
          health_evidence: {cli_probe: "not_requested", native_canary: "not_requested", continuation_canary: "not_requested", worker_canary: "failed", proven_operations: []},
          error: buildErrorPayload({
            errorClass: "configuration",
            operation: "worker",
            method: "health",
            providerErrorCode: "native_writer_operation_requires_native",
            safeParameterKeys: ["native", "operation"],
            remediation: "Call health with native=true and one exact model to run the provider-owned disposable writer canary.",
            message: "Native writer health requires native=true."
          })
        };
      }
      const readonly = await health({native: true, model, operation: "readonly"});
      readonly.health_evidence.worker_canary = "failed";
      if (readonly.healthy !== true || readonly.health_evidence.continuation_canary !== "passed") {
        readonly.healthy = false;
        return readonly;
      }
      const attestation = readonly.native_canary?.attestation;
      try {
        const writerProofInput = {
          provider: PROVIDER_NAME,
          model: attestation.model,
          providerVersion: readonly.provider_version,
          protocol: PROTOCOL,
          buildInfo: {
            version: attestation.plugin_version,
            commit: attestation.build_commit,
            digest: attestation.facade_digest
          },
          spawn,
          poll,
          send,
          close,
          cancel,
          timeoutSeconds: nativeTimeoutSeconds,
          clock
        };
        const candidateWriterProof = await nativeWriterCanary(writerProofInput);
        if (!verifyNativeWriterProof(candidateWriterProof, writerProofInput)) {
          throw Object.assign(new Error("The native writer canary returned an invalid proof."), {
            kind: "protocol", code: "native_writer_proof_invalid"
          });
        }
        const publicWriterProof = structuredClone(candidateWriterProof);
        if (!verifyNativeWriterProof(publicWriterProof, writerProofInput)) {
          throw Object.assign(new Error("The native writer proof changed during public projection."), {
            kind: "protocol", code: "native_writer_proof_invalid"
          });
        }
        readonly.writer_proof = Object.freeze(publicWriterProof);
        readonly.health_evidence.worker_canary = "passed";
        readonly.health_evidence.proven_operations = ["readonly", "worker"];
        return readonly;
      } catch (error) {
        readonly.healthy = false;
        delete readonly.writer_proof;
        readonly.writer_error = buildErrorPayload({
          errorClass: error?.kind === "path_boundary" ? "path_boundary" : "provider",
          operation: "worker",
          method: "health",
          providerErrorCode: safeToken(error?.code) ?? "native_writer_canary_failed",
          safeParameterKeys: ["nativeModel"],
          remediation: "Rerun the exact provider-owned disposable linked-worktree canary; do not route a writer from failed proof.",
          message: "The native Claude Code writer capability canary failed."
        });
        return readonly;
      }
    }
    if (operation !== "readonly") {
      return {
        provider: PROVIDER_NAME,
        healthy: false,
        available: false,
        provider_version: providerVersion,
        protocol: PROTOCOL,
        inherited_mcp_count: 0,
        injected_mcp_servers: [WORKER_REPO_MCP_NAME],
        candidate_kind: "external-provider",
        capabilities: routeCapabilities(),
        health_evidence: {cli_probe: "not_requested", native_canary: "not_requested", continuation_canary: "not_requested", proven_operations: []},
        error: buildErrorPayload({
          errorClass: "configuration", operation: null, method: "health",
          providerErrorCode: "native_health_operation_invalid",
          safeParameterKeys: ["operation"],
          remediation: "Use readonly or worker.",
          message: "Native health operation must be readonly or worker."
        })
      };
    }
    const result = {
      provider: PROVIDER_NAME,
      healthy: false,
      available: false,
      provider_version: null,
      protocol: PROTOCOL,
      inherited_mcp_count: 0,
      injected_mcp_servers: [WORKER_REPO_MCP_NAME],
      candidate_kind: "external-provider",
      capabilities: routeCapabilities(),
      health_evidence: {
        cli_probe: "failed",
        native_canary: native ? "failed" : "not_requested",
        continuation_canary: native ? "failed" : "not_requested",
        proven_operations: []
      },
      error: null
    };

    const unavailable = ({ errorClass, providerErrorCode, remediation, message }) => {
      result.error = buildErrorPayload({
        errorClass,
        operation: null,
        method: "health",
        providerErrorCode,
        safeParameterKeys: ["cliPath"],
        remediation,
        message
      });
      return result;
    };

    let child;
    try {
      child = await launchProcess({
        command: cliPath,
        args: ["--version"],
        cwd: process.cwd(),
        env: buildChildEnvironment(baseEnvironment),
        stdio: ["ignore", "pipe", "pipe"],
        shell: false
      });
    } catch (cause) {
      return unavailable({
        errorClass: "configuration",
        providerErrorCode: safeToken(cause?.code),
        remediation: REMEDIATION.cli_missing,
        message: "The official Claude Code CLI could not be launched."
      });
    }

    if (child === null || typeof child !== "object") {
      return unavailable({
        errorClass: "configuration",
        providerErrorCode: "no_child_process",
        remediation: REMEDIATION.cli_missing,
        message: "The official Claude Code CLI could not be launched."
      });
    }

    const outcome = await new Promise((resolveOutcome) => {
      let settled = false;
      let stdout = "";
      let timer = null;

      const finish = (value) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer !== null) {
          clock.clearTimeout(timer);
        }
        resolveOutcome(value);
      };

      child.stdout?.on?.("data", (chunk) => {
        stdout += typeof chunk === "string" ? chunk : String(chunk);
      });
      child.stdout?.on?.("error", () => {});
      child.stderr?.on?.("data", () => {});
      child.stderr?.on?.("error", () => {});

      child.on?.("error", (error) => finish({ kind: "error", code: safeToken(error?.code) }));
      child.on?.("exit", (code) => finish({ kind: "exit", code, stdout }));
      child.on?.("close", (code) => finish({ kind: "exit", code, stdout }));

      timer = clock.setTimeout(() => {
        try {
          child.kill?.("SIGKILL");
        } catch {
          // The probe is already gone.
        }
        finish({ kind: "timeout" });
      }, VERSION_PROBE_TIMEOUT_MS);
      timer.unref?.();
    });

    if (outcome.kind === "error") {
      return unavailable({
        errorClass: "configuration",
        providerErrorCode: outcome.code,
        remediation: REMEDIATION.cli_missing,
        message: "The official Claude Code CLI could not be launched."
      });
    }

    if (outcome.kind === "timeout") {
      return unavailable({
        errorClass: "timeout",
        providerErrorCode: "version_probe_timeout",
        remediation: REMEDIATION.version_probe,
        message: "The official Claude Code CLI version probe did not complete."
      });
    }

    if (outcome.code !== 0) {
      return unavailable({
        errorClass: "provider",
        providerErrorCode: typeof outcome.code === "number" ? `exit_${outcome.code}` : "exit_unknown",
        remediation: REMEDIATION.version_probe,
        message: "The official Claude Code CLI version probe failed."
      });
    }

    const match = VERSION_PATTERN.exec(outcome.stdout);
    if (match === null) {
      return unavailable({
        errorClass: "protocol",
        providerErrorCode: "unparsable_version",
        remediation: REMEDIATION.version_probe,
        message: "The official Claude Code CLI did not report a parsable version."
      });
    }

    providerVersion = match[1];
    result.available = true;
    result.provider_version = providerVersion;
    result.health_evidence.cli_probe = "passed";
    if (!native) {
      result.healthy = true;
      return result;
    }

    // Per-call model overrides the provider/env default for this canary only.
    const canaryModel = typeof model === "string" && model.trim().length > 0
      ? model.trim()
      : nativeModel;
    if (canaryModel === null) {
      return unavailable({
        errorClass: "configuration",
        providerErrorCode: "native_model_required",
        remediation: "Set CODEX_AGENT_TEAM_CLAUDE_MODEL to the exact Claude Code model used by the native release canary.",
        message: "Native Claude health requires an explicit exact model; no model is inferred."
      });
    }

    let started = null;
    let fixture = null;
    try {
      fixture = configuredNativeCanaryCwd === null ? await createNativeCanaryFixture("codex-agent-team-claude-") : null;
      const nativeCanaryCwd = fixture?.cwd || configuredNativeCanaryCwd;
      const configuredCanaryDigest = fixture === null ? await captureDirectoryDigest(nativeCanaryCwd) : null;
      const canaryUnchanged = async () => fixture
        ? fixture.verifyUnchanged()
        : (await captureDirectoryDigest(nativeCanaryCwd)) === configuredCanaryDigest;
      started = await spawn({
        operation: "readonly",
        packet: buildNativeContinuationCanaryPacket({
          provider: PROVIDER_NAME,
          model: canaryModel,
          cwd: nativeCanaryCwd,
          timeoutSeconds: nativeTimeoutSeconds,
          firstMarker: NATIVE_CANARY_MARKER,
          secondMarker: NATIVE_CONTINUATION_MARKER
        })
      });
      const deadline = clock.now() + nativeTimeoutSeconds * 1000;
      let snapshot = started;
      while (!snapshot.terminal && snapshot.turn?.state !== "awaiting_input" && clock.now() < deadline) {
        await new Promise((resolve) => clock.setTimeout(resolve, 25));
        snapshot = await poll({session_id: started.session_id});
      }
      if (!snapshot.terminal && snapshot.turn?.state !== "awaiting_input") {
        snapshot = await cancel({session_id: started.session_id});
      }
      result.native_canary = snapshot;
      const exactAttestation = snapshot.attestation?.provider === PROVIDER_NAME
        && snapshot.attestation?.provider_version === providerVersion
        && snapshot.attestation?.model === canaryModel
        && snapshot.attestation?.protocol === PROTOCOL
        && snapshot.attestation?.inherited_mcp_count === 0;
      if (snapshot.status !== "running"
        || snapshot.turn?.state !== "awaiting_input"
        || snapshot.response?.trim() !== NATIVE_CANARY_MARKER
        || !exactAttestation) {
        result.error = snapshot.error ?? buildErrorPayload({
          errorClass: snapshot.status === "cancelled" ? "timeout" : "provider",
          operation: "readonly",
          method: "health",
          providerErrorCode: "native_canary_failed",
          safeParameterKeys: ["nativeModel", "nativeCanaryCwd"],
          remediation: "Verify Claude Code authentication, the exact model, empty setting sources, packet-bound agents, and the strict empty-MCP stream-json session.",
          message: "The native Claude Code canary did not return the exact success marker."
        });
        return result;
      }
      if (!(await canaryUnchanged())) {
        result.error = buildErrorPayload({
          errorClass: "path_boundary",
          operation: "readonly",
          method: "health",
          providerErrorCode: "native_canary_mutated_fixture",
          safeParameterKeys: ["nativeCanaryCwd"],
          remediation: "Do not release until the native read-only provider leaves its temporary fixture unchanged.",
          message: "The native Claude Code canary modified its read-only fixture."
        });
        return result;
      }
      result.health_evidence.native_canary = "passed";
      result.health_evidence.proven_operations = ["readonly"];
      result.healthy = true;

      try {
        snapshot = await send({
          session_id: started.session_id,
          message: `Read no files. Reply with exactly ${NATIVE_CONTINUATION_MARKER}.`
        });
        while (!snapshot.terminal && snapshot.turn?.state !== "awaiting_input" && clock.now() < deadline) {
          await new Promise((resolve) => clock.setTimeout(resolve, 25));
          snapshot = await poll({session_id: started.session_id});
        }
        if (!snapshot.terminal && snapshot.turn?.state !== "awaiting_input") {
          snapshot = await cancel({session_id: started.session_id});
        }
        result.continuation_canary = snapshot;
        const unchanged = await canaryUnchanged();
        const sameSession = snapshot.session_id === result.native_canary.session_id;
        const exactContinuationAttestation = snapshot.attestation?.provider === PROVIDER_NAME
          && snapshot.attestation?.provider_version === providerVersion
          && snapshot.attestation?.model === canaryModel
          && snapshot.attestation?.protocol === PROTOCOL
          && snapshot.attestation?.inherited_mcp_count === 0;
        if (snapshot.status !== "running"
          || snapshot.turn?.state !== "awaiting_input"
          || snapshot.response?.trim() !== NATIVE_CONTINUATION_MARKER
          || !sameSession
          || !unchanged
          || !exactContinuationAttestation) {
          result.continuation_error = snapshot.error ?? buildErrorPayload({
            errorClass: unchanged ? "provider" : "path_boundary",
            operation: "readonly",
            method: "health",
            providerErrorCode: unchanged ? "native_continuation_canary_failed" : "native_canary_mutated_fixture",
            safeParameterKeys: ["nativeModel", "nativeCanaryCwd"],
            remediation: "Do not advertise send until the exact native model completes two read-only turns on one unchanged session.",
            message: "The native Claude Code continuation canary did not prove same-session send."
          });
          return result;
        }
        const finalSnapshot = await close({session_id: started.session_id});
        result.continuation_canary = finalSnapshot;
        const unchangedAfterClose = await canaryUnchanged();
        const finalIdentityExact = finalSnapshot.session_id === started.session_id
          && finalSnapshot.attestation?.provider === PROVIDER_NAME
          && finalSnapshot.attestation?.provider_version === providerVersion
          && finalSnapshot.attestation?.model === canaryModel
          && finalSnapshot.attestation?.protocol === PROTOCOL
          && finalSnapshot.attestation?.inherited_mcp_count === 0;
        const gracefullyClosed = finalSnapshot.status === "completed"
          && finalSnapshot.provider_status === "completed"
          && finalSnapshot.terminal === true
          && finalSnapshot.continuable === false
          && finalSnapshot.error === null
          && finalSnapshot.turn?.state === "final"
          && finalSnapshot.response?.trim() === NATIVE_CONTINUATION_MARKER;
        if (!gracefullyClosed || !finalIdentityExact || !unchangedAfterClose) {
          result.continuation_error = finalSnapshot.error ?? buildErrorPayload({
            errorClass: unchangedAfterClose ? "provider" : "path_boundary",
            operation: "readonly",
            method: "health",
            providerErrorCode: unchangedAfterClose ? "native_continuation_close_unproved" : "native_canary_mutated_fixture",
            safeParameterKeys: ["nativeModel", "nativeCanaryCwd"],
            remediation: "Do not advertise send until the exact native canary closes gracefully, proves process quiescence, and leaves its directory unchanged.",
            message: "The native Claude Code continuation canary did not close with proven quiescence."
          });
          return result;
        }
        result.health_evidence.continuation_canary = "passed";
        result.capabilities = routeCapabilities(true);
        result.continuation_proof = Object.freeze({
          provider: PROVIDER_NAME,
          provider_version: finalSnapshot.attestation.provider_version,
          model: finalSnapshot.attestation.model,
          protocol: finalSnapshot.attestation.protocol,
          same_session_send: true
        });
      } catch (error) {
        result.continuation_error = error?.payload ?? buildErrorPayload({
          errorClass: error?.class && typeof error.class === "string" ? error.class : "provider",
          operation: "readonly",
          method: "health",
          providerErrorCode: "native_continuation_canary_failed",
          safeParameterKeys: ["nativeModel", "nativeCanaryCwd"],
          remediation: "Do not advertise send until the exact native model completes two read-only turns on one unchanged session.",
          message: "The native Claude Code continuation canary failed."
        });
      }
      return result;
    } catch (error) {
      result.error = error?.payload ?? buildErrorPayload({
        errorClass: error?.class && typeof error.class === "string" ? error.class : "provider",
        operation: "readonly",
        method: "health",
        providerErrorCode: null,
        safeParameterKeys: ["nativeModel", "nativeCanaryCwd"],
        remediation: "Verify Claude Code authentication, the exact model, empty setting sources, packet-bound agents, and the strict empty-MCP stream-json session.",
        message: "The native Claude Code canary failed."
      });
      return result;
    } finally {
      if (started?.session_id && sessions.has(started.session_id)) {
        const session = sessions.get(started.session_id);
        if (!session.terminal) await session.cancel();
        session.release();
        sessions.delete(started.session_id);
        released.add(started.session_id);
      }
      await fixture?.cleanup().catch(() => {});
    }
  }

  async function ensureProviderVersion(operation, {fresh = false} = {}) {
    if (providerVersion !== null && !fresh) {
      return providerVersion;
    }

    const diagnostic = await health();
    if (
      diagnostic.healthy
      && typeof diagnostic.provider_version === "string"
      && diagnostic.provider_version.length > 0
    ) {
      return diagnostic.provider_version;
    }

    throw providerError({
      errorClass: typeof diagnostic.error?.class === "string" ? diagnostic.error.class : "protocol",
      operation,
      method: "spawn",
      providerErrorCode: safeToken(diagnostic.error?.provider_error_code) ?? "provider_version_unavailable",
      safeParameterKeys: ["cliPath"],
      remediation: typeof diagnostic.error?.remediation === "string"
        ? diagnostic.error.remediation
        : REMEDIATION.version_probe,
      message: "The official Claude Code CLI identity could not be established before starting the task."
    });
  }

  async function spawn(request) {
    if (shuttingDown) {
      throw providerError({
        errorClass: "capability",
        operation: typeof request?.operation === "string" ? request.operation : null,
        method: "spawn",
        providerErrorCode: "adapter_shutdown",
        safeParameterKeys: ["operation"],
        remediation: REMEDIATION.adapter_shutdown,
        message: "This provider adapter was shut down and no longer starts provider sessions."
      });
    }
    const plan = await planSpawn(request, { identity: rawIdentity });
    const admission = await admitPacketRoute(plan.packet, {
      operation: plan.operation,
      method: "spawn",
      phase: "spawn",
      quotaReserveOverride: request?.quotaReserveOverride ?? request?.quota_reserve_override ?? null
    });
    const turnPolicy = resolveTurnPolicy(plan.packet);
    const attestedProviderVersion = await ensureProviderVersion(plan.operation, {
      fresh: inspectRouteEvidence(plan.packet).complete
    });
    assertExpectedRouteIdentity(admission, {
      operation: plan.operation,
      model: plan.model,
      providerVersion: attestedProviderVersion
    });
    let observer = null;
    if (isWriteOperation(plan.operation)) {
      try {
        observer = worktreeObserverFactory({worktree: plan.worktree, ownedPaths: plan.ownedPaths});
        if (!observer || typeof observer.captureBaseline !== "function" || typeof observer.captureStableFinal !== "function") {
          throw Object.assign(new Error("Invalid worktree observer."), {code: "observation_unavailable"});
        }
        await observer.captureBaseline();
      } catch (cause) {
        throw providerError({
          errorClass: "configuration",
          operation: plan.operation,
          method: "spawn",
          providerErrorCode: safeToken(cause?.code) ?? "worktree_observation_failed",
          safeParameterKeys: ["packet.repository.worktree", "packet.ownership.owned_paths"],
          remediation: "Restore Git worktree observation before starting a packet-bound worker.",
          message: "The worker worktree baseline could not be captured."
        });
      }
    }

    const allowedTools = buildAllowedTools({
      operation: plan.operation,
      ownedPaths: plan.ownedPaths,
      cwd: plan.cwd
    });
    const agents = buildScopedAgents({
      operation: plan.operation,
      model: plan.model,
      allowedTools,
      packet: plan.packet,
      ownedPaths: plan.ownedPaths
      ,requiredAgentName: isWriteOperation(plan.operation) ? "bounded-worker" : "bounded-reader"
      ,maxTurns: turnPolicy.claude_subagent_max_turns
    });
    const args = buildCliArguments({
      model: plan.model,
      allowedTools,
      agents,
      mcpConfig: claudeRepoMcpConfig(plan.cwd, isWriteOperation(plan.operation))
    });
    const env = buildChildEnvironment(baseEnvironment);

    let child;
    try {
      child = await launchProcess({
        command: cliPath,
        args,
        cwd: plan.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false
      });
    } catch (cause) {
      throw providerError({
        errorClass: "configuration",
        operation: plan.operation,
        method: "spawn",
        providerErrorCode: safeToken(cause?.code),
        safeParameterKeys: ["cliPath"],
        remediation: REMEDIATION.cli_missing,
        message: "The official Claude Code CLI could not be launched."
      });
    }

    if (child === null || typeof child !== "object") {
      throw providerError({
        errorClass: "configuration",
        operation: plan.operation,
        method: "spawn",
        providerErrorCode: "no_child_process",
        safeParameterKeys: ["cliPath"],
        remediation: REMEDIATION.cli_missing,
        message: "The official Claude Code CLI could not be launched."
      });
    }

    const runtimeLimits = resolvePacketRuntimeLimits(plan.packet);
    const session = new ClaudeSession({
      id: `claude-${randomUUID()}`,
      operation: plan.operation,
      attestation: {
        plugin_version: plan.identity.plugin_version,
        build_commit: plan.identity.build_commit,
        facade_digest: plan.identity.facade_digest,
        provider: PROVIDER_NAME,
        provider_version: attestedProviderVersion,
        model: plan.model,
        operation: plan.operation,
        cwd: plan.cwd,
        worktree: isWriteOperation(plan.operation) ? plan.worktree : null,
        protocol: PROTOCOL,
        inherited_mcp_count: 0,
        injected_mcp_servers: [WORKER_REPO_MCP_NAME]
      },
      allowedTools,
      child,
      timeoutSeconds: plan.timeoutSeconds,
      worktree: plan.worktree,
      ownedPaths: plan.ownedPaths,
      requiredAgentName: isWriteOperation(plan.operation) ? "bounded-worker" : "bounded-reader",
      requiredMcpServerNames: [WORKER_REPO_MCP_NAME],
      killGraceMs,
      observer,
      packetDigest: computePacketDigest(plan.packet),
      continuation: plan.packet.budget?.continuation ?? "poll",
      maxWaitSeconds: runtimeLimits.max_wait_seconds,
      responseLimitBytes: runtimeLimits.response_bytes_max,
      turnPolicy,
      clock
    });

    sessions.set(session.id, session);
    routePackets.set(session.id, plan.packet);

    session.beginTurn(
      buildTaskBriefing(plan.packet, {
        operation: plan.operation,
        ownedPaths: plan.ownedPaths,
        worktree: isWriteOperation(plan.operation) ? plan.worktree : null
      })
    );

    // Let the launched process drain the delivered turn without waiting for
    // the first protocol event: spawn resolves in the "starting" state.
    await tick();
    await tick();

    return session.snapshot();
  }

  async function poll(request) {
    const session = requireSession(request, "poll");
    const afterRevision = request?.after_revision ?? request?.afterRevision ?? null;
    const waitSeconds = request?.wait_seconds ?? request?.waitSeconds ?? 0;
    const snapshot = await session.poll({
      afterRevision,
      waitMs: Math.max(0, Math.min(Number(waitSeconds) || 0, 30)) * 1000
    });
    await reportAvailability(session, snapshot);
    return snapshot;
  }

  /**
   * Delivers one further provider-native user turn.
   *
   * Validation order is fixed: resolve the session, reject a malformed or
   * oversized follow-up, reject a terminal session, reject a packet that never
   * requested send, reject an open turn, reject an unproven native
   * continuation, and re-check the immutable deadline. Only then is the next
   * turn opened, and the snapshot returns without waiting for the reply.
   */
  async function send(request) {
    if (shuttingDown) {
      throw providerError({
        errorClass: "capability",
        operation: null,
        method: "send",
        providerErrorCode: "adapter_shutdown",
        safeParameterKeys: ["sessionId"],
        remediation: REMEDIATION.adapter_shutdown,
        message: "This provider adapter is shutting down and accepts no further turns."
      });
    }
    const session = requireSession(request, "send");
    const refuse = ({errorClass, providerErrorCode, remediation, message}) =>
      providerError({
        errorClass,
        operation: session.operation,
        method: "send",
        providerErrorCode,
        safeParameterKeys: ["sessionId", "message"],
        remediation,
        message
      });

    const message = typeof request?.message === "string" ? request.message : null;
    if (message === null || message.trim().length === 0 || containsControlCode(message)) {
      throw refuse({
        errorClass: "configuration",
        providerErrorCode: "message_invalid",
        remediation: REMEDIATION.followup_message,
        message: "The follow-up message is empty, blank, or carries a forbidden control code."
      });
    }
    if (Buffer.byteLength(message, "utf8") > session.turnPolicy.followup_message_bytes_max) {
      throw refuse({
        errorClass: "configuration",
        providerErrorCode: "message_too_large",
        remediation: REMEDIATION.followup_too_large,
        message: "The follow-up message exceeds the bounded in-session input limit."
      });
    }
    if (session.terminal) {
      throw refuse({
        errorClass: "capability",
        providerErrorCode: "terminal_session",
        remediation: REMEDIATION.not_continuable,
        message: "A terminal session cannot accept another turn."
      });
    }
    if (!session.turnPolicy.allow_same_session_send) {
      throw refuse({
        errorClass: "capability",
        providerErrorCode: "continuation_not_requested",
        remediation: REMEDIATION.continuation_not_requested,
        message: "The frozen task packet did not request same-session continuation."
      });
    }
    if (session.turnState !== "awaiting_input") {
      throw refuse({
        errorClass: "capability",
        providerErrorCode: "turn_in_flight",
        remediation: REMEDIATION.turn_in_flight,
        message: "A turn is already active in this session."
      });
    }
    if (!session.nativeContinuationProven) {
      throw refuse({
        errorClass: "capability",
        providerErrorCode: "continuation_unavailable",
        remediation: REMEDIATION.continuation_unavailable,
        message: "This session has no proven native continuation capability."
      });
    }
    if (session.enforceDeadline()) {
      throw refuse({
        errorClass: "capability",
        providerErrorCode: "terminal_session",
        remediation: REMEDIATION.not_continuable,
        message: "The immutable session deadline expired before this turn could start."
      });
    }

    await admitPacketRoute(routePackets.get(session.id), {
      operation: session.operation,
      method: "send",
      phase: "send",
      quotaReserveOverride: request?.quotaReserveOverride ?? request?.quota_reserve_override ?? null
    });

    if (!session.beginTurn(message)) return session.poll();
    return session.snapshot();
  }

  async function cancel(request) {
    const session = requireSession(request, "cancel");
    await session.cancel();
    const snapshot = session.snapshot();
    await reportAvailability(session, snapshot);
    return snapshot;
  }

  /**
   * close() is the adapter-wide shutdown path; close({session_id}) releases one
   * session and may gracefully conclude it from an idle turn boundary.
   */
  async function close(request = null) {
    if (request === null) {
      shuttingDown = true;
      let firstFailure = null;
      for (const session of [...sessions.values()]) {
          try {
            if (!session.terminal) await session.shutdown();
            await reportAvailability(session, session.snapshot());
        } catch (error) {
          firstFailure ??= error;
        } finally {
          try {
            session.release();
          } catch (error) {
            firstFailure ??= error;
          }
          sessions.delete(session.id);
          routePackets.delete(session.id);
          availabilityReported.delete(session.id);
          released.add(session.id);
        }
      }
      if (firstFailure !== null) throw firstFailure;
      return {closed: true};
    }
    const session = requireSession(request, "close");
    if (!session.terminal) {
      if (!session.turnPolicy.allow_same_session_send) {
        throw providerError({
          errorClass: "capability",
          operation: session.operation,
          method: "close",
          providerErrorCode: null,
          safeParameterKeys: ["sessionId"],
          remediation: REMEDIATION.close_not_terminal,
          message: "Retained state may only be released after the provider child reaches a terminal state."
        });
      }
      if (session.turnState !== "awaiting_input") {
        throw providerError({
          errorClass: "capability",
          operation: session.operation,
          method: "close",
          providerErrorCode: "session_busy",
          safeParameterKeys: ["sessionId"],
          remediation: REMEDIATION.session_busy,
          message: "A graceful close was requested while the session was still working."
        });
      }
      await session.closeGracefully();
    }
    await session.poll();
    const snapshot = session.snapshot();
    await reportAvailability(session, snapshot);
    session.release();
    sessions.delete(session.id);
    routePackets.delete(session.id);
    availabilityReported.delete(session.id);
    released.add(session.id);
    return snapshot;
  }

  async function list() {
    return {sessions: await Promise.all([...sessions.values()].map((session) => session.poll()))};
  }

  return Object.freeze({ cancel, close, health, list, poll, send, spawn });
}
