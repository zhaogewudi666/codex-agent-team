#!/usr/bin/env node

import {execFile} from "node:child_process";
import {createHash} from "node:crypto";
import {readdir} from "node:fs/promises";
import {resolve} from "node:path";
import process from "node:process";
import {promisify} from "node:util";
import {fileURLToPath, pathToFileURL} from "node:url";

import {loadBuildInfo} from "../src/shared/build-info.mjs";
import {createClaudeProvider} from "../src/providers/claude/index.mjs";
import {createGrokProvider} from "../src/providers/grok/index.mjs";

const execFileAsync = promisify(execFile);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const DEFAULT_PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));

const MAX_OUTPUT_BYTES = 128 * 1024;

const PROVIDERS = Object.freeze({
  claude: Object.freeze({
    name: "claude-code",
    protocol: "stream-json",
    firstMarker: "CODEX_AGENT_TEAM_CLAUDE_OK",
    secondMarker: "CODEX_AGENT_TEAM_CLAUDE_CONTINUATION_OK"
  }),
  grok: Object.freeze({
    name: "grok-build",
    protocol: "acp",
    firstMarker: "CODEX_AGENT_TEAM_GROK_OK",
    secondMarker: "CODEX_AGENT_TEAM_GROK_CONTINUATION_OK"
  })
});

class NativeTierRunnerError extends Error {
  constructor(code) {
    super(code);
    this.name = "NativeTierRunnerError";
    this.code = code;
  }
}

const invalidInput = (code) => {
  throw new NativeTierRunnerError(code);
};

export async function loadIntegratedBuildIdentity({loader = loadBuildInfo} = {}) {
  return loader(new URL("../src/mcp/server.mjs", import.meta.url));
}

function gitEnvironment() {
  const environment = {...process.env};
  for (const name of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES"
  ]) delete environment[name];
  environment.GIT_OPTIONAL_LOCKS = "0";
  return environment;
}

export async function captureRepositoryInventory({projectRoot = DEFAULT_PROJECT_ROOT} = {}) {
  const root = resolve(projectRoot);
  const commandOptions = {
    encoding: "buffer",
    maxBuffer: 1024 * 1024,
    timeout: 15_000,
    env: gitEnvironment()
  };
  const [worktrees, repositoryState] = await Promise.all([
    execFileAsync("git", ["-C", root, "worktree", "list", "--porcelain", "-z"], commandOptions),
    execFileAsync(
      "git",
      ["-C", root, "status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignore-submodules=none"],
      commandOptions
    )
  ]);
  const topLevelDirectories = (await readdir(root, {withFileTypes: true}))
    .filter((entry) => entry.name !== ".git" && (entry.isDirectory() || entry.isSymbolicLink()))
    .map((entry) => `${entry.isSymbolicLink() ? "symlink" : "directory"}:${entry.name}`)
    .sort();
  return {
    worktree_list_digest: sha256(worktrees.stdout),
    repository_state_digest: sha256(repositoryState.stdout),
    top_level_generated_root_inventory_digest: sha256(JSON.stringify(topLevelDirectories)),
    top_level_directory_count: topLevelDirectories.length
  };
}

export async function createNativeCanaryProvider({provider, model, buildInfo}) {
  if (provider === "claude") return createClaudeProvider({buildInfo, nativeModel: model});
  if (provider === "grok") return createGrokProvider({buildInfo, model});
  invalidInput("candidate_provider_invalid");
}

function normalizeCandidate(value) {
  if (typeof value !== "string") invalidInput("candidate_model_invalid");
  const candidate = value.trim();
  if (candidate.length === 0
    || Buffer.byteLength(candidate) > 256
    || /[\u0000-\u001f\u007f-\u009f]/u.test(candidate)) {
    invalidInput("candidate_model_invalid");
  }
  return candidate;
}

function validateBuildIdentity(identity) {
  const validVersion = typeof identity?.version === "string"
    && identity.version.length > 0
    && Buffer.byteLength(identity.version) <= 100
    && !/[\u0000-\u001f\u007f-\u009f]/u.test(identity.version);
  if (!validVersion
    || !/^[0-9a-f]{40,64}$/.test(identity?.commit ?? "")
    || !/^[0-9a-f]{40,64}$/.test(identity?.tree ?? "")
    || !/^[0-9a-f]{64}$/.test(identity?.digest ?? "")) {
    invalidInput("build_identity_unbound");
  }
  return identity;
}

function parseCandidates(argv, env) {
  const candidates = {claude: [], grok: []};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    let provider = null;
    let value = null;
    for (const name of Object.keys(PROVIDERS)) {
      const flag = `--${name}-model`;
      if (argument === flag) {
        provider = name;
        value = argv[++index];
        break;
      }
      if (argument.startsWith(`${flag}=`)) {
        provider = name;
        value = argument.slice(flag.length + 1);
        break;
      }
    }
    if (provider === null) invalidInput("candidate_argument_invalid");
    candidates[provider].push(normalizeCandidate(value));
  }
  for (const [provider, environmentName] of [
    ["claude", "CODEX_AGENT_TEAM_CLAUDE_MODEL"],
    ["grok", "CODEX_AGENT_TEAM_GROK_MODEL"]
  ]) {
    if (typeof env?.[environmentName] === "string" && env[environmentName].trim().length > 0) {
      candidates[provider].push(normalizeCandidate(env[environmentName]));
    }
    candidates[provider] = [...new Set(candidates[provider])];
    if (candidates[provider].length === 0) invalidInput("candidate_provider_missing");
    if (candidates[provider].length > 8) invalidInput("candidate_limit_exceeded");
  }
  return candidates;
}

function attestationMatches(attestation, {detail, model, buildIdentity, providerVersion, protocol}) {
  return attestation?.plugin_version === buildIdentity.version
    && attestation?.build_commit === buildIdentity.commit
    && attestation?.facade_digest === buildIdentity.digest
    && attestation?.provider === detail.name
    && attestation?.provider_version === providerVersion
    && attestation?.model === model
    && attestation?.operation === "readonly"
    && attestation?.protocol === protocol
    && attestation?.inherited_mcp_count === 0
    && Array.isArray(attestation?.injected_mcp_servers)
    && attestation.injected_mcp_servers.length === 1
    && attestation.injected_mcp_servers[0] === "repo";
}

function buildReceipt(provider, model, health, buildIdentity) {
  const detail = PROVIDERS[provider];
  const first = health.native_canary;
  const final = health.continuation_canary;
  const providerVersion = typeof health.provider_version === "string"
    && health.provider_version.length > 0
    && Buffer.byteLength(health.provider_version) <= 500
    && !/[\u0000-\u001f\u007f-\u009f]/u.test(health.provider_version)
    ? health.provider_version
    : null;
  const protocol = health.protocol === detail.protocol ? detail.protocol : null;
  const exactIdentity = health.provider === detail.name
    && providerVersion !== null
    && health.protocol === first?.attestation?.protocol
    && attestationMatches(first?.attestation, {
      detail,
      model,
      buildIdentity,
      providerVersion,
      protocol
    })
    && attestationMatches(final?.attestation, {
      detail,
      model,
      buildIdentity,
      providerVersion,
      protocol
    });
  const nativePassed = health.healthy === true
    && health.health_evidence?.native_canary === "passed"
    && first?.status === "running"
    && first?.provider_status === "running"
    && first?.terminal === false
    && first?.turn?.index === 1
    && first?.turn?.state === "awaiting_input"
    && first?.response === detail.firstMarker;
  const proof = health.continuation_proof;
  const continuationPassed = health.health_evidence?.continuation_canary === "passed"
    && Array.isArray(health.capabilities?.continuations)
    && health.capabilities.continuations.includes("send")
    && proof?.provider === detail.name
    && proof?.provider_version === providerVersion
    && proof?.model === model
    && proof?.protocol === protocol
    && proof?.same_session_send === true
    && typeof first?.session_id === "string"
    && first.session_id === final?.session_id
    && final?.response === detail.secondMarker
    && final?.turn?.index === 2
    && final?.turn?.state === "final"
    && final?.status === "completed"
    && final?.provider_status === "completed"
    && final?.terminal === true
    && final?.continuable === false
    && final?.error === null;
  const mcpExact = health.inherited_mcp_count === 0
    && Array.isArray(health.injected_mcp_servers)
    && health.injected_mcp_servers.length === 1
    && health.injected_mcp_servers[0] === "repo";
  const receipt = {
    provider: detail.name,
    provider_version: providerVersion,
    exact_model: model,
    protocol,
    provider_attested: exactIdentity,
    provider_attestation_source: "health.native_canary.attestation",
    healthy: false,
    inherited_mcp_count: health.inherited_mcp_count === 0 ? 0 : null,
    deliberate_mcp_servers: mcpExact ? ["repo"] : [],
    continuations: ["poll", "restart-with-handoff", "send"]
      .filter((continuation) => health.capabilities?.continuations?.includes?.(continuation)),
    turn_count: first?.turn?.index === 1 && final?.turn?.index === 2 ? 2 : null,
    native_canary: {
      status: health.health_evidence?.native_canary === "passed" ? "passed" : "failed",
      marker: first?.response === detail.firstMarker ? detail.firstMarker : null,
      turn_index: Number.isInteger(first?.turn?.index) ? first.turn.index : null
    },
    continuation_canary: {
      status: health.health_evidence?.continuation_canary === "passed" ? "passed" : "failed",
      marker: final?.response === detail.secondMarker ? detail.secondMarker : null,
      turn_index: Number.isInteger(final?.turn?.index) ? final.turn.index : null,
      same_native_session: typeof first?.session_id === "string" && first.session_id === final?.session_id
    },
    graceful_close: {
      status: final?.status === "completed" ? "completed" : null,
      provider_status: final?.provider_status === "completed" ? "completed" : null,
      terminal: final?.terminal === true,
      continuable: final?.continuable === true,
      no_error: final?.error === null
    },
    canary_cwd: {
      digest_unchanged: health.health_evidence?.native_canary === "passed"
        && health.health_evidence?.continuation_canary === "passed",
      provider_attested: health.health_evidence?.native_canary === "passed"
        && health.health_evidence?.continuation_canary === "passed",
      evidence_source: "provider_internal_digest_gate"
    },
    failure: null
  };
  if (!exactIdentity) {
    receipt.failure = {code: "exact_identity_mismatch", stage: "native_attestation"};
    return receipt;
  }
  if (!mcpExact) {
    receipt.failure = {code: "mcp_isolation_failed", stage: "native_attestation"};
    return receipt;
  }
  if (!nativePassed) {
    receipt.failure = {code: "native_canary_failed", stage: "native_canary"};
    return receipt;
  }
  if (!continuationPassed) {
    receipt.failure = {code: "continuation_canary_failed", stage: "continuation_canary"};
    return receipt;
  }
  receipt.healthy = true;
  return receipt;
}

function failedReceipt(provider, model, code, stage) {
  return {
    provider: PROVIDERS[provider].name,
    provider_version: null,
    exact_model: model,
    protocol: null,
    provider_attested: false,
    provider_attestation_source: "unavailable",
    healthy: false,
    inherited_mcp_count: null,
    deliberate_mcp_servers: [],
    continuations: [],
    turn_count: null,
    native_canary: {status: "failed", marker: null, turn_index: null},
    continuation_canary: {
      status: "failed",
      marker: null,
      turn_index: null,
      same_native_session: false
    },
    graceful_close: {
      status: null,
      provider_status: null,
      terminal: false,
      continuable: false,
      no_error: false
    },
    canary_cwd: {
      digest_unchanged: false,
      provider_attested: false,
      evidence_source: "unavailable"
    },
    failure: {code, stage}
  };
}

export async function runNativeTierCanaries({
  argv = [],
  env = {},
  loadBuildIdentity = loadIntegratedBuildIdentity,
  captureRepositoryInventory: captureInventory = captureRepositoryInventory,
  createProvider = createNativeCanaryProvider
} = {}) {
  const candidates = parseCandidates(argv, env);
  const buildIdentity = validateBuildIdentity(await loadBuildIdentity());
  const before = await captureInventory();
  const cases = [];
  for (const provider of ["claude", "grok"]) {
    for (const model of candidates[provider]) {
      let adapter = null;
      let receipt;
      try {
        adapter = await createProvider({provider, model, buildInfo: buildIdentity});
        receipt = buildReceipt(provider, model, await adapter.health({native: true, model}), buildIdentity);
      } catch {
        receipt = failedReceipt(provider, model, "provider_health_failed", "health");
      } finally {
        if (adapter !== null) {
          try {
            await adapter.close();
          } catch {
            receipt ??= failedReceipt(provider, model, "adapter_close_failed", "close");
            receipt.healthy = false;
            receipt.failure = {code: "adapter_close_failed", stage: "close"};
            receipt.graceful_close.no_error = false;
          }
        }
      }
      cases.push(receipt);
    }
  }
  const after = await captureInventory();
  const drift = {
    worktree_list_changed: before.worktree_list_digest !== after.worktree_list_digest,
    repository_state_changed: before.repository_state_digest !== after.repository_state_digest,
    top_level_generated_roots_changed:
      before.top_level_generated_root_inventory_digest !== after.top_level_generated_root_inventory_digest
      || before.top_level_directory_count !== after.top_level_directory_count
  };
  const unchanged = !drift.worktree_list_changed
    && !drift.repository_state_changed
    && !drift.top_level_generated_roots_changed;
  return {
    schema_version: 1,
    healthy: cases.every((receipt) => receipt.healthy) && unchanged,
    build: {
      plugin_version: buildIdentity.version,
      source_commit: buildIdentity.commit,
      source_tree: buildIdentity.tree,
      facade_digest: buildIdentity.digest,
      identity_source: "loadBuildInfo"
    },
    candidates,
    cases,
    repository_scope: {before, after, unchanged, drift},
    failure_codes: unchanged ? [] : ["repository_inventory_drift"]
  };
}

function preflightFailure(code) {
  return {
    schema_version: 1,
    healthy: false,
    build: null,
    candidates: {claude: [], grok: []},
    cases: [],
    repository_scope: null,
    failure_codes: [code]
  };
}

function successEvidenceValid(receipt) {
  const expected = receipt?.provider === "claude-code"
    ? {
        protocol: "stream-json",
        first: "CODEX_AGENT_TEAM_CLAUDE_OK",
        second: "CODEX_AGENT_TEAM_CLAUDE_CONTINUATION_OK"
      }
    : receipt?.provider === "grok-build"
      ? {
          protocol: "acp",
          first: "CODEX_AGENT_TEAM_GROK_OK",
          second: "CODEX_AGENT_TEAM_GROK_CONTINUATION_OK"
        }
      : null;
  return expected !== null
    && typeof receipt.provider_version === "string"
    && receipt.provider_version.length > 0
    && receipt.protocol === expected.protocol
    && receipt.provider_attested === true
    && receipt.provider_attestation_source === "health.native_canary.attestation"
    && receipt.inherited_mcp_count === 0
    && JSON.stringify(receipt.deliberate_mcp_servers) === JSON.stringify(["repo"])
    && Array.isArray(receipt.continuations)
    && receipt.continuations.includes("send")
    && receipt.turn_count === 2
    && receipt.native_canary?.status === "passed"
    && receipt.native_canary?.marker === expected.first
    && receipt.native_canary?.turn_index === 1
    && receipt.continuation_canary?.status === "passed"
    && receipt.continuation_canary?.marker === expected.second
    && receipt.continuation_canary?.turn_index === 2
    && receipt.continuation_canary?.same_native_session === true
    && receipt.graceful_close?.status === "completed"
    && receipt.graceful_close?.provider_status === "completed"
    && receipt.graceful_close?.terminal === true
    && receipt.graceful_close?.continuable === false
    && receipt.graceful_close?.no_error === true
    && receipt.canary_cwd?.digest_unchanged === true
    && receipt.canary_cwd?.provider_attested === true
    && receipt.canary_cwd?.evidence_source === "provider_internal_digest_gate"
    && receipt.failure === null;
}

export function validateNativeTierEvidence(report) {
  if (report === null || typeof report !== "object" || Array.isArray(report)) return ["evidence_shape_invalid"];
  const errors = [];
  const build = report.build;
  if (report.schema_version !== 1 || typeof report.healthy !== "boolean") errors.push("evidence_shape_invalid");
  if (build !== null && (
    typeof build !== "object"
    || typeof build.plugin_version !== "string"
    || !/^[0-9a-f]{40,64}$/.test(build.source_commit ?? "")
    || !/^[0-9a-f]{40,64}$/.test(build.source_tree ?? "")
    || !/^[0-9a-f]{64}$/.test(build.facade_digest ?? "")
    || build.identity_source !== "loadBuildInfo"
  )) errors.push("build_evidence_invalid");
  const candidatesValid = [report.candidates?.claude, report.candidates?.grok].every((models) =>
    Array.isArray(models)
    && models.length <= 8
    && new Set(models).size === models.length
    && models.every((model) => typeof model === "string" && model.length > 0 && Buffer.byteLength(model) <= 256)
  );
  if (!candidatesValid) errors.push("candidate_evidence_invalid");
  if (!Array.isArray(report.cases) || report.cases.length > 16) errors.push("case_evidence_invalid");
  else {
    for (const receipt of report.cases) {
      if (receipt?.healthy === true && !successEvidenceValid(receipt)) {
        errors.push("case_success_evidence_invalid");
        break;
      }
      if (receipt?.healthy === false && (receipt.failure === null || typeof receipt.failure?.code !== "string")) {
        errors.push("case_failure_evidence_invalid");
        break;
      }
    }
  }
  if (!Array.isArray(report.failure_codes) || report.failure_codes.length > 8) errors.push("failure_codes_invalid");
  if (report.repository_scope !== null) {
    const scope = report.repository_scope;
    const inventoryValid = [scope.before, scope.after].every((inventory) =>
      /^[0-9a-f]{64}$/.test(inventory?.worktree_list_digest ?? "")
      && /^[0-9a-f]{64}$/.test(inventory?.repository_state_digest ?? "")
      && /^[0-9a-f]{64}$/.test(inventory?.top_level_generated_root_inventory_digest ?? "")
      && Number.isInteger(inventory?.top_level_directory_count)
      && inventory.top_level_directory_count >= 0
    );
    if (!inventoryValid || typeof scope.unchanged !== "boolean") errors.push("repository_scope_invalid");
  }
  if (report.healthy === true && (
    build === null
    || report.candidates?.claude?.length < 1
    || report.candidates?.grok?.length < 1
    || report.cases?.length !== report.candidates.claude.length + report.candidates.grok.length
    || !report.cases.every((receipt) => receipt.healthy === true)
    || report.repository_scope?.unchanged !== true
    || report.failure_codes.length !== 0
  )) errors.push("healthy_report_invalid");
  return [...new Set(errors)];
}

export async function runNativeTierCanariesCli({
  argv = process.argv.slice(2),
  env = process.env,
  stdout = process.stdout,
  dependencies = {}
} = {}) {
  let report;
  try {
    report = await runNativeTierCanaries({argv, env, ...dependencies});
  } catch (error) {
    const code = error instanceof NativeTierRunnerError ? error.code : "native_tier_preflight_failed";
    report = preflightFailure(code);
  }
  if (validateNativeTierEvidence(report).length > 0) report = preflightFailure("evidence_schema_invalid");
  const output = `${JSON.stringify(report)}\n`;
  if (Buffer.byteLength(output) > MAX_OUTPUT_BYTES) {
    report = preflightFailure("evidence_output_limit_exceeded");
  }
  stdout.write(`${JSON.stringify(report)}\n`);
  return report.healthy ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runNativeTierCanariesCli();
}
