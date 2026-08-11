import assert from "node:assert/strict";
import test from "node:test";

import {createRoutingEngine} from "../../src/routing/index.mjs";
import {createRoutingEvidenceLedger} from "../../src/routing/evidence-ledger.mjs";
import {createTaskRouter} from "../../src/routing/task-router.mjs";
import {assertMatchesSchema} from "../claude/helpers/schema-validator.mjs";

const NOW = Date.parse("2026-08-11T00:00:00.000Z");
const clock = {now: () => NOW};

const model = (provider, exact_model, tier, released_at, overrides = {}) => ({
  provider,
  discovery_id: exact_model,
  exact_model,
  status: "verified",
  tier,
  released_at,
  capabilities: ["code", "review"],
  operations: ["readonly", "worker", "review"],
  context_window: 128_000,
  entitled: true,
  healthy: true,
  native_proof: true,
  provider_version: "1.0.0",
  quota_bucket: "weekly",
  ...overrides
});

const available = (provider, state = "available", overrides = {}) => ({
  provider,
  bucket: "weekly",
  state,
  remaining_ratio: state === "available" ? 0.8 : null,
  observed_at: NOW,
  ...overrides
});

const task = (overrides = {}) => ({
  invocation_id: "invoke-route",
  task_id: "packet-route",
  task_class: "implementation",
  task_level: "L2",
  operation: "readonly",
  objective: "Implement the bounded routing task.",
  required_capabilities: ["code"],
  quality_floor: "balanced",
  context_tokens: 64_000,
  material: true,
  ...overrides
});

const workerProof = (overrides = {}) => ({
  proof_digest: "d".repeat(64),
  provider: "grok-build",
  model: "grok-new",
  provider_version: "1.0.0",
  observed_at: new Date(NOW).toISOString(),
  expires_at: new Date(NOW + 15 * 60_000).toISOString(),
  build_identity_digest: "e".repeat(64),
  ...overrides
});

test("hard capability, entitlement, health, context, operation, and quota gates run before tier ranking", () => {
  const router = createTaskRouter({clock});
  const models = [
    model("claude-code", "claude-frontier", "frontier", "2026-08-10", {healthy: false}),
    model("grok-build", "grok-balanced", "balanced", "2026-08-09"),
    model("claude-code", "claude-fast", "fast", "2026-08-11"),
    model("grok-build", "grok-small-context", "frontier", "2026-08-11", {context_window: 8_000}),
    model("claude-code", "claude-review-only", "frontier", "2026-08-11", {operations: ["review"]})
  ];
  const result = router.resolve(task(), {
    models,
    availability: [available("claude-code"), available("grok-build")]
  });

  assert.equal(result.selected.model, "grok-balanced");
  assert.deepEqual(new Set(result.rejections.map(({reason}) => reason)), new Set([
    "provider_unhealthy",
    "quality_floor",
    "context_window",
    "operation_unsupported"
  ]));
});

test("newest suitable routes frontier, balanced, and fast work without permanent model ownership", () => {
  const router = createTaskRouter({clock});
  const models = [
    model("claude-code", "claude-frontier-old", "frontier", "2026-08-01"),
    model("grok-build", "grok-frontier-new", "frontier", "2026-08-10"),
    model("claude-code", "claude-balanced-new", "balanced", "2026-08-09"),
    model("grok-build", "grok-fast-new", "fast", "2026-08-11")
  ];
  const facts = {models, availability: [available("claude-code"), available("grok-build")]};

  assert.equal(router.resolve(task({quality_floor: "frontier"}), facts).selected.model, "grok-frontier-new");
  assert.equal(router.resolve(task({quality_floor: "balanced"}), facts).selected.model, "claude-balanced-new");
  assert.equal(router.resolve(task({quality_floor: "fast"}), facts).selected.model, "grok-fast-new");
});

test("material accepted quality TTVR and cost evidence ranks otherwise suitable models", async () => {
  const ledger = createRoutingEvidenceLedger();
  await ledger.record({
    kind: "route_outcome",
    task_class: "implementation",
    selected_provider: "claude-code",
    selected_model: "claude-proven",
    eligible: [{provider: "claude-code", model: "claude-proven"}],
    accepted: true,
    material: true,
    quality: 0.95,
    ttvr_ms: 100,
    cost_units: 1
  });
  await ledger.record({
    kind: "route_outcome",
    task_class: "implementation",
    selected_provider: "grok-build",
    selected_model: "grok-newer",
    eligible: [{provider: "grok-build", model: "grok-newer"}],
    accepted: true,
    material: true,
    quality: 0.6,
    ttvr_ms: 1000,
    cost_units: 5
  });
  const router = createTaskRouter({clock, ledger});
  const result = router.resolve(task(), {
    models: [
      model("claude-code", "claude-proven", "balanced", "2026-08-01"),
      model("grok-build", "grok-newer", "balanced", "2026-08-11")
    ],
    availability: [available("claude-code"), available("grok-build")]
  });

  assert.equal(result.selected.model, "claude-proven");
  assert.equal(result.selected.evidence.quality, 0.95);
  assert.equal(result.selected.evidence.ttvr_ms, 100);
  assert.equal(result.selected.evidence.cost_units, 1);
});

test("low reserve needs a current explicit override while exhausted and cooldown never route", () => {
  const router = createTaskRouter({clock});
  const models = [
    model("claude-code", "claude-balanced", "balanced", "2026-08-09"),
    model("grok-build", "grok-balanced", "balanced", "2026-08-08")
  ];
  const availability = [available("claude-code", "low"), available("grok-build", "exhausted")];

  const blocked = router.resolve(task(), {models, availability});
  const overridden = router.resolve(task({
    user_quota_override: {provider: "claude-code", bucket: "weekly", invocation_id: "invoke-route", override_id: "override-current"}
  }), {models, availability});
  const staleOverride = router.resolve(task({
    user_quota_override: {provider: "claude-code", bucket: "weekly", invocation_id: "different", override_id: "override-stale"}
  }), {models, availability});

  assert.equal(blocked.selected, null);
  assert.equal(overridden.selected.model, "claude-balanced");
  assert.equal(overridden.selected.reserve_override, true);
  assert.equal(staleOverride.selected, null);
});

test("missing exact bucket telemetry normalizes to eligible unknown without substituting another bucket", () => {
  const router = createTaskRouter({clock});
  const result = router.resolve(task(), {
    models: [model("claude-code", "claude-weekly", "balanced", "2026-08-09", {quota_bucket: "weekly"})],
    availability: [available("claude-code", "available", {bucket: "five-hour"})]
  });

  assert.equal(result.selected.model, "claude-weekly");
  assert.equal(result.selected.quota_bucket, "weekly");
  assert.equal(result.selected.quota_state, "unknown");
});

test("probing quota is internal recovery state and cannot route ordinary readonly or worker tasks", () => {
  const router = createTaskRouter({clock});
  const models = [model("claude-code", "claude-probing", "balanced", "2026-08-09")];
  const facts = {models, availability: [available("claude-code", "probing")]};

  const readonly = router.resolve(task({operation: "readonly"}), facts);
  const worker = router.resolve(task({operation: "worker"}), facts);

  assert.equal(readonly.selected, null);
  assert.equal(readonly.rejections[0].reason, "provider_quota_probing");
  assert.equal(worker.selected, null);
  assert.equal(worker.rejections[0].reason, "provider_quota_probing");
});

test("ten-task starvation selects one suitable read-only exploration lane but never grants write ownership", async () => {
  const ledger = createRoutingEvidenceLedger();
  for (let index = 0; index < 10; index += 1) {
    await ledger.record({
      kind: "route_outcome",
      task_class: "implementation",
      selected_provider: "claude-code",
      selected_model: "claude-balanced",
      eligible: [
        {provider: "claude-code", model: "claude-balanced"},
        {provider: "grok-build", model: "grok-balanced"}
      ],
      accepted: true,
      material: true,
      quality: 0.9,
      ttvr_ms: 1000,
      cost_units: 1
    });
  }
  const router = createTaskRouter({clock, ledger});
  const models = [
    model("claude-code", "claude-balanced", "balanced", "2026-08-10", {
      worker_proof: workerProof({provider: "claude-code", model: "claude-balanced"})
    }),
    model("grok-build", "grok-balanced", "balanced", "2026-08-01")
  ];
  const facts = {models, availability: [available("claude-code"), available("grok-build")]};

  const readonly = router.resolve(task(), facts);
  const worker = router.resolve(task({operation: "worker"}), facts);

  assert.equal(readonly.selected.provider, "grok-build");
  assert.equal(readonly.selected.exploration, true);
  assert.equal(worker.selected.provider, "claude-code");
  assert.notEqual(worker.selected.exploration, true);
});

test("accepted evidence never replaces a fresh exact writer proof", async () => {
  const ledger = createRoutingEvidenceLedger();
  const router = createTaskRouter({clock, ledger});
  const facts = {
    models: [model("grok-build", "grok-new", "balanced", "2026-08-11")],
    availability: [available("grok-build")]
  };

  const readonly = router.resolve(task({operation: "readonly"}), facts);
  const workerBeforeEvidence = router.resolve(task({operation: "worker"}), facts);
  assert.equal(readonly.selected.model, "grok-new");
  assert.equal(readonly.selected.exploration, true);
  assert.equal(workerBeforeEvidence.selected, null);
  assert.equal(workerBeforeEvidence.rejections[0].reason, "model_unproven_for_write");

  await ledger.record({
    kind: "route_outcome",
    task_class: "implementation",
    selected_provider: "grok-build",
    selected_model: "grok-new",
    eligible: [{provider: "grok-build", model: "grok-new"}],
    accepted: true,
    material: true,
    quality: 0.8,
    ttvr_ms: 500,
    cost_units: 1
  });
  const workerAfterEvidence = router.resolve(task({operation: "worker"}), facts);
  assert.equal(workerAfterEvidence.selected, null);
  assert.equal(workerAfterEvidence.rejections[0].reason, "model_unproven_for_write");

  facts.models[0].worker_proof = workerProof();
  assert.equal(router.resolve(task({operation: "worker"}), facts).selected.model, "grok-new");
});

test("one fresh exact writer proof admits a zero-evidence isolated worker exploration", () => {
  const router = createTaskRouter({clock});
  const proven = model("grok-build", "grok-new", "balanced", "2026-08-11", {
    worker_proof: workerProof()
  });
  const selected = router.resolve(task({operation: "worker"}), {
    models: [proven],
    availability: [available("grok-build")]
  }).selected;
  assert.equal(selected.model, "grok-new");
  assert.equal(selected.exploration, true);
  assert.equal(selected.worker_exploration, true);
  assert.equal(selected.worker_proof_digest, "d".repeat(64));

  for (const invalid of [
    workerProof({provider: "claude-code"}),
    workerProof({model: "other"}),
    workerProof({provider_version: "2.0.0"}),
    workerProof({expires_at: new Date(NOW - 1).toISOString()}),
    workerProof({observed_at: new Date(NOW + 1).toISOString()}),
    workerProof({expires_at: new Date(NOW + 60 * 60_000 + 1).toISOString()}),
    workerProof({proof_digest: "bad"})
  ]) {
    const rejected = router.resolve(task({operation: "worker"}), {
      models: [{...proven, worker_proof: invalid}], availability: [available("grok-build")]
    });
    assert.equal(rejected.selected, null);
    assert.equal(rejected.rejections[0].reason, "model_unproven_for_write");
  }
});

test("routing consumes one writer proof at spawn and rejects replay and concurrent decisions", async () => {
  const discovered = model("grok-build", "grok-new", "balanced", "2026-08-11", {worker_proof: workerProof()});
  const engine = createRoutingEngine({
    clock,
    modelAdapters: {"grok-build": {discover: async () => [discovered]}},
    quotaAdapters: {"grok-build": {probe: async () => [available("grok-build")]}}
  });
  const facts = task({operation: "worker", invocation_id: "writer-proof-first"});
  const concurrentPlans = await Promise.all([
    engine.resolve(facts),
    engine.resolve({...facts, invocation_id: "writer-proof-concurrent"})
  ]);
  assert.equal(concurrentPlans.filter((plan) => plan.selected?.worker_exploration === true).length, 1);
  assert.equal(concurrentPlans.filter((plan) => plan.selected === null).length, 1);
  const first = concurrentPlans.find((plan) => plan.selected !== null);
  const unavailable = concurrentPlans.find((plan) => plan.selected === null);
  assert.equal(unavailable.rejections[0].reason, "model_unproven_for_write");
  await assertMatchesSchema("route-decision.schema.json", first.decision, "worker route decision");
  const missingDecisionProof = structuredClone(first.decision);
  missingDecisionProof.selected.worker_proof_digest = null;
  await assert.rejects(
    assertMatchesSchema("route-decision.schema.json", missingDecisionProof, "worker decision without proof"),
    /worker decision without proof must match|worker_proof_digest|expected type/i
  );

  const packet = {
    task_id: facts.task_id,
    task_level: facts.task_level,
    objective: facts.objective,
    environment: {provider: "grok-build", model: "grok-new", operation: "worker"},
    dispatch: {
      model_catalog_digest: first.model_catalog_digest,
      quota_snapshot_digest: first.quota_snapshot_digest,
      route_decision_digest: first.route_decision_digest
    }
  };
  const concurrentAdmissions = await Promise.allSettled([
    engine.admit({packet, phase: "spawn"}),
    engine.admit({packet, phase: "spawn"})
  ]);
  assert.equal(concurrentAdmissions.filter(({status}) => status === "fulfilled").length, 1);
  assert.equal(concurrentAdmissions.find(({status}) => status === "fulfilled").value.worker_exploration, true);
  assert.equal(concurrentAdmissions.find(({status}) => status === "rejected").reason.code, "worker_exploration_consumed");
  assert.equal((await engine.admit({packet, phase: "send"})).admitted, true, "the admitted same session may continue");
});

test("writer exploration mismatch or failed admission consumes proof until a fresh digest arrives", async () => {
  let proof = workerProof();
  let quotaState = "available";
  const engine = createRoutingEngine({
    clock,
    modelAdapters: {"grok-build": {discover: async () => [model("grok-build", "grok-new", "balanced", "2026-08-11", {worker_proof: proof})]}},
    quotaAdapters: {"grok-build": {probe: async () => [available("grok-build", quotaState)]}}
  });
  const facts = task({operation: "worker", invocation_id: "writer-proof-failure"});
  const first = await engine.resolve(facts);
  const packet = {
    task_id: facts.task_id, task_level: facts.task_level, objective: facts.objective,
    environment: {provider: "grok-build", model: "grok-new", operation: "worker"},
    dispatch: {model_catalog_digest: first.model_catalog_digest, quota_snapshot_digest: first.quota_snapshot_digest, route_decision_digest: first.route_decision_digest}
  };
  quotaState = "exhausted";
  await engine.resolve({...facts, invocation_id: "quota-refresh"});
  await assert.rejects(engine.admit({packet, phase: "spawn"}), (error) => error.code === "provider_quota_exhausted");
  quotaState = "available";
  assert.equal((await engine.resolve({...facts, invocation_id: "same-proof"})).selected, null);

  proof = workerProof({proof_digest: "f".repeat(64)});
  const fresh = await engine.resolve({...facts, invocation_id: "fresh-proof"});
  assert.equal(fresh.selected.model, "grok-new");
  assert.equal(fresh.selected.worker_proof_digest, "f".repeat(64));
});

test("route admission binds exact digests, rejects partial or tampered packets, and exposes the next route", async () => {
  const engine = createRoutingEngine({
    clock,
    modelAdapters: {
      "claude-code": {discover: async () => [model("claude-code", "claude-balanced", "balanced", "2026-08-10")]},
      "grok-build": {discover: async () => [model("grok-build", "grok-balanced", "balanced", "2026-08-09")]}
    },
    quotaAdapters: {
      "claude-code": {probe: async () => [available("claude-code")]},
      "grok-build": {probe: async () => [available("grok-build")]}
    }
  });
  const plan = await engine.resolve(task());
  await assertMatchesSchema("route-decision.schema.json", plan.decision, "route decision");
  const packet = {
    task_id: "packet-route",
    task_level: "L2",
    objective: "Implement the bounded routing task.",
    environment: {provider: plan.selected.provider, model: plan.selected.model, operation: "readonly"},
    dispatch: {
      model_catalog_digest: plan.model_catalog_digest,
      quota_snapshot_digest: plan.quota_snapshot_digest,
      route_decision_digest: plan.route_decision_digest
    }
  };

  assert.equal((await engine.admit({packet})).admitted, true);
  assert.equal((await engine.admit({packet: {environment: packet.environment, dispatch: {}}})).legacy, true);
  await assert.rejects(
    engine.admit({packet: {environment: packet.environment, dispatch: {model_catalog_digest: plan.model_catalog_digest}}}),
    (error) => error.code === "route_evidence_incomplete" && error.next_route === null
  );
  await assert.rejects(
    engine.admit({packet: {...packet, dispatch: {...packet.dispatch, route_decision_digest: "f".repeat(64)}}}),
    (error) => error.code === "route_decision_unknown" && error.next_route === null
  );
  await assert.rejects(
    engine.admit({packet: {...packet, task_id: "different-packet"}}),
    (error) => error.code === "route_packet_mismatch"
  );
});

test("routing fails closed when concrete packet facts cannot be bound", async () => {
  const engine = createRoutingEngine({
    clock,
    modelAdapters: {
      "claude-code": {discover: async () => [model("claude-code", "claude-balanced", "balanced", "2026-08-10")]}
    },
    quotaAdapters: {
      "claude-code": {probe: async () => [available("claude-code")]}
    }
  });
  const plan = await engine.resolve(task({task_id: undefined}));

  assert.equal(plan.status, "unavailable");
  assert.equal(plan.selected, null);
  assert.equal(plan.rejections.some(({reason}) => reason === "packet_facts_incomplete"), true);
});

test("low reserve admission requires fresh one-time evidence for spawn and every send", async () => {
  const engine = createRoutingEngine({
    clock,
    modelAdapters: {
      "claude-code": {discover: async () => [model("claude-code", "claude-balanced", "balanced", "2026-08-10")]}
    },
    quotaAdapters: {
      "claude-code": {probe: async () => [available("claude-code", "low")]}
    }
  });
  const initialOverride = {
    provider: "claude-code",
    bucket: "weekly",
    invocation_id: "low-route",
    override_id: "spawn-override"
  };
  const plan = await engine.resolve(task({invocation_id: "low-route", user_quota_override: initialOverride}));
  const packet = {
    task_id: "packet-route",
    task_level: "L2",
    objective: "Implement the bounded routing task.",
    environment: {provider: "claude-code", model: "claude-balanced", operation: "readonly"},
    dispatch: {
      model_catalog_digest: plan.model_catalog_digest,
      quota_snapshot_digest: plan.quota_snapshot_digest,
      route_decision_digest: plan.route_decision_digest
    }
  };

  await assert.rejects(
    engine.admit({packet, phase: "spawn"}),
    (error) => error.code === "provider_quota_reserved"
  );
  assert.equal((await engine.admit({packet, phase: "spawn", quotaReserveOverride: initialOverride})).admitted, true);
  await assert.rejects(
    engine.admit({packet, phase: "spawn", quotaReserveOverride: initialOverride}),
    (error) => error.code === "provider_quota_reserved"
  );
  await assert.rejects(
    engine.admit({packet, phase: "send"}),
    (error) => error.code === "provider_quota_reserved"
  );

  const turnOverride = {...initialOverride, override_id: "send-override"};
  assert.equal((await engine.admit({packet, phase: "send", quotaReserveOverride: turnOverride})).admitted, true);
  await assert.rejects(
    engine.admit({packet, phase: "send", quotaReserveOverride: turnOverride}),
    (error) => error.code === "provider_quota_reserved"
  );
});

test("a post-spawn quota failure removes only future routes and never rewrites the failed route identity", async () => {
  const engine = createRoutingEngine({
    clock,
    modelAdapters: {
      "claude-code": {discover: async () => [model("claude-code", "claude-balanced", "balanced", "2026-08-10")]},
      "grok-build": {discover: async () => [model("grok-build", "grok-balanced", "balanced", "2026-08-09")]}
    },
    quotaAdapters: {
      "claude-code": {probe: async () => [available("claude-code")]},
      "grok-build": {probe: async () => [available("grok-build")]}
    }
  });
  const first = await engine.resolve(task({invocation_id: "failure-before"}));
  await engine.record({
    kind: "provider_availability",
    provider: "claude-code",
    bucket: "weekly",
    failure_reason: "quota_exhausted",
    observed_at: NOW
  });
  const next = await engine.resolve(task({invocation_id: "failure-before"}));

  assert.equal(first.selected.model, "claude-balanced");
  assert.equal(first.decision.selected.model, "claude-balanced");
  assert.equal(next.selected.model, "grok-balanced");
});

test("route admission rejects a bucket that entered probing after resolution", async () => {
  const engine = createRoutingEngine({
    clock,
    modelAdapters: {
      "claude-code": {discover: async () => [model("claude-code", "claude-balanced", "balanced", "2026-08-10")]}
    },
    quotaAdapters: {
      "claude-code": {probe: async () => [available("claude-code")]}
    }
  });
  const plan = await engine.resolve(task({invocation_id: "probing-admission"}));
  const packet = {
    task_id: "packet-route",
    task_level: "L2",
    objective: "Implement the bounded routing task.",
    environment: {provider: "claude-code", model: "claude-balanced", operation: "readonly"},
    dispatch: {
      model_catalog_digest: plan.model_catalog_digest,
      quota_snapshot_digest: plan.quota_snapshot_digest,
      route_decision_digest: plan.route_decision_digest
    }
  };
  await engine.record({
    kind: "provider_availability",
    provider: "claude-code",
    bucket: "weekly",
    state: "probing",
    observed_at: NOW
  });

  await assert.rejects(
    engine.admit({packet, phase: "spawn"}),
    (error) => error.code === "provider_quota_probing" && error.next_route === null
  );
});

test("route outcomes derive model identity from one retained decision and record only once", async () => {
  const ledger = createRoutingEvidenceLedger();
  const engine = createRoutingEngine({
    clock,
    ledger,
    modelAdapters: {
      "claude-code": {discover: async () => [model("claude-code", "claude-balanced", "balanced", "2026-08-10")]}
    },
    quotaAdapters: {
      "claude-code": {probe: async () => [available("claude-code")]}
    }
  });
  const plan = await engine.resolve(task({invocation_id: "outcome-route"}));
  const signal = {
    kind: "route_outcome",
    route_decision_digest: plan.route_decision_digest,
    selected_provider: "grok-build",
    selected_model: "forged-model",
    task_class: "forged-class",
    eligible: [{provider: "grok-build", model: "forged-model"}],
    accepted: true,
    material: true,
    quality: 0.9,
    ttvr_ms: 100,
    cost_units: 1
  };

  assert.deepEqual(await engine.record(signal), {recorded: true});
  assert.equal(ledger.acceptedCount("claude-code", "claude-balanced", "implementation"), 1);
  assert.equal(ledger.acceptedCount("grok-build", "forged-model", "forged-class"), 0);
  await assert.rejects(
    engine.record(signal),
    (error) => error.code === "route_outcome_duplicate"
  );
});

test("concurrent duplicate outcomes atomically claim once and failed claims roll back", async () => {
  let records = 0;
  let failFirst = false;
  let releaseRecord;
  const ledger = {
    acceptedCount: () => 0,
    starvation: () => 0,
    performance: () => ({samples: 0, quality: null, ttvr_ms: null, cost_units: null}),
    snapshot: async () => ({nodes: []}),
    record: async () => {
      records += 1;
      if (failFirst) {
        failFirst = false;
        throw new Error("ledger unavailable");
      }
      await new Promise((resolve) => { releaseRecord = resolve; });
    }
  };
  const engine = createRoutingEngine({
    clock,
    ledger,
    modelAdapters: {"claude-code": {discover: async () => [model("claude-code", "claude-balanced", "balanced", "2026-08-10")]}},
    quotaAdapters: {"claude-code": {probe: async () => [available("claude-code")]}}
  });
  const first = await engine.resolve(task({invocation_id: "outcome-concurrent"}));
  const signal = {kind: "route_outcome", route_decision_digest: first.route_decision_digest, accepted: true, material: true};
  const concurrent = Promise.allSettled([engine.record(signal), engine.record(signal)]);
  await new Promise((resolve) => setImmediate(resolve));
  releaseRecord();
  const settled = await concurrent;
  assert.equal(records, 1);
  assert.deepEqual(settled.map(({status}) => status).sort(), ["fulfilled", "rejected"]);
  assert.equal(settled.find(({status}) => status === "rejected").reason.code, "route_outcome_duplicate");

  const second = await engine.resolve(task({invocation_id: "outcome-retry"}));
  const retrySignal = {...signal, route_decision_digest: second.route_decision_digest};
  failFirst = true;
  await assert.rejects(engine.record(retrySignal), /ledger unavailable/);
  const retry = engine.record(retrySignal);
  await new Promise((resolve) => setImmediate(resolve));
  releaseRecord();
  assert.deepEqual(await retry, {recorded: true});
});

test("outcome starvation records bounded eligible models beyond public alternatives", async () => {
  const ledger = createRoutingEvidenceLedger();
  const entries = Array.from({length: 8}, (_, index) => model(
    index % 2 === 0 ? "claude-code" : "grok-build",
    `model-${index + 1}`,
    "balanced",
    `2026-08-${String(12 - index).padStart(2, "0")}`
  ));
  const engine = createRoutingEngine({
    clock,
    ledger,
    modelAdapters: {
      "claude-code": {discover: async () => entries.filter(({provider}) => provider === "claude-code")},
      "grok-build": {discover: async () => entries.filter(({provider}) => provider === "grok-build")}
    },
    quotaAdapters: {
      "claude-code": {probe: async () => [available("claude-code")]},
      "grok-build": {probe: async () => [available("grok-build")]}
    }
  });
  for (let index = 0; index < 10; index += 1) {
    const plan = await engine.resolve(task({invocation_id: `hidden-${index}`}));
    assert.equal(plan.alternatives.length, 5);
    await engine.record({kind: "route_outcome", route_decision_digest: plan.route_decision_digest, accepted: true, material: true});
  }
  assert.equal(ledger.starvation("claude-code", "model-7", "implementation"), 10);
  assert.equal(ledger.starvation("grok-build", "model-8", "implementation"), 10);
});

test("a model removed after selection is rejected before spawn with a visible replacement", async () => {
  let claudeModels = [model("claude-code", "claude-balanced", "balanced", "2026-08-10")];
  const engine = createRoutingEngine({
    clock,
    modelAdapters: {
      "claude-code": {discover: async () => claudeModels},
      "grok-build": {discover: async () => [model("grok-build", "grok-balanced", "balanced", "2026-08-09")]}
    },
    quotaAdapters: {
      "claude-code": {probe: async () => [available("claude-code")]},
      "grok-build": {probe: async () => [available("grok-build")]}
    }
  });
  const selected = await engine.resolve(task({invocation_id: "model-before"}));
  const packet = {
    task_id: "packet-route",
    task_level: "L2",
    objective: "Implement the bounded routing task.",
    environment: {provider: selected.selected.provider, model: selected.selected.model, operation: "readonly"},
    dispatch: {
      model_catalog_digest: selected.model_catalog_digest,
      quota_snapshot_digest: selected.quota_snapshot_digest,
      route_decision_digest: selected.route_decision_digest
    }
  };
  claudeModels = [];
  await engine.resolve(task({invocation_id: "model-after"}));

  await assert.rejects(
    engine.admit({packet}),
    (error) => error.code === "model_unavailable" && error.next_route?.model === "grok-balanced"
  );
  assert.equal(packet.environment.model, "claude-balanced", "the failed packet identity remains immutable");
});
