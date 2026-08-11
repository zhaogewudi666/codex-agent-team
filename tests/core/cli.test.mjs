import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {mkdtemp, mkdir, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {scanPublishableContent} from "../../scripts/validate-plugin.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const run = (script, args = []) => spawnSync(process.execPath, [script, ...args], {
  cwd: root,
  encoding: "utf8"
});

test("plugin validator accepts the repository and emits structured evidence", () => {
  const completed = run("scripts/validate-plugin.mjs", [".", "--json"]);
  assert.equal(completed.status, 0, completed.stderr);
  const report = JSON.parse(completed.stdout);
  assert.equal(report.valid, true);
  assert.ok(report.checks.every((check) => check.ok));
});

test("agent-team CLI exposes doctor without adding dispatch commands", () => {
  const completed = run("scripts/agent-team.mjs", ["--help"]);
  assert.equal(completed.status, 0, completed.stderr);
  assert.match(completed.stdout, /doctor/);
  assert.doesNotMatch(completed.stdout, /\brun\b|\bdispatch\b|\bwatch\b/);
});

test("agent-team CLI composes exact provider identity gates around the loaded build", async () => {
  const source = await readFile(join(root, "scripts", "agent-team.mjs"), "utf8");
  assert.match(source, /createProductionUpdateComposition\(\)/);
  assert.match(source, /createClaudeProvider\(\{[\s\S]*buildInfo: expectedBuild,[\s\S]*cliPath:/);
  assert.match(source, /createGrokProvider\(\{[\s\S]*buildInfo: expectedBuild,[\s\S]*binary:/);
  assert.match(source, /wrapProvider\("claude-code", rawClaude\)/);
  assert.match(source, /wrapProvider\("grok-build", rawGrok\)/);
});

test("publishable content scan rejects host paths and credential-shaped values", async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), "codex-agent-team-scan-"));
  t.after(() => rm(fixture, {recursive: true, force: true}));
  await mkdir(join(fixture, "docs"), {recursive: true});
  await writeFile(join(fixture, "docs", "leak.md"), [
    `host=/${["home", "alice", "private", "project"].join("/")}`,
    `windows=${["C:", "Users", "Alice", "private", "project"].join("/")}`,
    `token=${["xai", "not", "a", "real", "token", "but", "long", "enough", "123456"].join("-")}`
  ].join("\n"));

  const report = await scanPublishableContent(fixture);

  assert.equal(report.ok, false);
  assert.match(report.detail, /Linux user path/);
  assert.match(report.detail, /Windows user path/);
  assert.match(report.detail, /credential-shaped token/);
});

test("publishable content scan allows the reviewed Herdr research reference only", async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), "codex-agent-team-retired-reference-"));
  t.after(() => rm(fixture, {recursive: true, force: true}));
  const retiredRoute = ["Open", "Code"].join("");
  await mkdir(join(fixture, "docs", "research"), {recursive: true});
  await writeFile(
    join(fixture, "docs", "research", "herdr-first-party-research-2026-08-10.md"),
    `${retiredRoute} is retained here as historical research evidence.\n`
  );
  await writeFile(
    join(fixture, "docs", "research", "unapproved.md"),
    `${retiredRoute} must still be rejected from an unreviewed publishable file.\n`
  );

  const report = await scanPublishableContent(fixture);

  assert.deepEqual(report.retiredRoutes, ["docs/research/unapproved.md"]);
});

test("publishable content scan excludes ignored .superpowers state but scans non-Git archives", async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), "codex-agent-team-superpowers-scan-"));
  t.after(() => rm(fixture, {recursive: true, force: true}));
  const hostPath = ["", "Users", "alice", "private", "plan.md"].join("/");
  await mkdir(join(fixture, ".superpowers", "sdd"), {recursive: true});
  await writeFile(join(fixture, ".superpowers", "sdd", "state.md"), `plan=${hostPath}\n`);

  const archiveReport = await scanPublishableContent(fixture);
  assert.equal(archiveReport.ok, false);
  assert.match(archiveReport.detail, /\.superpowers\/sdd\/state\.md:1: macOS user path/);

  const initialized = spawnSync("git", ["init", "--quiet"], {cwd: fixture, encoding: "utf8"});
  assert.equal(initialized.status, 0, initialized.stderr);
  await writeFile(join(fixture, ".gitignore"), ".superpowers/\n");

  const localStateReport = await scanPublishableContent(fixture);
  assert.equal(localStateReport.ok, true, localStateReport.detail);
});

test("publishable content scan rejects force-tracked .superpowers files", async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), "codex-agent-team-superpowers-tracked-"));
  t.after(() => rm(fixture, {recursive: true, force: true}));
  const initialized = spawnSync("git", ["init", "--quiet"], {cwd: fixture, encoding: "utf8"});
  assert.equal(initialized.status, 0, initialized.stderr);
  await writeFile(join(fixture, ".gitignore"), ".superpowers/\n");
  await mkdir(join(fixture, ".superpowers"), {recursive: true});
  const hostPath = ["", "Users", "alice", "private", "plan.md"].join("/");
  await writeFile(join(fixture, ".superpowers", "tracked-leak.md"), `plan=${hostPath}\n`);
  const staged = spawnSync("git", ["add", "-f", ".superpowers/tracked-leak.md"], {cwd: fixture, encoding: "utf8"});
  assert.equal(staged.status, 0, staged.stderr);

  const trackedReport = await scanPublishableContent(fixture);
  assert.equal(trackedReport.ok, false);
  assert.match(trackedReport.detail, /\.superpowers\/tracked-leak\.md:1: macOS user path/);
});

test("publishable content scan does not inherit ignores for a nested non-Git archive", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "codex-agent-team-superpowers-parent-"));
  t.after(() => rm(parent, {recursive: true, force: true}));
  const initialized = spawnSync("git", ["init", "--quiet"], {cwd: parent, encoding: "utf8"});
  assert.equal(initialized.status, 0, initialized.stderr);
  await writeFile(join(parent, ".gitignore"), ".superpowers/\n");

  const archive = join(parent, "archive");
  await mkdir(join(archive, ".superpowers"), {recursive: true});
  const hostPath = ["", "Users", "alice", "private", "plan.md"].join("/");
  await writeFile(join(archive, ".superpowers", "state.md"), `plan=${hostPath}\n`);

  const report = await scanPublishableContent(archive);
  assert.equal(report.ok, false);
  assert.match(report.detail, /\.superpowers\/state\.md:1: macOS user path/);
});
