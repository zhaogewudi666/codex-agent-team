import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {createHash} from "node:crypto";
import {readFile, writeFile, mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {promisify} from "node:util";
import {fileURLToPath} from "node:url";
import test from "node:test";

import {
  MAX_INPUT_BYTES,
  readBoundedBenchmarkFile,
  summarizeBenchmark,
  validateBenchmarkInput
} from "../../scripts/benchmark-metrics-from-results.mjs";

const execFileAsync = promisify(execFile);
const matrixUrl = new URL("../fixtures/benchmark/cases.json", import.meta.url);
const protocolUrl = new URL("../../docs/benchmarks/v0.5-protocol.md", import.meta.url);
const cliUrl = new URL("../../scripts/benchmark-metrics-from-results.mjs", import.meta.url);

const sha = (character) => character.repeat(64);
const digest = (value) => createHash("sha256").update(value).digest("hex");
const canonicalize = (value) => Array.isArray(value)
  ? value.map(canonicalize)
  : value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([key, entry]) => [key, canonicalize(entry)]))
    : value;
const stableJson = (value) => JSON.stringify(canonicalize(value));

const makeArm = ({
  arm,
  provider,
  accepted = true,
  quality = arm === "B" ? 4 : 3,
  artifactBefore = 0,
  artifactAfter = 0,
  costClass = "proxy_only",
  costUnit = "bounded_bytes",
  costValue = arm === "B" ? 90 : 100
}) => ({
  arm,
  workflow: arm === "A" ? "legacy_one_shot" : "v05_adaptive_team",
  terminal_state: accepted ? "accepted" : "failed",
  dispatch_ready_ms: 100,
  terminal_ms: accepted ? (arm === "B" ? 700 : 1_000) : 1_500,
  frozen_timeout_ms: 2_000,
  accepted,
  accepted_by: "codex",
  provider,
  provider_version: "1.2.3",
  model: `${provider}-exact-model`,
  attested_model: `${provider}-exact-model`,
  build_identity: "v0.5-test+build.1",
  route_digest: sha(arm === "A" ? "a" : "b"),
  ownership: "clean",
  acceptance: {passed: accepted, commands_total: 2, commands_passed: accepted ? 2 : 1},
  quality_rubric: {
    correctness: quality,
    completeness: quality,
    maintainability: quality,
    evidence: quality,
    scope_discipline: quality
  },
  blind_review: {
    reviewer_blind: true,
    arm_hidden: true,
    provider_hidden: true,
    timing_hidden: true,
    cost_hidden: true,
    critical: 0,
    important: 0
  },
  turns: arm === "B" ? 2 : 1,
  fresh_sessions: arm === "B" ? 1 : 2,
  human_reprompts: 0,
  cost: {class: costClass, unit: costUnit, value: costValue, comparable: true},
  artifacts: {
    attributable: true,
    before_bytes: artifactBefore,
    after_bytes: artifactAfter,
    noise_floor_bytes: 1_048_576,
    budget_bytes: 10_000_000,
    undeclared_roots: 0,
    cold_builds: 0,
    generated_roots: 0,
    source_worktree_bytes: 1_000
  }
});

async function makeInput() {
  const matrixRaw = await readFile(matrixUrl);
  const protocolRaw = await readFile(protocolUrl);
  const matrix = JSON.parse(matrixRaw.toString("utf8"));
  const pairs = matrix.pairs.map((entry, index) => {
    const aProvider = entry.frozen_provider ?? (index % 2 === 0 ? "claude" : "grok");
    const bProvider = entry.frozen_provider ?? (index % 2 === 0 ? "grok" : "claude");
    const a = makeArm({arm: "A", provider: aProvider});
    const b = makeArm({arm: "B", provider: bProvider});
    if (entry.arm_order === "AB") {
      a.dispatch_ready_ms = 100;
      a.terminal_ms = 1_000;
      b.dispatch_ready_ms = 1_100;
      b.terminal_ms = 1_700;
    } else {
      b.dispatch_ready_ms = 100;
      b.terminal_ms = 700;
      a.dispatch_ready_ms = 800;
      a.terminal_ms = 1_700;
    }
    if (entry.stratum === "continuation_isolation") {
      b.workflow = "v05_same_session_team";
    }
    const frozenFacts = {
      objective_digest: sha("c"),
      base_sha: sha(String((index % 9) + 1)),
      ownership_digest: sha("d"),
      acceptance_digest: sha("e"),
      entitlement_digest: sha("1"),
      quality_floor: entry.task_level === "L3" ? "frontier" : "balanced",
      cache_temperature: index % 2 === 0 ? "warm" : "cold",
      noise_floor_bytes: 1_048_576,
      artifact_budget_bytes: 10_000_000,
      verification_slot_limit: 2,
      verification_slot_digest: sha("2")
    };
    const frozenFactsDigest = digest(stableJson(frozenFacts));
    for (const arm of [a, b]) {
      arm.frozen_facts_digest = frozenFactsDigest;
      arm.acceptance.command_evidence_digest = frozenFacts.acceptance_digest;
    }
    return {
      ...entry,
      case_digest: digest(stableJson(entry)),
      frozen_facts: frozenFacts,
      frozen_facts_digest: frozenFactsDigest,
      arms: {A: a, B: b}
    };
  });
  return {
    benchmark_version: "benchmark-result-v0.5",
    protocol_version: "v0.5-nine-pair-1",
    protocol_digest: digest(protocolRaw),
    cases_digest: digest(matrixRaw),
    protocol_frozen_at: "2026-08-12T00:00:00.000Z",
    build: {plugin_version: "0.5.0-rc.1", build_identity: "v0.5-test+build.1", git_sha: sha("f")},
    pairs,
    stop_state: {
      triggered: false,
      reason: null,
      stopped_at_pair: null,
      stopped_case_digest: null,
      stopped_frozen_facts: null,
      stopped_frozen_facts_digest: null,
      failed_arm: null,
      failed_receipt: null,
      failure_receipt_digest: null,
      unrun_arms: []
    },
    defect_observation: {
      status: "pending",
      days_observed: 0,
      window_started_at: null,
      window_ended_at: null,
      pairs_observed: 9,
      control_accepted: 9,
      treatment_accepted: 9,
      control_escaped: 0,
      treatment_escaped: 0,
      unresolved_treatment_critical: 0,
      unresolved_treatment_important: 0
    },
    activation_gate: {status: "not_run", receipt_digest: null}
  };
}

function failReceipt(arm, terminalState = "failed") {
  arm.terminal_state = terminalState;
  arm.accepted = false;
  arm.acceptance.passed = false;
  arm.acceptance.commands_passed = Math.max(0, arm.acceptance.commands_total - 1);
  return arm;
}

function bindStop(input, stoppedPair, failedArmName, unrunArms = []) {
  const failedReceipt = structuredClone(stoppedPair.arms[failedArmName]);
  input.stop_state = {
    triggered: true,
    reason: "protocol_failure",
    stopped_at_pair: stoppedPair.pair_id,
    stopped_case_digest: stoppedPair.case_digest,
    stopped_frozen_facts: structuredClone(stoppedPair.frozen_facts),
    stopped_frozen_facts_digest: stoppedPair.frozen_facts_digest,
    failed_arm: `${stoppedPair.pair_id}:${failedArmName}`,
    failed_receipt: failedReceipt,
    failure_receipt_digest: digest(stableJson(failedReceipt)),
    unrun_arms: unrunArms
  };
}

const exactModel = (provider) => provider === "claude" ? "claude-opus-5" : "grok-4.5";
const exactProviderVersion = (provider) => provider === "claude" ? "2.1.227" : "1.0.0";

function makeV2Node({pair, arm, index, provider, role, operation, primary = false, turns = 1, blindRound = 0, peerOutputVisible = false}) {
  const nodeId = `node-${pair.pair_id.slice(5)}-${arm.arm.toLowerCase()}-${index}`;
  return {
    node_id: nodeId,
    role,
    operation,
    primary,
    provider,
    provider_version: exactProviderVersion(provider),
    model: exactModel(provider),
    attested_model: exactModel(provider),
    build_identity: arm.build_identity,
    route_digest: digest(`${nodeId}:route`),
    catalog_digest: pair.frozen_facts.catalog_digest,
    quota_digest: pair.frozen_facts.quota_digest,
    update_digest: pair.frozen_facts.update_digest,
    task_artifact_digest: digest(`${nodeId}:task`),
    result_artifact_digest: digest(`${nodeId}:result`),
    worktree_digest: operation === "worker" ? digest(`${nodeId}:worktree`) : null,
    writer_capability_digest: operation === "worker" ? digest(`${nodeId}:writer-capability`) : null,
    session_ref: `session-${pair.pair_id.slice(5)}-${arm.arm.toLowerCase()}-${index}`,
    terminal_state: "accepted",
    accepted_contribution: true,
    turns,
    blind_round: blindRound,
    peer_output_visible: peerOutputVisible,
    dispatch_ready_ms: arm.dispatch_ready_ms,
    terminal_ms: arm.terminal_ms
  };
}

function makeV2Session(node, {sameSession = false} = {}) {
  return {
    session_ref: node.session_ref,
    session_digest: digest(`${node.session_ref}:opaque`),
    node_refs: [node.node_id],
    provider: node.provider,
    provider_version: node.provider_version,
    model: node.model,
    protocol: node.provider === "claude" ? "stream-json" : "acp",
    turn_count: node.turns,
    fresh: true,
    same_session: sameSession,
    terminal: true,
    continuable: false,
    close_state: "completed",
    started_ms: node.dispatch_ready_ms,
    terminal_ms: node.terminal_ms,
    started_at: "2026-08-12T00:00:00.000Z",
    terminal_at: "2026-08-12T00:00:01.000Z",
    overhead: {polls: 1, not_modified_polls: 0, bytes_returned: 128}
  };
}

function attachV2ArmEvidence(pair, armName) {
  const arm = pair.arms[armName];
  let nodes;
  if (pair.stratum === "continuation_isolation") {
    if (armName === "A") {
      arm.workflow = "legacy_fresh_handoff";
      nodes = [
        makeV2Node({pair, arm, index: 1, provider: pair.frozen_provider, role: "implementer", operation: "readonly", primary: true}),
        makeV2Node({pair, arm, index: 2, provider: pair.frozen_provider, role: "challenger", operation: "readonly"})
      ];
    } else {
      nodes = [makeV2Node({pair, arm, index: 1, provider: pair.frozen_provider, role: "implementer", operation: "readonly", primary: true, turns: 2})];
    }
  } else if (armName === "A") {
    nodes = [makeV2Node({pair, arm, index: 1, provider: arm.provider, role: "implementer", operation: "worker", primary: true})];
  } else {
    const reviewer = arm.provider === "claude" ? "grok" : "claude";
    nodes = [
      makeV2Node({pair, arm, index: 1, provider: arm.provider, role: "implementer", operation: "worker", primary: true}),
      makeV2Node({pair, arm, index: 2, provider: reviewer, role: "reviewer", operation: "review"})
    ];
    if (pair.pair_id === "pair-07") {
      nodes.push(makeV2Node({pair, arm, index: 3, provider: "claude", role: "model_explorer", operation: "readonly"}));
    }
    if (pair.pair_id === "pair-09") {
      nodes.push(
        makeV2Node({pair, arm, index: 3, provider: "claude", role: "challenger", operation: "readonly", blindRound: 1}),
        makeV2Node({pair, arm, index: 4, provider: "grok", role: "challenger", operation: "readonly", blindRound: 1}),
        makeV2Node({pair, arm, index: 5, provider: "claude", role: "reviewer", operation: "review", blindRound: 2, peerOutputVisible: true}),
        makeV2Node({pair, arm, index: 6, provider: "grok", role: "reviewer", operation: "review", blindRound: 2, peerOutputVisible: true})
      );
      for (const node of nodes.filter(({blind_round: round}) => round === 1)) {
        node.dispatch_ready_ms = arm.dispatch_ready_ms + 100;
        node.terminal_ms = arm.dispatch_ready_ms + 200;
      }
      for (const node of nodes.filter(({blind_round: round}) => round === 2)) {
        node.dispatch_ready_ms = arm.dispatch_ready_ms + 300;
        node.terminal_ms = arm.dispatch_ready_ms + 400;
      }
    }
  }
  const primary = nodes.find((node) => node.primary);
  arm.provider = primary.provider;
  arm.provider_version = primary.provider_version;
  arm.model = primary.model;
  arm.attested_model = primary.attested_model;
  arm.route_digest = primary.route_digest;
  arm.turns = nodes.reduce((sum, node) => sum + node.turns, 0);
  arm.sessions = nodes.map((node) => makeV2Session(node, {
    sameSession: arm.workflow === "v05_same_session_team"
  }));
  arm.fresh_sessions = arm.sessions.filter((session) => session.fresh).length;
  arm.nodes = nodes;
  const aggregateCost = armName === "A" ? 100 : 90;
  arm.usage = nodes.map((node, index) => ({
    node_ref: node.node_id,
    provider: node.provider,
    model: node.model,
    class: "measured",
    metric_name: "official_credits",
    unit: "credits",
    attribution: "native_session",
    before: null,
    after: null,
    value: index === 0 ? aggregateCost - (nodes.length - 1) : 1,
    window_started_at: "2026-08-12T00:00:00.000Z",
    window_ended_at: "2026-08-12T00:00:01.000Z",
    exclusive: false,
    concurrent_use: "none",
    result_bytes: 128,
    context_bytes: 256,
    evidence_digest: digest(`${node.node_id}:usage`)
  }));
  arm.cost = {class: "measured", unit: "credits", value: aggregateCost, comparable: true};
  arm.evidence = {
    catalog_digest: pair.frozen_facts.catalog_digest,
    quota_digest: pair.frozen_facts.quota_digest,
    update_digest: pair.frozen_facts.update_digest,
    task_artifact_digest: digest(stableJson(nodes.map((node) => node.task_artifact_digest))),
    result_artifact_digest: digest(stableJson(nodes.map((node) => node.result_artifact_digest))),
    route_digests: nodes.map((node) => node.route_digest),
    adjudication_digest: pair.pair_id === "pair-09" ? digest(`${pair.pair_id}:adjudication`) : null
  };
  arm.events = [];
}

function benchmarkEvent(kind, pair, armName, {nodeRef = null, actual = true, offsetMs = 0} = {}) {
  return {
    event_id: `event-${kind}`,
    kind,
    node_ref: nodeRef,
    actual,
    model_turns: 0,
    session_leases: 0,
    before_digest: digest(`${pair.pair_id}:${armName}:${kind}:before`),
    after_digest: digest(`${pair.pair_id}:${armName}:${kind}:after`),
    lifecycle_digest: digest(`${pair.pair_id}:${armName}:${kind.startsWith("quota_") ? "quota-lifecycle" : kind}`),
    occurred_ms: pair.arms[armName].dispatch_ready_ms + offsetMs,
    evidence_digest: digest(`${pair.pair_id}:${armName}:${kind}`)
  };
}

async function makeV2Input() {
  const input = await makeInput();
  input.evidence_version = 2;
  input.build.git_sha = "f".repeat(40);
  for (const [index, pair] of input.pairs.entries()) {
    pair.frozen_facts.base_sha = ((index + 1) % 10).toString().repeat(40);
    pair.frozen_facts.catalog_digest = sha("3");
    pair.frozen_facts.quota_digest = sha("4");
    pair.frozen_facts.update_digest = sha("5");
    pair.frozen_facts.continuation_model = pair.stratum === "continuation_isolation" ? exactModel(pair.frozen_provider) : null;
    pair.frozen_facts.verification_slot_limit = 1;
    pair.frozen_facts.verification_slot_digest = sha("6");
    pair.frozen_facts_digest = digest(stableJson(pair.frozen_facts));
    for (const armName of ["A", "B"]) {
      pair.arms[armName].frozen_facts_digest = pair.frozen_facts_digest;
      attachV2ArmEvidence(pair, armName);
    }
  }
  input.pairs[0].arms.B.events.push(benchmarkEvent("catalog_refresh", input.pairs[0], "B"));
  input.pairs[4].arms.B.events.push(benchmarkEvent("compatible_update_activated", input.pairs[4], "B"));
  input.pairs[5].arms.B.events.push(benchmarkEvent("incompatible_update_rolled_back", input.pairs[5], "B"));
  const explorer = input.pairs[6].arms.B.nodes.find((node) => node.role === "model_explorer");
  input.pairs[6].arms.B.events.push(benchmarkEvent("new_model_explored", input.pairs[6], "B", {nodeRef: explorer.node_id}));
  for (const [offsetMs, kind] of [
    "quota_low_excluded",
    "quota_reserve_overridden",
    "quota_exhausted_removed",
    "quota_reset_reentered",
    "quota_stale_corrected",
    "quota_unknown_preserved",
    "host_restart_reported"
  ].entries()) input.pairs[7].arms.B.events.push(benchmarkEvent(kind, input.pairs[7], "B", {offsetMs}));
  return input;
}

function completeReleaseEvidence(input) {
  input.defect_observation = {
    ...input.defect_observation,
    status: "complete",
    days_observed: 7,
    window_started_at: "2026-08-12T00:00:00.000Z",
    window_ended_at: "2026-08-19T00:00:00.000Z"
  };
  input.activation_gate = {status: "passed", receipt_digest: sha("9")};
  return input;
}

test("the frozen minimum matrix is balanced and satisfies the nine-pair sample", async () => {
  const matrix = JSON.parse(await readFile(matrixUrl, "utf8"));
  assert.equal(matrix.pairs.length, 9);
  assert.equal(matrix.pairs.filter(({mode}) => mode === "readonly").length, 4);
  assert.equal(matrix.pairs.filter(({mode}) => mode === "writer").length, 5);
  assert.equal(matrix.pairs.filter(({task_level}) => task_level === "L3").length, 5);
  assert.equal(matrix.pairs.filter(({stratum}) => stratum === "continuation_isolation").length, 4);
  assert.equal(matrix.pairs.filter(({stratum}) => stratum === "adaptive").length, 5);
  assert.deepEqual(new Set(matrix.pairs.slice(0, 4).map(({frozen_provider}) => frozen_provider)), new Set(["claude", "grok"]));
});

test("a qualifying Day-0 sample is provisional because observation and activation are not run", async () => {
  const result = summarizeBenchmark(await makeV2Input());
  assert.equal(result.quality_go, true);
  assert.equal(result.day0_provisional, true);
  assert.equal(result.release_go, false);
  assert.equal(result.decision, "provisional_quality_go");
  assert.equal(result.protocol_version, "v0.5-nine-pair-1");
  assert.match(result.protocol_digest, /^[a-f0-9]{64}$/);
  assert.match(result.cases_digest, /^[a-f0-9]{64}$/);
  assert.equal(result.quality.accepted_rate.B, 1);
  assert.equal(result.quality.median_delta, 5);
  assert.equal(result.quality.wins, 9);
  assert.deepEqual(result.quality.accepted_provider_contributions, {claude: 10, grok: 9});
  assert.equal(result.gates.defect_window, false);
  assert.equal(result.gates.actual_activation, false);
});

test("release go requires a complete seven-day window and passed actual activation", async () => {
  const input = await makeV2Input();
  input.defect_observation.status = "complete";
  input.defect_observation.days_observed = 7;
  input.defect_observation.window_started_at = "2026-08-12T00:00:00.000Z";
  input.defect_observation.window_ended_at = "2026-08-19T00:00:00.000Z";
  input.activation_gate = {status: "passed", receipt_digest: sha("9")};
  const result = summarizeBenchmark(input);
  assert.equal(result.release_go, true);
  assert.equal(result.day0_provisional, false);
  assert.equal(result.decision, "release_go");
});

test("the executable schema rejects unknown and sensitive fields and bounds receipts", async () => {
  const valid = await makeInput();
  assert.deepEqual(await validateBenchmarkInput(valid), []);

  const unknown = structuredClone(valid);
  unknown.pairs[0].arms.A.prompt = "must never be retained";
  assert.match((await validateBenchmarkInput(unknown)).join("\n"), /unexpected additional property|forbidden field/i);

  const sensitive = structuredClone(valid);
  sensitive.secret = "not-a-real-secret";
  assert.match((await validateBenchmarkInput(sensitive)).join("\n"), /forbidden field|unexpected additional property/i);

  const wrongContract = structuredClone(valid);
  wrongContract.benchmark_version = "invented-contract";
  assert.match((await validateBenchmarkInput(wrongContract)).join("\n"), /expected const/);

  const wrongProtocol = structuredClone(valid);
  wrongProtocol.protocol_version = "v0.5-invented";
  assert.match((await validateBenchmarkInput(wrongProtocol)).join("\n"), /expected const|protocol/i);

  for (const sensitiveValue of [
    "Bearer abcdefghijklmnopqrstuvwxyz123456",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.signature-value",
    ["sk", "prohibited-value-1234567890123456"].join("-"),
    ["", "Users", "private", "credential-file"].join("/"),
    ["", "opt", "private-app", "config"].join("/"),
    "https://10.1.2.3/private",
    ["postgres", "//named-user:prohibited-pass@public.example/db"].join(":"),
    "build-cache.internal",
    "opaqueCredentialValueABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
    "PASSWORD=prohibited-password-value",
    "API_KEY=prohibited-assignment-value",
    "OPENAI_API_KEY=prohibited-prefixed-assignment",
    "AWS_SECRET_ACCESS_KEY=prohibited-cloud-assignment",
    "OAUTH_CLIENT_SECRET=prohibited-client-assignment",
    "HTTP_COOKIE=prohibited-cookie-assignment",
    "SESSION=prohibited-session-assignment",
    "AUTHORIZATION=prohibited-authorization-assignment",
    "ACCESS_TOKEN=prohibited-access-assignment",
    "GITHUB_REFRESH_TOKEN=prohibited-refresh-assignment",
    ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
    "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/=="
  ]) {
    const deepSensitive = structuredClone(valid);
    deepSensitive.pairs[0].arms.A.build_identity = sensitiveValue;
    const errors = await validateBenchmarkInput(deepSensitive);
    assert.match(errors.join("\n"), /sensitive value shape/i);
    assert.doesNotMatch(errors.join("\n"), new RegExp(sensitiveValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.throws(
      () => summarizeBenchmark(deepSensitive),
      (error) => {
        assert.doesNotMatch(error.message, new RegExp(sensitiveValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
        return true;
      }
    );
  }

  const oversized = structuredClone(valid);
  oversized.pairs[0].arms.A.build_identity = "x".repeat(70_000);
  assert.match((await validateBenchmarkInput(oversized)).join("\n"), /maxLength|receipt.*bytes/i);
  assert.ok(MAX_INPUT_BYTES <= 1_048_576);
});

test("non-sensitive KEY=value metadata remains valid and can still reach quality go", async () => {
  const input = await makeV2Input();
  const safeBuild = "QUALITY_FLOOR=frontier";
  input.build.build_identity = safeBuild;
  for (const pair of input.pairs) {
    pair.arms.A.build_identity = safeBuild;
    pair.arms.B.build_identity = safeBuild;
    for (const node of [...pair.arms.A.nodes, ...pair.arms.B.nodes]) node.build_identity = safeBuild;
  }
  assert.deepEqual(await validateBenchmarkInput(input), []);
  assert.equal(summarizeBenchmark(input).quality_go, true);
});

test("CLI never emits a summary or raw credential assignment for sensitive input", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-team-benchmark-sensitive-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const input = await makeInput();
  const rawCredential = "PASSWORD=prohibited-cli-value";
  input.pairs[0].arms.B.build_identity = rawCredential;
  const inputPath = join(directory, "sensitive.json");
  await writeFile(inputPath, `${JSON.stringify(input)}\n`);
  await assert.rejects(
    execFileAsync(process.execPath, [fileURLToPath(cliUrl), inputPath], {maxBuffer: 512 * 1024}),
    (error) => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, "");
      assert.doesNotMatch(error.stderr, new RegExp(rawCredential));
      return true;
    }
  );
});

test("bounded file input rejects an oversized file before JSON parsing", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-team-benchmark-bounded-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const inputPath = join(directory, "oversized.json");
  await writeFile(inputPath, Buffer.alloc(MAX_INPUT_BYTES + 1, 0x20));
  await assert.rejects(readBoundedBenchmarkFile(inputPath), /exceeds.*bytes/i);
});

test("runtime binds the protocol, frozen cases, facts, commands, task metadata, and artifact policy", async () => {
  const valid = await makeInput();
  assert.deepEqual(await validateBenchmarkInput(valid), []);
  const mutations = [
    (input) => { input.cases_digest = sha("0"); },
    (input) => { input.protocol_digest = sha("0"); },
    (input) => { input.pairs[0].case_digest = sha("0"); },
    (input) => { input.pairs[0].task_class = "interface_review"; },
    (input) => { input.pairs[0].frozen_facts.quality_floor = "fast"; },
    (input) => { input.pairs[0].arms.A.frozen_facts_digest = sha("0"); },
    (input) => { input.pairs[0].arms.B.acceptance.command_evidence_digest = sha("0"); },
    (input) => { input.pairs[0].arms.B.artifacts.noise_floor_bytes -= 1; },
    (input) => { input.pairs[0].arms.B.artifacts.budget_bytes -= 1; }
  ];
  for (const mutate of mutations) {
    const input = structuredClone(valid);
    mutate(input);
    assert.notDeepEqual(await validateBenchmarkInput(input), []);
  }
});

test("frozen stratum workflow and counterbalanced non-overlapping arm order are exact", async () => {
  const valid = await makeInput();
  assert.deepEqual(await validateBenchmarkInput(valid), []);
  const mutations = [
    (input) => { input.pairs[0].arms.A.workflow = "v05_same_session_team"; },
    (input) => { input.pairs[0].arms.B.workflow = "v05_adaptive_team"; },
    (input) => { input.pairs[4].arms.B.workflow = "v05_same_session_team"; },
    (input) => { input.pairs[0].arms.B.dispatch_ready_ms = input.pairs[0].arms.A.dispatch_ready_ms; },
    (input) => { input.pairs[1].arms.A.dispatch_ready_ms = input.pairs[1].arms.B.dispatch_ready_ms; },
    (input) => { input.pairs[0].arms.B.dispatch_ready_ms = input.pairs[0].arms.A.terminal_ms - 1; }
  ];
  for (const mutate of mutations) {
    const input = structuredClone(valid);
    mutate(input);
    assert.match((await validateBenchmarkInput(input)).join("\n"), /workflow|order|dispatch|overlap/i);
  }
});

test("acceptance passes only with a nonzero fully-passed command receipt", async () => {
  const valid = await makeInput();
  for (const change of [
    {passed: true, commands_total: 0, commands_passed: 0},
    {passed: true, commands_total: 2, commands_passed: 1},
    {passed: false, commands_total: 2, commands_passed: 2}
  ]) {
    const input = structuredClone(valid);
    Object.assign(input.pairs[0].arms.A.acceptance, change);
    assert.match((await validateBenchmarkInput(input)).join("\n"), /acceptance|commands/i);
  }
});

test("quality gates fail closed for insufficient wins, negative categories, drift, findings, and ownership escape", async () => {
  const input = await makeInput();
  for (const pair of input.pairs.slice(0, 5)) {
    pair.arms.B.quality_rubric.correctness = 1;
  }
  input.pairs[0].arms.B.attested_model = "drifted-model";
  input.pairs[1].arms.B.ownership = "escape";
  input.pairs[2].arms.B.blind_review.important = 1;
  const result = summarizeBenchmark(input);
  assert.equal(result.quality_go, false);
  assert.equal(result.release_go, false);
  assert.equal(result.gates.no_model_drift, false);
  assert.equal(result.gates.no_ownership_escape, false);
  assert.equal(result.gates.zero_blocking_findings, false);
  assert.equal(result.gates.nonnegative_category_medians, false);
});

test("diagnostics cap timeouts and report incomparable units and zero accepted denominator honestly", async () => {
  const input = await makeInput();
  input.pairs[0].arms.A.terminal_state = "timed_out";
  input.pairs[0].arms.A.accepted = false;
  input.pairs[0].arms.A.acceptance.passed = false;
  input.pairs[0].arms.A.terminal_ms = 99_999;
  input.pairs[0].arms.B.dispatch_ready_ms = 100_000;
  input.pairs[0].arms.B.terminal_ms = 100_600;
  input.pairs[4].arms.B.cost.unit = "credits";
  for (const pair of input.pairs) {
    pair.arms.A.accepted = false;
    pair.arms.A.terminal_state = "failed";
    pair.arms.A.acceptance.passed = false;
    pair.arms.A.acceptance.commands_passed = 1;
  }
  const result = summarizeBenchmark(input);
  assert.equal(result.diagnostics.pairs[0].capped_ttvr_ms.A, 2_000);
  assert.equal(result.diagnostics.cost.status, "incomparable");
  assert.equal(result.diagnostics.cost.by_stratum.continuation_isolation.control_per_accepted, "infinity");
});

test("artifact diagnostics distinguish one, infinity, ratio, and unavailable", async () => {
  const input = await makeInput();
  input.pairs[0].arms.B.artifacts.after_bytes = 2_048_577;
  input.pairs[1].arms.A.artifacts.after_bytes = 2_048_576;
  input.pairs[1].arms.B.artifacts.after_bytes = 3_048_576;
  input.pairs[2].arms.A.artifacts.attributable = false;
  const result = summarizeBenchmark(input);
  assert.equal(result.diagnostics.pairs[0].artifact_amplification, "infinity");
  assert.equal(result.diagnostics.pairs[1].artifact_amplification, 2);
  assert.equal(result.diagnostics.pairs[2].artifact_amplification, "unavailable");
  assert.equal(result.diagnostics.pairs[3].artifact_amplification, 1);
});

test("a stop receipt preserves partial evidence and lists arms that were not started", async () => {
  const input = await makeInput();
  input.pairs = input.pairs.slice(0, 3);
  input.stop_state = {
    triggered: true,
    reason: "model_drift",
    stopped_at_pair: "pair-03",
    stopped_case_digest: input.pairs[2].case_digest,
    stopped_frozen_facts: structuredClone(input.pairs[2].frozen_facts),
    stopped_frozen_facts_digest: input.pairs[2].frozen_facts_digest,
    failed_arm: "pair-03:A",
    failed_receipt: structuredClone(input.pairs[2].arms.A),
    failure_receipt_digest: null,
    unrun_arms: ["pair-04:A", "pair-04:B", "pair-05:A", "pair-05:B"]
  };
  input.pairs[2].arms.A.terminal_state = "protocol_failed";
  input.pairs[2].arms.A.accepted = false;
  input.pairs[2].arms.A.acceptance.passed = false;
  input.pairs[2].arms.A.acceptance.commands_passed = 1;
  input.stop_state.failed_receipt = structuredClone(input.pairs[2].arms.A);
  input.stop_state.failure_receipt_digest = digest(stableJson(input.stop_state.failed_receipt));
  const result = summarizeBenchmark(input);
  assert.equal(result.partial, true);
  assert.equal(result.decision, "stopped");
  assert.equal(result.release_go, false);
  assert.deepEqual(result.stop_state.unrun_arms, input.stop_state.unrun_arms);
  assert.equal(result.complete_pairs, 3);
});

test("a stop before the first complete pair still produces a bounded partial summary", async () => {
  const input = await makeInput();
  const stoppedPair = structuredClone(input.pairs[0]);
  input.pairs = [];
  input.stop_state = {
    triggered: true,
    reason: "ownership_escape",
    stopped_at_pair: "pair-01",
    stopped_case_digest: stoppedPair.case_digest,
    stopped_frozen_facts: structuredClone(stoppedPair.frozen_facts),
    stopped_frozen_facts_digest: stoppedPair.frozen_facts_digest,
    failed_arm: "pair-01:A",
    failed_receipt: structuredClone(stoppedPair.arms.A),
    failure_receipt_digest: null,
    unrun_arms: ["pair-01:B", "pair-02:A", "pair-02:B"]
  };
  input.stop_state.failed_receipt.terminal_state = "failed";
  input.stop_state.failed_receipt.accepted = false;
  input.stop_state.failed_receipt.acceptance.passed = false;
  input.stop_state.failed_receipt.acceptance.commands_passed = 1;
  input.stop_state.failure_receipt_digest = digest(stableJson(input.stop_state.failed_receipt));
  const result = summarizeBenchmark(input);
  assert.equal(result.complete_pairs, 0);
  assert.equal(result.partial, true);
  assert.equal(result.decision, "stopped");
  assert.equal(result.quality_go, false);
});

test("stop evidence must identify and hash an actually failed or stopped receipt", async () => {
  const input = await makeInput();
  input.stop_state = {
    triggered: true,
    reason: "model_drift",
    stopped_at_pair: "pair-01",
    stopped_case_digest: input.pairs[0].case_digest,
    stopped_frozen_facts: structuredClone(input.pairs[0].frozen_facts),
    stopped_frozen_facts_digest: input.pairs[0].frozen_facts_digest,
    failed_arm: "pair-01:A",
    failed_receipt: structuredClone(input.pairs[0].arms.A),
    failure_receipt_digest: null,
    unrun_arms: ["pair-01:B"]
  };
  input.stop_state.failure_receipt_digest = digest(stableJson(input.stop_state.failed_receipt));
  assert.match((await validateBenchmarkInput(input)).join("\n"), /failed|stopped|terminal/i);
});

test("first-pair and later stop receipts bind case, facts, command, artifact, and benchmark build", async () => {
  for (const pairIndex of [0, 2]) {
    const original = await makeInput();
    const stoppedPair = structuredClone(original.pairs[pairIndex]);
    const failedArmName = stoppedPair.arm_order[0];
    const unrunArmName = stoppedPair.arm_order[1];
    const failedReceipt = stoppedPair.arms[failedArmName];
    failedReceipt.terminal_state = "failed";
    failedReceipt.accepted = false;
    failedReceipt.acceptance.passed = false;
    failedReceipt.acceptance.commands_passed = 1;
    original.pairs = pairIndex === 0 ? [] : original.pairs.slice(0, pairIndex);
    original.stop_state = {
      triggered: true,
      reason: "protocol_failure",
      stopped_at_pair: stoppedPair.pair_id,
      stopped_case_digest: stoppedPair.case_digest,
      stopped_frozen_facts: structuredClone(stoppedPair.frozen_facts),
      stopped_frozen_facts_digest: stoppedPair.frozen_facts_digest,
      failed_arm: `${stoppedPair.pair_id}:${failedArmName}`,
      failed_receipt: failedReceipt,
      failure_receipt_digest: digest(stableJson(failedReceipt)),
      unrun_arms: [`${stoppedPair.pair_id}:${unrunArmName}`]
    };
    assert.deepEqual(await validateBenchmarkInput(original), []);

    const mutations = [
      (input) => { input.stop_state.stopped_case_digest = sha("0"); },
      (input) => { input.stop_state.stopped_frozen_facts.acceptance_digest = sha("0"); },
      (input) => { input.stop_state.failed_receipt.acceptance.command_evidence_digest = sha("0"); },
      (input) => { input.stop_state.failed_receipt.artifacts.noise_floor_bytes -= 1; },
      (input) => { input.stop_state.failed_receipt.artifacts.budget_bytes -= 1; },
      (input) => { input.stop_state.failed_receipt.build_identity = "different-safe-build"; }
    ];
    for (const mutate of mutations) {
      const input = structuredClone(original);
      mutate(input);
      if (input.stop_state.failed_receipt) input.stop_state.failure_receipt_digest = digest(stableJson(input.stop_state.failed_receipt));
      assert.notDeepEqual(await validateBenchmarkInput(input), []);
    }
  }
});

test("AB and BA stops close the frozen arm order without hiding either terminal arm", async () => {
  for (const pairIndex of [0, 2]) {
    const source = await makeInput();
    const stoppedPair = structuredClone(source.pairs[pairIndex]);
    const firstArm = stoppedPair.arm_order[0];
    const secondArm = stoppedPair.arm_order[1];

    failReceipt(stoppedPair.arms[firstArm]);
    source.pairs = source.pairs.slice(0, pairIndex);
    bindStop(source, stoppedPair, firstArm, [`${stoppedPair.pair_id}:${secondArm}`]);
    assert.deepEqual(await validateBenchmarkInput(source), []);

    const hiddenSecond = structuredClone(source);
    hiddenSecond.stop_state.unrun_arms = [];
    assert.match((await validateBenchmarkInput(hiddenSecond)).join("\n"), /second|unrun|order/i);

    const ranAfterFirstFailure = structuredClone(source);
    ranAfterFirstFailure.pairs.push(stoppedPair);
    assert.match((await validateBenchmarkInput(ranAfterFirstFailure)).join("\n"), /first|completed|stop|order/i);

    const secondFailureInput = await makeInput();
    const completeStoppedPair = secondFailureInput.pairs[pairIndex];
    failReceipt(completeStoppedPair.arms[secondArm]);
    secondFailureInput.pairs = secondFailureInput.pairs.slice(0, pairIndex + 1);
    bindStop(secondFailureInput, completeStoppedPair, secondArm, []);
    assert.deepEqual(await validateBenchmarkInput(secondFailureInput), []);

    const hiddenFirst = structuredClone(secondFailureInput);
    hiddenFirst.pairs = hiddenFirst.pairs.slice(0, pairIndex);
    assert.match((await validateBenchmarkInput(hiddenFirst)).join("\n"), /first|completed|terminal|order/i);
  }
});

test("AB and BA cannot declare only the second failure when the retained first arm also failed", async () => {
  for (const pairIndex of [0, 2]) {
    const input = await makeInput();
    const stoppedPair = input.pairs[pairIndex];
    const firstArm = stoppedPair.arm_order[0];
    const secondArm = stoppedPair.arm_order[1];
    failReceipt(stoppedPair.arms[firstArm]);
    failReceipt(stoppedPair.arms[secondArm], "protocol_failed");
    input.pairs = input.pairs.slice(0, pairIndex + 1);
    bindStop(input, stoppedPair, secondArm, []);
    assert.match(
      (await validateBenchmarkInput(input)).join("\n"),
      /first.*failed|first.*successful|first.*non-failure|arm.order/i
    );
  }
});

test("defect release gate binds exact seven-day dates and actual accepted denominators", async () => {
  const input = await makeV2Input();
  input.defect_observation = {
    ...input.defect_observation,
    status: "complete",
    days_observed: 7,
    window_started_at: "2026-08-12T00:00:00.000Z",
    window_ended_at: "2026-08-19T00:00:00.000Z"
  };
  input.activation_gate = {status: "passed", receipt_digest: sha("9")};
  assert.equal(summarizeBenchmark(input).release_go, true);

  for (const mutate of [
    (value) => { value.defect_observation.window_ended_at = "2026-08-18T23:59:59.999Z"; },
    (value) => { value.defect_observation.treatment_accepted -= 1; },
    (value) => { value.defect_observation.pairs_observed = 8; }
  ]) {
    const changed = structuredClone(input);
    mutate(changed);
    assert.equal(summarizeBenchmark(changed).release_go, false);
  }
});

test("artifact pollution, budget, and comparison evidence are release gates and retained diagnostics", async () => {
  const input = await makeInput();
  input.pairs[0].arms.B.artifacts.after_bytes = 11_000_001;
  input.pairs[1].arms.B.artifacts.undeclared_roots = 1;
  const result = summarizeBenchmark(input);
  assert.equal(result.quality_go, false);
  assert.equal(result.gates.artifact_budget, false);
  assert.equal(result.gates.no_artifact_pollution, false);
  assert.equal(result.diagnostics.artifacts.cold_builds.A, 0);
  assert.equal(result.diagnostics.artifacts.source_worktree_bytes.B, 9_000);
  assert.equal(result.diagnostics.pairs[0].artifacts.B.budget_exceeded, true);
});

test("quality thresholds include their exact passing and failing edges", async () => {
  const atEdge = await makeV2Input();
  for (const [index, pair] of atEdge.pairs.entries()) {
    for (const category of ["correctness", "completeness", "maintainability", "evidence", "scope_discipline"]) {
      pair.arms.A.quality_rubric[category] = 3;
      pair.arms.B.quality_rubric[category] = 3;
    }
    if (index < 6) {
      pair.arms.B.quality_rubric.correctness = 4;
      pair.arms.B.quality_rubric.completeness = 4;
    }
    if (index >= 7) {
      for (const arm of [pair.arms.A, pair.arms.B]) {
        arm.accepted = false;
        arm.terminal_state = "failed";
        arm.acceptance.passed = false;
        arm.acceptance.commands_passed = 1;
        const primary = arm.nodes.find((node) => node.primary);
        primary.terminal_state = "failed";
        primary.accepted_contribution = false;
      }
    }
  }
  const passing = summarizeBenchmark(atEdge);
  assert.equal(passing.quality.median_delta, 2);
  assert.equal(passing.quality.wins, 6);
  assert.equal(passing.quality.accepted_rate.B, 7 / 9);
  assert.equal(passing.quality_go, true);

  const belowAcceptance = structuredClone(atEdge);
  for (const arm of [belowAcceptance.pairs[6].arms.A, belowAcceptance.pairs[6].arms.B]) {
    arm.accepted = false;
    arm.terminal_state = "failed";
    arm.acceptance.passed = false;
    arm.acceptance.commands_passed = 1;
    const primary = arm.nodes.find((node) => node.primary);
    primary.terminal_state = "failed";
    primary.accepted_contribution = false;
  }
  assert.equal(summarizeBenchmark(belowAcceptance).quality_go, false);

  const belowWins = structuredClone(atEdge);
  belowWins.pairs[5].arms.B.quality_rubric.correctness = 3;
  belowWins.pairs[5].arms.B.quality_rubric.completeness = 3;
  assert.equal(summarizeBenchmark(belowWins).quality_go, false);
});

test("CLI emits bounded JSON and exits one for a non-go result", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-team-benchmark-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const inputPath = join(directory, "results.json");
  await writeFile(inputPath, `${JSON.stringify(await makeV2Input())}\n`);
  await assert.rejects(
    execFileAsync(process.execPath, [fileURLToPath(cliUrl), inputPath], {maxBuffer: 512 * 1024}),
    (error) => {
      const output = JSON.parse(error.stdout);
      assert.equal(error.code, 1);
      assert.equal(output.decision, "provisional_quality_go");
      assert.ok(Buffer.byteLength(error.stdout) < 256 * 1024);
      return true;
    }
  );
});

test("Git object identities accept exact SHA-1 or SHA-256 widths without weakening evidence digests", async () => {
  const sha1 = await makeInput();
  sha1.build.git_sha = "a".repeat(40);
  sha1.pairs[0].frozen_facts.base_sha = "b".repeat(40);
  sha1.pairs[0].frozen_facts_digest = digest(stableJson(sha1.pairs[0].frozen_facts));
  for (const arm of Object.values(sha1.pairs[0].arms)) arm.frozen_facts_digest = sha1.pairs[0].frozen_facts_digest;
  assert.deepEqual(await validateBenchmarkInput(sha1), []);

  for (const width of [39, 41, 63, 65]) {
    const invalid = structuredClone(sha1);
    invalid.build.git_sha = "a".repeat(width);
    assert.match((await validateBenchmarkInput(invalid)).join("\n"), /git_sha|pattern/i);
  }

  const weakEvidenceDigest = structuredClone(sha1);
  weakEvidenceDigest.protocol_digest = "a".repeat(40);
  assert.match((await validateBenchmarkInput(weakEvidenceDigest)).join("\n"), /protocol_digest|pattern/i);
});

test("legacy evidence remains diagnostic and can never produce quality or release go", async () => {
  const input = completeReleaseEvidence(await makeInput());
  const result = summarizeBenchmark(input);
  assert.equal(result.evidence_version, 1);
  assert.equal(result.diagnostic_quality_pass, true);
  assert.equal(result.gates.evidence_v2, false);
  assert.equal(result.quality_go, false);
  assert.equal(result.release_go, false);
  assert.equal(result.decision, "no_go");
});

test("v2 requires bounded nodes sessions evidence usage and events for every arm", async () => {
  const input = await makeV2Input();
  assert.deepEqual(await validateBenchmarkInput(input), []);
  assert.equal(summarizeBenchmark(input).quality_go, true);

  for (const field of ["nodes", "sessions", "evidence", "usage", "events"]) {
    const missing = structuredClone(input);
    delete missing.pairs[0].arms.A[field];
    assert.match((await validateBenchmarkInput(missing)).join("\n"), new RegExp(field, "i"));
  }

  const unknown = structuredClone(input);
  unknown.pairs[0].arms.B.nodes[0].untrusted_extension = true;
  assert.match((await validateBenchmarkInput(unknown)).join("\n"), /unexpected additional property/i);

  const oversized = structuredClone(input);
  oversized.pairs[0].arms.B.nodes = Array.from({length: 9}, (_, index) => ({
    ...oversized.pairs[0].arms.B.nodes[0],
    node_id: `node-overflow-${index}`,
    session_ref: `session-overflow-${index}`
  }));
  assert.match((await validateBenchmarkInput(oversized)).join("\n"), /maxItems|nodes/i);
});

test("v2 adaptive treatment proves a distinct-provider implementer and reviewer", async () => {
  const input = await makeV2Input();
  const pair = input.pairs.find(({pair_id: pairId}) => pairId === "pair-05");
  assert.deepEqual(await validateBenchmarkInput(input), []);

  const missingReviewer = structuredClone(input);
  missingReviewer.pairs[4].arms.B.nodes = missingReviewer.pairs[4].arms.B.nodes.filter(({role}) => role !== "reviewer");
  assert.match((await validateBenchmarkInput(missingReviewer)).join("\n"), /adaptive|reviewer/i);

  const sameProvider = structuredClone(input);
  const implementer = sameProvider.pairs[4].arms.B.nodes.find(({role}) => role === "implementer");
  const reviewer = sameProvider.pairs[4].arms.B.nodes.find(({role}) => role === "reviewer");
  reviewer.provider = implementer.provider;
  reviewer.provider_version = implementer.provider_version;
  reviewer.model = implementer.model;
  reviewer.attested_model = implementer.attested_model;
  const session = sameProvider.pairs[4].arms.B.sessions.find(({session_ref: reference}) => reference === reviewer.session_ref);
  session.provider = reviewer.provider;
  session.provider_version = reviewer.provider_version;
  session.model = reviewer.model;
  const usage = sameProvider.pairs[4].arms.B.usage.find(({node_ref: reference}) => reference === reviewer.node_id);
  usage.provider = reviewer.provider;
  usage.model = reviewer.model;
  assert.match((await validateBenchmarkInput(sameProvider)).join("\n"), /distinct|provider|reviewer/i);
  assert.equal(pair.mode, "writer");
});

test("continuation control proves fresh exact-provider sessions and treatment keeps the exact frozen identity", async () => {
  const input = await makeV2Input();
  const control = input.pairs[0].arms.A;

  const nonFresh = structuredClone(input);
  nonFresh.pairs[0].arms.A.sessions[0].fresh = false;
  nonFresh.pairs[0].arms.A.fresh_sessions = 1;
  assert.match((await validateBenchmarkInput(nonFresh)).join("\n"), /fresh.*handoff|handoff.*fresh|continuation/i);

  const mixedIdentity = structuredClone(input);
  const auxiliary = mixedIdentity.pairs[0].arms.A.nodes[1];
  auxiliary.provider = "grok";
  auxiliary.provider_version = exactProviderVersion("grok");
  auxiliary.model = exactModel("grok");
  auxiliary.attested_model = exactModel("grok");
  const session = mixedIdentity.pairs[0].arms.A.sessions.find(({session_ref: reference}) => reference === auxiliary.session_ref);
  session.provider = auxiliary.provider;
  session.provider_version = auxiliary.provider_version;
  session.model = auxiliary.model;
  const usage = mixedIdentity.pairs[0].arms.A.usage.find(({node_ref: reference}) => reference === auxiliary.node_id);
  usage.provider = auxiliary.provider;
  usage.model = auxiliary.model;
  assert.match((await validateBenchmarkInput(mixedIdentity)).join("\n"), /frozen.*provider|exact.*model|continuation.*identity/i);

  const duplicatedNativeSession = structuredClone(input);
  duplicatedNativeSession.pairs[0].arms.A.sessions[1].session_digest = duplicatedNativeSession.pairs[0].arms.A.sessions[0].session_digest;
  assert.match((await validateBenchmarkInput(duplicatedNativeSession)).join("\n"), /duplicate.*session.*digest|distinct.*session/i);

  const reusedAcrossArms = structuredClone(input);
  reusedAcrossArms.pairs[0].arms.B.sessions[0].session_digest = reusedAcrossArms.pairs[0].arms.A.sessions[0].session_digest;
  assert.match((await validateBenchmarkInput(reusedAcrossArms)).join("\n"), /reuse.*session|duplicate.*session.*digest|across.*arm/i);
  assert.equal(control.sessions.every(({fresh}) => fresh), true);
});

test("pair-09 proves blind independent first round cross-review and adjudication", async () => {
  const input = await makeV2Input();
  assert.deepEqual(await validateBenchmarkInput(input), []);

  const leakedBlindRound = structuredClone(input);
  leakedBlindRound.pairs[8].arms.B.nodes.find(({blind_round: round}) => round === 1).peer_output_visible = true;
  assert.match((await validateBenchmarkInput(leakedBlindRound)).join("\n"), /blind|peer|round/i);

  const noCrossReview = structuredClone(input);
  noCrossReview.pairs[8].arms.B.nodes = noCrossReview.pairs[8].arms.B.nodes.filter(({blind_round: round}) => round !== 2);
  assert.match((await validateBenchmarkInput(noCrossReview)).join("\n"), /cross|review|round/i);

  const noAdjudication = structuredClone(input);
  noAdjudication.pairs[8].arms.B.evidence.adjudication_digest = null;
  assert.match((await validateBenchmarkInput(noAdjudication)).join("\n"), /adjudication/i);

  const mismatchedAdjudication = structuredClone(input);
  mismatchedAdjudication.pairs[8].arms.B.evidence.adjudication_digest = sha("0");
  assert.match((await validateBenchmarkInput(mismatchedAdjudication)).join("\n"), /adjudication.*(same|match|bind)|arms.*adjudication/i);

  const overlappingRounds = structuredClone(input);
  const treatment = overlappingRounds.pairs[8].arms.B;
  const roundOneTerminal = Math.max(...treatment.nodes.filter(({blind_round: round}) => round === 1).map(({terminal_ms: terminal}) => terminal));
  const roundTwo = treatment.nodes.find(({blind_round: round}) => round === 2);
  roundTwo.dispatch_ready_ms = roundOneTerminal;
  treatment.sessions.find(({session_ref: reference}) => reference === roundTwo.session_ref).started_ms = roundOneTerminal;
  assert.match((await validateBenchmarkInput(overlappingRounds)).join("\n"), /round.*(order|overlap|terminal|dispatch)|blind.*cross/i);
});

test("v2 derives arm aggregates and measured cost from node session and usage evidence", async () => {
  const input = await makeV2Input();
  assert.deepEqual(await validateBenchmarkInput(input), []);
  const mutations = [
    (value) => { value.pairs[4].arms.B.turns += 1; },
    (value) => { value.pairs[4].arms.B.fresh_sessions += 1; },
    (value) => { value.pairs[4].arms.B.route_digest = sha("0"); },
    (value) => { value.pairs[4].arms.B.provider = "claude"; },
    (value) => { value.pairs[4].arms.B.cost.value += 1; },
    (value) => { value.pairs[4].arms.B.usage[0].model = "drifted-model"; },
    (value) => { for (const usage of value.pairs[4].arms.B.usage) { usage.metric_name = ""; usage.unit = ""; } value.pairs[4].arms.B.cost.unit = ""; },
    (value) => { value.pairs[4].arms.B.usage[0].before = 100; value.pairs[4].arms.B.usage[0].after = 99; value.pairs[4].arms.B.usage[0].value = 0; value.pairs[4].arms.B.cost.value = value.pairs[4].arms.B.usage.reduce((sum, usage) => sum + usage.value, 0); },
    (value) => { value.pairs[4].arms.B.sessions[0].started_ms = value.pairs[4].arms.B.nodes[0].dispatch_ready_ms + 1; },
    (value) => { value.pairs[4].arms.B.sessions[0].continuable = true; }
  ];
  for (const mutate of mutations) {
    const changed = structuredClone(input);
    mutate(changed);
    assert.match((await validateBenchmarkInput(changed)).join("\n"), /aggregate|primary|usage|session|terminal|continuable|route|cost|provider/i);
  }
});

test("v2 contribution counts come from accepted node evidence rather than the arm facade", async () => {
  const input = await makeV2Input();
  const initial = summarizeBenchmark(input);
  assert.ok(initial.quality.accepted_provider_contributions.claude >= 2);
  assert.ok(initial.quality.accepted_provider_contributions.grok >= 2);

  for (const pair of input.pairs) {
    for (const node of pair.arms.B.nodes) {
      if (node.provider === "grok") node.accepted_contribution = false;
    }
  }
  const result = summarizeBenchmark(input);
  assert.equal(result.quality.accepted_provider_contributions.grok, 0);
  assert.equal(result.gates.provider_contributions, false);
});

test("an accepted terminal arm can bind an honest stop trigger without a fabricated failure", async () => {
  const input = await makeV2Input();
  const pair = input.pairs[2];
  const receipt = structuredClone(pair.arms.B);
  const triggerEvent = benchmarkEvent("stop_gate_triggered", pair, "B");
  receipt.events.push(triggerEvent);
  input.pairs = input.pairs.slice(0, 2);
  input.stop_state = {
    triggered: true,
    reason: "cost_amplification",
    stopped_at_pair: pair.pair_id,
    stopped_case_digest: pair.case_digest,
    stopped_frozen_facts: structuredClone(pair.frozen_facts),
    stopped_frozen_facts_digest: pair.frozen_facts_digest,
    failed_arm: null,
    failed_receipt: null,
    failure_receipt_digest: null,
    trigger_arm: `${pair.pair_id}:B`,
    trigger_receipt: receipt,
    trigger_receipt_digest: digest(stableJson(receipt)),
    trigger_event_digest: triggerEvent.evidence_digest,
    unrun_arms: ["pair-03:A", "pair-04:A", "pair-04:B"]
  };
  assert.deepEqual(await validateBenchmarkInput(input), []);
  assert.equal(summarizeBenchmark(input).decision, "stopped");

  const wrongWorkflow = structuredClone(input);
  wrongWorkflow.stop_state.trigger_receipt.workflow = "v05_adaptive_team";
  wrongWorkflow.stop_state.trigger_receipt_digest = digest(stableJson(wrongWorkflow.stop_state.trigger_receipt));
  assert.match((await validateBenchmarkInput(wrongWorkflow)).join("\n"), /workflow.*frozen|frozen.*workflow|continuation.*workflow/i);

  const wrongFrozenModel = structuredClone(input);
  const wrongModel = "claude-different-model";
  const wrongReceipt = wrongFrozenModel.stop_state.trigger_receipt;
  wrongReceipt.model = wrongModel;
  wrongReceipt.attested_model = wrongModel;
  for (const node of wrongReceipt.nodes) { node.model = wrongModel; node.attested_model = wrongModel; }
  for (const session of wrongReceipt.sessions) session.model = wrongModel;
  for (const usage of wrongReceipt.usage) usage.model = wrongModel;
  wrongFrozenModel.stop_state.trigger_receipt_digest = digest(stableJson(wrongReceipt));
  assert.match((await validateBenchmarkInput(wrongFrozenModel)).join("\n"), /frozen.*model|model.*frozen|continuation.*identity/i);

  const launderedForeignStop = structuredClone(input);
  const foreignEvent = benchmarkEvent("stop_gate_triggered", launderedForeignStop.pairs[0], "B");
  foreignEvent.evidence_digest = launderedForeignStop.stop_state.trigger_event_digest;
  launderedForeignStop.pairs[0].arms.B.events.push(foreignEvent);
  assert.match((await validateBenchmarkInput(launderedForeignStop)).join("\n"), /stop.*event.*(arm|receipt|trigger)|orphan|foreign/i);

  input.stop_state.trigger_receipt_digest = sha("0");
  assert.match((await validateBenchmarkInput(input)).join("\n"), /trigger.*digest|bind/i);

  input.stop_state.trigger_receipt_digest = digest(stableJson(receipt));
  input.stop_state.trigger_event_digest = sha("0");
  assert.match((await validateBenchmarkInput(input)).join("\n"), /trigger.*event|event.*digest|bind/i);

  input.stop_state.trigger_event_digest = triggerEvent.evidence_digest;
  input.stop_state.unrun_arms = ["pair-04:A", "pair-04:B"];
  assert.match((await validateBenchmarkInput(input)).join("\n"), /first arm|second arm|unrun/i);
});

test("a v2 failed stop receipt cannot discard its bounded operation evidence", async () => {
  const input = await makeV2Input();
  const stoppedPair = structuredClone(input.pairs[0]);
  const firstArm = stoppedPair.arm_order[0];
  const secondArm = stoppedPair.arm_order[1];
  const failed = failReceipt(stoppedPair.arms[firstArm]);
  const primary = failed.nodes.find(({primary: isPrimary}) => isPrimary);
  primary.terminal_state = "failed";
  primary.accepted_contribution = false;
  input.pairs = [];
  bindStop(input, stoppedPair, firstArm, [`${stoppedPair.pair_id}:${secondArm}`]);
  assert.deepEqual(await validateBenchmarkInput(input), []);

  const wrongFrozenIdentity = structuredClone(input);
  const auxiliary = wrongFrozenIdentity.stop_state.failed_receipt.nodes[1];
  auxiliary.provider = "grok";
  auxiliary.provider_version = exactProviderVersion("grok");
  auxiliary.model = exactModel("grok");
  auxiliary.attested_model = exactModel("grok");
  const session = wrongFrozenIdentity.stop_state.failed_receipt.sessions.find(({session_ref: reference}) => reference === auxiliary.session_ref);
  session.provider = auxiliary.provider;
  session.provider_version = auxiliary.provider_version;
  session.model = auxiliary.model;
  const usage = wrongFrozenIdentity.stop_state.failed_receipt.usage.find(({node_ref: reference}) => reference === auxiliary.node_id);
  usage.provider = auxiliary.provider;
  usage.model = auxiliary.model;
  wrongFrozenIdentity.stop_state.failure_receipt_digest = digest(stableJson(wrongFrozenIdentity.stop_state.failed_receipt));
  assert.match((await validateBenchmarkInput(wrongFrozenIdentity)).join("\n"), /frozen.*provider|exact.*model|continuation.*identity/i);

  for (const field of ["nodes", "sessions", "evidence", "usage", "events"]) delete input.stop_state.failed_receipt[field];
  input.stop_state.failure_receipt_digest = digest(stableJson(input.stop_state.failed_receipt));
  assert.match((await validateBenchmarkInput(input)).join("\n"), /v2.*(nodes|sessions|evidence|usage|events)|missing.*(nodes|sessions|evidence|usage|events)/i);
});

test("a standalone adaptive stop receipt preserves the null continuation-model frozen fact", async () => {
  const input = await makeV2Input();
  const pair = input.pairs[5];
  const receipt = structuredClone(pair.arms.B);
  const triggerEvent = benchmarkEvent("stop_gate_triggered", pair, "B");
  receipt.events.push(triggerEvent);
  input.pairs = input.pairs.slice(0, 5);
  input.stop_state = {
    triggered: true,
    reason: "quota_exhausted",
    stopped_at_pair: pair.pair_id,
    stopped_case_digest: pair.case_digest,
    stopped_frozen_facts: structuredClone(pair.frozen_facts),
    stopped_frozen_facts_digest: pair.frozen_facts_digest,
    failed_arm: null,
    failed_receipt: null,
    failure_receipt_digest: null,
    trigger_arm: `${pair.pair_id}:B`,
    trigger_receipt: receipt,
    trigger_receipt_digest: digest(stableJson(receipt)),
    trigger_event_digest: triggerEvent.evidence_digest,
    unrun_arms: [`${pair.pair_id}:A`]
  };
  assert.deepEqual(await validateBenchmarkInput(input), []);

  input.stop_state.stopped_frozen_facts.continuation_model = "grok-arbitrary-model";
  input.stop_state.stopped_frozen_facts_digest = digest(stableJson(input.stop_state.stopped_frozen_facts));
  input.stop_state.trigger_receipt.frozen_facts_digest = input.stop_state.stopped_frozen_facts_digest;
  input.stop_state.trigger_receipt_digest = digest(stableJson(input.stop_state.trigger_receipt));
  assert.match((await validateBenchmarkInput(input)).join("\n"), /continuation_model|continuation model|adaptive.*null/i);
});

test("nested v2 evidence remains bounded sanitized and digest-bound", async () => {
  const input = await makeV2Input();
  assert.deepEqual(await validateBenchmarkInput(input), []);
  const sensitive = structuredClone(input);
  sensitive.pairs[0].arms.B.sessions[0].protocol = "PASSWORD=prohibited-nested-value";
  const errors = await validateBenchmarkInput(sensitive);
  assert.match(errors.join("\n"), /sensitive value shape/i);
  assert.doesNotMatch(errors.join("\n"), /prohibited-nested-value/);

  const tampered = structuredClone(input);
  tampered.pairs[0].arms.B.evidence.catalog_digest = sha("0");
  assert.match((await validateBenchmarkInput(tampered)).join("\n"), /catalog.*frozen|evidence/i);

  const tamperedResult = structuredClone(input);
  tamperedResult.pairs[0].arms.B.evidence.result_artifact_digest = sha("0");
  assert.match((await validateBenchmarkInput(tamperedResult)).join("\n"), /result.*aggregate|result.*node|artifact.*result/i);

  const duplicate = structuredClone(input);
  duplicate.pairs[0].arms.B.nodes.push(structuredClone(duplicate.pairs[0].arms.B.nodes[0]));
  assert.match((await validateBenchmarkInput(duplicate)).join("\n"), /duplicate|node/i);
});

test("full release requires v2 TTVR measured cost quota update host artifact Day-7 activation contribution and identity gates", async () => {
  const input = completeReleaseEvidence(await makeV2Input());
  const passing = summarizeBenchmark(input);
  assert.equal(passing.quality_go, true);
  assert.equal(passing.release_go, true);
  assert.equal(passing.decision, "release_go");

  const mutations = [
    ["canonical_ttvr", (value) => { for (const pair of value.pairs.filter(({arm_order: order}) => order === "AB")) { const duration = pair.arms.A.terminal_ms - pair.arms.A.dispatch_ready_ms; pair.arms.B.terminal_ms = pair.arms.B.dispatch_ready_ms + duration; for (const node of pair.arms.B.nodes.filter(({blind_round: round}) => round === 0)) { node.terminal_ms = pair.arms.B.terminal_ms; pair.arms.B.sessions.find(({session_ref: reference}) => reference === node.session_ref).terminal_ms = pair.arms.B.terminal_ms; } } }],
    ["measured_cost", (value) => { const arm = value.pairs[0].arms.B; arm.cost = {class: "proxy_only", unit: "bounded_bytes", value: 384, comparable: true}; for (const usage of arm.usage) { usage.class = "proxy_only"; usage.metric_name = null; usage.unit = "bounded_bytes"; usage.attribution = "proxy"; usage.value = usage.result_bytes + usage.context_bytes; } arm.cost.value = arm.usage.reduce((sum, usage) => sum + usage.value, 0); }],
    ["quota_lifecycle", (value) => { value.pairs[7].arms.B.events = value.pairs[7].arms.B.events.filter(({kind}) => kind !== "quota_reset_reentered"); }],
    ["actual_updates", (value) => { value.pairs[4].arms.B.events = []; }],
    ["host_restart", (value) => { value.pairs[7].arms.B.events = value.pairs[7].arms.B.events.filter(({kind}) => kind !== "host_restart_reported"); }],
    ["artifact_amplification", (value) => { value.pairs[4].arms.B.artifacts.after_bytes = 3_000_000; }],
    ["defect_window", (value) => { value.defect_observation.status = "pending"; }],
    ["actual_activation", (value) => { value.activation_gate = {status: "not_run", receipt_digest: null}; }],
    ["provider_contributions", (value) => { for (const pair of value.pairs) for (const node of pair.arms.B.nodes) if (node.provider === "grok") node.accepted_contribution = false; }]
  ];
  for (const [gate, mutate] of mutations) {
    const changed = structuredClone(input);
    mutate(changed);
    const result = summarizeBenchmark(changed);
    assert.equal(result.release_go, false, gate);
    assert.equal(result.gates[gate], false, gate);
  }

  const reorderedQuota = structuredClone(input);
  const quotaEvents = reorderedQuota.pairs[7].arms.B.events;
  quotaEvents.find(({kind}) => kind === "quota_low_excluded").occurred_ms += 10;
  assert.equal(summarizeBenchmark(reorderedQuota).gates.quota_lifecycle, false);

  const splitQuota = structuredClone(input);
  const treatmentEvents = splitQuota.pairs[7].arms.B.events;
  const resetIndex = treatmentEvents.findIndex(({kind}) => kind === "quota_reset_reentered");
  const [reset] = treatmentEvents.splice(resetIndex, 1);
  reset.occurred_ms = splitQuota.pairs[7].arms.A.dispatch_ready_ms + 1;
  splitQuota.pairs[7].arms.A.events.push(reset);
  assert.equal(summarizeBenchmark(splitQuota).gates.quota_lifecycle, false);

  const driftedLifecycle = structuredClone(input);
  driftedLifecycle.pairs[7].arms.B.events.find(({kind}) => kind === "quota_reset_reentered").lifecycle_digest = sha("0");
  assert.equal(summarizeBenchmark(driftedLifecycle).gates.quota_lifecycle, false);

  const drifted = structuredClone(input);
  drifted.pairs[0].arms.B.nodes[0].attested_model = "drifted-model";
  assert.match((await validateBenchmarkInput(drifted)).join("\n"), /attestation drift|primary node/i);
  assert.throws(() => summarizeBenchmark(drifted), /invalid benchmark input/i);
});

test("simulated updates remain diagnostic and never satisfy actual update or activation gates", async () => {
  const input = completeReleaseEvidence(await makeV2Input());
  input.pairs[4].arms.B.events = [benchmarkEvent("update_simulation", input.pairs[4], "B", {actual: false})];
  const result = summarizeBenchmark(input);
  assert.equal(result.gates.actual_updates, false);
  assert.equal(result.release_go, false);
  assert.equal(result.activation_gate.status, "passed", "top-level activation alone is insufficient");
});

test("an actual stop event cannot be orphaned from the top-level stop receipt", async () => {
  const input = completeReleaseEvidence(await makeV2Input());
  input.pairs[0].arms.B.events.push(benchmarkEvent("stop_gate_triggered", input.pairs[0], "B"));
  assert.match((await validateBenchmarkInput(input)).join("\n"), /stop.*event.*(receipt|state|trigger)|orphan/i);
});
