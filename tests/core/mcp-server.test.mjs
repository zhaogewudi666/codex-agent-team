import assert from "node:assert/strict";
import test from "node:test";

import { createMcpServer } from "../../src/mcp/server.mjs";

const fakeProvider = (provider) => ({
  health: async () => ({provider, healthy: true}),
  spawn: async (request) => ({provider, action: "spawn", request}),
  poll: async (request) => ({provider, action: "poll", request}),
  send: async (request) => ({provider, action: "send", request}),
  cancel: async (request) => ({provider, action: "cancel", request}),
  close: async (request) => ({provider, action: "close", request}),
  list: async () => []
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
    "claude_spawn_readonly",
    "claude_spawn_worker",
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
    "grok_close"
  ]);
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
    params: {name: "grok_challenge", arguments: {task: "challenge this", cwd: "/tmp/project"}}
  });
  const payload = JSON.parse(response.result.content[0].text);
  assert.equal(payload.provider, "grok-build");
  assert.equal(payload.request.operation, "challenge");
  assert.equal(payload.request.task, "challenge this");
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
    params: {name: "grok_spawn_readonly", arguments: {task: "inspect", cwd: "/tmp/project"}}
  });
  assert.equal(response.result.isError, true);
  const payload = JSON.parse(response.result.content[0].text);
  assert.equal(payload.error.kind, "protocol");
  assert.equal(payload.error.code, -32602);
  assert.equal(payload.error.method, "session/new");
  assert.doesNotMatch(JSON.stringify(payload), /secret-value/);
});
