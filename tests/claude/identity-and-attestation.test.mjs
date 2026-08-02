// Frozen contract: explicit provider/model identity with no fallback, and the
// attestation carried by every snapshot.

import assert from "node:assert/strict";
import test from "node:test";

import { FakeClaudeCli, flagValue, flush, streamEvents } from "./helpers/fake-claude-cli.mjs";
import {
  assertSnapshot,
  createProviderUnderTest,
  rejectsWith,
  startSession,
  TEST_IDENTITY
} from "./helpers/provider.mjs";
import { buildTaskPacket, CLAUDE_MODEL, OTHER_MODEL } from "./helpers/task-packet.mjs";
import { createRepositoryFixture } from "./helpers/workspace.mjs";

test("every snapshot carries the frozen attestation with zero inherited MCP servers", async (t) => {
  const { provider, spawned, workspace, packet, child } = await startSession(t);

  await assertSnapshot(spawned, {
    attestation: {
      plugin_version: TEST_IDENTITY.plugin_version,
      build_commit: TEST_IDENTITY.build_commit,
      facade_digest: TEST_IDENTITY.facade_digest,
      provider: "claude-code",
      model: packet.environment.model,
      operation: "readonly",
      cwd: workspace.main,
      worktree: null,
      protocol: "stream-json",
      inherited_mcp_count: 0
    }
  });
  assert.equal(typeof spawned.attestation.provider_version, "string");

  const polled = await provider.poll({ sessionId: spawned.session_id });
  await assertSnapshot(polled, { session_id: spawned.session_id });
  assert.deepEqual(polled.attestation, spawned.attestation, "attestation must be stable across snapshots");

  await child.emitEvent(streamEvents.resultSuccess({}));
  await child.exit(0);
  const completed = await provider.poll({ sessionId: spawned.session_id });
  assert.deepEqual(completed.attestation, spawned.attestation);

  const listed = await provider.list();
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].attestation.inherited_mcp_count, 0);
});

test("the requested model is used verbatim with no environment or option fallback", async (t) => {
  const workspace = await createRepositoryFixture(t);
  const cli = new FakeClaudeCli();
  const provider = await createProviderUnderTest({
    cli,
    env: {
      PATH: "/usr/bin",
      ANTHROPIC_MODEL: OTHER_MODEL,
      CLAUDE_MODEL: OTHER_MODEL
    }
  });
  const packet = buildTaskPacket({ cwd: workspace.main, model: CLAUDE_MODEL });

  const snapshot = await provider.spawn({ packet, operation: "readonly" });

  assert.equal(flagValue(cli.argsOf(), "--model"), CLAUDE_MODEL);
  assert.equal(snapshot.attestation.model, CLAUDE_MODEL);
});

test("a missing or empty model is a configuration failure instead of a default", async (t) => {
  const workspace = await createRepositoryFixture(t);
  const cli = new FakeClaudeCli();
  const provider = await createProviderUnderTest({ cli });

  const emptyModel = buildTaskPacket({ cwd: workspace.main, model: "" });
  await rejectsWith(provider.spawn({ packet: emptyModel, operation: "readonly" }), "configuration", "empty model");

  const missingModel = buildTaskPacket({ cwd: workspace.main });
  delete missingModel.environment.model;
  await rejectsWith(provider.spawn({ packet: missingModel, operation: "readonly" }), "configuration", "missing model");

  assert.deepEqual(cli.launches, [], "an unusable identity must never launch the CLI");
});

test("a foreign provider packet is rejected instead of silently adapted", async (t) => {
  const workspace = await createRepositoryFixture(t);
  const cli = new FakeClaudeCli();
  const provider = await createProviderUnderTest({ cli });
  const packet = buildTaskPacket({ cwd: workspace.main, provider: "grok-build" });

  await rejectsWith(provider.spawn({ packet, operation: "readonly" }), "configuration", "grok-build packet");
  assert.deepEqual(cli.launches, [], "a foreign provider packet must never launch the Claude CLI");
});

test("the explicit request operation must match the packet operation", async (t) => {
  const workspace = await createRepositoryFixture(t);
  const cli = new FakeClaudeCli();
  const provider = await createProviderUnderTest({ cli });
  const packet = buildTaskPacket({ cwd: workspace.main, operation: "readonly" });

  await rejectsWith(
    provider.spawn({ packet, operation: "review" }),
    "configuration",
    "operation mismatch between request and packet"
  );
  assert.deepEqual(cli.launches, []);
});

test("operations this provider cannot serve fail as capability errors", async (t) => {
  const workspace = await createRepositoryFixture(t);
  const cli = new FakeClaudeCli();
  const provider = await createProviderUnderTest({ cli });
  const packet = buildTaskPacket({ cwd: workspace.main, operation: "x-search" });

  await rejectsWith(provider.spawn({ packet, operation: "x-search" }), "capability", "x-search on Claude");
  assert.deepEqual(cli.launches, [], "an unsupported operation must never launch the CLI");
});

test("a session identity mismatch reported by the CLI is a hard failure", async (t) => {
  const { provider, spawned, child } = await startSession(t, { emitInit: false });

  await child.emitEvent(streamEvents.init({ model: OTHER_MODEL, cwd: process.cwd() }));
  await flush();

  const snapshot = await provider.poll({ sessionId: spawned.session_id });
  await assertSnapshot(snapshot, { status: "failed", terminal: true, continuable: false });
  assert.equal(snapshot.error.class, "protocol", "an identity mismatch must be a typed protocol failure");
  assert.equal(
    snapshot.attestation.model,
    spawned.attestation.model,
    "the attestation must keep reporting the requested identity"
  );
});

test("a CLI that reports inherited MCP servers fails instead of attesting zero", async (t) => {
  const { provider, spawned, child, workspace, packet } = await startSession(t, { emitInit: false });

  await child.emitEvent(
    streamEvents.init({
      model: packet.environment.model,
      cwd: workspace.main,
      mcpServers: [{ name: "search", status: "connected" }]
    })
  );
  await flush();

  const snapshot = await provider.poll({ sessionId: spawned.session_id });
  await assertSnapshot(snapshot, { status: "failed", terminal: true, continuable: false });
  assert.ok(
    ["configuration", "protocol"].includes(snapshot.error.class),
    `unexpected error class ${JSON.stringify(snapshot.error.class)}`
  );
  assert.equal(snapshot.attestation.inherited_mcp_count, 0);
});

test("a CLI that drops the packet-bound native agent fails closed", async (t) => {
  const { provider, spawned, child, workspace, packet } = await startSession(t, { emitInit: false });
  await child.emitEvent(streamEvents.init({
    model: packet.environment.model,
    cwd: workspace.main,
    mcpServers: [],
    agents: ["Explore", "general-purpose"]
  }));
  await flush();

  const snapshot = await provider.poll({session_id: spawned.session_id});
  await assertSnapshot(snapshot, {status: "failed", terminal: true, continuable: false});
  assert.equal(snapshot.error.provider_error_code, "scoped_agent_missing");
});
