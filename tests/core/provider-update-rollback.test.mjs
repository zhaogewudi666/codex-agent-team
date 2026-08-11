import assert from "node:assert/strict";
import test from "node:test";

import {
  createSimulatedUpdateCoordinator
} from "../../src/updates/coordinator.mjs";
import {createMemoryActivationStore} from "../../src/updates/activation-store.mjs";

const digest = (character) => character.repeat(64);

function harness(failureStage = null, {
  processState = "idle",
  store,
  provider = "claude-code",
  installedCandidate = null
} = {}) {
  let installed = false;
  const calls = [];
  const oldIdentity = {provider, version: "1.0.0", identity_digest: digest("a")};
  const candidateIdentity = {provider, version: "2.0.0", identity_digest: digest("b")};
  const simulation = {
    processState: async () => processState,
    installCandidate: async () => {
      calls.push("install");
      installed = true;
      if (failureStage === "install") throw Object.assign(new Error("unsafe token=secret"), {failureClass: "install_failed"});
      return installedCandidate ?? candidateIdentity;
    },
    validateHelpProtocol: async ({permit}) => {
      calls.push("help_protocol");
      assert.ok(permit);
      if (failureStage === "help_protocol") throw Object.assign(new Error("bad help"), {failureClass: "help_protocol_failed"});
    },
    validateModel: async () => {
      calls.push("model");
      if (failureStage === "model") throw Object.assign(new Error("wrong model"), {failureClass: "model_validation_failed"});
    },
    runCandidateCanary: async ({permit}) => {
      calls.push("canary");
      assert.ok(permit);
      if (failureStage === "canary" || failureStage === "rollback_health") {
        throw Object.assign(new Error("canary failed"), {failureClass: "canary_failed"});
      }
    },
    activateCandidate: async () => {
      calls.push("activate");
    },
    inspectActiveIdentity: async () => installed ? candidateIdentity : oldIdentity,
    rollback: async ({expectedIdentity}) => {
      calls.push(`rollback:${expectedIdentity.version}`);
      installed = false;
    },
    inspectRollbackIdentity: async () => installed ? candidateIdentity : oldIdentity,
    validateRollbackHealth: async ({restoredIdentity, permit}) => {
      calls.push(`rollback_health:${restoredIdentity.version}`);
      assert.ok(permit);
      if (failureStage === "rollback_health") throw new Error("unhealthy");
    }
  };
  const coordinator = createSimulatedUpdateCoordinator({
    registry: {inspect: async () => installed ? candidateIdentity : oldIdentity},
    store: store ?? createMemoryActivationStore(),
    checkUpdate: async () => ({status: "update_ready", candidateVersion: "2.0.0", candidateIdentityDigest: digest("b")}),
    simulation
  });
  return {coordinator, calls, oldIdentity};
}

for (const provider of ["claude-code", "grok-build"]) {
  test(`${provider} simulation reaches active only after all candidate validation`, async () => {
    const {coordinator, calls} = harness(null, {provider});
    await coordinator.prepare({invocationId: `prepare-${provider}`, providers: [provider]});
    const state = await coordinator.simulateUpdate({provider});
    assert.equal(state.status, "active");
    assert.equal(state.current_version, "2.0.0");
    assert.deepEqual(calls, ["install", "help_protocol", "model", "canary", "activate"]);
    assert.equal(coordinator.activeLeaseCount(provider), 0);
  });
}

for (const failure of ["install", "help_protocol", "model", "canary"]) {
  test(`simulation rolls back exact old identity after ${failure} failure`, async () => {
    const {coordinator, calls} = harness(failure);
    await coordinator.prepare({invocationId: `prepare-${failure}`, providers: ["claude-code"]});
    const state = await coordinator.simulateUpdate({provider: "claude-code"});
    assert.equal(state.status, "rolled_back");
    assert.equal(state.current_version, "1.0.0");
    assert.equal(state.current_identity_digest, digest("a"));
    assert.equal(state.failure_class, failure === "help_protocol" ? "help_protocol_failed" : `${failure}_failed`.replace("model_failed", "model_validation_failed"));
    assert.ok(calls.includes("rollback:1.0.0"));
    assert.ok(calls.includes("rollback_health:1.0.0"));
    assert.equal(coordinator.activeLeaseCount("claude-code"), 0);
    assert.equal(JSON.stringify(state).includes("secret"), false);
  });
}

test("one-shot store failure rolls back and records sanitized state", async () => {
  const base = createMemoryActivationStore();
  let failNextActive = true;
  const store = {
    read: (provider) => base.read(provider),
    compareAndSwap: async (provider, generation, state) => {
      if (state.status === "active" && failNextActive) {
        failNextActive = false;
        throw Object.assign(new Error("database password=secret"), {code: "store_write_failed"});
      }
      return base.compareAndSwap(provider, generation, state);
    }
  };
  const {coordinator, calls} = harness("store", {store});
  await coordinator.prepare({invocationId: "prepare-store", providers: ["claude-code"]});
  const state = await coordinator.simulateUpdate({provider: "claude-code"});
  assert.equal(state.status, "rolled_back");
  assert.equal(state.failure_class, "store_failed");
  assert.ok(calls.includes("rollback:1.0.0"));
  assert.ok(calls.includes("rollback_health:1.0.0"));
  assert.equal(JSON.stringify(state).includes("password"), false);
  assert.equal(coordinator.activeLeaseCount("claude-code"), 0);
});

for (const externalState of ["unknown", "busy"]) {
  test(`external process ${externalState} fails closed before simulated install`, async () => {
    const {coordinator, calls} = harness(null, {processState: externalState});
    await coordinator.prepare({invocationId: `prepare-${externalState}`, providers: ["claude-code"]});
    const state = await coordinator.simulateUpdate({provider: "claude-code"});
    assert.equal(state.status, "adapter_update_required");
    assert.equal(state.failure_class, "external_process_unproven");
    assert.deepEqual(calls, []);
    assert.equal(coordinator.activeLeaseCount("claude-code"), 0);
  });
}

test("session lease blocks simulation before install", async () => {
  const {coordinator, calls} = harness();
  const release = coordinator.acquireLease("claude-code", "session");
  await assert.rejects(coordinator.simulateUpdate({provider: "claude-code"}), {code: "provider_busy"});
  assert.deepEqual(calls, []);
  release();
});

test("simulation requires a prepared update-ready candidate", async () => {
  const {coordinator, calls} = harness();
  const state = await coordinator.simulateUpdate({provider: "claude-code"});
  assert.equal(state.status, "adapter_update_required");
  assert.equal(state.failure_class, "provider_check_failed");
  assert.deepEqual(calls, []);
  assert.equal(coordinator.activeLeaseCount("claude-code"), 0);
});

test("installed candidate must match the prepared version and identity", async () => {
  const {coordinator, calls} = harness(null, {
    installedCandidate: {provider: "claude-code", version: "9.9.9", identity_digest: digest("c")}
  });
  await coordinator.prepare({invocationId: "candidate-drift", providers: ["claude-code"]});
  const state = await coordinator.simulateUpdate({provider: "claude-code"});
  assert.equal(state.status, "rolled_back");
  assert.equal(state.failure_class, "activation_failed");
  assert.equal(calls.includes("help_protocol"), false);
  assert.ok(calls.includes("rollback_health:1.0.0"));
});

test("rollback health failure remains adapter_update_required", async () => {
  const {coordinator} = harness("rollback_health");
  await coordinator.prepare({invocationId: "rollback-health", providers: ["claude-code"]});
  const state = await coordinator.simulateUpdate({provider: "claude-code"});
  assert.equal(state.status, "adapter_update_required");
  assert.equal(state.failure_class, "rollback_failed");
  assert.equal(coordinator.activeLeaseCount("claude-code"), 0);
});
