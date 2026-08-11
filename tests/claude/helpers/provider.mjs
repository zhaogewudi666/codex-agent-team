// Loader and shared assertions for the frozen Claude provider adapter.
//
// The adapter module is loaded dynamically so that a missing implementation
// fails as an explicit RED test assertion instead of an opaque module-load
// crash.

import assert from "node:assert/strict";

import { FakeClaudeCli, flush, streamEvents, toolNames } from "./fake-claude-cli.mjs";
import { assertWorkerResult } from "./schema-validator.mjs";
import { buildTaskPacket, CLAUDE_MODEL } from "./task-packet.mjs";
import { createRepositoryFixture } from "./workspace.mjs";

export const CLAUDE_PROVIDER_MODULE = new URL(
  "../../../src/providers/claude/index.mjs",
  import.meta.url
);

export const PROVIDER_METHODS = ["cancel", "close", "health", "list", "poll", "send", "spawn"];

export const READ_ONLY_OPERATIONS = ["readonly", "ask", "review"];
export const WRITE_OPERATIONS = ["worker"];

export const ERROR_CLASSES = [
  "configuration",
  "capability",
  "authentication",
  "protocol",
  "permission",
  "path_boundary",
  "stale_activation",
  "timeout",
  "cancelled",
  "provider"
];

export const WRITE_TOOLS = ["Write", "Edit", "NotebookEdit"];

export const TEST_IDENTITY = Object.freeze({
  plugin_version: "0.1.0",
  build_commit: "b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1",
  facade_digest: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
});

export async function loadCreateClaudeProvider() {
  let module;
  try {
    module = await import(CLAUDE_PROVIDER_MODULE.href);
  } catch (cause) {
    throw new Error(
      `Unable to import the Claude provider adapter at ${CLAUDE_PROVIDER_MODULE.pathname}: ${cause.message}`,
      { cause }
    );
  }
  assert.equal(
    typeof module.createClaudeProvider,
    "function",
    "the Claude provider module must export createClaudeProvider"
  );
  return module.createClaudeProvider;
}

export async function createProviderUnderTest({ cli, identity = TEST_IDENTITY, ...rest } = {}) {
  const createClaudeProvider = await loadCreateClaudeProvider();
  return createClaudeProvider({
    launchProcess: cli ? cli.launchProcess : undefined,
    identity,
    worktreeObserverFactory: () => ({
      captureBaseline: async () => ({observed_paths: 0, baseline_digest: "a".repeat(64), stats: {hashed_files: 0, hashed_bytes: 0, observation_ms: 0}}),
      captureFinal: async () => ({
        changed_paths: [],
        owned_changes: [],
        outside_owned_changes: [],
        records: [],
        remaining_risks: [],
        baseline_digest: "a".repeat(64),
        final_digest: "a".repeat(64),
        stats: {hashed_files: 0, hashed_bytes: 0, observation_ms: 0}
      }),
      captureStableFinal: async () => ({
        observation: "stable",
        snapshot_count: 2,
        baseline_digest: "a".repeat(64),
        final_digest: "a".repeat(64),
        changed_paths: [],
        owned_changes: [],
        outside_owned_changes: [],
        records: [],
        stats: {hashed_files: 0, hashed_bytes: 0, porcelain_bytes: 0, observed_paths: 0}
      })
    }),
    ...rest
  });
}

/** Rejects the test immediately if the adapter launches any process. */
export const forbiddenLauncher = () => async () => {
  throw new Error("the adapter must not launch a process for this request");
};

export async function rejectsWith(promiseOrThunk, expectedClass, label = "operation") {
  const promise = typeof promiseOrThunk === "function" ? promiseOrThunk() : promiseOrThunk;
  assert.ok(promise instanceof Promise, `${label} must return a promise`);
  let thrown;
  try {
    await promise;
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `${label} must reject`);
  assert.ok(thrown instanceof Error, `${label} must reject with an Error instance`);
  assert.ok(
    ERROR_CLASSES.includes(thrown.class),
    `${label} must reject with a public error class, received ${JSON.stringify(thrown.class)}`
  );
  if (expectedClass) {
    assert.equal(thrown.class, expectedClass, `${label} must reject with the "${expectedClass}" class`);
  }
  return thrown;
}

/**
 * The sanitized payload contract:
 *   { class, provider, operation, method, provider_error_code, safe_parameter_keys,
 *     remediation, message }
 */
export function assertSanitizedErrorPayload(payload, { operation, method, errorClass, secrets = [] } = {}) {
  assert.ok(payload && typeof payload === "object", "a sanitized error payload is required");
  for (const key of [
    "class",
    "provider",
    "operation",
    "method",
    "provider_error_code",
    "safe_parameter_keys",
    "remediation"
  ]) {
    assert.ok(Object.hasOwn(payload, key), `the sanitized payload must expose "${key}"`);
  }
  assert.equal(payload.provider, "claude-code");
  assert.ok(ERROR_CLASSES.includes(payload.class), `unknown error class ${JSON.stringify(payload.class)}`);
  if (errorClass) {
    assert.equal(payload.class, errorClass);
  }
  if (operation) {
    assert.equal(payload.operation, operation);
  }
  if (method) {
    assert.equal(payload.method, method);
  }
  assert.ok(Array.isArray(payload.safe_parameter_keys), "safe_parameter_keys must be an array");
  for (const key of payload.safe_parameter_keys) {
    assert.equal(typeof key, "string", "safe_parameter_keys must only contain parameter names");
  }
  assert.equal(typeof payload.remediation, "string");
  assert.ok(payload.remediation.length > 0, "remediation guidance is required");
  assert.ok(
    payload.provider_error_code === null || typeof payload.provider_error_code === "string",
    "provider_error_code must be a string or null"
  );

  const serialized = JSON.stringify(payload);
  for (const secret of secrets) {
    assert.ok(!serialized.includes(secret), "the sanitized payload must not contain secret values");
  }
  for (const pattern of [/Bearer\s/i, /-----BEGIN/, /authorization/i, /set-cookie/i, /"PATH"/]) {
    assert.doesNotMatch(serialized, pattern, "the sanitized payload must not leak sensitive material");
  }
}

export async function assertSnapshot(snapshot, expected = {}) {
  await assertWorkerResult(snapshot);
  assert.equal(snapshot.attestation.provider, "claude-code");
  assert.equal(snapshot.attestation.inherited_mcp_count, 0);
  assert.equal(snapshot.attestation.protocol, "stream-json");
  for (const [key, value] of Object.entries(expected)) {
    if (key === "attestation") {
      for (const [attestationKey, attestationValue] of Object.entries(value)) {
        assert.deepEqual(
          snapshot.attestation[attestationKey],
          attestationValue,
          `attestation.${attestationKey} mismatch`
        );
      }
      continue;
    }
    assert.equal(snapshot[key], value, `${key} mismatch`);
  }
  return snapshot;
}

/**
 * Starts a read-only session that has emitted its stream-json init event.
 * spawn() must resolve as soon as the CLI is launched, without waiting for the
 * first protocol event.
 */
export async function startSession(t, { operation = "readonly", packetOverrides = {}, providerOptions = {}, emitInit = true } = {}) {
  const workspace = await createRepositoryFixture(t);
  const cli = new FakeClaudeCli();
  const provider = await createProviderUnderTest({ cli, ...providerOptions });
  const isWrite = WRITE_OPERATIONS.includes(operation);
  const packet = buildTaskPacket({
    cwd: isWrite ? workspace.linked : workspace.main,
    worktree: isWrite ? workspace.linked : null,
    operation,
    ...packetOverrides
  });
  const request = { packet, operation, ...(isWrite ? { confirmWriteScope: true } : {}) };
  const spawned = await provider.spawn(request);
  const child = cli.lastChild;
  assert.ok(child, "spawn must launch the Claude Code CLI");

  if (emitInit) {
    await child.emitEvent(
      streamEvents.init({
        model: packet.environment.model ?? CLAUDE_MODEL,
        cwd: isWrite ? workspace.linked : workspace.main,
        tools: toolNames(cli.argsOf(), "--tools"),
        agents: [isWrite ? "bounded-worker" : "bounded-reader"]
      })
    );
    await flush();
  }

  return { workspace, cli, provider, packet, request, spawned, child };
}
