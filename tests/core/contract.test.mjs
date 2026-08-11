import assert from "node:assert/strict";
import {mkdtempSync, mkdirSync, rmSync, symlinkSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";

import {
  ContractError,
  FOLLOWUP_MESSAGE_BYTES_MAX,
  acquireLease,
  assertPathWithin,
  buildWorkerPacket,
  computeInterfaceDigest,
  releaseLease,
  resolveTurnPolicy,
  validatePlan,
  validateWorkerResult
} from "../../src/contract/index.mjs";

const basePacket = () => ({
  packet_version: 1,
  task_id: "task-claude-review",
  task_level: "L2",
  mode: "SOLVE",
  objective: "Review the provider contract",
  non_goals: [],
  repository: {
    cwd: "/tmp/project",
    worktree: null,
    base_ref: "main",
    base_sha: "a".repeat(40)
  },
  ownership: {
    owned_paths: [],
    frozen_paths: ["docs/contracts/provider-adapter.md"],
    forbidden_paths: [".git"],
    core_seams: []
  },
  interfaces: {summary: "provider-v1", digest: "b".repeat(64)},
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
    provider: "claude-code",
    model: "test-model",
    operation: "readonly",
    bootstrap_commands: [],
    network_required: false
  },
  budget: {timeout_seconds: 60, continuation: "poll"},
  acceptance: {commands: [], expected_behavior: ["report"], diff_constraints: []},
  forbidden_actions: ["commit", "merge", "push", "publish", "deploy", "credential changes"],
  output: {required_statuses: ["DONE", "NEEDS_CONTEXT", "REJECTED", "ABORTED"], require_verification_evidence: true}
});

test("worker packets discard authority and reject privileged grants", () => {
  const packet = buildWorkerPacket({...basePacket(), orchestrator_authority: {allow_push: true}});
  assert.equal(Object.hasOwn(packet, "orchestrator_authority"), false);

  const invalid = basePacket();
  invalid.worker_grants.allow_push = true;
  assert.throws(() => buildWorkerPacket(invalid), ContractError);
});

test("writing packets require a linked worktree and owned paths", () => {
  const invalid = basePacket();
  invalid.worker_grants.allow_file_edits = true;
  invalid.environment.operation = "worker";
  assert.throws(() => buildWorkerPacket(invalid), /worktree/i);
});

test("plans reject overlapping parallel write sets", () => {
  const left = basePacket();
  left.task_id = "left";
  left.repository.worktree = "/tmp/project-left";
  left.worker_grants.allow_file_edits = true;
  left.environment.operation = "worker";
  left.ownership.owned_paths = ["src/providers"];
  const right = structuredClone(left);
  right.task_id = "right";
  right.repository.worktree = "/tmp/project-right";
  right.ownership.owned_paths = ["src/providers/grok"];
  assert.throws(() => validatePlan([left, right]), /overlap/i);
});

test("interface digest binds ordered bytes and summary", () => {
  const first = computeInterfaceDigest([
    {path: "a", bytes: Buffer.from("one")},
    {path: "b", bytes: Buffer.from("two")}
  ], "summary");
  const reordered = computeInterfaceDigest([
    {path: "b", bytes: Buffer.from("two")},
    {path: "a", bytes: Buffer.from("one")}
  ], "summary");
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.notEqual(first, reordered);
});

test("leases survive timeout and require two unchanged terminal snapshots", () => {
  const packet = basePacket();
  packet.task_id = "writer";
  packet.repository.worktree = "/tmp/writer";
  packet.worker_grants.allow_file_edits = true;
  packet.environment.operation = "worker";
  packet.ownership.owned_paths = ["src/worker"];
  const acquired = acquireLease([], buildWorkerPacket(packet), "session-1");
  assert.equal(acquired[0].state, "active");
  assert.throws(() => releaseLease(acquired, {
    taskId: "writer",
    sessionStatus: "running",
    snapshots: ["same", "same"]
  }), /terminal/i);
  assert.throws(() => releaseLease(acquired, {
    taskId: "writer",
    sessionStatus: "completed",
    snapshots: ["first", "second"]
  }), /unchanged/i);
  const released = releaseLease(acquired, {
    taskId: "writer",
    sessionStatus: "completed",
    snapshots: ["same", "same"]
  });
  assert.equal(released[0].state, "released");
});

test("worker result attestation must match the packet and include evidence", () => {
  const packet = buildWorkerPacket(basePacket());
  const result = {
    session_id: "session-1",
    status: "completed",
    terminal: true,
    continuable: false,
    attestation: {
      plugin_version: "0.1.0",
      build_commit: "c".repeat(40),
      facade_digest: "d".repeat(64),
      provider: "claude-code",
      provider_version: "1.0.0",
      model: "test-model",
      operation: "readonly",
      cwd: "/tmp/project",
      worktree: null,
      protocol: "stream-json",
      inherited_mcp_count: 0,
      injected_mcp_servers: ["repo"]
    },
    changed_paths: [],
    worktree_state: {
      observation: "not_applicable",
      disposition: "not_applicable",
      quarantined: false,
      recovery_required: false,
      baseline_digest: null,
      final_digest: null
    },
    verification_evidence: [{command: "review", exit_code: 0}],
    remaining_risks: []
  };
  assert.equal(validateWorkerResult(packet, result).status, "completed");
  const wrong = structuredClone(result);
  wrong.attestation.provider = "grok-build";
  assert.throws(() => validateWorkerResult(packet, wrong), /provider/i);
  const missingInjectedMcp = structuredClone(result);
  delete missingInjectedMcp.attestation.injected_mcp_servers;
  assert.throws(() => validateWorkerResult(packet, missingInjectedMcp), /injected MCP/i);
  const wrongInjectedMcp = structuredClone(result);
  wrongInjectedMcp.attestation.injected_mcp_servers = [];
  assert.throws(() => validateWorkerResult(packet, wrongInjectedMcp), /injected MCP/i);
});

test("path boundaries reject lexical traversal and symlink escapes", () => {
  const root = mkdtempSync(join(tmpdir(), "agent-team-boundary-"));
  const owned = join(root, "owned");
  const outside = join(root, "outside");
  mkdirSync(owned);
  mkdirSync(outside);
  symlinkSync(outside, join(owned, "escape"), "dir");
  try {
    assert.equal(assertPathWithin(owned, join(owned, "file.mjs")), join(owned, "file.mjs"));
    assert.throws(() => assertPathWithin(owned, join(owned, "..", "outside")), /escapes root/i);
    assert.throws(() => assertPathWithin(owned, join(owned, "escape", "secret.txt")), /escapes root/i);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("packet v1 resolveTurnPolicy never throws and stays one-shot", () => {
  const packet = basePacket();
  assert.equal(FOLLOWUP_MESSAGE_BYTES_MAX, 16_384);
  assert.deepEqual(resolveTurnPolicy(packet), {
    continuation: "poll",
    turns_max: 1,
    claude_subagent_max_turns: 8,
    allow_same_session_send: false,
    followup_message_bytes_max: 16_384
  });
  packet.budget.continuation = "send";
  assert.doesNotThrow(() => resolveTurnPolicy(packet));
  assert.equal(resolveTurnPolicy(packet).allow_same_session_send, false);
  assert.equal(resolveTurnPolicy(packet).turns_max, 1);
});
