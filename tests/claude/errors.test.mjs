// Frozen contract: public error classes and sanitized error payloads.

import assert from "node:assert/strict";
import test from "node:test";

import { FakeClaudeCli, flush } from "./helpers/fake-claude-cli.mjs";
import {
  assertSanitizedErrorPayload,
  assertSnapshot,
  createProviderUnderTest,
  ERROR_CLASSES,
  rejectsWith,
  startSession
} from "./helpers/provider.mjs";
import { buildTaskPacket } from "./helpers/task-packet.mjs";
import { createRepositoryFixture } from "./helpers/workspace.mjs";

const API_KEY = "sk-ant-api03-TEST-SECRET-VALUE";
const SESSION_COOKIE = "sessionKey=cookie-SECRET-VALUE";

test("a rejected request exposes a sanitized payload with the failed protocol method", async (t) => {
  const workspace = await createRepositoryFixture(t);
  const cli = new FakeClaudeCli();
  const provider = await createProviderUnderTest({
    cli,
    env: { PATH: "/usr/bin", ANTHROPIC_API_KEY: API_KEY, CLAUDE_COOKIE: SESSION_COOKIE }
  });
  const packet = buildTaskPacket({
    cwd: workspace.linked,
    worktree: workspace.linked,
    operation: "worker",
    ownedPaths: ["tests/claude"]
  });

  const error = await rejectsWith(
    provider.spawn({ packet, operation: "worker" }),
    "configuration",
    "unconfirmed write scope"
  );

  assert.equal(error.class, error.payload.class, "the thrown class must match the sanitized payload");
  assertSanitizedErrorPayload(error.payload, {
    operation: "worker",
    method: "spawn",
    errorClass: "configuration",
    secrets: [API_KEY, SESSION_COOKIE]
  });
  assert.ok(
    error.payload.safe_parameter_keys.includes("confirmWriteScope"),
    "the payload must name the offending parameter without echoing sensitive values"
  );
  assert.doesNotMatch(error.message, new RegExp(API_KEY.replace(/[-]/g, "\\-")));
});

test("every public error class is a member of the frozen list", async (t) => {
  const workspace = await createRepositoryFixture(t);
  const cli = new FakeClaudeCli();
  const provider = await createProviderUnderTest({ cli });

  const cases = [
    () => provider.spawn({ packet: buildTaskPacket({ cwd: "relative" }), operation: "readonly" }),
    () =>
      provider.spawn({
        packet: buildTaskPacket({ cwd: workspace.main, operation: "x-search" }),
        operation: "x-search"
      }),
    () => provider.poll({ sessionId: "unknown" }),
    () => provider.send({ sessionId: "unknown", message: "hi" }),
    () => provider.close({ sessionId: "unknown" })
  ];

  for (const candidate of cases) {
    const error = await candidate().then(
      () => null,
      (reason) => reason
    );
    assert.ok(error, "the case must reject");
    assert.ok(ERROR_CLASSES.includes(error.class), `unknown error class ${JSON.stringify(error.class)}`);
    assertSanitizedErrorPayload(error.payload, { secrets: [API_KEY, SESSION_COOKIE] });
  }
});

test("malformed protocol output is a typed protocol failure", async (t) => {
  const { provider, spawned, child } = await startSession(t);

  await child.emitRawLine("{ this is not json");
  await flush();

  const snapshot = await provider.poll({ sessionId: spawned.session_id });
  await assertSnapshot(snapshot, { status: "failed", terminal: true, continuable: false });
  assertSanitizedErrorPayload(snapshot.error, { operation: "readonly", errorClass: "protocol" });
  assert.doesNotMatch(JSON.stringify(snapshot.error), /this is not json/, "raw protocol material must not be echoed");
});

test("an authentication failure is classified and never echoes credentials", async (t) => {
  const { provider, spawned, child } = await startSession(t);

  await child.emitStderr(`Invalid API key · Please run /login (ANTHROPIC_API_KEY=${API_KEY})\n`);
  await child.exit(1);

  const snapshot = await provider.poll({ sessionId: spawned.session_id });
  await assertSnapshot(snapshot, { status: "failed", terminal: true, continuable: false });
  assert.equal(snapshot.error.class, "authentication");
  assertSanitizedErrorPayload(snapshot.error, {
    operation: "readonly",
    errorClass: "authentication",
    secrets: [API_KEY]
  });
});

test("no snapshot ever serializes credentials or raw environment", async (t) => {
  const { provider, spawned, child } = await startSession(t);

  await child.emitStderr(`ANTHROPIC_API_KEY=${API_KEY}\nAuthorization: Bearer ${API_KEY}\n`);
  await child.exit(1);

  const snapshot = await provider.poll({ sessionId: spawned.session_id });
  const serialized = JSON.stringify(snapshot);

  assert.ok(!serialized.includes(API_KEY), "snapshots must never contain credentials");
  assert.doesNotMatch(serialized, /Bearer\s/i);
  assert.doesNotMatch(serialized, /-----BEGIN/);
  assert.doesNotMatch(serialized, /"env"/, "snapshots must never contain a raw environment dump");
});
