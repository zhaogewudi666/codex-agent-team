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

test("agent-team CLI passes its loaded build identity into both providers", async () => {
  const source = await readFile(join(root, "scripts", "agent-team.mjs"), "utf8");
  assert.match(source, /createClaudeProvider\(\{buildInfo: expectedBuild\}\)/);
  assert.match(source, /createGrokProvider\(\{buildInfo: expectedBuild\}\)/);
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

test("publishable content scan excludes local .superpowers state but still rejects package paths", async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), "codex-agent-team-superpowers-scan-"));
  t.after(() => rm(fixture, {recursive: true, force: true}));
  const hostPath = ["", "Users", "alice", "private", "plan.md"].join("/");
  await mkdir(join(fixture, ".superpowers", "sdd"), {recursive: true});
  await writeFile(join(fixture, ".superpowers", "sdd", "state.md"), `plan=${hostPath}\n`);

  const localStateReport = await scanPublishableContent(fixture);
  assert.equal(localStateReport.ok, true, localStateReport.detail);

  await mkdir(join(fixture, "docs"), {recursive: true});
  await writeFile(join(fixture, "docs", "leak.md"), `plan=${hostPath}\n`);

  const packageReport = await scanPublishableContent(fixture);
  assert.equal(packageReport.ok, false);
  assert.match(packageReport.detail, /docs\/leak\.md:1: macOS user path/);
});
