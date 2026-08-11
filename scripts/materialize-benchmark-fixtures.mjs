#!/usr/bin/env node

import {createHash} from "node:crypto";
import {chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync} from "node:fs";
import {lstat, readFile, readdir} from "node:fs/promises";
import {dirname, join, relative, resolve, sep} from "node:path";
import process from "node:process";
import {fileURLToPath} from "node:url";

const CASES_URL = new URL("../tests/fixtures/benchmark/cases.json", import.meta.url);
const FIXTURES_URL = new URL("../tests/fixtures/benchmark/", import.meta.url);
const FIXTURE_VERSION = "benchmark-fixtures-v0.5";
const EXPECTED_CANONICAL_CASES_DIGEST = "dd4e7e1f1454a3c5e40067235fc3184c078f8040569774ee2d6d52f7a281c49c";
const SAFE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]+$/;
const PLAN_STATES = new WeakMap();

class FixtureMaterializationError extends Error {
  constructor(code) {
    super(code);
    this.name = "FixtureMaterializationError";
    this.code = code;
    this.stack = `${this.name}: ${code}`;
  }
}

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const canonicalize = (value) => Array.isArray(value)
  ? value.map(canonicalize)
  : value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([key, entry]) => [key, canonicalize(entry)]))
    : value;
const stableJson = (value) => JSON.stringify(canonicalize(value));
const encodedJson = (value) => `${JSON.stringify(canonicalize(value), null, 2)}\n`;

function assertFixture(condition, code) {
  if (!condition) throw new FixtureMaterializationError(code);
}

async function listTemplateFiles(root, current = root, verifyBoundary) {
  const files = [];
  await verifyBoundary?.();
  let entries;
  try {
    entries = await readdir(current, {withFileTypes: true});
  } catch {
    throw new FixtureMaterializationError("canonical_template_inventory_read_failed");
  }
  await verifyBoundary?.();
  entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  for (const entry of entries) {
    await verifyBoundary?.();
    const path = join(current, entry.name);
    assertFixture(!entry.isSymbolicLink(), "template_symlink_forbidden");
    if (entry.isDirectory()) files.push(...await listTemplateFiles(root, path, verifyBoundary));
    else {
      assertFixture(entry.isFile(), "template_entry_not_regular_file");
      files.push(relative(root, path).split(sep).join("/"));
    }
  }
  return files;
}

async function validateFixture(pair, fixture, seenIds, fixturesUrl) {
  assertFixture(pair && typeof pair === "object" && !Array.isArray(pair), "case_invalid");
  assertFixture(/^pair-[0-9]{2}$/.test(pair.pair_id) && !seenIds.has(pair.pair_id), "case_id_invalid");
  seenIds.add(pair.pair_id);
  assertFixture(fixture && typeof fixture === "object" && !Array.isArray(fixture), "fixture_invalid");
  assertFixture(typeof fixture.objective === "string" && sha256(fixture.objective) === fixture.objective_digest, "objective_digest_mismatch");
  assertFixture(fixture.fixture?.template_root === `templates/${pair.pair_id}/repo`, "template_root_invalid");
  assertFixture(Array.isArray(fixture.fixture.files) && fixture.fixture.files.length >= 3 && fixture.fixture.files.length <= 12, "template_file_count_invalid");

  const templateRoot = fileURLToPath(new URL(`${fixture.fixture.template_root}/`, fixturesUrl));
  const listedPaths = fixture.fixture.files.map((file) => file.path);
  assertFixture(new Set(listedPaths).size === listedPaths.length, "template_file_duplicate");
  assertFixture(listedPaths.every((path) => SAFE_PATH.test(path)), "template_file_path_invalid");
  assertFixture(stableJson(listedPaths) === stableJson([...listedPaths].sort()), "template_files_not_sorted");
  assertFixture(stableJson(await listTemplateFiles(templateRoot)) === stableJson(listedPaths), "template_inventory_mismatch");

  let templateBytes = 0;
  const boundFiles = [];
  const sourceFiles = [];
  for (const file of fixture.fixture.files) {
    const source = join(templateRoot, ...file.path.split("/"));
    let metadata;
    try {
      metadata = await lstat(source);
    } catch {
      throw new FixtureMaterializationError("canonical_template_metadata_read_failed");
    }
    assertFixture(metadata.isFile() && !metadata.isSymbolicLink(), "template_file_not_regular");
    let bytes;
    try {
      bytes = await readFile(source);
    } catch {
      throw new FixtureMaterializationError("canonical_template_read_failed");
    }
    const fileDigest = sha256(bytes);
    assertFixture(file.bytes === bytes.length && file.sha256 === fileDigest, "template_file_digest_mismatch");
    templateBytes += bytes.length;
    boundFiles.push({path: file.path, bytes: bytes.length, sha256: fileDigest});
    sourceFiles.push(Object.freeze({path: file.path, bytes}));
  }
  assertFixture(fixture.fixture.template_bytes === templateBytes, "template_bytes_mismatch");
  assertFixture(fixture.fixture.template_digest === sha256(stableJson(boundFiles)), "template_digest_mismatch");
  assertFixture(fixture.scope_digest === sha256(stableJson(fixture.scope)), "scope_digest_mismatch");
  assertFixture(fixture.acceptance_digest === sha256(stableJson(fixture.acceptance)), "acceptance_digest_mismatch");
  assertFixture(fixture.acceptance?.cwd === "repo" && fixture.acceptance.argv?.[0] === "node" && fixture.acceptance.argv?.[1] === "acceptance.mjs", "acceptance_command_invalid");
  assertFixture(Number.isInteger(fixture.acceptance.timeout_ms) && fixture.acceptance.timeout_ms >= 1 && fixture.acceptance.timeout_ms <= 60_000, "acceptance_timeout_invalid");
  assertFixture(fixture.verification?.slot_limit === 1, "verification_slot_invalid");
  assertFixture(fixture.verification.slot_digest === sha256(stableJson({slot_limit: 1, acceptance: fixture.acceptance})), "verification_slot_digest_mismatch");
  assertFixture(fixture.artifacts?.noise_floor_bytes === 4096 && fixture.artifacts?.budget_bytes === 1_048_576, "artifact_policy_invalid");
  assertFixture(pair.mode === "readonly" ? fixture.scope?.owned?.length === 0 && fixture.acceptance.argv[2] === "../submission.json" : pair.mode === "writer" && fixture.scope?.owned?.length > 0 && fixture.acceptance.argv.length === 2, "mode_contract_invalid");
  return Object.freeze(sourceFiles);
}

async function loadValidatedMatrix() {
  let raw;
  try {
    raw = await readFile(CASES_URL);
  } catch {
    throw new FixtureMaterializationError("canonical_cases_read_failed");
  }
  assertFixture(sha256(raw) === EXPECTED_CANONICAL_CASES_DIGEST, "canonical_cases_digest_mismatch");
  let matrix;
  try {
    matrix = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new FixtureMaterializationError("cases_json_invalid");
  }
  assertFixture(matrix?.matrix_version === "v0.5-nine-pair-1" && matrix.frozen === true, "matrix_identity_invalid");
  assertFixture(Array.isArray(matrix.pairs) && matrix.pairs.length === 9, "matrix_pair_count_invalid");
  assertFixture(matrix.fixtures && typeof matrix.fixtures === "object" && !Array.isArray(matrix.fixtures), "fixture_map_invalid");
  const seenIds = new Set();
  const sources = new Map();
  for (const pair of matrix.pairs) sources.set(pair.pair_id, await validateFixture(pair, matrix.fixtures[pair.pair_id], seenIds, FIXTURES_URL));
  assertFixture(Object.keys(matrix.fixtures).length === matrix.pairs.length, "fixture_map_count_invalid");
  return {matrix, casesDigest: sha256(raw), sources};
}

function sameIdentity(metadata, dev, ino) {
  return metadata.dev === dev && metadata.ino === ino;
}

function capturePrivateParent(parent) {
  assertFixture(typeof parent === "string" && parent.length > 0, "private_parent_required");
  assertFixture(typeof process.getuid === "function", "private_parent_identity_unsupported");
  const requestedPath = resolve(parent);
  let metadata;
  try {
    metadata = lstatSync(requestedPath);
  } catch (error) {
    if (error?.code === "ENOENT") throw new FixtureMaterializationError("private_parent_must_exist");
    throw new FixtureMaterializationError("private_parent_inspection_failed");
  }
  assertFixture(metadata.isDirectory() && !metadata.isSymbolicLink(), "private_parent_must_be_real_directory");
  assertFixture(Number.isSafeInteger(metadata.dev) && Number.isSafeInteger(metadata.ino) && metadata.ino > 0 && Number.isSafeInteger(metadata.uid), "private_parent_identity_unsupported");
  assertFixture(metadata.uid === process.getuid(), "private_parent_owner_invalid");
  assertFixture((metadata.mode & 0o777) === 0o700, "private_parent_mode_invalid");
  let path;
  try {
    path = realpathSync(requestedPath);
  } catch {
    throw new FixtureMaterializationError("private_parent_inspection_failed");
  }
  return Object.freeze({path, dev: metadata.dev, ino: metadata.ino, uid: metadata.uid});
}

function verifyPrivateParent(identity) {
  try {
    const metadata = lstatSync(identity.path);
    assertFixture(realpathSync(identity.path) === identity.path, "private_parent_identity_changed");
    assertFixture(metadata.isDirectory() && !metadata.isSymbolicLink() && sameIdentity(metadata, identity.dev, identity.ino), "private_parent_identity_changed");
    assertFixture(metadata.uid === identity.uid && metadata.uid === process.getuid() && (metadata.mode & 0o777) === 0o700, "private_parent_identity_changed");
  } catch {
    throw new FixtureMaterializationError("private_parent_identity_changed");
  }
}

function createOutputDirectory(parentIdentity) {
  verifyPrivateParent(parentIdentity);
  let outputPath;
  try {
    outputPath = mkdtempSync(join(parentIdentity.path, ".benchmark-fixtures-"));
  } catch {
    throw new FixtureMaterializationError("materialization_child_create_failed");
  }
  verifyPrivateParent(parentIdentity);
  try {
    chmodSync(outputPath, 0o700);
    const metadata = lstatSync(outputPath);
    assertFixture(metadata.isDirectory() && !metadata.isSymbolicLink(), "materialization_output_identity_changed");
    assertFixture(metadata.uid === parentIdentity.uid && (metadata.mode & 0o777) === 0o700, "materialization_output_identity_changed");
    assertFixture(Number.isSafeInteger(metadata.dev) && Number.isSafeInteger(metadata.ino) && metadata.ino > 0, "materialization_output_identity_changed");
    return Object.freeze({path: outputPath, dev: metadata.dev, ino: metadata.ino, uid: metadata.uid});
  } catch {
    throw new FixtureMaterializationError("materialization_output_identity_changed");
  }
}

function verifyOutputDirectory(identity) {
  try {
    const metadata = lstatSync(identity.path);
    assertFixture(metadata.isDirectory() && !metadata.isSymbolicLink() && sameIdentity(metadata, identity.dev, identity.ino), "materialization_output_identity_changed");
    assertFixture(metadata.uid === identity.uid && metadata.uid === process.getuid() && (metadata.mode & 0o777) === 0o700, "materialization_output_identity_changed");
  } catch {
    throw new FixtureMaterializationError("materialization_output_identity_changed");
  }
}

function taskDocument(pair, fixture, casesDigest) {
  return {
    fixture_version: FIXTURE_VERSION,
    matrix_version: "v0.5-nine-pair-1",
    cases_digest: casesDigest,
    case_digest: sha256(stableJson(pair)),
    fixture_digest: sha256(stableJson(fixture)),
    pair_id: pair.pair_id,
    task_class: pair.task_class,
    task_level: pair.task_level,
    mode: pair.mode,
    stratum: pair.stratum,
    frozen_provider: pair.frozen_provider,
    arm_order: pair.arm_order,
    objective: fixture.objective,
    objective_digest: fixture.objective_digest,
    base_template_digest: fixture.fixture.template_digest,
    base_bytes: fixture.fixture.template_bytes,
    scope: fixture.scope,
    scope_digest: fixture.scope_digest,
    acceptance: fixture.acceptance,
    acceptance_digest: fixture.acceptance_digest,
    scoring: fixture.scoring,
    artifacts: fixture.artifacts,
    verification: fixture.verification
  };
}

function outputPlan(state) {
  const {matrix, casesDigest, sources} = state;
  const pairs = [];
  const outputs = [];
  for (const pair of matrix.pairs) {
    const fixture = matrix.fixtures[pair.pair_id];
    for (const file of sources.get(pair.pair_id)) {
      outputs.push(Object.freeze({path: `${pair.pair_id}/repo/${file.path}`, bytes: file.bytes}));
    }
    const task = taskDocument(pair, fixture, casesDigest);
    const taskBytes = Buffer.from(encodedJson(task));
    outputs.push(Object.freeze({path: `${pair.pair_id}/task.json`, bytes: taskBytes}));
    pairs.push({
      pair_id: pair.pair_id,
      case_digest: task.case_digest,
      fixture_digest: task.fixture_digest,
      template_digest: task.base_template_digest,
      base_bytes: task.base_bytes,
      task_sha256: sha256(taskBytes),
      task_bytes: taskBytes.length
    });
  }
  const receipt = {
    fixture_version: FIXTURE_VERSION,
    matrix_version: matrix.matrix_version,
    cases_digest: casesDigest,
    pairs
  };
  return {receipt, outputs: Object.freeze(outputs)};
}

function inventoryDigest(outputs) {
  const inventory = outputs
    .map((output) => ({path: output.path, bytes: output.bytes.length, sha256: sha256(output.bytes)}))
    .sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  return sha256(stableJson(inventory));
}

function listOutputFilesSync(root, current = root) {
  const files = [];
  const entries = readdirSync(current, {withFileTypes: true});
  entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  for (const entry of entries) {
    const path = join(current, entry.name);
    assertFixture(!entry.isSymbolicLink(), "materialization_symlink_forbidden");
    if (entry.isDirectory()) files.push(...listOutputFilesSync(root, path));
    else {
      assertFixture(entry.isFile(), "materialization_entry_not_regular_file");
      files.push(relative(root, path).split(sep).join("/"));
    }
  }
  return files;
}

function writePlannedOutputs(parentIdentity, outputIdentity, outputs) {
  for (const output of outputs) {
    assertFixture(SAFE_PATH.test(output.path), "output_path_invalid");
    verifyPrivateParent(parentIdentity);
    verifyOutputDirectory(outputIdentity);
    const destination = join(outputIdentity.path, ...output.path.split("/"));
    mkdirSync(dirname(destination), {recursive: true, mode: 0o700});
    verifyPrivateParent(parentIdentity);
    verifyOutputDirectory(outputIdentity);
    writeFileSync(destination, output.bytes, {flag: "wx", mode: 0o600});
    verifyPrivateParent(parentIdentity);
    verifyOutputDirectory(outputIdentity);
    const written = readFileSync(destination);
    assertFixture(written.equals(output.bytes) && sha256(written) === sha256(output.bytes), "materialization_bytes_mismatch");
  }
}

function validateOutputInventory(parentIdentity, outputIdentity, outputs) {
  if (parentIdentity) verifyPrivateParent(parentIdentity);
  verifyOutputDirectory(outputIdentity);
  const actualPaths = listOutputFilesSync(outputIdentity.path);
  const expectedPaths = outputs.map(({path}) => path).sort();
  assertFixture(stableJson(actualPaths) === stableJson(expectedPaths), "materialization_inventory_mismatch");
  const expected = new Map(outputs.map((output) => [output.path, output.bytes]));
  for (const path of actualPaths) {
    if (parentIdentity) verifyPrivateParent(parentIdentity);
    verifyOutputDirectory(outputIdentity);
    const bytes = readFileSync(join(outputIdentity.path, ...path.split("/")));
    const planned = expected.get(path);
    assertFixture(bytes.equals(planned) && bytes.length === planned.length && sha256(bytes) === sha256(planned), "materialization_bytes_mismatch");
  }
  if (parentIdentity) verifyPrivateParent(parentIdentity);
  verifyOutputDirectory(outputIdentity);
}

function captureMaterializationDirectory(path) {
  assertFixture(typeof path === "string" && path.length > 0, "materialization_incomplete");
  assertFixture(typeof process.getuid === "function", "materialization_incomplete");
  const requestedPath = resolve(path);
  const metadata = lstatSync(requestedPath);
  assertFixture(metadata.isDirectory() && !metadata.isSymbolicLink(), "materialization_incomplete");
  assertFixture(Number.isSafeInteger(metadata.dev) && Number.isSafeInteger(metadata.ino) && metadata.ino > 0, "materialization_incomplete");
  assertFixture(Number.isSafeInteger(metadata.uid) && metadata.uid === process.getuid() && (metadata.mode & 0o777) === 0o700, "materialization_incomplete");
  const canonicalPath = realpathSync(requestedPath);
  const canonicalMetadata = lstatSync(canonicalPath);
  assertFixture(sameIdentity(canonicalMetadata, metadata.dev, metadata.ino), "materialization_incomplete");
  return Object.freeze({path: canonicalPath, dev: metadata.dev, ino: metadata.ino, uid: metadata.uid});
}

function localMaterializationReceipt(path, receipt, materializationDigest, boundInventoryDigest) {
  return Object.freeze({
    output_path: path,
    output_path_digest: sha256(path),
    inventory_digest: boundInventoryDigest,
    materialization_digest: materializationDigest,
    materialization: receipt
  });
}

export async function createBenchmarkFixturePlan(...overrides) {
  assertFixture(overrides.length === 0, "canonical_source_override_forbidden");
  let state;
  try {
    state = await loadValidatedMatrix();
  } catch (error) {
    if (error instanceof FixtureMaterializationError) throw error;
    throw new FixtureMaterializationError("canonical_source_validation_failed");
  }
  const plan = Object.freeze({
    fixture_version: FIXTURE_VERSION,
    matrix_version: state.matrix.matrix_version,
    cases_digest: state.casesDigest,
    pair_count: state.matrix.pairs.length
  });
  PLAN_STATES.set(plan, state);
  return plan;
}

export async function materializeBenchmarkFixturePlan(plan, parent, ...options) {
  assertFixture(options.length === 0, "materialization_options_forbidden");
  const state = PLAN_STATES.get(plan);
  assertFixture(state, "fixture_plan_invalid");
  const parentIdentity = capturePrivateParent(parent);
  const output = outputPlan(state);
  let outputIdentity;
  try {
    outputIdentity = createOutputDirectory(parentIdentity);
    writePlannedOutputs(parentIdentity, outputIdentity, output.outputs);
    validateOutputInventory(parentIdentity, outputIdentity, output.outputs);
    const receiptBytes = Buffer.from(encodedJson(output.receipt));
    const receiptOutput = Object.freeze({path: "materialization.json", bytes: receiptBytes});
    writePlannedOutputs(parentIdentity, outputIdentity, [receiptOutput]);
    const completedInventory = [...output.outputs, receiptOutput];
    validateOutputInventory(parentIdentity, outputIdentity, completedInventory);
    const materializationDigest = sha256(receiptBytes);
    const boundInventoryDigest = inventoryDigest(completedInventory);
    const success = {
      fixture_version: FIXTURE_VERSION,
      cases_digest: output.receipt.cases_digest,
      inventory_digest: boundInventoryDigest,
      materialization_digest: materializationDigest
    };
    const successOutput = Object.freeze({path: "materialization.success.json", bytes: Buffer.from(encodedJson(success))});
    const successDestination = join(outputIdentity.path, successOutput.path);
    const localReceipt = localMaterializationReceipt(outputIdentity.path, output.receipt, materializationDigest, boundInventoryDigest);
    validateOutputInventory(parentIdentity, outputIdentity, completedInventory);
    writeFileSync(successDestination, successOutput.bytes, {flag: "wx", mode: 0o600});
    return localReceipt;
  } catch (error) {
    if (error instanceof FixtureMaterializationError) throw error;
    throw new FixtureMaterializationError(outputIdentity ? "materialization_write_failed" : "materialization_child_create_failed");
  }
}

export async function readCompletedBenchmarkFixturePlan(plan, path, ...options) {
  assertFixture(options.length === 0, "materialization_options_forbidden");
  const state = PLAN_STATES.get(plan);
  assertFixture(state, "fixture_plan_invalid");
  try {
    const output = outputPlan(state);
    const receiptOutput = Object.freeze({path: "materialization.json", bytes: Buffer.from(encodedJson(output.receipt))});
    const completedInventory = [...output.outputs, receiptOutput];
    const materializationDigest = sha256(receiptOutput.bytes);
    const boundInventoryDigest = inventoryDigest(completedInventory);
    const success = {
      fixture_version: FIXTURE_VERSION,
      cases_digest: output.receipt.cases_digest,
      inventory_digest: boundInventoryDigest,
      materialization_digest: materializationDigest
    };
    const successOutput = Object.freeze({path: "materialization.success.json", bytes: Buffer.from(encodedJson(success))});
    const outputIdentity = captureMaterializationDirectory(path);
    validateOutputInventory(null, outputIdentity, [...completedInventory, successOutput]);
    const actualReceiptBytes = readFileSync(join(outputIdentity.path, receiptOutput.path));
    const actualReceipt = JSON.parse(actualReceiptBytes.toString("utf8"));
    const actualSuccess = JSON.parse(readFileSync(join(outputIdentity.path, successOutput.path), "utf8"));
    const actualInventory = completedInventory.map((entry) => Object.freeze({
      path: entry.path,
      bytes: readFileSync(join(outputIdentity.path, ...entry.path.split("/")))
    }));
    assertFixture(stableJson(actualReceipt) === stableJson(output.receipt), "materialization_incomplete");
    assertFixture(actualSuccess.materialization_digest === sha256(actualReceiptBytes), "materialization_incomplete");
    assertFixture(actualSuccess.inventory_digest === inventoryDigest(actualInventory), "materialization_incomplete");
    assertFixture(stableJson(actualSuccess) === stableJson(success), "materialization_incomplete");
    return localMaterializationReceipt(outputIdentity.path, output.receipt, materializationDigest, boundInventoryDigest);
  } catch {
    throw new FixtureMaterializationError("materialization_incomplete");
  }
}

export async function materializeBenchmarkFixtures(parent, ...overrides) {
  assertFixture(overrides.length === 0, "canonical_source_override_forbidden");
  const plan = await createBenchmarkFixturePlan();
  return materializeBenchmarkFixturePlan(plan, parent);
}

export async function readCompletedBenchmarkFixtures(path, ...overrides) {
  assertFixture(overrides.length === 0, "canonical_source_override_forbidden");
  const plan = await createBenchmarkFixturePlan();
  return readCompletedBenchmarkFixturePlan(plan, path);
}

export function createVerificationSlotAdmission(slotLimit = 1) {
  assertFixture(slotLimit === 1, "verification_slot_limit_invalid");
  let active = false;
  const waiters = [];

  const removeWaiter = (waiter) => {
    const index = waiters.indexOf(waiter);
    if (index >= 0) waiters.splice(index, 1);
  };
  const settleWaiter = (waiter, admitted) => {
    if (waiter.settled) return;
    waiter.settled = true;
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.resolve(admitted);
  };
  const expireWaiter = (waiter) => {
    if (waiter.settled) return;
    const delayMs = waiter.deadlineMs - Date.now();
    if (delayMs > 0) {
      waiter.timer = setTimeout(() => expireWaiter(waiter), delayMs);
      return;
    }
    removeWaiter(waiter);
    settleWaiter(waiter, false);
  };
  const admitNext = () => {
    if (active) return;
    while (waiters.length > 0) {
      const waiter = waiters.shift();
      if (waiter.settled) continue;
      if (Date.now() >= waiter.deadlineMs) {
        settleWaiter(waiter, false);
        continue;
      }
      active = true;
      settleWaiter(waiter, true);
      return;
    }
  };
  const requestAdmission = (deadlineMs) => new Promise((resolveAdmission) => {
    const waiter = {deadlineMs, resolve: resolveAdmission, settled: false, timer: null};
    if (!active && waiters.length === 0 && Date.now() < deadlineMs) {
      active = true;
      settleWaiter(waiter, true);
      return;
    }
    if (Date.now() >= deadlineMs) {
      settleWaiter(waiter, false);
      return;
    }
    waiters.push(waiter);
    waiter.timer = setTimeout(() => expireWaiter(waiter), Math.max(1, deadlineMs - Date.now()));
  });

  return Object.freeze({
    run({deadline_ms: deadlineMs, heavy, acceptance} = {}) {
      assertFixture(Number.isSafeInteger(deadlineMs) && deadlineMs >= 0, "verification_deadline_invalid");
      assertFixture(typeof heavy === "function" && typeof acceptance === "function", "verification_callbacks_invalid");
      const requestedAtMs = Date.now();
      return (async () => {
        const admitted = await requestAdmission(deadlineMs);
        const admittedAtMs = Date.now();
        const waitedMs = Math.max(0, admittedAtMs - requestedAtMs);
        const remainingMs = admitted ? Math.max(0, deadlineMs - admittedAtMs) : 0;
        let heavyState = remainingMs > 0 ? "completed" : "deadline_expired";
        let heavyResult;
        let heavyError;
        try {
          if (remainingMs > 0) {
            try {
              heavyResult = await heavy(Object.freeze({deadline_ms: deadlineMs, remaining_ms: remainingMs}));
            } catch (error) {
              heavyState = "failed";
              heavyError = error;
            }
          }
          const acceptanceResult = await acceptance(Object.freeze({deadline_ms: deadlineMs, heavy_state: heavyState}));
          if (heavyError) throw heavyError;
          return Object.freeze({
            deadline_ms: deadlineMs,
            requested_at_ms: requestedAtMs,
            admitted_at_ms: admittedAtMs,
            waited_ms: waitedMs,
            remaining_ms: remainingMs,
            heavy_state: heavyState,
            heavy_result: heavyResult,
            acceptance_result: acceptanceResult
          });
        } finally {
          if (admitted) {
            active = false;
            admitNext();
          }
        }
      })();
    }
  });
}

async function main(argv) {
  if (argv.length !== 1) throw new FixtureMaterializationError("usage_requires_one_private_parent");
  const receipt = await materializeBenchmarkFixtures(argv[0]);
  process.stdout.write(encodedJson(receipt));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`benchmark fixture materialization failed: ${error?.code ?? "unexpected_error"}\n`);
    process.exitCode = 1;
  });
}
