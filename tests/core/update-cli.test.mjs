import assert from "node:assert/strict";
import test from "node:test";

import {runAgentTeamCli} from "../../scripts/agent-team.mjs";
import {createMemoryActivationStore} from "../../src/updates/activation-store.mjs";
import {createRoutingEngine} from "../../src/routing/index.mjs";
import {
  createProductionUpdateComposition,
  createProductionUpdatesRuntime
} from "../../src/updates/cli-runtime.mjs";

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

test("production composition gates only exact configured providers and shares probe leases", async () => {
  const calls = [];
  const identity = {provider: "claude-code", version: "4.5.6", identity_digest: "a".repeat(64)};
  const composition = createProductionUpdateComposition({
    providerDefinitions: {"claude-code": {executablePath: "/exact/claude"}},
    registryFactory: () => ({inspect: async (provider) => {
      calls.push(`inspect:${provider}`);
      return identity;
    }}),
    store: createMemoryActivationStore()
  });
  const raw = {
    spawn: async () => ({session_id: "session-1"}),
    poll: async () => ({}),
    send: async () => ({}),
    cancel: async () => ({}),
    close: async () => ({closed: true}),
    health: async () => ({healthy: true}),
    list: async () => ({sessions: []})
  };

  assert.equal(composition.executablePath("claude-code"), "/exact/claude");
  assert.equal(composition.executablePath("grok-build"), null);
  assert.notEqual(composition.wrapProvider("claude-code", raw), raw);
  assert.equal(composition.wrapProvider("grok-build", raw), raw);

  let active = 0;
  let maximumActive = 0;
  const first = composition.withProviderProbe("claude-code", async () => {
    calls.push("model");
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await Promise.resolve();
    active -= 1;
  });
  const second = composition.withProviderProbe("claude-code", async () => {
    calls.push("quota");
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await Promise.resolve();
    active -= 1;
  });
  await Promise.all([first, second]);
  assert.deepEqual(calls, ["inspect:claude-code", "model", "quota"]);
  assert.equal(maximumActive, 1);
  assert.deepEqual(composition.configuredProviders, ["claude-code"]);
  assert.deepEqual(Object.keys(composition.updates).sort(), ["check", "plan", "status"]);
});

test("one routed resolution shares the configured provider probe across model and quota refresh", async () => {
  const calls = [];
  const composition = createProductionUpdateComposition({
    providerDefinitions: {"claude-code": {executablePath: "/exact/claude"}},
    registryFactory: () => ({inspect: async () => ({
      provider: "claude-code",
      version: "4.5.6",
      identity_digest: "a".repeat(64)
    })}),
    store: createMemoryActivationStore()
  });
  const routing = createRoutingEngine({
    withProviderProbe: composition.withProviderProbe,
    modelAdapters: {"claude-code": {discover: async () => {
      calls.push("model");
      return [{
        discovery_id: "claude-frontier",
        exact_model: "claude-frontier",
        status: "verified",
        tier: "frontier",
        released_at: "2026-08-12T00:00:00.000Z",
        capabilities: ["code"],
        operations: ["readonly"],
        context_window: 1000000,
        entitled: true,
        healthy: true,
        native_proof: true,
        provider_version: "4.5.6",
        quota_bucket: "weekly",
        source: "test-native"
      }];
    }}},
    quotaAdapters: {"claude-code": {probe: async () => {
      calls.push("quota");
      return [{provider: "claude-code", bucket: "weekly", state: "available", observed_at: Date.now(), source: "native-status"}];
    }}}
  });

  const decision = await routing.resolve({
    invocation_id: "shared-probe",
    task_id: "shared-probe-task",
    task_class: "review",
    task_level: "L2",
    operation: "readonly",
    objective: "Review one bounded interface.",
    quality_floor: "frontier",
    required_capabilities: ["code"],
    context_tokens: 100,
    material: true,
    quota_buckets: [{provider: "claude-code", bucket: "weekly"}]
  });

  assert.deepEqual(calls.sort(), ["model", "quota"]);
  assert.equal(decision.selected.provider, "claude-code");
  assert.equal(decision.selected.quota_state, "available");
});

test("shared provider probes all inherit one exact identity failure", async () => {
  let callbacks = 0;
  const composition = createProductionUpdateComposition({
    providerDefinitions: {"claude-code": {executablePath: "/exact/claude"}},
    registryFactory: () => ({inspect: async () => {
      const error = new Error("Provider identity drifted.");
      error.code = "identity_drift";
      throw error;
    }}),
    store: createMemoryActivationStore()
  });

  const outcomes = await Promise.allSettled([
    composition.withProviderProbe("claude-code", async () => { callbacks += 1; }),
    composition.withProviderProbe("claude-code", async () => { callbacks += 1; })
  ]);

  assert.deepEqual(outcomes.map((outcome) => outcome.status), ["rejected", "rejected"]);
  assert.deepEqual(outcomes.map((outcome) => outcome.reason.code), ["identity_drift", "identity_drift"]);
  assert.equal(callbacks, 0);
});
