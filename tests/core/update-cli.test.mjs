import assert from "node:assert/strict";
import test from "node:test";

import {runAgentTeamCli} from "../../scripts/agent-team.mjs";
import {createMemoryActivationStore} from "../../src/updates/activation-store.mjs";
import {createProductionUpdatesRuntime} from "../../src/updates/cli-runtime.mjs";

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

test("default updates CLI reports identity-unproven when no exact executable is configured", async () => {
  const stdout = capture();
  const stderr = capture();
  const exitCode = await runAgentTeamCli({
    argv: ["updates", "check", "--json"],
    stdout: stdout.stream,
    stderr: stderr.stream,
    updatesRuntimeFactory: () => createProductionUpdatesRuntime({
      env: {},
      homeDirectory: "/unused",
      store: createMemoryActivationStore()
    })
  });

  assert.equal(exitCode, 1);
  const report = JSON.parse(stdout.value());
  assert.equal(report.providers["claude-code"].status, "check_failed");
  assert.equal(report.providers["claude-code"].stage, "identity_unproven");
  assert.equal(report.providers["grok-build"].failure_class, "identity_unproven");
  assert.equal(JSON.stringify(report).includes("executable"), false);
  assert.equal(stderr.value(), "");
});

test("production update runtime persists exact local identity when remote checker is unconfigured", async () => {
  const store = createMemoryActivationStore();
  const identities = {
    "claude-code": {provider: "claude-code", version: "4.5.6", identity_digest: "a".repeat(64)},
    "grok-build": {provider: "grok-build", version: "7.8.9", identity_digest: "b".repeat(64)}
  };
  const runtime = createProductionUpdatesRuntime({
    providerDefinitions: {
      "claude-code": {executablePath: "/exact/claude"},
      "grok-build": {executablePath: "/exact/grok"}
    },
    registryFactory: ({providers}) => {
      assert.deepEqual(Object.keys(providers).sort(), ["claude-code", "grok-build"]);
      assert.equal(providers["claude-code"].executablePath, "/exact/claude");
      return {inspect: async (provider) => identities[provider]};
    },
    store,
    invocationIdFactory: () => "production-check"
  });

  const checked = await runtime.check();
  assert.equal(checked["claude-code"].status, "check_failed");
  assert.equal(checked["claude-code"].stage, "checker_unconfigured");
  assert.equal(checked["claude-code"].current_version, "4.5.6");
  assert.equal(checked["grok-build"].current_identity_digest, "b".repeat(64));
  const reopened = createProductionUpdatesRuntime({
    providerDefinitions: {},
    registry: {inspect: async () => assert.fail("status must not inspect")},
    store
  });
  assert.deepEqual(await reopened.status(), await runtime.status());
});
