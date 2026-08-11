import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {CONTRACT_CAPABILITIES, DISPATCH_PROFILES} from "../../src/contract/constants.mjs";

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

test("frozen worker-result-v2 fixture remains a closed pre-turn schema", async () => {
  const raw = await readFile(new URL("../fixtures/contracts/worker-result-v2.schema.json", import.meta.url));
  const frozen = JSON.parse(raw);
  assert.equal(
    createHash("sha256").update(raw).digest("hex"),
    "b8b1a672b6fbdd7337c536f16e067ec842bc68e91b8ea2b8a174d3c280ad3166"
  );
  assert.equal(frozen.additionalProperties, false);
  assert.equal(Object.hasOwn(frozen.properties, "turn"), false);
  assert.ok(frozen.required.includes("continuable"));
  assert.ok(frozen.required.includes("terminal"));
});

test("provider adapter contract names the exact shared exports and collaborative-v3 send truth table", async () => {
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
  assert.match(contract, /collaborative/i);
  assert.match(contract, /packet v3/i);
  assert.match(contract, /dynamic native (?:continuation )?proof/i);
  assert.match(contract, /running.{0,80}awaiting_input/is);
  assert.match(contract, /turn budget/i);
  assert.match(contract, /one in-flight turn/i);
  assert.match(contract, /UTF-8.{0,40}16 KiB/i);
  assert.match(contract, /turn result.{0,100}(?:not|never).{0,30}session acceptance/is);
  assert.match(contract, /close.{0,160}shutdown/is);
  assert.match(contract, /baseline.{0,80}once/is);
  assert.match(contract, /final intake.{0,80}once/is);
  assert.doesNotMatch(contract, /continuable.*false for every session|send\(request\) always rejects/is);
  assert.match(contract, /candidate_kind/);
  assert.match(contract, /health_evidence/);
  assert.match(contract, /max_external_lanes/);
  assert.match(contract, /max_replacements/);
  assert.match(contract, /incremental events/i);
  assert.match(contract, /full bounded snapshot/i);
  assert.match(contract, /Collaborative.{0,120}2.{0,40}2.{0,80}12.{0,80}64 KiB/is);
});

test("runtime contract exposes conditional continuation and check-only provider updates", () => {
  assert.equal(CONTRACT_CAPABILITIES.session_continuable, "conditional-collaborative-native-proof");
  assert.equal(CONTRACT_CAPABILITIES.provider_updates, "check-only-status-check-plan-activation-disabled");
  assert.deepEqual({
    max_external_lanes: DISPATCH_PROFILES.collaborative.max_external_lanes,
    max_replacements: DISPATCH_PROFILES.collaborative.max_replacements,
    turns_max: DISPATCH_PROFILES.collaborative.turns_max,
    response_bytes_max: DISPATCH_PROFILES.collaborative.response_bytes_max,
    allow_same_session_send: DISPATCH_PROFILES.collaborative.allow_same_session_send
  }, {
    max_external_lanes: 2,
    max_replacements: 2,
    turns_max: 12,
    response_bytes_max: 64 * 1024,
    allow_same_session_send: true
  });
});

test("workspace policy fixture applies one uniform shape across Rust Node and Go", async () => {
  const fixture = await readJson(new URL("../fixtures/contracts/workspace-policy-ecosystems.json", import.meta.url));
  assert.equal(fixture.fixture_version, 1);
  assert.deepEqual(fixture.cases.map(({ecosystem}) => ecosystem), ["rust", "node", "go"]);
  const expectedKeys = [
    "ecosystem",
    "focused_command",
    "generated_root_policy",
    "manifest",
    "requires_remote_cache",
    "requires_sccache"
  ];
  for (const entry of fixture.cases) {
    assert.deepEqual(Object.keys(entry).sort(), expectedKeys);
    assert.equal(entry.generated_root_policy, "stable-derived-slot-outside-owned-paths");
    assert.equal(entry.requires_remote_cache, false);
    assert.equal(entry.requires_sccache, false);
    assert.ok(Array.isArray(entry.focused_command));
    assert.ok(entry.focused_command.every((part) => typeof part === "string" && part.length > 0));
    assert.doesNotMatch(JSON.stringify(entry), /\/Users\/|[A-Za-z]:\\\\Users\\\\/);
  }
});

test("routing and update contract exposes dynamic evidence routing and check-only updates", async () => {
  const contract = await readFile(
    new URL("../../docs/contracts/routing-availability-and-updates.md", import.meta.url),
    "utf8"
  );

  assert.match(contract, /agent_team_route/);
  assert.match(contract, /agent_team_record_route_outcome/);
  assert.match(contract, /dynamic exact (?:provider\/model|provider and model) identity/i);
  assert.match(contract, /unknown.{0,80}eligible/is);
  assert.match(contract, /probing.{0,140}(?:recovery|probe).{0,140}(?:ineligible|not eligible|never).{0,80}(?:ordinary|normal)/is);
  assert.match(contract, /low.{0,100}automatic routing/is);
  assert.match(contract, /exhausted.{0,80}(?:remove|ineligible)/is);
  assert.match(contract, /cooldown.{0,80}(?:remove|ineligible)/is);
  assert.match(contract, /re-entr|re-admit/i);
  assert.match(contract, /fresh.{0,80}(?:provider-owned )?worker proof/is);
  assert.match(contract, /accepted_count.{0,100}(?:cannot|does not|never).{0,80}(?:replace|substitute)/is);
  assert.match(contract, /zero-evidence.{0,160}(?:one-use|single-use).{0,120}writer\s+exploration/is);
  assert.match(contract, /proof.{0,100}capability evidence.{0,120}never grants write authority/is);
  assert.match(contract, /packet.{0,100}route\s+identity.{0,100}(?:succeed|pass).{0,100}spawn admission\s+consumes/is);
  assert.match(contract, /pre-admission.{0,120}(?:mismatch).{0,120}unconsumed/is);
  assert.match(contract, /later.{0,120}(?:rejection|failure).{0,120}does not restore/is);
  assert.match(contract, /consumed\s+proof.{0,140}fresh proof/is);
  assert.match(contract, /no silent fallback/i);
  assert.match(contract, /Codex.{0,80}(?:veto|accept)/is);
  for (const operation of ["status", "check", "plan"]) {
    assert.match(contract, new RegExp(`\\b${operation}\\b`, "i"));
  }
  assert.match(contract, /activation.{0,40}disabled/i);
  assert.doesNotMatch(contract, /auto(?:matic)?[- ]?(?:install|activate|rollback)/i);
});

test("workspace contract separates source ownership from bounded derived state", async () => {
  const contract = await readFile(
    new URL("../../docs/contracts/workspace-and-derived-state.md", import.meta.url),
    "utf8"
  );

  assert.match(contract, /read-only.{0,100}reuse.{0,80}authorized checkout/is);
  assert.match(contract, /read-only.{0,160}(?:no|does not create).{0,60}worktree/is);
  assert.match(contract, /read-only.{0,200}(?:no|does not create).{0,80}(?:project-local )?(?:build|generated|derived-state) root/is);
  assert.match(contract, /writer.{0,120}one linked worktree/is);
  assert.match(contract, /same.{0,80}stable derived-state slot.{0,100}(?:turn|command)/is);
  assert.match(contract, /heavy verification.{0,80}(?:default|defaults).{0,20}(?:one|1)/is);
  assert.match(contract, /(?:raise|increase).{0,30}(?:two|2).{0,80}evidence/is);
  assert.match(contract, /immutable deadline/i);
  assert.match(contract, /generated roots?.{0,100}owned_paths/is);
  assert.match(contract, /generated roots?.{0,100}(?:intake|accepted source)/is);
  assert.match(contract, /workspace_pollution/);
  assert.match(contract, /artifact_budget_exceeded/);
  assert.match(contract, /no automatic (?:deletion|cleanup|pruning|eviction)/i);
  for (const ecosystem of ["Rust", "Node", "Go"]) assert.match(contract, new RegExp(ecosystem));
  assert.match(contract, /ecosystem-neutral/i);
  assert.match(contract, /(?:no|does not require).{0,40}sccache/i);
  assert.match(contract, /(?:no|does not require).{0,40}remote cache/i);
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
