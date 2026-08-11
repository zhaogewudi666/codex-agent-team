#!/usr/bin/env node

import {readFileSync, realpathSync} from "node:fs";
import {execFile} from "node:child_process";
import { createInterface } from "node:readline";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";
import {loadBuildInfo} from "../shared/build-info.mjs";
import {buildWorkerPacket, CONTRACT_CAPABILITIES, inspectTaskPacket} from "../contract/index.mjs";
import {summarizeMcpValue} from "../contract/result.mjs";
import {defaultRepoCommandRunner} from "../repo-commands/index.mjs";
import {computeRoutingDigest, createRoutingEngine} from "../routing/index.mjs";
import {IDENTITY_CONSTRAINTS_SCHEMA, normalizeIdentityConstraints} from "../routing/identity-constraints.mjs";
import {createModelDiscoveryAdapters} from "../routing/model-catalog.mjs";
import {createQuotaTelemetryAdapters} from "../routing/quota-adapters.mjs";
import {verifyNativeWriterProof} from "../shared/native-canary.mjs";
import {createProductionUpdateComposition, readCheckOnlyUpdateStatus} from "../updates/cli-runtime.mjs";

const PROTOCOL_VERSION = "2025-03-26";
const SERVER_NAME = "codex-agent-team";
const TASK_PACKET_SCHEMA = JSON.parse(readFileSync(new URL("../../schemas/task-packet.schema.json", import.meta.url), "utf8"));
const execFileAsync = promisify(execFile);
const ROUTING_PROOF_FRESHNESS_MS = 15 * 60_000;
const ROUTING_CACHE_LIMIT = 64;
const GROK_MODELS_MAX_BYTES = 64 * 1024;
const SAFE_PROBE_ENV = Object.freeze(["HOME", "LANG", "LC_ALL", "LC_CTYPE", "PATH", "SHELL", "TMP", "TEMP", "TMPDIR"]);

const inputSchema = (properties, required = []) => ({
  type: "object",
  additionalProperties: false,
  properties,
  required
});
const taskProperties = {
  packet: {...TASK_PACKET_SCHEMA, description: "A frozen task packet conforming to schemas/task-packet.schema.json."}
};
const quotaReserveOverrideSchema = {
  type: "object",
  additionalProperties: false,
  required: ["provider", "bucket", "invocation_id", "override_id"],
  properties: {
    provider: {enum: ["claude-code", "grok-build"]},
    bucket: {type: "string", minLength: 1, maxLength: 128},
    invocation_id: {type: "string", minLength: 1, maxLength: 128},
    override_id: {type: "string", minLength: 1, maxLength: 128}
  }
};
const routedTaskProperties = {
  ...taskProperties,
  quota_reserve_override: quotaReserveOverrideSchema
};
const workerProperties = {
  ...routedTaskProperties,
  confirm_write_scope: {const: true}
};
const sessionProperties = {session_id: {type: "string", minLength: 1}};
const repoCwd = {cwd: {type: "string", minLength: 1, description: "Exact absolute canonical Git repository root."}};
const boundedStrings = {type: "array", maxItems: 64, items: {type: "string", maxLength: 512}};
const followupMessage = {type: "string", minLength: 1, maxLength: 16 * 1024};
const providerNameSchema = {enum: ["claude-code", "grok-build"]};
const taskFactsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["invocation_id", "task_id", "task_class", "task_level", "operation", "objective", "quality_floor"],
  properties: {
    invocation_id: {type: "string", minLength: 1, maxLength: 128, description: "Stable top-level Team invocation id; never a per-lane packet task id."},
    task_id: {type: "string", minLength: 1, maxLength: 128},
    task_class: {type: "string", minLength: 1, maxLength: 128},
    task_level: {enum: ["L0", "L1", "L2", "L3", "L4"]},
    operation: {enum: ["readonly", "worker", "ask", "review", "challenge", "x-search"]},
    objective: {type: "string", minLength: 1, maxLength: 16384},
    quality_floor: {enum: ["fast", "balanced", "frontier"]},
    required_capabilities: {type: "array", maxItems: 32, items: {type: "string", minLength: 1, maxLength: 128}},
    context_tokens: {type: "integer", minimum: 0, maximum: 10000000},
    material: {type: "boolean"},
    identity_constraints: IDENTITY_CONSTRAINTS_SCHEMA,
    quota_buckets: {
      type: "array",
      maxItems: 128,
      items: {type: "object", additionalProperties: false, required: ["provider", "bucket"], properties: {provider: providerNameSchema, bucket: {type: "string", minLength: 1, maxLength: 128}}}
    },
    user_quota_override: {
      type: "object",
      additionalProperties: false,
      required: ["provider", "bucket", "invocation_id", "override_id"],
      properties: {
        provider: providerNameSchema,
        bucket: {type: "string", minLength: 1, maxLength: 128},
        invocation_id: {type: "string", minLength: 1, maxLength: 128},
        override_id: {type: "string", minLength: 1, maxLength: 128}
      }
    }
  }
};

export const TOOL_DEFINITIONS = [
  {name: "agent_team_health", description: "Report the exact active build and provider health.", inputSchema: inputSchema({
    native: {type: "boolean"},
    operation: {
      enum: ["readonly", "worker"],
      description: "Exact provider-owned native canary operation. worker is valid only with native=true and never writes a caller repository."
    },
    claude_model: {
      type: "string",
      minLength: 1,
      description: "Exact Claude model for the native Claude canary only. Valid only with native=true; never becomes a routing default."
    },
    grok_model: {
      type: "string",
      minLength: 1,
      description: "Exact Grok model for the native Grok canary only. Valid only with native=true; never becomes routing proof unless the canary attests it."
    }
  })},
  {name: "agent_team_route", description: "Resolve one read-only bounded route decision from current evidence. It does not start providers, schedule work, or create an aggregate run.", inputSchema: inputSchema({
    task_facts: taskFactsSchema
  }, ["task_facts"])},
  {name: "agent_team_record_route_outcome", description: "Record one bounded material route outcome in the in-memory derived routing cache. It does not start providers, schedule work, or create a run.", inputSchema: inputSchema({
    route_decision_digest: {type: "string", pattern: "^[0-9a-f]{64}$"},
    accepted: {type: "boolean"},
    material: {type: "boolean"},
    quality: {type: ["number", "null"], minimum: 0, maximum: 1},
    ttvr_ms: {type: ["integer", "null"], minimum: 0, maximum: 86400000},
    cost_units: {type: ["number", "null"], minimum: 0, maximum: 1000000}
  }, ["route_decision_digest", "accepted", "material"])},
  {name: "agent_team_validate_packet", description: "Validate and digest a frozen task packet without starting a provider.", inputSchema: inputSchema(taskProperties, ["packet"])},
  {name: "claude_spawn_readonly", description: "Start an isolated read-only Claude Code task.", inputSchema: inputSchema(routedTaskProperties, ["packet"])},
  {name: "claude_spawn_worker", description: "Start Claude Code inside an explicitly confirmed linked worktree.", inputSchema: inputSchema(workerProperties, ["packet", "confirm_write_scope"])},
  {name: "claude_ask", description: "Ask Claude for an independent read-only answer.", inputSchema: inputSchema(routedTaskProperties, ["packet"])},
  {name: "claude_review", description: "Ask Claude to review a bounded artifact or plan.", inputSchema: inputSchema(routedTaskProperties, ["packet"])},
  {name: "claude_challenge", description: "Ask Claude to challenge a bounded claim.", inputSchema: inputSchema(routedTaskProperties, ["packet"])},
  {name: "claude_poll", description: "Poll a Claude Code session. With after_revision, return compact incremental events since that revision; without after_revision, retrieve the retained full response snapshot. Optionally wait for a later revision.", inputSchema: inputSchema({...sessionProperties, after_revision: {type: "integer", minimum: 0, description: "Cursor for compact incremental events since this revision. Omit to retrieve the retained full response."}, wait_seconds: {type: "number", minimum: 0, maximum: 30}}, ["session_id"])},
  {name: "claude_send", description: "Send one bounded follow-up turn at a proven same-session native turn boundary.", inputSchema: inputSchema({...sessionProperties, message: followupMessage, quota_reserve_override: quotaReserveOverrideSchema}, ["session_id", "message"])},
  {name: "claude_cancel", description: "Cancel a Claude Code session.", inputSchema: inputSchema(sessionProperties, ["session_id"])},
  {name: "claude_close", description: "Gracefully close an awaiting_input collaborative Claude Code session, or release a terminal session.", inputSchema: inputSchema(sessionProperties, ["session_id"])},
  {name: "grok_spawn_readonly", description: "Start an isolated read-only Grok Build ACP task.", inputSchema: inputSchema(routedTaskProperties, ["packet"])},
  {name: "grok_spawn_worker", description: "Start Grok Build ACP inside an explicitly confirmed linked worktree.", inputSchema: inputSchema(workerProperties, ["packet", "confirm_write_scope"])},
  {name: "grok_ask", description: "Ask Grok for an independent read-only answer.", inputSchema: inputSchema(routedTaskProperties, ["packet"])},
  {name: "grok_review", description: "Ask Grok to review a bounded artifact or plan.", inputSchema: inputSchema(routedTaskProperties, ["packet"])},
  {name: "grok_challenge", description: "Ask Grok to challenge a bounded claim.", inputSchema: inputSchema(routedTaskProperties, ["packet"])},
  {name: "grok_search_x", description: "Use Grok native X search and verify public status timestamps.", inputSchema: inputSchema({...routedTaskProperties, timezone: {type: "string"}, max_results: {type: "integer"}}, ["packet"])},
  {name: "grok_poll", description: "Poll a Grok Build ACP session. With after_revision, return compact incremental events since that revision; without after_revision, retrieve the retained full response snapshot. Optionally wait for a later revision.", inputSchema: inputSchema({...sessionProperties, after_revision: {type: "integer", minimum: 0, description: "Cursor for compact incremental events since this revision. Omit to retrieve the retained full response."}, wait_seconds: {type: "number", minimum: 0, maximum: 30}}, ["session_id"])},
  {name: "grok_send", description: "Send one bounded follow-up turn at a proven same-session native turn boundary.", inputSchema: inputSchema({...sessionProperties, message: followupMessage, quota_reserve_override: quotaReserveOverrideSchema}, ["session_id", "message"])},
  {name: "grok_cancel", description: "Cancel a Grok Build ACP session.", inputSchema: inputSchema(sessionProperties, ["session_id"])},
  {name: "grok_close", description: "Gracefully close an awaiting_input collaborative Grok Build ACP session, or release a terminal session.", inputSchema: inputSchema(sessionProperties, ["session_id"])},
  {name: "repo.search", description: "Search one exact repository root through bounded ripgrep argv without a shell.", inputSchema: inputSchema({...repoCwd, query: {type: "string", minLength: 1, maxLength: 4096}, globs: {...boundedStrings, maxItems: 32}, max_results: {type: "integer", minimum: 1, maximum: 2000}}, ["cwd", "query"])},
  {name: "repo.test", description: "Run the repository-declared test script through a fixed package-manager argv.", inputSchema: inputSchema({...repoCwd, args: boundedStrings}, ["cwd"])},
  {name: "repo.lint", description: "Run the repository-declared lint script through a fixed package-manager argv.", inputSchema: inputSchema({...repoCwd, args: boundedStrings}, ["cwd"])},
  {name: "repo.build", description: "Run the repository-declared build script through a fixed package-manager argv.", inputSchema: inputSchema({...repoCwd, args: boundedStrings}, ["cwd"])},
  {name: "repo.diff", description: "Read a bounded Git diff from one exact repository root without a shell.", inputSchema: inputSchema({...repoCwd, base_ref: {type: "string", minLength: 1, maxLength: 256}, paths: boundedStrings}, ["cwd"])},
  {name: "repo.typecheck", description: "Run the repository-declared typecheck script through a fixed package-manager argv.", inputSchema: inputSchema({...repoCwd, args: boundedStrings}, ["cwd"])}
];

const secretPattern = /(authorization|api[-_ ]?key|client[-_ ]?secret|access[-_ ]?token|refresh[-_ ]?token|password|cookie|token)(\s*["']?\s*[:=]\s*["']?)[^\s,"';}]+/gi;
const sanitizeText = (value) => String(value ?? "").replace(secretPattern, "$1$2[REDACTED]").slice(0, 8000);

function sanitizeError(error) {
  const payload = error?.payload && typeof error.payload === "object" ? error.payload : {};
  const providerCode = Number.isInteger(error?.code)
    ? error.code
    : typeof error?.code === "string"
      ? sanitizeText(error.code)
    : typeof payload.provider_error_code === "string"
      ? sanitizeText(payload.provider_error_code)
      : null;
  const parameterKeys = Array.isArray(error?.parameterKeys)
    ? error.parameterKeys
    : Array.isArray(payload.safe_parameter_keys)
      ? payload.safe_parameter_keys
      : [];
  const nextRoute = error?.next_route
    && typeof error.next_route.provider === "string"
    && typeof error.next_route.model === "string"
      ? {
          provider: sanitizeText(error.next_route.provider).slice(0, 128),
          model: sanitizeText(error.next_route.model).slice(0, 256)
        }
      : null;
  return {
    kind: sanitizeText(error?.kind || error?.class || payload.class || "provider"),
    message: sanitizeText(error?.message || payload.message || error || "Unknown provider failure"),
    code: providerCode,
    method: error?.method || payload.method ? sanitizeText(error?.method || payload.method) : null,
    parameter_keys: parameterKeys.map(sanitizeText).slice(0, 40),
    remediation: error?.remediation || payload.remediation
      ? sanitizeText(error?.remediation || payload.remediation)
      : null,
    ...(nextRoute === null ? {} : {next_route: nextRoute})
  };
}

const textResult = (value, isError = false) => ({
  content: [{type: "text", text: JSON.stringify(summarizeMcpValue(value), null, 2)}],
  ...(isError ? {isError: true} : {})
});

const forbiddenFollowupControl = (value) => {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code !== 0x09 && code !== 0x0a && code !== 0x0d
      && (code <= 0x1f || (code >= 0x80 && code <= 0x9f))) return true;
  }
  return false;
};

function validateFollowupMessage(message) {
  if (typeof message !== "string" || message.trim().length === 0 || forbiddenFollowupControl(message)) {
    throw Object.assign(new Error("message must be non-empty and contain no forbidden control codes."), {
      kind: "configuration",
      code: "message_invalid",
      parameterKeys: ["message"]
    });
  }
  if (Buffer.byteLength(message, "utf8") > 16 * 1024) {
    throw Object.assign(new Error("message exceeds the 16384-byte follow-up limit."), {
      kind: "configuration",
      code: "message_too_large",
      parameterKeys: ["message"]
    });
  }
  return message;
}

const boundedCandidate = (value) => typeof value === "string"
  && value.trim().length > 0
  && value.trim().length <= 256
  && !forbiddenFollowupControl(value)
  ? value.trim()
  : null;

const boundedProviderVersion = (value) => typeof value === "string" && value.trim().length > 0 && value.trim().length <= 128
  ? value.trim()
  : null;

async function defaultGrokModelsText({env = process.env} = {}) {
  const childEnv = {};
  for (const key of SAFE_PROBE_ENV) if (typeof env?.[key] === "string") childEnv[key] = env[key];
  const binary = boundedCandidate(env?.CODEX_AGENT_TEAM_GROK_BUILD_EXECUTABLE)
    ?? boundedCandidate(env?.CODEX_AGENT_TEAM_GROK_BIN)
    ?? "grok";
  const result = await execFileAsync(binary, ["models"], {
    env: childEnv,
    shell: false,
    windowsHide: true,
    timeout: 15_000,
    maxBuffer: GROK_MODELS_MAX_BYTES
  });
  return String(result.stdout ?? "").slice(0, GROK_MODELS_MAX_BYTES);
}

function resolvedGrokBinary(env, exactExecutable = null) {
  if (typeof exactExecutable === "string" && exactExecutable.length > 0) return exactExecutable;
  return boundedCandidate(env?.CODEX_AGENT_TEAM_GROK_BIN) ?? "grok";
}

export function createServerOwnedRoutingSuppliers({
  clock = {now: Date.now},
  env = process.env,
  grokModelsText = (context) => defaultGrokModelsText({...context, env}),
  freshnessMs = ROUTING_PROOF_FRESHNESS_MS
} = {}) {
  const maximumFreshness = Math.min(Math.max(Number(freshnessMs) || ROUTING_PROOF_FRESHNESS_MS, 1), 60 * 60_000);
  const candidates = new Map();
  const proofs = new Map();
  const telemetry = new Map();

  const trimMap = (map, maximum = ROUTING_CACHE_LIMIT) => {
    while (map.size > maximum) map.delete(map.keys().next().value);
  };
  const addCandidate = (provider, value) => {
    if (provider !== "claude-code" && provider !== "grok-build") return false;
    const candidate = boundedCandidate(value);
    if (candidate === null) return false;
    const key = `${provider}\0${candidate}`;
    candidates.delete(key);
    candidates.set(key, {provider, candidate});
    trimMap(candidates);
    return true;
  };
  addCandidate("claude-code", env?.CODEX_AGENT_TEAM_CLAUDE_MODEL);
  addCandidate("grok-build", env?.CODEX_AGENT_TEAM_GROK_MODEL);

  const freshProof = (provider, candidate) => {
    const proof = proofs.get(`${provider}\0${candidate}`);
    const age = proof ? clock.now() - proof.observed_at : Number.POSITIVE_INFINITY;
    return proof && age >= 0 && age <= maximumFreshness ? proof : null;
  };
  const recordNativeHealth = (provider, health, {candidate = null, buildInfo = null} = {}) => {
    const attestation = health?.native_canary?.attestation;
    const requestedCandidate = boundedCandidate(candidate);
    const knownCandidates = [...candidates.values()].filter((entry) => entry.provider === provider);
    const exactCandidate = requestedCandidate ?? (knownCandidates.length === 1 ? knownCandidates[0].candidate : null);
    if (exactCandidate === null) return false;
    addCandidate(provider, exactCandidate);
    const key = `${provider}\0${exactCandidate}`;
    const previousProof = freshProof(provider, exactCandidate);
    proofs.delete(key);
    const providerVersion = boundedProviderVersion(health?.provider_version);
    const exactModel = boundedCandidate(attestation?.model);
    const protocol = boundedCandidate(health?.protocol);
    const exact = health?.healthy === true
      && health?.provider === provider
      && health?.health_evidence?.native_canary === "passed"
      && attestation?.provider === provider
      && providerVersion !== null
      && attestation?.provider_version === providerVersion
      && exactModel !== null
      && protocol !== null
      && attestation?.protocol === protocol;
    if (!exact) return false;
    const hasExplicitOperations = Array.isArray(health?.health_evidence?.proven_operations);
    const reportedOperations = (hasExplicitOperations
      ? health.health_evidence.proven_operations
      : ["readonly"])
      .filter((value) => typeof value === "string" && value.length > 0)
      .slice(0, 16);
    const workerCanary = health?.health_evidence?.worker_canary;
    const hasWriterProof = Object.hasOwn(health ?? {}, "writer_proof");
    const exactWriterClaim = workerCanary === "passed"
      && JSON.stringify(reportedOperations) === JSON.stringify(["readonly", "worker"])
      && hasWriterProof;
    const writerArtifactsReported = workerCanary === "passed"
      || reportedOperations.includes("worker")
      || hasWriterProof;
    if (writerArtifactsReported && !exactWriterClaim) return false;
    const buildIdentityComplete = [buildInfo?.version, buildInfo?.commit, buildInfo?.digest]
      .every((value) => typeof value === "string" && value.length > 0);
    const attestedBuildExact = buildIdentityComplete
      && [attestation?.plugin_version, attestation?.build_commit, attestation?.facade_digest]
        .every((value) => typeof value === "string" && value.length > 0)
      && attestation.plugin_version === buildInfo.version
      && attestation.build_commit === buildInfo.commit
      && attestation.facade_digest === buildInfo.digest;
    const writerExact = exactWriterClaim && attestedBuildExact && verifyNativeWriterProof(health.writer_proof, {
      provider,
      model: exactModel,
      providerVersion,
      protocol,
      buildInfo
    });
    if (exactWriterClaim && !writerExact) return false;
    const buildIdentityDigest = buildIdentityComplete
      ? computeRoutingDigest("worker-build-identity", {
          version: buildInfo.version,
          commit: buildInfo.commit,
          digest: buildInfo.digest
        })
      : null;
    const now = clock.now();
    const previousWorkerProof = previousProof?.worker_proof;
    const ordinaryReadonlyRefresh = hasExplicitOperations
      && JSON.stringify(reportedOperations) === JSON.stringify(["readonly"])
      && !hasWriterProof
      && (workerCanary === undefined || workerCanary === "not_requested");
    const preserveWriterProof = ordinaryReadonlyRefresh
      && attestedBuildExact
      && previousProof?.exact_model === exactModel
      && previousProof?.provider_version === providerVersion
      && previousProof?.protocol === protocol
      && previousWorkerProof?.provider === provider
      && previousWorkerProof?.model === exactModel
      && previousWorkerProof?.provider_version === providerVersion
      && previousWorkerProof?.build_identity_digest === buildIdentityDigest
      && Date.parse(previousWorkerProof?.observed_at ?? "") <= now
      && Date.parse(previousWorkerProof?.expires_at ?? "") > now
      && Date.parse(previousWorkerProof.expires_at) - Date.parse(previousWorkerProof.observed_at) <= maximumFreshness;
    const operations = writerExact || preserveWriterProof ? ["readonly", "worker"] : ["readonly"];
    const workerProof = writerExact ? Object.freeze({
      proof_digest: health.writer_proof.proof_digest,
      provider,
      model: exactModel,
      provider_version: providerVersion,
      observed_at: new Date(now).toISOString(),
      expires_at: new Date(now + maximumFreshness).toISOString(),
      build_identity_digest: buildIdentityDigest
    }) : preserveWriterProof ? previousWorkerProof : null;
    const proof = Object.freeze({
      provider,
      discovery_id: exactCandidate,
      exact_model: exactModel,
      status: "verified",
      tier: "balanced",
      capabilities: ["code", "review", "challenge", ...(operations.includes("x-search") ? ["x-search"] : [])],
      operations,
      context_window: 1,
      entitled: true,
      healthy: true,
      native_proof: true,
      provider_version: providerVersion,
      quota_bucket: "default",
      source: "server-native-health",
      observed_at: now,
      protocol,
      worker_proof: workerProof
    });
    proofs.set(key, proof);
    trimMap(proofs);
    return true;
  };
  const candidateEntry = ({provider, candidate}) => {
    const proof = freshProof(provider, candidate);
    return proof === null
      ? {
          discovery_id: candidate,
          exact_model: null,
          status: "candidate",
          native_proof: false,
          entitled: false,
          healthy: false,
          source: "server-candidate"
        }
      : {...proof};
  };
  const candidatesFor = (provider) => [...candidates.values()].filter((entry) => entry.provider === provider).slice(0, ROUTING_CACHE_LIMIT);

  const recordAvailability = (signal = {}) => {
    const provider = signal.provider;
    const bucket = boundedCandidate(signal.bucket);
    if ((provider !== "claude-code" && provider !== "grok-build") || bucket === null) return false;
    let state = signal.state;
    if (signal.failure_reason === "quota_exhausted" || signal.failure_reason === "balance_exhausted") state = "exhausted";
    if (signal.failure_reason === "rate_limited") state = "cooldown";
    if (!["unknown", "available", "low", "exhausted", "cooldown", "probing"].includes(state)) return false;
    const entry = Object.freeze({provider, bucket, state, observed_at: clock.now(), source: "provider-terminal"});
    const key = `${provider}\0${bucket}`;
    telemetry.delete(key);
    telemetry.set(key, entry);
    trimMap(telemetry);
    return true;
  };
  const telemetryFor = (provider, context = {}) => {
    const requested = new Set((Array.isArray(context.buckets) ? context.buckets : []).filter((value) => typeof value === "string"));
    return [...telemetry.values()]
      .filter((entry) => {
        const age = clock.now() - entry.observed_at;
        return entry.provider === provider
          && age >= 0
          && age <= maximumFreshness
          && (requested.size === 0 || requested.has(entry.bucket));
      })
      .slice(0, ROUTING_CACHE_LIMIT)
      .map((entry) => ({...entry}));
  };

  return Object.freeze({
    addCandidate,
    recordNativeHealth,
    recordAvailability,
    modelDiscovery: Object.freeze({
      claudeDiscovery: async () => candidatesFor("claude-code").map(candidateEntry),
      grokModelsText: async (context) => {
        let discovered = "";
        try {
          discovered = String(await grokModelsText(context) ?? "").slice(0, GROK_MODELS_MAX_BYTES);
        } catch {
          // Configured values remain candidates only; lack of native proof still fails closed.
        }
        const configured = candidatesFor("grok-build").map(({candidate}) => `- ${candidate}`).join("\n");
        return `${discovered}\n${configured}`.slice(0, GROK_MODELS_MAX_BYTES);
      },
      grokNativeEvidence: async ({candidates: discovered = []} = {}) => discovered
        .map((candidate) => freshProof("grok-build", candidate))
        .filter(Boolean)
    }),
    quotaTelemetry: Object.freeze({
      claudeTelemetry: async (context) => telemetryFor("claude-code", context),
      grokTelemetry: async (context) => telemetryFor("grok-build", context)
    })
  });
}

const OUTCOME_KEYS = new Set(["route_decision_digest", "accepted", "material", "quality", "ttvr_ms", "cost_units"]);

function validateRouteOutcome(value) {
  const input = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const invalidKeys = Object.keys(input).filter((key) => !OUTCOME_KEYS.has(key));
  const digestValid = /^[0-9a-f]{64}$/.test(input.route_decision_digest ?? "");
  const qualityValid = input.quality === undefined || input.quality === null
    || (typeof input.quality === "number" && Number.isFinite(input.quality) && input.quality >= 0 && input.quality <= 1);
  const ttvrValid = input.ttvr_ms === undefined || input.ttvr_ms === null
    || (Number.isInteger(input.ttvr_ms) && input.ttvr_ms >= 0 && input.ttvr_ms <= 86_400_000);
  const costValid = input.cost_units === undefined || input.cost_units === null
    || (typeof input.cost_units === "number" && Number.isFinite(input.cost_units) && input.cost_units >= 0 && input.cost_units <= 1_000_000);
  if (invalidKeys.length > 0 || !digestValid || typeof input.accepted !== "boolean" || typeof input.material !== "boolean"
    || !qualityValid || !ttvrValid || !costValid) {
    throw Object.assign(new Error("Route outcome fields do not match the frozen runtime contract."), {
      kind: "configuration",
      code: "route_outcome_invalid",
      parameterKeys: invalidKeys.length > 0 ? invalidKeys : ["route_decision_digest", "accepted", "material"]
    });
  }
  return Object.fromEntries([...OUTCOME_KEYS].filter((key) => Object.hasOwn(input, key)).map((key) => [key, input[key]]));
}

const route = (name) => {
  if (typeof name === "string" && name.startsWith("repo.")) return {provider: null, method: "repo", operation: name};
  if (name === "agent_team_health") return {provider: null, method: "health", operation: "health"};
  if (name === "agent_team_route") return {provider: null, method: "route", operation: "route"};
  if (name === "agent_team_record_route_outcome") return {provider: null, method: "route-outcome", operation: "record"};
  if (name === "agent_team_validate_packet") return {provider: null, method: "validate", operation: "validate"};
  const provider = name.startsWith("claude_") ? "claude" : name.startsWith("grok_") ? "grok" : null;
  if (!provider) return null;
  const suffix = name.slice(provider.length + 1);
  const routes = {
    spawn_readonly: ["spawn", "readonly"],
    spawn_worker: ["spawn", "worker"],
    ask: ["spawn", "ask"],
    review: ["spawn", "review"],
    challenge: ["spawn", "challenge"],
    search_x: ["spawn", "x-search"],
    poll: ["poll", null],
    send: ["send", null],
    cancel: ["cancel", null],
    close: ["close", null]
  };
  const entry = routes[suffix];
  return entry ? {provider, method: entry[0], operation: entry[1]} : null;
};

export function createMcpServer({claude, grok, buildInfo, repoCommands = defaultRepoCommandRunner, routing = createRoutingEngine(), routingEvidence = null, updates = null, updateProviders = []}) {
  if (!claude || !grok || !buildInfo) throw new Error("claude, grok, and buildInfo are required");
  const providers = {claude, grok};
  let closePromise = null;
  const readUpdateStatus = () => readCheckOnlyUpdateStatus(updates, {configuredProviders: updateProviders});
  const handleTool = async (name, args = {}) => {
    const target = route(name);
    if (!target) throw Object.assign(new Error(`Unknown tool: ${name}`), {kind: "configuration"});
    if (target.method === "health") {
      const allowedHealthKeys = new Set(["native", "operation", "claude_model", "grok_model"]);
      const unexpectedHealthKey = Object.keys(args).find((key) => !allowedHealthKeys.has(key));
      if (unexpectedHealthKey) {
        throw Object.assign(new Error("agent_team_health received an unsupported field."), {
          kind: "configuration", code: "health_argument_invalid", parameterKeys: [unexpectedHealthKey]
        });
      }
      const hasClaudeModel = Object.hasOwn(args, "claude_model");
      const hasGrokModel = Object.hasOwn(args, "grok_model");
      const hasOperation = Object.hasOwn(args, "operation");
      if ((hasClaudeModel || hasGrokModel || hasOperation) && args.native !== true) {
        throw Object.assign(
          new Error("Exact provider model and operation overrides are valid only with native=true for agent_team_health."),
          {kind: "configuration", parameterKeys: [hasClaudeModel ? "claude_model" : hasGrokModel ? "grok_model" : "operation", "native"]}
        );
      }
      if (hasOperation && args.operation !== "readonly" && args.operation !== "worker") {
        throw Object.assign(new Error("operation must be readonly or worker."), {
          kind: "configuration", code: "health_operation_invalid", parameterKeys: ["operation"]
        });
      }
      let claudeModel = null;
      if (hasClaudeModel) {
        if (typeof args.claude_model !== "string" || args.claude_model.trim().length === 0) {
          throw Object.assign(
            new Error("claude_model must be a non-empty exact Claude model id."),
            {kind: "configuration", parameterKeys: ["claude_model"]}
          );
        }
        claudeModel = args.claude_model.trim();
      }
      let grokModel = null;
      if (hasGrokModel) {
        if (typeof args.grok_model !== "string" || args.grok_model.trim().length === 0) {
          throw Object.assign(new Error("grok_model must be a non-empty exact Grok model id."), {
            kind: "configuration", parameterKeys: ["grok_model"]
          });
        }
        grokModel = args.grok_model.trim();
      }
      if (args.native === true) {
        routingEvidence?.addCandidate?.("claude-code", claudeModel);
        routingEvidence?.addCandidate?.("grok-build", grokModel);
        const claudeHealthOptions = claudeModel === null
          ? {native: true}
          : {native: true, model: claudeModel};
        const grokHealthOptions = grokModel === null
          ? {native: true}
          : {native: true, model: grokModel};
        if (hasOperation) {
          claudeHealthOptions.operation = args.operation;
          grokHealthOptions.operation = args.operation;
        }
        const [claudeHealth, grokHealth, routingSnapshot, updateStatus] = await Promise.all([
          claude.health(claudeHealthOptions),
          grok.health(grokHealthOptions),
          routing.snapshot(),
          readUpdateStatus()
        ]);
        routingEvidence?.recordNativeHealth?.("claude-code", claudeHealth, {candidate: claudeModel, buildInfo});
        routingEvidence?.recordNativeHealth?.("grok-build", grokHealth, {candidate: grokModel, buildInfo});
        return {build: buildInfo, contract: CONTRACT_CAPABILITIES, providers: {claude: claudeHealth, grok: grokHealth}, routing: routingSnapshot, updates: updateStatus};
      }
      const [claudeHealth, grokHealth, routingSnapshot, updateStatus] = await Promise.all([
        claude.health(undefined),
        grok.health(undefined),
        routing.snapshot(),
        readUpdateStatus()
      ]);
      return {build: buildInfo, contract: CONTRACT_CAPABILITIES, providers: {claude: claudeHealth, grok: grokHealth}, routing: routingSnapshot, updates: updateStatus};
    }
    if (target.method === "route") {
      const taskFacts = args.task_facts && typeof args.task_facts === "object" ? args.task_facts : {};
      const identityConstraints = normalizeIdentityConstraints(taskFacts.identity_constraints);
      const {identity_constraints: _ignored, ...baseFacts} = taskFacts;
      return routing.resolve(identityConstraints === null
        ? baseFacts
        : {...baseFacts, identity_constraints: identityConstraints});
    }
    if (target.method === "route-outcome") return routing.record({...validateRouteOutcome(args), kind: "route_outcome"});
    if (target.method === "validate") {
      return inspectTaskPacket(args.packet);
    }
    if (target.method === "repo") {
      return repoCommands.run({operation: target.operation, ...args});
    }
    const provider = providers[target.provider];
    if (target.method === "send") validateFollowupMessage(args.message);
    let request = target.method === "send"
      ? {...args, ...(args.quota_reserve_override ? {quotaReserveOverride: args.quota_reserve_override} : {})}
      : args;
    if (target.operation) {
      const packet = buildWorkerPacket(args.packet);
      const expectedProvider = target.provider === "claude" ? "claude-code" : "grok-build";
      if (packet.environment.provider !== expectedProvider) {
        throw Object.assign(new Error(`Task packet provider must be ${expectedProvider}.`), {kind: "configuration", parameterKeys: ["packet", "environment", "provider"]});
      }
      if (packet.environment.operation !== target.operation) {
        throw Object.assign(new Error(`Task packet operation must be ${target.operation}.`), {kind: "configuration", parameterKeys: ["packet", "environment", "operation"]});
      }
      request = {
        packet,
        operation: target.operation,
        ...(args.quota_reserve_override ? {quotaReserveOverride: args.quota_reserve_override} : {}),
        ...(target.operation === "worker" ? {confirmWriteScope: args.confirm_write_scope} : {}),
        ...(args.timezone ? {timezone: args.timezone} : {}),
        ...(args.max_results ? {max_results: args.max_results} : {})
      };
    }
    return provider[target.method](request);
  };

  return {
    async close() {
      if (closePromise === null) {
        closePromise = Promise.allSettled([claude.close(), grok.close()]).then((results) => {
          const failures = results.filter((result) => result.status === "rejected").map((result) => result.reason);
          if (failures.length > 0) throw new AggregateError(failures, "One or more provider runtimes failed to close.");
          return {closed: true};
        });
      }
      return closePromise;
    },
    async handle(request) {
      const id = Object.hasOwn(request || {}, "id") ? request.id : null;
      try {
        if (request?.method === "initialize") {
          return {jsonrpc: "2.0", id, result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {tools: {listChanged: false}},
            serverInfo: {name: SERVER_NAME, version: buildInfo.version, build: buildInfo}
          }};
        }
        if (request?.method === "ping") return {jsonrpc: "2.0", id, result: {}};
        if (request?.method === "tools/list") {
          return {jsonrpc: "2.0", id, result: {tools: TOOL_DEFINITIONS}};
        }
        if (request?.method === "tools/call") {
          try {
            const value = await handleTool(request.params?.name, request.params?.arguments || {});
            return {jsonrpc: "2.0", id, result: textResult(value)};
          } catch (error) {
            return {jsonrpc: "2.0", id, result: textResult({error: sanitizeError(error)}, true)};
          }
        }
        return {jsonrpc: "2.0", id, error: {code: -32601, message: "Method not found"}};
      } catch (error) {
        return {jsonrpc: "2.0", id, error: {code: -32603, message: sanitizeText(error?.message || error)}};
      }
    }
  };
}

export function serveStdio({server, input = process.stdin, output = process.stdout, signalSource = process}) {
  if (!server || !input || !output || !signalSource) throw new Error("server, input, output, and signalSource are required");
  const lines = createInterface({input});
  const pending = new Set();
  let shutdownPromise = null;
  let requestFailure = null;
  const shutdown = () => {
    if (shutdownPromise === null) {
      signalSource.off("SIGINT", onSignal);
      signalSource.off("SIGTERM", onSignal);
      shutdownPromise = (async () => {
        await Promise.allSettled([...pending]);
        await server.close();
        if (requestFailure) throw requestFailure;
      })();
    }
    return shutdownPromise;
  };
  const onSignal = () => {
    lines.close();
    input.pause?.();
  };
  signalSource.once("SIGINT", onSignal);
  signalSource.once("SIGTERM", onSignal);
  const closed = new Promise((resolve, reject) => {
    lines.once("close", () => { shutdown().then(resolve, reject); });
  });
  lines.on("line", (line) => {
    const task = (async () => {
      let request;
      try {
        request = JSON.parse(line);
      } catch {
        output.write(`${JSON.stringify({jsonrpc: "2.0", id: null, error: {code: -32700, message: "Parse error"}})}\n`);
        return;
      }
      if (!Object.hasOwn(request, "id")) return;
      const response = await server.handle(request);
      output.write(`${JSON.stringify(response)}\n`);
    })();
    pending.add(task);
    void task.catch((error) => { requestFailure ??= error; }).finally(() => pending.delete(task));
  });
  return closed;
}

export async function startDefaultServer({modelDiscovery = {}, quotaTelemetry = {}, routingSuppliers = null, env = process.env, updateComposition = null} = {}) {
  const [{createClaudeProvider}, {createGrokProvider}] = await Promise.all([
    import("../providers/claude/index.mjs"),
    import("../providers/grok/index.mjs")
  ]);
  const buildInfo = await loadBuildInfo(import.meta.url);
  const providerUpdates = updateComposition ?? createProductionUpdateComposition({env});
  const suppliers = routingSuppliers ?? createServerOwnedRoutingSuppliers({env});
  let routing = null;
  const admitRoute = (input) => routing.admit(input);
  const onAvailabilitySignal = async (signal) => {
    suppliers.recordAvailability?.(signal);
    return routing.record(signal);
  };
  const rawClaude = createClaudeProvider({
    buildInfo,
    env,
    cliPath: providerUpdates.executablePath("claude-code") ?? undefined,
    nativeModel: env?.CODEX_AGENT_TEAM_CLAUDE_MODEL,
    admitRoute,
    onAvailabilitySignal
  });
  const exactGrokExecutable = providerUpdates.executablePath("grok-build");
  const rawGrok = createGrokProvider({
    buildInfo,
    env,
    binary: resolvedGrokBinary(env, exactGrokExecutable),
    model: env?.CODEX_AGENT_TEAM_GROK_MODEL,
    admitRoute,
    onAvailabilitySignal
  });
  const claude = providerUpdates.wrapProvider("claude-code", rawClaude);
  const grok = providerUpdates.wrapProvider("grok-build", rawGrok);
  routing = createRoutingEngine({
    modelAdapters: createModelDiscoveryAdapters({...suppliers.modelDiscovery, ...modelDiscovery}),
    quotaAdapters: createQuotaTelemetryAdapters({...suppliers.quotaTelemetry, ...quotaTelemetry}),
    withProviderProbe: providerUpdates.withProviderProbe
  });
  const server = createMcpServer({
    claude,
    grok,
    buildInfo,
    routing,
    routingEvidence: suppliers,
    updates: providerUpdates.updates,
    updateProviders: providerUpdates.configuredProviders
  });
  return serveStdio({server});
}

const isMainModule = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMainModule) {
  try {
    await startDefaultServer();
  } catch (error) {
    process.stderr.write(`${sanitizeText(error?.message || error)}\n`);
    process.exitCode = 1;
  }
}
