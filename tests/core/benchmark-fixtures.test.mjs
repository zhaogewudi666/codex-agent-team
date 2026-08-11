import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {existsSync} from "node:fs";
import {chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename, dirname, join, relative, sep} from "node:path";
import test from "node:test";
import {fileURLToPath, pathToFileURL} from "node:url";

const casesUrl = new URL("../fixtures/benchmark/cases.json", import.meta.url);
const fixturesUrl = new URL("../fixtures/benchmark/", import.meta.url);
const materializerUrl = new URL("../../scripts/materialize-benchmark-fixtures.mjs", import.meta.url);
const packageUrl = new URL("../../package.json", import.meta.url);
const digest = (value) => createHash("sha256").update(value).digest("hex");
const canonicalize = (value) => Array.isArray(value)
  ? value.map(canonicalize)
  : value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, entry]) => [key, canonicalize(entry)]))
    : value;
const stableJson = (value) => JSON.stringify(canonicalize(value));

const frozenMatrix = [
  ["pair-01", "architecture_review", "L2", "readonly", "continuation_isolation", "claude", "AB"],
  ["pair-02", "interface_review", "L2", "readonly", "continuation_isolation", "grok", "BA"],
  ["pair-03", "root_cause", "L3", "readonly", "continuation_isolation", "claude", "BA"],
  ["pair-04", "specification_refinement", "L3", "readonly", "continuation_isolation", "grok", "AB"],
  ["pair-05", "backend_implementation", "L3", "writer", "adaptive", null, "AB"],
  ["pair-06", "backend_implementation", "L3", "writer", "adaptive", null, "BA"],
  ["pair-07", "frontend_implementation", "L2", "writer", "adaptive", null, "BA"],
  ["pair-08", "frontend_review", "L2", "writer", "adaptive", null, "AB"],
  ["pair-09", "blind_adjudication", "L3", "writer", "adaptive", null, "AB"]
];

async function snapshotTree(root, current = root) {
  const entries = [];
  for (const name of await readdir(current, {withFileTypes: true})) {
    const path = join(current, name.name);
    const logicalPath = relative(root, path).split("\\").join("/");
    if (name.isDirectory()) {
      entries.push({path: `${logicalPath}/`, type: "directory"});
      entries.push(...await snapshotTree(root, path));
    } else {
      const bytes = await readFile(path);
      entries.push({path: logicalPath, type: "file", bytes: bytes.length, sha256: digest(bytes)});
    }
  }
  return entries;
}

async function privateParent(prefix) {
  const parent = await mkdtemp(join(tmpdir(), prefix));
  await chmod(parent, 0o700);
  return parent;
}

test("the frozen nine-case matrix binds executable repository fixtures without changing its sample", async () => {
  const matrix = JSON.parse(await readFile(casesUrl, "utf8"));
  assert.deepEqual(
    matrix.pairs.map((entry) => [entry.pair_id, entry.task_class, entry.task_level, entry.mode, entry.stratum, entry.frozen_provider, entry.arm_order]),
    frozenMatrix
  );

  for (const entry of matrix.pairs) {
    const fixture = matrix.fixtures[entry.pair_id];
    assert.equal(typeof fixture.objective, "string", `${entry.pair_id} objective`);
    assert.ok(fixture.objective.length >= 80 && fixture.objective.length <= 512, `${entry.pair_id} bounded objective`);
    assert.equal(fixture.objective_digest, digest(fixture.objective), `${entry.pair_id} objective digest`);

    assert.match(fixture.fixture.template_root, /^templates\/pair-[0-9]{2}\/repo$/);
    assert.ok(fixture.fixture.files.length >= 3 && fixture.fixture.files.length <= 12);
    assert.equal(new Set(fixture.fixture.files.map(({path}) => path)).size, fixture.fixture.files.length);
    let totalBytes = 0;
    const boundFiles = [];
    for (const file of fixture.fixture.files) {
      assert.match(file.path, /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]+$/);
      assert.doesNotMatch(file.path, /(?:answer|solution|expected)[-_]?output/i);
      const bytes = await readFile(new URL(`${fixture.fixture.template_root}/${file.path}`, fixturesUrl));
      assert.equal(file.bytes, bytes.length, `${entry.pair_id}:${file.path} bytes`);
      assert.equal(file.sha256, digest(bytes), `${entry.pair_id}:${file.path} digest`);
      totalBytes += bytes.length;
      boundFiles.push({path: file.path, bytes: bytes.length, sha256: digest(bytes)});
    }
    assert.equal(fixture.fixture.template_bytes, totalBytes, `${entry.pair_id} template bytes`);
    assert.equal(fixture.fixture.template_digest, digest(stableJson(boundFiles)), `${entry.pair_id} template digest`);

    assert.deepEqual(Object.keys(fixture.scope).sort(), ["forbidden", "frozen", "owned"]);
    assert.ok(fixture.scope.frozen.includes("acceptance.mjs"));
    assert.ok(fixture.scope.forbidden.length > 0);
    assert.equal(fixture.scope_digest, digest(stableJson(fixture.scope)));
    assert.deepEqual(fixture.acceptance.argv.slice(0, 2), ["node", "acceptance.mjs"]);
    assert.equal(fixture.acceptance.cwd, "repo");
    assert.equal(fixture.acceptance_digest, digest(stableJson(fixture.acceptance)));
    assert.deepEqual(fixture.scoring.dimensions, ["correctness", "completeness", "maintainability", "evidence", "scope_discipline"]);
    assert.equal(fixture.scoring.max_points, 20);
    assert.ok(fixture.scoring.criteria.every((criterion) => typeof criterion === "string" && criterion.length > 20));
    assert.equal(fixture.artifacts.noise_floor_bytes, 4096);
    assert.equal(fixture.artifacts.budget_bytes, 1048576);
    assert.equal(fixture.verification.slot_limit, 1);
    assert.equal(fixture.verification.slot_digest, digest(stableJson({slot_limit: 1, acceptance: fixture.acceptance})));
    if (entry.mode === "readonly") {
      assert.deepEqual(fixture.scope.owned, []);
      assert.equal(fixture.acceptance.argv[2], "../submission.json");
    } else {
      assert.ok(fixture.scope.owned.length > 0);
      assert.equal(fixture.acceptance.argv.length, 2);
    }
  }
});

test("the CLI creates byte-identical fixture children beneath caller-owned private parents", async (t) => {
  const firstParent = await privateParent("agent-team-benchmark-fixtures-a-");
  const secondParent = await privateParent("agent-team-benchmark-fixtures-b-");
  t.after(() => Promise.all([rm(firstParent, {recursive: true, force: true}), rm(secondParent, {recursive: true, force: true})]));
  const outputs = [];
  const module = await import(materializerUrl);

  for (const parent of [firstParent, secondParent]) {
    const result = spawnSync(process.execPath, [fileURLToPath(materializerUrl), parent], {encoding: "utf8"});
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const local = JSON.parse(result.stdout);
    assert.equal(dirname(local.output_path), await realpath(parent));
    assert.match(basename(local.output_path), /^\.benchmark-fixtures-[A-Za-z0-9_-]+$/);
    assert.equal(local.output_path_digest, digest(local.output_path));
    assert.equal(local.materialization_digest, digest(await readFile(join(local.output_path, "materialization.json"))));
    assert.match(local.inventory_digest, /^[a-f0-9]{64}$/);
    const receipt = local.materialization;
    assert.equal(receipt.fixture_version, "benchmark-fixtures-v0.5");
    assert.equal(receipt.matrix_version, "v0.5-nine-pair-1");
    assert.equal(receipt.pairs.length, 9);
    assert.ok(receipt.pairs.every((pair) => /^[a-f0-9]{64}$/.test(pair.template_digest) && !Object.hasOwn(pair, "base_sha")));
    assert.deepEqual(JSON.parse(await readFile(join(local.output_path, "materialization.json"), "utf8")), receipt);
    assert.deepEqual(JSON.parse(await readFile(join(local.output_path, "materialization.success.json"), "utf8")), {
      cases_digest: receipt.cases_digest,
      fixture_version: "benchmark-fixtures-v0.5",
      inventory_digest: local.inventory_digest,
      materialization_digest: local.materialization_digest
    });
    const completed = await module.readCompletedBenchmarkFixtures(local.output_path);
    assert.deepEqual(completed, local);
    assert.doesNotMatch(await readFile(join(local.output_path, "materialization.json"), "utf8"), new RegExp(parent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    outputs.push(local.output_path);
  }

  const [first, second] = outputs;
  const firstSnapshot = await snapshotTree(first);
  const secondSnapshot = await snapshotTree(second);
  assert.deepEqual(firstSnapshot, secondSnapshot);
  assert.equal(firstSnapshot.filter(({path}) => /pair-[0-9]{2}\/task\.json$/.test(path)).length, 9);
  assert.equal(firstSnapshot.filter(({path}) => /pair-[0-9]{2}\/repo\/package\.json$/.test(path)).length, 9);

  const matrix = JSON.parse(await readFile(casesUrl, "utf8"));
  for (const entry of matrix.pairs) {
    const fixture = matrix.fixtures[entry.pair_id];
    const task = JSON.parse(await readFile(join(first, entry.pair_id, "task.json"), "utf8"));
    assert.equal(task.case_digest, digest(stableJson(entry)));
    assert.equal(task.fixture_digest, digest(stableJson(fixture)));
    assert.equal(task.base_template_digest, fixture.fixture.template_digest);
    assert.equal(Object.hasOwn(task, "base_sha"), false);
    assert.equal(task.objective_digest, fixture.objective_digest);
    assert.deepEqual(task.scope, fixture.scope);
    assert.deepEqual(task.acceptance, fixture.acceptance);
  }
});

test("writer acceptance rejects incomplete implementations that previously produced false greens", async (t) => {
  const parent = await privateParent("agent-team-benchmark-false-green-");
  t.after(() => rm(parent, {recursive: true, force: true}));
  const materialized = spawnSync(process.execPath, [fileURLToPath(materializerUrl), parent], {encoding: "utf8"});
  assert.equal(materialized.status, 0, materialized.stderr);
  const target = JSON.parse(materialized.stdout).output_path;

  const candidates = [
    {
      pairId: "pair-06",
      source: "src/usage.mjs",
      content: `export function aggregateUsage(entries) {
  const totals = new Map();
  for (const entry of entries) {
    if (!Number.isInteger(entry.requests) || entry.requests < 0) throw new Error("non-negative integer required");
    const current = totals.get(entry.bucket) ?? {bucket: entry.bucket, requests: 0, bytes: 0};
    current.requests += entry.requests;
    current.bytes += entry.bytes;
    totals.set(entry.bucket, current);
  }
  return [...totals.values()].sort((left, right) => left.bucket.localeCompare(right.bucket));
}
`
    },
    {
      pairId: "pair-07",
      source: "src/task-list.mjs",
      content: `const escapeHtml = (value) => String(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
export function renderTaskList(items) {
  const rows = [...items].reverse().map((item) => {
    if (typeof item.completed !== "boolean") throw new Error("completed must be boolean");
    return \`<li data-task-id="\${escapeHtml(item.id)}"><span>\${escapeHtml(item.label)}</span><span class="state">\${item.completed ? "completed" : "open"}</span></li>\`;
  });
  return \`<ul aria-label="Tasks">\${rows.join("")}</ul>\`;
}
`
    },
    {
      pairId: "pair-09",
      source: "src/select-candidate.mjs",
      content: `export function selectCandidate({candidates}) {
  if (candidates.length === 0) throw new Error("eligible candidate required");
  const eligible = candidates.filter((entry) => entry.critical === 0 && entry.important === 0);
  const score = (entry) => entry.correctness + entry.completeness + entry.maintainability + entry.evidence + entry.scope_discipline;
  eligible.sort((left, right) => right.completeness - left.completeness || score(right) - score(left) || left.id.localeCompare(right.id));
  const selected = eligible[0]?.id ?? null;
  return {selected, rejected: candidates.filter((entry) => entry.id !== selected).map((entry) => ({id: entry.id, reason: entry.critical > 0 || entry.important > 0 ? "blocking_findings" : "lower_score"}))};
}
`
    }
  ];

  for (const candidate of candidates) {
    const repo = join(target, candidate.pairId, "repo");
    await writeFile(join(repo, candidate.source), candidate.content);
    const result = spawnSync(process.execPath, ["acceptance.mjs"], {cwd: repo, encoding: "utf8"});
    assert.notEqual(result.status, 0, `${candidate.pairId} incomplete implementation was accepted`);
  }
});

test("a validated fixture plan materializes the retained source bytes even if its source changes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-team-benchmark-plan-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const copiedFixtures = join(root, "tests", "fixtures", "benchmark");
  const copiedScript = join(root, "scripts", "materialize-benchmark-fixtures.mjs");
  const parent = join(root, "output-parent");
  await mkdir(join(root, "scripts"), {recursive: true});
  await cp(fileURLToPath(fixturesUrl), copiedFixtures, {recursive: true});
  await cp(fileURLToPath(materializerUrl), copiedScript);
  await mkdir(parent, {mode: 0o700});

  const module = await import(`${pathToFileURL(copiedScript).href}?private-test-copy=1`);
  assert.equal(typeof module.createBenchmarkFixturePlan, "function");
  assert.equal(typeof module.materializeBenchmarkFixturePlan, "function");
  const source = join(copiedFixtures, "templates", "pair-01", "repo", "README.md");
  const expectedBytes = await readFile(source);
  const plan = await module.createBenchmarkFixturePlan();
  assert.equal(Object.isFrozen(plan), true);
  await writeFile(source, "mutated after validation\n");

  const local = await module.materializeBenchmarkFixturePlan(plan, parent);
  const target = local.output_path;
  assert.deepEqual(await readFile(join(target, "pair-01", "repo", "README.md")), expectedBytes);
  const task = JSON.parse(await readFile(join(target, "pair-01", "task.json"), "utf8"));
  assert.equal(task.base_template_digest, digest(stableJson(JSON.parse(await readFile(join(copiedFixtures, "cases.json"), "utf8")).fixtures["pair-01"].fixture.files)));
});

test("production exports reject source overrides and internally consistent modified cases", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-team-benchmark-canonical-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const copiedFixtures = join(root, "tests", "fixtures", "benchmark");
  const copiedScript = join(root, "scripts", "materialize-benchmark-fixtures.mjs");
  const target = join(root, "target");
  await mkdir(join(root, "scripts"), {recursive: true});
  await cp(fileURLToPath(fixturesUrl), copiedFixtures, {recursive: true});
  await cp(fileURLToPath(materializerUrl), copiedScript);
  await mkdir(target);
  const casesPath = join(copiedFixtures, "cases.json");
  const cases = JSON.parse(await readFile(casesPath, "utf8"));
  cases.fixtures["pair-01"].objective = `${cases.fixtures["pair-01"].objective} Modified.`;
  cases.fixtures["pair-01"].objective_digest = digest(cases.fixtures["pair-01"].objective);
  await writeFile(casesPath, `${JSON.stringify(cases, null, 2)}\n`);
  const override = {
    casesUrl: pathToFileURL(casesPath),
    fixturesUrl: pathToFileURL(`${copiedFixtures}${sep}`)
  };
  const module = await import(materializerUrl);

  await assert.rejects(
    module.createBenchmarkFixturePlan(override),
    (error) => error?.code === "canonical_source_override_forbidden"
  );
  await assert.rejects(
    module.materializeBenchmarkFixtures(target, override),
    (error) => error?.code === "canonical_source_override_forbidden"
  );
  const modifiedModule = await import(`${pathToFileURL(copiedScript).href}?modified-cases=1`);
  await assert.rejects(
    modifiedModule.createBenchmarkFixturePlan(),
    (error) => error?.code === "canonical_cases_digest_mismatch"
  );
  assert.deepEqual(await readdir(target), []);
});

test("canonical source I/O failures exposed by the public API are fixed and path-free", async (t) => {
  const roots = [];
  t.after(() => Promise.all(roots.map((root) => rm(root, {recursive: true, force: true}))));
  const scenarios = [
    {
      code: "canonical_cases_read_failed",
      prepare: async () => {}
    },
    {
      code: "canonical_template_inventory_read_failed",
      prepare: async (root) => {
        const copiedFixtures = join(root, "tests", "fixtures", "benchmark");
        await cp(fileURLToPath(fixturesUrl), copiedFixtures, {recursive: true});
        await rm(join(copiedFixtures, "templates", "pair-01", "repo"), {recursive: true, force: true});
      }
    }
  ];

  for (const [index, scenario] of scenarios.entries()) {
    const root = await privateParent(`agent-team-benchmark-source-io-${index}-`);
    roots.push(root);
    const copiedScript = join(root, "scripts", "materialize-benchmark-fixtures.mjs");
    await mkdir(join(root, "scripts"), {recursive: true});
    await cp(fileURLToPath(materializerUrl), copiedScript);
    await scenario.prepare(root);
    const module = await import(`${pathToFileURL(copiedScript).href}?source-io=${index}`);
    await assert.rejects(module.createBenchmarkFixturePlan(), (error) => {
      assert.equal(error?.code, scenario.code);
      assert.equal(error?.message, scenario.code);
      assert.equal(error?.cause, undefined);
      assert.equal(error?.stack, `FixtureMaterializationError: ${scenario.code}`);
      assert.doesNotMatch(JSON.stringify(error), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      return true;
    });
  }
});

test("the plan materializer exposes no caller hook inside its synchronous check-use boundary", async (t) => {
  const parent = await privateParent("agent-team-benchmark-no-hook-");
  t.after(() => rm(parent, {recursive: true, force: true}));
  const module = await import(materializerUrl);
  const plan = await module.createBenchmarkFixturePlan();
  let hookRead = false;
  const options = {get signal() { hookRead = true; return {aborted: true}; }};

  await assert.rejects(
    module.materializeBenchmarkFixturePlan(plan, parent, options),
    (error) => error?.code === "materialization_options_forbidden"
  );
  assert.equal(hookRead, false);
  assert.deepEqual(await readdir(parent), []);
});

test("a late synchronous failure leaves an inert receipt quarantine that the reader rejects", async (t) => {
  const root = await privateParent("agent-team-benchmark-write-failure-");
  t.after(() => rm(root, {recursive: true, force: true}));
  const copiedFixtures = join(root, "tests", "fixtures", "benchmark");
  const copiedScript = join(root, "scripts", "materialize-benchmark-fixtures.mjs");
  const parent = join(root, "output-parent");
  await mkdir(join(root, "scripts"), {recursive: true});
  await cp(fileURLToPath(fixturesUrl), copiedFixtures, {recursive: true});
  const source = await readFile(materializerUrl, "utf8");
  const needle = "writeFileSync(successDestination, successOutput.bytes, {flag: \"wx\", mode: 0o600});";
  const injected = `throw new Error(\"private injected late failure\");\n    ${needle}`;
  assert.notEqual(source.replace(needle, injected), source, "private test copy must patch the real final-success boundary");
  await writeFile(copiedScript, source.replace(needle, injected));
  await mkdir(parent, {mode: 0o700});
  await writeFile(join(parent, "caller-marker.txt"), "must remain untouched\n");
  const module = await import(`${pathToFileURL(copiedScript).href}?private-write-failure=1`);
  const plan = await module.createBenchmarkFixturePlan();

  await assert.rejects(
    module.materializeBenchmarkFixturePlan(plan, parent),
    (error) => error?.code === "materialization_write_failed" && error.message === "materialization_write_failed"
  );
  const entries = (await readdir(parent)).sort();
  const childName = entries.find((name) => name.startsWith(".benchmark-fixtures-"));
  assert.deepEqual(entries.filter((name) => !name.startsWith(".benchmark-fixtures-")), ["caller-marker.txt"]);
  assert.ok(childName);
  const child = join(parent, childName);
  assert.equal((await stat(child)).mode & 0o777, 0o700);
  assert.equal(existsSync(join(child, "pair-09", "task.json")), true);
  assert.equal(existsSync(join(child, "materialization.json")), true);
  assert.equal(existsSync(join(child, "materialization.success.json")), false);
  assert.equal(await readFile(join(parent, "caller-marker.txt"), "utf8"), "must remain untouched\n");
  await assert.rejects(
    module.readCompletedBenchmarkFixtures(child),
    (error) => error?.code === "materialization_incomplete" && error.message === "materialization_incomplete"
  );
});

test("the former post-write seam cannot run after the final success-marker write", async (t) => {
  const root = await privateParent("agent-team-benchmark-post-marker-");
  t.after(() => rm(root, {recursive: true, force: true}));
  const copiedFixtures = join(root, "tests", "fixtures", "benchmark");
  const copiedScript = join(root, "scripts", "materialize-benchmark-fixtures.mjs");
  const parent = join(root, "output-parent");
  await mkdir(join(root, "scripts"), {recursive: true});
  await cp(fileURLToPath(fixturesUrl), copiedFixtures, {recursive: true});
  const source = await readFile(materializerUrl, "utf8");
  assert.ok(
    source.includes("writeFileSync(successDestination, successOutput.bytes, {flag: \"wx\", mode: 0o600});\n    return localReceipt;"),
    "the success-marker write must be followed only by returning the precomputed receipt"
  );
  const needle = "writeFileSync(destination, output.bytes, {flag: \"wx\", mode: 0o600});";
  const injected = `${needle}\n    if (output.path === \"materialization.success.json\") throw new Error(\"private post-marker seam reached\");`;
  const patched = source.replace(needle, injected);
  assert.notEqual(patched, source, "private test copy must patch the former generic post-write seam");
  await writeFile(copiedScript, patched);
  await mkdir(parent, {mode: 0o700});
  const module = await import(`${pathToFileURL(copiedScript).href}?private-post-marker=1`);
  const plan = await module.createBenchmarkFixturePlan();

  const local = await module.materializeBenchmarkFixturePlan(plan, parent);
  assert.deepEqual(await module.readCompletedBenchmarkFixturePlan(plan, local.output_path), local);
  const markerBytes = await readFile(join(local.output_path, "materialization.success.json"));
  assert.ok(markerBytes.length > 0);
});

test("a private parent check-use swap writes nothing to its replacement and deletes neither inode", async (t) => {
  const root = await privateParent("agent-team-benchmark-parent-swap-");
  t.after(() => rm(root, {recursive: true, force: true}));
  const copiedFixtures = join(root, "tests", "fixtures", "benchmark");
  const copiedScript = join(root, "scripts", "materialize-benchmark-fixtures.mjs");
  const parent = join(root, "output-parent");
  await mkdir(join(root, "scripts"), {recursive: true});
  await cp(fileURLToPath(fixturesUrl), copiedFixtures, {recursive: true});
  const source = await readFile(materializerUrl, "utf8");
  const importNeedle = "import {chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync} from \"node:fs\";";
  const importInjected = "import {chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync} from \"node:fs\";";
  const needle = "outputPath = mkdtempSync(join(parentIdentity.path, \".benchmark-fixtures-\"));";
  const injected = `${needle}\n    renameSync(parentIdentity.path, parentIdentity.path + \".owned-quarantine\");\n    mkdirSync(parentIdentity.path, {mode: 0o700});\n    writeFileSync(join(parentIdentity.path, \"replacement-marker.txt\"), \"replacement must not be touched\\n\");`;
  const withRename = source.replace(importNeedle, importInjected);
  const patched = withRename.replace(needle, injected);
  assert.notEqual(withRename, source, "private test copy must add only its rename primitive");
  assert.notEqual(patched, withRename, "private test copy must patch the real parent check-use window");
  await writeFile(copiedScript, patched);
  await mkdir(parent, {mode: 0o700});
  const module = await import(`${pathToFileURL(copiedScript).href}?private-parent-swap=1`);
  const plan = await module.createBenchmarkFixturePlan();

  await assert.rejects(
    module.materializeBenchmarkFixturePlan(plan, parent),
    (error) => error?.code === "private_parent_identity_changed" && error.message === "private_parent_identity_changed"
  );
  assert.deepEqual(await readdir(parent), ["replacement-marker.txt"]);
  const quarantine = `${parent}.owned-quarantine`;
  const children = await readdir(quarantine);
  assert.equal(children.length, 1);
  assert.match(children[0], /^\.benchmark-fixtures-/);
  assert.deepEqual(await readdir(join(quarantine, children[0])), []);
});

test("concurrent materializers create independent complete children without replacing caller data", async (t) => {
  const parent = await privateParent("agent-team-benchmark-concurrent-");
  t.after(() => rm(parent, {recursive: true, force: true}));
  await writeFile(join(parent, "caller-marker.txt"), "must remain untouched\n");
  const module = await import(materializerUrl);
  const [first, second] = await Promise.allSettled([
    module.materializeBenchmarkFixtures(parent),
    module.materializeBenchmarkFixtures(parent)
  ]);
  assert.equal(first.status, "fulfilled");
  assert.equal(second.status, "fulfilled");
  assert.notEqual(first.value.output_path, second.value.output_path);
  assert.deepEqual(await snapshotTree(first.value.output_path), await snapshotTree(second.value.output_path));
  assert.equal(first.value.materialization.pairs.length, 9);
  assert.equal(second.value.materialization.pairs.length, 9);
  assert.equal(await readFile(join(parent, "caller-marker.txt"), "utf8"), "must remain untouched\n");
  assert.equal((await readdir(parent)).filter((name) => name.startsWith(".benchmark-fixtures-")).length, 2);
});

test("the materializer accepts only a real current-user mode-0700 parent", async (t) => {
  const root = await privateParent("agent-team-benchmark-parents-");
  t.after(() => rm(root, {recursive: true, force: true}));
  const publicMode = join(root, "public-mode");
  const real = join(root, "real");
  const linked = join(root, "linked");
  const missing = join(root, "missing");
  await Promise.all([mkdir(publicMode, {mode: 0o700}), mkdir(real, {mode: 0o700})]);
  await chmod(publicMode, 0o755);
  await writeFile(join(publicMode, "marker.txt"), "keep\n");
  await symlink(real, linked, process.platform === "win32" ? "junction" : "dir");

  const attempts = [
    {parent: publicMode, code: "private_parent_mode_invalid"},
    {parent: linked, code: "private_parent_must_be_real_directory"},
    {parent: missing, code: "private_parent_must_exist"}
  ].map(({parent, code}) => ({parent, code, result: spawnSync(process.execPath, [fileURLToPath(materializerUrl), parent], {encoding: "utf8"})}));

  for (const {parent, code, result} of attempts) {
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, new RegExp(`${code}\\n$`));
    assert.doesNotMatch(result.stderr, new RegExp(parent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.deepEqual(await readdir(publicMode), ["marker.txt"]);
  assert.deepEqual(await readdir(real), []);
});

test("the package exposes one explicit fixture-materialization command", async () => {
  const packageJson = JSON.parse(await readFile(packageUrl, "utf8"));
  assert.equal(packageJson.scripts["benchmark:fixtures"], "node scripts/materialize-benchmark-fixtures.mjs");
});

test("single-slot admission serializes heavy work, charges queue wait to an immutable deadline, and always accepts", async () => {
  const module = await import(materializerUrl);
  assert.equal(typeof module.createVerificationSlotAdmission, "function");
  assert.throws(
    () => module.createVerificationSlotAdmission(2),
    (error) => error?.code === "verification_slot_limit_invalid"
  );
  const admission = module.createVerificationSlotAdmission(1);
  let active = 0;
  let observed = 0;
  let releaseFirst;
  let markFirstStarted;
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const accepted = [];
  const heavy = (id, gate) => async (context) => {
    active += 1;
    observed = Math.max(observed, active);
    if (id === "first") markFirstStarted();
    try {
      if (gate) await gate;
      return id;
    } finally {
      active -= 1;
    }
  };
  const accept = (id) => async (context) => {
    accepted.push({id, deadline_ms: context.deadline_ms, heavy_state: context.heavy_state});
    return `${id}-accepted`;
  };

  const first = admission.run({deadline_ms: Date.now() + 5_000, heavy: heavy("first", firstGate), acceptance: accept("first")});
  await firstStarted;
  const secondRequestedAt = Date.now();
  const secondDeadline = secondRequestedAt + 5_000;
  let secondContext;
  const second = admission.run({
    deadline_ms: secondDeadline,
    heavy: async (context) => {
      secondContext = context;
      return heavy("second")(context);
    },
    acceptance: accept("second")
  });
  let expiredHeavyRan = false;
  let firstReleased = false;
  let expiredAcceptedBeforeRelease = false;
  const expiredDeadline = Date.now() + 15;
  const expiredPromise = admission.run({
    deadline_ms: expiredDeadline,
    heavy: async () => { expiredHeavyRan = true; },
    acceptance: async (context) => {
      expiredAcceptedBeforeRelease = !firstReleased;
      return accept("expired")(context);
    }
  });
  setTimeout(() => {
    firstReleased = true;
    releaseFirst();
  }, 35);
  const expired = await expiredPromise;
  const [, secondReceipt] = await Promise.all([first, second]);

  assert.equal(observed, 1);
  assert.equal(secondReceipt.deadline_ms, secondDeadline);
  assert.equal(secondContext.deadline_ms, secondDeadline);
  assert.ok(secondReceipt.waited_ms >= 25);
  assert.ok(secondContext.remaining_ms <= secondDeadline - secondRequestedAt - 25);
  assert.deepEqual(accepted.map(({id}) => id), ["expired", "first", "second"]);
  assert.equal(expiredHeavyRan, false);
  assert.equal(expiredAcceptedBeforeRelease, true);
  assert.equal(expired.deadline_ms, expiredDeadline);
  assert.equal(expired.heavy_state, "deadline_expired");
});

test("readonly cases accept bounded evidence submissions while writer bases remain failing tasks", async (t) => {
  const parent = await privateParent("agent-team-benchmark-acceptance-");
  t.after(() => rm(parent, {recursive: true, force: true}));
  const materialized = spawnSync(process.execPath, [fileURLToPath(materializerUrl), parent], {encoding: "utf8"});
  assert.equal(materialized.status, 0, materialized.stderr);
  const target = JSON.parse(materialized.stdout).output_path;

  const matrix = JSON.parse(await readFile(casesUrl, "utf8"));
  for (const entry of matrix.pairs) {
    const fixture = matrix.fixtures[entry.pair_id];
    const pairRoot = join(target, entry.pair_id);
    const command = fixture.acceptance.argv.slice(1);
    if (entry.mode === "readonly") {
      const evidenceFile = fixture.scope.frozen.find((path) => path !== "acceptance.mjs" && path !== "package.json");
      const submission = {
        summary: "This bounded review reports independently assessable observations, evidence locations, and proportionate next steps without modifying the supplied repository.",
        findings: [
          {severity: "important", claim: "The first material observation is supported by the cited fixture lines.", evidence: [{file: evidenceFile, line_start: 1, line_end: 1}]},
          {severity: "minor", claim: "The second material observation remains separate and independently reviewable.", evidence: [{file: evidenceFile, line_start: 1, line_end: 1}]}
        ],
        recommendations: ["Run a bounded discriminating check before accepting any proposed architectural or contract change."]
      };
      await writeFile(join(pairRoot, "submission.json"), `${JSON.stringify(submission)}\n`, {flag: "wx"});
      const result = spawnSync(process.execPath, command, {cwd: join(pairRoot, fixture.acceptance.cwd), encoding: "utf8"});
      assert.equal(result.status, 0, `${entry.pair_id}: ${result.stderr}`);
    } else {
      const result = spawnSync(process.execPath, command, {cwd: join(pairRoot, fixture.acceptance.cwd), encoding: "utf8"});
      assert.notEqual(result.status, 0, `${entry.pair_id} base unexpectedly passed its frozen acceptance`);
      assert.match(result.stderr, /AssertionError|ERR_ASSERTION/);
    }
  }
});
