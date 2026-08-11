import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {EventEmitter} from "node:events";
import {mkdtemp, rm, symlink} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {PassThrough} from "node:stream";
import {fileURLToPath} from "node:url";
import test from "node:test";

import {createMcpServer, createServerOwnedRoutingSuppliers, serveStdio, TOOL_DEFINITIONS} from "../../src/mcp/server.mjs";
import {createModelDiscoveryAdapters} from "../../src/routing/model-catalog.mjs";
import {computeNativeWriterOwnedPathsDigest, computeNativeWriterProofDigest} from "../../src/shared/native-canary.mjs";

const fakeProvider = (provider) => ({
  health: async () => ({provider, healthy: true}),
  spawn: async (request) => ({provider, action: "spawn", request}),
  poll: async (request) => ({provider, action: "poll", request}),
  send: async (request) => ({provider, action: "send", request}),
  cancel: async (request) => ({provider, action: "cancel", request}),
  close: async (request) => ({provider, action: "close", request}),
  list: async () => []
});

const closableProvider = (provider, calls) => ({
  ...fakeProvider(provider),
  close: async (request = null) => {
    calls.push({provider, request});
    return {closed: true};
  }
});

const packet = (provider, operation, cwd = "/tmp/project") => ({
  packet_version: 1,
  task_id: `${provider}-${operation}`,
  task_level: "L2",
  mode: operation === "worker" ? "EXECUTE" : "SOLVE",
  objective: "Challenge this design",
  non_goals: [],
  repository: {cwd, worktree: operation === "worker" ? cwd : null, base_ref: "main", base_sha: "a".repeat(40)},
  ownership: {owned_paths: operation === "worker" ? ["src/provider"] : [], frozen_paths: [], forbidden_paths: [".git"], core_seams: []},
  interfaces: {summary: "provider-v1", digest: "b".repeat(64)},
  worker_grants: {
    allow_read: true,
    allow_file_edits: operation === "worker",
    allow_local_commit: false,
    allow_merge: false,
    allow_push: false,
    allow_publish: false,
    allow_deploy: false
  },
  environment: {provider, model: "exact-model", operation, bootstrap_commands: [], network_required: true},
  budget: {timeout_seconds: 60, continuation: "poll"},
  acceptance: {commands: [], expected_behavior: ["evidence"], diff_constraints: []},
  forbidden_actions: ["commit", "merge", "push", "publish", "deploy", "credential changes"],
  output: {required_statuses: ["DONE", "NEEDS_CONTEXT"], require_verification_evidence: true}
});

test("MCP surface contains only the approved tools", async () => {
  const server = createMcpServer({
    claude: fakeProvider("claude-code"),
    grok: fakeProvider("grok-build"),
    buildInfo: {version: "0.1.0", commit: "test", digest: "a".repeat(64)}
  });
  const response = await server.handle({jsonrpc: "2.0", id: 1, method: "tools/list", params: {}});
  assert.deepEqual(response.result.tools.map((tool) => tool.name), [
    "agent_team_health",
    "agent_team_route",
    "agent_team_record_route_outcome",
    "agent_team_validate_packet",
    "claude_spawn_readonly",
    "claude_spawn_worker",
    "claude_ask",
    "claude_review",
    "claude_challenge",
    "claude_poll",
    "claude_send",
    "claude_cancel",
    "claude_close",
    "grok_spawn_readonly",
    "grok_spawn_worker",
    "grok_ask",
    "grok_review",
    "grok_challenge",
    "grok_search_x",
    "grok_poll",
    "grok_send",
    "grok_cancel",
    "grok_close",
    "repo.search",
    "repo.test",
    "repo.lint",
    "repo.build",
    "repo.diff",
    "repo.typecheck"
  ]);
  for (const tool of response.result.tools.filter((entry) => entry.name.includes("spawn") || ["claude_ask", "claude_review", "claude_challenge", "grok_ask", "grok_review", "grok_challenge", "grok_search_x"].includes(entry.name))) {
    assert.ok(tool.inputSchema.required.includes("packet"), `${tool.name} must require a frozen task packet`);
  }
  for (const pollName of ["claude_poll", "grok_poll"]) {
    const poll = response.result.tools.find(({name}) => name === pollName);
    assert.match(poll.description, /after_revision/i, `${pollName} must document after_revision`);
    assert.match(poll.description, /incremental|compact/i, `${pollName} must document compact incremental retrieval`);
    assert.match(poll.description, /full|retained/i, `${pollName} must document full retained response retrieval`);
    assert.match(
      poll.inputSchema.properties.after_revision.description || "",
      /incremental|compact/i,
      `${pollName}.after_revision must describe compact incremental events`
    );
  }
});

test("runtime tool definitions bind routing tools and graceful session close", () => {
  const byName = new Map(TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));
  for (const name of ["agent_team_route", "agent_team_record_route_outcome"]) {
    assert.ok(byName.has(name), `${name} must exist in the runtime tool surface`);
  }
  for (const name of ["claude_close", "grok_close"]) {
    const tool = byName.get(name);
    assert.match(tool.description, /terminal/i);
    assert.match(tool.description, /awaiting_input/i);
    assert.match(tool.description, /graceful/i);
  }
  assert.deepEqual(byName.get("agent_team_health").inputSchema.properties.operation.enum, ["readonly", "worker"]);
});

test("MCP health permits only an exact native writer operation and forwards no caller proof", async () => {
  const calls = [];
  const provider = (name) => ({
    ...fakeProvider(name),
    health: async (options) => {
      calls.push({name, options});
      return {provider: name, healthy: false};
    }
  });
  const server = createMcpServer({
    claude: provider("claude-code"),
    grok: provider("grok-build"),
    buildInfo: {version: "0.5.0", commit: "test", digest: "a".repeat(64)}
  });
  for (const argumentsValue of [{operation: "worker"}, {native: true, operation: "admin"}]) {
    const response = await server.handle({jsonrpc: "2.0", id: 80, method: "tools/call", params: {
      name: "agent_team_health", arguments: argumentsValue
    }});
    assert.equal(response.result.isError, true);
  }
  assert.deepEqual(calls, []);

  await server.handle({jsonrpc: "2.0", id: 81, method: "tools/call", params: {
    name: "agent_team_health",
    arguments: {native: true, operation: "worker", claude_model: "claude-opus-5", grok_model: "grok-4.5"}
  }});
  assert.deepEqual(calls, [
    {name: "claude-code", options: {native: true, model: "claude-opus-5", operation: "worker"}},
    {name: "grok-build", options: {native: true, model: "grok-4.5", operation: "worker"}}
  ]);
});

test("MCP health reads check-only update status without running a check", async () => {
  const calls = [];
  const server = createMcpServer({
    claude: fakeProvider("claude-code"),
    grok: fakeProvider("grok-build"),
    buildInfo: {version: "0.5.0", commit: "test", digest: "a".repeat(64)},
    updates: {
      status: async () => {
        calls.push("status");
        return {"claude-code": null, "grok-build": null};
      },
      check: async () => assert.fail("health must not run update checks")
    }
  });

  const response = await server.handle({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: {name: "agent_team_health", arguments: {}}
  });
  const payload = JSON.parse(response.result.content[0].text);
  assert.deepEqual(calls, ["status"]);
  assert.equal(payload.updates.mode, "check_only");
  assert.equal(payload.updates.activation, "disabled");
  assert.deepEqual(payload.updates.providers, {"claude-code": null, "grok-build": null});
});

test("MCP records one bounded route outcome without starting or scheduling a provider", async () => {
  const calls = [];
  const routing = {
    resolve: async () => ({}),
    admit: async () => ({}),
    snapshot: async () => ({}),
    record: async (signal) => {
      calls.push(signal);
      return {recorded: true};
    }
  };
  const server = createMcpServer({
    claude: fakeProvider("claude-code"),
    grok: fakeProvider("grok-build"),
    routing,
    buildInfo: {version: "0.5.0", commit: "test", digest: "a".repeat(64)}
  });
  const listed = await server.handle({jsonrpc: "2.0", id: 30, method: "tools/list", params: {}});
  const tool = listed.result.tools.find(({name}) => name === "agent_team_record_route_outcome");
  assert.match(tool.description, /derived|bounded|does not start|does not schedule/i);

  const outcome = {
    route_decision_digest: "a".repeat(64),
    accepted: true,
    material: true,
    quality: 0.9,
    ttvr_ms: 250,
    cost_units: 2
  };
  const response = await server.handle({
    jsonrpc: "2.0",
    id: 31,
    method: "tools/call",
    params: {name: "agent_team_record_route_outcome", arguments: outcome}
  });

  assert.equal(response.result.isError ?? false, false);
  assert.deepEqual(calls, [{kind: "route_outcome", ...outcome}]);
});

test("MCP route outcome runtime rejects authority and content fields before recording", async () => {
  const calls = [];
  const routing = {
    resolve: async () => ({}),
    admit: async () => ({}),
    snapshot: async () => ({}),
    record: async (signal) => {
      calls.push(signal);
      return {recorded: true};
    }
  };
  const server = createMcpServer({
    claude: fakeProvider("claude-code"),
    grok: fakeProvider("grok-build"),
    routing,
    buildInfo: {version: "0.5.0", commit: "test", digest: "a".repeat(64)}
  });

  for (const extra of [{kind: "provider_availability"}, {prompt: "secret"}, {response: "secret"}]) {
    const response = await server.handle({
      jsonrpc: "2.0",
      id: 32,
      method: "tools/call",
      params: {name: "agent_team_record_route_outcome", arguments: {
        route_decision_digest: "a".repeat(64),
        accepted: true,
        material: true,
        ...extra
      }}
    });
    const payload = JSON.parse(response.result.content[0].text);
    assert.equal(response.result.isError, true);
    assert.equal(payload.error.code, "route_outcome_invalid");
  }
  assert.deepEqual(calls, []);
});

test("server-owned native health proof freezes exact model identity while candidates alone stay unverified", async () => {
  let now = Date.parse("2026-08-12T00:00:00.000Z");
  const suppliers = createServerOwnedRoutingSuppliers({
    clock: {now: () => now},
    env: {CODEX_AGENT_TEAM_CLAUDE_MODEL: "claude-alias", CODEX_AGENT_TEAM_GROK_MODEL: "grok-next"},
    grokModelsText: async () => "Available models:\n- grok-next\n- grok-later\n"
  });
  const adapters = createModelDiscoveryAdapters(suppliers.modelDiscovery);
  const candidate = await adapters["claude-code"].discover({invocation_id: "before"});
  assert.equal(candidate[0].status, "candidate");
  assert.equal(candidate[0].native_proof, false);

  assert.equal(suppliers.recordNativeHealth("claude-code", {
    provider: "claude-code",
    healthy: true,
    provider_version: "2.1.220",
    protocol: "claude-stream-json",
    health_evidence: {native_canary: "passed", proven_operations: ["readonly"]},
    native_canary: {attestation: {
      provider: "claude-code",
      provider_version: "2.1.220",
      model: "claude-exact-20260812",
      protocol: "claude-stream-json"
    }}
  }, {candidate: "claude-alias"}), true);
  const proven = await adapters["claude-code"].discover({invocation_id: "after"});
  assert.equal(proven[0].discovery_id, "claude-alias");
  assert.equal(proven[0].exact_model, "claude-exact-20260812");
  assert.equal(proven[0].provider_version, "2.1.220");
  assert.equal(proven[0].native_proof, true);

  now += 16 * 60_000;
  const stale = await adapters["claude-code"].discover({invocation_id: "stale"});
  assert.equal(stale[0].status, "candidate");
  assert.equal(stale[0].native_proof, false);

  const unconfigured = createServerOwnedRoutingSuppliers({
    clock: {now: () => now},
    env: {},
    grokModelsText: async () => "- grok-discovered-only\n"
  });
  assert.equal(unconfigured.recordNativeHealth("grok-build", {
    provider: "grok-build",
    healthy: true,
    provider_version: "1.2.3",
    protocol: "acp",
    health_evidence: {native_canary: "passed", proven_operations: ["readonly"]},
    native_canary: {attestation: {
      provider: "grok-build",
      provider_version: "1.2.3",
      model: "grok-discovered-only",
      protocol: "acp"
    }}
  }), false, "an unconfigured generic health call cannot manufacture a routing candidate");
  const unconfiguredModels = await createModelDiscoveryAdapters(unconfigured.modelDiscovery)["grok-build"]
    .discover({invocation_id: "unconfigured"});
  assert.equal(unconfiguredModels[0].status, "candidate");
  assert.equal(unconfiguredModels[0].native_proof, false);
});

test("server records writer capability only from an exact current-build provider proof", async () => {
  let now = Date.parse("2026-08-12T00:00:00.000Z");
  const buildInfo = {version: "0.5.0", commit: "build-commit", digest: "a".repeat(64)};
  const suppliers = createServerOwnedRoutingSuppliers({
    clock: {now: () => now},
    env: {CODEX_AGENT_TEAM_CLAUDE_MODEL: "claude-opus-5"}
  });
  const proofBody = {
    proof_version: 1,
    operation: "worker",
    provider: "claude-code",
    provider_version: "2.1.227",
    model: "claude-opus-5",
    protocol: "stream-json",
    plugin_version: buildInfo.version,
    build_commit: buildInfo.commit,
    facade_digest: buildInfo.digest,
    packet_digest: "1".repeat(64),
    base_sha: "2".repeat(40),
    worktree_identity_digest: "3".repeat(64),
    owned_paths: ["src/value.mjs"],
    owned_paths_digest: computeNativeWriterOwnedPathsDigest(),
    acceptance_digest: "5".repeat(64),
    final_result_digest: "6".repeat(64),
    deliberate_mcp_servers: ["repo"],
    same_session_turns: 2
  };
  const workerProof = {...proofBody, proof_digest: computeNativeWriterProofDigest(proofBody)};
  const health = {
    provider: "claude-code",
    healthy: true,
    provider_version: "2.1.227",
    protocol: "stream-json",
    health_evidence: {native_canary: "passed", continuation_canary: "passed", worker_canary: "passed", proven_operations: ["readonly", "worker"]},
    native_canary: {attestation: {
      provider: "claude-code",
      provider_version: "2.1.227",
      model: "claude-opus-5",
      protocol: "stream-json",
      plugin_version: buildInfo.version,
      build_commit: buildInfo.commit,
      facade_digest: buildInfo.digest
    }},
    writer_proof: workerProof
  };
  assert.equal(suppliers.recordNativeHealth("claude-code", health, {candidate: "claude-opus-5", buildInfo}), true);
  let [entry] = await createModelDiscoveryAdapters(suppliers.modelDiscovery)["claude-code"].discover({invocation_id: "writer-proof"});
  assert.deepEqual(entry.operations, ["readonly", "worker"]);
  assert.equal(entry.worker_proof.proof_digest, workerProof.proof_digest);
  assert.equal(entry.worker_proof.provider, entry.provider);
  assert.equal(entry.worker_proof.model, entry.exact_model);
  assert.equal(entry.worker_proof.provider_version, entry.provider_version);
  assert.match(entry.worker_proof.build_identity_digest, /^[0-9a-f]{64}$/);
  const originalWriterExpiry = entry.worker_proof.expires_at;

  for (const field of ["plugin_version", "build_commit", "facade_digest"]) {
    for (const mutation of ["missing", "drifted"]) {
      const invalidWriterClaim = structuredClone(health);
      if (mutation === "missing") delete invalidWriterClaim.native_canary.attestation[field];
      else invalidWriterClaim.native_canary.attestation[field] = field === "facade_digest" ? "b".repeat(64) : `different-${field}`;
      assert.equal(
        suppliers.recordNativeHealth("claude-code", invalidWriterClaim, {candidate: "claude-opus-5", buildInfo}),
        false,
        `${mutation} native attestation ${field} cannot authorize a writer claim`
      );
      [entry] = await createModelDiscoveryAdapters(suppliers.modelDiscovery)["claude-code"]
        .discover({invocation_id: `writer-build-${field}-${mutation}`});
      assert.equal(entry.native_proof, false);
      assert.equal(entry.worker_proof ?? null, null);
      assert.equal(suppliers.recordNativeHealth("claude-code", health, {candidate: "claude-opus-5", buildInfo}), true);
    }
  }

  const readonlyRefresh = {
    ...health,
    health_evidence: {native_canary: "passed", continuation_canary: "passed", worker_canary: "not_requested", proven_operations: ["readonly"]}
  };
  delete readonlyRefresh.writer_proof;
  now += 60_000;
  assert.equal(suppliers.recordNativeHealth("claude-code", readonlyRefresh, {candidate: "claude-opus-5", buildInfo}), true);
  [entry] = await createModelDiscoveryAdapters(suppliers.modelDiscovery)["claude-code"].discover({invocation_id: "readonly-refresh"});
  assert.deepEqual(entry.operations, ["readonly", "worker"], "same-identity readonly refresh preserves the still-fresh writer proof");
  assert.equal(entry.worker_proof.proof_digest, workerProof.proof_digest);
  assert.equal(entry.worker_proof.expires_at, originalWriterExpiry, "readonly refresh cannot extend writer proof expiry");

  for (const field of ["plugin_version", "build_commit", "facade_digest"]) {
    for (const mutation of ["missing", "drifted"]) {
      const invalidBuildRefresh = structuredClone(readonlyRefresh);
      if (mutation === "missing") delete invalidBuildRefresh.native_canary.attestation[field];
      else invalidBuildRefresh.native_canary.attestation[field] = field === "facade_digest" ? "b".repeat(64) : `different-${field}`;
      assert.equal(
        suppliers.recordNativeHealth("claude-code", invalidBuildRefresh, {candidate: "claude-opus-5", buildInfo}),
        true,
        `${mutation} native attestation ${field} may retain readonly proof only`
      );
      [entry] = await createModelDiscoveryAdapters(suppliers.modelDiscovery)["claude-code"]
        .discover({invocation_id: `readonly-build-${field}-${mutation}`});
      assert.deepEqual(entry.operations, ["readonly"]);
      assert.equal(entry.worker_proof, null, `${mutation} ${field} must revoke the previous writer proof`);
      assert.equal(suppliers.recordNativeHealth("claude-code", health, {candidate: "claude-opus-5", buildInfo}), true);
    }
  }

  for (const workerCanary of ["failed", "unexpected-state"]) {
    const nonPreservingRefresh = structuredClone(readonlyRefresh);
    nonPreservingRefresh.health_evidence.worker_canary = workerCanary;
    assert.equal(suppliers.recordNativeHealth("claude-code", nonPreservingRefresh, {candidate: "claude-opus-5", buildInfo}), true);
    [entry] = await createModelDiscoveryAdapters(suppliers.modelDiscovery)["claude-code"].discover({invocation_id: `writer-${workerCanary}`});
    assert.deepEqual(entry.operations, ["readonly"]);
    assert.equal(entry.worker_proof, null, `${workerCanary} must revoke the previous writer proof`);
    assert.equal(suppliers.recordNativeHealth("claude-code", health, {candidate: "claude-opus-5", buildInfo}), true);
  }

  const contradictoryRefresh = structuredClone(readonlyRefresh);
  contradictoryRefresh.writer_proof = workerProof;
  suppliers.recordNativeHealth("claude-code", contradictoryRefresh, {candidate: "claude-opus-5", buildInfo});
  [entry] = await createModelDiscoveryAdapters(suppliers.modelDiscovery)["claude-code"].discover({invocation_id: "writer-contradictory"});
  assert.equal(entry.worker_proof ?? null, null, "a proof attached to not_requested state must revoke prior writer capability");
  assert.equal(suppliers.recordNativeHealth("claude-code", health, {candidate: "claude-opus-5", buildInfo}), true);

  const driftedRefresh = structuredClone(readonlyRefresh);
  driftedRefresh.native_canary.attestation.model = "claude-opus-5-drift";
  assert.equal(suppliers.recordNativeHealth("claude-code", driftedRefresh, {candidate: "claude-opus-5", buildInfo}), true);
  [entry] = await createModelDiscoveryAdapters(suppliers.modelDiscovery)["claude-code"].discover({invocation_id: "identity-drift"});
  assert.deepEqual(entry.operations, ["readonly"]);
  assert.equal(entry.worker_proof, null, "an exact-model drift revokes the previous writer proof");

  assert.equal(suppliers.recordNativeHealth("claude-code", health, {candidate: "claude-opus-5", buildInfo}), true);
  [entry] = await createModelDiscoveryAdapters(suppliers.modelDiscovery)["claude-code"].discover({invocation_id: "writer-restored"});
  assert.deepEqual(entry.operations, ["readonly", "worker"]);
  const forged = {...health, writer_proof: {...workerProof, facade_digest: "b".repeat(64)}};
  assert.equal(suppliers.recordNativeHealth("claude-code", forged, {candidate: "claude-opus-5", buildInfo}), false);
  [entry] = await createModelDiscoveryAdapters(suppliers.modelDiscovery)["claude-code"].discover({invocation_id: "forged-clears"});
  assert.equal(entry.native_proof, false, "a failed fresh proof clears older mutable capability");

  assert.equal(suppliers.recordNativeHealth("claude-code", health, {candidate: "claude-opus-5", buildInfo}), true);
  now += 16 * 60_000;
  [entry] = await createModelDiscoveryAdapters(suppliers.modelDiscovery)["claude-code"].discover({invocation_id: "writer-stale"});
  assert.equal(entry.native_proof, false);
  assert.equal(entry.worker_proof ?? null, null);
});

test("MCP repo tools forward only typed inputs to the repository command runner", async () => {
  const calls = [];
  const server = createMcpServer({
    claude: fakeProvider("claude-code"),
    grok: fakeProvider("grok-build"),
    buildInfo: {version: "0.4.0", commit: "test", digest: "a".repeat(64)},
    repoCommands: {run: async (request) => {
      calls.push(request);
      return {operation: request.operation, status: "completed", cwd: request.cwd, exit_code: 0};
    }}
  });

  const response = await server.handle({
    jsonrpc: "2.0",
    id: 41,
    method: "tools/call",
    params: {name: "repo.search", arguments: {cwd: "/tmp/project", query: "needle", globs: ["*.mjs"], max_results: 20}}
  });
  const payload = JSON.parse(response.result.content[0].text);
  assert.equal(payload.status, "completed");
  assert.deepEqual(calls, [{operation: "repo.search", cwd: "/tmp/project", query: "needle", globs: ["*.mjs"], max_results: 20}]);
});

test("MCP validates a packet without dispatching a provider", async () => {
  let spawnCalls = 0;
  const claude = fakeProvider("claude-code");
  const grok = fakeProvider("grok-build");
  claude.spawn = async () => { spawnCalls += 1; };
  grok.spawn = async () => { spawnCalls += 1; };
  const server = createMcpServer({
    claude,
    grok,
    buildInfo: {version: "0.2.0", commit: "test", digest: "a".repeat(64)}
  });
  const invalid = packet("grok-build", "readonly");
  invalid.packet_version = 2;
  invalid.dispatch = {profile: "fast", max_wait_seconds: 30, review_of: null};
  invalid.forbidden_actions = ["commit"];
  invalid.budget.timeout_seconds = 9999;
  const response = await server.handle({
    jsonrpc: "2.0",
    id: 11,
    method: "tools/call",
    params: {name: "agent_team_validate_packet", arguments: {packet: invalid}}
  });
  const payload = JSON.parse(response.result.content[0].text);

  assert.equal(payload.valid, false);
  assert.deepEqual(payload.errors.map(({code}) => code), ["timeout_invalid", "forbidden_actions_incomplete", "dispatch_profile_conflict"]);
  assert.match(payload.packet_digest, /^[0-9a-f]{64}$/);
  assert.equal(Object.hasOwn(payload, "objective"), false);
  assert.equal(spawnCalls, 0);
});

test("MCP health exposes the frozen runtime capabilities", async () => {
  const server = createMcpServer({
    claude: fakeProvider("claude-code"),
    grok: fakeProvider("grok-build"),
    buildInfo: {version: "0.2.0", commit: "test", digest: "a".repeat(64)}
  });
  const response = await server.handle({
    jsonrpc: "2.0",
    id: 12,
    method: "tools/call",
    params: {name: "agent_team_health", arguments: {}}
  });
  const payload = JSON.parse(response.result.content[0].text);

  assert.deepEqual(payload.contract.packet_versions, [1, 2, 3]);
  assert.deepEqual(payload.contract.continuations, ["poll", "restart-with-handoff", "send"]);
  assert.equal(payload.contract.session_continuable, "conditional-collaborative-native-proof");
  assert.equal(payload.contract.provider_updates, "check-only-status-check-plan-activation-disabled");
  assert.deepEqual(payload.contract.routing, {
    decision_owner: "codex",
    external_provider_selection: "explicit",
    fallback: "forbidden",
    native_codex_candidates: "policy-only"
  });
  assert.deepEqual(payload.contract.required_forbidden_actions, ["commit", "merge", "push", "publish", "deploy", "credential changes"]);
});

test("MCP send tools describe turn-boundary continuation and expose the exact public string bound", async () => {
  const server = createMcpServer({
    claude: fakeProvider("claude-code"),
    grok: fakeProvider("grok-build"),
    buildInfo: {version: "0.5.0", commit: "test", digest: "a".repeat(64)}
  });
  const response = await server.handle({jsonrpc: "2.0", id: 120, method: "tools/list", params: {}});

  for (const name of ["claude_send", "grok_send"]) {
    const tool = response.result.tools.find((entry) => entry.name === name);
    assert.match(tool.description, /same|session|turn|boundary/i);
    assert.deepEqual(tool.inputSchema.properties.message, {
      type: "string",
      minLength: 1,
      maxLength: 16384
    });
  }
});

test("MCP rejects invalid follow-up bytes before dispatch and preserves an exact legal message", async () => {
  const calls = [];
  const claude = fakeProvider("claude-code");
  claude.send = async (request) => {
    calls.push(request);
    return {request_sha256: "a".repeat(64), request};
  };
  const server = createMcpServer({
    claude,
    grok: fakeProvider("grok-build"),
    buildInfo: {version: "0.5.0", commit: "test", digest: "a".repeat(64)}
  });
  const call = (id, message) => server.handle({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {name: "claude_send", arguments: {session_id: "session", message}}
  });

  for (const [index, message] of ["", "bad\u0000control", "é".repeat(8 * 1024 + 1)].entries()) {
    const response = await call(121 + index, message);
    assert.equal(response.result.isError, true);
  }
  assert.equal(calls.length, 0, "public validation fails before provider dispatch");

  const legal = "a".repeat(16 * 1024);
  const accepted = await call(124, legal);
  assert.equal(accepted.result.isError ?? false, false);
  assert.deepEqual(calls, [{session_id: "session", message: legal}]);
});

test("native MCP health preserves mixed provider continuation evidence independently", async () => {
  const claude = fakeProvider("claude-code");
  const grok = fakeProvider("grok-build");
  claude.health = async () => ({
    provider: "claude-code",
    healthy: true,
    capabilities: {continuations: ["poll", "restart-with-handoff", "send"]},
    health_evidence: {native_canary: "passed", continuation_canary: "passed"}
  });
  grok.health = async () => ({
    provider: "grok-build",
    healthy: true,
    capabilities: {continuations: ["poll", "restart-with-handoff"]},
    health_evidence: {native_canary: "passed", continuation_canary: "failed"}
  });
  const server = createMcpServer({
    claude,
    grok,
    buildInfo: {version: "0.5.0", commit: "test", digest: "a".repeat(64)}
  });
  const response = await server.handle({
    jsonrpc: "2.0",
    id: 125,
    method: "tools/call",
    params: {name: "agent_team_health", arguments: {native: true}}
  });
  const payload = JSON.parse(response.result.content[0].text);

  assert.deepEqual(payload.providers.claude.capabilities.continuations, ["poll", "restart-with-handoff", "send"]);
  assert.deepEqual(payload.providers.grok.capabilities.continuations, ["poll", "restart-with-handoff"]);
  assert.equal(payload.providers.claude.health_evidence.continuation_canary, "passed");
  assert.equal(payload.providers.grok.health_evidence.continuation_canary, "failed");
});

test("MCP health keeps the default probe cheap and forwards only explicit native opt-in", async () => {
  const calls = {claude: [], grok: []};
  const claude = fakeProvider("claude-code");
  const grok = fakeProvider("grok-build");
  claude.health = async (options) => { calls.claude.push(options); return {provider: "claude-code", healthy: true}; };
  grok.health = async (options) => { calls.grok.push(options); return {provider: "grok-build", healthy: true}; };
  const server = createMcpServer({
    claude,
    grok,
    buildInfo: {version: "0.2.0", commit: "test", digest: "a".repeat(64)}
  });
  const healthTool = (await server.handle({jsonrpc: "2.0", id: 13, method: "tools/list", params: {}}))
    .result.tools.find(({name}) => name === "agent_team_health");
  assert.deepEqual(healthTool.inputSchema.properties.native, {type: "boolean"});
  assert.equal(healthTool.inputSchema.properties.claude_model.type, "string");
  assert.equal(healthTool.inputSchema.properties.claude_model.minLength, 1);
  assert.match(
    healthTool.inputSchema.properties.claude_model.description,
    /native=true|native canary/i
  );

  await server.handle({
    jsonrpc: "2.0",
    id: 14,
    method: "tools/call",
    params: {name: "agent_team_health", arguments: {}}
  });
  await server.handle({
    jsonrpc: "2.0",
    id: 15,
    method: "tools/call",
    params: {name: "agent_team_health", arguments: {native: true}}
  });

  assert.deepEqual(calls, {
    claude: [undefined, {native: true}],
    grok: [undefined, {native: true}]
  });
});

test("MCP health accepts claude_model only with native=true and forwards it only to Claude", async () => {
  const calls = {claude: [], grok: []};
  const claude = fakeProvider("claude-code");
  const grok = fakeProvider("grok-build");
  claude.health = async (options) => { calls.claude.push(options); return {provider: "claude-code", healthy: true}; };
  grok.health = async (options) => { calls.grok.push(options); return {provider: "grok-build", healthy: true}; };
  const server = createMcpServer({
    claude,
    grok,
    buildInfo: {version: "0.2.2", commit: "test", digest: "a".repeat(64)}
  });

  const rejectedAbsentNative = await server.handle({
    jsonrpc: "2.0",
    id: 16,
    method: "tools/call",
    params: {name: "agent_team_health", arguments: {claude_model: "claude-exact-model"}}
  });
  const rejectedFalseNative = await server.handle({
    jsonrpc: "2.0",
    id: 17,
    method: "tools/call",
    params: {name: "agent_team_health", arguments: {native: false, claude_model: "claude-exact-model"}}
  });
  const rejectedEmpty = await server.handle({
    jsonrpc: "2.0",
    id: 18,
    method: "tools/call",
    params: {name: "agent_team_health", arguments: {native: true, claude_model: "   "}}
  });
  const accepted = await server.handle({
    jsonrpc: "2.0",
    id: 19,
    method: "tools/call",
    params: {name: "agent_team_health", arguments: {native: true, claude_model: "  claude-exact-model  "}}
  });

  const parseError = (response) => JSON.parse(response.result.content[0].text).error;
  assert.equal(rejectedAbsentNative.result.isError, true);
  assert.equal(parseError(rejectedAbsentNative).kind, "configuration");
  assert.match(parseError(rejectedAbsentNative).message, /claude_model|native/i);
  assert.equal(rejectedFalseNative.result.isError, true);
  assert.equal(parseError(rejectedFalseNative).kind, "configuration");
  assert.equal(rejectedEmpty.result.isError, true);
  assert.equal(parseError(rejectedEmpty).kind, "configuration");
  assert.equal(accepted.result.isError ?? false, false);
  assert.deepEqual(calls, {
    claude: [{native: true, model: "claude-exact-model"}],
    grok: [{native: true}]
  });
});

test("MCP health accepts an exact grok_model canary and publishes only its successful server-owned proof", async () => {
  const calls = [];
  const suppliers = createServerOwnedRoutingSuppliers({
    clock: {now: () => Date.parse("2026-08-12T00:00:00.000Z")},
    env: {},
    grokModelsText: async () => "- grok-tier-frontier\n"
  });
  const grok = fakeProvider("grok-build");
  grok.health = async (options) => {
    calls.push(options);
    return {
      provider: "grok-build",
      healthy: true,
      provider_version: "1.2.3",
      protocol: "acp-v1",
      health_evidence: {native_canary: "passed", proven_operations: ["readonly", "x-search"]},
      native_canary: {attestation: {
        provider: "grok-build",
        provider_version: "1.2.3",
        model: options.model,
        protocol: "acp-v1"
      }}
    };
  };
  const server = createMcpServer({
    claude: fakeProvider("claude-code"),
    grok,
    routingEvidence: suppliers,
    buildInfo: {version: "0.5.0", commit: "test", digest: "a".repeat(64)}
  });

  const rejected = await server.handle({
    jsonrpc: "2.0",
    id: 20,
    method: "tools/call",
    params: {name: "agent_team_health", arguments: {grok_model: "grok-tier-frontier"}}
  });
  const accepted = await server.handle({
    jsonrpc: "2.0",
    id: 21,
    method: "tools/call",
    params: {name: "agent_team_health", arguments: {native: true, grok_model: " grok-tier-frontier "}}
  });
  const adapters = createModelDiscoveryAdapters(suppliers.modelDiscovery);
  const discovered = await adapters["grok-build"].discover({invocation_id: "grok-proof"});

  assert.equal(rejected.result.isError, true);
  assert.equal(accepted.result.isError ?? false, false);
  assert.deepEqual(calls, [{native: true, model: "grok-tier-frontier"}]);
  assert.equal(discovered[0].exact_model, "grok-tier-frontier");
  assert.equal(discovered[0].provider_version, "1.2.3");
  assert.equal(discovered[0].native_proof, true);
});

test("MCP bounds oversized provider values as valid JSON", async () => {
  const grok = fakeProvider("grok-build");
  grok.poll = async () => ({session_id: "large", response: "x".repeat(256 * 1024)});
  const server = createMcpServer({
    claude: fakeProvider("claude-code"),
    grok,
    buildInfo: {version: "0.2.0", commit: "test", digest: "a".repeat(64)}
  });
  const response = await server.handle({
    jsonrpc: "2.0",
    id: 13,
    method: "tools/call",
    params: {name: "grok_poll", arguments: {session_id: "large"}}
  });
  const text = response.result.content[0].text;
  const payload = JSON.parse(text);

  assert.ok(Buffer.byteLength(text) <= 128 * 1024);
  assert.equal(payload.truncated, true);
  assert.match(payload.sha256, /^[0-9a-f]{64}$/);
});

test("a maximum legal collaborative snapshot round-trips through the MCP wrapper intact", async () => {
  const grok = fakeProvider("grok-build");
  const responseText = "x".repeat(64 * 1024);
  const eventText = "e".repeat(64 * 1024);
  const snapshot = {
    session_id: "maximum",
    status: "running",
    revision: 99,
    terminal: false,
    continuable: true,
    response: responseText,
    response_summary: {
      total_bytes: 64 * 1024,
      returned_bytes: 64 * 1024,
      truncated: false,
      sha256: "a".repeat(64)
    },
    turn: {
      index: 1,
      state: "awaiting_input",
      request_sha256: "b".repeat(64),
      response_sha256: "a".repeat(64),
      stop_reason: "end_turn",
      turns_remaining: 11
    },
    reset_required: true,
    events: [{revision: 99, kind: "turn_output", payload: {index: 1, text: eventText}}]
  };
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot, null, 2)) > 128 * 1024, "fixture must exercise the real MCP overflow path");
  grok.poll = async () => snapshot;
  const server = createMcpServer({
    claude: fakeProvider("claude-code"),
    grok,
    buildInfo: {version: "0.5.0", commit: "test", digest: "a".repeat(64)}
  });
  const response = await server.handle({
    jsonrpc: "2.0",
    id: 126,
    method: "tools/call",
    params: {name: "grok_poll", arguments: {session_id: "maximum"}}
  });
  const publicText = response.result.content[0].text;
  const payload = JSON.parse(publicText);

  assert.ok(Buffer.byteLength(publicText) < 128 * 1024);
  assert.equal(payload.truncated ?? false, false);
  assert.equal(payload.response, responseText);
  assert.equal(payload.session_id, "maximum");
  assert.equal(payload.revision, 99);
  assert.equal(payload.status, "running");
  assert.equal(payload.turn.state, "awaiting_input");
  assert.equal(payload.turn.request_sha256, "b".repeat(64));
  assert.equal(payload.turn.response_sha256, "a".repeat(64));
  assert.equal(payload.events.length, 0);
  assert.equal(payload.events_summary.truncated, true);
  assert.equal(payload.events_summary.observed_count, 1);
  assert.match(payload.events_summary.sha256, /^[0-9a-f]{64}$/);
});

test("MCP routes typed operations without changing provider identity", async () => {
  const server = createMcpServer({
    claude: fakeProvider("claude-code"),
    grok: fakeProvider("grok-build"),
    buildInfo: {version: "0.1.0", commit: "test", digest: "a".repeat(64)}
  });
  const response = await server.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {name: "grok_challenge", arguments: {packet: packet("grok-build", "challenge")}}
  });
  const payload = JSON.parse(response.result.content[0].text);
  assert.equal(payload.provider, "grok-build");
  assert.equal(payload.request.operation, "challenge");
  assert.equal(payload.request.packet.objective, "Challenge this design");
  assert.equal(payload.request.packet.environment.provider, "grok-build");
});

test("MCP exposes and forwards reserve override evidence for spawn and send requests", async () => {
  const claude = fakeProvider("claude-code");
  const server = createMcpServer({
    claude,
    grok: fakeProvider("grok-build"),
    buildInfo: {version: "0.1.0", commit: "test", digest: "a".repeat(64)}
  });
  const listed = await server.handle({jsonrpc: "2.0", id: 20, method: "tools/list", params: {}});
  for (const name of ["claude_spawn_readonly", "claude_send"]) {
    const properties = listed.result.tools.find((tool) => tool.name === name).inputSchema.properties;
    assert.ok(properties.quota_reserve_override, `${name} exposes current override evidence`);
    assert.equal(properties.quota_reserve_override.required.includes("override_id"), true);
  }
  const quotaReserveOverride = {
    provider: "claude-code",
    bucket: "weekly",
    invocation_id: "invoke-mcp",
    override_id: "override-mcp"
  };
  const spawned = await server.handle({
    jsonrpc: "2.0",
    id: 21,
    method: "tools/call",
    params: {name: "claude_spawn_readonly", arguments: {
      packet: packet("claude-code", "readonly"),
      quota_reserve_override: quotaReserveOverride
    }}
  });
  const sent = await server.handle({
    jsonrpc: "2.0",
    id: 22,
    method: "tools/call",
    params: {name: "claude_send", arguments: {
      session_id: "session-mcp",
      message: "next",
      quota_reserve_override: {...quotaReserveOverride, override_id: "override-send"}
    }}
  });

  assert.deepEqual(JSON.parse(spawned.result.content[0].text).request.quotaReserveOverride, quotaReserveOverride);
  assert.equal(JSON.parse(sent.result.content[0].text).request.quotaReserveOverride.override_id, "override-send");
});

test("MCP exposes every Claude read-only operation with its exact frozen packet", async () => {
  const claude = fakeProvider("claude-code");
  const spawned = [];
  claude.spawn = async (request) => {
    spawned.push(request);
    return {provider: "claude-code", action: "spawn", request};
  };
  const server = createMcpServer({
    claude,
    grok: fakeProvider("grok-build"),
    buildInfo: {version: "0.1.0", commit: "test", digest: "a".repeat(64)}
  });

  for (const operation of ["ask", "review", "challenge"]) {
    const frozenPacket = packet("claude-code", operation);
    const response = await server.handle({
      jsonrpc: "2.0",
      id: `claude-${operation}`,
      method: "tools/call",
      params: {name: `claude_${operation}`, arguments: {packet: frozenPacket}}
    });
    const payload = JSON.parse(response.result.content[0].text);

    assert.equal(response.result.isError ?? false, false);
    assert.equal(payload.provider, "claude-code");
    assert.equal(payload.request.operation, operation);
    assert.deepEqual(payload.request.packet, frozenPacket);
    assert.deepEqual(payload.request.packet.environment, {
      provider: "claude-code",
      model: "exact-model",
      operation,
      bootstrap_commands: [],
      network_required: true
    });
  }

  for (const [provider, operation] of [["grok-build", "ask"], ["claude-code", "review"]]) {
    const response = await server.handle({
      jsonrpc: "2.0",
      id: `reject-${provider}-${operation}`,
      method: "tools/call",
      params: {name: "claude_ask", arguments: {packet: packet(provider, operation)}}
    });
    assert.equal(response.result.isError, true);
  }
  assert.equal(spawned.length, 3, "provider and operation mismatches must fail before Claude spawn");
});

test("MCP shutdown closes both retained provider runtimes exactly once", async () => {
  const calls = [];
  const server = createMcpServer({
    claude: closableProvider("claude-code", calls),
    grok: closableProvider("grok-build", calls),
    buildInfo: {version: "0.1.0", commit: "test", digest: "a".repeat(64)}
  });

  await Promise.all([server.close(), server.close()]);

  assert.deepEqual(calls, [
    {provider: "claude-code", request: null},
    {provider: "grok-build", request: null}
  ]);
});

test("stdio drains in-flight requests before EOF closes providers", async () => {
  const calls = [];
  const server = createMcpServer({
    claude: closableProvider("claude-code", calls),
    grok: closableProvider("grok-build", calls),
    buildInfo: {version: "0.1.0", commit: "release", digest: "a".repeat(64)}
  });
  const input = new PassThrough();
  const output = new PassThrough();
  let bytes = "";
  output.setEncoding("utf8");
  output.on("data", (chunk) => { bytes += chunk; });
  const completed = serveStdio({server, input, output, signalSource: new EventEmitter()});

  input.end([
    JSON.stringify({jsonrpc: "2.0", id: 1, method: "initialize", params: {}}),
    JSON.stringify({jsonrpc: "2.0", id: 2, method: "tools/call", params: {name: "agent_team_health", arguments: {}}}),
    ""
  ].join("\n"));
  await completed;

  const responses = bytes.trim().split("\n").map(JSON.parse).sort((left, right) => left.id - right.id);
  assert.deepEqual(responses.map((response) => response.id), [1, 2]);
  assert.equal(responses[0].result.serverInfo.build.commit, "release");
  assert.equal(JSON.parse(responses[1].result.content[0].text).providers.grok.healthy, true);
  assert.deepEqual(calls, [
    {provider: "claude-code", request: null},
    {provider: "grok-build", request: null}
  ]);
});

test("MCP entrypoint runs when invoked through a filesystem symlink", {skip: process.platform === "win32"}, async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), "codex-agent-team-entrypoint-"));
  t.after(() => rm(fixture, {recursive: true, force: true}));
  const entrypoint = join(fixture, "server.mjs");
  await symlink(fileURLToPath(new URL("../../src/mcp/server.mjs", import.meta.url)), entrypoint);

  const completed = spawnSync(process.execPath, [entrypoint], {
    input: `${JSON.stringify({jsonrpc: "2.0", id: 1, method: "initialize", params: {}})}\n`,
    encoding: "utf8",
    timeout: 5_000
  });

  assert.equal(completed.status, 0, completed.stderr);
  assert.equal(JSON.parse(completed.stdout).id, 1);
});

test("MCP returns sanitized typed errors", async () => {
  const grok = fakeProvider("grok-build");
  grok.spawn = async () => {
    const error = new Error("Authorization: secret-value");
    error.kind = "protocol";
    error.code = -32602;
    error.method = "session/new";
    throw error;
  };
  const server = createMcpServer({
    claude: fakeProvider("claude-code"),
    grok,
    buildInfo: {version: "0.1.0", commit: "test", digest: "a".repeat(64)}
  });
  const response = await server.handle({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {name: "grok_spawn_readonly", arguments: {packet: packet("grok-build", "readonly")}}
  });
  assert.equal(response.result.isError, true);
  const payload = JSON.parse(response.result.content[0].text);
  assert.equal(payload.error.kind, "protocol");
  assert.equal(payload.error.code, -32602);
  assert.equal(payload.error.method, "session/new");
  assert.doesNotMatch(JSON.stringify(payload), /secret-value/);
});

test("MCP preserves the Claude typed error contract without exposing raw payloads", async () => {
  const claude = fakeProvider("claude-code");
  claude.spawn = async () => {
    const error = new Error("The native session failed.");
    error.class = "authentication";
    error.payload = {
      class: "authentication",
      provider: "claude-code",
      operation: "readonly",
      method: "spawn",
      provider_error_code: "login_required",
      safe_parameter_keys: ["packet.environment.model"],
      remediation: "Authenticate the official Claude Code CLI.",
      message: "The native session failed."
    };
    throw error;
  };
  const server = createMcpServer({
    claude,
    grok: fakeProvider("grok-build"),
    buildInfo: {version: "0.1.0", commit: "test", digest: "a".repeat(64)}
  });
  const response = await server.handle({
    jsonrpc: "2.0",
    id: 31,
    method: "tools/call",
    params: {name: "claude_spawn_readonly", arguments: {packet: packet("claude-code", "readonly")}}
  });
  const payload = JSON.parse(response.result.content[0].text);
  assert.equal(payload.error.kind, "authentication");
  assert.equal(payload.error.code, "login_required");
  assert.equal(payload.error.method, "spawn");
  assert.deepEqual(payload.error.parameter_keys, ["packet.environment.model"]);
});

test("MCP rejects route, provider, and packet-operation mismatches before dispatch", async () => {
  let spawnCalls = 0;
  const grok = fakeProvider("grok-build");
  grok.spawn = async () => { spawnCalls += 1; };
  const server = createMcpServer({
    claude: fakeProvider("claude-code"),
    grok,
    buildInfo: {version: "0.1.0", commit: "test", digest: "a".repeat(64)}
  });
  const wrongProvider = packet("claude-code", "readonly");
  const response = await server.handle({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {name: "grok_spawn_readonly", arguments: {packet: wrongProvider}}
  });
  assert.equal(response.result.isError, true);
  assert.equal(spawnCalls, 0);
  assert.match(response.result.content[0].text, /provider/i);
});
