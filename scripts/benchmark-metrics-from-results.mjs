#!/usr/bin/env node

import {createHash} from "node:crypto";
import {open, writeFile} from "node:fs/promises";
import {readFileSync} from "node:fs";
import process from "node:process";
import {fileURLToPath} from "node:url";

export const MAX_INPUT_BYTES = 1_048_576;
export const MAX_ARM_RECEIPT_BYTES = 65_536;
export const MAX_OUTPUT_BYTES = 262_144;

const SCHEMA_URL = new URL("../schemas/benchmark-result.schema.json", import.meta.url);
const SCHEMA = JSON.parse(readFileSync(SCHEMA_URL, "utf8"));
const CASES_URL = new URL("../tests/fixtures/benchmark/cases.json", import.meta.url);
const PROTOCOL_URL = new URL("../docs/benchmarks/v0.5-protocol.md", import.meta.url);
const CASES_RAW = readFileSync(CASES_URL);
const PROTOCOL_RAW = readFileSync(PROTOCOL_URL);
const CASES = JSON.parse(CASES_RAW.toString("utf8"));
export const CASES_DIGEST = createHash("sha256").update(CASES_RAW).digest("hex");
export const PROTOCOL_DIGEST = createHash("sha256").update(PROTOCOL_RAW).digest("hex");
const QUALITY_CATEGORIES = ["correctness", "completeness", "maintainability", "evidence", "scope_discipline"];
const FORBIDDEN_FIELD = /(?:^|_)(?:prompt|response|reasoning|secret|credential|cookie|token|cwd|path|paths|private_key)(?:_|$)/i;
const SENSITIVE_VALUE_PATTERNS = [
  /\bBearer\s+\S+/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /\b(?:sk|xai)-[A-Za-z0-9._-]{16,}\b|\b(?:ghp|github_pat)_[A-Za-z0-9_]{16,}\b|\bAKIA[A-Z0-9]{16}\b/,
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  /\bMII[A-Za-z0-9+/]{40,}={0,2}(?:\r?\n|$)/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i,
  /(?:^|\s)(?:\/(?!\/)[^\s]+|[A-Za-z]:[\\/][^\s]+|\\\\[^\\/]+[\\/][^\s]+)/,
  /(?:https?:\/\/)?(?:localhost|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})(?::\d+|\/|$)/i,
  /\b[A-Za-z0-9.-]{1,253}\.(?:local|internal|lan)(?::\d+|\/|$)/i
];
const GENERIC_TOKEN = /^(?=.{32,128}$)(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[A-Za-z0-9_-]+$/;
const FAILURE_TERMINAL_STATES = new Set(["failed", "cancelled", "timed_out", "protocol_failed"]);
const CREDENTIAL_ASSIGNMENT = /\b([A-Za-z][A-Za-z0-9_-]{1,80})\s*[:=]\s*[^\s,;]+/g;
const CREDENTIAL_NAME_SUFFIXES = [
  "PASSWORD",
  "PASSWORD_HASH",
  "PASSWD",
  "PWD",
  "CLIENT_SECRET",
  "CLIENTSECRET",
  "COOKIE",
  "COOKIE_HEADER",
  "SESSION",
  "SESSION_ID",
  "SESSIONID",
  "SESSION_TOKEN",
  "AUTH",
  "AUTHORIZATION",
  "AUTHORIZATION_HEADER",
  "API_KEY",
  "APIKEY",
  "ACCESS_KEY",
  "SECRET_KEY",
  "SECRET_ACCESS_KEY",
  "TOKEN",
  "ACCESS_TOKEN",
  "ACCESSTOKEN",
  "REFRESH_TOKEN",
  "REFRESHTOKEN",
  "ID_TOKEN",
  "BEARER_TOKEN",
  "PRIVATE_KEY",
  "DATABASE_URL",
  "CONNECTION_STRING"
];

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const byteLength = (value) => Buffer.byteLength(JSON.stringify(value) ?? "");
const canonicalize = (value) => Array.isArray(value)
  ? value.map(canonicalize)
  : isObject(value)
    ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([key, entry]) => [key, canonicalize(entry)]))
    : value;
const canonicalJson = (value) => JSON.stringify(canonicalize(value));
const digest = (value) => createHash("sha256").update(value).digest("hex");
const CASE_BY_ID = new Map(CASES.pairs.map((entry) => [entry.pair_id, entry]));

function containsCredentialAssignment(value) {
  for (const match of value.matchAll(CREDENTIAL_ASSIGNMENT)) {
    const name = match[1].replaceAll("-", "_").toUpperCase();
    if (CREDENTIAL_NAME_SUFFIXES.some((suffix) => name === suffix || name.endsWith(`_${suffix}`))) return true;
  }
  return false;
}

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
  if (schema.anyOf) {
    if (schema.anyOf.some((candidate) => collectSchemaErrors(candidate, value, path, root).length === 0)) return [];
    return [`${path}: expected one allowed schema shape`];
  }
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
      if (schema.properties?.[key]) errors.push(...collectSchemaErrors(schema.properties[key], entry, `${path}.${key}`, root));
      else if (schema.additionalProperties === false) errors.push(`${path}: unexpected additional property ${key}`);
    }
  }
  return errors;
}

function collectSensitiveErrors(value, path = "$") {
  const errors = [];
  if (typeof value === "string") {
    const tokenLike = GENERIC_TOKEN.test(value) && !/^[a-f0-9]{64}$/.test(value);
    if (tokenLike || containsCredentialAssignment(value) || SENSITIVE_VALUE_PATTERNS.some((pattern) => pattern.test(value))) errors.push(`${path}: contains forbidden sensitive value shape`);
    return errors;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => errors.push(...collectSensitiveErrors(entry, `${path}[${index}]`)));
  } else if (isObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_FIELD.test(key)) errors.push(`${path}.${key}: forbidden field name`);
      errors.push(...collectSensitiveErrors(entry, `${path}.${key}`));
    }
  }
  return errors;
}

function armSemanticErrors(arm, path) {
  const errors = [];
  if (!isObject(arm)) return errors;
  if (arm.terminal_ms < arm.dispatch_ready_ms) errors.push(`${path}: terminal timestamp precedes dispatch`);
  const acceptedTerminal = arm.terminal_state === "accepted";
  if (arm.accepted !== acceptedTerminal) errors.push(`${path}: accepted flag contradicts terminal state`);
  const commandsPass = arm.acceptance?.commands_total > 0 && arm.acceptance.commands_passed === arm.acceptance.commands_total;
  if (arm.acceptance?.passed !== commandsPass) errors.push(`${path}.acceptance: passed must equal nonzero fully-passed commands`);
  if (arm.accepted && !commandsPass) errors.push(`${path}: accepted result requires passing command evidence`);
  if ((arm.acceptance?.commands_passed ?? 0) > (arm.acceptance?.commands_total ?? 0)) errors.push(`${path}.acceptance: passed commands exceed total`);
  if (arm.cost?.class === "unavailable" && (arm.cost.unit !== null || arm.cost.value !== null || arm.cost.comparable !== false)) errors.push(`${path}.cost: unavailable evidence must have null unit/value and comparable false`);
  if (byteLength(arm) > MAX_ARM_RECEIPT_BYTES) errors.push(`${path}: receipt exceeds ${MAX_ARM_RECEIPT_BYTES} bytes`);
  return errors;
}

function semanticErrors(input) {
  const errors = [];
  if (!isObject(input)) return errors;
  const ids = new Set();
  if (input.protocol_digest !== PROTOCOL_DIGEST) errors.push("$.protocol_digest: does not bind the frozen protocol");
  if (input.cases_digest !== CASES_DIGEST) errors.push("$.cases_digest: does not bind the frozen cases fixture");
  for (const [index, pair] of (input.pairs ?? []).entries()) {
    if (!isObject(pair) || !isObject(pair.arms)) continue;
    if (ids.has(pair.pair_id)) errors.push(`$.pairs[${index}].pair_id: duplicate pair id`);
    ids.add(pair.pair_id);
    const frozenCase = CASE_BY_ID.get(pair.pair_id);
    if (!frozenCase) {
      errors.push(`$.pairs[${index}].pair_id: not present in frozen cases fixture`);
    } else {
      if (pair.case_digest !== digest(canonicalJson(frozenCase))) errors.push(`$.pairs[${index}].case_digest: does not bind frozen case`);
      for (const key of ["task_class", "task_level", "mode", "stratum", "frozen_provider", "arm_order"]) {
        if (pair[key] !== frozenCase[key]) errors.push(`$.pairs[${index}].${key}: differs from frozen case`);
      }
    }
    const frozenFactsDigest = isObject(pair.frozen_facts) ? digest(canonicalJson(pair.frozen_facts)) : null;
    if (pair.frozen_facts_digest !== frozenFactsDigest) errors.push(`$.pairs[${index}].frozen_facts_digest: does not bind frozen facts`);
    for (const armName of ["A", "B"]) {
      const arm = pair.arms[armName];
      if (!isObject(arm)) continue;
      if (arm.arm !== armName) errors.push(`$.pairs[${index}].arms.${armName}.arm: receipt is bound to the wrong arm`);
      errors.push(...armSemanticErrors(arm, `$.pairs[${index}].arms.${armName}`));
      if (arm.frozen_facts_digest !== pair.frozen_facts_digest) errors.push(`$.pairs[${index}].arms.${armName}.frozen_facts_digest: differs from pair`);
      if (arm.acceptance?.command_evidence_digest !== pair.frozen_facts?.acceptance_digest) errors.push(`$.pairs[${index}].arms.${armName}.acceptance.command_evidence_digest: differs from frozen acceptance commands`);
      if (arm.artifacts?.noise_floor_bytes !== pair.frozen_facts?.noise_floor_bytes) errors.push(`$.pairs[${index}].arms.${armName}.artifacts.noise_floor_bytes: differs from frozen facts`);
      if (arm.artifacts?.budget_bytes !== pair.frozen_facts?.artifact_budget_bytes) errors.push(`$.pairs[${index}].arms.${armName}.artifacts.budget_bytes: differs from frozen facts`);
    }
    const legacyWorkflows = new Set(["legacy_one_shot", "legacy_fresh_handoff"]);
    const expectedTreatment = pair.stratum === "continuation_isolation" ? "v05_same_session_team" : "v05_adaptive_team";
    if (!legacyWorkflows.has(pair.arms.A?.workflow) || pair.arms.B?.workflow !== expectedTreatment) errors.push(`$.pairs[${index}].arms: workflows do not match frozen stratum`);
    const [firstArm, secondArm] = pair.arm_order === "AB" ? [pair.arms.A, pair.arms.B] : [pair.arms.B, pair.arms.A];
    if (firstArm?.dispatch_ready_ms >= secondArm?.dispatch_ready_ms) errors.push(`$.pairs[${index}].arms: dispatch order contradicts frozen arm_order or ties`);
    if (firstArm?.terminal_ms >= secondArm?.dispatch_ready_ms) errors.push(`$.pairs[${index}].arms: counterbalanced arms overlap or tie`);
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
    if (stop.triggered && (!stop.reason || !stop.stopped_at_pair || !stop.stopped_case_digest || !stop.stopped_frozen_facts || !stop.stopped_frozen_facts_digest || !stop.failed_arm || !stop.failed_receipt || !stop.failure_receipt_digest)) errors.push("$.stop_state: a triggered stop needs bounded case, facts, and failed receipt evidence");
    if (!stop.triggered && (stop.reason !== null || stop.stopped_at_pair !== null || stop.stopped_case_digest !== null || stop.stopped_frozen_facts !== null || stop.stopped_frozen_facts_digest !== null || stop.failed_arm !== null || stop.failed_receipt !== null || stop.failure_receipt_digest !== null || stop.unrun_arms?.length)) errors.push("$.stop_state: a non-triggered stop cannot carry stop evidence");
    if (stop.triggered && isObject(stop.failed_receipt)) {
      errors.push(...armSemanticErrors(stop.failed_receipt, "$.stop_state.failed_receipt"));
      const [pairId, armName] = stop.failed_arm?.split(":") ?? [];
      const stoppedCase = CASE_BY_ID.get(pairId);
      const stoppedFactsDigest = isObject(stop.stopped_frozen_facts) ? digest(canonicalJson(stop.stopped_frozen_facts)) : null;
      if (pairId !== stop.stopped_at_pair || stop.failed_receipt.arm !== armName) errors.push("$.stop_state.failed_arm: does not identify failed receipt");
      if (!FAILURE_TERMINAL_STATES.has(stop.failed_receipt.terminal_state) || stop.failed_receipt.accepted) errors.push("$.stop_state.failed_receipt: must be an actually failed or stopped arm");
      if (!stoppedCase || stop.stopped_case_digest !== digest(canonicalJson(stoppedCase))) errors.push("$.stop_state.stopped_case_digest: does not bind frozen stopped case");
      if (stop.stopped_frozen_facts_digest !== stoppedFactsDigest) errors.push("$.stop_state.stopped_frozen_facts_digest: does not bind stopped facts");
      if (stop.failed_receipt.frozen_facts_digest !== stop.stopped_frozen_facts_digest) errors.push("$.stop_state.failed_receipt.frozen_facts_digest: differs from stopped facts");
      if (stop.failed_receipt.acceptance?.command_evidence_digest !== stop.stopped_frozen_facts?.acceptance_digest) errors.push("$.stop_state.failed_receipt.acceptance.command_evidence_digest: differs from stopped facts");
      if (stop.failed_receipt.artifacts?.noise_floor_bytes !== stop.stopped_frozen_facts?.noise_floor_bytes) errors.push("$.stop_state.failed_receipt.artifacts.noise_floor_bytes: differs from stopped facts");
      if (stop.failed_receipt.artifacts?.budget_bytes !== stop.stopped_frozen_facts?.artifact_budget_bytes) errors.push("$.stop_state.failed_receipt.artifacts.budget_bytes: differs from stopped facts");
      if (stop.failed_receipt.build_identity !== input.build?.build_identity) errors.push("$.stop_state.failed_receipt.build_identity: differs from benchmark build");
      const stoppedTreatment = stoppedCase?.stratum === "continuation_isolation" ? "v05_same_session_team" : "v05_adaptive_team";
      const stoppedWorkflowValid = armName === "A"
        ? ["legacy_one_shot", "legacy_fresh_handoff"].includes(stop.failed_receipt.workflow)
        : stop.failed_receipt.workflow === stoppedTreatment;
      if (!stoppedWorkflowValid) errors.push("$.stop_state.failed_receipt.workflow: differs from frozen stopped case");
      if (stoppedCase?.stratum === "continuation_isolation" && stop.failed_receipt.provider !== stoppedCase.frozen_provider) errors.push("$.stop_state.failed_receipt.provider: differs from frozen stopped provider");
      if (stop.failure_receipt_digest !== digest(canonicalJson(stop.failed_receipt))) errors.push("$.stop_state.failure_receipt_digest: does not bind failed receipt");
      const completedPair = input.pairs?.find((pair) => pair.pair_id === pairId);
      const completed = completedPair?.arms?.[armName];
      if (completed && canonicalJson(completed) !== canonicalJson(stop.failed_receipt)) errors.push("$.stop_state.failed_receipt: differs from referenced completed arm");
      if (completedPair && (completedPair.case_digest !== stop.stopped_case_digest || completedPair.frozen_facts_digest !== stop.stopped_frozen_facts_digest || canonicalJson(completedPair.frozen_facts) !== canonicalJson(stop.stopped_frozen_facts))) errors.push("$.stop_state: stopped case or facts differ from completed pair");
      if (!CASE_BY_ID.has(pairId)) errors.push("$.stop_state.stopped_at_pair: not present in frozen cases fixture");
      if (new Set(stop.unrun_arms).size !== stop.unrun_arms.length) errors.push("$.stop_state.unrun_arms: duplicate unrun arm");
      if (stop.unrun_arms.includes(stop.failed_arm)) errors.push("$.stop_state.unrun_arms: failed arm cannot also be unrun");
      if (stoppedCase) {
        const firstArmName = stoppedCase.arm_order[0];
        const secondArmName = stoppedCase.arm_order[1];
        const secondArmId = `${pairId}:${secondArmName}`;
        if (armName === firstArmName) {
          if (!stop.unrun_arms.includes(secondArmId)) errors.push("$.stop_state.unrun_arms: failed frozen first arm requires frozen second arm to remain unrun");
          if (completedPair) errors.push("$.stop_state: failed frozen first arm cannot have a completed matched pair");
        } else if (armName === secondArmName) {
          if (!completedPair) errors.push("$.stop_state: failed frozen second arm requires retained terminal first arm and complete matched pair");
          const retainedFirst = completedPair?.arms?.[firstArmName];
          if (!retainedFirst) errors.push("$.stop_state: frozen first arm receipt is not retained");
          else if (FAILURE_TERMINAL_STATES.has(retainedFirst.terminal_state)) errors.push("$.stop_state: retained frozen first arm failed, so frozen second arm must be unrun");
        }
      }
      for (const unrun of stop.unrun_arms) {
        const [unrunPair] = unrun.split(":");
        if (input.pairs?.some((pair) => pair.pair_id === unrunPair)) errors.push("$.stop_state.unrun_arms: completed pair cannot be unrun");
      }
    }
  }
  const activation = input.activation_gate;
  if (isObject(activation) && ((activation.status === "passed") !== (typeof activation.receipt_digest === "string"))) errors.push("$.activation_gate: only a passed actual activation has a receipt digest");
  const observation = input.defect_observation;
  if (isObject(observation) && (observation.control_escaped > observation.control_accepted || observation.treatment_escaped > observation.treatment_accepted)) errors.push("$.defect_observation: escaped counts cannot exceed accepted counts");
  return errors;
}

export function validateBenchmarkInput(input) {
  return byteLength(input) > MAX_INPUT_BYTES
    ? [`$: input exceeds ${MAX_INPUT_BYTES} bytes`]
    : [...collectSchemaErrors(SCHEMA, input), ...collectSensitiveErrors(input), ...semanticErrors(input)];
}

function assertValidBenchmarkInput(input) {
  const errors = validateBenchmarkInput(input);
  if (errors.length) {
    const error = new Error(`invalid benchmark input:\n${errors.join("\n")}`);
    error.benchmarkSafe = true;
    throw error;
  }
}

function safeError(message) {
  const error = new Error(message);
  error.benchmarkSafe = true;
  return error;
}

export async function readBoundedBenchmarkFile(inputName) {
  let handle;
  try {
    handle = await open(inputName, "r");
  } catch {
    throw safeError("benchmark input open failed");
  }
  try {
    let stats;
    try {
      stats = await handle.stat();
    } catch {
      throw safeError("benchmark input stat failed");
    }
    if (!stats.isFile()) throw safeError("benchmark input must be a regular file");
    if (stats.size > MAX_INPUT_BYTES) throw safeError(`benchmark input exceeds ${MAX_INPUT_BYTES} bytes`);
    const buffer = Buffer.alloc(MAX_INPUT_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      let chunk;
      try {
        chunk = await handle.read(buffer, total, buffer.length - total, total);
      } catch {
        throw safeError("benchmark input read failed");
      }
      if (chunk.bytesRead === 0) break;
      total += chunk.bytesRead;
    }
    if (total > MAX_INPUT_BYTES) throw safeError(`benchmark input exceeds ${MAX_INPUT_BYTES} bytes`);
    try {
      return JSON.parse(buffer.subarray(0, total).toString("utf8"));
    } catch {
      throw safeError("benchmark input is not valid JSON");
    }
  } finally {
    await handle.close().catch(() => {});
  }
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

function armArtifactEvidence(artifacts) {
  const attributable = artifacts.attributable && artifacts.before_bytes !== null && artifacts.after_bytes !== null;
  const rawGrowth = attributable ? Math.max(0, artifacts.after_bytes - artifacts.before_bytes) : "unavailable";
  const effectiveGrowth = typeof rawGrowth === "number" ? Math.max(0, rawGrowth - artifacts.noise_floor_bytes) : "unavailable";
  return {
    attributable,
    raw_growth_bytes: rawGrowth,
    effective_growth_bytes: effectiveGrowth,
    budget_exceeded: typeof rawGrowth !== "number" || rawGrowth > artifacts.budget_bytes,
    undeclared_roots: artifacts.undeclared_roots,
    cold_builds: artifacts.cold_builds,
    generated_roots: artifacts.generated_roots,
    source_worktree_bytes: artifacts.source_worktree_bytes
  };
}

function pairArtifactEvidence(pair) {
  const A = armArtifactEvidence(pair.arms.A.artifacts);
  const B = armArtifactEvidence(pair.arms.B.artifacts);
  const comparable = A.attributable && B.attributable
    && pair.arms.A.artifacts.noise_floor_bytes === pair.arms.B.artifacts.noise_floor_bytes
    && pair.arms.A.artifacts.budget_bytes === pair.arms.B.artifacts.budget_bytes;
  let amplification = "unavailable";
  if (comparable) {
    if (A.effective_growth_bytes === 0 && B.effective_growth_bytes === 0) amplification = 1;
    else if (A.effective_growth_bytes === 0) amplification = "infinity";
    else amplification = B.effective_growth_bytes / A.effective_growth_bytes;
  }
  return {comparable, amplification, A, B};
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

function defectGate(observation, pairs) {
  if (observation.status !== "complete" || observation.days_observed < 7 || pairs.length < 9) return false;
  if (observation.pairs_observed !== pairs.length) return false;
  const actualControl = pairs.filter((pair) => pair.arms.A.accepted).length;
  const actualTreatment = pairs.filter((pair) => pair.arms.B.accepted).length;
  if (observation.control_accepted !== actualControl || observation.treatment_accepted !== actualTreatment) return false;
  if (observation.control_accepted === 0 || observation.treatment_accepted === 0) return false;
  const started = Date.parse(observation.window_started_at);
  const ended = Date.parse(observation.window_ended_at);
  const exactDates = Number.isFinite(started) && Number.isFinite(ended)
    && new Date(started).toISOString() === observation.window_started_at
    && new Date(ended).toISOString() === observation.window_ended_at
    && ended - started === observation.days_observed * 86_400_000;
  if (!exactDates) return false;
  const controlRate = observation.control_escaped / observation.control_accepted;
  const treatmentRate = observation.treatment_escaped / observation.treatment_accepted;
  return treatmentRate <= controlRate
    && observation.unresolved_treatment_critical === 0
    && observation.unresolved_treatment_important === 0;
}

export function summarizeBenchmark(input) {
  assertValidBenchmarkInput(input);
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
    const artifacts = pairArtifactEvidence(pair);
    return {
      pair_id: pair.pair_id,
      stratum: pair.stratum,
      quality: {A: score(pair.arms.A), B: score(pair.arms.B), delta: score(pair.arms.B) - score(pair.arms.A)},
      capped_ttvr_ms: {A: aTtvr, B: bTtvr},
      ttvr_improvement: 1 - (bTtvr / aTtvr),
      artifact_amplification: artifacts.amplification,
      artifacts: {comparable: artifacts.comparable, A: artifacts.A, B: artifacts.B}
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
    artifact_noise_comparable: pairDiagnostics.every((pair) => pair.artifacts.comparable),
    artifact_budget: pairDiagnostics.every((pair) => !pair.artifacts.A.budget_exceeded && !pair.artifacts.B.budget_exceeded),
    no_artifact_pollution: pairDiagnostics.every((pair) => pair.artifacts.A.undeclared_roots === 0 && pair.artifacts.B.undeclared_roots === 0),
    no_stop_gate: !input.stop_state.triggered,
    defect_window: defectGate(input.defect_observation, pairs),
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
    protocol_digest: PROTOCOL_DIGEST,
    cases_digest: CASES_DIGEST,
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
      window_started_at: input.defect_observation.window_started_at,
      window_ended_at: input.defect_observation.window_ended_at,
      pairs_observed: input.defect_observation.pairs_observed,
      control_rate: safeRate(input.defect_observation.control_escaped, input.defect_observation.control_accepted),
      treatment_rate: safeRate(input.defect_observation.treatment_escaped, input.defect_observation.treatment_accepted)
    },
    activation_gate: input.activation_gate,
    diagnostics: {
      median_ttvr_improvement: median(ttvrs),
      leave_one_out_ttvr_medians: leaveOneOut,
      cost: costDiagnostics(pairs),
      artifacts: {
        cold_builds: {
          A: pairDiagnostics.reduce((sum, pair) => sum + pair.artifacts.A.cold_builds, 0),
          B: pairDiagnostics.reduce((sum, pair) => sum + pair.artifacts.B.cold_builds, 0)
        },
        generated_roots: {
          A: pairDiagnostics.reduce((sum, pair) => sum + pair.artifacts.A.generated_roots, 0),
          B: pairDiagnostics.reduce((sum, pair) => sum + pair.artifacts.B.generated_roots, 0)
        },
        source_worktree_bytes: {
          A: pairDiagnostics.reduce((sum, pair) => sum + pair.artifacts.A.source_worktree_bytes, 0),
          B: pairDiagnostics.reduce((sum, pair) => sum + pair.artifacts.B.source_worktree_bytes, 0)
        },
        raw_growth_bytes: {
          A: pairDiagnostics.every((pair) => typeof pair.artifacts.A.raw_growth_bytes === "number") ? pairDiagnostics.reduce((sum, pair) => sum + pair.artifacts.A.raw_growth_bytes, 0) : "unavailable",
          B: pairDiagnostics.every((pair) => typeof pair.artifacts.B.raw_growth_bytes === "number") ? pairDiagnostics.reduce((sum, pair) => sum + pair.artifacts.B.raw_growth_bytes, 0) : "unavailable"
        }
      },
      pairs: pairDiagnostics
    }
  };
  if (byteLength(result) > MAX_OUTPUT_BYTES) throw safeError(`benchmark summary exceeds ${MAX_OUTPUT_BYTES} bytes`);
  return result;
}

async function main() {
  const [inputName, outputName] = process.argv.slice(2);
  if (!inputName || process.argv.includes("--help")) {
    process.stderr.write("Usage: node scripts/benchmark-metrics-from-results.mjs <bounded-results.json> [summary.json]\n");
    process.exitCode = 2;
    return;
  }
  const input = await readBoundedBenchmarkFile(inputName);
  assertValidBenchmarkInput(input);
  const summary = summarizeBenchmark(input);
  const output = `${JSON.stringify(summary, null, 2)}\n`;
  if (outputName) {
    try {
      await writeFile(outputName, output, {flag: "wx"});
    } catch {
      throw safeError("benchmark output create failed");
    }
  }
  else process.stdout.write(output);
  process.exitCode = summary.release_go ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    process.stderr.write(`${error.benchmarkSafe ? error.message : "benchmark command failed"}\n`);
    process.exitCode = 2;
  });
}
