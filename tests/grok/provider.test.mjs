import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {mkdtemp, realpath, rm, symlink} from "node:fs/promises";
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

const grokPacket = (cwd, operation = "readonly") => ({
  packet_version: 1,
  task_id: `grok-${operation}`,
  task_level: "L2",
  mode: operation === "worker" ? "EXECUTE" : "SOLVE",
  objective: "Inspect through the frozen packet",
  repository: {cwd, worktree: operation === "worker" ? cwd : null, base_ref: "main", base_sha: "a".repeat(40)},
  ownership: {owned_paths: operation === "worker" ? ["src/a.mjs"] : []},
  environment: {provider: "grok-build", model: "grok-4.5", operation},
  budget: {timeout_seconds: 60}
});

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
    inherited_mcp_count: 0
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
