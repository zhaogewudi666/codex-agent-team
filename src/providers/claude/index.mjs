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

import {
  DEFAULT_CLI_PATH,
  isWriteOperation,
  PROTOCOL,
  PROVIDER_NAME,
  UNKNOWN_PROVIDER_VERSION
} from "./constants.mjs";
import { buildErrorPayload, providerError, REMEDIATION, safeToken } from "./errors.mjs";
import {
  buildAllowedTools,
  buildChildEnvironment,
  buildCliArguments,
  buildTaskBriefing
} from "./invocation.mjs";
import { planSpawn } from "./request.mjs";
import { ClaudeSession } from "./session.mjs";

const VERSION_PROBE_TIMEOUT_MS = 15_000;
const VERSION_PATTERN = /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/;

const tick = () => new Promise((resolve) => setImmediate(resolve));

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
  const rawIdentity = options.identity;

  /** @type {Map<string, ClaudeSession>} */
  const sessions = new Map();
  /** Session identifiers whose retained state was released by close(). */
  const released = new Set();

  let providerVersion = null;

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
    const sessionId = typeof request?.sessionId === "string" ? request.sessionId : null;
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

  async function health() {
    const result = {
      provider: PROVIDER_NAME,
      available: false,
      provider_version: null,
      protocol: PROTOCOL,
      inherited_mcp_count: 0,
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
          clearTimeout(timer);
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

      timer = setTimeout(() => {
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
    return result;
  }

  async function spawn(request) {
    const plan = await planSpawn(request, { identity: rawIdentity });

    const allowedTools = buildAllowedTools({ operation: plan.operation, ownedPaths: plan.ownedPaths });
    const args = buildCliArguments({ model: plan.model, allowedTools });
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

    const session = new ClaudeSession({
      id: `claude-${randomUUID()}`,
      operation: plan.operation,
      attestation: {
        plugin_version: plan.identity.plugin_version,
        build_commit: plan.identity.build_commit,
        facade_digest: plan.identity.facade_digest,
        provider: PROVIDER_NAME,
        provider_version: providerVersion ?? UNKNOWN_PROVIDER_VERSION,
        model: plan.model,
        operation: plan.operation,
        cwd: plan.cwd,
        worktree: isWriteOperation(plan.operation) ? plan.worktree : null,
        protocol: PROTOCOL,
        inherited_mcp_count: 0
      },
      allowedTools,
      child,
      timeoutSeconds: plan.timeoutSeconds
    });

    sessions.set(session.id, session);

    session.sendUserMessage(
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
    return requireSession(request, "poll").snapshot();
  }

  async function send(request) {
    const session = requireSession(request, "send");
    // This release never advertises continuation, so send is always refused
    // rather than silently dropped: terminal state and continuation capability
    // must never contradict each other.
    throw providerError({
      errorClass: "capability",
      operation: session.operation,
      method: "send",
      providerErrorCode: session.terminal ? "terminal_session" : "not_continuable",
      safeParameterKeys: ["sessionId", "message"],
      remediation: REMEDIATION.not_continuable,
      message: "This session does not advertise continuation."
    });
  }

  async function cancel(request) {
    const session = requireSession(request, "cancel");
    session.cancel();
    return session.snapshot();
  }

  async function close(request) {
    const session = requireSession(request, "close");
    if (!session.terminal) {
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
    session.release();
    const snapshot = session.snapshot();
    sessions.delete(session.id);
    released.add(session.id);
    return snapshot;
  }

  async function list() {
    return [...sessions.values()].map((session) => session.snapshot());
  }

  return Object.freeze({ cancel, close, health, list, poll, send, spawn });
}
