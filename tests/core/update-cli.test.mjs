import assert from "node:assert/strict";
import test from "node:test";

import {runAgentTeamCli} from "../../scripts/agent-team.mjs";

function capture() {
  let value = "";
  return {
    stream: {write: (chunk) => { value += String(chunk); }},
    value: () => value
  };
}

test("updates CLI exposes only status, check, and plan", async () => {
  const stdout = capture();
  const stderr = capture();
  const calls = [];
  const runtime = {
    status: async () => {
      calls.push("status");
      return {"claude-code": null, "grok-build": null};
    },
    check: async () => {
      calls.push("check");
      return {
        "claude-code": {provider: "claude-code", status: "check_failed", failure_class: "provider_check_unconfigured"},
        "grok-build": {provider: "grok-build", status: "check_failed", failure_class: "provider_check_unconfigured"}
      };
    },
    plan: async () => {
      calls.push("plan");
      return {activation: "disabled", providers: {"claude-code": {action: "none"}, "grok-build": {action: "none"}}};
    }
  };

  assert.equal(await runAgentTeamCli({argv: ["updates", "status", "--json"], stdout: stdout.stream, stderr: stderr.stream, updatesRuntimeFactory: () => runtime}), 0);
  assert.equal(await runAgentTeamCli({argv: ["updates", "check", "--json"], stdout: stdout.stream, stderr: stderr.stream, updatesRuntimeFactory: () => runtime}), 1);
  assert.equal(await runAgentTeamCli({argv: ["updates", "plan", "--json"], stdout: stdout.stream, stderr: stderr.stream, updatesRuntimeFactory: () => runtime}), 0);
  assert.deepEqual(calls, ["status", "check", "plan"]);
  assert.equal(stderr.value(), "");
  assert.doesNotMatch(stdout.value(), /argv|apply|activate|simulate/i);

  assert.equal(await runAgentTeamCli({argv: ["updates", "apply"], stdout: stdout.stream, stderr: stderr.stream, updatesRuntimeFactory: () => runtime}), 2);
  assert.equal(calls.includes("apply"), false);
});

test("default updates CLI performs no provider probe and reports check failure", async () => {
  const stdout = capture();
  const stderr = capture();
  const exitCode = await runAgentTeamCli({
    argv: ["updates", "check", "--json"],
    stdout: stdout.stream,
    stderr: stderr.stream
  });

  assert.equal(exitCode, 1);
  const report = JSON.parse(stdout.value());
  assert.equal(report.providers["claude-code"].status, "check_failed");
  assert.equal(report.providers["grok-build"].failure_class, "provider_check_unconfigured");
  assert.equal(JSON.stringify(report).includes("executable"), false);
  assert.equal(stderr.value(), "");
});
