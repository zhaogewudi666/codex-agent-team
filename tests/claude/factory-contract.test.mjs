// Frozen contract: docs/contracts/provider-adapter.md - Exports section.

import assert from "node:assert/strict";
import test from "node:test";

import { FakeClaudeCli } from "./helpers/fake-claude-cli.mjs";
import {
  createProviderUnderTest,
  forbiddenLauncher,
  loadCreateClaudeProvider,
  PROVIDER_METHODS,
  rejectsWith
} from "./helpers/provider.mjs";
import { assertTaskPacket } from "./helpers/schema-validator.mjs";
import { buildTaskPacket } from "./helpers/task-packet.mjs";

test("createClaudeProvider accepts a defaulted options object", async () => {
  const createClaudeProvider = await loadCreateClaudeProvider();
  assert.equal(createClaudeProvider.length, 0, "options must default to {} so the factory is callable with no arguments");
  const provider = createClaudeProvider();
  assert.ok(provider && typeof provider === "object", "the factory must return an adapter object");
});

const publicSurface = (value) => {
  const names = new Set();
  let current = value;
  while (current && current !== Object.prototype) {
    for (const name of Object.getOwnPropertyNames(current)) {
      if (name !== "constructor") {
        names.add(name);
      }
    }
    current = Object.getPrototypeOf(current);
  }
  return [...names].sort();
};

test("the adapter exposes exactly the seven contract methods", async () => {
  const createClaudeProvider = await loadCreateClaudeProvider();
  const provider = createClaudeProvider();
  const methods = publicSurface(provider);
  assert.deepEqual(methods, PROVIDER_METHODS, "the adapter surface must be exactly the frozen method set");
  for (const name of PROVIDER_METHODS) {
    assert.equal(typeof provider[name], "function", `${name} must be a function`);
  }
});

test("every contract method is asynchronous", async () => {
  const provider = await createProviderUnderTest({ cli: { launchProcess: forbiddenLauncher() } });

  const listed = provider.list();
  assert.ok(listed instanceof Promise, "list() must be asynchronous");
  assert.deepEqual(await listed, {sessions: []}, "list() starts empty");

  for (const method of ["poll", "send", "cancel", "close"]) {
    const result = provider[method]({ sessionId: "unknown-session" });
    assert.ok(result instanceof Promise, `${method}() must be asynchronous`);
    await result.catch(() => {});
  }

  const health = provider.health();
  assert.ok(health instanceof Promise, "health() must be asynchronous");
  await health.catch(() => {});
});

test("spawn rejects an invalid request before launching any process", async () => {
  const cli = new FakeClaudeCli();
  const provider = await createProviderUnderTest({ cli });

  await rejectsWith(provider.spawn(), "configuration", "spawn() without a request");
  await rejectsWith(provider.spawn({}), "configuration", "spawn() without a packet");
  await rejectsWith(
    provider.spawn({ packet: buildTaskPacket({ cwd: "/tmp" }) }),
    "configuration",
    "spawn() without an explicit operation"
  );

  assert.deepEqual(cli.launches, [], "request validation must happen before the CLI is launched");
});

test("route admission rejects partial evidence before probing or launching Claude", async () => {
  const cli = new FakeClaudeCli();
  let admissions = 0;
  const provider = await createProviderUnderTest({
    cli,
    admitRoute: async () => { admissions += 1; }
  });
  const packet = buildTaskPacket({cwd: "/tmp", packetVersion: 3, profile: "collaborative"});
  packet.dispatch.model_catalog_digest = "a".repeat(64);

  const error = await rejectsWith(
    provider.spawn({packet, operation: "readonly"}),
    "configuration",
    "partial route evidence"
  );

  assert.equal(error.payload.provider_error_code, "route_evidence_incomplete");
  assert.equal(admissions, 0, "provider-local completeness validation must fail before delegated admission");
  assert.deepEqual(cli.launches, []);
});

test("Claude forwards current reserve override evidence to route admission before probing", async () => {
  const cli = new FakeClaudeCli();
  let admitted = null;
  const provider = await createProviderUnderTest({
    cli,
    admitRoute: async (input) => {
      admitted = input;
      throw Object.assign(new Error("reserved"), {code: "provider_quota_reserved"});
    }
  });
  const packet = buildTaskPacket({cwd: "/tmp", packetVersion: 3, profile: "collaborative"});
  packet.dispatch.model_catalog_digest = "a".repeat(64);
  packet.dispatch.quota_snapshot_digest = "b".repeat(64);
  packet.dispatch.route_decision_digest = "c".repeat(64);
  const quotaReserveOverride = {
    provider: "claude-code",
    bucket: "weekly",
    invocation_id: "invoke-claude",
    override_id: "override-claude"
  };

  await rejectsWith(
    provider.spawn({packet, operation: "readonly", quotaReserveOverride}),
    "capability",
    "reserved route"
  );

  assert.deepEqual(admitted?.quotaReserveOverride, quotaReserveOverride);
  assert.deepEqual(cli.launches, []);
});

test("Claude rejects a routed provider version drift before launching the task process", async () => {
  const cli = new FakeClaudeCli();
  const provider = await createProviderUnderTest({
    cli,
    admitRoute: async () => ({
      admitted: true,
      expected_identity: {provider: "claude-code", model: "claude-sonnet-4-5-20250929", provider_version: "9.9.9"}
    })
  });
  const packet = buildTaskPacket({cwd: "/tmp", packetVersion: 3, profile: "collaborative"});
  packet.dispatch.model_catalog_digest = "a".repeat(64);
  packet.dispatch.quota_snapshot_digest = "b".repeat(64);
  packet.dispatch.route_decision_digest = "c".repeat(64);

  const error = await rejectsWith(provider.spawn({packet, operation: "readonly"}), "stale_activation", "route provider version drift");
  assert.equal(error.payload.provider_error_code, "route_provider_version_mismatch");
  assert.equal(cli.launches.length, 1, "only the bounded --version probe may launch");
  assert.deepEqual(cli.argsOf(0), ["--version"]);
});

test("unknown provider-local session identifiers are rejected", async () => {
  const provider = await createProviderUnderTest({ cli: { launchProcess: forbiddenLauncher() } });
  for (const method of ["poll", "send", "cancel", "close"]) {
    const error = await rejectsWith(
      provider[method]({ sessionId: "not-a-session" }),
      undefined,
      `${method}() with an unknown session`
    );
    assert.notEqual(error.class, "provider", `${method}() must not report an unknown session as a provider failure`);
  }
});

test("the task packet fixtures stay valid against the frozen packet schema", async (t) => {
  await assertTaskPacket(buildTaskPacket({ cwd: "/tmp/readonly" }), "read-only packet");
  await assertTaskPacket(
    buildTaskPacket({ cwd: "/tmp/worktree", worktree: "/tmp/worktree", operation: "worker" }),
    "worker packet"
  );
  t.diagnostic("fixtures guard the tests themselves against schema drift");
});
