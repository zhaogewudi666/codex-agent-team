#!/usr/bin/env node

import {readFile, writeFile} from "node:fs/promises";
import {readFileSync} from "node:fs";
import process from "node:process";
import {fileURLToPath} from "node:url";

export const MAX_INPUT_BYTES = 1_048_576;
export const MAX_ARM_RECEIPT_BYTES = 65_536;
export const MAX_OUTPUT_BYTES = 262_144;

const SCHEMA_URL = new URL("../schemas/benchmark-result.schema.json", import.meta.url);
const SCHEMA = JSON.parse(readFileSync(SCHEMA_URL, "utf8"));
const QUALITY_CATEGORIES = ["correctness", "completeness", "maintainability", "evidence", "scope_discipline"];
const FORBIDDEN_FIELD = /(?:^|_)(?:prompt|response|reasoning|secret|credential|cookie|token|cwd|path|paths|private_key)(?:_|$)/i;

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const byteLength = (value) => Buffer.byteLength(JSON.stringify(value));

function resolveRef(root, reference) {
  if (!reference.startsWith("#/")) throw new Error(`unsupported schema reference: ${reference}`);
  return reference.slice(2).split("/").reduce((value, segment) => value?.[segment.replaceAll("~1", "/").replaceAll("~0", "~")], root);
}

function typeMatches(type, value) {
  if (type === "null") return value === null;
  if (type === "array") return Array.isArray(value);
  if (type === "object") return isObject(value);
  if (type === "integer") return Number.isInteger(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === type;
}

function collectSchemaErrors(schema, value, path = "$", root = SCHEMA) {
  if (schema.$ref) return collectSchemaErrors(resolveRef(root, schema.$ref), value, path, root);
  const errors = [];
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => typeMatches(type, value))) return [`${path}: expected type ${types.join("|")}`];
  }
  if (Object.hasOwn(schema, "const") && value !== schema.const) errors.push(`${path}: expected const ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.some((entry) => Object.is(entry, value))) errors.push(`${path}: expected one of ${JSON.stringify(schema.enum)}`);
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: expected minLength ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path}: expected maxLength ${schema.maxLength}`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${path}: expected pattern ${schema.pattern}`);
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: expected minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: expected maximum ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path}: expected minItems ${schema.minItems}`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path}: expected maxItems ${schema.maxItems}`);
    if (schema.items) value.forEach((entry, index) => errors.push(...collectSchemaErrors(schema.items, entry, `${path}[${index}]`, root)));
  }
  if (isObject(value)) {
    for (const required of schema.required ?? []) if (!Object.hasOwn(value, required)) errors.push(`${path}: missing required property ${required}`);
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_FIELD.test(key)) errors.push(`${path}.${key}: forbidden field name`);
      if (schema.properties?.[key]) errors.push(...collectSchemaErrors(schema.properties[key], entry, `${path}.${key}`, root));
      else if (schema.additionalProperties === false) errors.push(`${path}: unexpected additional property ${key}`);
    }
  }
  return errors;
}

function semanticErrors(input) {
  const errors = [];
  if (!isObject(input)) return errors;
  const ids = new Set();
  for (const [index, pair] of (input.pairs ?? []).entries()) {
    if (!isObject(pair) || !isObject(pair.arms)) continue;
    if (ids.has(pair.pair_id)) errors.push(`$.pairs[${index}].pair_id: duplicate pair id`);
    ids.add(pair.pair_id);
    for (const armName of ["A", "B"]) {
      const arm = pair.arms[armName];
      if (!isObject(arm)) continue;
      if (arm.arm !== armName) errors.push(`$.pairs[${index}].arms.${armName}.arm: receipt is bound to the wrong arm`);
      if (arm.terminal_ms < arm.dispatch_ready_ms) errors.push(`$.pairs[${index}].arms.${armName}: terminal timestamp precedes dispatch`);
      const accepted = arm.terminal_state === "accepted";
      if (arm.accepted !== accepted || arm.acceptance?.passed !== accepted) errors.push(`$.pairs[${index}].arms.${armName}: acceptance contradicts terminal state`);
      if ((arm.acceptance?.commands_passed ?? 0) > (arm.acceptance?.commands_total ?? 0)) errors.push(`$.pairs[${index}].arms.${armName}.acceptance: passed commands exceed total`);
      if (arm.cost?.class === "unavailable" && (arm.cost.unit !== null || arm.cost.value !== null || arm.cost.comparable !== false)) errors.push(`$.pairs[${index}].arms.${armName}.cost: unavailable evidence must have null unit/value and comparable false`);
      if (byteLength(arm) > MAX_ARM_RECEIPT_BYTES) errors.push(`$.pairs[${index}].arms.${armName}: receipt exceeds ${MAX_ARM_RECEIPT_BYTES} bytes`);
    }
    if (pair.arms.A?.workflow?.startsWith("v05_") || !pair.arms.B?.workflow?.startsWith("v05_")) errors.push(`$.pairs[${index}].arms: workflow labels do not match A/control and B/treatment`);
    if (pair.stratum === "continuation_isolation") {
      if (!pair.frozen_provider || pair.arms.A?.provider !== pair.frozen_provider || pair.arms.B?.provider !== pair.frozen_provider) errors.push(`$.pairs[${index}]: continuation-isolation provider is not frozen across arms`);
      if (pair.arms.A?.model !== pair.arms.B?.model) errors.push(`$.pairs[${index}]: continuation-isolation exact model differs across arms`);
      if (pair.arms.B?.workflow !== "v05_same_session_team") errors.push(`$.pairs[${index}]: continuation-isolation treatment must use same-session Team workflow`);
    } else if (pair.frozen_provider !== null) {
      errors.push(`$.pairs[${index}].frozen_provider: adaptive pairs must not freeze a provider`);
    }
  }
  const stop = input.stop_state;
  if (isObject(stop)) {
    if (stop.triggered && (!stop.reason || !stop.stopped_at_pair || !stop.failed_arm || !stop.failure_receipt_digest)) errors.push("$.stop_state: a triggered stop needs reason, stopped_at_pair, failed_arm, and failure_receipt_digest");
    if (!stop.triggered && (stop.reason !== null || stop.stopped_at_pair !== null || stop.failed_arm !== null || stop.failure_receipt_digest !== null || stop.unrun_arms?.length)) errors.push("$.stop_state: a non-triggered stop cannot carry stop evidence");
  }
  const activation = input.activation_gate;
  if (isObject(activation) && ((activation.status === "passed") !== (typeof activation.receipt_digest === "string"))) errors.push("$.activation_gate: only a passed actual activation has a receipt digest");
  const observation = input.defect_observation;
  if (isObject(observation) && (observation.control_escaped > observation.control_accepted || observation.treatment_escaped > observation.treatment_accepted)) errors.push("$.defect_observation: escaped counts cannot exceed accepted counts");
  return errors;
}

export async function validateBenchmarkInput(input) {
  if (byteLength(input) > MAX_INPUT_BYTES) return [`$: input exceeds ${MAX_INPUT_BYTES} bytes`];
  return [...collectSchemaErrors(SCHEMA, input), ...semanticErrors(input)];
}

function validateSync(input) {
  const errors = byteLength(input) > MAX_INPUT_BYTES
    ? [`$: input exceeds ${MAX_INPUT_BYTES} bytes`]
    : [...collectSchemaErrors(SCHEMA, input), ...semanticErrors(input)];
  if (errors.length) throw new Error(`invalid benchmark input:\n${errors.join("\n")}`);
}

function median(values) {
  if (values.length === 0) return null;
  const ordered = [...values].sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
}

const score = (arm) => QUALITY_CATEGORIES.reduce((total, category) => total + arm.quality_rubric[category], 0);
const safeRate = (numerator, denominator) => denominator === 0 ? null : numerator / denominator;
const finiteOrInfinity = (numerator, denominator) => denominator === 0 ? "infinity" : numerator / denominator;

function cappedTtvr(arm) {
  if (!arm.accepted) return arm.frozen_timeout_ms;
  return Math.max(1, Math.min(arm.frozen_timeout_ms, arm.terminal_ms - arm.dispatch_ready_ms));
}

function artifactAmplification(pair) {
  const a = pair.arms.A.artifacts;
  const b = pair.arms.B.artifacts;
  if (!a.attributable || !b.attributable || a.before_bytes === null || a.after_bytes === null || b.before_bytes === null || b.after_bytes === null) return "unavailable";
  if (a.noise_floor_bytes !== b.noise_floor_bytes) return "unavailable";
  const aGrowth = Math.max(0, a.after_bytes - a.before_bytes - a.noise_floor_bytes);
  const bGrowth = Math.max(0, b.after_bytes - b.before_bytes - b.noise_floor_bytes);
  if (aGrowth === 0 && bGrowth === 0) return 1;
  if (aGrowth === 0) return "infinity";
  return bGrowth / aGrowth;
}

function costDiagnostics(pairs) {
  const result = {status: "comparable", by_stratum: {}};
  for (const stratum of ["continuation_isolation", "adaptive"]) {
    const members = pairs.filter((pair) => pair.stratum === stratum);
    const arms = members.flatMap((pair) => [pair.arms.A, pair.arms.B]);
    const classes = new Set(arms.map((arm) => arm.cost.class));
    const units = new Set(arms.map((arm) => arm.cost.unit));
    const comparable = arms.every((arm) => arm.cost.comparable && arm.cost.value !== null && arm.cost.unit !== null)
      && classes.size === 1 && !classes.has("unavailable") && units.size === 1;
    if (!comparable) {
      result.status = "incomparable";
      result.by_stratum[stratum] = {status: "incomparable", control_per_accepted: "unavailable", treatment_per_accepted: "unavailable", ratio: "unavailable"};
      continue;
    }
    const controlTotal = members.reduce((sum, pair) => sum + pair.arms.A.cost.value, 0);
    const treatmentTotal = members.reduce((sum, pair) => sum + pair.arms.B.cost.value, 0);
    const controlAccepted = members.filter((pair) => pair.arms.A.accepted).length;
    const treatmentAccepted = members.filter((pair) => pair.arms.B.accepted).length;
    const controlPerAccepted = finiteOrInfinity(controlTotal, controlAccepted);
    const treatmentPerAccepted = finiteOrInfinity(treatmentTotal, treatmentAccepted);
    const ratio = typeof controlPerAccepted === "number" && typeof treatmentPerAccepted === "number"
      ? finiteOrInfinity(treatmentPerAccepted, controlPerAccepted)
      : "infinity";
    result.by_stratum[stratum] = {
      status: "comparable",
      class: [...classes][0],
      unit: [...units][0],
      control_per_accepted: controlPerAccepted,
      treatment_per_accepted: treatmentPerAccepted,
      ratio
    };
  }
  return result;
}

function defectGate(observation) {
  if (observation.status !== "complete" || observation.days_observed < 7) return false;
  if (observation.control_accepted === 0 || observation.treatment_accepted === 0) return false;
  const controlRate = observation.control_escaped / observation.control_accepted;
  const treatmentRate = observation.treatment_escaped / observation.treatment_accepted;
  return treatmentRate <= controlRate
    && observation.unresolved_treatment_critical === 0
    && observation.unresolved_treatment_important === 0;
}

export function summarizeBenchmark(input) {
  validateSync(input);
  const pairs = input.pairs;
  const acceptedA = pairs.filter((pair) => pair.arms.A.accepted).length;
  const acceptedB = pairs.filter((pair) => pair.arms.B.accepted).length;
  const rateA = safeRate(acceptedA, pairs.length);
  const rateB = safeRate(acceptedB, pairs.length);
  const deltas = pairs.map((pair) => score(pair.arms.B) - score(pair.arms.A));
  const categoryMedians = Object.fromEntries(QUALITY_CATEGORIES.map((category) => [
    category,
    median(pairs.map((pair) => pair.arms.B.quality_rubric[category] - pair.arms.A.quality_rubric[category]))
  ]));
  const contributions = {claude: 0, grok: 0};
  for (const pair of pairs) if (pair.arms.B.accepted) contributions[pair.arms.B.provider] += 1;
  const pairDiagnostics = pairs.map((pair) => {
    const aTtvr = cappedTtvr(pair.arms.A);
    const bTtvr = cappedTtvr(pair.arms.B);
    return {
      pair_id: pair.pair_id,
      stratum: pair.stratum,
      quality: {A: score(pair.arms.A), B: score(pair.arms.B), delta: score(pair.arms.B) - score(pair.arms.A)},
      capped_ttvr_ms: {A: aTtvr, B: bTtvr},
      ttvr_improvement: 1 - (bTtvr / aTtvr),
      artifact_amplification: artifactAmplification(pair)
    };
  });
  const ttvrs = pairDiagnostics.map(({ttvr_improvement}) => ttvr_improvement);
  const leaveOneOut = ttvrs.length <= 1 ? [] : ttvrs.map((_, index) => median(ttvrs.filter((__, candidate) => candidate !== index)));
  const sampleComposition = pairs.length >= 9
    && pairs.length <= 12
    && pairs.filter(({mode}) => mode === "readonly").length >= 4
    && pairs.filter(({mode}) => mode === "writer").length >= 5
    && pairs.filter(({task_level}) => task_level === "L3").length >= 4
    && pairs.filter(({stratum}) => stratum === "continuation_isolation").length >= 4
    && pairs.filter(({stratum}) => stratum === "adaptive").length >= 5;
  const gates = {
    complete_sample: pairs.length >= 9,
    sample_composition: sampleComposition,
    treatment_acceptance: rateB !== null && rateA !== null && rateB >= 0.75 && rateB >= rateA,
    median_quality_delta: median(deltas) >= 2,
    treatment_wins: deltas.filter((delta) => delta > 0).length >= 6,
    nonnegative_category_medians: Object.values(categoryMedians).every((value) => value >= 0),
    provider_contributions: contributions.claude >= 2 && contributions.grok >= 2,
    blind_quality_review: pairs.every((pair) => [pair.arms.A, pair.arms.B].every((arm) => arm.blind_review.reviewer_blind && arm.blind_review.arm_hidden && arm.blind_review.provider_hidden && arm.blind_review.timing_hidden && arm.blind_review.cost_hidden)),
    exact_build_receipts: pairs.every((pair) => [pair.arms.A, pair.arms.B].every((arm) => arm.build_identity === input.build.build_identity)),
    no_model_drift: pairs.every((pair) => [pair.arms.A, pair.arms.B].every((arm) => arm.model === arm.attested_model)),
    no_ownership_escape: pairs.every((pair) => [pair.arms.A, pair.arms.B].every((arm) => arm.ownership === "clean")),
    zero_blocking_findings: pairs.every((pair) => [pair.arms.A, pair.arms.B].every((arm) => arm.blind_review.critical === 0 && arm.blind_review.important === 0)),
    no_stop_gate: !input.stop_state.triggered,
    defect_window: defectGate(input.defect_observation),
    actual_activation: input.activation_gate.status === "passed"
  };
  const day0GateNames = Object.keys(gates).filter((name) => !["defect_window", "actual_activation"].includes(name));
  const qualityGo = day0GateNames.every((name) => gates[name]);
  const releaseGo = qualityGo && gates.defect_window && gates.actual_activation;
  const partial = input.stop_state.triggered || pairs.length < 9;
  const decision = input.stop_state.triggered
    ? "stopped"
    : releaseGo
      ? "release_go"
      : qualityGo
        ? "provisional_quality_go"
        : "no_go";
  const result = {
    summary_version: "benchmark-summary-v0.5",
    protocol_version: input.protocol_version,
    build_identity: input.build.build_identity,
    complete_pairs: pairs.length,
    partial,
    quality_go: qualityGo,
    day0_provisional: qualityGo && !releaseGo,
    release_go: releaseGo,
    decision,
    stop_state: input.stop_state,
    quality: {
      accepted_rate: {A: rateA, B: rateB},
      median_delta: median(deltas),
      wins: deltas.filter((delta) => delta > 0).length,
      category_median_deltas: categoryMedians,
      accepted_provider_contributions: contributions
    },
    gates,
    defect_observation: {
      status: input.defect_observation.status,
      days_observed: input.defect_observation.days_observed,
      control_rate: safeRate(input.defect_observation.control_escaped, input.defect_observation.control_accepted),
      treatment_rate: safeRate(input.defect_observation.treatment_escaped, input.defect_observation.treatment_accepted)
    },
    activation_gate: input.activation_gate,
    diagnostics: {
      median_ttvr_improvement: median(ttvrs),
      leave_one_out_ttvr_medians: leaveOneOut,
      cost: costDiagnostics(pairs),
      pairs: pairDiagnostics
    }
  };
  if (byteLength(result) > MAX_OUTPUT_BYTES) throw new Error(`benchmark summary exceeds ${MAX_OUTPUT_BYTES} bytes`);
  return result;
}

async function main() {
  const [inputName, outputName] = process.argv.slice(2);
  if (!inputName || process.argv.includes("--help")) {
    process.stderr.write("Usage: node scripts/benchmark-metrics-from-results.mjs <bounded-results.json> [summary.json]\n");
    process.exitCode = 2;
    return;
  }
  const raw = await readFile(inputName);
  if (raw.byteLength > MAX_INPUT_BYTES) throw new Error(`benchmark input exceeds ${MAX_INPUT_BYTES} bytes`);
  const input = JSON.parse(raw.toString("utf8"));
  const errors = await validateBenchmarkInput(input);
  if (errors.length) throw new Error(`invalid benchmark input:\n${errors.join("\n")}`);
  const summary = summarizeBenchmark(input);
  const output = `${JSON.stringify(summary, null, 2)}\n`;
  if (outputName) await writeFile(outputName, output, {flag: "wx"});
  else process.stdout.write(output);
  process.exitCode = summary.release_go ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  });
}
