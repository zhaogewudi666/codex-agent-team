import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {EventEmitter} from "node:events";
import {mkdir, mkdtemp, realpath, rm, symlink} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {PassThrough} from "node:stream";
import test from "node:test";

import {AcpTransport, createGrokProvider} from "../../src/providers/grok/index.mjs";

const buildInfo = {
  version: "0.1.0",
  commit: "a".repeat(40),
  digest: "b".repeat(64)
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return {promise, resolve, reject};
}

function fakeTransportFactory({prompt = deferred(), responseOnPrompt = null} = {}) {
  const calls = [];
  let updateHandler = () => {};
  const transport = {
    providerVersion: "1.2.3",
    async start(options) {
      calls.push(["start", options]);
    },
    async request(method, params) {
      calls.push([method, params]);
      if (method === "initialize") return {authMethods: [{id: "cached_token"}]};
      if (method === "authenticate") return {};
      if (method === "session/new") return {sessionId: "native-session"};
      if (method === "session/prompt") {
        if (responseOnPrompt) updateHandler({sessionUpdate: "agent_message_chunk", content: {text: responseOnPrompt}});
        return prompt.promise;
      }
      throw new Error(`unexpected method: ${method}`);
    },
    notify(method, params) {
      calls.push([method, params]);
    },
    onUpdate(handler) {
      updateHandler = handler;
    },
    async close() {
      calls.push(["close"]);
    }
  };
  return {
    calls,
    prompt,
    transport,
    emit(update) {
      updateHandler(update);
    }
  };
}

async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), "agent-team-grok-"));
  return {cwd, cleanup: () => rm(cwd, {recursive: true, force: true})};
}

function createProvider(fake, overrides = {}) {
  return createGrokProvider({
    buildInfo,
    binary: "/opt/grok/bin/grok",
    model: "grok-4.5",
    createTransport: () => fake.transport,
    probeBinary: async () => ({version: "1.2.3"}),
    verifyLinkedWorktree: async () => true,
    collectChangedPaths: async () => [],
    randomId: () => "public-session",
    env: {PATH: "/usr/bin", HOME: "/tmp", GROK_MCP_CONFIG: "/private/mcp.json", GROK_MODEL: "wrong-model"},
    ...overrides
  });
}

function observerDouble({outside = false, calls = []} = {}) {
  return () => ({
    async captureBaseline() {
      calls.push("baseline");
      return {observed_paths: 0, stats: {hashed_files: 0, hashed_bytes: 0, observation_ms: 1}};
    },
    async captureFinal() {
      calls.push("final");
      return {
        changed_paths: outside ? ["src/a.mjs", "src/foreign.mjs"] : ["src/a.mjs"],
        owned_changes: ["src/a.mjs"],
        outside_owned_changes: outside ? ["src/foreign.mjs"] : [],
        records: [],
        remaining_risks: [],
        stats: {hashed_files: 1, hashed_bytes: 9, observation_ms: 2}
      };
    }
  });
}

const grokPacket = (cwd, operation = "readonly") => ({
  packet_version: 1,
  task_id: `grok-${operation}`,
  task_level: "L2",
  mode: operation === "worker" ? "EXECUTE" : "SOLVE",
  objective: "Inspect through the frozen packet",
  non_goals: ["Do not alter integration state."],
  repository: {cwd, worktree: operation === "worker" ? cwd : null, base_ref: "main", base_sha: "a".repeat(40)},
  ownership: {
    owned_paths: operation === "worker" ? ["src/a.mjs"] : [],
    frozen_paths: ["schemas"],
    forbidden_paths: [".git", "node_modules"],
    core_seams: ["src/providers/grok"]
  },
  interfaces: {summary: "Grok provider adapter", digest: "b".repeat(64)},
  worker_grants: {
    allow_read: true,
    allow_file_edits: operation === "worker",
    allow_local_commit: false,
    allow_merge: false,
    allow_push: false,
    allow_publish: false,
    allow_deploy: false
  },
  environment: {
    provider: "grok-build",
    model: "grok-4.5",
    operation,
    bootstrap_commands: [],
    network_required: false
  },
  budget: {timeout_seconds: 60, continuation: "poll"},
  acceptance: {
    commands: ["node --test tests/grok/provider.test.mjs"],
    expected_behavior: ["The provider honours the frozen adapter contract."],
    diff_constraints: ["Only owned paths may change."]
  },
  forbidden_actions: ["commit", "merge", "push", "publish", "deploy", "credential changes"],
  output: {required_statuses: ["DONE", "NEEDS_CONTEXT", "REJECTED", "ABORTED"], require_verification_evidence: true}
});

function grokPacketV2(cwd, {operation = "readonly", profile = "fast", maxWaitSeconds = 30} = {}) {
  const packet = grokPacket(cwd, operation);
  packet.packet_version = 2;
  packet.dispatch = {profile, max_wait_seconds: maxWaitSeconds, review_of: null};
  return packet;
}

test("factory exposes only the frozen asynchronous adapter surface", () => {
  const provider = createProvider(fakeTransportFactory());
  assert.deepEqual(Object.keys(provider).sort(), ["cancel", "close", "health", "list", "poll", "send", "spawn"].sort());
  for (const method of Object.values(provider)) assert.equal(method.constructor.name, "AsyncFunction");
});

test("health attests the exact Grok build and zero inherited MCP servers", async () => {
  const provider = createProvider(fakeTransportFactory());
  assert.deepEqual(await provider.health(), {
    healthy: true,
    provider: "grok-build",
    provider_version: "1.2.3",
    model: "grok-4.5",
    protocol: "acp",
    inherited_mcp_count: 0,
    candidate_kind: "external-provider",
    capabilities: {
      operations: ["readonly", "worker", "ask", "review", "challenge", "x-search"],
      model_policy: "packet-exact"
    },
    health_evidence: {
      cli_probe: "passed",
      native_canary: "not_requested",
      proven_operations: []
    }
  });
});

test("native health performs a bounded ACP canary with the same exact identity", async () => {
  const fake = fakeTransportFactory({responseOnPrompt: "CODEX_AGENT_TEAM_GROK_OK"});
  fake.prompt.resolve({stopReason: "end_turn"});
  const provider = createProvider(fake, {nativeCanaryCwd: process.cwd(), nativeTimeoutSeconds: 30});
  const health = await provider.health({native: true});
  assert.equal(health.healthy, true);
  assert.equal(health.native_canary.status, "completed");
  assert.equal(health.native_canary.attestation.provider, "grok-build");
  assert.equal(health.native_canary.attestation.model, "grok-4.5");
  assert.equal(health.native_canary.attestation.inherited_mcp_count, 0);
  assert.deepEqual(health.health_evidence, {
    cli_probe: "passed",
    native_canary: "passed",
    proven_operations: ["readonly"]
  });
  assert.deepEqual(await provider.list(), {sessions: []});
});

test("readonly spawn uses official ACP stdio, an explicit model, and empty MCP inheritance", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  delete fake.transport.providerVersion;
  const provider = createProvider(fake);
  const canonicalCwd = await realpath(cwd);

  const started = await provider.spawn({operation: "readonly", task: "Inspect only", cwd, model: "grok-4.5"});
  assert.equal(started.status, "running");
  assert.equal(started.terminal, false);
  assert.equal(started.continuable, false);
  assert.deepEqual(fake.calls[0], ["start", {
    binary: "/opt/grok/bin/grok",
    args: ["--no-auto-update", "--sandbox", "read-only", "agent", "--model", "grok-4.5", "--no-leader", "stdio"],
    cwd: canonicalCwd,
    env: {PATH: "/usr/bin", HOME: "/tmp"}
  }]);
  const sessionNew = fake.calls.find(([method]) => method === "session/new");
  assert.deepEqual(sessionNew[1].mcpServers, []);
  assert.equal(sessionNew[1].cwd, canonicalCwd);

  fake.emit({sessionUpdate: "agent_message_chunk", content: {text: "verified"}});
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));
  const completed = await provider.poll({session_id: "public-session"});
  assert.equal(completed.status, "completed");
  assert.equal(completed.terminal, true);
  assert.equal(completed.continuable, false);
  assert.equal(completed.response, "verified");
  assert.equal(completed.attestation.inherited_mcp_count, 0);
  assert.equal(completed.attestation.provider_version, "1.2.3");
  assert.equal(completed.attestation.model, "grok-4.5");
  assert.equal(completed.attestation.protocol, "acp");
});

test("worker spawn requires confirmed linked-worktree ownership and selects workspace sandbox", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  let verified = null;
  const provider = createProvider(fake, {verifyLinkedWorktree: async (path) => { verified = path; return true; }});
  const canonicalCwd = await realpath(cwd);

  await assert.rejects(
    provider.spawn({operation: "worker", task: "Edit", cwd, worktree: cwd, owned_paths: ["src/a.mjs"], model: "grok-4.5"}),
    (error) => error.kind === "permission"
  );
  await provider.spawn({
    operation: "worker",
    task: "Edit",
    cwd,
    worktree: cwd,
    owned_paths: ["src/a.mjs"],
    confirm_write_scope: true,
    model: "grok-4.5"
  });
  assert.equal(verified, canonicalCwd);
  assert.equal(fake.calls[0][1].args[2], "workspace");
  const sessionNew = fake.calls.find(([method]) => method === "session/new");
  assert.match(sessionNew[1]._meta.rules, /native subagents/i);
  assert.doesNotMatch(sessionNew[1]._meta.rules, /do not spawn another agent/i);
});

test("worker spawn requires the frozen packet to grant file edits", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  const packet = grokPacket(cwd, "worker");
  packet.worker_grants = {
    allow_read: true,
    allow_file_edits: false,
    allow_local_commit: false,
    allow_merge: false,
    allow_push: false,
    allow_publish: false,
    allow_deploy: false
  };
  await assert.rejects(provider.spawn({packet, operation: "worker", confirm_write_scope: true}), (error) => error.kind === "permission");
  assert.equal(fake.calls.length, 0);
});

test("worker results fail closed when changed paths exceed the frozen ownership set", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake, {collectChangedPaths: async () => ["src/a.mjs", "src/foreign.mjs"]});

  await provider.spawn({
    operation: "worker",
    task: "Edit",
    cwd,
    worktree: cwd,
    owned_paths: ["src/a.mjs"],
    confirm_write_scope: true,
    model: "grok-4.5"
  });
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  const completed = await provider.poll({session_id: "public-session"});
  assert.equal(completed.status, "failed");
  assert.equal(completed.error.kind, "path_boundary");
  assert.deepEqual(completed.changed_paths, ["src/a.mjs", "src/foreign.mjs"]);
});

test("worker results fail closed when Git cannot enumerate changed paths", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake, {collectChangedPaths: async () => { throw new Error("git status failed"); }});
  await provider.spawn({
    operation: "worker",
    task: "Edit",
    cwd,
    worktree: cwd,
    owned_paths: ["src/a.mjs"],
    confirm_write_scope: true,
    model: "grok-4.5"
  });
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));
  const completed = await provider.poll({session_id: "public-session"});
  assert.equal(completed.status, "failed");
  assert.equal(completed.error.kind, "provider");
  assert.equal(completed.error.method, "git/status");
});

test("cancelling a worker still observes its changed paths", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake, {collectChangedPaths: async () => ["src/a.mjs"]});
  await provider.spawn({
    operation: "worker",
    task: "Edit",
    cwd,
    worktree: cwd,
    owned_paths: ["src/a.mjs"],
    confirm_write_scope: true,
    model: "grok-4.5"
  });
  const cancelled = await provider.cancel({session_id: "public-session"});
  assert.equal(cancelled.status, "cancelled");
  assert.deepEqual(cancelled.changed_paths, ["src/a.mjs"]);
});

test("provider and model mismatches are hard failures with no fallback", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const provider = createProvider(fakeTransportFactory());
  await assert.rejects(
    provider.spawn({operation: "readonly", task: "Inspect", cwd, model: "different-model"}),
    (error) => error.kind === "configuration" && error.parameterKeys.includes("model")
  );
  await assert.rejects(
    provider.spawn({operation: "readonly", task: "Inspect", cwd, model: "grok-4.5", provider: "claude-code"}),
    (error) => error.kind === "configuration" && error.parameterKeys.includes("provider")
  );
  await assert.rejects(
    provider.spawn({operation: "readonly", task: "Inspect", cwd}),
    (error) => error.kind === "configuration" && error.parameterKeys.includes("model")
  );
});

test("terminal sessions reject send, cancel is idempotent, and close removes state", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  await provider.spawn({operation: "readonly", task: "Inspect", cwd, model: "grok-4.5"});
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  await assert.rejects(provider.send({session_id: "public-session", message: "again"}), (error) => error.kind === "capability");
  assert.equal((await provider.cancel({session_id: "public-session"})).status, "completed");
  assert.equal((await provider.cancel({session_id: "public-session"})).status, "completed");
  const closed = await provider.close({session_id: "public-session"});
  assert.equal(closed.status, "closed");
  assert.deepEqual(await provider.list(), {sessions: []});
});

test("late Grok output after cancellation and release is ignored", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  await provider.spawn({operation: "readonly", task: "Inspect", cwd, model: "grok-4.5"});
  const cancelled = await provider.cancel({session_id: "public-session"});
  const lateChunk = "late".repeat(1024);

  let cancelDeliveryError = null;
  try {
    fake.emit({sessionUpdate: "agent_message_chunk", content: {text: lateChunk}});
  } catch (error) {
    cancelDeliveryError = error;
  }
  const afterCancel = await provider.poll({
    session_id: "public-session",
    after_revision: cancelled.revision,
    wait_seconds: 0
  });
  await provider.close({session_id: "public-session"});
  let releaseDeliveryError = null;
  try {
    fake.emit({sessionUpdate: "agent_message_chunk", content: {text: lateChunk}});
  } catch (error) {
    releaseDeliveryError = error;
  }

  assert.equal(cancelDeliveryError, null);
  assert.equal(afterCancel.poll_outcome, "not_modified");
  assert.deepEqual(afterCancel.events, []);
  assert.equal(releaseDeliveryError, null);
});

test("ACP failures become sanitized typed public errors", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  fake.transport.request = async (method, params) => {
    fake.calls.push([method, params]);
    if (method === "initialize") {
      const error = new Error("authorization: secret-token cookie=private");
      error.code = -32001;
      error.method = method;
      throw error;
    }
  };
  const provider = createProvider(fake);
  await assert.rejects(
    provider.spawn({operation: "readonly", task: "Inspect", cwd, model: "grok-4.5"}),
    (error) => error.kind === "protocol"
      && error.code === -32001
      && error.method === "initialize"
      && !error.message.includes("secret-token")
      && !error.message.includes("private")
  );
});

test("permission activity is explicit and cancellation notifies ACP exactly once", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  await provider.spawn({operation: "readonly", task: "Inspect", cwd, model: "grok-4.5"});
  fake.emit({sessionUpdate: "waiting_permission"});
  assert.equal((await provider.poll({session_id: "public-session"})).status, "waiting_permission");
  assert.equal((await provider.cancel({session_id: "public-session"})).status, "cancelled");
  assert.equal((await provider.cancel({session_id: "public-session"})).status, "cancelled");
  assert.equal(fake.calls.filter(([method]) => method === "session/cancel").length, 1);
});

test("x-search deterministically decodes timestamps from public status IDs", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  const expectedTimestamp = "2026-08-01T00:00:00.000Z";
  const statusId = (BigInt(Date.parse(expectedTimestamp) - 1288834974657) << 22n).toString();
  await provider.spawn({operation: "x-search", task: "Search X", cwd, model: "grok-4.5"});
  fake.emit({sessionUpdate: "agent_message_chunk", content: {text: `https://x.com/example/status/${statusId}`}});
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));
  const completed = await provider.poll({session_id: "public-session"});
  assert.deepEqual(completed.verification_evidence.find((entry) => entry.kind === "x-status-timestamp"), {
    kind: "x-status-timestamp",
    status_id: statusId,
    timestamp_utc: expectedTimestamp
  });
});

test("provider-wide close cancels live children and removes retained state", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  await provider.spawn({operation: "readonly", task: "Inspect", cwd, model: "grok-4.5"});
  assert.deepEqual(await provider.close(), {closed: true});
  assert.deepEqual(await provider.list(), {sessions: []});
  assert.equal(fake.calls.filter(([method]) => method === "session/cancel").length, 1);
  assert.equal(fake.calls.filter(([method]) => method === "close").length, 1);
});

test("provider-wide close still finalizes worker observation", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const calls = [];
  const fake = fakeTransportFactory();
  const provider = createProvider(fake, {worktreeObserverFactory: observerDouble({calls})});
  await provider.spawn({packet: grokPacket(cwd, "worker"), operation: "worker", confirm_write_scope: true});

  await provider.close();

  assert.deepEqual(calls, ["baseline", "final"]);
});

test("spawn consumes the frozen packet without inventing provider or model defaults", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  const started = await provider.spawn({packet: grokPacket(cwd), operation: "readonly"});
  assert.equal(started.attestation.provider, "grok-build");
  assert.equal(started.attestation.model, "grok-4.5");
  assert.equal(started.attestation.operation, "readonly");
  assert.match(fake.calls.find(([method]) => method === "session/prompt")[1].prompt[0].text, /frozen packet/);
});

test("packet validation fails before probing or starting Grok", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  let probes = 0;
  const provider = createProvider(fake, {probeBinary: async () => { probes += 1; return {version: "1.2.3"}; }});
  const packet = grokPacket(cwd);
  packet.forbidden_actions = ["commit"];

  await assert.rejects(
    provider.spawn({packet, operation: "readonly"}),
    (error) => error.kind === "configuration" && error.code === "packet_invalid"
  );
  assert.equal(probes, 0);
  assert.deepEqual(fake.calls, []);
});

test("revision poll wakes on ACP updates and avoids repeated accumulated output", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  const started = await provider.spawn({packet: grokPacket(cwd), operation: "readonly"});
  assert.equal(Number.isInteger(started.revision), true);
  assert.equal(started.provider_status, "running");
  assert.equal(started.intake_status, "not_applicable");
  assert.equal(started.accepted, false);

  const waiting = provider.poll({session_id: started.session_id, after_revision: started.revision, wait_seconds: 1});
  fake.emit({sessionUpdate: "agent_message_chunk", content: {text: "delta"}});
  const changed = await waiting;
  assert.equal(changed.poll_outcome, "changed");
  assert.ok(changed.revision > started.revision);
  assert.ok(changed.events.some((event) => event.kind === "output"));
  assert.equal(Object.hasOwn(changed, "response"), false);

  const notModified = await provider.poll({session_id: started.session_id, after_revision: changed.revision, wait_seconds: 0});
  assert.equal(notModified.poll_outcome, "not_modified");
  assert.deepEqual(notModified.events, []);
  assert.equal(Object.hasOwn(notModified, "response"), false);
  assert.equal(notModified.overhead.poll_count, 2);
  assert.equal(notModified.overhead.poll_not_modified_count, 1);
});

test("terminal Grok session supports compact incremental poll then full retained response", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const retained = "terminal-full-response";
  const fake = fakeTransportFactory({responseOnPrompt: retained});
  const provider = createProvider(fake);
  const started = await provider.spawn({packet: grokPacket(cwd), operation: "readonly"});
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  const incremental = await provider.poll({
    session_id: started.session_id,
    after_revision: started.revision,
    wait_seconds: 0
  });
  assert.equal(incremental.terminal, true);
  assert.equal(incremental.poll_outcome, "changed");
  assert.equal(Object.hasOwn(incremental, "response"), false);
  assert.ok(Array.isArray(incremental.events));
  assert.ok(incremental.events.length > 0);

  const full = await provider.poll({session_id: started.session_id});
  assert.equal(full.terminal, true);
  assert.equal(full.response, retained);
  assert.equal(Object.hasOwn(full, "poll_outcome"), false);
  assert.equal(Object.hasOwn(full, "events"), false);
});

test("thousands of tiny Grok chunks produce bounded continuous output and stable poll telemetry", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  const started = await provider.spawn({packet: grokPacketV2(cwd), operation: "readonly"});
  const response = "a🙂".repeat(3_594);
  assert.equal(Buffer.byteLength(response), 17_970);

  for (const chunk of response) {
    fake.emit({sessionUpdate: "agent_message_chunk", content: {text: chunk}});
  }
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  const changed = await provider.poll({
    session_id: started.session_id,
    after_revision: started.revision,
    wait_seconds: 0
  });
  const outputEvents = changed.events.filter((event) => event.kind === "output");
  assert.equal(changed.poll_outcome, "changed");
  assert.equal(changed.reset_required, false);
  assert.ok(outputEvents.length > 1 && outputEvents.length < 256);
  assert.equal(Object.hasOwn(changed, "response"), false);
  assert.equal(outputEvents.map((event) => event.payload.text).join(""), response);
  let expectedFrom = 0;
  for (const event of outputEvents) {
    assert.equal(event.payload.from_byte, expectedFrom);
    assert.equal(event.payload.to_byte - event.payload.from_byte, Buffer.byteLength(event.payload.text));
    expectedFrom = event.payload.to_byte;
  }
  assert.equal(expectedFrom, 17_970);
  assert.ok(
    changed.events.findIndex((event) => event.kind === "status" && event.payload.status === "completed")
      > changed.events.findLastIndex((event) => event.kind === "output"),
    "the terminal status must follow the synchronous remainder flush"
  );
  const eventBytes = Buffer.byteLength(JSON.stringify(changed.events));
  assert.equal(changed.overhead.bytes_returned, eventBytes);

  const notModified = await provider.poll({
    session_id: started.session_id,
    after_revision: changed.revision,
    wait_seconds: 0
  });
  assert.equal(notModified.poll_outcome, "not_modified");
  assert.equal(notModified.overhead.bytes_returned, eventBytes);

  const full = await provider.poll({session_id: started.session_id});
  assert.equal(full.response_summary.total_bytes, 17_970);
  assert.equal(full.response_summary.truncated, true);
  assert.equal(full.response_summary.sha256, createHash("sha256").update(response).digest("hex"));
  assert.equal(
    full.overhead.bytes_returned,
    eventBytes + Buffer.byteLength(full.response)
  );
});

test("Grok redacts a sensitive key and value split across an output flush boundary", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  const started = await provider.spawn({packet: grokPacketV2(cwd), operation: "readonly"});

  const prefix = "x".repeat(4_088);
  for (const chunk of [`${prefix}api_`, "key=", "secret-", "token"]) {
    fake.emit({sessionUpdate: "agent_message_chunk", content: {text: chunk}});
  }
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  const changed = await provider.poll({
    session_id: started.session_id,
    after_revision: started.revision,
    wait_seconds: 0
  });
  const publicOutput = changed.events
    .filter((event) => event.kind === "output")
    .map((event) => event.payload.text)
    .join("");
  const full = await provider.poll({session_id: started.session_id});

  assert.equal(publicOutput, `${prefix}api_key=[REDACTED]`);
  assert.equal(full.response, `${prefix}api_key=[REDACTED]`);
  assert.doesNotMatch(publicOutput, /secret-token/);
  assert.doesNotMatch(full.response, /secret-token/);
});

test("Grok bounds pathological ambiguous secret carry across many chunks", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  const started = await provider.spawn({packet: grokPacketV2(cwd), operation: "readonly"});

  fake.emit({sessionUpdate: "agent_message_chunk", content: {text: "safe token"}});
  for (let index = 0; index < 128; index += 1) {
    fake.emit({
      sessionUpdate: "agent_message_chunk",
      content: {text: index % 2 === 0 ? " ".repeat(64) : "'"}
    });
  }
  fake.emit({sessionUpdate: "agent_message_chunk", content: {text: "=real-sensitive-value"}});
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  const changed = await provider.poll({
    session_id: started.session_id,
    after_revision: started.revision,
    wait_seconds: 0
  });
  const outputEvents = changed.events.filter((event) => event.kind === "output");
  const publicOutput = outputEvents.map((event) => event.payload.text).join("");
  const full = await provider.poll({session_id: started.session_id});

  assert.equal(changed.status, "completed");
  assert.equal(publicOutput, "safe [REDACTED]");
  assert.equal(full.response, "safe [REDACTED]");
  assert.ok(outputEvents.length > 0 && outputEvents.length < 4);
  assert.ok(outputEvents.every((event) => event.payload.truncated !== true));
  assert.doesNotMatch(JSON.stringify(changed), /real-sensitive-value/);
  assert.doesNotMatch(JSON.stringify(full), /real-sensitive-value/);
});

test("Grok resumes ordinary output after bounded ambiguous secret carry", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  const started = await provider.spawn({packet: grokPacketV2(cwd), operation: "readonly"});

  fake.emit({sessionUpdate: "agent_message_chunk", content: {text: "safe token"}});
  for (let index = 0; index < 8; index += 1) {
    fake.emit({sessionUpdate: "agent_message_chunk", content: {text: " ".repeat(64)}});
  }
  fake.emit({
    sessionUpdate: "agent_message_chunk",
    content: {text: ". ordinary-tail-must-remain"}
  });
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  const changed = await provider.poll({
    session_id: started.session_id,
    after_revision: started.revision,
    wait_seconds: 0
  });
  const publicOutput = changed.events
    .filter((event) => event.kind === "output")
    .map((event) => event.payload.text)
    .join("");
  const full = await provider.poll({session_id: started.session_id});

  assert.equal(changed.status, "completed");
  assert.equal(publicOutput, "safe [REDACTED]. ordinary-tail-must-remain");
  assert.equal(full.response, "safe [REDACTED]. ordinary-tail-must-remain");
});

test("Grok flushes ambiguous secret carry by the output deadline and suppresses a later value", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  const started = await provider.spawn({packet: grokPacketV2(cwd), operation: "readonly"});

  fake.emit({sessionUpdate: "agent_message_chunk", content: {text: "token"}});
  await new Promise((resolve) => setTimeout(resolve, 60));
  const deadline = await provider.poll({
    session_id: started.session_id,
    after_revision: started.revision,
    wait_seconds: 0
  });
  fake.emit({sessionUpdate: "agent_message_chunk", content: {text: "=secret-after-deadline"}});
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));
  const full = await provider.poll({session_id: started.session_id});

  const outputEvents = deadline.events.filter((event) => event.kind === "output");
  assert.equal(deadline.poll_outcome, "changed");
  assert.equal(outputEvents.length, 1);
  assert.deepEqual(outputEvents[0].payload, {
    from_byte: 0,
    to_byte: Buffer.byteLength("[REDACTED]"),
    text: "[REDACTED]"
  });
  assert.equal(full.status, "completed");
  assert.equal(full.response, "[REDACTED]");
  assert.doesNotMatch(JSON.stringify(full), /secret-after-deadline/);
});

test("Grok resumes ordinary output after an ambiguous carry deadline", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  const started = await provider.spawn({packet: grokPacketV2(cwd), operation: "readonly"});

  fake.emit({sessionUpdate: "agent_message_chunk", content: {text: "token"}});
  await new Promise((resolve) => setTimeout(resolve, 60));
  fake.emit({
    sessionUpdate: "agent_message_chunk",
    content: {text: ". ordinary-tail-must-remain"}
  });
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));
  const full = await provider.poll({session_id: started.session_id});

  assert.equal(full.status, "completed");
  assert.equal(full.response, "[REDACTED]. ordinary-tail-must-remain");
});

test("Grok resumes alphanumeric output after an ambiguous carry deadline", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  const started = await provider.spawn({packet: grokPacketV2(cwd), operation: "readonly"});

  fake.emit({sessionUpdate: "agent_message_chunk", content: {text: "token"}});
  await new Promise((resolve) => setTimeout(resolve, 60));
  fake.emit({
    sessionUpdate: "agent_message_chunk",
    content: {text: "ization ordinary-tail-must-remain"}
  });
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));
  const full = await provider.poll({session_id: started.session_id});

  assert.equal(full.status, "completed");
  assert.equal(full.response, "[REDACTED]ization ordinary-tail-must-remain");
});

test("a reset-required Grok cursor poll includes the bounded response summary", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  const started = await provider.spawn({packet: grokPacketV2(cwd), operation: "readonly"});
  const response = "x".repeat(70 * 1024);

  for (let offset = 0; offset < response.length; offset += 4 * 1024) {
    fake.emit({
      sessionUpdate: "agent_message_chunk",
      content: {text: response.slice(offset, offset + 4 * 1024)}
    });
  }
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  const reset = await provider.poll({
    session_id: started.session_id,
    after_revision: started.revision,
    wait_seconds: 0
  });
  assert.equal(reset.reset_required, true);
  assert.equal(typeof reset.response, "string");
  assert.equal(reset.response_summary.total_bytes, Buffer.byteLength(response));
  assert.equal(reset.response_summary.truncated, true);
  assert.equal(reset.response_summary.sha256, createHash("sha256").update(response).digest("hex"));
  assert.equal(
    reset.overhead.bytes_returned,
    Buffer.byteLength(reset.response) + Buffer.byteLength(JSON.stringify(reset.events))
  );
});

test("v2 dispatch max_wait_seconds clamps Grok long polls", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  const started = await provider.spawn({packet: grokPacketV2(cwd, {maxWaitSeconds: 0}), operation: "readonly"});

  const startedAt = performance.now();
  const result = await provider.poll({
    session_id: started.session_id,
    after_revision: started.revision,
    wait_seconds: 0.2
  });

  assert.equal(result.poll_outcome, "not_modified");
  assert.ok(performance.now() - startedAt < 100, "packet max_wait_seconds=0 must return without the caller wait");
  await provider.cancel({session_id: started.session_id});
  await provider.close({session_id: started.session_id});
});

test("fast profile limits Grok response bytes to 16 KiB", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory({responseOnPrompt: "x".repeat(20 * 1024)});
  const provider = createProvider(fake);
  const started = await provider.spawn({packet: grokPacketV2(cwd), operation: "readonly"});
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  const completed = await provider.poll({session_id: started.session_id});
  assert.equal(completed.response_summary.truncated, true);
  assert.ok(completed.response_summary.returned_bytes <= 16 * 1024);
});

test("Grok restart-with-handoff binds the prior packet and provider result", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory({responseOnPrompt: "handoff result"});
  const provider = createProvider(fake);
  const frozen = grokPacket(cwd);
  frozen.budget.continuation = "restart-with-handoff";
  const started = await provider.spawn({packet: frozen, operation: "readonly"});
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  const completed = await provider.poll({session_id: started.session_id});
  assert.equal(completed.handoff.prior_session_id, started.session_id);
  assert.equal(completed.handoff.provider, "grok-build");
  assert.match(completed.handoff.prior_packet_digest, /^[0-9a-f]{64}$/);
  assert.ok(completed.verification_evidence.some((item) => item.kind === "provider_result"));
});

test("Grok worker observes a baseline before ACP and preserves provider status on intake rejection", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const calls = [];
  const fake = fakeTransportFactory();
  const provider = createProvider(fake, {worktreeObserverFactory: observerDouble({outside: true, calls})});
  const packet = grokPacket(cwd, "worker");
  const started = await provider.spawn({packet, operation: "worker", confirm_write_scope: true});
  assert.deepEqual(calls, ["baseline"]);
  assert.equal(started.intake_status, "pending");

  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));
  const rejected = await provider.poll({session_id: started.session_id});
  assert.deepEqual(calls, ["baseline", "final"]);
  assert.equal(rejected.status, "failed");
  assert.equal(rejected.provider_status, "completed");
  assert.equal(rejected.intake_status, "rejected");
  assert.equal(rejected.accepted, false);
  assert.deepEqual(rejected.violations.map(({code, path}) => [code, path]), [
    ["outside_owned_path", "src/foreign.mjs"]
  ]);
  assert.deepEqual(rejected.changed_paths, ["src/a.mjs", "src/foreign.mjs"]);
});

test("worker ownership rejects symlink escapes before ACP starts", async (t) => {
  const {cwd, cleanup} = await fixture();
  const outside = await mkdtemp(join(tmpdir(), "agent-team-grok-outside-"));
  t.after(cleanup);
  t.after(() => rm(outside, {recursive: true, force: true}));
  await symlink(outside, join(cwd, "escape"), "dir");
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  await assert.rejects(provider.spawn({
    operation: "worker",
    task: "Edit",
    cwd,
    worktree: cwd,
    owned_paths: ["escape/file.mjs"],
    confirm_write_scope: true,
    model: "grok-4.5"
  }), (error) => error.kind === "path_boundary");
  assert.equal(fake.calls.length, 0);
});

test("worker ownership rejects the linked-worktree root before ACP starts", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  for (const ownedPath of [".", cwd]) {
    await assert.rejects(provider.spawn({
      operation: "worker",
      task: "Edit",
      cwd,
      worktree: cwd,
      owned_paths: [ownedPath],
      confirm_write_scope: true,
      model: "grok-4.5"
    }), (error) => error.kind === "path_boundary");
  }
  assert.equal(fake.calls.length, 0);
});

test("worker permission rejects a symlink created after ownership validation", async (t) => {
  const {cwd, cleanup} = await fixture();
  const outside = await mkdtemp(join(tmpdir(), "agent-team-grok-outside-"));
  t.after(cleanup);
  t.after(() => rm(outside, {recursive: true, force: true}));
  await mkdir(join(cwd, "src"));

  const fake = fakeTransportFactory();
  let permissionPolicy;
  const provider = createProvider(fake, {
    createTransport(options) {
      permissionPolicy = options.permissionPolicy;
      return fake.transport;
    },
    worktreeObserverFactory: observerDouble()
  });
  const packet = grokPacket(cwd, "worker");
  packet.ownership.owned_paths = ["src"];
  await provider.spawn({packet, operation: "worker", confirm_write_scope: true});
  await symlink(outside, join(cwd, "src", "escape"), "dir");

  const decision = await permissionPolicy({
    sessionId: "native-session",
    toolCall: {
      toolCallId: "call-symlink",
      kind: "edit",
      rawInput: {file_path: "src/escape/secret.txt"}
    }
  });

  assert.deepEqual(decision, {allow: false, reason: "symlink_escape_attempt"});
  for (const rawInput of [{}, {target_file: "src/escape/secret.txt"}]) {
    assert.deepEqual(await permissionPolicy({
      sessionId: "native-session",
      toolCall: {toolCallId: "call-missing-path", kind: "edit", rawInput}
    }), {allow: false, reason: "missing_write_path"});
  }
  await provider.cancel({session_id: "public-session"});
  await provider.close({session_id: "public-session"});
});

test("terminal Grok errors remain informative after JSON serialization", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake, {collectChangedPaths: async () => ["src/outside.mjs"]});
  await provider.spawn({
    operation: "worker",
    task: "Edit",
    cwd,
    worktree: cwd,
    owned_paths: ["src/a.mjs"],
    confirm_write_scope: true,
    model: "grok-4.5"
  });
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  const serialized = JSON.parse(JSON.stringify(await provider.poll({session_id: "public-session"})));
  assert.equal(serialized.error.kind, "path_boundary");
  assert.match(serialized.error.message, /outside/i);
  assert.equal(serialized.error.method, "result/intake");
});

function fakeAcpProcess() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.writes = [];
  child.stdin.on("data", (chunk) => child.writes.push(chunk.toString("utf8")));
  child.kill = (signal = "SIGTERM") => {
    child.signalCode = signal;
    setImmediate(() => child.emit("exit", null, signal));
    return true;
  };
  return child;
}

test("ACP transport reconstructs fragmented JSON lines", async () => {
  const child = fakeAcpProcess();
  const transport = new AcpTransport({spawnProcess: () => child});
  await transport.start({binary: "grok", args: ["agent", "stdio"], cwd: process.cwd()});
  const pending = transport.request("initialize", {protocolVersion: 1});
  await new Promise((resolve) => setImmediate(resolve));
  child.stdout.write('{"jsonrpc":"2.0","id":');
  child.stdout.write('1,"result":{"protocolVersion":1}}');
  child.stdout.write("\n");
  assert.deepEqual(await pending, {protocolVersion: 1});
  await transport.close();
});

test("ACP transport selects allow_once but never persists a permission grant", async () => {
  const child = fakeAcpProcess();
  const decisions = [];
  const transport = new AcpTransport({
    spawnProcess: () => child,
    permissionPolicy: (request) => { decisions.push(request); return {allow: true, reason: "packet-bound"}; }
  });
  await transport.start({binary: "grok", args: ["agent", "stdio"], cwd: process.cwd()});
  child.stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 7,
    method: "session/request_permission",
    params: {
      options: [
        {optionId: "always", kind: "allow_always"},
        {optionId: "once", kind: "allow_once"},
        {optionId: "reject", kind: "reject_once"}
      ]
    }
  })}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  const replies = child.writes.join("").split("\n").filter(Boolean).map(JSON.parse);
  const reply = replies.find((message) => message.id === 7);
  assert.equal(reply.result.outcome.optionId, "once");
  assert.equal(decisions.length, 1);
  await transport.close();
});

test("ACP transport awaits an asynchronous permission policy", async () => {
  const child = fakeAcpProcess();
  const transport = new AcpTransport({
    spawnProcess: () => child,
    permissionPolicy: async () => ({allow: true, reason: "async_boundary_allow"})
  });
  await transport.start({binary: "grok", args: ["agent", "stdio"], cwd: process.cwd()});
  child.stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 9,
    method: "session/request_permission",
    params: {
      options: [
        {optionId: "once", kind: "allow_once"},
        {optionId: "reject", kind: "reject_once"}
      ]
    }
  })}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  const replies = child.writes.join("").split("\n").filter(Boolean).map(JSON.parse);
  const reply = replies.find((message) => message.id === 9);
  assert.equal(reply.result.outcome.optionId, "once");
  await transport.close();
});

test("ACP transport rejects unexpected permission requests immediately", async () => {
  const child = fakeAcpProcess();
  const updates = [];
  const transport = new AcpTransport({spawnProcess: () => child});
  transport.onUpdate((update) => updates.push(update));
  await transport.start({binary: "grok", args: ["agent", "stdio"], cwd: process.cwd()});
  child.stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 8,
    method: "session/request_permission",
    params: {
      sessionId: "unexpected",
      toolCall: {toolCallId: "call-1", kind: "execute"},
      options: [{optionId: "reject", kind: "reject_once"}]
    }
  })}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  const replies = child.writes.join("").split("\n").filter(Boolean).map(JSON.parse);
  const reply = replies.find((message) => message.id === 8);
  assert.equal(reply.result.outcome.optionId, "reject");
  assert.equal(updates.at(-1).sessionUpdate, "permission_denied");
  await transport.close();
});
