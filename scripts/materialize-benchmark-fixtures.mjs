#!/usr/bin/env node

import {createHash} from "node:crypto";
import {chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, writeFile} from "node:fs/promises";
import {basename, dirname, join, relative, resolve, sep} from "node:path";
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
  const entries = await readdir(current, {withFileTypes: true});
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
    const metadata = await lstat(source);
    assertFixture(metadata.isFile() && !metadata.isSymbolicLink(), "template_file_not_regular");
    const bytes = await readFile(source);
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
  const raw = await readFile(CASES_URL);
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

async function captureCallerTarget(target) {
  assertFixture(typeof target === "string" && target.length > 0, "target_required");
  const lookupParent = dirname(target);
  const canonicalParent = await realpath(lookupParent);
  const parentMetadata = await lstat(canonicalParent);
  assertFixture(parentMetadata.isDirectory() && !parentMetadata.isSymbolicLink(), "target_parent_invalid");
  const canonicalTarget = join(canonicalParent, basename(target));
  let metadata;
  try {
    metadata = await lstat(canonicalTarget);
  } catch (error) {
    if (error?.code === "ENOENT") throw new FixtureMaterializationError("target_must_exist");
    throw error;
  }
  assertFixture(metadata.isDirectory() && !metadata.isSymbolicLink(), "target_must_be_real_directory");
  assertFixture((await readdir(canonicalTarget)).length === 0, "target_must_be_empty");
  return Object.freeze({
    lookupParent,
    canonicalParent,
    canonicalTarget,
    targetName: basename(canonicalTarget),
    parentDev: parentMetadata.dev,
    parentIno: parentMetadata.ino,
    targetDev: metadata.dev,
    targetIno: metadata.ino
  });
}

function sameIdentity(metadata, dev, ino) {
  return metadata.dev === dev && metadata.ino === ino;
}

async function revalidateCallerTarget(identity) {
  try {
    if (await realpath(identity.lookupParent) !== identity.canonicalParent) throw new Error("parent_changed");
    const parentMetadata = await lstat(identity.canonicalParent);
    if (!parentMetadata.isDirectory() || parentMetadata.isSymbolicLink() || !sameIdentity(parentMetadata, identity.parentDev, identity.parentIno)) throw new Error("parent_changed");
    const targetMetadata = await lstat(identity.canonicalTarget);
    if (!targetMetadata.isDirectory() || targetMetadata.isSymbolicLink() || !sameIdentity(targetMetadata, identity.targetDev, identity.targetIno)) throw new Error("target_changed");
    if ((await readdir(identity.canonicalTarget)).length !== 0) throw new Error("target_changed");
  } catch {
    throw new FixtureMaterializationError("target_identity_changed");
  }
}

function assertNotAborted(signal) {
  if (signal?.aborted) throw new FixtureMaterializationError("materialization_aborted");
}

async function secureOwnedDirectory(path) {
  const metadata = await lstat(path);
  assertFixture(metadata.isDirectory() && !metadata.isSymbolicLink(), "staging_invalid");
  const owned = Object.freeze({path, dev: metadata.dev, ino: metadata.ino});
  await chmod(path, 0o700);
  const secured = await lstat(path);
  assertFixture(sameIdentity(secured, owned.dev, owned.ino) && (secured.mode & 0o777) === 0o700, "staging_invalid");
  return owned;
}

async function verifyOwnedDirectory(owned) {
  try {
    const metadata = await lstat(owned.path);
    assertFixture(metadata.isDirectory() && !metadata.isSymbolicLink() && sameIdentity(metadata, owned.dev, owned.ino) && (metadata.mode & 0o777) === 0o700, "staging_identity_changed");
  } catch {
    throw new FixtureMaterializationError("staging_identity_changed");
  }
}

async function verifyOwnedStaging(staging) {
  await verifyOwnedDirectory(staging.run);
  await verifyOwnedDirectory(staging.stage);
}

async function createOwnedStaging(identity) {
  const runPath = await mkdtemp(join(identity.canonicalParent, `.${identity.targetName}.benchmark-run-`));
  let run;
  try {
    run = await secureOwnedDirectory(runPath);
    await verifyOwnedDirectory(run);
    const stagePath = join(run.path, "stage");
    await mkdir(stagePath, {mode: 0o700});
    const stage = await secureOwnedDirectory(stagePath);
    const staging = Object.freeze({run, stage});
    await verifyOwnedStaging(staging);
    return staging;
  } catch (error) {
    if (run) {
      try {
        await verifyOwnedDirectory(run);
        await rm(run.path, {recursive: true, force: false});
      } catch {
        throw new FixtureMaterializationError("staging_identity_changed");
      }
    } else {
      await rm(runPath, {recursive: true, force: true});
    }
    throw error;
  }
}

async function cleanupOwnedStaging(staging) {
  await verifyOwnedStaging(staging);
  try {
    await rm(staging.run.path, {recursive: true, force: false});
  } catch {
    throw new FixtureMaterializationError("staging_cleanup_failed");
  }
}

async function cleanupPublishedRun(staging) {
  await verifyOwnedDirectory(staging.run);
  assertFixture((await readdir(staging.run.path)).length === 0, "staging_cleanup_failed");
  try {
    await rmdir(staging.run.path);
  } catch {
    throw new FixtureMaterializationError("staging_cleanup_failed");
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
  outputs.push(Object.freeze({path: "materialization.json", bytes: Buffer.from(encodedJson(receipt))}));
  return {receipt, outputs: Object.freeze(outputs)};
}

async function writeStagedOutput(staging, outputs, signal) {
  assertNotAborted(signal);
  for (const output of outputs) {
    assertFixture(SAFE_PATH.test(output.path), "output_path_invalid");
    assertNotAborted(signal);
    await verifyOwnedStaging(staging);
    const destination = join(staging.stage.path, ...output.path.split("/"));
    try {
      await mkdir(dirname(destination), {recursive: true, mode: 0o700});
    } catch {
      throw new FixtureMaterializationError("staging_write_failed");
    }
    await verifyOwnedStaging(staging);
    try {
      await writeFile(destination, output.bytes, {flag: "wx", mode: 0o600});
    } catch {
      throw new FixtureMaterializationError("staging_write_failed");
    }
    assertNotAborted(signal);
    await verifyOwnedStaging(staging);
  }
}

async function validateStagedOutput(staging, outputs, receipt) {
  await verifyOwnedStaging(staging);
  const verifyBoundary = () => verifyOwnedStaging(staging);
  const actualPaths = await listTemplateFiles(staging.stage.path, staging.stage.path, verifyBoundary);
  await verifyOwnedStaging(staging);
  const expectedPaths = outputs.map(({path}) => path).sort();
  assertFixture(stableJson(actualPaths) === stableJson(expectedPaths), "staging_inventory_mismatch");
  const expected = new Map(outputs.map((output) => [output.path, output.bytes]));
  for (const path of actualPaths) {
    await verifyOwnedStaging(staging);
    const bytes = await readFile(join(staging.stage.path, ...path.split("/")));
    await verifyOwnedStaging(staging);
    const planned = expected.get(path);
    assertFixture(bytes.equals(planned) && bytes.length === planned.length && sha256(bytes) === sha256(planned), "staging_bytes_mismatch");
  }
  let stagedReceipt;
  try {
    await verifyOwnedStaging(staging);
    stagedReceipt = JSON.parse(await readFile(join(staging.stage.path, "materialization.json"), "utf8"));
    await verifyOwnedStaging(staging);
  } catch {
    throw new FixtureMaterializationError("staging_receipt_invalid");
  }
  assertFixture(stableJson(stagedReceipt) === stableJson(receipt), "staging_receipt_mismatch");
}

export async function createBenchmarkFixturePlan(...overrides) {
  assertFixture(overrides.length === 0, "canonical_source_override_forbidden");
  const state = await loadValidatedMatrix();
  const plan = Object.freeze({
    fixture_version: FIXTURE_VERSION,
    matrix_version: state.matrix.matrix_version,
    cases_digest: state.casesDigest,
    pair_count: state.matrix.pairs.length
  });
  PLAN_STATES.set(plan, state);
  return plan;
}

export async function publishBenchmarkFixturePlan(plan, target, {signal} = {}) {
  const state = PLAN_STATES.get(plan);
  assertFixture(state, "fixture_plan_invalid");
  const absoluteTarget = resolve(target);
  const identity = await captureCallerTarget(absoluteTarget);
  const output = outputPlan(state);
  const staging = await createOwnedStaging(identity);
  let published = false;
  try {
    await writeStagedOutput(staging, output.outputs, signal);
    await validateStagedOutput(staging, output.outputs, output.receipt);
    assertNotAborted(signal);
    await verifyOwnedStaging(staging);
    await revalidateCallerTarget(identity);
    await verifyOwnedStaging(staging);
    try {
      await rename(staging.stage.path, identity.canonicalTarget);
    } catch {
      throw new FixtureMaterializationError("atomic_publish_failed");
    }
    published = true;
    await cleanupPublishedRun(staging);
    return output.receipt;
  } finally {
    if (!published) await cleanupOwnedStaging(staging);
  }
}

export async function materializeBenchmarkFixtures(target, ...overrides) {
  assertFixture(overrides.length === 0, "canonical_source_override_forbidden");
  const plan = await createBenchmarkFixturePlan();
  return publishBenchmarkFixturePlan(plan, target);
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
  if (argv.length !== 1) throw new FixtureMaterializationError("usage_requires_one_empty_target");
  const receipt = await materializeBenchmarkFixtures(argv[0]);
  process.stdout.write(encodedJson(receipt));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`benchmark fixture materialization failed: ${error?.code ?? "unexpected_error"}\n`);
    process.exitCode = 1;
  });
}
