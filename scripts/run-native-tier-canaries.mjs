#!/usr/bin/env node

import {execFile} from "node:child_process";
import {createHash} from "node:crypto";
import {lstat, open, readFile, readdir, readlink, stat} from "node:fs/promises";
import {join, relative, resolve} from "node:path";
import process from "node:process";
import {promisify} from "node:util";
import {fileURLToPath, pathToFileURL} from "node:url";

import {loadBuildInfo} from "../src/shared/build-info.mjs";
import {createClaudeProvider} from "../src/providers/claude/index.mjs";
import {createGrokProvider} from "../src/providers/grok/index.mjs";
import {routingDigest} from "../src/routing/model-catalog.mjs";

const execFileAsync = promisify(execFile);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const DEFAULT_PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const EVIDENCE_SCHEMA = JSON.parse(await readFile(new URL("../schemas/native-canary-evidence.schema.json", import.meta.url), "utf8"));
const MODEL_CATALOG_SCHEMA = JSON.parse(await readFile(new URL("../schemas/model-catalog.schema.json", import.meta.url), "utf8"));

const MAX_OUTPUT_BYTES = 128 * 1024;
const MAX_CATALOG_BYTES = 256 * 1024;
const DEFAULT_INVENTORY_BYTES = 64 * 1024 * 1024;
const MAX_INVENTORY_BYTES = 512 * 1024 * 1024;
const CATALOG_FRESHNESS_MS = 15 * 60_000;

const PROVIDERS = Object.freeze({
  claude: Object.freeze({
    name: "claude-code",
    protocol: "stream-json",
    firstMarker: "CODEX_AGENT_TEAM_CLAUDE_OK",
    secondMarker: "CODEX_AGENT_TEAM_CLAUDE_CONTINUATION_OK"
  }),
  grok: Object.freeze({
    name: "grok-build",
    protocol: "acp",
    firstMarker: "CODEX_AGENT_TEAM_GROK_OK",
    secondMarker: "CODEX_AGENT_TEAM_GROK_CONTINUATION_OK"
  })
});

class NativeTierRunnerError extends Error {
  constructor(code) {
    super(code);
    this.name = "NativeTierRunnerError";
    this.code = code;
  }
}

const invalidInput = (code) => {
  throw new NativeTierRunnerError(code);
};

export async function loadIntegratedBuildIdentity({loader = loadBuildInfo} = {}) {
  return loader(new URL("../src/mcp/server.mjs", import.meta.url));
}

function gitEnvironment() {
  const environment = {...process.env};
  for (const name of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES"
  ]) delete environment[name];
  environment.GIT_OPTIONAL_LOCKS = "0";
  return environment;
}

function consumeInventoryBytes(budget, amount) {
  budget.bytes += amount;
  if (budget.bytes > budget.maximum) invalidInput("inventory_budget_exceeded");
}

async function digestFile(path, budget) {
  const handle = await open(path, "r");
  const digest = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    while (true) {
      const {bytesRead} = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      consumeInventoryBytes(budget, bytesRead);
      digest.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return digest.digest("hex");
}

async function hashWorkspaceEntry(root, path, budget, digest) {
  const metadata = await lstat(path);
  const name = relative(root, path).replaceAll("\\", "/");
  consumeInventoryBytes(budget, Buffer.byteLength(name) + 32);
  const mode = metadata.mode & 0o7777;
  if (metadata.isSymbolicLink()) {
    const target = await readlink(path);
    consumeInventoryBytes(budget, Buffer.byteLength(target));
    digest.update(JSON.stringify({name, type: "symlink", mode, target}));
    budget.entries += 1;
    return;
  }
  if (metadata.isDirectory()) {
    digest.update(JSON.stringify({name, type: "directory", mode}));
    budget.entries += 1;
    for (const child of (await readdir(path)).sort()) {
      await hashWorkspaceEntry(root, join(path, child), budget, digest);
    }
    return;
  }
  if (metadata.isFile()) {
    if (metadata.size > budget.maximum - budget.bytes) invalidInput("inventory_budget_exceeded");
    const contentDigest = await digestFile(path, budget);
    digest.update(JSON.stringify({name, type: "file", mode, size: metadata.size, content_digest: contentDigest}));
    budget.entries += 1;
    return;
  }
  digest.update(JSON.stringify({name, type: "other", mode, size: metadata.size}));
  budget.entries += 1;
}

async function captureWorkspaceBytes(root, maximumBytes) {
  const budget = {bytes: 0, entries: 0, maximum: maximumBytes};
  const digest = createHash("sha256");
  for (const child of (await readdir(root)).sort()) {
    if (child === ".git") continue;
    await hashWorkspaceEntry(root, join(root, child), budget, digest);
  }
  return {digest: digest.digest("hex"), bytes: budget.bytes, entries: budget.entries};
}

export async function captureRepositoryInventory({
  projectRoot = DEFAULT_PROJECT_ROOT,
  maximumBytes = DEFAULT_INVENTORY_BYTES
} = {}) {
  const root = resolve(projectRoot);
  const boundedMaximum = Number(maximumBytes);
  if (!Number.isInteger(boundedMaximum) || boundedMaximum < 1 || boundedMaximum > MAX_INVENTORY_BYTES) {
    invalidInput("inventory_budget_invalid");
  }
  const commandOptions = {
    encoding: "buffer",
    maxBuffer: 1024 * 1024,
    timeout: 15_000,
    env: gitEnvironment()
  };
  const [worktrees, repositoryState, indexFlags, workspace] = await Promise.all([
    execFileAsync("git", ["-C", root, "worktree", "list", "--porcelain", "-z"], commandOptions),
    execFileAsync(
      "git",
      ["-C", root, "status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignore-submodules=none"],
      commandOptions
    ),
    execFileAsync("git", ["-C", root, "ls-files", "-v", "-z"], commandOptions),
    captureWorkspaceBytes(root, boundedMaximum)
  ]);
  const topLevelDirectories = (await readdir(root, {withFileTypes: true}))
    .filter((entry) => entry.name !== ".git" && (entry.isDirectory() || entry.isSymbolicLink()))
    .map((entry) => `${entry.isSymbolicLink() ? "symlink" : "directory"}:${entry.name}`)
    .sort();
  return {
    worktree_list_digest: sha256(worktrees.stdout),
    repository_state_digest: sha256(JSON.stringify({
      workspace_digest: workspace.digest,
      status_digest: sha256(repositoryState.stdout),
      index_flags_digest: sha256(indexFlags.stdout)
    })),
    repository_bound_bytes: workspace.bytes,
    repository_entry_count: workspace.entries,
    index_flags_digest: sha256(indexFlags.stdout),
    top_level_generated_root_inventory_digest: sha256(JSON.stringify(topLevelDirectories)),
    top_level_directory_count: topLevelDirectories.length
  };
}

export async function createNativeCanaryProvider({provider, model, buildInfo}) {
  if (provider === "claude") return createClaudeProvider({buildInfo, nativeModel: model});
  if (provider === "grok") return createGrokProvider({buildInfo, model});
  invalidInput("candidate_provider_invalid");
}

const MODEL_ID_PATTERNS = Object.freeze({
  claude: /^claude-[A-Za-z0-9][A-Za-z0-9._-]{0,248}$/,
  grok: /^grok-[A-Za-z0-9][A-Za-z0-9._-]{0,250}$/
});

function candidateHasSensitiveShape(value) {
  return /[\u0000-\u001f\u007f-\u009f]/u.test(value)
    || /^(?:hf_[A-Za-z0-9._-]+|(?:sk|xai)-[A-Za-z0-9._-]{8,}|(?:ghp_|github_pat_)[A-Za-z0-9._-]{8,})$/i.test(value)
    || /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}$/.test(value)
    || /(?:^|[^a-z0-9])(?:authorization|bearer|token|password|passwd|secret|api[_ -]?key|private[_ -]?key)(?:$|[^a-z0-9])/i.test(value)
    || value.includes("/")
    || value.includes("\\")
    || /(?:^|[.-])\.\.(?:$|[.-])/.test(value)
    || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)
    || /^[^\s/:]+:[^\s@]+@[^\s]+$/.test(value);
}

function validateCandidate(provider, value, selectable = null) {
  if (typeof value !== "string") invalidInput("candidate_model_invalid");
  if (candidateHasSensitiveShape(value)) invalidInput("candidate_model_sensitive");
  if (value.length === 0
    || value !== value.trim()
    || Buffer.byteLength(value) > 256
    || !MODEL_ID_PATTERNS[provider]?.test(value)) {
    invalidInput("candidate_model_unrecognized");
  }
  if (selectable !== null && !selectable.has(`${PROVIDERS[provider].name}\0${value}`)) {
    invalidInput("candidate_model_unrecognized");
  }
  return value;
}

function validateCandidateSet(rawCandidates, selectable = null) {
  return Object.fromEntries(Object.keys(PROVIDERS).map((provider) => [
    provider,
    rawCandidates[provider].map((value) => validateCandidate(provider, value, selectable))
  ]));
}

function validateBuildIdentity(identity) {
  const validVersion = typeof identity?.version === "string"
    && identity.version.length > 0
    && Buffer.byteLength(identity.version) <= 100
    && !/[\u0000-\u001f\u007f-\u009f]/u.test(identity.version);
  if (!validVersion
    || !/^[0-9a-f]{40,64}$/.test(identity?.commit ?? "")
    || !/^[0-9a-f]{40,64}$/.test(identity?.tree ?? "")
    || !/^[0-9a-f]{64}$/.test(identity?.digest ?? "")) {
    invalidInput("build_identity_unbound");
  }
  return identity;
}

export async function loadCatalogManifest({file, maximumBytes = MAX_CATALOG_BYTES} = {}) {
  try {
    const metadata = await stat(file);
    if (!metadata.isFile() || metadata.size > maximumBytes) invalidInput("catalog_too_large");
    const bytes = await readFile(file);
    if (bytes.length > maximumBytes) invalidInput("catalog_too_large");
    return JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    if (error instanceof NativeTierRunnerError) throw error;
    invalidInput("catalog_invalid");
  }
}

// Historical positive UTC leap seconds published through the latest occurrence
// on 2016-12-31. Numeric offsets are validated by converting to these UTC
// boundaries rather than by comparing their local calendar text.
const LEAP_SECOND_UTC_DATES = Object.freeze([
  "1972-06-30", "1972-12-31", "1973-12-31", "1974-12-31", "1975-12-31",
  "1976-12-31", "1977-12-31", "1978-12-31", "1979-12-31", "1981-06-30",
  "1982-06-30", "1983-06-30", "1985-06-30", "1987-12-31", "1989-12-31",
  "1990-12-31", "1992-06-30", "1993-06-30", "1994-06-30", "1995-12-31",
  "1997-06-30", "1998-12-31", "2005-12-31", "2008-12-31", "2012-06-30",
  "2015-06-30", "2016-12-31"
]);
const LEAP_SECOND_UTC_BOUNDARIES = Object.freeze(LEAP_SECOND_UTC_DATES.map((date) =>
  Date.parse(`${date}T23:59:59Z`) + 1_000));

function rfc3339Milliseconds(value) {
  if (typeof value !== "string") return Number.NaN;
  const match = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(\.(\d+))?([Zz]|[+-]\d{2}:\d{2})$/.exec(value);
  if (match === null) return Number.NaN;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, fraction = "", , zone] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  if (year < 1 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 60) {
    return Number.NaN;
  }
  const maximumDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > maximumDay) return Number.NaN;
  if (!/[Zz]/.test(zone)) {
    const zoneHour = Number(zone.slice(1, 3));
    const zoneMinute = Number(zone.slice(4, 6));
    if (zoneHour > 23 || zoneMinute > 59) return Number.NaN;
  }
  const normalizedZone = zone.toUpperCase();
  if (second === 60) {
    const utcBoundary = Date.parse(
      `${yearText}-${monthText}-${dayText}T${hourText}:${minuteText}:59${normalizedZone}`
    ) + 1_000;
    if (!LEAP_SECOND_UTC_BOUNDARIES.includes(utcBoundary)) return Number.NaN;
  }
  const normalized = `${yearText}-${monthText}-${dayText}T${hourText}:${minuteText}:${second === 60 ? "59" : secondText}${fraction}${normalizedZone}`;
  const milliseconds = Date.parse(normalized);
  return Number.isFinite(milliseconds) ? milliseconds + (second === 60 ? 1_000 : 0) : Number.NaN;
}

const isRfc3339DateTime = (value) => Number.isFinite(rfc3339Milliseconds(value));
const isoMilliseconds = rfc3339Milliseconds;

function validateCatalogCoverage(catalog, rawCandidates, now) {
  if (catalog === null || typeof catalog !== "object" || Array.isArray(catalog)
    || catalog.catalog_version !== 1
    || !Array.isArray(catalog.entries)
    || catalog.entries.length > 256
    || !/^[0-9a-f]{64}$/.test(catalog.digest ?? "")) invalidInput("catalog_invalid");
  if (collectSchemaErrors(MODEL_CATALOG_SCHEMA, catalog, "$", MODEL_CATALOG_SCHEMA).length > 0) {
    invalidInput("catalog_invalid");
  }
  const body = {...catalog};
  delete body.digest;
  if (routingDigest("model-catalog", body) !== catalog.digest) invalidInput("catalog_digest_mismatch");
  const generatedAt = isoMilliseconds(catalog.generated_at);
  const catalogAge = now - generatedAt;
  if (!Number.isFinite(generatedAt) || catalogAge < 0 || catalogAge > CATALOG_FRESHNESS_MS) {
    invalidInput("catalog_stale");
  }
  const selectable = new Map();
  for (const entry of catalog.entries) {
    if (entry?.provider !== "claude-code" && entry?.provider !== "grok-build") continue;
    if (entry.selectable !== true) continue;
    const observedAt = isoMilliseconds(entry.observed_at);
    const age = now - observedAt;
    const exactModel = typeof entry.exact_model === "string" ? entry.exact_model : null;
    const providerVersion = typeof entry.provider_version === "string" ? entry.provider_version : null;
    if (entry.status !== "verified"
      || entry.entitled !== true
      || entry.healthy !== true
      || entry.native_proof !== true
      || exactModel === null
      || !MODEL_ID_PATTERNS[entry.provider === "claude-code" ? "claude" : "grok"]?.test(exactModel)
      || providerVersion === null
      || providerVersion.length === 0
      || providerVersion.length > 128
      || !["frontier", "balanced", "fast"].includes(entry.tier)
      || !Number.isFinite(observedAt)
      || age < 0
      || age > CATALOG_FRESHNESS_MS) invalidInput("catalog_entry_invalid");
    const key = `${entry.provider}\0${exactModel}`;
    if (selectable.has(key)) invalidInput("catalog_entry_invalid");
    selectable.set(key, {
      provider: entry.provider,
      exact_model: exactModel,
      provider_version: providerVersion,
      tier: entry.tier
    });
  }
  const candidates = validateCandidateSet(rawCandidates, selectable);
  const expectedKeys = [
    ...candidates.claude.map((model) => `claude-code\0${model}`),
    ...candidates.grok.map((model) => `grok-build\0${model}`)
  ].sort();
  if (JSON.stringify([...selectable.keys()].sort()) !== JSON.stringify(expectedKeys)) {
    invalidInput("catalog_coverage_mismatch");
  }
  return {
    coverage: {
      mode: "catalog_complete",
      catalog_coverage_complete: true,
      task10_complete: false,
      catalog_digest: catalog.digest,
      catalog_age_ms: catalogAge
    },
    selectable,
    candidates
  };
}

function parseInvocation(argv, env) {
  const rawCandidates = {claude: [], grok: []};
  let catalogFile = null;
  let allowSubset = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--allow-subset") {
      allowSubset = true;
      continue;
    }
    if (argument === "--catalog-file" || argument?.startsWith?.("--catalog-file=")) {
      const value = argument === "--catalog-file" ? argv[++index] : argument.slice("--catalog-file=".length);
      if (catalogFile !== null || typeof value !== "string" || value.trim().length === 0 || Buffer.byteLength(value) > 4096) {
        invalidInput("catalog_argument_invalid");
      }
      catalogFile = value;
      continue;
    }
    let provider = null;
    let value = null;
    for (const name of Object.keys(PROVIDERS)) {
      const flag = `--${name}-model`;
      if (argument === flag) {
        provider = name;
        value = argv[++index];
        break;
      }
      if (argument.startsWith(`${flag}=`)) {
        provider = name;
        value = argument.slice(flag.length + 1);
        break;
      }
    }
    if (provider === null) invalidInput("candidate_argument_invalid");
    if (typeof value !== "string") invalidInput("candidate_model_invalid");
    rawCandidates[provider].push(value);
  }
  for (const [provider, environmentName] of [
    ["claude", "CODEX_AGENT_TEAM_CLAUDE_MODEL"],
    ["grok", "CODEX_AGENT_TEAM_GROK_MODEL"]
  ]) {
    if (typeof env?.[environmentName] === "string" && env[environmentName].trim().length > 0) {
      rawCandidates[provider].push(env[environmentName]);
    }
    rawCandidates[provider] = [...new Set(rawCandidates[provider])];
    if (rawCandidates[provider].length === 0) invalidInput("candidate_provider_missing");
    if (rawCandidates[provider].length > 8) invalidInput("candidate_limit_exceeded");
  }
  if (catalogFile === null && !allowSubset) invalidInput("catalog_required");
  if (catalogFile !== null && allowSubset) invalidInput("catalog_argument_invalid");
  return {rawCandidates, catalogFile, allowSubset};
}

function attestationMatches(attestation, {detail, model, buildIdentity, providerVersion, protocol}) {
  return attestation?.plugin_version === buildIdentity.version
    && attestation?.build_commit === buildIdentity.commit
    && attestation?.facade_digest === buildIdentity.digest
    && attestation?.provider === detail.name
    && attestation?.provider_version === providerVersion
    && attestation?.model === model
    && attestation?.operation === "readonly"
    && attestation?.protocol === protocol
    && attestation?.inherited_mcp_count === 0
    && Array.isArray(attestation?.injected_mcp_servers)
    && attestation.injected_mcp_servers.length === 1
    && attestation.injected_mcp_servers[0] === "repo";
}

const PUBLIC_FAILURE_SCHEMA = EVIDENCE_SCHEMA.$defs.failure.oneOf
  .find((entry) => entry?.type === "object");
const PUBLIC_FAILURE_TAXONOMY = Object.freeze({
  categories: Object.freeze([...PUBLIC_FAILURE_SCHEMA.properties.category.enum]),
  failure_reasons: Object.freeze([...PUBLIC_FAILURE_SCHEMA.properties.failure_reason.enum]),
  retryability: Object.freeze([...PUBLIC_FAILURE_SCHEMA.properties.retryability.enum])
});
const PUBLIC_FAILURE_CLASSES = new Set(PUBLIC_FAILURE_TAXONOMY.categories);
const PUBLIC_FAILURE_REASONS = new Set(PUBLIC_FAILURE_TAXONOMY.failure_reasons);
const PUBLIC_RETRYABILITY = new Set(PUBLIC_FAILURE_TAXONOMY.retryability);

// This is an intentionally normalized runner-local copy of the providers'
// frozen public error contract. Keeping only public codes, reasons, and
// diagnostic categories avoids coupling evidence verification to either
// provider's internal source layout. Schema assertions below prevent drift.
const freezeFailureRule = ({defaultClasses, exactCodes, ...rule}) => Object.freeze({
  ...rule,
  defaultClasses: Object.freeze([...defaultClasses]),
  exactCodes: Object.freeze([...exactCodes])
});
const FAILURE_REASON_RULES = Object.freeze([
  freezeFailureRule({
    reason: "authentication",
    retryability: "after_external_resolution",
    inferredCategory: "authentication",
    defaultClasses: ["authentication"],
    exactCodes: ["authentication_error", "invalid_api_key"],
    diagnostic: /invalid api key|not logged in|please sign in|authentication failed|unauthenticated|unauthorized|oauth token (?:expired|revoked|invalid)|\b(?:401|403)\b/i
  }),
  freezeFailureRule({
    reason: "balance_exhausted",
    retryability: "after_external_resolution",
    inferredCategory: "budget",
    defaultClasses: [],
    exactCodes: ["insufficient_balance", "insufficient_credits", "balance_exhausted"],
    diagnostic: /(?:insufficient|low|empty|depleted|exhausted).{0,32}(?:balance|credits?)|(?:balance|credits?).{0,32}(?:insufficient|low|empty|depleted|exhausted)/i
  }),
  freezeFailureRule({
    reason: "quota_exhausted",
    retryability: "after_external_resolution",
    inferredCategory: "budget",
    defaultClasses: [],
    exactCodes: ["quota_exceeded", "quota_exhausted", "usage_limit_reached"],
    diagnostic: /(?:quota|usage limit).{0,32}(?:exceeded|exhausted|reached)|(?:exceeded|exhausted|reached).{0,32}(?:quota|usage limit)/i
  }),
  freezeFailureRule({
    reason: "rate_limited",
    retryability: "backoff",
    inferredCategory: "budget",
    defaultClasses: [],
    exactCodes: ["rate_limit_error", "rate_limited", "too_many_requests"],
    diagnostic: /rate[ -]?limit(?:ed| exceeded)?|too many requests|\b429\b/i
  }),
  freezeFailureRule({
    reason: "budget_timeout",
    retryability: "fresh_session",
    inferredCategory: "timeout",
    defaultClasses: ["timeout"],
    exactCodes: ["budget_timeout"],
    diagnostic: /immutable budget|budget.{0,32}(?:timeout|timed out)|(?:timeout|timed out).{0,32}budget/i
  }),
  freezeFailureRule({
    reason: "transport",
    retryability: "backoff",
    inferredCategory: "transport",
    defaultClasses: ["transport"],
    exactCodes: ["econnreset", "etimedout", "transport_error"],
    diagnostic: null
  }),
  freezeFailureRule({
    reason: "protocol",
    retryability: "not_retryable",
    inferredCategory: "protocol",
    defaultClasses: ["protocol"],
    exactCodes: [],
    diagnostic: null
  }),
  freezeFailureRule({
    reason: "permission",
    retryability: "fresh_session",
    inferredCategory: "permission",
    defaultClasses: ["permission", "path_boundary"],
    exactCodes: [],
    diagnostic: null
  }),
  freezeFailureRule({
    reason: "provider_unknown",
    retryability: "unknown",
    inferredCategory: "provider",
    defaultClasses: ["configuration", "capability", "stale_activation", "cancelled", "provider", "budget"],
    exactCodes: [],
    diagnostic: null
  })
]);

if (JSON.stringify(FAILURE_REASON_RULES.map(({reason}) => reason))
  !== JSON.stringify(PUBLIC_FAILURE_TAXONOMY.failure_reasons)) {
  throw new Error("native canary failure taxonomy does not match its checked-in schema");
}

const SCHEMA_FAILURE_REASON_RETRYABILITY = EVIDENCE_SCHEMA.$defs.failureReasonRetryability.oneOf
  .map((entry) => [
    entry.properties.failure_reason.const,
    entry.properties.retryability.const
  ]);
if (JSON.stringify(FAILURE_REASON_RULES.map(({reason, retryability}) => [reason, retryability]))
  !== JSON.stringify(SCHEMA_FAILURE_REASON_RETRYABILITY)) {
  throw new Error("native canary failure retryability does not match its checked-in schema");
}

const FAILURE_RULE_BY_REASON = new Map(FAILURE_REASON_RULES.map((rule) => [rule.reason, rule]));
const FAILURE_REASON_BY_CODE = new Map(FAILURE_REASON_RULES.flatMap((rule) =>
  rule.exactCodes.map((code) => [code, rule.reason])));
const FAILURE_REASON_BY_CLASS = new Map(FAILURE_REASON_RULES.flatMap((rule) =>
  rule.defaultClasses.map((category) => [category, rule.reason])));

export function nativeTierPublicFailureTaxonomy() {
  return {
    categories: [...PUBLIC_FAILURE_TAXONOMY.categories],
    failure_reasons: [...PUBLIC_FAILURE_TAXONOMY.failure_reasons],
    retryability: [...PUBLIC_FAILURE_TAXONOMY.retryability]
  };
}

const publicToken = (value) => typeof value === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value)
  ? value
  : null;

function classFromReason(reason) {
  return FAILURE_RULE_BY_REASON.get(reason)?.inferredCategory ?? null;
}

function classFromDiagnostic(value) {
  const diagnostic = typeof value === "string" ? value.slice(0, 512).toLowerCase() : "";
  if (/path[_ -]?boundary|outside (?:the )?(?:frozen )?(?:path|ownership)/.test(diagnostic)) return "path_boundary";
  if (/stale[_ -]?activation|version mismatch/.test(diagnostic)) return "stale_activation";
  if (/config|invalid (?:model|provider|setting)/.test(diagnostic)) return "configuration";
  if (/capabilit|unsupported|unavailable operation/.test(diagnostic)) return "capability";
  if (/permission|denied|not allowed/.test(diagnostic)) return "permission";
  if (/cancelled|canceled|abort/.test(diagnostic)) return "cancelled";
  if (/timeout|timed out|deadline/.test(diagnostic)) return "timeout";
  if (/auth|credential/.test(diagnostic)) return "authentication";
  if (/protocol|schema|attest|identity/.test(diagnostic)) return "protocol";
  if (/transport|spawn|process|stdin|stdout|close|quiesc/.test(diagnostic)) return "transport";
  return null;
}

const MAX_TYPED_FAILURE_OBJECTS = 64;
const MAX_TYPED_FAILURE_DEPTH = 16;

function boundedTypedFailureSources(value) {
  const sources = [];
  const pending = [{source: value, depth: 0}];
  const seen = new Set();
  while (pending.length > 0) {
    const {source, depth} = pending.shift();
    if (source === null || typeof source !== "object" || Array.isArray(source) || seen.has(source)) continue;
    if (depth > MAX_TYPED_FAILURE_DEPTH || sources.length >= MAX_TYPED_FAILURE_OBJECTS) {
      return {sources, overflow: true};
    }
    seen.add(source);
    sources.push(source);
    for (const key of ["payload", "error"]) {
      if (source[key] !== null && typeof source[key] === "object" && !Array.isArray(source[key])) {
        pending.push({source: source[key], depth: depth + 1});
      }
    }
  }
  return {sources, overflow: false};
}

function classifyPublicFailure(value) {
  const {sources: typedSources, overflow} = boundedTypedFailureSources(value);
  if (overflow) {
    const protocol = FAILURE_RULE_BY_REASON.get("protocol");
    return {
      category: protocol.inferredCategory,
      failureReason: protocol.reason,
      retryability: protocol.retryability
    };
  }
  for (const source of typedSources) {
    for (const code of [source.provider_error_code, source.code]) {
      const normalizedCode = publicToken(code)?.toLowerCase() ?? null;
      const exactFailureReason = normalizedCode === null ? null : FAILURE_REASON_BY_CODE.get(normalizedCode);
      if (exactFailureReason !== null && exactFailureReason !== undefined) {
        const rule = FAILURE_RULE_BY_REASON.get(exactFailureReason);
        return {
          category: rule.inferredCategory,
          failureReason: rule.reason,
          retryability: rule.retryability
        };
      }
    }
  }
  let category = null;
  let failureReason = null;
  let retryability = null;
  for (const source of typedSources) {
    const exactClass = publicToken(source.class) ?? publicToken(source.kind);
    const exactReason = publicToken(source.failure_reason);
    const exactRetryability = publicToken(source.retryability);
    if (category === null && PUBLIC_FAILURE_CLASSES.has(exactClass)) category = exactClass;
    if (failureReason === null && PUBLIC_FAILURE_REASONS.has(exactReason)) failureReason = exactReason;
    if (retryability === null && PUBLIC_RETRYABILITY.has(exactRetryability)) retryability = exactRetryability;
  }
  const diagnostic = [
    value?.error,
    value,
    ...typedSources.flatMap((source) => [source.message, source.error])
  ]
    .find((entry) => typeof entry === "string") ?? null;
  if (failureReason === null && diagnostic !== null) {
    failureReason = FAILURE_REASON_RULES.find((rule) => rule.diagnostic?.test(diagnostic))?.reason ?? null;
  }
  category ??= classFromReason(failureReason);
  category ??= classFromDiagnostic(diagnostic);
  category ??= "provider";
  failureReason ??= FAILURE_REASON_BY_CLASS.get(category) ?? "provider_unknown";
  retryability ??= FAILURE_RULE_BY_REASON.get(failureReason)?.retryability ?? "unknown";
  return {category, failureReason, retryability};
}

const healthFailureCode = (category) => ({
  authentication: "provider_authentication",
  budget: "provider_budget",
  protocol: "provider_protocol",
  transport: "provider_transport",
  provider: "provider_health_failed",
  permission: "provider_permission",
  timeout: "provider_timeout",
  configuration: "provider_configuration",
  capability: "provider_capability",
  path_boundary: "provider_path_boundary",
  stale_activation: "provider_stale_activation",
  cancelled: "provider_cancelled"
})[category] ?? "provider_health_failed";

const failureRecord = (code, stage, category, details = null) => ({
  code,
  stage,
  category,
  ...(details === null ? {} : {
    failure_reason: details.failureReason,
    retryability: details.retryability
  })
});

function buildReceipt(provider, model, health, buildIdentity, catalogEntry, catalogDigest) {
  const detail = PROVIDERS[provider];
  const first = health?.native_canary;
  const final = health?.continuation_canary;
  if (health?.healthy !== true) {
    const failure = classifyPublicFailure(health);
    return failedReceipt(provider, model, healthFailureCode(failure.category), "health", failure.category, {
      providerAttestationSource: first?.attestation && typeof first.attestation === "object"
        ? "health.native_canary.attestation"
        : "unavailable",
      catalogEntry,
      catalogDigest,
      failure
    });
  }
  const providerVersion = typeof health.provider_version === "string"
    && health.provider_version.length > 0
    && Buffer.byteLength(health.provider_version) <= 500
    && !/[\u0000-\u001f\u007f-\u009f]/u.test(health.provider_version)
    ? health.provider_version
    : null;
  const protocol = health.protocol === detail.protocol ? detail.protocol : null;
  const sameCwd = typeof first?.attestation?.cwd === "string"
    && first.attestation.cwd.length > 0
    && first.attestation.cwd === final?.attestation?.cwd;
  const exactIdentity = health.provider === detail.name
    && providerVersion !== null
    && health.protocol === first?.attestation?.protocol
    && attestationMatches(first?.attestation, {
      detail,
      model,
      buildIdentity,
      providerVersion,
      protocol
    })
    && attestationMatches(final?.attestation, {
      detail,
      model,
      buildIdentity,
      providerVersion,
      protocol
    });
  const nativeBoundary = sameCwd
    && first?.attestation?.worktree === null
    && final?.attestation?.worktree === null
    && first?.continuable === true
    && first?.error === null;
  const nativePassed = health.healthy === true
    && health.health_evidence?.native_canary === "passed"
    && first?.status === "running"
    && first?.provider_status === "running"
    && first?.terminal === false
    && first?.turn?.index === 1
    && first?.turn?.state === "awaiting_input"
    && first?.response === detail.firstMarker;
  const proof = health.continuation_proof;
  const continuationPassed = health.health_evidence?.continuation_canary === "passed"
    && Array.isArray(health.capabilities?.continuations)
    && health.capabilities.continuations.includes("send")
    && proof?.provider === detail.name
    && proof?.provider_version === providerVersion
    && proof?.model === model
    && proof?.protocol === protocol
    && proof?.same_session_send === true
    && typeof first?.session_id === "string"
    && first.session_id === final?.session_id
    && final?.response === detail.secondMarker
    && final?.turn?.index === 2
    && final?.turn?.state === "final"
    && final?.status === "completed"
    && final?.provider_status === "completed"
    && final?.terminal === true
    && final?.continuable === false
    && final?.error === null;
  const mcpExact = health.inherited_mcp_count === 0
    && Array.isArray(health.injected_mcp_servers)
    && health.injected_mcp_servers.length === 1
    && health.injected_mcp_servers[0] === "repo";
  const receipt = {
    provider: detail.name,
    provider_version: providerVersion,
    exact_model: model,
    protocol,
    provider_attested: exactIdentity,
    provider_attestation_source: first?.attestation && typeof first.attestation === "object"
      ? "health.native_canary.attestation"
      : "unavailable",
    healthy: false,
    inherited_mcp_count: health.inherited_mcp_count === 0 ? 0 : null,
    deliberate_mcp_servers: mcpExact ? ["repo"] : [],
    continuations: ["poll", "restart-with-handoff", "send"]
      .filter((continuation) => health.capabilities?.continuations?.includes?.(continuation)),
    turn_count: first?.turn?.index === 1 && final?.turn?.index === 2 ? 2 : null,
    catalog_tier: catalogEntry?.tier ?? null,
    catalog_digest: catalogDigest,
    native_canary: {
      status: health.health_evidence?.native_canary === "passed" ? "passed" : "failed",
      marker: first?.response === detail.firstMarker ? detail.firstMarker : null,
      turn_index: Number.isInteger(first?.turn?.index) ? first.turn.index : null
    },
    continuation_canary: {
      status: health.health_evidence?.continuation_canary === "passed" ? "passed" : "failed",
      marker: final?.response === detail.secondMarker ? detail.secondMarker : null,
      turn_index: Number.isInteger(final?.turn?.index) ? final.turn.index : null,
      same_native_session: typeof first?.session_id === "string" && first.session_id === final?.session_id
    },
    graceful_close: {
      status: final?.status === "completed" ? "completed" : null,
      provider_status: final?.provider_status === "completed" ? "completed" : null,
      terminal: final?.terminal === true,
      continuable: final?.continuable === true,
      no_error: final?.error === null
    },
    canary_cwd: {
      digest_unchanged: health.health_evidence?.native_canary === "passed"
        && health.health_evidence?.continuation_canary === "passed",
      provider_attested: health.health_evidence?.native_canary === "passed"
        && health.health_evidence?.continuation_canary === "passed",
      evidence_source: "provider_internal_digest_gate",
      same_cwd: sameCwd
    },
    failure: null
  };
  if (!exactIdentity) {
    receipt.failure = failureRecord("exact_identity_mismatch", "native_attestation", "protocol");
    return receipt;
  }
  if (!nativeBoundary) {
    receipt.failure = failureRecord("native_attestation_boundary_failed", "native_attestation", "protocol");
    return receipt;
  }
  if (catalogEntry !== null && catalogEntry !== undefined && providerVersion !== catalogEntry.provider_version) {
    receipt.failure = failureRecord("catalog_provider_version_mismatch", "native_attestation", "protocol");
    return receipt;
  }
  if (!mcpExact) {
    receipt.failure = failureRecord("mcp_isolation_failed", "native_attestation", "protocol");
    return receipt;
  }
  if (!nativePassed) {
    receipt.failure = failureRecord("native_canary_failed", "native_canary", "provider");
    return receipt;
  }
  if (!continuationPassed) {
    receipt.failure = failureRecord("continuation_canary_failed", "continuation_canary", "protocol");
    return receipt;
  }
  receipt.healthy = true;
  return receipt;
}

function failedReceipt(provider, model, code, stage, category = "provider", {
  providerAttestationSource = "unavailable",
  catalogEntry = null,
  catalogDigest = null,
  failure = null
} = {}) {
  return {
    provider: PROVIDERS[provider].name,
    provider_version: null,
    exact_model: model,
    protocol: null,
    provider_attested: false,
    provider_attestation_source: providerAttestationSource,
    healthy: false,
    inherited_mcp_count: null,
    deliberate_mcp_servers: [],
    continuations: [],
    turn_count: null,
    catalog_tier: catalogEntry?.tier ?? null,
    catalog_digest: catalogDigest,
    native_canary: {status: "failed", marker: null, turn_index: null},
    continuation_canary: {
      status: "failed",
      marker: null,
      turn_index: null,
      same_native_session: false
    },
    graceful_close: {
      status: null,
      provider_status: null,
      terminal: false,
      continuable: false,
      no_error: false
    },
    canary_cwd: {
      digest_unchanged: false,
      provider_attested: false,
      evidence_source: "unavailable",
      same_cwd: false
    },
    failure: failureRecord(code, stage, category, failure)
  };
}

export async function runNativeTierCanaries({
  argv = [],
  env = {},
  clock = {now: Date.now},
  loadBuildIdentity = loadIntegratedBuildIdentity,
  loadCatalogManifest: loadCatalog = loadCatalogManifest,
  captureRepositoryInventory: captureInventory = captureRepositoryInventory,
  createProvider = createNativeCanaryProvider
} = {}) {
  const {rawCandidates, catalogFile, allowSubset} = parseInvocation(argv, env);
  const buildIdentity = validateBuildIdentity(await loadBuildIdentity());
  let catalogState;
  let candidates;
  if (catalogFile !== null) {
    catalogState = validateCatalogCoverage(await loadCatalog({file: catalogFile}), rawCandidates, clock.now());
    candidates = catalogState.candidates;
  } else {
    candidates = validateCandidateSet(rawCandidates);
    catalogState = {
      coverage: {
        mode: "explicit_subset",
        catalog_coverage_complete: false,
        task10_complete: false,
        catalog_digest: null,
        catalog_age_ms: null
      },
      selectable: new Map()
    };
  }
  const before = await captureInventory();
  const cases = [];
  for (const provider of ["claude", "grok"]) {
    for (const model of candidates[provider]) {
      let adapter = null;
      let receipt;
      const providerName = PROVIDERS[provider].name;
      const catalogEntry = catalogState.selectable.get(`${providerName}\0${model}`) ?? null;
      try {
        adapter = await createProvider({provider, model, buildInfo: buildIdentity});
        receipt = buildReceipt(
          provider,
          model,
          await adapter.health({native: true, model}),
          buildIdentity,
          catalogEntry,
          catalogState.coverage.catalog_digest
        );
      } catch (error) {
        const failure = classifyPublicFailure(error);
        receipt = failedReceipt(provider, model, healthFailureCode(failure.category), "health", failure.category, {
          catalogEntry,
          catalogDigest: catalogState.coverage.catalog_digest,
          failure
        });
      } finally {
        if (adapter !== null) {
          try {
            const closed = await adapter.close();
            if (closed === null
              || typeof closed !== "object"
              || Array.isArray(closed)
              || Object.keys(closed).length !== 1
              || closed.closed !== true) {
              receipt ??= failedReceipt(provider, model, "adapter_close_unproved", "close", "transport", {
                catalogEntry,
                catalogDigest: catalogState.coverage.catalog_digest
              });
              receipt.healthy = false;
              receipt.failure = failureRecord("adapter_close_unproved", "close", "transport");
              receipt.graceful_close.no_error = false;
            }
          } catch {
            receipt ??= failedReceipt(provider, model, "adapter_close_failed", "close", "transport", {
              catalogEntry,
              catalogDigest: catalogState.coverage.catalog_digest
            });
            receipt.healthy = false;
            receipt.failure = failureRecord("adapter_close_failed", "close", "transport");
            receipt.graceful_close.no_error = false;
          }
        }
      }
      cases.push(receipt);
    }
  }
  let after = null;
  try {
    after = await captureInventory();
  } catch {
    const failureCodes = [
      ...(allowSubset ? ["catalog_subset_only"] : []),
      "post_inventory_failed"
    ];
    return {
      schema_version: 1,
      healthy: false,
      build: {
        plugin_version: buildIdentity.version,
        source_commit: buildIdentity.commit,
        source_tree: buildIdentity.tree,
        facade_digest: buildIdentity.digest,
        identity_source: "loadBuildInfo"
      },
      coverage: {...catalogState.coverage, task10_complete: false},
      candidates,
      cases,
      repository_scope: {
        before,
        after: null,
        unchanged: false,
        proven: false,
        failure: "inventory_capture_failed",
        drift: null
      },
      failure_codes: failureCodes
    };
  }
  const drift = {
    worktree_list_changed: before.worktree_list_digest !== after.worktree_list_digest,
    repository_state_changed: before.repository_state_digest !== after.repository_state_digest,
    top_level_generated_roots_changed:
      before.top_level_generated_root_inventory_digest !== after.top_level_generated_root_inventory_digest
      || before.top_level_directory_count !== after.top_level_directory_count
  };
  const unchanged = !drift.worktree_list_changed
    && !drift.repository_state_changed
    && !drift.top_level_generated_roots_changed;
  const failureCodes = [
    ...(!unchanged ? ["repository_inventory_drift"] : []),
    ...(allowSubset ? ["catalog_subset_only"] : [])
  ];
  const healthy = cases.every((receipt) => receipt.healthy)
    && unchanged
    && catalogState.coverage.catalog_coverage_complete === true;
  return {
    schema_version: 1,
    healthy,
    build: {
      plugin_version: buildIdentity.version,
      source_commit: buildIdentity.commit,
      source_tree: buildIdentity.tree,
      facade_digest: buildIdentity.digest,
      identity_source: "loadBuildInfo"
    },
    coverage: {...catalogState.coverage, task10_complete: healthy},
    candidates,
    cases,
    repository_scope: {before, after, unchanged, proven: true, failure: null, drift},
    failure_codes: failureCodes
  };
}

function preflightFailure(code) {
  return {
    schema_version: 1,
    healthy: false,
    build: null,
    coverage: {
      mode: "unproven",
      catalog_coverage_complete: false,
      task10_complete: false,
      catalog_digest: null,
      catalog_age_ms: null
    },
    candidates: {claude: [], grok: []},
    cases: [],
    repository_scope: null,
    failure_codes: [code]
  };
}

const schemaTypeMatches = (type, value) => ({
  object: typeof value === "object" && value !== null && !Array.isArray(value),
  array: Array.isArray(value),
  string: typeof value === "string",
  boolean: typeof value === "boolean",
  integer: Number.isInteger(value),
  number: typeof value === "number" && Number.isFinite(value),
  null: value === null
})[type] ?? true;

const schemaEqual = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function resolveSchemaRef(root, reference) {
  if (typeof reference !== "string" || !reference.startsWith("#/")) return null;
  return reference.slice(2).split("/").reduce((value, token) =>
    value?.[token.replaceAll("~1", "/").replaceAll("~0", "~")], root);
}

function collectSchemaErrors(schema, value, path = "$", root = EVIDENCE_SCHEMA) {
  if (schema === null || typeof schema !== "object") return [];
  if (schema.$ref) {
    const resolved = resolveSchemaRef(root, schema.$ref);
    return resolved === null ? [`${path}:ref`] : collectSchemaErrors(resolved, value, path, root);
  }
  const errors = [];
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((entry) => collectSchemaErrors(entry, value, path, root).length === 0).length;
    if (matches !== 1) return [`${path}:oneOf`];
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => schemaTypeMatches(type, value))) return [`${path}:type`];
  }
  if (Array.isArray(schema.allOf)) {
    for (const entry of schema.allOf) errors.push(...collectSchemaErrors(entry, value, path, root));
  }
  if (schema.if && typeof schema.if === "object") {
    const branch = collectSchemaErrors(schema.if, value, path, root).length === 0 ? schema.then : schema.else;
    if (branch) errors.push(...collectSchemaErrors(branch, value, path, root));
  }
  if (Object.hasOwn(schema, "const") && !schemaEqual(value, schema.const)) errors.push(`${path}:const`);
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => schemaEqual(value, entry))) errors.push(`${path}:enum`);
  if (typeof value === "string") {
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) errors.push(`${path}:pattern`);
    if (typeof schema.minLength === "number" && value.length < schema.minLength) errors.push(`${path}:minLength`);
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) errors.push(`${path}:maxLength`);
    if (schema.format === "date-time" && !isRfc3339DateTime(value)) errors.push(`${path}:format`);
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) errors.push(`${path}:minimum`);
    if (typeof schema.maximum === "number" && value > schema.maximum) errors.push(`${path}:maximum`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) errors.push(`${path}:minItems`);
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) errors.push(`${path}:maxItems`);
    if (schema.uniqueItems === true && new Set(value.map((entry) => JSON.stringify(entry))).size !== value.length) {
      errors.push(`${path}:uniqueItems`);
    }
    if (schema.items) value.forEach((entry, index) => errors.push(...collectSchemaErrors(schema.items, entry, `${path}[${index}]`, root)));
    if (schema.contains && !value.some((entry, index) => collectSchemaErrors(schema.contains, entry, `${path}[${index}]`, root).length === 0)) {
      errors.push(`${path}:contains`);
    }
  }
  if (schemaTypeMatches("object", value)) {
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) errors.push(`${path}.${key}:required`);
    const properties = schema.properties ?? {};
    for (const [key, entry] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) errors.push(...collectSchemaErrors(properties[key], entry, `${path}.${key}`, root));
      else if (schema.additionalProperties === false) errors.push(`${path}.${key}:additionalProperties`);
    }
  }
  return errors;
}

export function validateNativeTierEvidence(report) {
  return [...new Set(collectSchemaErrors(EVIDENCE_SCHEMA, report))];
}

export const nativeTierEvidenceSchemaId = () => EVIDENCE_SCHEMA.$id;

export async function runNativeTierCanariesCli({
  argv = process.argv.slice(2),
  env = process.env,
  stdout = process.stdout,
  dependencies = {}
} = {}) {
  let report;
  try {
    report = await runNativeTierCanaries({argv, env, ...dependencies});
  } catch (error) {
    const code = error instanceof NativeTierRunnerError ? error.code : "native_tier_preflight_failed";
    report = preflightFailure(code);
  }
  if (validateNativeTierEvidence(report).length > 0) report = preflightFailure("evidence_schema_invalid");
  const output = `${JSON.stringify(report)}\n`;
  if (Buffer.byteLength(output) > MAX_OUTPUT_BYTES) {
    report = preflightFailure("evidence_output_limit_exceeded");
  }
  stdout.write(`${JSON.stringify(report)}\n`);
  return report.healthy ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runNativeTierCanariesCli();
}
