import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {readFile, writeFile, mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {promisify} from "node:util";
import {fileURLToPath} from "node:url";
import test from "node:test";

import {
  MAX_INPUT_BYTES,
  summarizeBenchmark,
  validateBenchmarkInput
} from "../../scripts/benchmark-metrics-from-results.mjs";

const execFileAsync = promisify(execFile);
const matrixUrl = new URL("../fixtures/benchmark/cases.json", import.meta.url);
const cliUrl = new URL("../../scripts/benchmark-metrics-from-results.mjs", import.meta.url);

const sha = (character) => character.repeat(64);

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
  const matrix = JSON.parse(await readFile(matrixUrl, "utf8"));
  const pairs = matrix.pairs.map((entry, index) => {
    const aProvider = entry.frozen_provider ?? (index % 2 === 0 ? "claude" : "grok");
    const bProvider = entry.frozen_provider ?? (index % 2 === 0 ? "grok" : "claude");
    const a = makeArm({arm: "A", provider: aProvider});
    const b = makeArm({arm: "B", provider: bProvider});
    if (entry.stratum === "continuation_isolation") {
      b.workflow = "v05_same_session_team";
    }
    return {
      ...entry,
      base_sha: sha(String((index % 9) + 1)),
      objective_digest: sha("c"),
      ownership_digest: sha("d"),
      acceptance_digest: sha("e"),
      arms: {A: a, B: b}
    };
  });
  return {
    benchmark_version: "benchmark-result-v0.5",
    protocol_version: "v0.5-nine-pair-1",
    protocol_frozen_at: "2026-08-12T00:00:00.000Z",
    build: {plugin_version: "0.5.0-rc.1", build_identity: "v0.5-test+build.1", git_sha: sha("f")},
    pairs,
    stop_state: {triggered: false, reason: null, stopped_at_pair: null, failed_arm: null, failure_receipt_digest: null, unrun_arms: []},
    defect_observation: {
      status: "pending",
      days_observed: 0,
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

  const oversized = structuredClone(valid);
  oversized.pairs[0].arms.A.build_identity = "x".repeat(70_000);
  assert.match((await validateBenchmarkInput(oversized)).join("\n"), /maxLength|receipt.*bytes/i);
  assert.ok(MAX_INPUT_BYTES <= 1_048_576);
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
  input.pairs[4].arms.B.cost.unit = "credits";
  for (const pair of input.pairs) {
    pair.arms.A.accepted = false;
    pair.arms.A.terminal_state = "failed";
    pair.arms.A.acceptance.passed = false;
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
    failed_arm: "pair-03:B",
    failure_receipt_digest: sha("8"),
    unrun_arms: ["pair-04:A", "pair-04:B", "pair-05:A", "pair-05:B"]
  };
  const result = summarizeBenchmark(input);
  assert.equal(result.partial, true);
  assert.equal(result.decision, "stopped");
  assert.equal(result.release_go, false);
  assert.deepEqual(result.stop_state.unrun_arms, input.stop_state.unrun_arms);
  assert.equal(result.complete_pairs, 3);
});

test("a stop before the first complete pair still produces a bounded partial summary", async () => {
  const input = await makeInput();
  input.pairs = [];
  input.stop_state = {
    triggered: true,
    reason: "ownership_escape",
    stopped_at_pair: "pair-01",
    failed_arm: "pair-01:A",
    failure_receipt_digest: sha("7"),
    unrun_arms: ["pair-01:B", "pair-02:A", "pair-02:B"]
  };
  const result = summarizeBenchmark(input);
  assert.equal(result.complete_pairs, 0);
  assert.equal(result.partial, true);
  assert.equal(result.decision, "stopped");
  assert.equal(result.quality_go, false);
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
