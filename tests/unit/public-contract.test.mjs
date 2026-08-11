import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));

test("task packet schema freezes authority and ownership fields", async () => {
  const schema = await readJson(new URL("../../schemas/task-packet.schema.json", import.meta.url));
  assert.equal(schema.$id, "https://github.com/zhaogewudi666/codex-agent-team/schemas/task-packet.schema.json");
  assert.deepEqual(schema.properties.mode.enum, ["SOLVE", "EXECUTE"]);
  assert.equal(schema.properties.worker_grants.properties.allow_local_commit.const, false);
  assert.equal(schema.properties.worker_grants.properties.allow_merge.const, false);
  assert.equal(schema.properties.worker_grants.properties.allow_push.const, false);
  assert.equal(schema.properties.worker_grants.properties.allow_publish.const, false);
  assert.equal(schema.properties.worker_grants.properties.allow_deploy.const, false);
  assert.ok(schema.required.includes("ownership"));
  assert.ok(schema.required.includes("interfaces"));
  assert.ok(schema.required.includes("acceptance"));
});

test("worker result schema separates terminal state from continuation", async () => {
  const schema = await readJson(new URL("../../schemas/worker-result.schema.json", import.meta.url));
  assert.deepEqual(schema.properties.status.enum, [
    "starting",
    "running",
    "waiting_permission",
    "completed",
    "failed",
    "cancelled",
    "closed"
  ]);
  assert.equal(schema.properties.terminal.type, "boolean");
  assert.equal(schema.properties.continuable.type, "boolean");
  assert.ok(schema.required.includes("attestation"));
  assert.ok(schema.required.includes("verification_evidence"));
  assert.ok(schema.properties.turn);
  assert.deepEqual(schema.properties.turn.required, [
    "index",
    "state",
    "request_sha256",
    "response_sha256",
    "stop_reason",
    "turns_remaining"
  ]);
  assert.deepEqual(schema.properties.turn.properties.state.enum, ["open", "awaiting_input", "final"]);
  assert.equal(schema.required.includes("turn"), false);
});

test("task packet schema advertises collaborative send and optional route digests", async () => {
  const schema = await readJson(new URL("../../schemas/task-packet.schema.json", import.meta.url));
  assert.deepEqual(schema.properties.budget.properties.continuation.enum, ["poll", "restart-with-handoff", "send"]);
  assert.deepEqual(schema.properties.dispatch.properties.profile.enum, ["fast", "standard", "rigorous", "collaborative"]);
  assert.equal(schema.properties.dispatch.properties.model_catalog_digest.pattern, "^[0-9a-f]{64}$");
  assert.equal(schema.properties.dispatch.properties.quota_snapshot_digest.pattern, "^[0-9a-f]{64}$");
  assert.equal(schema.properties.dispatch.properties.route_decision_digest.pattern, "^[0-9a-f]{64}$");
  assert.ok(!schema.properties.dispatch.required.includes("model_catalog_digest"));
  assert.ok(!schema.properties.dispatch.required.includes("quota_snapshot_digest"));
  assert.ok(!schema.properties.dispatch.required.includes("route_decision_digest"));
});

test("frozen worker-result-v2 fixture remains a closed pre-turn schema", async () => {
  const frozen = await readJson(new URL("../fixtures/contracts/worker-result-v2.schema.json", import.meta.url));
  assert.equal(frozen.additionalProperties, false);
  assert.equal(Object.hasOwn(frozen.properties, "turn"), false);
  assert.ok(frozen.required.includes("continuable"));
  assert.ok(frozen.required.includes("terminal"));
});

test("provider adapter contract names the exact shared exports", async () => {
  const contract = await readFile(
    new URL("../../docs/contracts/provider-adapter.md", import.meta.url),
    "utf8"
  );
  for (const phrase of [
    "createClaudeProvider(options = {})",
    "createGrokProvider(options = {})",
    "health(options = {})",
    "spawn(request)",
    "poll(request)",
    "send(request)",
    "cancel(request)",
    "close(request)",
    "list()"
  ]) {
    assert.match(contract, new RegExp(phrase.replace(/[()=.]/g, "\\$&")));
  }
  assert.match(contract, /after_revision/);
  assert.match(contract, /provider_status/);
  assert.match(contract, /intake_status/);
  assert.match(contract, /restart-with-handoff/);
  assert.match(contract, /continuable.*false/is);
  assert.match(contract, /candidate_kind/);
  assert.match(contract, /health_evidence/);
  assert.match(contract, /max_external_lanes/);
  assert.match(contract, /max_replacements/);
  assert.match(contract, /incremental events/i);
  assert.match(contract, /full bounded snapshot/i);
});

test("MCP poll tools describe complementary incremental and full retrieval", async () => {
  const {TOOL_DEFINITIONS} = await import("../../src/mcp/server.mjs");
  for (const name of ["claude_poll", "grok_poll"]) {
    const tool = TOOL_DEFINITIONS.find((entry) => entry.name === name);
    assert.ok(tool, `${name} must exist`);
    assert.match(tool.description, /after_revision/i);
    assert.match(tool.description, /compact incremental/i);
    assert.match(tool.description, /retained full response/i);
    assert.match(tool.inputSchema.properties.after_revision.description, /compact incremental/i);
  }
});
