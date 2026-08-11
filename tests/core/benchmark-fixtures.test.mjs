import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {existsSync, lstatSync, readdirSync, renameSync, symlinkSync, writeFileSync} from "node:fs";
import {cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename, join, relative, sep} from "node:path";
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
    assert.ok(receipt.pairs.every((pair) => /^[a-f0-9]{64}$/.test(pair.template_digest) && !Object.hasOwn(pair, "base_sha")));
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
    assert.equal(task.base_template_digest, fixture.fixture.template_digest);
    assert.equal(Object.hasOwn(task, "base_sha"), false);
    assert.equal(task.objective_digest, fixture.objective_digest);
    assert.deepEqual(task.scope, fixture.scope);
    assert.deepEqual(task.acceptance, fixture.acceptance);
  }
});

test("writer acceptance rejects incomplete implementations that previously produced false greens", async (t) => {
  const target = await mkdtemp(join(tmpdir(), "agent-team-benchmark-false-green-"));
  t.after(() => rm(target, {recursive: true, force: true}));
  const materialized = spawnSync(process.execPath, [fileURLToPath(materializerUrl), target], {encoding: "utf8"});
  assert.equal(materialized.status, 0, materialized.stderr);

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

test("a validated fixture plan publishes the retained source bytes even if its source changes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-team-benchmark-plan-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const copiedFixtures = join(root, "benchmark");
  const target = join(root, "target");
  await cp(fileURLToPath(fixturesUrl), copiedFixtures, {recursive: true});
  await mkdir(target);

  const module = await import(materializerUrl);
  assert.equal(typeof module.createBenchmarkFixturePlan, "function");
  assert.equal(typeof module.publishBenchmarkFixturePlan, "function");
  const source = join(copiedFixtures, "templates", "pair-01", "repo", "README.md");
  const expectedBytes = await readFile(source);
  const plan = await module.createBenchmarkFixturePlan({
    casesUrl: pathToFileURL(join(copiedFixtures, "cases.json")),
    fixturesUrl: pathToFileURL(`${copiedFixtures}${sep}`)
  });
  assert.equal(Object.isFrozen(plan), true);
  await writeFile(source, "mutated after validation\n");

  await module.publishBenchmarkFixturePlan(plan, target);
  assert.deepEqual(await readFile(join(target, "pair-01", "repo", "README.md")), expectedBytes);
  const task = JSON.parse(await readFile(join(target, "pair-01", "task.json"), "utf8"));
  assert.equal(task.base_template_digest, digest(stableJson(JSON.parse(await readFile(join(copiedFixtures, "cases.json"), "utf8")).fixtures["pair-01"].fixture.files)));
});

test("a mid-write cancellation leaves the caller target empty and removes only owned staging", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-team-benchmark-abort-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const target = join(root, "target");
  await mkdir(target);
  const module = await import(materializerUrl);
  const plan = await module.createBenchmarkFixturePlan();
  let checks = 0;
  const signal = {get aborted() { checks += 1; return checks === 8; }};

  await assert.rejects(
    module.publishBenchmarkFixturePlan(plan, target, {signal}),
    (error) => error?.code === "materialization_aborted"
  );
  assert.ok(checks >= 8);
  assert.deepEqual(await readdir(target), []);
  assert.deepEqual((await readdir(root)).sort(), ["target"]);
});

test("an injected mid-write filesystem failure is sanitized and leaves no partial output", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-team-benchmark-write-failure-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const target = join(root, "target");
  await mkdir(target);
  const module = await import(materializerUrl);
  const plan = await module.createBenchmarkFixturePlan();
  let checks = 0;
  let injected = false;
  const signal = {
    get aborted() {
      checks += 1;
      if (!injected && checks === 8) {
        const stagingName = readdirSync(root).find((name) => name.startsWith(`.${basename(target)}.benchmark-stage-`));
        const collision = join(root, stagingName, "pair-02", "repo", "api-contract.json");
        writeFileSync(collision, "injected collision\n", {flag: "wx"});
        injected = true;
      }
      return false;
    }
  };

  await assert.rejects(
    module.publishBenchmarkFixturePlan(plan, target, {signal}),
    (error) => error?.code === "staging_write_failed" && error.message === "staging_write_failed"
  );
  assert.equal(injected, true);
  assert.deepEqual(await readdir(target), []);
  assert.deepEqual(await readdir(root), ["target"]);
});

test("target replacement before publish is rejected without following the inserted symlink", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-team-benchmark-replace-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const target = join(root, "target");
  const original = join(root, "original-target");
  const decoy = join(root, "decoy");
  await Promise.all([mkdir(target), mkdir(decoy)]);
  await writeFile(join(decoy, "marker.txt"), "must remain untouched\n");
  const module = await import(materializerUrl);
  const plan = await module.createBenchmarkFixturePlan();
  let replaced = false;
  let stagingMode = null;
  const signal = {
    get aborted() {
      const stagingName = readdirSync(root).find((name) => name.startsWith(`.${basename(target)}.benchmark-stage-`));
      if (!replaced && stagingName && existsSync(join(root, stagingName, "materialization.json"))) {
        stagingMode = lstatSync(join(root, stagingName)).mode & 0o777;
        renameSync(target, original);
        symlinkSync(decoy, target, process.platform === "win32" ? "junction" : "dir");
        replaced = true;
      }
      return false;
    }
  };

  await assert.rejects(
    module.publishBenchmarkFixturePlan(plan, target, {signal}),
    (error) => error?.code === "target_identity_changed"
  );
  assert.equal(replaced, true);
  assert.equal(stagingMode, 0o700);
  assert.equal(lstatSync(target).isSymbolicLink(), true);
  assert.equal(await readFile(join(decoy, "marker.txt"), "utf8"), "must remain untouched\n");
  assert.deepEqual(await readdir(original), []);
  assert.equal((await readdir(root)).some((name) => name.includes("benchmark-stage-")), false);
});

test("concurrent materializers publish exactly one complete tree and leave no staging directories", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-team-benchmark-concurrent-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const target = join(root, "target");
  await mkdir(target);
  const module = await import(materializerUrl);
  const [first, second] = await Promise.allSettled([
    module.materializeBenchmarkFixtures(target),
    module.materializeBenchmarkFixtures(target)
  ]);
  assert.equal([first, second].filter(({status}) => status === "fulfilled").length, 1);
  assert.equal([first, second].filter(({status}) => status === "rejected").length, 1);
  assert.equal((await readdir(root)).some((name) => name.includes("benchmark-stage-")), false);
  const receipt = JSON.parse(await readFile(join(target, "materialization.json"), "utf8"));
  assert.equal(receipt.pairs.length, 9);
  assert.equal((await snapshotTree(target)).filter(({path}) => /pair-[0-9]{2}\/task\.json$/.test(path)).length, 9);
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
