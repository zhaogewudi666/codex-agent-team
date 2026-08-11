import assert from "node:assert/strict";
import test from "node:test";

import {FakeClaudeCli, flush, streamEvents, toolNames} from "./helpers/fake-claude-cli.mjs";
import {assertSnapshot, createProviderUnderTest, rejectsWith, startSession} from "./helpers/provider.mjs";
import {buildTaskPacket} from "./helpers/task-packet.mjs";
import {createRepositoryFixture} from "./helpers/workspace.mjs";
import {computePacketDigest, validateWorkerResult} from "../../src/contract/index.mjs";

function observerDouble({outside = false, calls = []} = {}) {
  return () => ({
    async captureBaseline() {
      calls.push("baseline");
      return {observed_paths: 0, baseline_digest: "a".repeat(64), stats: {hashed_files: 0, hashed_bytes: 0, observation_ms: 1}};
    },
    async captureFinal() {
      calls.push("final");
      return {
        changed_paths: outside ? ["foreign/outside.mjs", "tests/claude/owned.mjs"] : ["tests/claude/owned.mjs"],
        owned_changes: ["tests/claude/owned.mjs"],
        outside_owned_changes: outside ? ["foreign/outside.mjs"] : [],
        records: [],
        remaining_risks: [],
        baseline_digest: "a".repeat(64),
        final_digest: "b".repeat(64),
        stats: {hashed_files: 1, hashed_bytes: 12, observation_ms: 2}
      };
    },
    async captureStableFinal() {
      calls.push("stable-final");
      return {
        observation: "stable",
        snapshot_count: 2,
        baseline_digest: "a".repeat(64),
        final_digest: outside ? "b".repeat(64) : "a".repeat(64),
        changed_paths: outside ? ["foreign/outside.mjs", "tests/claude/owned.mjs"] : ["tests/claude/owned.mjs"],
        owned_changes: ["tests/claude/owned.mjs"],
        outside_owned_changes: outside ? ["foreign/outside.mjs"] : [],
        records: [],
        stats: {hashed_files: 1, hashed_bytes: 12, porcelain_bytes: 50, observed_paths: outside ? 2 : 1}
      };
    }
  });
}

test("packet validation aggregates failures before launching Claude Code", async (t) => {
  const workspace = await createRepositoryFixture(t);
  const cli = new FakeClaudeCli();
  const provider = await createProviderUnderTest({cli});
  const packet = buildTaskPacket({cwd: workspace.main});
  packet.forbidden_actions = ["commit"];

  const error = await rejectsWith(
    provider.spawn({packet, operation: "readonly"}),
    "configuration",
    "invalid frozen packet"
  );
  assert.equal(error.payload.provider_error_code, "packet_invalid");
  assert.deepEqual(cli.launches, []);
});

test("revision poll waits for change and returns a compact not-modified result", async (t) => {
  const {provider, spawned, child, packet, workspace, cli} = await startSession(t, {emitInit: false});
  await assertSnapshot(spawned, {
    revision: 0,
    provider_status: "starting",
    intake_status: "not_applicable",
    accepted: false
  });

  const waiting = provider.poll({
    session_id: spawned.session_id,
    after_revision: spawned.revision,
    wait_seconds: 1
  });
  await child.emitEvent(streamEvents.init({
    model: packet.environment.model,
    cwd: workspace.main,
    tools: toolNames(cli.argsOf(), "--tools"),
    agents: ["bounded-reader"]
  }));
  const changed = await waiting;

  assert.equal(changed.poll_outcome, "changed");
  assert.ok(changed.revision > spawned.revision);
  assert.equal(changed.provider_status, "running");
  assert.ok(changed.events.some((event) => event.kind === "status"));

  const notModified = await provider.poll({
    session_id: spawned.session_id,
    after_revision: changed.revision,
    wait_seconds: 0
  });
  assert.equal(notModified.poll_outcome, "not_modified");
  assert.equal(notModified.revision, changed.revision);
  assert.deepEqual(notModified.events, []);
  assert.equal(Object.hasOwn(notModified, "response"), false);
  assert.equal(notModified.overhead.poll_count, 2);
  assert.equal(notModified.overhead.poll_not_modified_count, 1);
});

test("Claude cursor polls return only incremental data and record stable byte telemetry", async (t) => {
  const {provider, spawned, child} = await startSession(t);
  await child.emitEvent(streamEvents.resultSuccess({result: "résultat🙂"}));
  await child.exit(0);
  await flush();

  const changed = await provider.poll({
    session_id: spawned.session_id,
    after_revision: spawned.revision,
    wait_seconds: 0
  });
  const eventBytes = Buffer.byteLength(JSON.stringify(changed.events));
  assert.equal(changed.poll_outcome, "changed");
  assert.equal(Object.hasOwn(changed, "response"), false);
  assert.ok(eventBytes > 0);
  assert.equal(changed.overhead.bytes_returned, eventBytes);

  const notModified = await provider.poll({
    session_id: spawned.session_id,
    after_revision: changed.revision,
    wait_seconds: 0
  });
  assert.equal(notModified.poll_outcome, "not_modified");
  assert.equal(notModified.overhead.bytes_returned, eventBytes);

  const full = await provider.poll({session_id: spawned.session_id});
  assert.equal(full.response, "résultat🙂");
  assert.equal(
    full.overhead.bytes_returned,
    eventBytes + Buffer.byteLength("résultat🙂")
  );
});

test("terminal Claude session supports compact incremental poll then full retained response", async (t) => {
  const {provider, spawned, child} = await startSession(t);
  const retained = "terminal-full-response";
  await child.emitEvent(streamEvents.resultSuccess({result: retained}));
  await child.exit(0);
  await flush();

  const incremental = await provider.poll({
    session_id: spawned.session_id,
    after_revision: spawned.revision,
    wait_seconds: 0
  });
  assert.equal(incremental.terminal, true);
  assert.equal(incremental.poll_outcome, "changed");
  assert.equal(Object.hasOwn(incremental, "response"), false);
  assert.ok(Array.isArray(incremental.events));
  assert.ok(incremental.events.length > 0);
  assert.ok(incremental.events.some((event) => event.kind === "status"));

  const full = await provider.poll({session_id: spawned.session_id});
  assert.equal(full.terminal, true);
  assert.equal(full.response, retained);
  assert.equal(Object.hasOwn(full, "poll_outcome"), false);
  assert.equal(Object.hasOwn(full, "events"), false);
});

test("v2 dispatch max_wait_seconds clamps Claude long polls", async (t) => {
  const {provider, spawned} = await startSession(t, {
    emitInit: false,
    packetOverrides: {packetVersion: 2, profile: "fast", maxWaitSeconds: 0}
  });
  const startedAt = performance.now();
  const result = await provider.poll({
    session_id: spawned.session_id,
    after_revision: spawned.revision,
    wait_seconds: 0.2
  });

  assert.equal(result.poll_outcome, "not_modified");
  assert.ok(performance.now() - startedAt < 100, "packet max_wait_seconds=0 must return without the caller wait");
});

test("fast profile limits Claude response bytes to 16 KiB", async (t) => {
  const {provider, spawned, child} = await startSession(t, {
    packetOverrides: {packetVersion: 2, profile: "fast", maxWaitSeconds: 30}
  });
  await child.emitEvent(streamEvents.resultSuccess({result: "x".repeat(20 * 1024)}));
  await child.exit(0);
  await flush();

  const completed = await provider.poll({session_id: spawned.session_id});
  assert.equal(completed.response_summary.truncated, true);
  assert.ok(completed.response_summary.returned_bytes <= 16 * 1024);
});

test("worker captures its baseline before launch and accepts owned changes", async (t) => {
  const calls = [];
  const {provider, spawned, child} = await startSession(t, {
    operation: "worker",
    providerOptions: {worktreeObserverFactory: observerDouble({calls})}
  });

  assert.deepEqual(calls, ["baseline"]);
  assert.equal(spawned.intake_status, "pending");
  await child.emitEvent(streamEvents.resultSuccess({result: "implemented"}));
  await child.exit(0);
  await flush();

  const completed = await provider.poll({session_id: spawned.session_id});
  await assertSnapshot(completed, {
    status: "completed",
    provider_status: "completed",
    intake_status: "accepted",
    accepted: true,
    terminal: true
  });
  assert.deepEqual(calls, ["baseline", "stable-final"]);
  assert.deepEqual(completed.changed_paths, ["tests/claude/owned.mjs"]);
  assert.deepEqual(completed.violations, []);
  assert.ok(completed.verification_evidence.some((item) => item.method === "worktree-observer"));
});

test("completed provider work is rejected when intake observes outside-owned changes", async (t) => {
  const {provider, spawned, child} = await startSession(t, {
    operation: "worker",
    providerOptions: {worktreeObserverFactory: observerDouble({outside: true})}
  });
  await child.emitEvent(streamEvents.resultSuccess({result: "provider says done"}));
  await child.exit(0);
  await flush();

  const rejected = await provider.poll({session_id: spawned.session_id});
  await assertSnapshot(rejected, {
    status: "failed",
    provider_status: "completed",
    intake_status: "rejected",
    accepted: false,
    terminal: true
  });
  assert.deepEqual(rejected.changed_paths, ["foreign/outside.mjs", "tests/claude/owned.mjs"]);
  assert.deepEqual(rejected.violations.map(({code, path}) => [code, path]), [
    ["outside_owned_path", "foreign/outside.mjs"]
  ]);
});

test("restart-with-handoff produces a bounded digest-bound terminal handoff", async (t) => {
  const {provider, spawned, child, packet} = await startSession(t, {
    packetOverrides: {continuation: "restart-with-handoff"}
  });
  await child.emitEvent(streamEvents.resultSuccess({result: "handoff result"}));
  await child.exit(0);
  await flush();

  const completed = await provider.poll({session_id: spawned.session_id});
  assert.equal(completed.handoff.prior_session_id, spawned.session_id);
  assert.equal(completed.handoff.prior_packet_digest, computePacketDigest(packet));
  assert.equal(completed.handoff.provider, "claude-code");
  assert.ok(Buffer.byteLength(completed.handoff.response_excerpt) <= 8 * 1024);
  assert.ok(completed.verification_evidence.some((item) => item.kind === "provider_result"));
});

test("observer exceptions produce contract-valid bounded failure evidence", async (t) => {
  const {provider, spawned, child, packet} = await startSession(t, {
    operation: "worker",
    providerOptions: {
      worktreeObserverFactory: () => ({
        async captureBaseline() {
          return {observed_paths: 0, baseline_digest: "a".repeat(64), stats: {hashed_files: 0, hashed_bytes: 0}};
        },
        async captureStableFinal() {
          const error = new Error("observer exploded");
          error.code = "observation_failed";
          throw error;
        }
      })
    }
  });

  await child.exit(1);
  await flush();
  const failed = await provider.poll({session_id: spawned.session_id});

  assert.equal(failed.status, "failed");
  assert.equal(failed.worktree_state.observation, "failed");
  assert.ok(failed.verification_evidence.some((item) =>
    item.method === "worktree-observer" && item.observation === "failed"));
  assert.doesNotThrow(() => validateWorkerResult(packet, failed));
});

test("stream-json protocol activity advances last_activity_ms telemetry", async (t) => {
  const {provider, spawned, child} = await startSession(t);
  const initial = await provider.poll({session_id: spawned.session_id});
  assert.ok(initial.timings.last_activity_ms !== null, "init event should record activity");
  const baseActivity = initial.timings.last_activity_ms;

  await new Promise((resolve) => setTimeout(resolve, 2));
  await child.emitEvent(streamEvents.assistant({text: "thinking"}));
  await flush();
  const afterAssistant = await provider.poll({session_id: spawned.session_id});
  assert.ok(afterAssistant.timings.last_activity_ms > baseActivity, "assistant event should advance activity");

  await new Promise((resolve) => setTimeout(resolve, 2));
  await child.emitEvent({type: "stream_event", event: {type: "content_block_delta"}});
  await flush();
  const afterStream = await provider.poll({session_id: spawned.session_id});
  assert.ok(afterStream.timings.last_activity_ms > afterAssistant.timings.last_activity_ms, "stream_event should advance activity");
  assert.ok(afterStream.overhead.activity_event_count > 0, "activity event count should be tracked");
});

test("unknown stream-json activity wakes a long poll after the coalescing window", async (t) => {
  let now = 0;
  const clock = {
    now: () => now,
    setTimeout: (callback, delay) => setTimeout(callback, delay),
    clearTimeout: (timer) => clearTimeout(timer)
  };
  const {provider, spawned, child} = await startSession(t, {providerOptions: {clock}});
  const initial = await provider.poll({session_id: spawned.session_id});
  now += 10_001;

  await child.emitEvent({type: "future_protocol_activity", payload: {phase: "working"}});
  await flush();
  const changed = await provider.poll({
    session_id: spawned.session_id,
    after_revision: initial.revision,
    wait_seconds: 0
  });

  assert.equal(changed.poll_outcome, "changed");
  assert.ok(changed.events.some((event) => event.kind === "activity"));
});

test("coalesced activity wakes at most once per 10 seconds without revision changes", async (t) => {
  const {provider, spawned, child} = await startSession(t);
  const initial = await provider.poll({session_id: spawned.session_id});
  const baseRevision = initial.revision;

  // Emit multiple protocol events that don't advance revision
  for (let i = 0; i < 5; i++) {
    await child.emitEvent({type: "stream_event", event: {type: "content_block_delta"}});
  }
  await flush();

  const snapshot = await provider.poll({session_id: spawned.session_id});
  assert.ok(snapshot.overhead.activity_event_count >= 5, "all activity touches should be counted");
  assert.ok(snapshot.overhead.activity_wake_count <= Math.ceil(snapshot.timings.last_activity_ms / 10000) + 1,
    "activity wakes should be coalesced to at most once per 10 seconds");
});
