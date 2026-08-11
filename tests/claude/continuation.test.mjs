// Frozen contract: real same-session Claude stream-json continuation.
//
// One native child and one open stdin serve every ordered turn of a
// collaborative session. A turn result is a turn boundary, never a session
// result: the session only terminalizes on close, cancel, failure, the
// immutable spawn-time deadline, adapter shutdown, or turn exhaustion.

import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import test from "node:test";

import {validateWorkerResult} from "../../src/contract/index.mjs";
import {FakeClaudeCli, flush, streamEvents, toolNames} from "./helpers/fake-claude-cli.mjs";
import {assertSnapshot, createProviderUnderTest, rejectsWith, startSession} from "./helpers/provider.mjs";
import {buildTaskPacket, CLAUDE_MODEL} from "./helpers/task-packet.mjs";
import {createRepositoryFixture} from "./helpers/workspace.mjs";

/** A packet that statically qualifies for same-session send. */
const COLLABORATIVE = Object.freeze({
  packetVersion: 3,
  profile: "collaborative",
  continuation: "send",
  timeoutSeconds: 120
});

const TURNS_MAX = 12;
const CONTROL = (code) => String.fromCharCode(code);

const sha256 = (text) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

/** The exact stream-json user turns the adapter delivered to the child. */
const deliveredTurns = (child) =>
  child.stdinLines
    .map((line) => JSON.parse(line))
    .filter((event) => event.type === "user")
    .map((event) => event.message.content.map((part) => part.text).join(""));

function observerDouble(calls) {
  return () => ({
    async captureBaseline() {
      calls.push("baseline");
      return {observed_paths: 0, baseline_digest: "a".repeat(64), stats: {hashed_files: 0, hashed_bytes: 0, observation_ms: 0}};
    },
    async captureStableFinal() {
      calls.push("stable-final");
      return {
        observation: "stable",
        snapshot_count: 2,
        baseline_digest: "a".repeat(64),
        final_digest: "a".repeat(64),
        changed_paths: [],
        owned_changes: [],
        outside_owned_changes: [],
        records: [],
        stats: {hashed_files: 0, hashed_bytes: 0, porcelain_bytes: 0, observed_paths: 0}
      };
    }
  });
}

/** Makes the double behave like the real CLI, which exits when stdin ends. */
function exitOnStdinEnd(child) {
  child.stdin.on("finish", () => {
    void child.exit(0);
  });
  return child;
}

function createManualClock() {
  let now = 0;
  let sequence = 0;
  const timers = new Map();
  const clock = {
    now: () => now,
    setTimeout(callback, delay) {
      sequence += 1;
      const handle = {id: sequence, unref() {}};
      timers.set(handle, {callback, due: now + Math.max(0, Number(delay) || 0), sequence});
      return handle;
    },
    clearTimeout(handle) {
      timers.delete(handle);
    },
    advance(milliseconds) {
      now += milliseconds;
      while (true) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.due <= now)
          .sort((left, right) => left[1].due - right[1].due || left[1].sequence - right[1].sequence)[0];
        if (!due) break;
        timers.delete(due[0]);
        due[1].callback();
      }
    }
  };
  return clock;
}

const startCollaborative = (t, options = {}) =>
  startSession(t, {
    ...options,
    packetOverrides: {...COLLABORATIVE, ...(options.packetOverrides ?? {})},
    providerOptions: {killGraceMs: 5, ...(options.providerOptions ?? {})}
  });

test("the first collaborative result is a turn boundary that keeps the child and stdin alive", async (t) => {
  const {provider, spawned, child, packet} = await startCollaborative(t);

  assert.equal(spawned.turn.index, 1, "spawn opens turn 1");
  assert.equal(spawned.turn.state, "open");
  assert.equal(spawned.turn.response_sha256, null);
  assert.equal(spawned.turn.request_sha256, sha256(deliveredTurns(child)[0]), "turn 1 binds the exact briefing bytes");

  await child.emitEvent(streamEvents.resultSuccess({result: "answer one"}));
  await flush();

  const boundary = await provider.poll({session_id: spawned.session_id});
  await assertSnapshot(boundary, {
    status: "running",
    provider_status: "running",
    terminal: false,
    continuable: true
  });
  assert.equal(boundary.response, "answer one");
  assert.deepEqual(boundary.turn, {
    index: 1,
    state: "awaiting_input",
    request_sha256: spawned.turn.request_sha256,
    response_sha256: sha256("answer one"),
    stop_reason: "success",
    turns_remaining: TURNS_MAX - 1
  });
  assert.doesNotThrow(() => validateWorkerResult(packet, boundary));

  assert.equal(child.killed, false, "a turn boundary must not stop the native child");
  assert.equal(child.exited, false);
  assert.equal(child.stdin.writableEnded, false, "stdin stays open between turns");
});

test("send delivers exactly one further user turn on the same child", async (t) => {
  const {provider, spawned, child, cli} = await startCollaborative(t);
  await child.emitEvent(streamEvents.resultSuccess({result: "answer one"}));

  const followUp = "Challenge your own conclusion with repository evidence.";
  const accepted = await provider.send({session_id: spawned.session_id, message: followUp});

  await assertSnapshot(accepted, {status: "running", terminal: false, continuable: false});
  assert.equal(accepted.turn.index, 2);
  assert.equal(accepted.turn.state, "open");
  assert.equal(accepted.turn.request_sha256, sha256(followUp), "turn 2 binds sha256 of the exact message bytes");
  assert.equal(accepted.turn.response_sha256, null);
  assert.equal(accepted.response, "answer one", "response still holds the last completed turn");
  assert.deepEqual(deliveredTurns(child).slice(1), [followUp], "exactly one further user message reaches the CLI");
  assert.equal(cli.children.at(-1), child, "no second child process is launched for turn 2");

  await child.emitEvent(streamEvents.resultSuccess({result: "answer two"}));
  const second = await provider.poll({session_id: spawned.session_id});
  assert.equal(second.response, "answer two");
  assert.deepEqual(second.turn, {
    index: 2,
    state: "awaiting_input",
    request_sha256: sha256(followUp),
    response_sha256: sha256("answer two"),
    stop_reason: "success",
    turns_remaining: TURNS_MAX - 2
  });
  assert.equal(deliveredTurns(child).length, 2, "no turn is delivered twice");
});

test("turn events are indexed and separated per turn", async (t) => {
  const {provider, spawned, child} = await startCollaborative(t);
  await child.emitEvent(streamEvents.resultSuccess({result: "answer one"}));
  await provider.send({session_id: spawned.session_id, message: "second"});
  await child.emitEvent(streamEvents.resultSuccess({result: "answer two"}));

  const polled = await provider.poll({session_id: spawned.session_id, after_revision: 0, wait_seconds: 0});
  const turnEvents = polled.events.filter((event) => event.kind.startsWith("turn_"));
  assert.deepEqual(
    turnEvents.map((event) => [event.kind, event.payload.index]),
    [
      ["turn_started", 1],
      ["turn_completed", 1],
      ["turn_started", 2],
      ["turn_completed", 2]
    ]
  );
  assert.equal(turnEvents[1].payload.response_sha256, sha256("answer one"));
  assert.equal(turnEvents[1].payload.turns_remaining, TURNS_MAX - 1);
  assert.equal(turnEvents[2].payload.request_sha256, sha256("second"));
  assert.equal(turnEvents[3].payload.response_sha256, sha256("answer two"));
});

test("send is refused outside a valid idle turn boundary", async (t) => {
  const {provider, spawned, child} = await startCollaborative(t);

  const inFlight = await rejectsWith(
    provider.send({session_id: spawned.session_id, message: "too early"}),
    "capability",
    "send during an open turn"
  );
  assert.equal(inFlight.payload.provider_error_code, "turn_in_flight");

  await child.emitEvent(streamEvents.resultSuccess({result: "answer one"}));
  await provider.send({session_id: spawned.session_id, message: "second"});
  const concurrent = await rejectsWith(
    provider.send({session_id: spawned.session_id, message: "third"}),
    "capability",
    "send while turn 2 is open"
  );
  assert.equal(concurrent.payload.provider_error_code, "turn_in_flight");
  assert.deepEqual(deliveredTurns(child).slice(1), ["second"], "a refused send never reaches the CLI");
});

test("one-shot packets keep legacy send and snapshot semantics", async (t) => {
  const {provider, spawned, child} = await startSession(t);
  await child.emitEvent(streamEvents.resultSuccess({result: "one shot"}));
  await child.exit(0);

  const terminal = await provider.poll({session_id: spawned.session_id});
  assert.equal(Object.hasOwn(terminal, "turn"), false, "legacy one-shot snapshots carry no turn object");

  const error = await rejectsWith(
    provider.send({session_id: spawned.session_id, message: "continue"}),
    "capability",
    "send on a terminal one-shot session"
  );
  assert.equal(error.payload.provider_error_code, "terminal_session");

  const {provider: live, spawned: liveSpawned} = await startSession(t);
  const refused = await rejectsWith(
    live.send({session_id: liveSpawned.session_id, message: "continue"}),
    "capability",
    "send on a live one-shot session"
  );
  assert.equal(refused.payload.provider_error_code, "continuation_not_requested");
});

test("send validates the follow-up message before touching session state", async (t) => {
  const {provider, spawned, child} = await startCollaborative(t);
  await child.emitEvent(streamEvents.resultSuccess({result: "answer one"}));
  const boundaryRevision = (await provider.poll({session_id: spawned.session_id})).revision;

  const invalid = [
    "",
    `   ${CONTROL(10)}${CONTROL(9)} `,
    `c0${CONTROL(0)}byte`,
    `c1${CONTROL(0x85)}byte`
  ];
  for (const message of invalid) {
    const error = await rejectsWith(
      provider.send({session_id: spawned.session_id, message}),
      "configuration",
      `send with ${JSON.stringify(message)}`
    );
    assert.equal(error.payload.provider_error_code, "message_invalid");
  }

  const oversized = await rejectsWith(
    provider.send({session_id: spawned.session_id, message: "é".repeat(8 * 1024 + 1)}),
    "configuration",
    "send above the follow-up byte limit"
  );
  assert.equal(oversized.payload.provider_error_code, "message_too_large");

  const atLimit = "a".repeat(16 * 1024);
  await provider.send({session_id: spawned.session_id, message: atLimit});
  assert.deepEqual(deliveredTurns(child).slice(1), [atLimit], "the follow-up limit is measured in UTF-8 bytes");

  const after = await provider.poll({session_id: spawned.session_id});
  assert.equal(after.turn.index, 2, "rejected messages never consume a turn");
  assert.ok(after.revision > boundaryRevision);
});

test("send requires proven native continuation capability", async (t) => {
  const {provider, spawned, child} = await startCollaborative(t, {emitInit: false});
  await child.emitEvent(streamEvents.resultSuccess({result: "answer without identity"}));

  const boundary = await provider.poll({session_id: spawned.session_id});
  assert.equal(boundary.turn.state, "awaiting_input");
  assert.equal(boundary.continuable, false, "an unattested native session is not continuable");

  const error = await rejectsWith(
    provider.send({session_id: spawned.session_id, message: "continue"}),
    "capability",
    "send without a native identity attestation"
  );
  assert.equal(error.payload.provider_error_code, "continuation_unavailable");
  assert.equal(deliveredTurns(child).length, 1);
});

test("exhausting the turn budget terminalizes the session exactly once", async (t) => {
  const {provider, spawned, child} = await startCollaborative(t);
  await child.emitEvent(streamEvents.resultSuccess({result: "answer 1"}));

  for (let index = 2; index <= TURNS_MAX; index += 1) {
    await provider.send({session_id: spawned.session_id, message: `turn ${index}`});
    await child.emitEvent(streamEvents.resultSuccess({result: `answer ${index}`}));
  }
  await flush();

  const final = await provider.poll({session_id: spawned.session_id});
  await assertSnapshot(final, {status: "completed", terminal: true, continuable: false});
  assert.equal(final.turn.index, TURNS_MAX);
  assert.equal(final.turn.state, "final");
  assert.equal(final.turn.turns_remaining, 0);
  assert.equal(final.response, `answer ${TURNS_MAX}`);

  const error = await rejectsWith(
    provider.send({session_id: spawned.session_id, message: "one more"}),
    "capability",
    "send after turn exhaustion"
  );
  assert.equal(error.payload.provider_error_code, "terminal_session");
});

test("idle awaiting-input reaches the immutable deadline and finalizes once", async (t) => {
  const calls = [];
  const clock = createManualClock();
  const {provider, spawned, child, packet} = await startCollaborative(t, {
    operation: "worker",
    providerOptions: {worktreeObserverFactory: observerDouble(calls), clock}
  });
  await child.emitEvent(streamEvents.resultSuccess({result: "answer one"}));

  const boundary = await provider.poll({session_id: spawned.session_id});
  assert.equal(boundary.intake_status, "pending", "a turn boundary performs no final intake");
  assert.equal(boundary.accepted, false);
  assert.deepEqual(calls, ["baseline"]);

  clock.advance(COLLABORATIVE.timeoutSeconds * 1000);
  const expired = await provider.poll({session_id: spawned.session_id});
  assert.equal(expired.status, "failed");
  assert.equal(expired.terminal, true);
  assert.equal(expired.continuable, false);
  assert.equal(expired.turn.state, "final");
  assert.equal(expired.error.failure_reason, "budget_timeout");
  assert.equal(expired.intake_status, "rejected");
  assert.deepEqual(calls, ["baseline", "stable-final"], "final observation runs exactly once");
  assert.doesNotThrow(() => validateWorkerResult(packet, expired));

  await provider.poll({session_id: spawned.session_id});
  assert.deepEqual(calls, ["baseline", "stable-final"], "repeated polls never re-finalize");

  const error = await rejectsWith(
    provider.send({session_id: spawned.session_id, message: "after the deadline"}),
    "capability",
    "send after the immutable deadline"
  );
  assert.equal(error.payload.provider_error_code, "terminal_session");
});

test("graceful close at a turn boundary completes and finalizes exactly once", async (t) => {
  const calls = [];
  const {provider, spawned, child, packet} = await startCollaborative(t, {
    operation: "worker",
    providerOptions: {worktreeObserverFactory: observerDouble(calls)}
  });
  exitOnStdinEnd(child);
  await child.emitEvent(streamEvents.resultSuccess({result: "implemented"}));
  await provider.poll({session_id: spawned.session_id});

  const closed = await provider.close({session_id: spawned.session_id});
  await assertSnapshot(closed, {
    status: "completed",
    provider_status: "completed",
    intake_status: "accepted",
    accepted: true,
    terminal: true,
    continuable: false
  });
  assert.equal(closed.turn.state, "final");
  assert.equal(closed.turn.turns_remaining, 0);
  assert.equal(child.stdin.writableEnded, true, "graceful close ends the native stdin");
  assert.deepEqual(calls, ["baseline", "stable-final"]);
  assert.doesNotThrow(() => validateWorkerResult(packet, closed));

  const stale = await rejectsWith(
    provider.close({session_id: spawned.session_id}),
    "stale_activation",
    "close after retained state was released"
  );
  assert.equal(stale.payload.class, "stale_activation");
  assert.deepEqual(await provider.list(), {sessions: []});
});

test("close during active work is refused without cancelling the session", async (t) => {
  const {provider, spawned, child, cli, workspace} = await startCollaborative(t);

  const openTurn = await rejectsWith(
    provider.close({session_id: spawned.session_id}),
    "capability",
    "close during an open turn"
  );
  assert.equal(openTurn.payload.provider_error_code, "session_busy");
  assert.equal(child.killed, false, "a refused close must not imply cancel");

  await child.emitEvent(streamEvents.resultSuccess({result: "answer one"}));
  await provider.send({session_id: spawned.session_id, message: "second"});
  const allowedTool = (toolNames(cli.argsOf(), "--allowedTools")[0] ?? "Read").replace(/\(.*$/, "");
  await child.emitEvent(streamEvents.permissionRequest({
    toolName: allowedTool,
    input: {file_path: `${workspace.main}/README.md`}
  }));

  const busy = await rejectsWith(
    provider.close({session_id: spawned.session_id}),
    "capability",
    "close while awaiting a permission decision"
  );
  assert.equal(busy.payload.provider_error_code, "session_busy");

  const running = await provider.poll({session_id: spawned.session_id});
  assert.equal(running.terminal, false);
  assert.equal(running.turn.state, "open");
});

test("the immutable deadline wins when it expires before close is accepted", async (t) => {
  const calls = [];
  const clock = createManualClock();
  const {provider, spawned, child, packet} = await startCollaborative(t, {
    operation: "worker",
    providerOptions: {worktreeObserverFactory: observerDouble(calls), clock}
  });
  await child.emitEvent(streamEvents.resultSuccess({result: "implemented"}));
  await provider.poll({session_id: spawned.session_id});

  clock.advance(COLLABORATIVE.timeoutSeconds * 1000);
  const closed = await provider.close({session_id: spawned.session_id});

  assert.equal(closed.status, "failed", "budget_timeout wins the terminalization race");
  assert.equal(closed.provider_status, "failed");
  assert.equal(closed.accepted, false);
  assert.equal(closed.error.failure_reason, "budget_timeout");
  assert.equal(closed.turn.state, "final");
  assert.deepEqual(calls, ["baseline", "stable-final"], "the loser never reruns finalization");
  assert.doesNotThrow(() => validateWorkerResult(packet, closed));
});

test("adapter-wide shutdown cancels every retained non-terminal session", async (t) => {
  const workspace = await createRepositoryFixture(t);
  const cli = new FakeClaudeCli();
  const provider = await createProviderUnderTest({cli, killGraceMs: 5});
  const started = [];

  for (const taskId of ["task-claude-0001", "task-claude-0002", "task-claude-0003"]) {
    const packet = buildTaskPacket({cwd: workspace.main, operation: "readonly", taskId, ...COLLABORATIVE});
    const snapshot = await provider.spawn({packet, operation: "readonly"});
    started.push({snapshot, child: cli.lastChild});
  }

  const [starting, waitingPermission, awaitingInput] = started;
  for (const entry of [waitingPermission, awaitingInput]) {
    await entry.child.emitEvent(streamEvents.init({
      model: CLAUDE_MODEL,
      cwd: workspace.main,
      tools: toolNames(entry.child.launch.args, "--tools"),
      agents: ["bounded-reader"]
    }));
  }
  const allowedTool = (toolNames(cli.argsOf(), "--allowedTools")[0] ?? "Read").replace(/\(.*$/, "");
  await waitingPermission.child.emitEvent(streamEvents.permissionRequest({
    toolName: allowedTool,
    input: {file_path: `${workspace.main}/README.md`}
  }));
  await awaitingInput.child.emitEvent(streamEvents.resultSuccess({result: "answer one"}));

  assert.equal((await provider.poll({session_id: starting.snapshot.session_id})).status, "starting");
  assert.equal((await provider.poll({session_id: waitingPermission.snapshot.session_id})).status, "waiting_permission");
  assert.equal((await provider.poll({session_id: awaitingInput.snapshot.session_id})).continuable, true);

  const shutdown = provider.close();
  const duringShutdown = await rejectsWith(
    provider.send({session_id: awaitingInput.snapshot.session_id, message: "must not enter a closing adapter"}),
    "capability",
    "send after adapter-wide close begins"
  );
  assert.equal(duringShutdown.payload.provider_error_code, "adapter_shutdown");
  assert.deepEqual(await shutdown, {closed: true});

  for (const entry of started) {
    assert.equal(entry.child.killed, true, "shutdown stops every retained child");
    const stale = await rejectsWith(
      provider.poll({session_id: entry.snapshot.session_id}),
      "stale_activation",
      "poll after adapter shutdown"
    );
    assert.equal(stale.payload.class, "stale_activation");
  }
  assert.deepEqual(await provider.list(), {sessions: []});

  const packet = buildTaskPacket({cwd: workspace.main, operation: "readonly", ...COLLABORATIVE});
  await rejectsWith(
    provider.spawn({packet, operation: "readonly"}),
    "capability",
    "spawn after adapter shutdown"
  );
});

test("cancel during a later turn terminalizes without completing", async (t) => {
  const {provider, spawned, child} = await startCollaborative(t);
  await child.emitEvent(streamEvents.resultSuccess({result: "answer one"}));
  await provider.send({session_id: spawned.session_id, message: "second"});

  const cancelled = await provider.cancel({session_id: spawned.session_id});
  await assertSnapshot(cancelled, {status: "cancelled", terminal: true, continuable: false, accepted: false});
  assert.equal(cancelled.turn.index, 2);
  assert.equal(cancelled.turn.state, "final");
  assert.equal(cancelled.turn.turns_remaining, 0);
  assert.equal(child.killed, true);
});

test("an unexpected idle child exit at a turn boundary is a terminal protocol failure", async (t) => {
  const {provider, spawned, child} = await startCollaborative(t);
  await child.emitEvent(streamEvents.resultSuccess({result: "answer one"}));
  await provider.poll({session_id: spawned.session_id});

  await child.exit(0);
  await flush();

  const failed = await provider.poll({session_id: spawned.session_id});
  await assertSnapshot(failed, {status: "failed", terminal: true, continuable: false});
  assert.equal(failed.error.class, "protocol");
  assert.equal(failed.error.provider_error_code, "unexpected_idle_exit");
  assert.equal(failed.turn.state, "final");
});

test("malformed stream-json on a later turn terminalizes the whole session", async (t) => {
  const {provider, spawned, child} = await startCollaborative(t);
  await child.emitEvent(streamEvents.resultSuccess({result: "answer one"}));
  await provider.send({session_id: spawned.session_id, message: "second"});

  await child.emitRawLine("{not json");
  await flush();

  const failed = await provider.poll({session_id: spawned.session_id});
  await assertSnapshot(failed, {status: "failed", terminal: true, continuable: false});
  assert.equal(failed.error.provider_error_code, "malformed_stream_json");
  assert.equal(failed.turn.index, 2);
  assert.equal(failed.turn.state, "final");
});

test("a later init event is re-attested against the first native identity", async (t) => {
  const {provider, spawned, child, workspace, cli} = await startCollaborative(t);
  await child.emitEvent(streamEvents.resultSuccess({result: "answer one"}));
  await provider.send({session_id: spawned.session_id, message: "second"});

  await child.emitEvent(streamEvents.init({
    sessionId: "claude-session-2",
    model: CLAUDE_MODEL,
    cwd: workspace.main,
    tools: toolNames(cli.argsOf(), "--tools"),
    agents: ["bounded-reader"]
  }));
  await flush();

  const failed = await provider.poll({session_id: spawned.session_id});
  await assertSnapshot(failed, {status: "failed", terminal: true, continuable: false});
  assert.equal(failed.error.class, "protocol");
  assert.equal(failed.error.provider_error_code, "session_identity_mismatch");
});

test("a matching later init event keeps the collaborative session usable", async (t) => {
  const {provider, spawned, child, workspace, cli} = await startCollaborative(t);
  await child.emitEvent(streamEvents.resultSuccess({result: "answer one"}));
  await provider.send({session_id: spawned.session_id, message: "second"});

  await child.emitEvent(streamEvents.init({
    model: CLAUDE_MODEL,
    cwd: workspace.main,
    tools: toolNames(cli.argsOf(), "--tools"),
    agents: ["bounded-reader"]
  }));
  await child.emitEvent(streamEvents.resultSuccess({result: "answer two"}));

  const boundary = await provider.poll({session_id: spawned.session_id});
  assert.equal(boundary.status, "running");
  assert.equal(boundary.continuable, true);
  assert.equal(boundary.turn.index, 2);
  assert.equal(boundary.response, "answer two");
});

test("close owns the terminal outcome when cancel arrives after graceful close starts", async (t) => {
  const {provider, spawned, child} = await startCollaborative(t);
  exitOnStdinEnd(child);
  await child.emitEvent(streamEvents.resultSuccess({result: "answer one"}));

  const closing = provider.close({session_id: spawned.session_id});
  const cancelling = provider.cancel({session_id: spawned.session_id});
  const [closed, cancelled] = await Promise.all([closing, cancelling]);

  assert.equal(closed.status, "completed");
  assert.equal(cancelled.status, "completed", "the losing cancel observes the close winner");
  assert.equal(cancelled.accepted, true);
});

test("close owns the terminal outcome when adapter shutdown arrives second", async (t) => {
  const {provider, spawned, child} = await startCollaborative(t);
  exitOnStdinEnd(child);
  await child.emitEvent(streamEvents.resultSuccess({result: "answer one"}));

  const closing = provider.close({session_id: spawned.session_id});
  const shutdown = provider.close();
  const [closed, adapterClosed] = await Promise.all([closing, shutdown]);

  assert.equal(closed.status, "completed");
  assert.equal(closed.accepted, true, "the losing shutdown cannot overwrite the close winner");
  assert.deepEqual(adapterClosed, {closed: true});
});

test("destroyed or ended stdin removes native continuation proof without consuming a turn", async (t) => {
  for (const state of ["destroyed", "writableEnded"]) {
    await t.test(state, async (t) => {
      const {provider, spawned, child} = await startCollaborative(t);
      await child.emitEvent(streamEvents.resultSuccess({result: "answer one"}));
      if (state === "destroyed") child.stdin.destroy();
      else child.stdin.end();
      await flush();

      const boundary = await provider.poll({session_id: spawned.session_id});
      assert.equal(boundary.continuable, false);
      const error = await rejectsWith(
        provider.send({session_id: spawned.session_id, message: "second"}),
        "capability",
        `send with ${state} stdin`
      );
      assert.equal(error.payload.provider_error_code, "continuation_unavailable");
      assert.equal((await provider.poll({session_id: spawned.session_id})).turn.index, 1);
    });
  }
});

test("an asynchronous stdin transport error terminalizes the active turn", async (t) => {
  const {provider, spawned, child} = await startCollaborative(t);
  await child.emitEvent(streamEvents.resultSuccess({result: "answer one"}));
  await provider.send({session_id: spawned.session_id, message: "second"});

  child.stdin.emit("error", Object.assign(new Error("write EPIPE"), {code: "EPIPE"}));
  await flush();

  const failed = await provider.poll({session_id: spawned.session_id});
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.class, "protocol");
  assert.equal(failed.error.provider_error_code, "stdin_transport_error");
  assert.equal(failed.turn.state, "final");
});

test("duplicate result and output outside an open turn fail the protocol", async (t) => {
  for (const [label, emit] of [
    ["duplicate result", (child) => child.emitEvent(streamEvents.resultSuccess({result: "duplicate"}))],
    ["assistant output", (child) => child.emitEvent(streamEvents.assistant({text: "late output"}))],
    ["control request", (child) => child.emitEvent(streamEvents.permissionRequest())]
  ]) {
    await t.test(label, async (t) => {
      const {provider, spawned, child} = await startCollaborative(t);
      await child.emitEvent(streamEvents.resultSuccess({result: "answer one"}));
      await emit(child);
      const failed = await provider.poll({session_id: spawned.session_id});
      assert.equal(failed.status, "failed");
      assert.equal(failed.error.class, "protocol");
      assert.equal(failed.error.provider_error_code, "event_outside_active_turn");
      assert.equal(failed.turn.state, "final");
    });
  }
});

test("monotonic deadline ignores wall-clock jumps and has deterministic winner ordering", async (t) => {
  const realDateNow = Date.now;
  t.after(() => { Date.now = realDateNow; });

  const wallJumpClock = createManualClock();
  const first = await startCollaborative(t, {providerOptions: {clock: wallJumpClock}});
  await first.child.emitEvent(streamEvents.resultSuccess({result: "answer one"}));
  Date.now = () => realDateNow() + 24 * 60 * 60 * 1000;
  const unaffected = await first.provider.poll({session_id: first.spawned.session_id});
  assert.equal(unaffected.status, "running", "wall-clock jumps do not expire a monotonic deadline");

  const closing = first.provider.close({session_id: first.spawned.session_id});
  wallJumpClock.advance(COLLABORATIVE.timeoutSeconds * 1000);
  const closeFirst = await closing;
  assert.equal(closeFirst.status, "completed", "close claimed before the deadline timer");

  const deadlineFirstClock = createManualClock();
  const second = await startCollaborative(t, {providerOptions: {clock: deadlineFirstClock}});
  await second.child.emitEvent(streamEvents.resultSuccess({result: "answer one"}));
  deadlineFirstClock.advance(COLLABORATIVE.timeoutSeconds * 1000);
  const deadlineFirst = await second.provider.close({session_id: second.spawned.session_id});
  assert.equal(deadlineFirst.status, "failed");
  assert.equal(deadlineFirst.error.failure_reason, "budget_timeout");
});
