import assert from "node:assert/strict";
import test from "node:test";

import {
  createModelDiscoveryAdapters,
  createModelCatalog,
  parseGrokModels
} from "../../src/routing/model-catalog.mjs";
import {assertMatchesSchema} from "../claude/helpers/schema-validator.mjs";

const clock = {now: () => Date.parse("2026-08-11T00:00:00.000Z")};

const externalModel = (overrides = {}) => ({
  exact_model: "model-exact-1",
  status: "verified",
  tier: "balanced",
  released_at: "2026-08-01T00:00:00.000Z",
  capabilities: ["code", "review"],
  operations: ["readonly", "worker", "review"],
  context_window: 128_000,
  entitled: true,
  healthy: true,
  native_proof: true,
  provider_version: "1.0.0",
  ...overrides
});

const workerProof = (model, overrides = {}) => ({
  proof_digest: "d".repeat(64),
  provider: "claude-code",
  model,
  provider_version: "1.0.0",
  observed_at: "2026-08-11T00:00:00.000Z",
  expires_at: "2026-08-11T00:15:00.000Z",
  build_identity_digest: "e".repeat(64),
  ...overrides
});

test("Claude aliases remain discovery inputs while native exact identity becomes the selectable model", async () => {
  const catalog = createModelCatalog({
    clock,
    adapters: {
      "claude-code": {
        discover: async () => [
          externalModel({
            discovery_id: "opus",
            exact_model: "claude-opus-5-20260801",
            tier: "frontier",
            source: "native-init"
          }),
          externalModel({
            discovery_id: "sonnet",
            exact_model: null,
            status: "candidate",
            native_proof: false,
            source: "alias-probe"
          })
        ]
      }
    }
  });

  const snapshot = await catalog.refresh({invocation_id: "invoke-claude"});
  const opus = snapshot.entries.find(({discovery_id}) => discovery_id === "opus");
  const sonnet = snapshot.entries.find(({discovery_id}) => discovery_id === "sonnet");

  assert.equal(opus.exact_model, "claude-opus-5-20260801");
  assert.equal(opus.selectable, true);
  assert.equal(sonnet.exact_model, null);
  assert.equal(sonnet.selectable, false);
  assert.ok(!snapshot.entries.some(({exact_model}) => exact_model === "opus" || exact_model === "sonnet"));
  assert.match(snapshot.digest, /^[0-9a-f]{64}$/);
  await assertMatchesSchema("model-catalog.schema.json", snapshot, "model catalog");
});

test("Grok text discovery is bounded, handles additions and removals, and rejects malformed output", async () => {
  assert.deepEqual(parseGrokModels(`Available models:\n- grok-4.5\n- grok-4.6-mini\n`), ["grok-4.5", "grok-4.6-mini"]);
  assert.throws(() => parseGrokModels("not a model listing"), (error) => error.code === "model_catalog_malformed");
  assert.throws(() => parseGrokModels(`- grok-${"x".repeat(70_000)}`), (error) => error.code === "model_catalog_too_large");

  let output = "- grok-4.5\n";
  const catalog = createModelCatalog({
    clock,
    adapters: {
      "grok-build": {
        discover: async () => parseGrokModels(output).map((exact_model) => externalModel({
          discovery_id: exact_model,
          exact_model,
          source: "grok-models"
        }))
      }
    }
  });

  const first = await catalog.refresh({invocation_id: "grok-1"});
  output = "- grok-4.6\n";
  const second = await catalog.refresh({invocation_id: "grok-2"});

  assert.equal(first.entries.find(({exact_model}) => exact_model === "grok-4.5").status, "verified");
  assert.equal(second.entries.find(({exact_model}) => exact_model === "grok-4.5").status, "unavailable");
  assert.equal(second.entries.find(({exact_model}) => exact_model === "grok-4.6").status, "verified");
  assert.notEqual(first.digest, second.digest);
});

test("server-owned discovery composes Grok text candidates with separate native exact proof", async () => {
  const adapters = createModelDiscoveryAdapters({
    grokModelsText: async () => "- grok-candidate\n- grok-native\n",
    grokNativeEvidence: async () => [externalModel({
      discovery_id: "grok-native",
      exact_model: "grok-native",
      source: "native-canary"
    })]
  });
  const catalog = createModelCatalog({clock, adapters});
  const snapshot = await catalog.refresh({invocation_id: "server-discovery"});

  assert.equal(snapshot.entries.find(({discovery_id}) => discovery_id === "grok-candidate").selectable, false);
  assert.equal(snapshot.entries.find(({discovery_id}) => discovery_id === "grok-native").selectable, true);
});

test("Codex model identity is host evidence only and remains unknown when the host omits it", async () => {
  let externalCodexDiscoveryCalls = 0;
  const catalog = createModelCatalog({
    clock,
    adapters: {
      "codex-host": {discover: async () => { externalCodexDiscoveryCalls += 1; return [externalModel()]; }}
    }
  });

  const absent = await catalog.refresh({invocation_id: "host-absent"});
  const supplied = await catalog.refresh({
    invocation_id: "host-supplied",
    host_model_evidence: {
      exact_model: "gpt-5.6-sol",
      status: "verified",
      tier: "frontier",
      capabilities: ["code", "review"],
      context_window: 256_000,
      healthy: true,
      entitled: true
    }
  });

  assert.equal(absent.host_model_state, "unknown");
  assert.equal(supplied.host_model_state, "known");
  assert.equal(supplied.entries.find(({provider}) => provider === "codex-host").exact_model, "gpt-5.6-sol");
  assert.equal(externalCodexDiscoveryCalls, 0, "the plugin must not infer host identity from a separate CLI");
});

test("catalog lifecycle preserves every supported state without making non-verified entries selectable", async () => {
  const states = ["candidate", "verified", "degraded", "deprecated", "unavailable"];
  const catalog = createModelCatalog({
    clock,
    adapters: {
      "claude-code": {
        discover: async () => states.map((status, index) => externalModel({
          discovery_id: `probe-${index}`,
          exact_model: `claude-exact-${index}`,
          status
        }))
      }
    }
  });
  const snapshot = await catalog.refresh({invocation_id: "lifecycle"});

  assert.deepEqual(snapshot.entries.map(({status}) => status), states);
  assert.deepEqual(snapshot.entries.map(({selectable}) => selectable), [false, true, false, false, false]);
});

test("catalog strips worker operation unless an exact fresh proof has a bounded forward TTL", async () => {
  const cases = [
    ["valid", workerProof("model-valid"), true],
    ["missing", undefined, false],
    ["expired", workerProof("model-expired", {expires_at: "2026-08-10T23:59:59.999Z"}), false],
    ["future", workerProof("model-future", {observed_at: "2026-08-11T00:00:00.001Z"}), false],
    ["inverted", workerProof("model-inverted", {observed_at: "2026-08-11T00:10:00.000Z", expires_at: "2026-08-11T00:05:00.000Z"}), false],
    ["oversized-ttl", workerProof("model-oversized-ttl", {expires_at: "2026-08-11T01:00:00.001Z"}), false],
    ["oversized-digest", workerProof("model-oversized-digest", {proof_digest: `${"d".repeat(64)}0`}), false],
    ["identity-drift", workerProof("different-model"), false]
  ];
  const catalog = createModelCatalog({
    clock,
    adapters: {
      "claude-code": {
        discover: async () => cases.map(([name, proof]) => externalModel({
          discovery_id: name,
          exact_model: `model-${name}`,
          worker_proof: proof
        }))
      }
    }
  });

  const snapshot = await catalog.refresh({invocation_id: "worker-proof-bounds"});
  for (const [name, , valid] of cases) {
    const entry = snapshot.entries.find(({discovery_id}) => discovery_id === name);
    assert.equal(entry.operations.includes("worker"), valid, name);
    assert.equal(entry.worker_proof !== null, valid, name);
  }
  await assertMatchesSchema("model-catalog.schema.json", snapshot, "bounded worker catalog");

  const contradictory = structuredClone(snapshot);
  const valid = contradictory.entries.find(({discovery_id}) => discovery_id === "valid");
  valid.worker_proof = null;
  await assert.rejects(
    assertMatchesSchema("model-catalog.schema.json", contradictory, "worker operation without proof"),
    /worker operation without proof must match|worker_proof|expected type/i
  );
});
