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

const terminalNodeStates = new Set(["accepted", "rejected", "failed", "cancelled", "timed_out", "protocol_failed"]);
const quotaEventKinds = new Set([
  "quota_low_excluded",
  "quota_reserve_overridden",
  "quota_exhausted_removed",
  "quota_reset_reentered",
  "quota_stale_corrected",
  "quota_unknown_preserved"
]);
const updateEventKinds = new Set(["compatible_update_activated", "incompatible_update_rolled_back"]);

function usageSemanticErrors(arm, nodesById, path) {
  const errors = [];
  const usage = Array.isArray(arm.usage) ? arm.usage : [];
  const usageRefs = new Set();
  for (const [index, entry] of usage.entries()) {
    const entryPath = `${path}.usage[${index}]`;
    if (usageRefs.has(entry.node_ref)) errors.push(`${entryPath}.node_ref: duplicate usage node reference`);
    usageRefs.add(entry.node_ref);
    const node = nodesById.get(entry.node_ref);
    if (!node) {
      errors.push(`${entryPath}.node_ref: does not identify an arm node`);
      continue;
    }
    if (entry.provider !== node.provider || entry.model !== node.model) errors.push(`${entryPath}: provider/model differs from node evidence`);
    const started = Date.parse(entry.window_started_at);
    const ended = Date.parse(entry.window_ended_at);
    if (!Number.isFinite(started) || !Number.isFinite(ended) || ended < started) errors.push(`${entryPath}: usage window timestamps are invalid`);
    if (entry.class === "measured") {
      if (typeof entry.metric_name !== "string" || entry.metric_name.length === 0
        || typeof entry.unit !== "string" || entry.unit.length === 0 || entry.value === null
        || !["native_session", "exclusive_window"].includes(entry.attribution)) errors.push(`${entryPath}: measured usage needs an official metric, unit, value, and attributable source`);
      if (entry.attribution === "exclusive_window" && (!entry.exclusive || entry.concurrent_use !== "none")) errors.push(`${entryPath}: exclusive-window usage requires an exclusive window with no concurrent use`);
      if (entry.before !== null && entry.after !== null
        && (entry.after < entry.before || entry.value !== entry.after - entry.before)) errors.push(`${entryPath}: measured before/after counters contradict value`);
    } else if (entry.class === "proxy_only") {
      if (entry.metric_name !== null || entry.unit !== "bounded_bytes" || entry.attribution !== "proxy"
        || entry.value !== entry.result_bytes + entry.context_bytes) errors.push(`${entryPath}: proxy usage must derive from bounded result and context bytes`);
    } else if (entry.class === "unavailable") {
      if (entry.metric_name !== null || entry.unit !== null || entry.value !== null || entry.attribution !== "unavailable") errors.push(`${entryPath}: unavailable usage must retain null metric/unit/value`);
    }
  }
  if (usageRefs.size !== nodesById.size || [...nodesById].some(([nodeId]) => !usageRefs.has(nodeId))) errors.push(`${path}.usage: exactly one usage entry is required for every node`);
  if (usage.length === 0) return errors;
  const classes = new Set(usage.map((entry) => entry.class));
  const units = new Set(usage.map((entry) => entry.unit));
  if (classes.size !== 1 || units.size !== 1) errors.push(`${path}.usage: one arm cannot aggregate mixed usage classes or units`);
  const evidenceClass = classes.size === 1 ? usage[0].class : "unavailable";
  const evidenceUnit = units.size === 1 ? usage[0].unit : null;
  const evidenceValue = usage.every((entry) => typeof entry.value === "number")
    ? usage.reduce((sum, entry) => sum + entry.value, 0)
    : null;
  const expectedComparable = evidenceClass !== "unavailable";
  if (arm.cost?.class !== evidenceClass || arm.cost?.unit !== evidenceUnit || arm.cost?.value !== evidenceValue
    || arm.cost?.comparable !== expectedComparable) errors.push(`${path}.cost: aggregate contradicts usage evidence`);
  return errors;
}

function v2ArmSemanticErrors(arm, pair, input, path) {
  const errors = [];
  for (const field of ["nodes", "sessions", "evidence", "usage", "events"]) {
    if (!Object.hasOwn(arm, field)) errors.push(`${path}: v2 receipt is missing ${field}`);
  }
  if (!Array.isArray(arm.nodes) || !Array.isArray(arm.sessions) || !isObject(arm.evidence)
    || !Array.isArray(arm.usage) || !Array.isArray(arm.events)) return errors;
  const nodesById = new Map();
  for (const [index, node] of arm.nodes.entries()) {
    const nodePath = `${path}.nodes[${index}]`;
    if (nodesById.has(node.node_id)) errors.push(`${nodePath}.node_id: duplicate node identity`);
    nodesById.set(node.node_id, node);
    if (!terminalNodeStates.has(node.terminal_state)) errors.push(`${nodePath}.terminal_state: node is not terminal`);
    if (node.terminal_ms < node.dispatch_ready_ms) errors.push(`${nodePath}: terminal timestamp precedes dispatch`);
    if (node.dispatch_ready_ms < arm.dispatch_ready_ms || node.terminal_ms > arm.terminal_ms) errors.push(`${nodePath}: node timestamps escape the arm window`);
    if (node.accepted_contribution && node.terminal_state !== "accepted") errors.push(`${nodePath}: accepted contribution requires accepted terminal evidence`);
    if (node.model !== node.attested_model) errors.push(`${nodePath}: exact model attestation drift`);
    if (node.build_identity !== input.build?.build_identity) errors.push(`${nodePath}: build identity differs from benchmark build`);
    if (node.catalog_digest !== pair.frozen_facts?.catalog_digest
      || node.quota_digest !== pair.frozen_facts?.quota_digest
      || node.update_digest !== pair.frozen_facts?.update_digest) errors.push(`${nodePath}: catalog/quota/update evidence differs from frozen facts`);
    const writing = node.operation === "worker";
    if (writing !== (typeof node.worktree_digest === "string" && typeof node.writer_capability_digest === "string")) errors.push(`${nodePath}: worker operation requires worktree and writer capability evidence; readonly nodes forbid both`);
  }
  const primaryNodes = arm.nodes.filter((node) => node.primary);
  if (primaryNodes.length !== 1) errors.push(`${path}.nodes: exactly one primary node is required`);
  const primary = primaryNodes[0];
  if (primary && (arm.provider !== primary.provider || arm.provider_version !== primary.provider_version
    || arm.model !== primary.model || arm.attested_model !== primary.attested_model
    || arm.route_digest !== primary.route_digest)) errors.push(`${path}: arm facade provider/model/route must equal primary node evidence`);
  if (primary && (arm.terminal_state !== primary.terminal_state || arm.accepted !== (primary.terminal_state === "accepted"))) errors.push(`${path}: arm terminal facade contradicts primary node result evidence`);
  if (arm.turns !== arm.nodes.reduce((sum, node) => sum + node.turns, 0)) errors.push(`${path}.turns: aggregate contradicts node evidence`);

  const sessionsByRef = new Map();
  const sessionDigests = new Set();
  for (const [index, session] of arm.sessions.entries()) {
    const sessionPath = `${path}.sessions[${index}]`;
    if (sessionsByRef.has(session.session_ref)) errors.push(`${sessionPath}.session_ref: duplicate session reference`);
    sessionsByRef.set(session.session_ref, session);
    if (sessionDigests.has(session.session_digest)) errors.push(`${sessionPath}.session_digest: duplicate native session digest; fresh sessions must be distinct`);
    sessionDigests.add(session.session_digest);
    if (!session.terminal || session.continuable) errors.push(`${sessionPath}: terminal and continuable state contradict`);
    if (session.terminal_ms < session.started_ms) errors.push(`${sessionPath}: terminal timestamp precedes session start`);
    if (session.started_ms < arm.dispatch_ready_ms || session.terminal_ms > arm.terminal_ms) errors.push(`${sessionPath}: session timestamps escape the arm window`);
    const started = Date.parse(session.started_at);
    const ended = Date.parse(session.terminal_at);
    if (!Number.isFinite(started) || !Number.isFinite(ended) || ended < started) errors.push(`${sessionPath}: ISO timestamps are invalid`);
    if (new Set(session.node_refs).size !== session.node_refs.length) errors.push(`${sessionPath}.node_refs: duplicate node reference`);
    for (const nodeRef of session.node_refs) if (!nodesById.has(nodeRef)) errors.push(`${sessionPath}.node_refs: unknown node reference`);
    const referenced = session.node_refs.map((nodeRef) => nodesById.get(nodeRef)).filter(Boolean);
    if (referenced.some((node) => node.session_ref !== session.session_ref
      || node.provider !== session.provider || node.provider_version !== session.provider_version || node.model !== session.model)) errors.push(`${sessionPath}: session identity contradicts node evidence`);
    if (session.turn_count !== referenced.reduce((sum, node) => sum + node.turns, 0)) errors.push(`${sessionPath}.turn_count: aggregate contradicts node turns`);
    if (referenced.some((node) => node.dispatch_ready_ms < session.started_ms || node.terminal_ms > session.terminal_ms)) errors.push(`${sessionPath}: session timeline does not envelope its referenced nodes`);
  }
  for (const node of arm.nodes) {
    const session = sessionsByRef.get(node.session_ref);
    if (!session || !session.node_refs.includes(node.node_id)) errors.push(`${path}.nodes: node is not bound to exactly one session`);
  }
  if (arm.fresh_sessions !== arm.sessions.filter((session) => session.fresh).length) errors.push(`${path}.fresh_sessions: aggregate contradicts session evidence`);
  if (arm.workflow === "v05_same_session_team") {
    if (arm.sessions.length !== 1 || arm.fresh_sessions !== 1 || arm.turns < 2
      || arm.sessions[0]?.same_session !== true || arm.sessions[0]?.turn_count < 2) errors.push(`${path}: same-session treatment needs one fresh multi-turn native session`);
  }
  if (arm.workflow === "legacy_fresh_handoff" && (arm.sessions.length < 2 || arm.sessions.some((session) => !session.fresh || session.same_session))) errors.push(`${path}: fresh handoff requires at least two distinct fresh sessions`);

  const evidence = arm.evidence;
  if (evidence.catalog_digest !== pair.frozen_facts?.catalog_digest
    || evidence.quota_digest !== pair.frozen_facts?.quota_digest
    || evidence.update_digest !== pair.frozen_facts?.update_digest) errors.push(`${path}.evidence: catalog/quota/update digests differ from frozen facts`);
  if (evidence.task_artifact_digest !== digest(canonicalJson(arm.nodes.map((node) => node.task_artifact_digest)))) errors.push(`${path}.evidence.task_artifact_digest: aggregate contradicts node task artifacts`);
  if (evidence.result_artifact_digest !== digest(canonicalJson(arm.nodes.map((node) => node.result_artifact_digest)))) errors.push(`${path}.evidence.result_artifact_digest: aggregate contradicts node result artifacts`);
  if (canonicalJson(evidence.route_digests) !== canonicalJson(arm.nodes.map((node) => node.route_digest))) errors.push(`${path}.evidence.route_digests: aggregate contradicts node routes`);
  errors.push(...usageSemanticErrors(arm, nodesById, path));

  const eventIds = new Set();
  for (const [index, event] of arm.events.entries()) {
    const eventPath = `${path}.events[${index}]`;
    if (eventIds.has(event.event_id)) errors.push(`${eventPath}.event_id: duplicate event identity`);
    eventIds.add(event.event_id);
    if (event.node_ref !== null && !nodesById.has(event.node_ref)) errors.push(`${eventPath}.node_ref: unknown node reference`);
    if (event.occurred_ms < arm.dispatch_ready_ms || event.occurred_ms > arm.terminal_ms) errors.push(`${eventPath}: event timestamp escapes the arm window`);
    if (quotaEventKinds.has(event.kind) && (!event.actual || event.model_turns !== 0)) errors.push(`${eventPath}: quota lifecycle evidence must be actual and consume zero model turns`);
    if (updateEventKinds.has(event.kind) && (!event.actual || event.session_leases !== 0)) errors.push(`${eventPath}: update evidence must be actual and have zero active session leases`);
    if (event.kind === "update_simulation" && event.actual) errors.push(`${eventPath}: update simulation cannot be actual`);
    if (event.kind === "new_model_explored") {
      const node = nodesById.get(event.node_ref);
      if (!event.actual || !node || node.role !== "model_explorer" || node.operation !== "readonly" || node.worktree_digest !== null) errors.push(`${eventPath}: new-model exploration must bind an actual readonly model-explorer node`);
    }
    if (event.kind === "host_restart_reported" && !event.actual) errors.push(`${eventPath}: host restart evidence must be actual`);
  }
  return errors;
}

function standaloneCaseSemanticErrors(arm, armName, frozenCase, frozenFacts, evidenceVersion, path) {
  const errors = [];
  if (!frozenCase || !isObject(arm)) return errors;
  const expectedTreatment = frozenCase.stratum === "continuation_isolation" ? "v05_same_session_team" : "v05_adaptive_team";
  const workflowValid = armName === "A"
    ? ["legacy_one_shot", "legacy_fresh_handoff"].includes(arm.workflow)
    : arm.workflow === expectedTreatment;
  if (!workflowValid) errors.push(`${path}.workflow: differs from frozen case workflow`);
  if (frozenCase.stratum === "continuation_isolation") {
    if (arm.provider !== frozenCase.frozen_provider) errors.push(`${path}.provider: differs from frozen continuation provider`);
    if (evidenceVersion === 2 && (arm.model !== frozenFacts?.continuation_model
      || arm.nodes?.some((node) => node.provider !== frozenCase.frozen_provider || node.model !== frozenFacts?.continuation_model))) errors.push(`${path}.nodes: continuation identity differs from the exact frozen provider/model`);
  }
  if (evidenceVersion === 2 && frozenCase.mode === "readonly" && arm.nodes?.some((node) => node.operation === "worker")) errors.push(`${path}.nodes: readonly frozen case cannot contain a worker node`);
  if (evidenceVersion === 2 && frozenCase.stratum === "adaptive") {
    const implementers = arm.nodes?.filter((node) => node.role === "implementer" && node.operation === "worker") ?? [];
    if (armName === "A" && (arm.nodes?.length !== 1 || implementers.length !== 1)) errors.push(`${path}.nodes: adaptive control requires exactly one worker implementer`);
    if (armName === "B") {
      const reviewers = arm.nodes?.filter((node) => node.role === "reviewer" && node.operation !== "worker") ?? [];
      if (implementers.length !== 1 || reviewers.length < 1 || !reviewers.some((reviewer) => reviewer.provider !== implementers[0]?.provider)) errors.push(`${path}.nodes: adaptive treatment requires one worker implementer and a distinct-provider readonly reviewer`);
    }
  }
  return errors;
}

function v2FrozenFactsSemanticErrors(frozenFacts, stratum, path) {
  const errors = [];
  for (const field of ["catalog_digest", "quota_digest", "update_digest"]) {
    if (typeof frozenFacts?.[field] !== "string") errors.push(`${path}: v2 receipt is missing ${field}`);
  }
  if (frozenFacts?.verification_slot_limit !== 1) errors.push(`${path}.verification_slot_limit: v2 defaults to one heavy verification slot`);
  if (!Object.hasOwn(frozenFacts ?? {}, "continuation_model")) errors.push(`${path}: v2 receipt is missing continuation_model`);
  else if (stratum === "continuation_isolation" ? typeof frozenFacts.continuation_model !== "string" : frozenFacts.continuation_model !== null) errors.push(`${path}.continuation_model: must freeze an exact continuation model only for the continuation stratum and remain null for adaptive work`);
  return errors;
}

function semanticErrors(input) {
  const errors = [];
  if (!isObject(input)) return errors;
  const evidenceVersion = input.evidence_version === 2 ? 2 : 1;
  const ids = new Set();
  const sessionOwners = new Map();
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
    if (evidenceVersion === 2) errors.push(...v2FrozenFactsSemanticErrors(pair.frozen_facts, pair.stratum, `$.pairs[${index}].frozen_facts`));
    for (const armName of ["A", "B"]) {
      const arm = pair.arms[armName];
      if (!isObject(arm)) continue;
      if (arm.arm !== armName) errors.push(`$.pairs[${index}].arms.${armName}.arm: receipt is bound to the wrong arm`);
      errors.push(...armSemanticErrors(arm, `$.pairs[${index}].arms.${armName}`));
      if (arm.frozen_facts_digest !== pair.frozen_facts_digest) errors.push(`$.pairs[${index}].arms.${armName}.frozen_facts_digest: differs from pair`);
      if (arm.acceptance?.command_evidence_digest !== pair.frozen_facts?.acceptance_digest) errors.push(`$.pairs[${index}].arms.${armName}.acceptance.command_evidence_digest: differs from frozen acceptance commands`);
      if (arm.artifacts?.noise_floor_bytes !== pair.frozen_facts?.noise_floor_bytes) errors.push(`$.pairs[${index}].arms.${armName}.artifacts.noise_floor_bytes: differs from frozen facts`);
      if (arm.artifacts?.budget_bytes !== pair.frozen_facts?.artifact_budget_bytes) errors.push(`$.pairs[${index}].arms.${armName}.artifacts.budget_bytes: differs from frozen facts`);
      if (evidenceVersion === 2) {
        errors.push(...v2ArmSemanticErrors(arm, pair, input, `$.pairs[${index}].arms.${armName}`));
        for (const session of arm.sessions ?? []) {
          const priorOwner = sessionOwners.get(session.session_digest);
          if (priorOwner) errors.push(`$.pairs[${index}].arms.${armName}.sessions: native session digest is reused across arms (${priorOwner})`);
          else sessionOwners.set(session.session_digest, `${pair.pair_id}:${armName}`);
        }
      }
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
      const frozenModel = pair.frozen_facts?.continuation_model;
      for (const armName of ["A", "B"]) {
        const nodes = Array.isArray(pair.arms[armName]?.nodes) ? pair.arms[armName].nodes : [];
        if (evidenceVersion === 2 && (pair.arms[armName]?.model !== frozenModel
          || nodes.some((node) => node.provider !== pair.frozen_provider || node.model !== frozenModel))) errors.push(`$.pairs[${index}].arms.${armName}.nodes: continuation identity differs from the exact frozen provider/model`);
      }
    } else if (pair.frozen_provider !== null) {
      errors.push(`$.pairs[${index}].frozen_provider: adaptive pairs must not freeze a provider`);
    }
    if (evidenceVersion === 2 && pair.stratum === "adaptive") {
      const treatmentNodes = Array.isArray(pair.arms.B?.nodes) ? pair.arms.B.nodes : [];
      const implementers = treatmentNodes.filter((node) => node.role === "implementer" && node.operation === "worker");
      const reviewers = treatmentNodes.filter((node) => node.role === "reviewer" && node.operation !== "worker");
      if (implementers.length !== 1 || reviewers.length < 1) errors.push(`$.pairs[${index}].arms.B: adaptive treatment requires one worker implementer and at least one readonly reviewer`);
      if (implementers.length === 1 && !reviewers.some((reviewer) => reviewer.provider !== implementers[0].provider)) errors.push(`$.pairs[${index}].arms.B: adaptive reviewer must use a distinct provider from the implementer`);
    }
    if (evidenceVersion === 2 && pair.pair_id === "pair-09") {
      const treatment = pair.arms.B;
      const nodes = Array.isArray(treatment?.nodes) ? treatment.nodes : [];
      const blind = nodes.filter((node) => node.blind_round === 1 && node.role === "challenger");
      const cross = nodes.filter((node) => node.blind_round === 2 && node.role === "reviewer");
      const bothProviders = (entries) => new Set(entries.map((node) => node.provider)).size === 2;
      if (blind.length < 2 || !bothProviders(blind) || blind.some((node) => node.peer_output_visible)) errors.push(`$.pairs[${index}].arms.B: pair-09 blind first round needs hidden independent Claude and Grok nodes`);
      if (cross.length < 2 || !bothProviders(cross) || cross.some((node) => !node.peer_output_visible)) errors.push(`$.pairs[${index}].arms.B: pair-09 cross-review round needs visible Claude and Grok reviewer nodes`);
      if (blind.length >= 2 && cross.length >= 2
        && Math.max(...blind.map((node) => node.terminal_ms)) >= Math.min(...cross.map((node) => node.dispatch_ready_ms))) errors.push(`$.pairs[${index}].arms.B: pair-09 blind round must terminalize before cross-review dispatch without overlap`);
      if (typeof treatment?.evidence?.adjudication_digest !== "string" || typeof pair.arms.A?.evidence?.adjudication_digest !== "string") errors.push(`$.pairs[${index}]: pair-09 requires bounded Codex adjudication evidence in both arms`);
      else if (treatment.evidence.adjudication_digest !== pair.arms.A.evidence.adjudication_digest) errors.push(`$.pairs[${index}].arms: pair-09 adjudication digest must match across both arms`);
    }
  }
  const stop = input.stop_state;
  if (isObject(stop)) {
    const failureEvidence = Boolean(stop.failed_arm && stop.failed_receipt && stop.failure_receipt_digest);
    const triggerEvidence = Boolean(stop.trigger_arm && stop.trigger_receipt && stop.trigger_receipt_digest && stop.trigger_event_digest);
    if (stop.triggered && (!stop.reason || !stop.stopped_at_pair || !stop.stopped_case_digest || !stop.stopped_frozen_facts || !stop.stopped_frozen_facts_digest || failureEvidence === triggerEvidence)) errors.push("$.stop_state: a triggered stop needs bounded case/facts and exactly one failed-receipt or trigger-receipt evidence path");
    if (!stop.triggered && (stop.reason !== null || stop.stopped_at_pair !== null || stop.stopped_case_digest !== null || stop.stopped_frozen_facts !== null || stop.stopped_frozen_facts_digest !== null || stop.failed_arm !== null || stop.failed_receipt !== null || stop.failure_receipt_digest !== null || (stop.trigger_arm ?? null) !== null || (stop.trigger_receipt ?? null) !== null || (stop.trigger_receipt_digest ?? null) !== null || (stop.trigger_event_digest ?? null) !== null || stop.unrun_arms?.length)) errors.push("$.stop_state: a non-triggered stop cannot carry stop evidence");
    if (stop.triggered && evidenceVersion === 2) errors.push(...v2FrozenFactsSemanticErrors(stop.stopped_frozen_facts, CASE_BY_ID.get(stop.stopped_at_pair)?.stratum, "$.stop_state.stopped_frozen_facts"));
    if (stop.triggered && isObject(stop.failed_receipt)) {
      errors.push(...armSemanticErrors(stop.failed_receipt, "$.stop_state.failed_receipt"));
      const [pairId, armName] = stop.failed_arm?.split(":") ?? [];
      const stoppedCase = CASE_BY_ID.get(pairId);
      const stoppedFactsDigest = isObject(stop.stopped_frozen_facts) ? digest(canonicalJson(stop.stopped_frozen_facts)) : null;
      if (evidenceVersion === 2) errors.push(...v2ArmSemanticErrors(stop.failed_receipt, {frozen_facts: stop.stopped_frozen_facts}, input, "$.stop_state.failed_receipt"));
      errors.push(...standaloneCaseSemanticErrors(stop.failed_receipt, armName, stoppedCase, stop.stopped_frozen_facts, evidenceVersion, "$.stop_state.failed_receipt"));
      if (pairId !== stop.stopped_at_pair || stop.failed_receipt.arm !== armName) errors.push("$.stop_state.failed_arm: does not identify failed receipt");
      if (!FAILURE_TERMINAL_STATES.has(stop.failed_receipt.terminal_state) || stop.failed_receipt.accepted) errors.push("$.stop_state.failed_receipt: must be an actually failed or stopped arm");
      if (!stoppedCase || stop.stopped_case_digest !== digest(canonicalJson(stoppedCase))) errors.push("$.stop_state.stopped_case_digest: does not bind frozen stopped case");
      if (stop.stopped_frozen_facts_digest !== stoppedFactsDigest) errors.push("$.stop_state.stopped_frozen_facts_digest: does not bind stopped facts");
      if (stop.failed_receipt.frozen_facts_digest !== stop.stopped_frozen_facts_digest) errors.push("$.stop_state.failed_receipt.frozen_facts_digest: differs from stopped facts");
      if (stop.failed_receipt.acceptance?.command_evidence_digest !== stop.stopped_frozen_facts?.acceptance_digest) errors.push("$.stop_state.failed_receipt.acceptance.command_evidence_digest: differs from stopped facts");
      if (stop.failed_receipt.artifacts?.noise_floor_bytes !== stop.stopped_frozen_facts?.noise_floor_bytes) errors.push("$.stop_state.failed_receipt.artifacts.noise_floor_bytes: differs from stopped facts");
      if (stop.failed_receipt.artifacts?.budget_bytes !== stop.stopped_frozen_facts?.artifact_budget_bytes) errors.push("$.stop_state.failed_receipt.artifacts.budget_bytes: differs from stopped facts");
      if (stop.failed_receipt.build_identity !== input.build?.build_identity) errors.push("$.stop_state.failed_receipt.build_identity: differs from benchmark build");
      if (stop.failure_receipt_digest !== digest(canonicalJson(stop.failed_receipt))) errors.push("$.stop_state.failure_receipt_digest: does not bind failed receipt");
      const completedPair = input.pairs?.find((pair) => pair.pair_id === pairId);
      const completed = completedPair?.arms?.[armName];
      if (evidenceVersion === 2 && !completed) for (const session of stop.failed_receipt.sessions ?? []) {
        if (sessionOwners.has(session.session_digest)) errors.push("$.stop_state.failed_receipt.sessions: native session digest is reused from a completed arm");
      }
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
    if (stop.triggered && isObject(stop.trigger_receipt)) {
      errors.push(...armSemanticErrors(stop.trigger_receipt, "$.stop_state.trigger_receipt"));
      const [pairId, armName] = stop.trigger_arm?.split(":") ?? [];
      const stoppedCase = CASE_BY_ID.get(pairId);
      const stoppedFactsDigest = isObject(stop.stopped_frozen_facts) ? digest(canonicalJson(stop.stopped_frozen_facts)) : null;
      if (pairId !== stop.stopped_at_pair || stop.trigger_receipt.arm !== armName) errors.push("$.stop_state.trigger_arm: does not identify trigger receipt");
      if (!stoppedCase || stop.stopped_case_digest !== digest(canonicalJson(stoppedCase))) errors.push("$.stop_state.stopped_case_digest: does not bind frozen stopped case");
      if (stop.stopped_frozen_facts_digest !== stoppedFactsDigest) errors.push("$.stop_state.stopped_frozen_facts_digest: does not bind stopped facts");
      if (stop.trigger_receipt.frozen_facts_digest !== stop.stopped_frozen_facts_digest) errors.push("$.stop_state.trigger_receipt.frozen_facts_digest: differs from stopped facts");
      if (stop.trigger_receipt.acceptance?.command_evidence_digest !== stop.stopped_frozen_facts?.acceptance_digest) errors.push("$.stop_state.trigger_receipt.acceptance.command_evidence_digest: differs from stopped facts");
      if (stop.trigger_receipt.artifacts?.noise_floor_bytes !== stop.stopped_frozen_facts?.noise_floor_bytes
        || stop.trigger_receipt.artifacts?.budget_bytes !== stop.stopped_frozen_facts?.artifact_budget_bytes) errors.push("$.stop_state.trigger_receipt.artifacts: differs from stopped facts");
      if (stop.trigger_receipt.build_identity !== input.build?.build_identity) errors.push("$.stop_state.trigger_receipt.build_identity: differs from benchmark build");
      if (!stop.trigger_receipt.accepted || stop.trigger_receipt.terminal_state !== "accepted") errors.push("$.stop_state.trigger_receipt: accepted trigger path requires an accepted terminal arm");
      if (evidenceVersion !== 2) errors.push("$.stop_state.trigger_receipt: accepted trigger path requires v2 evidence");
      else {
        errors.push(...v2ArmSemanticErrors(stop.trigger_receipt, {frozen_facts: stop.stopped_frozen_facts}, input, "$.stop_state.trigger_receipt"));
        const actualStopEvents = stop.trigger_receipt.events?.filter((event) => event.actual && event.kind === "stop_gate_triggered") ?? [];
        if (actualStopEvents.length !== 1 || actualStopEvents[0].evidence_digest !== stop.trigger_event_digest) errors.push("$.stop_state.trigger_event_digest: does not bind exactly one actual stop event in the trigger receipt");
      }
      errors.push(...standaloneCaseSemanticErrors(stop.trigger_receipt, armName, stoppedCase, stop.stopped_frozen_facts, evidenceVersion, "$.stop_state.trigger_receipt"));
      if (stop.trigger_receipt_digest !== digest(canonicalJson(stop.trigger_receipt))) errors.push("$.stop_state.trigger_receipt_digest: does not bind trigger receipt");
      const completedPair = input.pairs?.find((pair) => pair.pair_id === pairId);
      const completed = completedPair?.arms?.[armName];
      if (evidenceVersion === 2 && !completed) for (const session of stop.trigger_receipt.sessions ?? []) {
        if (sessionOwners.has(session.session_digest)) errors.push("$.stop_state.trigger_receipt.sessions: native session digest is reused from a completed arm");
      }
      if (completedPair && (completedPair.case_digest !== stop.stopped_case_digest || completedPair.frozen_facts_digest !== stop.stopped_frozen_facts_digest || canonicalJson(completedPair.frozen_facts) !== canonicalJson(stop.stopped_frozen_facts))) errors.push("$.stop_state: stopped case or facts differ from completed pair");
      if (new Set(stop.unrun_arms).size !== stop.unrun_arms.length) errors.push("$.stop_state.unrun_arms: duplicate unrun arm");
      if (stop.unrun_arms.includes(stop.trigger_arm)) errors.push("$.stop_state.unrun_arms: trigger arm cannot also be unrun");
      if (stoppedCase) {
        const firstArmName = stoppedCase.arm_order[0];
        const secondArmName = stoppedCase.arm_order[1];
        const secondArmId = `${pairId}:${secondArmName}`;
        if (armName === firstArmName) {
          if (completedPair) errors.push("$.stop_state: accepted frozen first-arm trigger cannot have a completed matched pair");
          if (!stop.unrun_arms.includes(secondArmId)) errors.push("$.stop_state.unrun_arms: accepted frozen first-arm trigger requires frozen second arm to remain unrun");
        } else if (armName === secondArmName) {
          if (!completed || canonicalJson(completed) !== canonicalJson(stop.trigger_receipt)) errors.push("$.stop_state.trigger_receipt: differs from referenced completed second arm");
          const retainedFirst = completedPair?.arms?.[firstArmName];
          if (!retainedFirst || FAILURE_TERMINAL_STATES.has(retainedFirst.terminal_state)) errors.push("$.stop_state: accepted frozen second-arm trigger requires a retained non-failing first arm");
        }
      }
      for (const unrun of stop.unrun_arms) {
        const [unrunPair] = unrun.split(":");
        if (input.pairs?.some((pair) => pair.pair_id === unrunPair)) errors.push("$.stop_state.unrun_arms: completed pair cannot be unrun");
      }
    }
  }
  const completedStopEvents = (input.pairs ?? []).flatMap((pair) => ["A", "B"].flatMap((armName) => {
    const arm = pair.arms?.[armName];
    return Array.isArray(arm?.events) ? arm.events
      .filter((event) => event.kind === "stop_gate_triggered" && event.actual === true)
      .map((event) => ({owner: `${pair.pair_id}:${armName}`, arm, event})) : [];
  }));
  if (completedStopEvents.length > 0
    && (!stop?.triggered || !stop?.trigger_receipt || completedStopEvents.some(({owner, arm, event}) => owner !== stop.trigger_arm
      || event.evidence_digest !== stop.trigger_event_digest || canonicalJson(arm) !== canonicalJson(stop.trigger_receipt)))) errors.push("$.stop_state: actual stop event is orphaned from the exact top-level trigger arm and receipt");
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
  const evidenceVersion = input.evidence_version === 2 ? 2 : 1;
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
  if (evidenceVersion === 2) {
    for (const pair of pairs) {
      for (const node of pair.arms.B.nodes) if (node.accepted_contribution) contributions[node.provider] += 1;
    }
  } else {
    for (const pair of pairs) if (pair.arms.B.accepted) contributions[pair.arms.B.provider] += 1;
  }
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
  const cost = costDiagnostics(pairs);
  const eventArms = evidenceVersion === 2
    ? pairs.flatMap((pair) => [pair.arms.A, pair.arms.B])
    : [];
  const allEvents = evidenceVersion === 2
    ? eventArms.flatMap((arm) => arm.events)
    : [];
  const actualEvent = (kind) => allEvents.some((event) => event.kind === kind && event.actual === true);
  const quotaKinds = [
    "quota_low_excluded",
    "quota_reserve_overridden",
    "quota_exhausted_removed",
    "quota_reset_reentered",
    "quota_stale_corrected",
    "quota_unknown_preserved"
  ];
  const quotaLifecycle = eventArms.some((arm) => {
    const actual = arm.events.filter((event) => event.actual === true);
    const lifecycleDigests = new Set(actual.filter((event) => quotaEventKinds.has(event.kind)).map((event) => event.lifecycle_digest));
    return [...lifecycleDigests].some((lifecycleDigest) => {
      const lifecycle = actual.filter((event) => event.lifecycle_digest === lifecycleDigest);
      const byKind = (kind) => lifecycle.filter((event) => event.kind === kind);
      return quotaKinds.every((kind) => byKind(kind).length > 0)
        && byKind("quota_low_excluded").some((low) => byKind("quota_exhausted_removed").some((exhausted) => exhausted.occurred_ms > low.occurred_ms
          && byKind("quota_reset_reentered").some((reset) => reset.occurred_ms > exhausted.occurred_ms)));
    });
  });
  const sampleComposition = pairs.length >= 9
    && pairs.length <= 12
    && pairs.filter(({mode}) => mode === "readonly").length >= 4
    && pairs.filter(({mode}) => mode === "writer").length >= 5
    && pairs.filter(({task_level}) => task_level === "L3").length >= 4
    && pairs.filter(({stratum}) => stratum === "continuation_isolation").length >= 4
    && pairs.filter(({stratum}) => stratum === "adaptive").length >= 5;
  const gates = {
    evidence_v2: evidenceVersion === 2,
    complete_sample: pairs.length >= 9,
    sample_composition: sampleComposition,
    treatment_acceptance: rateB !== null && rateA !== null && rateB >= 0.75 && rateB >= rateA,
    median_quality_delta: median(deltas) >= 2,
    treatment_wins: deltas.filter((delta) => delta > 0).length >= 6,
    nonnegative_category_medians: Object.values(categoryMedians).every((value) => value >= 0),
    provider_contributions: contributions.claude >= 2 && contributions.grok >= 2,
    blind_quality_review: pairs.every((pair) => [pair.arms.A, pair.arms.B].every((arm) => arm.blind_review.reviewer_blind && arm.blind_review.arm_hidden && arm.blind_review.provider_hidden && arm.blind_review.timing_hidden && arm.blind_review.cost_hidden)),
    exact_build_receipts: pairs.every((pair) => [pair.arms.A, pair.arms.B].every((arm) => arm.build_identity === input.build.build_identity
      && (evidenceVersion !== 2 || arm.nodes.every((node) => node.build_identity === input.build.build_identity)))),
    no_model_drift: pairs.every((pair) => [pair.arms.A, pair.arms.B].every((arm) => arm.model === arm.attested_model
      && (evidenceVersion !== 2 || arm.nodes.every((node) => node.model === node.attested_model)))),
    no_ownership_escape: pairs.every((pair) => [pair.arms.A, pair.arms.B].every((arm) => arm.ownership === "clean")),
    zero_blocking_findings: pairs.every((pair) => [pair.arms.A, pair.arms.B].every((arm) => arm.blind_review.critical === 0 && arm.blind_review.important === 0)),
    artifact_noise_comparable: pairDiagnostics.every((pair) => pair.artifacts.comparable),
    artifact_budget: pairDiagnostics.every((pair) => !pair.artifacts.A.budget_exceeded && !pair.artifacts.B.budget_exceeded),
    no_artifact_pollution: pairDiagnostics.every((pair) => pair.artifacts.A.undeclared_roots === 0 && pair.artifacts.B.undeclared_roots === 0),
    no_stop_gate: !input.stop_state.triggered,
    canonical_ttvr: median(ttvrs) !== null && median(ttvrs) >= 0.20 && leaveOneOut.length > 0 && leaveOneOut.every((value) => value > 0),
    measured_cost: cost.status === "comparable" && Object.values(cost.by_stratum).every((entry) => entry.status === "comparable" && entry.class === "measured" && typeof entry.ratio === "number" && entry.ratio <= 1.15),
    catalog_exploration: actualEvent("catalog_refresh") && actualEvent("new_model_explored"),
    quota_lifecycle: quotaLifecycle,
    actual_updates: actualEvent("compatible_update_activated") && actualEvent("incompatible_update_rolled_back"),
    host_restart: actualEvent("host_restart_reported"),
    artifact_amplification: pairDiagnostics.filter((_, index) => pairs[index].mode === "writer").every((pair) => typeof pair.artifact_amplification === "number" && pair.artifact_amplification <= 2),
    defect_window: defectGate(input.defect_observation, pairs),
    actual_activation: input.activation_gate.status === "passed"
  };
  const releaseOnlyGates = new Set(["canonical_ttvr", "measured_cost", "catalog_exploration", "quota_lifecycle", "actual_updates", "host_restart", "artifact_amplification", "defect_window", "actual_activation"]);
  const day0GateNames = Object.keys(gates).filter((name) => !releaseOnlyGates.has(name));
  const diagnosticQualityPass = day0GateNames.filter((name) => name !== "evidence_v2").every((name) => gates[name]);
  const qualityGo = day0GateNames.every((name) => gates[name]);
  const releaseGo = qualityGo && [...releaseOnlyGates].every((name) => gates[name]);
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
    evidence_version: evidenceVersion,
    protocol_version: input.protocol_version,
    protocol_digest: PROTOCOL_DIGEST,
    cases_digest: CASES_DIGEST,
    build_identity: input.build.build_identity,
    complete_pairs: pairs.length,
    partial,
    quality_go: qualityGo,
    diagnostic_quality_pass: diagnosticQualityPass,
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
      cost,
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
