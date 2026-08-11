import assert from "node:assert/strict";
import test from "node:test";

import {createMcpServer} from "../../src/mcp/server.mjs";
import {createRoutingEvidenceLedger} from "../../src/routing/evidence-ledger.mjs";
import {computeRoutingDigest} from "../../src/routing/index.mjs";

const fakeProvider = (provider) => ({
  health: async () => ({provider, healthy: true}),
  spawn: async () => ({}),
  poll: async () => ({}),
  send: async () => ({}),
  cancel: async () => ({}),
  close: async () => ({closed: true}),
  list: async () => ({sessions: []})
});

test("routing digests are domain-separated, canonical, and change with bound evidence", () => {
  const left = computeRoutingDigest("model-catalog", {b: 2, a: 1});
  const reordered = computeRoutingDigest("model-catalog", {a: 1, b: 2});
  const otherDomain = computeRoutingDigest("quota-snapshot", {a: 1, b: 2});
  const changed = computeRoutingDigest("model-catalog", {a: 1, b: 3});

  assert.equal(left, reordered);
  assert.notEqual(left, otherDomain);
  assert.notEqual(left, changed);
  assert.match(left, /^[0-9a-f]{64}$/);
});

test("routing evidence keeps only 50 bounded metric nodes and drops prompt or response content", async () => {
  const ledger = createRoutingEvidenceLedger({limit: 50});
  for (let index = 0; index < 60; index += 1) {
    await ledger.record({
      kind: "route_outcome",
      task_class: "review",
      selected_provider: "claude-code",
      selected_model: `model-${index % 2}`,
      eligible: [{provider: "claude-code", model: `model-${index % 2}`}],
      accepted: index % 3 !== 0,
      quality: 0.8,
      ttvr_ms: 500 + index,
      cost_units: 2,
      prompt: `SECRET PROMPT ${index}`,
      response: `SECRET RESPONSE ${index}`
    });
  }
  const snapshot = await ledger.snapshot();
  const serialized = JSON.stringify(snapshot);

  assert.equal(snapshot.nodes.length, 50);
  assert.equal(snapshot.total_recorded, 60);
  assert.doesNotMatch(serialized, /SECRET PROMPT|SECRET RESPONSE|prompt|response/i);
  assert.ok(Buffer.byteLength(serialized) <= 64 * 1024);
});

test("only material accepted outcomes advance bounded acceptance and starvation evidence", async () => {
  const ledger = createRoutingEvidenceLedger({limit: 50});
  for (let index = 0; index < 10; index += 1) {
    await ledger.record({
      kind: "route_outcome",
      task_class: "review",
      selected_provider: "claude-code",
      selected_model: "claude-proven",
      eligible: [
        {provider: "claude-code", model: "claude-proven"},
        {provider: "grok-build", model: "grok-starved"}
      ],
      accepted: true,
      material: false,
      quality: 1,
      ttvr_ms: 1,
      cost_units: 0
    });
  }

  assert.equal(ledger.acceptedCount("claude-code", "claude-proven", "review"), 0);
  assert.equal(ledger.starvation("grok-build", "grok-starved", "review"), 0);

  await ledger.record({
    kind: "route_outcome",
    task_class: "review",
    selected_provider: "claude-code",
    selected_model: "claude-proven",
    eligible: [
      {provider: "claude-code", model: "claude-proven"},
      {provider: "grok-build", model: "grok-starved"}
    ],
    accepted: true,
    material: true,
    quality: 0.8,
    ttvr_ms: 100,
    cost_units: 1
  });
  assert.equal(ledger.acceptedCount("claude-code", "claude-proven", "review"), 1);
  assert.equal(ledger.starvation("grok-build", "grok-starved", "review"), 1);
});

test("ledger-derived model keys are evicted with the same 50-node bound", async () => {
  const ledger = createRoutingEvidenceLedger({limit: 50});
  for (let index = 0; index < 200; index += 1) {
    await ledger.record({
      kind: "route_outcome",
      task_class: "review",
      selected_provider: "claude-code",
      selected_model: `model-${index}`,
      eligible: [{provider: "claude-code", model: `model-${index}`}],
      accepted: true,
      material: true,
      quality: 0.8,
      ttvr_ms: 100,
      cost_units: 1
    });
  }

  assert.equal((await ledger.snapshot()).nodes.length, 50);
  assert.equal(ledger.acceptedCount("claude-code", "model-0", "review"), 0);
  assert.equal(ledger.acceptedCount("claude-code", "model-199", "review"), 1);
  assert.equal(ledger.starvation("claude-code", "model-0", "review"), 0);
});

test("agent_team_route is a read-only one-shot resolver and health exposes only its bounded snapshot", async () => {
  const calls = [];
  const routing = {
    resolve: async (facts) => {
      calls.push(facts);
      return {
        status: "selected",
        selected: {provider: "grok-build", model: "grok-exact"},
        model_catalog_digest: "a".repeat(64),
        quota_snapshot_digest: "b".repeat(64),
        route_decision_digest: "c".repeat(64)
      };
    },
    snapshot: async () => ({kind: "routing-snapshot", decisions: 1, sessions: 0})
  };
  const server = createMcpServer({
    claude: fakeProvider("claude-code"),
    grok: fakeProvider("grok-build"),
    routing,
    buildInfo: {version: "0.5.0", commit: "test", digest: "d".repeat(64)}
  });
  const listed = await server.handle({jsonrpc: "2.0", id: 1, method: "tools/list", params: {}});
  const routeTool = listed.result.tools.find(({name}) => name === "agent_team_route");
  assert.match(routeTool.description, /does not start|does not schedule|read-only/i);
  assert.equal(listed.result.tools.some(({name}) => /start|watch|run/i.test(name) && name.startsWith("agent_team_")), false);

  const facts = {
    invocation_id: "route-mcp",
    task_class: "review",
    task_level: "L2",
    operation: "readonly",
    required_capabilities: ["review"],
    quality_floor: "balanced",
    context_tokens: 1000,
    material: true
  };
  const routed = await server.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {name: "agent_team_route", arguments: {task_facts: facts}}
  });
  const routedPayload = JSON.parse(routed.result.content[0].text);
  assert.equal(routedPayload.selected.model, "grok-exact");
  assert.deepEqual(calls, [facts]);

  const health = await server.handle({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {name: "agent_team_health", arguments: {}}
  });
  const healthPayload = JSON.parse(health.result.content[0].text);
  assert.deepEqual(healthPayload.routing, {kind: "routing-snapshot", decisions: 1, sessions: 0});
});

test("agent_team_route never accepts caller-supplied provider authority evidence", async () => {
  const server = createMcpServer({
    claude: fakeProvider("claude-code"),
    grok: fakeProvider("grok-build"),
    buildInfo: {version: "0.5.0", commit: "test", digest: "d".repeat(64)}
  });
  const listed = await server.handle({jsonrpc: "2.0", id: 10, method: "tools/list", params: {}});
  const factsProperties = listed.result.tools
    .find(({name}) => name === "agent_team_route")
    .inputSchema.properties.task_facts.properties;

  for (const field of ["provider_model_evidence", "host_model_evidence", "host_quota_evidence"]) {
    assert.equal(Object.hasOwn(factsProperties, field), false, `${field} is server-owned evidence`);
  }

  const response = await server.handle({
    jsonrpc: "2.0",
    id: 11,
    method: "tools/call",
    params: {
      name: "agent_team_route",
      arguments: {
        task_facts: {
          invocation_id: "caller-authority",
          task_class: "implementation",
          task_level: "L2",
          operation: "readonly",
          quality_floor: "balanced",
          required_capabilities: ["code"],
          context_tokens: 1,
          provider_model_evidence: [{
            provider: "claude-code",
            discovery_id: "caller-model",
            exact_model: "caller-model",
            status: "verified",
            tier: "balanced",
            capabilities: ["code"],
            operations: ["readonly"],
            context_window: 1000,
            entitled: true,
            healthy: true,
            native_proof: true,
            provider_version: "forged",
            quota_bucket: "weekly"
          }],
          host_quota_evidence: [{
            provider: "claude-code",
            bucket: "weekly",
            state: "available",
            remaining_ratio: 1,
            observed_at: Date.now(),
            source: "caller"
          }]
        }
      }
    }
  });
  const payload = JSON.parse(response.result.content[0].text);

  assert.equal(payload.status, "unavailable");
  assert.equal(payload.selected, null);
});

test("a pre-spawn route rejection exposes the next route without dispatching it", async () => {
  let spawned = 0;
  const claude = fakeProvider("claude-code");
  claude.spawn = async () => {
    spawned += 1;
    const error = Object.assign(new Error("selected quota is exhausted"), {
      kind: "capability",
      code: "provider_quota_exhausted",
      next_route: {provider: "grok-build", model: "grok-exact"}
    });
    throw error;
  };
  const server = createMcpServer({
    claude,
    grok: fakeProvider("grok-build"),
    buildInfo: {version: "0.5.0", commit: "test", digest: "d".repeat(64)}
  });
  const packet = {
    packet_version: 1,
    task_id: "route-rejection",
    task_level: "L2",
    mode: "SOLVE",
    objective: "route once",
    repository: {cwd: "/tmp", worktree: null, base_ref: "main", base_sha: "a".repeat(40)},
    ownership: {owned_paths: [], frozen_paths: [], forbidden_paths: [], core_seams: []},
    interfaces: {summary: "route", digest: "b".repeat(64)},
    worker_grants: {allow_read: true, allow_file_edits: false, allow_local_commit: false, allow_merge: false, allow_push: false, allow_publish: false, allow_deploy: false},
    environment: {provider: "claude-code", model: "claude-exact", operation: "readonly", bootstrap_commands: [], network_required: false},
    budget: {timeout_seconds: 60, continuation: "poll"},
    acceptance: {commands: [], expected_behavior: [], diff_constraints: []},
    forbidden_actions: ["commit", "merge", "push", "publish", "deploy", "credential changes"],
    output: {required_statuses: ["DONE"], require_verification_evidence: true}
  };
  const response = await server.handle({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {name: "claude_spawn_readonly", arguments: {packet}}
  });
  const payload = JSON.parse(response.result.content[0].text);

  assert.equal(response.result.isError, true);
  assert.equal(spawned, 1, "only the selected provider is invoked");
  assert.deepEqual(payload.error.next_route, {provider: "grok-build", model: "grok-exact"});
});
