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
  const result = summarizeBenchmark(await makeInput());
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
  assert.deepEqual(result.quality.accepted_provider_contributions, {claude: 4, grok: 5});
  assert.equal(result.gates.defect_window, false);
  assert.equal(result.gates.actual_activation, false);
});

test("release go requires a complete seven-day window and passed actual activation", async () => {
  const input = await makeInput();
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
  const input = await makeInput();
  const safeBuild = "QUALITY_FLOOR=frontier";
  input.build.build_identity = safeBuild;
  for (const pair of input.pairs) {
    pair.arms.A.build_identity = safeBuild;
    pair.arms.B.build_identity = safeBuild;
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
  const input = await makeInput();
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
  const atEdge = await makeInput();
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
  await writeFile(inputPath, `${JSON.stringify(await makeInput())}\n`);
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
