import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";

import {
  CONTRACT_CAPABILITIES,
  DISPATCH_PROFILES,
  REQUIRED_FORBIDDEN_ACTIONS,
  inspectPlan,
  inspectTaskPacket,
  validateWorkerResult
} from "../../src/contract/index.mjs";
import {boundWorkerResult} from "../../src/contract/result.mjs";
import {createHandoff, validateHandoff} from "../../src/contract/handoff.mjs";

const basePacket = (version = 2) => ({
  packet_version: version,
  task_id: "contract-v2",
  task_level: "L2",
  mode: "SOLVE",
  objective: "Validate the packet before provider launch",
  non_goals: [],
  repository: {cwd: "/tmp/project", worktree: null, base_ref: "main", base_sha: "a".repeat(40)},
  ownership: {owned_paths: [], frozen_paths: [], forbidden_paths: [".git"], core_seams: []},
  interfaces: {summary: "provider-v2", digest: "b".repeat(64)},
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
    model: "exact-model",
    operation: "readonly",
    bootstrap_commands: [],
    network_required: false
  },
  budget: {timeout_seconds: 120, continuation: "poll"},
  acceptance: {commands: [], expected_behavior: ["diagnose"], diff_constraints: []},
  forbidden_actions: [...REQUIRED_FORBIDDEN_ACTIONS],
  output: {required_statuses: ["DONE", "NEEDS_CONTEXT"], require_verification_evidence: true},
  ...(version === 2 ? {dispatch: {profile: "fast", max_wait_seconds: 30, review_of: null}} : {})
});

test("packet inspection returns every stable JSON Pointer diagnostic at once", () => {
  const packet = basePacket();
  packet.task_id = "";
  packet.repository.cwd = "relative";
  packet.interfaces.digest = "bad";
  packet.forbidden_actions = ["commit"];

  const inspected = inspectTaskPacket(packet);

  assert.equal(inspected.valid, false);
  assert.deepEqual(
    inspected.errors.map(({code, path}) => [code, path]),
    [
      ["required_string", "/task_id"],
      ["absolute_path_required", "/repository/cwd"],
      ["digest_malformed", "/interfaces/digest"],
      ["forbidden_actions_incomplete", "/forbidden_actions"]
    ]
  );
  assert.match(inspected.packet_digest, /^[0-9a-f]{64}$/);
  assert.equal(Object.hasOwn(inspected, "packet"), false);
});

test("v1 remains readable while v2 dispatch profiles only tighten behavior", () => {
  assert.equal(inspectTaskPacket(basePacket(1)).valid, true);
  const longReadonly = basePacket(1);
  longReadonly.budget.timeout_seconds = 1800;
  assert.equal(inspectTaskPacket(longReadonly).valid, true);

  const longWorker = basePacket(1);
  longWorker.mode = "EXECUTE";
  longWorker.repository.worktree = "/tmp/project-worker";
  longWorker.ownership.owned_paths = ["src/provider.mjs"];
  longWorker.worker_grants.allow_file_edits = true;
  longWorker.environment.operation = "worker";
  longWorker.budget.timeout_seconds = 1200;
  assert.equal(inspectTaskPacket(longWorker).valid, true);

  assert.equal(inspectTaskPacket(basePacket(2)).normalized.profile, "fast");
  assert.deepEqual(Object.keys(DISPATCH_PROFILES), ["fast", "standard", "rigorous"]);
  assert.deepEqual(
    Object.fromEntries(Object.entries(DISPATCH_PROFILES).map(([name, profile]) => [name, {
      max_external_lanes: profile.max_external_lanes,
      max_replacements: profile.max_replacements
    }])),
    {
      fast: {max_external_lanes: 1, max_replacements: 0},
      standard: {max_external_lanes: 1, max_replacements: 1},
      rigorous: {max_external_lanes: 2, max_replacements: 2}
    }
  );
  assert.deepEqual(CONTRACT_CAPABILITIES.routing, {
    decision_owner: "codex",
    external_provider_selection: "explicit",
    fallback: "forbidden",
    native_codex_candidates: "policy-only"
  });

  const grokV1 = basePacket(1);
  grokV1.environment.provider = "grok-build";
  assert.equal(inspectTaskPacket(grokV1).valid, true);
  const nativeCandidate = basePacket(2);
  nativeCandidate.environment.provider = "codex-native";
  assert.ok(inspectTaskPacket(nativeCandidate).errors.some(({code, path}) => code === "provider_unsupported" && path === "/environment/provider"));

  const fastWorker = basePacket(2);
  fastWorker.mode = "EXECUTE";
  fastWorker.repository.worktree = "/tmp/project-worker";
  fastWorker.ownership.owned_paths = ["src/provider.mjs"];
  fastWorker.worker_grants.allow_file_edits = true;
  fastWorker.environment.operation = "worker";
  assert.ok(inspectTaskPacket(fastWorker).errors.some(({code}) => code === "dispatch_profile_conflict"));

  const send = basePacket(2);
  send.budget.continuation = "send";
  assert.ok(inspectTaskPacket(send).errors.some(({code}) => code === "continuation_send_unsupported"));
});

test("plan inspection rejects packet counts above the highest selected profile lane cap", () => {
  const standardLeft = basePacket(2);
  standardLeft.task_id = "standard-left";
  standardLeft.dispatch.profile = "standard";
  const standardRight = structuredClone(standardLeft);
  standardRight.task_id = "standard-right";

  const standardPlan = inspectPlan([standardLeft, standardRight]);
  assert.equal(standardPlan.valid, false);
  assert.deepEqual(standardPlan.errors.filter(({code}) => code === "plan_lane_cap_exceeded"), [{
    code: "plan_lane_cap_exceeded",
    path: "",
    message: "plan has 2 external lanes but the selected profiles allow at most 1",
    remediation: "Reduce the plan to the highest selected profile lane cap."
  }]);

  const rigorousRight = structuredClone(standardRight);
  rigorousRight.dispatch.profile = "rigorous";
  assert.equal(inspectPlan([standardLeft, rigorousRight]).valid, true);

  const rigorousThird = structuredClone(rigorousRight);
  rigorousThird.task_id = "rigorous-third";
  assert.equal(inspectPlan([standardLeft, rigorousRight, rigorousThird]).valid, false);
});

test("task packet schema requires the same forbidden actions as runtime", async () => {
  const schema = JSON.parse(await readFile(new URL("../../schemas/task-packet.schema.json", import.meta.url), "utf8"));
  const required = schema.properties.forbidden_actions.allOf.map((rule) => rule.contains.const);
  assert.deepEqual(required, REQUIRED_FORBIDDEN_ACTIONS);
  assert.deepEqual(schema.properties.budget.properties.continuation.enum, ["poll", "restart-with-handoff"]);
});

test("plan inspection exposes every overlapping writer before dispatch", () => {
  const left = basePacket(2);
  Object.assign(left, {task_id: "left", mode: "EXECUTE"});
  left.dispatch.profile = "rigorous";
  left.repository.worktree = "/tmp/left";
  left.ownership.owned_paths = ["src/providers"];
  left.worker_grants.allow_file_edits = true;
  left.environment.operation = "worker";

  const right = structuredClone(left);
  right.task_id = "right";
  right.repository.worktree = "/tmp/right";
  right.ownership.owned_paths = ["src/providers/grok"];

  const inspected = inspectPlan([left, right]);
  assert.equal(inspected.valid, false);
  assert.deepEqual(inspected.overlaps, [{left: "left", right: "right", path: "src/providers <> src/providers/grok"}]);
});

test("worker results are bounded with independently reproducible summaries", () => {
  const result = boundWorkerResult({
    response: `head-${"x".repeat(200)}-tail`,
    changed_paths: Array.from({length: 300}, (_, index) => `src/${String(index).padStart(3, "0")}.mjs`),
    verification_evidence: [{kind: "provider_result", detail: "ok"}],
    remaining_risks: []
  }, {responseLimitBytes: 64, changedPathLimit: 8});

  assert.equal(result.response_summary.truncated, true);
  assert.ok(Buffer.byteLength(result.response) <= 64);
  assert.match(result.response_summary.sha256, /^[0-9a-f]{64}$/);
  assert.equal(result.changed_paths.length, 8);
  assert.equal(result.changed_paths_summary.observed_count, 300);
  assert.equal(result.changed_paths_summary.truncated, true);

  const unicode = boundWorkerResult({response: "😀".repeat(100), changed_paths: []}, {responseLimitBytes: 64});
  assert.ok(Buffer.byteLength(unicode.response) <= 64);
  assert.doesNotMatch(unicode.response, /�/);
});

test("intake rejection may report outside-owned paths without becoming a contract error", () => {
  const packet = basePacket(2);
  packet.mode = "EXECUTE";
  packet.dispatch.profile = "standard";
  packet.repository.worktree = "/tmp/project-worker";
  packet.ownership.owned_paths = ["src/provider.mjs"];
  packet.worker_grants.allow_file_edits = true;
  packet.environment.operation = "worker";

  const result = {
    session_id: "worker-session",
    status: "failed",
    provider_status: "completed",
    intake_status: "rejected",
    accepted: false,
    violations: [{code: "outside_owned_path", path: "foreign/outside.mjs"}],
    terminal: true,
    continuable: false,
    attestation: {
      provider: "claude-code",
      model: "exact-model",
      operation: "worker",
      cwd: "/tmp/project",
      worktree: "/tmp/project-worker",
      inherited_mcp_count: 0
    },
    changed_paths: ["foreign/outside.mjs", "src/provider.mjs"],
    verification_evidence: [{kind: "worktree-observer"}],
    remaining_risks: []
  };

  assert.equal(validateWorkerResult(packet, result), result);

  const acceptedParentChange = structuredClone(result);
  Object.assign(acceptedParentChange, {
    status: "completed",
    intake_status: "accepted",
    accepted: true,
    violations: [],
    changed_paths: ["src"]
  });
  assert.throws(
    () => validateWorkerResult(packet, acceptedParentChange),
    /changed path is outside ownership/
  );
});

test("handoff binds packet and provider identity without reusing a session", () => {
  const handoff = createHandoff({
    packetDigest: "c".repeat(64),
    snapshot: {
      session_id: "old-session",
      provider_status: "completed",
      intake_status: "accepted",
      response: "verified",
      changed_paths: ["src/a.mjs"],
      verification_evidence: [{kind: "provider_result"}],
      remaining_risks: [],
      timings: {terminal_ms: 10},
      overhead: {poll_count: 1},
      attestation: {provider: "claude-code", model: "exact-model", operation: "worker", cwd: "/tmp/project", worktree: "/tmp/worktree"}
    }
  });

  assert.equal(handoff.prior_session_id, "old-session");
  assert.ok(Buffer.byteLength(handoff.response_excerpt) <= 8192);
  assert.equal(validateHandoff(handoff, {
    packet_digest: "c".repeat(64),
    provider: "claude-code",
    model: "exact-model",
    operation: "worker",
    cwd: "/tmp/project",
    worktree: "/tmp/worktree"
  }), handoff);
  assert.throws(() => validateHandoff(handoff, {
    packet_digest: "c".repeat(64),
    provider: "grok-build",
    model: "exact-model",
    operation: "worker",
    cwd: "/tmp/project",
    worktree: "/tmp/worktree"
  }), (error) => error.code === "handoff_mismatch");
});

test("handoff response digest binds the complete response rather than its excerpt", () => {
  const fullResponse = `head-${"x".repeat(100_000)}-tail`;
  const bounded = boundWorkerResult({
    session_id: "old-session",
    provider_status: "completed",
    intake_status: "not_applicable",
    response: fullResponse,
    changed_paths: [],
    verification_evidence: [{kind: "provider_result"}],
    remaining_risks: [],
    timings: {},
    overhead: {},
    attestation: {provider: "claude-code", model: "exact-model", operation: "readonly", cwd: "/tmp/project", worktree: null}
  });

  const handoff = createHandoff({packetDigest: "c".repeat(64), snapshot: bounded});
  assert.equal(handoff.response_digest, bounded.response_summary.sha256);
});

test("incoming handoff identity mismatches fail packet inspection", () => {
  const packet = basePacket(2);
  packet.handoff_in = {
    prior_session_id: "prior",
    prior_packet_digest: "c".repeat(64),
    provider: "grok-build",
    model: "exact-model",
    operation: "readonly",
    cwd: "/tmp/project",
    worktree: null
  };

  const inspected = inspectTaskPacket(packet);
  assert.equal(inspected.valid, false);
  assert.deepEqual(inspected.errors.filter(({code}) => code === "handoff_mismatch").map(({path}) => path), ["/handoff_in/provider"]);
});
