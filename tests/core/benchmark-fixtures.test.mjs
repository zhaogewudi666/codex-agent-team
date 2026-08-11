import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, relative} from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";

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
    assert.equal(fixture.verification.slot_limit, 2);
    assert.equal(fixture.verification.slot_digest, digest(stableJson({slot_limit: 2, acceptance: fixture.acceptance})));
    if (entry.mode === "readonly") {
      assert.deepEqual(fixture.scope.owned, []);
      assert.equal(fixture.acceptance.argv[2], "../submission.json");
    } else {
      assert.ok(fixture.scope.owned.length > 0);
      assert.equal(fixture.acceptance.argv.length, 2);
    }
  }
});

test("the CLI materializes byte-identical independent tasks into caller-created empty directories", async (t) => {
  const first = await mkdtemp(join(tmpdir(), "agent-team-benchmark-fixtures-a-"));
  const second = await mkdtemp(join(tmpdir(), "agent-team-benchmark-fixtures-b-"));
  t.after(() => Promise.all([rm(first, {recursive: true, force: true}), rm(second, {recursive: true, force: true})]));

  for (const target of [first, second]) {
    const result = spawnSync(process.execPath, [fileURLToPath(materializerUrl), target], {encoding: "utf8"});
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const receipt = JSON.parse(result.stdout);
    assert.equal(receipt.fixture_version, "benchmark-fixtures-v0.5");
    assert.equal(receipt.matrix_version, "v0.5-nine-pair-1");
    assert.equal(receipt.pairs.length, 9);
  }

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
    assert.equal(task.base_sha, fixture.fixture.template_digest);
    assert.equal(task.objective_digest, fixture.objective_digest);
    assert.deepEqual(task.scope, fixture.scope);
    assert.deepEqual(task.acceptance, fixture.acceptance);
  }
});

test("the materializer refuses non-empty, missing, and symbolic-link targets without writing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-team-benchmark-targets-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const nonempty = join(root, "nonempty");
  const real = join(root, "real");
  const linked = join(root, "linked");
  const missing = join(root, "missing");
  await Promise.all([
    (async () => {
      await mkdir(nonempty);
      await writeFile(join(nonempty, "marker.txt"), "keep\n");
    })(),
    mkdir(real)
  ]);
  await symlink(real, linked, process.platform === "win32" ? "junction" : "dir");

  const attempts = [
    {target: nonempty, code: "target_must_be_empty"},
    {target: linked, code: "target_must_be_real_directory"},
    {target: missing, code: "target_must_exist"}
  ].map(({target, code}) => ({target, code, result: spawnSync(process.execPath, [fileURLToPath(materializerUrl), target], {encoding: "utf8"})}));

  for (const {target, code, result} of attempts) {
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, new RegExp(`${code}\\n$`));
    assert.doesNotMatch(result.stderr, new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.deepEqual(await readdir(nonempty), ["marker.txt"]);
  assert.deepEqual(await readdir(real), []);
});

test("the package exposes one explicit fixture-materialization command", async () => {
  const packageJson = JSON.parse(await readFile(packageUrl, "utf8"));
  assert.equal(packageJson.scripts["benchmark:fixtures"], "node scripts/materialize-benchmark-fixtures.mjs");
});

test("readonly cases accept bounded evidence submissions while writer bases remain failing tasks", async (t) => {
  const target = await mkdtemp(join(tmpdir(), "agent-team-benchmark-acceptance-"));
  t.after(() => rm(target, {recursive: true, force: true}));
  const materialized = spawnSync(process.execPath, [fileURLToPath(materializerUrl), target], {encoding: "utf8"});
  assert.equal(materialized.status, 0, materialized.stderr);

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
