import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {EventEmitter} from "node:events";
import {mkdir, mkdtemp, realpath, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {PassThrough} from "node:stream";
import test from "node:test";

import {validateWorkerResult} from "../../src/contract/index.mjs";
import {AcpTransport, createGrokProvider} from "../../src/providers/grok/index.mjs";
import {computeNativeWriterOwnedPathsDigest, computeNativeWriterProofDigest} from "../../src/shared/native-canary.mjs";

const buildInfo = {
  version: "0.1.0",
  commit: "a".repeat(40),
  digest: "b".repeat(64)
};

const NATIVE_CANARY_MARKER = "CODEX_AGENT_TEAM_GROK_OK";
const NATIVE_CONTINUATION_MARKER = "CODEX_AGENT_TEAM_GROK_CONTINUATION_OK";
const COLLABORATIVE_RESPONSE_BYTES_MAX = 64 * 1024;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return {promise, resolve, reject};
}

function fakeTransportFactory({prompt = deferred(), prompts = null, responseOnPrompt = null, responsesOnPrompt = null, reportProcessExit = true, onStart = null, onRequest = null, onClose = null} = {}) {
  const calls = [];
  const promptQueue = prompts ?? [prompt];
  let promptIndex = 0;
  let updateHandler = () => {};
  const transport = {
    providerVersion: "1.2.3",
    async start(options) {
      calls.push(["start", options]);
      onStart?.(options);
    },
    async request(method, params, timeoutMs) {
      calls.push([method, params, timeoutMs]);
      onRequest?.(method, params, timeoutMs);
      if (method === "initialize") return {authMethods: [{id: "cached_token"}]};
      if (method === "authenticate") return {};
      if (method === "session/new") return {sessionId: "native-session"};
      if (method === "session/prompt") {
        const response = responsesOnPrompt?.[promptIndex] ?? responseOnPrompt;
        if (response) updateHandler({sessionUpdate: "agent_message_chunk", content: {text: response}});
        const nextPrompt = promptQueue[promptIndex++];
        if (!nextPrompt) throw new Error("unexpected extra session/prompt");
        return nextPrompt.promise;
      }
      throw new Error(`unexpected method: ${method}`);
    },
    notify(method, params) {
      calls.push([method, params]);
    },
    onUpdate(handler) {
      updateHandler = handler;
    },
    async close(options) {
      calls.push(["close", options]);
      await onClose?.(options);
      if (reportProcessExit) transport.processExited = true;
    }
  };
  if (reportProcessExit) transport.processExited = false;
  return {
    calls,
    prompt,
    prompts: promptQueue,
    transport,
    emit(update) {
      updateHandler(update);
    }
  };
}

function manualClock(start = 0) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(callback, delay) {
      const id = nextId++;
      timers.set(id, {at: now + Math.max(0, Number(delay) || 0), callback});
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    elapse(milliseconds) {
      now += milliseconds;
    },
    advance(milliseconds) {
      now += milliseconds;
      while (true) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= now)
          .sort((left, right) => left[1].at - right[1].at || left[0] - right[0]);
        if (due.length === 0) break;
        const [id, timer] = due[0];
        timers.delete(id);
        timer.callback();
      }
    },
    pending() {
      return timers.size;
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
    worktreeObserverFactory: observerDouble({changed: false}),
    nativeContinuationProof: ({provider, provider_version, model, protocol}) => ({
      provider,
      provider_version,
      model,
      protocol,
      same_session_send: true
    }),
    randomId: () => "public-session",
    env: {PATH: "/usr/bin", HOME: "/tmp", GROK_MCP_CONFIG: "/private/mcp.json", GROK_MODEL: "wrong-model"},
    ...overrides
  });
}

function stableObservation({outside = false, changed = true} = {}) {
  const changedPaths = outside
    ? ["src/a.mjs", "src/foreign.mjs"]
    : changed ? ["src/a.mjs"] : [];
  return {
    observation: "stable",
    snapshot_count: 2,
    baseline_digest: "a".repeat(64),
    final_digest: outside ? "c".repeat(64) : changed ? "b".repeat(64) : "a".repeat(64),
    changed_paths: changedPaths,
    owned_changes: changed || outside ? ["src/a.mjs"] : [],
    outside_owned_changes: outside ? ["src/foreign.mjs"] : [],
    records: [],
    remaining_risks: [],
    stats: {hashed_files: changedPaths.length, hashed_bytes: changedPaths.length * 9, observation_ms: 2}
  };
}

function observerDouble({outside = false, changed = true, calls = [], onStableFinal = null} = {}) {
  return () => ({
    async captureBaseline() {
      calls.push("baseline");
      return {
        observed_paths: 0,
        baseline_digest: "a".repeat(64),
        stats: {hashed_files: 0, hashed_bytes: 0, observation_ms: 1}
      };
    },
    async captureFinal() {
      calls.push("final");
      const observation = stableObservation({outside, changed});
      return {
        changed_paths: observation.changed_paths,
        owned_changes: observation.owned_changes,
        outside_owned_changes: observation.outside_owned_changes,
        records: [],
        remaining_risks: [],
        stats: observation.stats,
        final_digest: observation.final_digest
      };
    },
    async captureStableFinal() {
      calls.push("final");
      if (typeof onStableFinal === "function") return onStableFinal();
      return stableObservation({outside, changed});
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

function grokPacketV3(cwd) {
  const packet = grokPacketV2(cwd);
  packet.packet_version = 3;
  const content = "Treat recalled routing guidance as candidate context.";
  const item = {
    source_uri: "viking://resources/projects/codex-agent-team/routing.md",
    authority: "candidate",
    content,
    sha256: createHash("sha256").update(content).digest("hex")
  };
  const body = {
    capsule_version: 1,
    project: "codex-agent-team",
    generated_at: "2026-08-04T00:00:00.000Z",
    items: [item]
  };
  packet.context_capsule = {
    ...body,
    digest: createHash("sha256")
      .update("codex-agent-team/context-capsule/v1\0")
      .update(canonicalJson(body))
      .digest("hex")
  };
  return packet;
}

test("route admission rejects partial evidence before probing or starting Grok", async (t) => {
  const repo = await fixture();
  t.after(repo.cleanup);
  const fake = fakeTransportFactory();
  let binaryProbes = 0;
  let admissions = 0;
  const provider = createProvider(fake, {
    probeBinary: async () => { binaryProbes += 1; return {version: "1.2.3"}; },
    admitRoute: async () => { admissions += 1; }
  });
  const packet = grokPacketV3(repo.cwd);
  packet.dispatch.model_catalog_digest = "a".repeat(64);

  await assert.rejects(
    provider.spawn({packet, operation: "readonly"}),
    (error) => error.code === "route_evidence_incomplete"
  );
  assert.equal(admissions, 0);
  assert.equal(binaryProbes, 0);
  assert.deepEqual(fake.calls, []);
});

test("Grok forwards current reserve override evidence to route admission before probing", async (t) => {
  const repo = await fixture();
  t.after(repo.cleanup);
  const fake = fakeTransportFactory();
  let admitted = null;
  const provider = createProvider(fake, {
    admitRoute: async (input) => {
      admitted = input;
      throw Object.assign(new Error("reserved"), {code: "provider_quota_reserved"});
    }
  });
  const packet = grokPacketV3(repo.cwd);
  packet.dispatch.model_catalog_digest = "a".repeat(64);
  packet.dispatch.quota_snapshot_digest = "b".repeat(64);
  packet.dispatch.route_decision_digest = "c".repeat(64);
  const quotaReserveOverride = {
    provider: "grok-build",
    bucket: "weekly",
    invocation_id: "invoke-grok",
    override_id: "override-grok"
  };

  await assert.rejects(
    provider.spawn({packet, operation: "readonly", quotaReserveOverride}),
    (error) => error.code === "provider_quota_reserved"
  );

  assert.deepEqual(admitted?.quotaReserveOverride, quotaReserveOverride);
  assert.deepEqual(fake.calls, []);
});

test("Grok rejects a routed provider version drift before creating or starting transport", async (t) => {
  const repo = await fixture();
  t.after(repo.cleanup);
  const fake = fakeTransportFactory();
  let transports = 0;
  const provider = createProvider(fake, {
    createTransport: () => { transports += 1; return fake.transport; },
    admitRoute: async () => ({
      admitted: true,
      expected_identity: {provider: "grok-build", model: "grok-4.5", provider_version: "9.9.9"}
    })
  });
  const packet = grokPacketV3(repo.cwd);
  packet.dispatch.model_catalog_digest = "a".repeat(64);
  packet.dispatch.quota_snapshot_digest = "b".repeat(64);
  packet.dispatch.route_decision_digest = "c".repeat(64);

  await assert.rejects(
    provider.spawn({packet, operation: "readonly"}),
    (error) => error.code === "route_provider_version_mismatch" && error.kind === "stale_activation"
  );
  assert.equal(transports, 0);
  assert.deepEqual(fake.calls, []);
});

function collaborativeGrokPacket(cwd, operation = "readonly") {
  const packet = grokPacketV3(cwd);
  packet.task_id = `grok-collaborative-${operation}`;
  packet.mode = operation === "worker" ? "EXECUTE" : "SOLVE";
  packet.environment.operation = operation;
  packet.worker_grants.allow_file_edits = operation === "worker";
  packet.repository.worktree = operation === "worker" ? cwd : null;
  packet.ownership.owned_paths = operation === "worker" ? ["src/a.mjs"] : [];
  packet.dispatch.profile = "collaborative";
  packet.budget.continuation = "send";
  return packet;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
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
    injected_mcp_servers: ["repo"],
    candidate_kind: "external-provider",
    capabilities: {
      operations: ["readonly", "worker", "ask", "review", "challenge", "x-search"],
      model_policy: "packet-exact",
      version_policy: "detected-no-exact-pin",
      continuations: ["poll", "restart-with-handoff"],
      repo_tools: ["search", "test", "lint", "build", "diff", "typecheck"]
    },
    health_evidence: {
      cli_probe: "passed",
      native_canary: "not_requested",
      continuation_canary: "not_requested",
      proven_operations: []
    }
  });
});

test("native health performs a bounded ACP canary with the requested exact model identity", async () => {
  const prompts = [deferred(), deferred()];
  const fake = fakeTransportFactory({
    prompts,
    responsesOnPrompt: ["CODEX_AGENT_TEAM_GROK_OK", "CODEX_AGENT_TEAM_GROK_CONTINUATION_OK"]
  });
  prompts[0].resolve({stopReason: "end_turn"});
  prompts[1].resolve({stopReason: "end_turn"});
  const provider = createProvider(fake, {
    nativeCanaryCwd: process.cwd(),
    nativeTimeoutSeconds: 30,
    nativeContinuationProof: null
  });
  const health = await provider.health({native: true, model: "grok-tier-frontier"});
  assert.equal(health.healthy, true);
  assert.equal(health.native_canary.status, "running");
  assert.equal(health.native_canary.attestation.provider, "grok-build");
  assert.equal(health.model, "grok-tier-frontier");
  assert.equal(health.native_canary.attestation.model, "grok-tier-frontier");
  assert.equal(health.native_canary.attestation.inherited_mcp_count, 0);
  assert.equal(health.continuation_canary.session_id, health.native_canary.session_id);
  assert.equal(health.continuation_canary.response, "CODEX_AGENT_TEAM_GROK_CONTINUATION_OK");
  assert.equal(health.continuation_canary.status, "completed");
  assert.equal(health.continuation_canary.provider_status, "completed");
  assert.equal(health.continuation_canary.terminal, true);
  assert.equal(health.continuation_canary.error, null);
  assert.deepEqual(health.capabilities.continuations, ["poll", "restart-with-handoff", "send"]);
  assert.deepEqual(health.continuation_proof, {
    provider: "grok-build",
    provider_version: "1.2.3",
    model: "grok-tier-frontier",
    protocol: "acp",
    same_session_send: true
  });
  assert.deepEqual(health.health_evidence, {
    cli_probe: "passed",
    native_canary: "passed",
    continuation_canary: "passed",
    proven_operations: ["readonly"]
  });
  assert.equal(fake.calls.filter(([method]) => method === "session/new").length, 1);
  assert.deepEqual(
    fake.calls.filter(([method]) => method === "session/prompt").map(([, params]) => params.sessionId),
    ["native-session", "native-session"]
  );
  assert.deepEqual(await provider.list(), {sessions: []});
});

test("Grok native health accepts bounded prose with one trailing marker across both turns and close", async () => {
  const firstResponse = `The read-only native turn completed without reading files.\n${NATIVE_CANARY_MARKER}\n`;
  const continuationResponse = `The same native session completed its continuation.\n${NATIVE_CONTINUATION_MARKER}\n`;
  const prompts = [deferred(), deferred()];
  const fake = fakeTransportFactory({prompts, responsesOnPrompt: [firstResponse, continuationResponse]});
  prompts[0].resolve({stopReason: "end_turn"});
  prompts[1].resolve({stopReason: "end_turn"});
  const provider = createProvider(fake, {
    nativeCanaryCwd: process.cwd(),
    nativeTimeoutSeconds: 30,
    nativeContinuationProof: null
  });

  const health = await provider.health({native: true, model: "grok-tier-frontier"});

  assert.equal(health.healthy, true);
  assert.equal(health.native_canary.response, firstResponse);
  assert.equal(health.continuation_canary.response, continuationResponse);
  assert.equal(health.continuation_canary.status, "completed");
  assert.equal(health.continuation_canary.terminal, true);
  assert.deepEqual(health.health_evidence, {
    cli_probe: "passed",
    native_canary: "passed",
    continuation_canary: "passed",
    proven_operations: ["readonly"]
  });
  assert.equal(health.continuation_canary.session_id, health.native_canary.session_id);
  assert.deepEqual(health.capabilities.continuations, ["poll", "restart-with-handoff", "send"]);
});

test("Grok native health accepts UTF-8 marker responses at the exact collaborative byte cap", async () => {
  const atCap = (marker) => {
    const multibytePrefix = "界";
    const fillerBytes = COLLABORATIVE_RESPONSE_BYTES_MAX
      - Buffer.byteLength(multibytePrefix)
      - Buffer.byteLength(marker);
    return `${multibytePrefix}${"x".repeat(fillerBytes)}${marker}`;
  };
  const firstResponse = atCap(NATIVE_CANARY_MARKER);
  const continuationResponse = atCap(NATIVE_CONTINUATION_MARKER);
  assert.equal(Buffer.byteLength(firstResponse), COLLABORATIVE_RESPONSE_BYTES_MAX);
  assert.equal(Buffer.byteLength(continuationResponse), COLLABORATIVE_RESPONSE_BYTES_MAX);
  const prompts = [deferred(), deferred()];
  const fake = fakeTransportFactory({prompts, responsesOnPrompt: [firstResponse, continuationResponse]});
  prompts[0].resolve({stopReason: "end_turn"});
  prompts[1].resolve({stopReason: "end_turn"});
  const provider = createProvider(fake, {
    nativeCanaryCwd: process.cwd(),
    nativeTimeoutSeconds: 30,
    nativeContinuationProof: null
  });

  const health = await provider.health({native: true});

  assert.equal(health.healthy, true);
  assert.equal(health.health_evidence.native_canary, "passed");
  assert.equal(health.health_evidence.continuation_canary, "passed");
  assert.equal(health.continuation_canary.response, continuationResponse);
});

test("Grok native health rejects ambiguous or unbounded marker responses at every boundary", async (t) => {
  const invalidResponses = (expected, other) => [
    ["duplicate", `${expected}\n${expected}`],
    ["cross-stage", `${other}\n${expected}`],
    ["trailing-text", `${expected}\nnot-terminal`],
    ["oversize", `${"x".repeat(COLLABORATIVE_RESPONSE_BYTES_MAX)}${expected}`],
    ["control", `prefix\u0000${expected}`]
  ];

  for (const [name, response] of invalidResponses(NATIVE_CANARY_MARKER, NATIVE_CONTINUATION_MARKER)) {
    await t.test(`first ${name}`, async () => {
      const prompts = [deferred(), deferred()];
      const fake = fakeTransportFactory({prompts, responsesOnPrompt: [response, NATIVE_CONTINUATION_MARKER]});
      prompts[0].resolve({stopReason: "end_turn"});
      prompts[1].resolve({stopReason: "end_turn"});
      const provider = createProvider(fake, {nativeCanaryCwd: process.cwd(), nativeTimeoutSeconds: 30, nativeContinuationProof: null});

      const health = await provider.health({native: true});

      assert.equal(health.healthy, false);
      assert.equal(health.health_evidence.native_canary, "failed");
      assert.equal(health.health_evidence.continuation_canary, "failed");
      assert.equal(Object.hasOwn(health, "continuation_proof"), false);
    });
  }

  for (const [name, response] of invalidResponses(NATIVE_CONTINUATION_MARKER, NATIVE_CANARY_MARKER)) {
    await t.test(`second ${name}`, async () => {
      const prompts = [deferred(), deferred()];
      const fake = fakeTransportFactory({prompts, responsesOnPrompt: [NATIVE_CANARY_MARKER, response]});
      prompts[0].resolve({stopReason: "end_turn"});
      prompts[1].resolve({stopReason: "end_turn"});
      const provider = createProvider(fake, {nativeCanaryCwd: process.cwd(), nativeTimeoutSeconds: 30, nativeContinuationProof: null});

      const health = await provider.health({native: true});

      assert.equal(health.healthy, true);
      assert.equal(health.health_evidence.native_canary, "passed");
      assert.equal(health.health_evidence.continuation_canary, "failed");
      assert.equal(Object.hasOwn(health, "continuation_proof"), false);
    });
  }

  for (const [name, response] of invalidResponses(NATIVE_CONTINUATION_MARKER, NATIVE_CANARY_MARKER)) {
    await t.test(`final ${name}`, async () => {
      const prompts = [deferred(), deferred()];
      const fake = fakeTransportFactory({prompts, responsesOnPrompt: [NATIVE_CANARY_MARKER, NATIVE_CONTINUATION_MARKER]});
      prompts[0].resolve({stopReason: "end_turn"});
      prompts[1].resolve({stopReason: "end_turn"});
      const provider = createProvider(fake, {nativeCanaryCwd: process.cwd(), nativeTimeoutSeconds: 30, nativeContinuationProof: null});
      const close = provider.close;
      provider.close = async (request) => {
        const responseBytes = Buffer.byteLength(response);
        return {
          ...(await close(request)),
          response,
          response_summary: {
            total_bytes: responseBytes,
            returned_bytes: responseBytes,
            truncated: false,
            sha256: createHash("sha256").update(response).digest("hex")
          }
        };
      };

      const health = await provider.health({native: true});

      assert.equal(health.healthy, true);
      assert.equal(health.health_evidence.native_canary, "passed");
      assert.equal(health.health_evidence.continuation_canary, "failed");
      assert.equal(Object.hasOwn(health, "continuation_proof"), false);
    });
  }
});

test("Grok native health withholds send when graceful close cannot prove process quiescence", async () => {
  const prompts = [deferred(), deferred()];
  const fake = fakeTransportFactory({
    prompts,
    responsesOnPrompt: ["CODEX_AGENT_TEAM_GROK_OK", "CODEX_AGENT_TEAM_GROK_CONTINUATION_OK"]
  });
  fake.transport.close = async (options) => {
    fake.calls.push(["close", options]);
    // Deliberately leave processExited false.
  };
  prompts[0].resolve({stopReason: "end_turn"});
  prompts[1].resolve({stopReason: "end_turn"});
  const provider = createProvider(fake, {
    nativeCanaryCwd: process.cwd(),
    nativeTimeoutSeconds: 30,
    nativeContinuationProof: null
  });

  const health = await provider.health({native: true});

  assert.equal(health.healthy, true);
  assert.equal(health.health_evidence.native_canary, "passed");
  assert.equal(health.health_evidence.continuation_canary, "failed");
  assert.deepEqual(health.capabilities.continuations, ["poll", "restart-with-handoff"]);
  assert.equal(Object.hasOwn(health, "continuation_proof"), false);
  assert.ok(health.continuation_canary, JSON.stringify(health));
  assert.equal(health.continuation_canary.status, "failed");
  assert.equal(health.continuation_canary.terminal, true);
  assert.ok(health.continuation_canary.error);
});

test("Grok native health rechecks the read-only directory after graceful close", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const prompts = [deferred(), deferred()];
  const fake = fakeTransportFactory({
    prompts,
    responsesOnPrompt: ["CODEX_AGENT_TEAM_GROK_OK", "CODEX_AGENT_TEAM_GROK_CONTINUATION_OK"],
    onClose: () => writeFile(join(cwd, "late-mutation.txt"), "changed during close")
  });
  prompts[0].resolve({stopReason: "end_turn"});
  prompts[1].resolve({stopReason: "end_turn"});
  const provider = createProvider(fake, {
    nativeCanaryCwd: cwd,
    nativeTimeoutSeconds: 30,
    nativeContinuationProof: null
  });

  const health = await provider.health({native: true});

  assert.equal(health.healthy, true);
  assert.equal(health.health_evidence.native_canary, "passed");
  assert.equal(health.health_evidence.continuation_canary, "failed");
  assert.equal(health.continuation_canary.status, "completed");
  assert.equal(health.continuation_canary.error, null);
  assert.deepEqual(health.capabilities.continuations, ["poll", "restart-with-handoff"]);
  assert.equal(Object.hasOwn(health, "continuation_proof"), false);
  assert.match(health.continuation_error, /modified|fixture|directory/i);
});

test("Grok native health rejects a transport identity that conflicts with the binary probe", async () => {
  const prompts = [deferred(), deferred()];
  const fake = fakeTransportFactory({
    prompts,
    responsesOnPrompt: ["CODEX_AGENT_TEAM_GROK_OK", "CODEX_AGENT_TEAM_GROK_CONTINUATION_OK"]
  });
  fake.transport.providerVersion = "9.9.9";
  prompts[0].resolve({stopReason: "end_turn"});
  prompts[1].resolve({stopReason: "end_turn"});
  const provider = createProvider(fake, {
    nativeCanaryCwd: process.cwd(),
    nativeTimeoutSeconds: 30,
    nativeContinuationProof: null
  });

  const health = await provider.health({native: true});

  assert.equal(health.provider_version, "1.2.3");
  assert.equal(health.healthy, false);
  assert.equal(health.health_evidence.native_canary, "failed");
  assert.deepEqual(health.capabilities.continuations, ["poll", "restart-with-handoff"]);
  assert.equal(Object.hasOwn(health, "continuation_proof"), false);
});

test("a successful private Grok canary admits the same exact runtime identity without packet proof", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const canaryPrompts = [deferred(), deferred()];
  const canary = fakeTransportFactory({
    prompts: canaryPrompts,
    responsesOnPrompt: ["CODEX_AGENT_TEAM_GROK_OK", "CODEX_AGENT_TEAM_GROK_CONTINUATION_OK"]
  });
  const runtime = fakeTransportFactory();
  canaryPrompts[0].resolve({stopReason: "end_turn"});
  canaryPrompts[1].resolve({stopReason: "end_turn"});
  const transports = [canary.transport, runtime.transport];
  const provider = createGrokProvider({
    buildInfo,
    binary: "/opt/grok/bin/grok",
    model: "grok-4.5",
    createTransport: () => transports.shift(),
    probeBinary: async () => ({version: "1.2.3"}),
    verifyLinkedWorktree: async () => true,
    worktreeObserverFactory: observerDouble({changed: false}),
    randomId: (() => {
      let index = 0;
      return () => `private-proof-${++index}`;
    })(),
    nativeCanaryCwd: cwd,
    nativeTimeoutSeconds: 30,
    env: {PATH: "/usr/bin", HOME: "/tmp"}
  });

  assert.equal((await provider.health({native: true})).health_evidence.continuation_canary, "passed");
  const started = await provider.spawn({packet: collaborativeGrokPacket(cwd), operation: "readonly"});
  runtime.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  const boundary = await provider.poll({session_id: started.session_id});
  assert.equal(boundary.continuable, true, "only the exact cached provider/model/protocol proof admits send");
});

test("a failed second native Grok turn preserves one-shot health but withholds send", async () => {
  const prompts = [deferred(), deferred()];
  const fake = fakeTransportFactory({
    prompts,
    responsesOnPrompt: ["CODEX_AGENT_TEAM_GROK_OK", "wrong-second-marker"]
  });
  prompts[0].resolve({stopReason: "end_turn"});
  prompts[1].resolve({stopReason: "end_turn"});
  const provider = createProvider(fake, {
    nativeCanaryCwd: process.cwd(),
    nativeTimeoutSeconds: 30,
    nativeContinuationProof: null
  });

  const health = await provider.health({native: true});

  assert.equal(health.healthy, true);
  assert.equal(health.health_evidence.native_canary, "passed");
  assert.equal(health.health_evidence.continuation_canary, "failed");
  assert.deepEqual(health.capabilities.continuations, ["poll", "restart-with-handoff"]);
  assert.equal(Object.hasOwn(health, "continuation_proof"), false);
});

test("readonly spawn uses official ACP stdio with one packet-bound repo MCP and no inheritance", async (t) => {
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
  assert.equal(sessionNew[1].mcpServers.length, 1);
  assert.equal(sessionNew[1].mcpServers[0].name, "repo");
  assert.equal(sessionNew[1].mcpServers[0].command, process.execPath);
  assert.deepEqual(sessionNew[1].mcpServers[0].args.slice(-4), ["--cwd", canonicalCwd, "--tools", "search,diff"]);
  assert.deepEqual(sessionNew[1].mcpServers[0].env, []);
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
  assert.deepEqual(completed.attestation.injected_mcp_servers, ["repo"]);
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
  assert.deepEqual(sessionNew[1].mcpServers[0].args.slice(-4), [
    "--cwd", canonicalCwd, "--tools", "search,test,lint,build,diff,typecheck"
  ]);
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
  const provider = createProvider(fake, {worktreeObserverFactory: observerDouble({outside: true})});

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
  const provider = createProvider(fake, {
    worktreeObserverFactory: null,
    collectChangedPaths: async () => { throw new Error("git status failed"); }
  });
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
  const provider = createProvider(fake, {worktreeObserverFactory: observerDouble()});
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

test("native writer health extends readonly proof through one provider-owned canary", async () => {
  const prompts = [deferred(), deferred()];
  const fake = fakeTransportFactory({
    prompts,
    responsesOnPrompt: ["CODEX_AGENT_TEAM_GROK_OK", "CODEX_AGENT_TEAM_GROK_CONTINUATION_OK"]
  });
  prompts[0].resolve({stopReason: "end_turn"});
  prompts[1].resolve({stopReason: "end_turn"});
  const calls = [];
  let proof = null;
  const provider = createProvider(fake, {
    nativeCanaryCwd: process.cwd(),
    nativeWriterCanary: async (input) => {
      calls.push(input);
      const body = {
        proof_version: 1, operation: "worker", provider: input.provider, provider_version: input.providerVersion,
        model: input.model, protocol: input.protocol, plugin_version: input.buildInfo.version, build_commit: input.buildInfo.commit,
        facade_digest: input.buildInfo.digest, packet_digest: "1".repeat(64), base_sha: "2".repeat(40),
        worktree_identity_digest: "3".repeat(64), owned_paths: ["src/value.mjs"], owned_paths_digest: computeNativeWriterOwnedPathsDigest(),
        acceptance_digest: "5".repeat(64), final_result_digest: "6".repeat(64), deliberate_mcp_servers: ["repo"], same_session_turns: 2
      };
      proof = {...body, proof_digest: computeNativeWriterProofDigest(body)};
      return proof;
    }
  });
  const health = await provider.health({native: true, model: "grok-4.5", operation: "worker"});
  assert.equal(health.healthy, true);
  assert.equal(health.health_evidence.worker_canary, "passed");
  assert.deepEqual(health.health_evidence.proven_operations, ["readonly", "worker"]);
  assert.deepEqual(health.writer_proof, proof);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].provider, "grok-build");
  assert.equal(calls[0].model, "grok-4.5");
});

test("Grok keeps an invalid candidate writer proof private on health failure", async () => {
  const prompts = [deferred(), deferred()];
  const fake = fakeTransportFactory({
    prompts,
    responsesOnPrompt: ["CODEX_AGENT_TEAM_GROK_OK", "CODEX_AGENT_TEAM_GROK_CONTINUATION_OK"]
  });
  prompts[0].resolve({stopReason: "end_turn"});
  prompts[1].resolve({stopReason: "end_turn"});
  const secret = "candidate-secret-must-not-escape";
  const privatePath = "/tmp/candidate-writer-private-path";
  const provider = createProvider(fake, {
    nativeCanaryCwd: process.cwd(),
    nativeWriterCanary: async () => ({
      proof_digest: "invalid",
      private_path: privatePath,
      api_token: secret,
      unbounded_candidate: "x".repeat(200_000)
    })
  });

  const health = await provider.health({native: true, model: "grok-4.5", operation: "worker"});
  const serialized = JSON.stringify(health);
  assert.equal(health.healthy, false);
  assert.equal(health.health_evidence.worker_canary, "failed");
  assert.equal(Object.hasOwn(health, "writer_proof"), false);
  assert.doesNotMatch(serialized, /candidate-secret-must-not-escape|candidate-writer-private-path|unbounded_candidate/);
});

test("Grok health rejects writer operation without native mode and keeps ordinary health write-free", async () => {
  let writerCalls = 0;
  const provider = createProvider(fakeTransportFactory(), {nativeWriterCanary: async () => { writerCalls += 1; }});
  assert.equal((await provider.health()).healthy, true);
  assert.equal(writerCalls, 0);
  const invalid = await provider.health({operation: "worker"});
  assert.equal(invalid.healthy, false);
  assert.match(String(invalid.error), /native=true/i);
  assert.equal(writerCalls, 0);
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
  assert.equal(closed.status, "completed");
  assert.deepEqual(await provider.list(), {sessions: []});
});

test("collaborative Grok sends two isolated turns through one retained ACP session", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const clock = manualClock();
  const prompts = [deferred(), deferred()];
  const fake = fakeTransportFactory({prompts});
  const provider = createProvider(fake, {clock});
  const packet = collaborativeGrokPacket(await realpath(cwd));
  packet.budget.timeout_seconds = 30;

  const started = await provider.spawn({packet, operation: "readonly"});
  fake.emit({sessionUpdate: "agent_message_chunk", content: {text: "turn-one token=first-secret"}});
  prompts[0].resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  const firstBoundary = await provider.poll({session_id: started.session_id});
  assert.equal(firstBoundary.status, "running");
  assert.equal(firstBoundary.provider_status, "running");
  assert.equal(firstBoundary.terminal, false);
  assert.equal(firstBoundary.continuable, true);
  assert.equal(firstBoundary.response, "turn-one token=[REDACTED]");
  assert.deepEqual(firstBoundary.turn, {
    index: 1,
    state: "awaiting_input",
    request_sha256: firstBoundary.turn.request_sha256,
    response_sha256: createHash("sha256").update("turn-one token=[REDACTED]").digest("hex"),
    stop_reason: "end_turn",
    turns_remaining: 11
  });
  assert.match(firstBoundary.turn.request_sha256, /^[0-9a-f]{64}$/);
  assert.doesNotThrow(() => validateWorkerResult(packet, firstBoundary));
  assert.equal(fake.calls.filter(([method]) => method === "initialize").length, 1);
  assert.equal(fake.calls.filter(([method]) => method === "session/new").length, 1);
  assert.equal(fake.calls.filter(([method]) => method === "close").length, 0);

  const followUp = "Use the first result and continue. 继续。";
  const sent = await provider.send({session_id: started.session_id, message: followUp});
  assert.equal(sent.turn.index, 2);
  assert.equal(sent.turn.state, "open");
  assert.equal(sent.response, "turn-one token=[REDACTED]");
  assert.equal(sent.turn.request_sha256, createHash("sha256").update(Buffer.from(followUp, "utf8")).digest("hex"));
  await assert.rejects(
    provider.send({session_id: started.session_id, message: "This must not race."}),
    (error) => error.kind === "capability" && error.code === "turn_in_flight"
  );
  await assert.rejects(
    provider.close({session_id: started.session_id}),
    (error) => error.kind === "capability" && error.code === "session_busy"
  );
  const promptCalls = fake.calls.filter(([method]) => method === "session/prompt");
  assert.equal(promptCalls.length, 2);
  assert.deepEqual(promptCalls.map(([, params]) => params.sessionId), ["native-session", "native-session"]);
  assert.equal(promptCalls[1][1].prompt[0].text, followUp);

  fake.emit({sessionUpdate: "agent_message_chunk", content: {text: "turn-two"}});
  prompts[1].resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));
  const secondBoundary = await provider.poll({
    session_id: started.session_id,
    after_revision: firstBoundary.revision,
    wait_seconds: 0
  });
  assert.equal(secondBoundary.status, "running");
  assert.equal(secondBoundary.continuable, true);
  assert.equal(secondBoundary.turn.index, 2);
  assert.equal(secondBoundary.turn.state, "awaiting_input");
  assert.equal(secondBoundary.turn.response_sha256, createHash("sha256").update("turn-two").digest("hex"));
  assert.ok(secondBoundary.events.some((event) =>
    event.kind === "turn_started"
      && event.payload.index === 2
      && event.payload.request_sha256 === sent.turn.request_sha256));
  assert.ok(secondBoundary.events.some((event) =>
    event.kind === "turn_output"
      && event.payload.from_byte === 0
      && event.payload.index === 2
      && event.payload.text === "turn-two"));
  assert.ok(secondBoundary.events.some((event) =>
    event.kind === "turn_completed"
      && event.payload.index === 2
      && event.payload.response_sha256 === secondBoundary.turn.response_sha256
      && event.payload.stop_reason === "end_turn"));
  const retained = await provider.poll({session_id: started.session_id});
  assert.equal(retained.response, "turn-two");

  const closed = await provider.close({session_id: started.session_id});
  assert.equal(closed.status, "completed");
  assert.equal(closed.terminal, true);
  assert.equal(closed.continuable, false);
  assert.equal(closed.turn.state, "final");
  assert.equal(fake.calls.filter(([method]) => method === "close").length, 1);
  assert.deepEqual(fake.calls.find(([method]) => method === "close"), ["close", {graceful: true}]);
  assert.equal(fake.calls.filter(([method]) => method === "session/cancel").length, 0);
  assert.equal(clock.pending(), 0, "graceful close must disarm the immutable deadline");
  clock.advance(30_000);
  assert.equal(fake.calls.filter(([method]) => method === "close").length, 1);
  await assert.rejects(
    provider.close({session_id: started.session_id}),
    (error) => error.kind === "stale_activation"
  );
});

test("collaborative Grok rejects invalid follow-up bytes before opening another turn", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  const started = await provider.spawn({packet: collaborativeGrokPacket(cwd), operation: "readonly"});
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  for (const message of ["   \n", "bad\u0000control"]) {
    await assert.rejects(
      provider.send({session_id: started.session_id, message}),
      (error) => error.kind === "configuration" && error.code === "message_invalid"
    );
  }
  await assert.rejects(
    provider.send({session_id: started.session_id, message: "🙂".repeat(5_000)}),
    (error) => error.kind === "configuration" && error.code === "message_too_large"
  );
  assert.equal(fake.calls.filter(([method]) => method === "session/prompt").length, 1);
});

test("collaborative Grok uses the remaining immutable deadline and times out while awaiting input", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const clock = manualClock(1_000);
  const prompts = [deferred(), deferred()];
  const observerCalls = [];
  const fake = fakeTransportFactory({
    prompts,
    onRequest(method) {
      if (method === "session/new") clock.advance(7_000);
    }
  });
  const provider = createProvider(fake, {
    clock,
    worktreeObserverFactory: observerDouble({changed: false, calls: observerCalls})
  });
  const packet = collaborativeGrokPacket(cwd, "worker");
  packet.budget.timeout_seconds = 30;
  const started = await provider.spawn({packet, operation: "worker", confirm_write_scope: true});
  const promptCalls = () => fake.calls.filter(([method]) => method === "session/prompt");
  assert.equal(promptCalls()[0][2], 23_000);

  prompts[0].resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await provider.poll({session_id: started.session_id})).turn.state, "awaiting_input");

  clock.advance(8_000);
  await provider.send({session_id: started.session_id, message: "Continue within the original deadline."});
  assert.equal(promptCalls()[1][2], 15_000);
  prompts[1].resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await provider.poll({session_id: started.session_id})).turn.state, "awaiting_input");

  clock.advance(15_000);
  const failed = await provider.poll({session_id: started.session_id});
  assert.equal(failed.status, "failed");
  assert.equal(failed.provider_status, "failed");
  assert.equal(failed.terminal, true);
  assert.equal(failed.continuable, false);
  assert.equal(failed.turn.state, "final");
  assert.equal(failed.error.kind, "timeout");
  assert.equal(failed.error.failure_reason, "budget_timeout");
  assert.deepEqual(observerCalls, ["baseline", "final"]);
  assert.equal(fake.calls.filter(([method]) => method === "session/cancel").length, 1);
  assert.equal(fake.calls.filter(([method]) => method === "close").length, 1);

  const closed = await provider.close({session_id: started.session_id});
  assert.equal(closed.status, "failed");
  assert.equal(fake.calls.filter(([method]) => method === "close").length, 1);
});

test("Grok arms one immutable deadline before handshake and spends it across every request", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const clock = manualClock(1_000);
  let timerWasArmedAtInitialize = false;
  const fake = fakeTransportFactory({
    onStart() {
      clock.elapse(2_000);
    },
    onRequest(method) {
      if (method === "initialize") timerWasArmedAtInitialize = clock.pending() === 1;
      if (method === "initialize") clock.elapse(4_000);
      if (method === "authenticate") clock.elapse(5_000);
      if (method === "session/new") clock.elapse(6_000);
    }
  });
  const provider = createProvider(fake, {clock});
  const packet = collaborativeGrokPacket(cwd);
  packet.budget.timeout_seconds = 30;

  await provider.spawn({packet, operation: "readonly"});

  assert.equal(timerWasArmedAtInitialize, true);
  assert.deepEqual(
    fake.calls
      .filter(([method]) => ["initialize", "authenticate", "session/new", "session/prompt"].includes(method))
      .map(([method, , timeoutMs]) => [method, timeoutMs]),
    [
      ["initialize", 28_000],
      ["authenticate", 24_000],
      ["session/new", 19_000],
      ["session/prompt", 13_000]
    ]
  );
});

test("elapsed immutable deadline beats a prompt result before the timer callback runs", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const clock = manualClock();
  const fake = fakeTransportFactory({responseOnPrompt: "must-not-be-accepted"});
  const provider = createProvider(fake, {clock});
  const packet = collaborativeGrokPacket(cwd);
  packet.budget.timeout_seconds = 30;
  const started = await provider.spawn({packet, operation: "readonly"});

  clock.elapse(30_000);
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  const failed = await provider.poll({session_id: started.session_id});
  assert.equal(failed.status, "failed");
  assert.equal(failed.accepted, false);
  assert.equal(failed.error.failure_reason, "budget_timeout");
  assert.notEqual(failed.turn.response_sha256, createHash("sha256").update("must-not-be-accepted").digest("hex"));
});

test("handshake rejection caused by deadline cleanup preserves budget_timeout as the atomic winner", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const clock = manualClock();
  const initializeStarted = deferred();
  const initialize = deferred();
  const fake = fakeTransportFactory();
  fake.transport.request = (method, params, timeoutMs) => {
    fake.calls.push([method, params, timeoutMs]);
    if (method !== "initialize") throw new Error(`unexpected method: ${method}`);
    initializeStarted.resolve();
    return initialize.promise;
  };
  fake.transport.close = async (options) => {
    fake.calls.push(["close", options]);
    fake.transport.processExited = true;
    const error = new Error("Grok ACP transport closed during initialize.");
    error.kind = "cancelled";
    error.method = "initialize";
    initialize.reject(error);
  };
  const provider = createProvider(fake, {clock});
  const packet = collaborativeGrokPacket(cwd);
  packet.budget.timeout_seconds = 30;
  const spawning = provider.spawn({packet, operation: "readonly"});
  await initializeStarted.promise;

  clock.advance(30_000);

  await assert.rejects(
    spawning,
    (error) => error.kind === "timeout"
      && error.code === "budget_timeout"
      && error.failure_reason === "budget_timeout"
      && error.method === "session/prompt"
  );
});

test("collaborative Grok requires an exact factory proof before advertising or sending continuation", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake, {
    nativeContinuationProof: () => ({
      provider: "grok-build",
      provider_version: "different-version",
      model: "grok-4.5",
      protocol: "acp",
      same_session_send: true
    })
  });
  const packet = collaborativeGrokPacket(cwd);
  const started = await provider.spawn({
    packet,
    operation: "readonly",
    nativeContinuationProof: {
      provider: "grok-build",
      provider_version: "1.2.3",
      model: "grok-4.5",
      protocol: "acp",
      same_session_send: true
    }
  });
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  const boundary = await provider.poll({session_id: started.session_id});
  assert.equal(boundary.turn.state, "awaiting_input");
  assert.equal(boundary.continuable, false);
  await assert.rejects(
    provider.send({session_id: started.session_id, message: "Packet data cannot mint proof."}),
    (error) => error.kind === "capability" && error.code === "continuation_unavailable"
  );
});

test("collaborative Grok continuation requires a live retained transport", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  const started = await provider.spawn({packet: collaborativeGrokPacket(cwd), operation: "readonly"});
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));
  fake.transport.processExited = true;

  const boundary = await provider.poll({session_id: started.session_id});
  assert.equal(boundary.turn.state, "awaiting_input");
  assert.equal(boundary.continuable, false);
  await assert.rejects(
    provider.send({session_id: started.session_id, message: "A dead transport cannot continue."}),
    (error) => error.kind === "capability" && error.code === "continuation_unavailable"
  );
});

test("an elapsed Grok deadline wins a simultaneous boundary close before its timer callback", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const clock = manualClock();
  const fake = fakeTransportFactory();
  const provider = createProvider(fake, {clock});
  const packet = collaborativeGrokPacket(cwd);
  packet.budget.timeout_seconds = 30;
  const started = await provider.spawn({packet, operation: "readonly"});
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));
  clock.elapse(30_000);

  const closed = await provider.close({session_id: started.session_id});
  assert.equal(closed.status, "failed");
  assert.equal(closed.error.failure_reason, "budget_timeout");
  assert.equal(fake.calls.filter(([method]) => method === "session/cancel").length, 1);
  assert.deepEqual(fake.calls.find(([method]) => method === "close"), ["close", {graceful: false}]);
});

test("Grok permission updates are active-turn and native-session bound", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  const started = await provider.spawn({packet: collaborativeGrokPacket(cwd), operation: "readonly"});

  fake.emit({sessionUpdate: "waiting_permission", sessionId: "native-session"});
  assert.equal((await provider.poll({session_id: started.session_id})).status, "waiting_permission");
  fake.emit({
    sessionUpdate: "permission_allowed",
    sessionId: "native-session",
    toolCallId: "call-1",
    reason: "packet_bound_allow_once"
  });
  const restored = await provider.poll({session_id: started.session_id});
  assert.equal(restored.status, "running");
  assert.equal(restored.provider_status, "running");
  assert.equal(restored.turn.state, "open");

  fake.emit({
    sessionUpdate: "permission_allowed",
    sessionId: "wrong-native-session",
    toolCallId: "call-2",
    reason: "packet_bound_allow_once"
  });
  const failed = await provider.poll({session_id: started.session_id});
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.kind, "protocol");
  assert.equal(failed.error.failure_reason, "protocol");
  assert.equal(fake.calls.filter(([method]) => method === "session/cancel").length, 1);

  const inactivePrompt = deferred();
  const inactiveFake = fakeTransportFactory({prompt: inactivePrompt});
  const inactiveProvider = createProvider(inactiveFake);
  const inactiveStarted = await inactiveProvider.spawn({
    packet: collaborativeGrokPacket(cwd),
    operation: "readonly"
  });
  inactivePrompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await inactiveProvider.poll({session_id: inactiveStarted.session_id})).turn.state, "awaiting_input");
  inactiveFake.emit({
    sessionUpdate: "permission_allowed",
    sessionId: "native-session",
    toolCallId: "call-after-boundary",
    reason: "packet_bound_allow_once"
  });
  const inactiveFailed = await inactiveProvider.poll({session_id: inactiveStarted.session_id});
  assert.equal(inactiveFailed.status, "failed");
  assert.equal(inactiveFailed.error.kind, "protocol");
  assert.equal(inactiveFailed.error.code, "permission_inactive_turn");
});

test("provider-wide shutdown cancels an awaiting-input Grok session and finalizes once", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const observerCalls = [];
  const fake = fakeTransportFactory();
  const provider = createProvider(fake, {
    worktreeObserverFactory: observerDouble({changed: false, calls: observerCalls})
  });
  const started = await provider.spawn({
    packet: collaborativeGrokPacket(cwd, "worker"),
    operation: "worker",
    confirm_write_scope: true
  });
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await provider.poll({session_id: started.session_id})).turn.state, "awaiting_input");

  assert.deepEqual(await provider.close(), {closed: true});
  assert.deepEqual(await provider.list(), {sessions: []});
  assert.deepEqual(observerCalls, ["baseline", "final"]);
  assert.equal(fake.calls.filter(([method]) => method === "session/cancel").length, 1);
  assert.equal(fake.calls.filter(([method]) => method === "close").length, 1);
});

test("provider-wide shutdown latches before cleanup and rejects concurrent spawn and send", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const closeStarted = deferred();
  const releaseClose = deferred();
  const fake = fakeTransportFactory();
  const originalClose = fake.transport.close.bind(fake.transport);
  fake.transport.close = async (options) => {
    closeStarted.resolve();
    await releaseClose.promise;
    return originalClose(options);
  };
  const provider = createProvider(fake);
  const started = await provider.spawn({packet: collaborativeGrokPacket(cwd), operation: "readonly"});
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  const shutdown = provider.close();
  await closeStarted.promise;
  await assert.rejects(
    provider.spawn({packet: collaborativeGrokPacket(cwd), operation: "readonly"}),
    (error) => error.kind === "capability" && error.code === "adapter_shutdown"
  );
  await assert.rejects(
    provider.send({session_id: started.session_id, message: "Must not race shutdown."}),
    (error) => error.kind === "capability" && error.code === "adapter_shutdown"
  );

  releaseClose.resolve();
  assert.deepEqual(await shutdown, {closed: true});
  await assert.rejects(
    provider.spawn({packet: collaborativeGrokPacket(cwd), operation: "readonly"}),
    (error) => error.kind === "capability" && error.code === "adapter_shutdown"
  );
});

test("provider-wide shutdown attempts every transport and throws the first sanitized close failure", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const first = fakeTransportFactory();
  const second = fakeTransportFactory();
  first.transport.close = async (options) => {
    first.calls.push(["close", options]);
    throw new Error("transport failed token=first-secret");
  };
  const transports = [first.transport, second.transport];
  let nextId = 0;
  const provider = createGrokProvider({
    buildInfo,
    binary: "/opt/grok/bin/grok",
    model: "grok-4.5",
    createTransport: () => transports.shift(),
    probeBinary: async () => ({version: "1.2.3"}),
    verifyLinkedWorktree: async () => true,
    worktreeObserverFactory: observerDouble({changed: false}),
    randomId: () => `public-session-${++nextId}`,
    env: {PATH: "/usr/bin", HOME: "/tmp"}
  });
  await provider.spawn({operation: "readonly", task: "First", cwd, model: "grok-4.5"});
  await provider.spawn({operation: "readonly", task: "Second", cwd, model: "grok-4.5"});

  await assert.rejects(
    provider.close(),
    (error) => error.failure_reason === "transport"
      && error.method === "close"
      && !error.message.includes("first-secret")
  );
  assert.equal(first.calls.filter(([method]) => method === "close").length, 1);
  assert.equal(second.calls.filter(([method]) => method === "close").length, 1);
  assert.deepEqual(await provider.list(), {sessions: []});
});

test("readonly completion fails closed when transport quiescence is unproved", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory({reportProcessExit: false});
  const provider = createProvider(fake);
  await provider.spawn({operation: "readonly", task: "Inspect", cwd, model: "grok-4.5"});
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  const failed = await provider.poll({session_id: "public-session"});
  assert.equal(failed.status, "failed");
  assert.equal(failed.provider_status, "failed");
  assert.equal(failed.accepted, false);
  assert.equal(failed.error.failure_reason, "transport");
  assert.equal(failed.error.method, "close");
});

test("closing an accepted worker preserves a contract-valid completed terminal snapshot", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake, {worktreeObserverFactory: observerDouble({changed: false})});
  const packet = grokPacket(await realpath(cwd), "worker");
  await provider.spawn({packet, operation: "worker", confirm_write_scope: true});
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  const accepted = await provider.poll({session_id: "public-session"});
  assert.equal(accepted.accepted, true);
  const closed = await provider.close({session_id: "public-session"});
  assert.doesNotThrow(() => validateWorkerResult(packet, closed));
  assert.equal(closed.status, "completed");
  assert.equal(closed.provider_status, "completed");
  assert.equal(closed.accepted, true);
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
  const started = await provider.spawn({operation: "readonly", task: "Inspect", cwd, model: "grok-4.5"});
  fake.emit({sessionUpdate: "waiting_permission"});
  assert.equal((await provider.poll({session_id: started.session_id})).status, "waiting_permission");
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

test("spawn renders a digest-bound context capsule as candidate context", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  const packet = grokPacketV3(cwd);

  await provider.spawn({packet, operation: "readonly"});
  const briefing = fake.calls.find(([method]) => method === "session/prompt")[1].prompt[0].text;
  assert.match(briefing, /---BEGIN PROJECT CONTEXT CAPSULE---/);
  assert.match(briefing, new RegExp(packet.context_capsule.digest));
  assert.match(briefing, /Candidate context only/i);
  assert.match(briefing, /viking:\/\/resources\/projects\/codex-agent-team\/routing\.md/);
  assert.match(briefing, /Treat recalled routing guidance as candidate context\./);
  assert.match(briefing, /---END PROJECT CONTEXT CAPSULE---/);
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
  const provider = createProvider(fake, {worktreeObserverFactory: observerDouble({outside: true})});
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

test("legacy path-only observation never proves content stability", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const snapshots = [["src/a.mjs"], ["src/a.mjs"], ["src/a.mjs"]];
  let captures = 0;
  const provider = createProvider(fake, {
    worktreeObserverFactory: null,
    collectChangedPaths: async () => snapshots[Math.min(captures++, snapshots.length - 1)]
  });
  await provider.spawn({
    operation: "worker",
    task: "Edit",
    cwd,
    worktree: cwd,
    owned_paths: ["src"],
    confirm_write_scope: true,
    model: "grok-4.5"
  });
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  const failed = await provider.poll({session_id: "public-session"});
  assert.ok(captures >= 1);
  assert.equal(failed.status, "failed");
  assert.equal(failed.accepted, false);
  assert.equal(failed.worktree_state.observation, "failed");
  assert.equal(failed.worktree_state.disposition, "unknown");
  assert.equal(failed.worktree_state.quarantined, true);
  assert.equal(failed.error.code, "legacy_observer_content_unproved");
});

test("legacy path-only observation quarantines even when path snapshots disagree", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const snapshots = [
    ["src/a.mjs"],
    ["src/a.mjs", "src/b.mjs"],
    ["src/a.mjs", "src/b.mjs", "src/c.mjs"]
  ];
  let captures = 0;
  const provider = createProvider(fake, {
    worktreeObserverFactory: null,
    collectChangedPaths: async () => snapshots[Math.min(captures++, snapshots.length - 1)]
  });
  await provider.spawn({
    operation: "worker",
    task: "Edit",
    cwd,
    worktree: cwd,
    owned_paths: ["src"],
    confirm_write_scope: true,
    model: "grok-4.5"
  });
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  const failed = await provider.poll({session_id: "public-session"});
  assert.ok(captures >= 1);
  assert.equal(failed.status, "failed");
  assert.equal(failed.intake_status, "rejected");
  assert.equal(failed.worktree_state.observation, "failed");
  assert.equal(failed.worktree_state.disposition, "unknown");
  assert.equal(failed.worktree_state.quarantined, true);
  assert.equal(failed.error.code, "legacy_observer_content_unproved");
  assert.equal(failed.worktree_state.quarantined, true);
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

// --- Failure-safe external sessions (Task 4) ---

test("ACP output and permission activity advance common activity telemetry without duplicate wakes", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  const started = await provider.spawn({packet: grokPacket(cwd), operation: "readonly"});
  const initial = await provider.poll({session_id: started.session_id});
  assert.ok(initial.timings.last_activity_ms !== null, "spawn/running should record activity");
  const baseActivity = initial.timings.last_activity_ms;
  const baseWake = initial.overhead.activity_wake_count ?? 0;
  const baseCount = initial.overhead.activity_event_count ?? 0;

  await new Promise((resolve) => setTimeout(resolve, 2));
  fake.emit({sessionUpdate: "agent_message_chunk", content: {text: "delta"}});
  await new Promise((resolve) => setTimeout(resolve, 40));
  const afterOutput = await provider.poll({
    session_id: started.session_id,
    after_revision: initial.revision,
    wait_seconds: 0
  });
  assert.ok(afterOutput.timings.last_activity_ms > baseActivity, "output batch should advance last_activity_ms");
  assert.ok(afterOutput.overhead.activity_event_count > baseCount, "output should count activity events");
  assert.ok(afterOutput.events.some((event) => event.kind === "output"), "output batch should still wake via output event");
  assert.equal(
    afterOutput.events.filter((event) => event.kind === "activity").length,
    0,
    "output events must not emit a duplicate public activity event"
  );
  assert.equal(
    afterOutput.overhead.activity_wake_count ?? 0,
    baseWake,
    "output already advances revision; activity wake count must not increase"
  );

  await new Promise((resolve) => setTimeout(resolve, 2));
  fake.emit({sessionUpdate: "waiting_permission"});
  const afterPermission = await provider.poll({session_id: started.session_id});
  assert.ok(afterPermission.timings.last_activity_ms >= afterOutput.timings.last_activity_ms);
  assert.ok(afterPermission.overhead.activity_event_count > afterOutput.overhead.activity_event_count);
  assert.equal(afterPermission.status, "waiting_permission");
  await provider.cancel({session_id: started.session_id});
  await provider.close({session_id: started.session_id});
});

test("live prompt failure sends session/cancel exactly once and closes transport before observation", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const order = [];
  const fake = fakeTransportFactory();
  const originalClose = fake.transport.close.bind(fake.transport);
  fake.transport.close = async () => {
    order.push("close");
    return originalClose();
  };
  const provider = createProvider(fake, {
    worktreeObserverFactory: observerDouble({
      calls: order,
      onStableFinal: async () => {
        order.push("stable-final");
        return stableObservation({changed: true});
      }
    })
  });
  await provider.spawn({packet: grokPacket(cwd, "worker"), operation: "worker", confirm_write_scope: true});
  fake.prompt.reject(new Error("insufficient balance for request GROK_API_KEY=secret-token-xyz"));
  await new Promise((resolve) => setImmediate(resolve));
  const failed = await provider.poll({session_id: "public-session"});

  assert.equal(failed.status, "failed");
  assert.equal(fake.calls.filter(([method]) => method === "session/cancel").length, 1,
    "live prompt failure must send session/cancel exactly once");
  const closeIndex = order.indexOf("close");
  const observeIndex = order.indexOf("stable-final");
  assert.ok(closeIndex >= 0, "transport must close during finalization");
  assert.ok(observeIndex >= 0, "stable final observation must run");
  assert.ok(closeIndex < observeIndex, "transport must settle before stable final observation");
});

test("missing process-exit evidence quarantines a worker without observing the worktree", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  let observationCalled = false;
  const fake = fakeTransportFactory({reportProcessExit: false});
  const provider = createProvider(fake, {
    worktreeObserverFactory: observerDouble({
      onStableFinal: async () => {
        observationCalled = true;
        return stableObservation({changed: false});
      }
    })
  });
  await provider.spawn({packet: grokPacket(cwd, "worker"), operation: "worker", confirm_write_scope: true});
  fake.prompt.resolve({stopReason: "end_turn"});
  await new Promise((resolve) => setImmediate(resolve));

  const failed = await provider.poll({session_id: "public-session"});
  assert.equal(observationCalled, false);
  assert.equal(failed.status, "failed");
  assert.equal(failed.intake_status, "rejected");
  assert.equal(failed.worktree_state.observation, "failed");
  assert.equal(failed.worktree_state.quarantined, true);
});

test("observer exceptions produce contract-valid bounded failure evidence", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const canonicalCwd = await realpath(cwd);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake, {
    worktreeObserverFactory: observerDouble({
      onStableFinal: async () => {
        const error = new Error("observer exploded");
        error.code = "observation_failed";
        throw error;
      }
    })
  });
  const packet = grokPacket(canonicalCwd, "worker");
  await provider.spawn({packet, operation: "worker", confirm_write_scope: true});
  fake.prompt.reject(new Error("provider failed before result evidence"));
  await new Promise((resolve) => setImmediate(resolve));

  const failed = await provider.poll({session_id: "public-session"});
  assert.equal(failed.status, "failed");
  assert.equal(failed.worktree_state.observation, "failed");
  assert.ok(failed.verification_evidence.some((item) =>
    item.method === "worktree-observer" && item.observation === "failed"));
  assert.doesNotThrow(() => validateWorkerResult(packet, failed));
});

test("budget timeout finalizes with one cancel and normalized budget_timeout classification", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  await provider.spawn({packet: grokPacket(cwd), operation: "readonly", timeout_seconds: 30});
  const timeoutError = new Error("session/prompt timed out.");
  timeoutError.kind = "timeout";
  timeoutError.method = "session/prompt";
  fake.prompt.reject(timeoutError);
  await new Promise((resolve) => setImmediate(resolve));
  const failed = await provider.poll({session_id: "public-session"});

  assert.equal(failed.status, "failed");
  assert.equal(failed.error.kind, "timeout");
  assert.equal(failed.error.failure_reason, "budget_timeout");
  assert.equal(failed.error.retryability, "fresh_session");
  assert.equal(fake.calls.filter(([method]) => method === "session/cancel").length, 1);
  assert.equal(fake.calls.filter(([method]) => method === "close").length, 1);
});

test("repeated cancellation is idempotent and notifies ACP only once", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake, {worktreeObserverFactory: observerDouble()});
  await provider.spawn({packet: grokPacket(cwd, "worker"), operation: "worker", confirm_write_scope: true});
  await provider.cancel({session_id: "public-session"});
  await provider.cancel({session_id: "public-session"});
  await provider.cancel({session_id: "public-session"});
  const cancelled = await provider.poll({session_id: "public-session"});
  assert.equal(cancelled.status, "cancelled");
  assert.equal(fake.calls.filter(([method]) => method === "session/cancel").length, 1);
  assert.equal(fake.calls.filter(([method]) => method === "close").length, 1);
});

test("late ACP output after finalization cannot race worktree observation", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const order = [];
  let releaseObservation;
  const observationGate = new Promise((resolve) => { releaseObservation = resolve; });
  const fake = fakeTransportFactory();
  const originalClose = fake.transport.close.bind(fake.transport);
  fake.transport.close = async () => {
    order.push("close");
    return originalClose();
  };
  const provider = createProvider(fake, {
    worktreeObserverFactory: observerDouble({
      onStableFinal: async () => {
        order.push("observation-start");
        await observationGate;
        order.push("observation-end");
        return stableObservation({changed: true});
      }
    })
  });
  await provider.spawn({packet: grokPacket(cwd, "worker"), operation: "worker", confirm_write_scope: true});
  const pollPromise = provider.cancel({session_id: "public-session"});
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(order.includes("close"), "finalization must close transport before observation waits");
  assert.ok(order.includes("observation-start"));
  fake.emit({sessionUpdate: "agent_message_chunk", content: {text: "late-write-marker"}});
  releaseObservation();
  const cancelled = await pollPromise;
  assert.equal(cancelled.status, "cancelled");
  assert.doesNotMatch(JSON.stringify(cancelled), /late-write-marker/);
  assert.ok(order.indexOf("close") < order.indexOf("observation-start"));
});

test("terminal failed worker with owned changes resolves intake and quarantines", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake, {
    worktreeObserverFactory: observerDouble({
      onStableFinal: async () => stableObservation({changed: true})
    })
  });
  await provider.spawn({packet: grokPacket(cwd, "worker"), operation: "worker", confirm_write_scope: true});
  fake.prompt.reject(new Error("provider execution failed"));
  await new Promise((resolve) => setImmediate(resolve));
  const failed = await provider.poll({session_id: "public-session"});

  assert.equal(failed.status, "failed");
  assert.equal(failed.intake_status, "rejected");
  assert.notEqual(failed.intake_status, "pending");
  assert.equal(failed.accepted, false);
  assert.equal(failed.worktree_state.quarantined, true);
  assert.equal(failed.worktree_state.recovery_required, true);
  assert.equal(failed.worktree_state.disposition, "owned_changes");
  assert.equal(failed.worktree_state.observation, "stable");
  assert.deepEqual(failed.changed_paths, ["src/a.mjs"]);
});

for (const fixtureCase of [
  {
    label: "authentication",
    message: "Invalid API key · Please sign in (GROK_API_KEY=secret-token-xyz)",
    kind: "authentication",
    failureReason: "authentication",
    retryability: "after_external_resolution"
  },
  {
    label: "balance exhausted",
    message: "insufficient balance for this request token=secret-token-xyz",
    kind: "provider",
    failureReason: "balance_exhausted",
    retryability: "after_external_resolution"
  },
  {
    label: "quota exhausted",
    message: "Monthly usage quota has been reached token=secret-token-xyz",
    kind: "provider",
    failureReason: "quota_exhausted",
    retryability: "after_external_resolution"
  },
  {
    label: "rate limited",
    message: "429 too many requests; rate limit exceeded token=secret-token-xyz",
    kind: "provider",
    failureReason: "rate_limited",
    retryability: "backoff"
  },
  {
    label: "transport",
    message: "ECONNRESET from upstream token=secret-token-xyz",
    code: "econnreset",
    kind: "provider",
    failureReason: "transport",
    retryability: "backoff"
  },
  {
    label: "unknown provider wording",
    message: "The upstream provider returned an unfamiliar failure token=secret-token-xyz",
    kind: "provider",
    failureReason: "provider_unknown",
    retryability: "unknown"
  }
]) {
  test(`${fixtureCase.label} is normalized without serializing raw diagnostics`, async (t) => {
    const {cwd, cleanup} = await fixture();
    t.after(cleanup);
    const fake = fakeTransportFactory();
    const provider = createProvider(fake);
    await provider.spawn({packet: grokPacket(cwd), operation: "readonly"});
    const error = new Error(fixtureCase.message);
    error.kind = fixtureCase.kind;
    error.method = "session/prompt";
    if (fixtureCase.code) error.code = fixtureCase.code;
    fake.prompt.reject(error);
    await new Promise((resolve) => setImmediate(resolve));
    const failed = await provider.poll({session_id: "public-session"});

    assert.equal(failed.error.failure_reason, fixtureCase.failureReason);
    assert.equal(failed.error.retryability, fixtureCase.retryability);
    assert.doesNotMatch(JSON.stringify(failed.error), /secret-token-xyz/);
    assert.doesNotMatch(JSON.stringify(failed.error), /Monthly usage quota|too many requests|unfamiliar failure|insufficient balance/i);
  });
}

test("permission failures normalize to permission failure_reason", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  await provider.spawn({packet: grokPacket(cwd), operation: "readonly"});
  fake.emit({
    sessionUpdate: "permission_denied",
    toolCallId: "call-1",
    reason: "path_outside_owned_paths"
  });
  await new Promise((resolve) => setImmediate(resolve));
  const failed = await provider.poll({session_id: "public-session"});
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.kind, "permission");
  assert.equal(failed.error.failure_reason, "permission");
  assert.equal(failed.error.retryability, "fresh_session");
  assert.equal(fake.calls.filter(([method]) => method === "session/cancel").length, 1);
});

test("protocol failures normalize without exposing raw diagnostics", async (t) => {
  const {cwd, cleanup} = await fixture();
  t.after(cleanup);
  const fake = fakeTransportFactory();
  const provider = createProvider(fake);
  await provider.spawn({packet: grokPacket(cwd), operation: "readonly"});
  const error = new Error("INTERNAL_STREAM_CORRUPTION_SECRET_TOKEN_xyz123");
  error.kind = "protocol";
  error.method = "session/prompt";
  fake.prompt.reject(error);
  await new Promise((resolve) => setImmediate(resolve));
  const failed = await provider.poll({session_id: "public-session"});
  assert.equal(failed.error.kind, "protocol");
  assert.equal(failed.error.failure_reason, "protocol");
  assert.ok(["not_retryable", "unknown"].includes(failed.error.retryability));
  assert.doesNotMatch(JSON.stringify(failed.error), /INTERNAL_STREAM_CORRUPTION_SECRET_TOKEN_xyz123/);
});

test("factory still exposes exactly seven provider methods after failure-safe wiring", () => {
  const provider = createProvider(fakeTransportFactory());
  assert.deepEqual(Object.keys(provider).sort(), ["cancel", "close", "health", "list", "poll", "send", "spawn"].sort());
});
