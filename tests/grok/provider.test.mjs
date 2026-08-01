import assert from "node:assert/strict";
import {mkdtemp, realpath, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";

import {createGrokProvider} from "../../src/providers/grok/index.mjs";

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

function fakeTransportFactory({prompt = deferred()} = {}) {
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
      if (method === "session/prompt") return prompt.promise;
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
    ...overrides
  });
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
    inherited_mcp_count: 0
  });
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
    args: ["--no-auto-update", "--sandbox", "read-only", "agent", "--model", "grok-4.5", "--always-approve", "--no-leader", "stdio"],
    cwd: canonicalCwd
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
