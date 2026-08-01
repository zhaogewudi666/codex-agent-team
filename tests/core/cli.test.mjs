import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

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
