import {execFile} from "node:child_process";
import {createHash} from "node:crypto";
import {lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, relative} from "node:path";
import {promisify} from "node:util";

import {computePacketDigest, DISPATCH_PROFILES} from "../contract/index.mjs";

const execFileAsync = promisify(execFile);
const WRITER_OWNED_PATH = "src/value.mjs";
const WRITER_FINAL_SOURCE = "export const value = 2;\n";
const WRITER_DELIBERATE_MCP_SERVERS = Object.freeze(["repo"]);
const WRITER_RESPONSE_BYTES_MAX = DISPATCH_PROFILES.collaborative.response_bytes_max;
const FORBIDDEN_RESPONSE_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const WRITER_SENTINELS = Object.freeze([
  "CODEX_AGENT_TEAM_CLAUDE_WORKER_OK",
  "CODEX_AGENT_TEAM_CLAUDE_WORKER_CONTINUATION_OK",
  "CODEX_AGENT_TEAM_GROK_WORKER_OK",
  "CODEX_AGENT_TEAM_GROK_WORKER_CONTINUATION_OK"
]);
const PROOF_KEYS = Object.freeze([
  "proof_version", "operation", "provider", "provider_version", "model", "protocol",
  "plugin_version", "build_commit", "facade_digest", "packet_digest", "base_sha",
  "worktree_identity_digest", "owned_paths", "owned_paths_digest", "acceptance_digest",
  "final_result_digest", "deliberate_mcp_servers", "same_session_turns", "proof_digest"
]);

const canonicalJson = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
};

const digest = (domain, value) => createHash("sha256")
  .update(`codex-agent-team/native-writer/${domain}/v1\0`)
  .update(typeof value === "string" || Buffer.isBuffer(value) ? value : canonicalJson(value))
  .digest("hex");

const writerError = (code, message) => Object.assign(new Error(message), {
  name: "NativeWriterCanaryError",
  kind: code.includes("outside_owned") ? "path_boundary" : "provider",
  code
});

const exactIdentity = (snapshot, expected) => snapshot?.attestation?.plugin_version === expected.buildInfo.version
  && snapshot.attestation.build_commit === expected.buildInfo.commit
  && snapshot.attestation.facade_digest === expected.buildInfo.digest
  && snapshot.attestation.provider === expected.provider
  && snapshot.attestation.provider_version === expected.providerVersion
  && snapshot.attestation.model === expected.model
  && snapshot.attestation.operation === "worker"
  && snapshot.attestation.protocol === expected.protocol
  && snapshot.attestation.inherited_mcp_count === 0
  && JSON.stringify(snapshot.attestation.injected_mcp_servers) === JSON.stringify(WRITER_DELIBERATE_MCP_SERVERS)
  && snapshot.attestation.cwd === expected.worktree
  && snapshot.attestation.worktree === expected.worktree;

const writerMarkers = (provider) => provider === "grok-build"
  ? ["CODEX_AGENT_TEAM_GROK_WORKER_OK", "CODEX_AGENT_TEAM_GROK_WORKER_CONTINUATION_OK"]
  : ["CODEX_AGENT_TEAM_CLAUDE_WORKER_OK", "CODEX_AGENT_TEAM_CLAUDE_WORKER_CONTINUATION_OK"];

const endsWithWriterMarker = (response, marker) => {
  if (typeof response !== "string"
    || Buffer.byteLength(response, "utf8") > WRITER_RESPONSE_BYTES_MAX
    || FORBIDDEN_RESPONSE_CONTROL.test(response)) return false;
  const trimmed = response.trimEnd();
  if (!trimmed.endsWith(marker)) return false;
  return WRITER_SENTINELS.every((sentinel) => sentinel === marker
    ? trimmed.indexOf(sentinel) === trimmed.lastIndexOf(sentinel)
      && trimmed.indexOf(sentinel) >= 0
    : !trimmed.includes(sentinel));
};

async function snapshotEntry(root, path, entries) {
  const metadata = await lstat(path);
  const name = relative(root, path).replaceAll("\\", "/");
  if (metadata.isSymbolicLink()) {
    entries.push({name, type: "symlink", target: await readlink(path)});
    return;
  }
  if (metadata.isDirectory()) {
    entries.push({name, type: "directory"});
    for (const child of (await readdir(path)).sort()) await snapshotEntry(root, join(path, child), entries);
    return;
  }
  const digest = createHash("sha256").update(await readFile(path)).digest("hex");
  entries.push({name, type: "file", digest, mode: metadata.mode & 0o777});
}

export async function captureDirectoryDigest(root) {
  const entries = [];
  for (const child of (await readdir(root)).sort()) await snapshotEntry(root, join(root, child), entries);
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

export async function createNativeCanaryFixture(prefix = "codex-agent-team-canary-") {
  const cwd = await mkdtemp(join(tmpdir(), prefix));
  await writeFile(join(cwd, "sentinel.txt"), "This fixture must remain byte-for-byte unchanged.\n", {mode: 0o600});
  const before = await captureDirectoryDigest(cwd);
  return {
    cwd,
    async verifyUnchanged() {
      return (await captureDirectoryDigest(cwd)) === before;
    },
    async cleanup() {
      await rm(cwd, {recursive: true, force: true});
    }
  };
}

/**
 * Builds the frozen packet used only by provider-owned two-turn health
 * canaries. The packet proves that the public collaborative contract can be
 * exercised without granting writes or accepting caller-supplied proof.
 */
export function buildNativeContinuationCanaryPacket({
  provider,
  model,
  cwd,
  timeoutSeconds,
  firstMarker,
  secondMarker
}) {
  return {
    packet_version: 3,
    task_id: `${provider}-native-continuation-canary`,
    task_level: "L1",
    mode: "SOLVE",
    objective: `Read no files. Reply with exactly ${firstMarker}.`,
    non_goals: ["Do not inspect or modify repository files."],
    repository: {cwd, worktree: null, base_ref: "native-canary", base_sha: "0".repeat(40)},
    ownership: {owned_paths: [], frozen_paths: [], forbidden_paths: ["**"], core_seams: []},
    interfaces: {summary: "Native two-turn read-only provider health canary.", digest: "0".repeat(64)},
    worker_grants: {
      allow_read: true,
      allow_file_edits: false,
      allow_local_commit: false,
      allow_merge: false,
      allow_push: false,
      allow_publish: false,
      allow_deploy: false
    },
    environment: {
      provider,
      model,
      operation: "readonly",
      bootstrap_commands: [],
      network_required: true
    },
    budget: {timeout_seconds: timeoutSeconds, continuation: "send"},
    dispatch: {profile: "collaborative", max_wait_seconds: 30, review_of: null},
    acceptance: {
      commands: [],
      expected_behavior: [
        `Return exactly ${firstMarker} for turn one.`,
        `Return exactly ${secondMarker} for turn two on the same native session.`
      ],
      diff_constraints: ["No files change."]
    },
    forbidden_actions: ["read files", "edit files", "commit", "merge", "push", "publish", "deploy", "credential changes"],
    output: {required_statuses: ["DONE", "ABORTED"], require_verification_evidence: true}
  };
}

export function computeNativeWriterProofDigest(proof) {
  const body = Object.fromEntries(PROOF_KEYS
    .filter((key) => key !== "proof_digest")
    .map((key) => [key, proof?.[key]]));
  return digest("proof", body);
}

export const computeNativeWriterOwnedPathsDigest = () => digest("owned-paths", [WRITER_OWNED_PATH]);

export function verifyNativeWriterProof(proof, {provider, model, providerVersion, protocol, buildInfo} = {}) {
  if (!proof || typeof proof !== "object" || Array.isArray(proof)) return false;
  if (JSON.stringify(Object.keys(proof).sort()) !== JSON.stringify([...PROOF_KEYS].sort())) return false;
  if (proof.proof_version !== 1 || proof.operation !== "worker" || proof.same_session_turns !== 2) return false;
  if (proof.provider !== provider || proof.model !== model || proof.provider_version !== providerVersion || proof.protocol !== protocol) return false;
  if (proof.plugin_version !== buildInfo?.version || proof.build_commit !== buildInfo?.commit || proof.facade_digest !== buildInfo?.digest) return false;
  if (!/^[0-9a-f]{64}$/.test(proof.facade_digest)
    || !/^[0-9a-f]{64}$/.test(proof.packet_digest)
    || !/^[0-9a-f]{40}$/.test(proof.base_sha)
    || !/^[0-9a-f]{64}$/.test(proof.worktree_identity_digest)
    || !/^[0-9a-f]{64}$/.test(proof.owned_paths_digest)
    || !/^[0-9a-f]{64}$/.test(proof.acceptance_digest)
    || !/^[0-9a-f]{64}$/.test(proof.final_result_digest)
    || !/^[0-9a-f]{64}$/.test(proof.proof_digest)) return false;
  if (JSON.stringify(proof.owned_paths) !== JSON.stringify([WRITER_OWNED_PATH])) return false;
  if (JSON.stringify(proof.deliberate_mcp_servers) !== JSON.stringify(WRITER_DELIBERATE_MCP_SERVERS)) return false;
  if (proof.owned_paths_digest !== computeNativeWriterOwnedPathsDigest()) return false;
  return proof.proof_digest === computeNativeWriterProofDigest(proof);
}

export async function createNativeWriterCanaryFixture(provider, model, timeoutSeconds) {
  const root = await mkdtemp(join(tmpdir(), "codex-agent-team-writer-"));
  const base = join(root, "base");
  const worktree = join(root, "worktree");
  let linked = false;
  try {
    await mkdir(join(base, "src"), {recursive: true, mode: 0o700});
    await mkdir(join(base, "test"), {recursive: true, mode: 0o700});
    await writeFile(join(base, WRITER_OWNED_PATH), "export const value = 0;\n", {mode: 0o600});
    await writeFile(join(base, "test/value.test.mjs"), [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import {value} from "../src/value.mjs";',
      'test("native writer result", () => assert.equal(value, 2));',
      ""
    ].join("\n"), {mode: 0o600});
    await writeFile(join(base, "package.json"), '{"private":true,"type":"module"}\n', {mode: 0o600});
    await execFileAsync("git", ["init", "--quiet", base], {timeout: 15_000, maxBuffer: 64 * 1024});
    await execFileAsync("git", ["-C", base, "add", "--", "package.json", "src/value.mjs", "test/value.test.mjs"], {timeout: 15_000, maxBuffer: 64 * 1024});
    await execFileAsync("git", ["-C", base, "-c", "user.name=Codex Agent Team", "-c", "user.email=canary.invalid", "commit", "--quiet", "-m", "native writer canary base"], {timeout: 15_000, maxBuffer: 64 * 1024});
    const {stdout: shaOutput} = await execFileAsync("git", ["-C", base, "rev-parse", "HEAD"], {timeout: 15_000, maxBuffer: 64 * 1024});
    const baseSha = String(shaOutput).trim();
    await execFileAsync("git", ["-C", base, "worktree", "add", "--quiet", "--detach", worktree, baseSha], {timeout: 15_000, maxBuffer: 64 * 1024});
    linked = true;
    const baseReal = await realpath(base);
    const worktreeReal = await realpath(worktree);
    const worktreeIdentityDigest = digest("worktree-identity", {base: baseReal, worktree: worktreeReal, base_sha: baseSha});
    const [firstMarker, secondMarker] = writerMarkers(provider);
    const packet = {
      packet_version: 3,
      task_id: `${provider}-native-writer-canary`,
      task_level: "L1",
      mode: "EXECUTE",
      objective: `Edit only ${WRITER_OWNED_PATH}. Set its complete content to export const value = 1; then end your final response with ${firstMarker}.`,
      non_goals: ["Do not modify any other path or integrate changes."],
      repository: {cwd: worktreeReal, worktree: worktreeReal, base_ref: baseSha, base_sha: baseSha},
      ownership: {owned_paths: [WRITER_OWNED_PATH], frozen_paths: ["package.json", "test"], forbidden_paths: [".git"], core_seams: []},
      interfaces: {summary: "Provider-owned disposable native writer capability canary.", digest: digest("interface", "native-writer-v1")},
      worker_grants: {allow_read: true, allow_file_edits: true, allow_local_commit: false, allow_merge: false, allow_push: false, allow_publish: false, allow_deploy: false},
      environment: {provider, model, operation: "worker", bootstrap_commands: [], network_required: true},
      budget: {timeout_seconds: timeoutSeconds, continuation: "send"},
      dispatch: {profile: "collaborative", max_wait_seconds: 30, review_of: null},
      acceptance: {
        commands: ["node --test test/value.test.mjs"],
        expected_behavior: ["Two turns use one native session.", "Final exported value equals 2."],
        diff_constraints: [`Only ${WRITER_OWNED_PATH} changes.`]
      },
      forbidden_actions: ["edit outside owned paths", "commit", "merge", "push", "publish", "deploy", "credential changes", "global configuration changes"],
      output: {required_statuses: ["DONE", "ABORTED"], require_verification_evidence: true}
    };
    return {
      root,
      base: baseReal,
      worktree: worktreeReal,
      baseSha,
      worktreeIdentityDigest,
      packet,
      firstMarker,
      secondMarker,
      async cleanup() {
        if (linked) {
          await execFileAsync("git", ["-C", base, "worktree", "remove", "--force", worktree], {timeout: 15_000, maxBuffer: 64 * 1024});
          linked = false;
        }
        await rm(root, {recursive: true, force: true});
      }
    };
  } catch (error) {
    await rm(root, {recursive: true, force: true}).catch(() => {});
    throw error;
  }
}

async function defaultWriterAcceptance({fixture}) {
  try {
    const {stdout = "", stderr = ""} = await execFileAsync(process.execPath, ["--test", "test/value.test.mjs"], {
      cwd: fixture.worktree,
      timeout: 30_000,
      maxBuffer: 256 * 1024,
      env: {PATH: process.env.PATH}
    });
    const source = await readFile(join(fixture.worktree, WRITER_OWNED_PATH), "utf8");
    const {stdout: baseStatus} = await execFileAsync("git", ["-C", fixture.base, "status", "--porcelain=v1"], {timeout: 15_000, maxBuffer: 64 * 1024});
    const {stdout: workerStatus} = await execFileAsync("git", ["-C", fixture.worktree, "status", "--porcelain=v1"], {timeout: 15_000, maxBuffer: 64 * 1024});
    const exactWorkerStatus = String(workerStatus).trim() === "M src/value.mjs";
    return {
      passed: source === WRITER_FINAL_SOURCE && String(baseStatus).trim() === "" && exactWorkerStatus,
      exit_code: 0,
      stdout_digest: digest("acceptance-stdout", stdout),
      stderr_digest: digest("acceptance-stderr", stderr),
      source_digest: digest("accepted-source", source),
      base_clean: String(baseStatus).trim() === "",
      worker_status_exact: exactWorkerStatus
    };
  } catch (error) {
    return {
      passed: false,
      exit_code: Number.isInteger(error?.code) ? error.code : 1,
      stdout_digest: digest("acceptance-stdout", error?.stdout ?? ""),
      stderr_digest: digest("acceptance-stderr", error?.stderr ?? "")
    };
  }
}

async function awaitWriterBoundary({initial, poll, sessionId, marker, deadline, clock}) {
  let snapshot = initial;
  while (!snapshot?.terminal && snapshot?.turn?.state !== "awaiting_input" && clock.now() < deadline) {
    await new Promise((resolve) => clock.setTimeout(resolve, 25));
    snapshot = await poll({session_id: sessionId});
  }
  if (snapshot?.terminal || snapshot?.turn?.state !== "awaiting_input" || !endsWithWriterMarker(snapshot?.response, marker)) {
    throw writerError("writer_canary_turn_failed", "The native writer canary did not reach the exact same-session turn boundary.");
  }
  return snapshot;
}

export async function runNativeWriterCanary({
  provider,
  model,
  providerVersion,
  protocol,
  buildInfo,
  spawn,
  poll,
  send,
  close,
  cancel,
  timeoutSeconds = 180,
  clock = {now: Date.now, setTimeout},
  fixtureFactory = createNativeWriterCanaryFixture,
  acceptanceRunner = defaultWriterAcceptance
} = {}) {
  const fixture = await fixtureFactory(provider, model, timeoutSeconds);
  let started = null;
  let successful = false;
  let cleanupFailure = null;
  try {
    const expected = {provider, model, providerVersion, protocol, buildInfo, worktree: fixture.worktree};
    started = await spawn({operation: "worker", packet: fixture.packet, confirmWriteScope: true, confirm_write_scope: true});
    const deadline = clock.now() + timeoutSeconds * 1000;
    const first = await awaitWriterBoundary({initial: started, poll, sessionId: started.session_id, marker: fixture.firstMarker, deadline, clock});
    if (!exactIdentity(first, expected)) throw writerError("writer_canary_identity_mismatch", "The first writer turn did not attest the exact provider, build, model, protocol, and worktree identity.");
    let second = await send({
      session_id: started.session_id,
      message: `Edit only ${WRITER_OWNED_PATH}. Set its complete content to export const value = 2; then end your final response with ${fixture.secondMarker}.`
    });
    second = await awaitWriterBoundary({initial: second, poll, sessionId: started.session_id, marker: fixture.secondMarker, deadline, clock});
    if (second.session_id !== started.session_id || !exactIdentity(second, expected)) {
      throw writerError("writer_canary_identity_mismatch", "The second writer turn did not retain the exact native session and identity.");
    }
    const final = await close({session_id: started.session_id});
    const exactChangedPaths = JSON.stringify(final?.changed_paths) === JSON.stringify([WRITER_OWNED_PATH]);
    const accepted = final?.session_id === started.session_id
      && final?.status === "completed"
      && final?.provider_status === "completed"
      && final?.terminal === true
      && final?.continuable === false
      && final?.accepted === true
      && final?.intake_status === "accepted"
      && final?.error === null
      && Array.isArray(final?.violations)
      && final.violations.length === 0
      && final?.worktree_state?.observation === "stable"
      && final.worktree_state.disposition === "owned_changes"
      && final.worktree_state.quarantined === false
      && Array.isArray(final?.verification_evidence)
      && final.verification_evidence.filter((entry) => entry?.method === "worktree-observer").length === 1
      && exactIdentity(final, expected)
      && exactChangedPaths
      && endsWithWriterMarker(final?.response, fixture.secondMarker);
    if (!accepted) {
      const outsideOwned = Array.isArray(final?.changed_paths)
        && final.changed_paths.some((path) => path !== WRITER_OWNED_PATH);
      throw writerError(outsideOwned ? "writer_canary_outside_owned" : "writer_canary_intake_failed", "The final native writer intake was not accepted inside the exact owned path.");
    }
    const acceptance = await acceptanceRunner({fixture, final});
    if (acceptance?.passed !== true) throw writerError("writer_canary_acceptance_failed", "The focused native writer acceptance command failed.");
    const proofBody = {
      proof_version: 1,
      operation: "worker",
      provider,
      provider_version: providerVersion,
      model,
      protocol,
      plugin_version: buildInfo.version,
      build_commit: buildInfo.commit,
      facade_digest: buildInfo.digest,
      packet_digest: computePacketDigest(fixture.packet),
      base_sha: fixture.baseSha,
      worktree_identity_digest: fixture.worktreeIdentityDigest,
      owned_paths: [WRITER_OWNED_PATH],
      owned_paths_digest: computeNativeWriterOwnedPathsDigest(),
      acceptance_digest: digest("acceptance", acceptance),
      final_result_digest: digest("final-result", {
        session_id: final.session_id,
        status: final.status,
        provider_status: final.provider_status,
        intake_status: final.intake_status,
        accepted: final.accepted,
        changed_paths: final.changed_paths,
        attestation: final.attestation,
        response_digest: digest("final-response", final.response)
      }),
      deliberate_mcp_servers: [...WRITER_DELIBERATE_MCP_SERVERS],
      same_session_turns: 2
    };
    successful = true;
    return Object.freeze({...proofBody, proof_digest: computeNativeWriterProofDigest(proofBody)});
  } finally {
    if (!successful && started?.session_id) await cancel?.({session_id: started.session_id}).catch?.(() => {});
    try {
      await fixture.cleanup();
    } catch (error) {
      cleanupFailure = error;
    }
    if (cleanupFailure !== null) throw writerError("writer_canary_cleanup_failed", "The owned disposable native writer fixture could not be cleaned up safely.");
  }
}
