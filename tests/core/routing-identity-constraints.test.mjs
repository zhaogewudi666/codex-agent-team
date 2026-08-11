import assert from "node:assert/strict";
import test from "node:test";

import {createMcpServer, TOOL_DEFINITIONS} from "../../src/mcp/server.mjs";
import {normalizeIdentityConstraints} from "../../src/routing/identity-constraints.mjs";
import {createRoutingEngine} from "../../src/routing/index.mjs";
import {createTaskRouter} from "../../src/routing/task-router.mjs";
import {assertMatchesSchema, collectSchemaErrors, loadSchema} from "../claude/helpers/schema-validator.mjs";

const NOW = Date.parse("2026-08-11T00:00:00.000Z");
const clock = {now: () => NOW};

const model = (provider, exact_model, overrides = {}) => ({
  provider,
  discovery_id: exact_model,
  exact_model,
  status: "verified",
  tier: "balanced",
  released_at: "2026-08-10",
  capabilities: ["code", "review"],
  operations: ["readonly", "review"],
  context_window: 128_000,
  entitled: true,
  healthy: true,
  native_proof: true,
  provider_version: "1.0.0",
  quota_bucket: "weekly",
  ...overrides
});

const available = (provider) => ({
  provider,
  bucket: "weekly",
  state: "available",
  remaining_ratio: 0.8,
  observed_at: NOW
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

const defaultModels = () => [
  model("claude-code", "claude-balanced"),
  model("grok-build", "grok-balanced")
];

const engineFor = ({models = defaultModels(), onModelRead = null, onQuotaRead = null} = {}) => createRoutingEngine({
  clock,
  modelAdapters: {
    "claude-code": {discover: async () => {
      onModelRead?.();
      return models.filter(({provider}) => provider === "claude-code");
    }},
    "grok-build": {discover: async () => {
      onModelRead?.();
      return models.filter(({provider}) => provider === "grok-build");
    }}
  },
  quotaAdapters: {
    "claude-code": {probe: async () => {
      onQuotaRead?.();
      return [available("claude-code")];
    }},
    "grok-build": {probe: async () => {
      onQuotaRead?.();
      return [available("grok-build")];
    }}
  }
});

const fakeProvider = (provider) => ({
  health: async () => ({provider, healthy: true}),
  spawn: async () => ({}),
  poll: async () => ({}),
  send: async () => ({}),
  cancel: async () => ({}),
  close: async () => ({}),
  list: async () => []
});

test("required and excluded identities only narrow already eligible exact routes", () => {
  const router = createTaskRouter({clock});
  const models = [
    model("claude-code", "claude-old", {released_at: "2026-08-01"}),
    model("claude-code", "claude-new", {released_at: "2026-08-11"}),
    model("grok-build", "grok-newest", {released_at: "2026-08-12"})
  ];
  const availability = [available("claude-code"), available("grok-build")];

  const providerRequired = router.resolve(task({identity_constraints: {
    required_identity: {provider: "claude-code"}
  }}), {models, availability});
  const exactRequired = router.resolve(task({identity_constraints: {
    required_identity: {provider: "claude-code", model: "claude-old"}
  }}), {models, availability});
  const providerExcluded = router.resolve(task({identity_constraints: {
    excluded_identities: [{provider: "grok-build"}]
  }}), {models, availability});
  const exactExcluded = router.resolve(task({identity_constraints: {
    excluded_identities: [{provider: "grok-build", model: "grok-newest"}]
  }}), {models, availability});

  assert.equal(providerRequired.selected.model, "claude-new");
  assert.equal(exactRequired.selected.model, "claude-old");
  assert.equal(providerExcluded.selected.model, "claude-new");
  assert.equal(exactExcluded.selected.model, "claude-new");
});

test("an identity constraint never authorizes an unverified exact model", () => {
  const router = createTaskRouter({clock});
  const result = router.resolve(task({identity_constraints: {
    required_identity: {provider: "claude-code", model: "claude-unverified"}
  }}), {
    models: [
      model("claude-code", "claude-unverified", {status: "candidate", native_proof: false}),
      model("grok-build", "grok-balanced")
    ],
    availability: [available("claude-code"), available("grok-build")]
  });

  assert.equal(result.selected, null);
  assert.deepEqual(result.rejections, [
    {provider: "claude-code", model: "claude-unverified", reason: "model_unverified"},
    {provider: "grok-build", model: "grok-balanced", reason: "identity_constraint_mismatch"}
  ]);
});

test("identity constraint conflicts fail before model or quota I/O", async () => {
  let modelReads = 0;
  let quotaReads = 0;
  const engine = engineFor({
    onModelRead: () => { modelReads += 1; },
    onQuotaRead: () => { quotaReads += 1; }
  });

  await assert.rejects(engine.resolve(task({identity_constraints: {
    required_identity: {provider: "claude-code", model: "claude-balanced"},
    excluded_identities: [{provider: "claude-code", model: "claude-balanced"}]
  }})), (error) => error.code === "identity_constraint_conflict"
    && error.kind === "configuration");
  assert.equal(modelReads, 0);
  assert.equal(quotaReads, 0);
});

test("missing and empty constraints preserve the exact v1 decision digest while v2 binds canonical constraints", async () => {
  const unconstrained = await engineFor().resolve(task());
  const empty = await engineFor().resolve(task({identity_constraints: {}}));
  const first = await engineFor().resolve(task({identity_constraints: {
    excluded_identities: [
      {provider: "grok-build", model: "grok-unused"},
      {provider: "claude-code", model: "claude-unused"}
    ]
  }}));
  const reordered = await engineFor().resolve(task({identity_constraints: {
    excluded_identities: [
      {provider: "claude-code", model: "claude-unused"},
      {provider: "grok-build", model: "grok-unused"}
    ]
  }}));
  const changed = await engineFor().resolve(task({identity_constraints: {
    excluded_identities: [{provider: "grok-build", model: "grok-balanced"}]
  }}));
  const requiredOnly = await engineFor().resolve(task({identity_constraints: {
    required_identity: {provider: "claude-code"}
  }}));

  assert.equal(unconstrained.decision.decision_version, 1);
  assert.equal(Object.hasOwn(unconstrained.decision, "identity_constraints"), false);
  assert.equal(unconstrained.route_decision_digest, "f65a7ae66942642da09bc637156c68419fe4dd43446bc786ee6a43a834d03927");
  assert.deepEqual(empty, unconstrained);
  assert.equal(first.decision.decision_version, 2);
  assert.deepEqual(first.decision.identity_constraints, {
    required_identity: null,
    excluded_identities: [
      {provider: "claude-code", model: "claude-unused"},
      {provider: "grok-build", model: "grok-unused"}
    ]
  });
  assert.equal(first.route_decision_digest, reordered.route_decision_digest);
  assert.notEqual(first.route_decision_digest, unconstrained.route_decision_digest);
  assert.notEqual(changed.route_decision_digest, first.route_decision_digest);
  await assertMatchesSchema("route-decision.schema.json", first.decision, "constrained route decision");
  await assertMatchesSchema("route-decision.schema.json", requiredOnly.decision, "required-only route decision");

  const schema = await loadSchema("route-decision.schema.json");
  const emptyV2 = structuredClone(first.decision);
  emptyV2.identity_constraints = {required_identity: null, excluded_identities: []};
  assert.ok(collectSchemaErrors(schema, emptyV2).length > 0, "v2 must bind at least one narrowing identity constraint");
  const v1WithConstraints = structuredClone(unconstrained.decision);
  v1WithConstraints.identity_constraints = requiredOnly.decision.identity_constraints;
  assert.ok(collectSchemaErrors(schema, v1WithConstraints).length > 0, "v1 must forbid identity_constraints");
});

test("a constrained no-match decision is typed and cannot be admitted or escape through next route", async () => {
  const engine = engineFor();
  const plan = await engine.resolve(task({identity_constraints: {
    required_identity: {provider: "claude-code", model: "claude-missing"}
  }}));
  const packet = {
    task_id: "packet-route",
    task_level: "L2",
    objective: "Implement the bounded routing task.",
    environment: {provider: "claude-code", model: "claude-missing", operation: "readonly"},
    dispatch: {
      model_catalog_digest: plan.model_catalog_digest,
      quota_snapshot_digest: plan.quota_snapshot_digest,
      route_decision_digest: plan.route_decision_digest
    }
  };

  assert.equal(plan.status, "unavailable");
  assert.deepEqual(plan.failure, {
    kind: "capability",
    code: "identity_constraint_unmatched",
    retryability: "fresh_route_required"
  });
  await assert.rejects(engine.admit({packet}), (error) => error.code === "route_identity_unavailable"
    && error.next_route === null);
});

test("a retained constrained decision never proposes an unconstrained latest identity", async () => {
  const models = defaultModels();
  const engine = engineFor({models});
  const constrained = await engine.resolve(task({
    invocation_id: "constrained",
    identity_constraints: {required_identity: {provider: "claude-code"}}
  }));
  const packet = {
    task_id: "packet-route",
    task_level: "L2",
    objective: "Implement the bounded routing task.",
    environment: {provider: "claude-code", model: "claude-balanced", operation: "readonly"},
    dispatch: {
      model_catalog_digest: constrained.model_catalog_digest,
      quota_snapshot_digest: constrained.quota_snapshot_digest,
      route_decision_digest: constrained.route_decision_digest
    }
  };
  models.splice(models.findIndex(({provider}) => provider === "claude-code"), 1);
  const latest = await engine.resolve(task({invocation_id: "unconstrained-latest"}));

  assert.equal(latest.selected.provider, "grok-build");
  await assert.rejects(engine.admit({packet}), (error) => error.code === "model_unavailable"
    && error.next_route === null);
});

test("MCP validates and canonicalizes identity constraints before routing", async () => {
  const calls = [];
  const routing = {
    resolve: async (facts) => {
      calls.push(facts);
      return {status: "selected"};
    },
    admit: async () => ({}),
    snapshot: async () => ({}),
    record: async () => ({})
  };
  const server = createMcpServer({
    claude: fakeProvider("claude-code"),
    grok: fakeProvider("grok-build"),
    routing,
    buildInfo: {version: "0.5.0", commit: "test", digest: "a".repeat(64)}
  });
  const routeTool = TOOL_DEFINITIONS.find(({name}) => name === "agent_team_route");
  const identitySchema = routeTool.inputSchema.properties.task_facts.properties.identity_constraints;
  assert.ok(identitySchema, "agent_team_route must expose bounded identity constraints");
  assert.deepEqual(identitySchema.properties.required_identity.type, ["object", "null"]);
  assert.equal(Object.hasOwn(identitySchema.properties.required_identity.properties, "provider_version"), false);

  const valid = await server.handle({jsonrpc: "2.0", id: 1, method: "tools/call", params: {
    name: "agent_team_route",
    arguments: {task_facts: task({identity_constraints: {
      excluded_identities: [
        {provider: "grok-build", model: "grok-unused"},
        {provider: "claude-code", model: "claude-unused"}
      ]
    }})}
  }});
  assert.equal(valid.result.isError ?? false, false);
  assert.deepEqual(calls[0].identity_constraints, {
    required_identity: null,
    excluded_identities: [
      {provider: "claude-code", model: "claude-unused"},
      {provider: "grok-build", model: "grok-unused"}
    ]
  });

  for (const [identityConstraints, expectedPath, rawKey] of [
    [{secret_access_token: "outer"}, "identity_constraints", "secret_access_token"],
    [{required_identity: {
      provider: "claude-code",
      private_password_hint: "required"
    }}, "identity_constraints.required_identity", "private_password_hint"],
    [{excluded_identities: [{
      provider: "grok-build",
      authorization_cookie_name: "excluded"
    }]}, "identity_constraints.excluded_identities", "authorization_cookie_name"]
  ]) {
    let directError = null;
    assert.throws(() => normalizeIdentityConstraints(identityConstraints), (error) => {
      directError = error;
      return true;
    });
    const response = await server.handle({jsonrpc: "2.0", id: 2, method: "tools/call", params: {
      name: "agent_team_route",
      arguments: {task_facts: task({identity_constraints: identityConstraints})}
    }});
    const payload = JSON.parse(response.result.content[0].text);
    assert.deepEqual(directError.parameterKeys, [expectedPath]);
    assert.equal(JSON.stringify(directError).includes(rawKey), false);
    assert.deepEqual(payload.error.parameter_keys, [expectedPath]);
    assert.equal(JSON.stringify(response).includes(rawKey), false);
  }

  for (const [identityConstraints, expectedCode] of [
    [null, "identity_constraint_invalid"],
    [{required_identity: {provider: "claude-code", provider_version: "caller-owned"}}, "identity_constraint_invalid"],
    [{excluded_identities: [
      {provider: "grok-build", model: "grok-balanced"},
      {provider: "grok-build", model: "grok-balanced"}
    ]}, "identity_constraint_duplicate"],
    [{
      required_identity: {provider: "claude-code", model: "claude-balanced"},
      excluded_identities: [{provider: "claude-code", model: "claude-balanced"}]
    }, "identity_constraint_conflict"]
  ]) {
    const response = await server.handle({jsonrpc: "2.0", id: 2, method: "tools/call", params: {
      name: "agent_team_route",
      arguments: {task_facts: task({identity_constraints: identityConstraints})}
    }});
    const payload = JSON.parse(response.result.content[0].text);
    assert.equal(response.result.isError, true);
    assert.equal(payload.error.code, expectedCode);
  }
  assert.equal(calls.length, 1);
});
