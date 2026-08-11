import {createHash} from "node:crypto";
import {lstat, mkdtemp, readFile, readdir, readlink, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, relative} from "node:path";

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
