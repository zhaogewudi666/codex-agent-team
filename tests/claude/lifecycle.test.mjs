// Frozen contract: lifecycle mapping, terminal versus continuable state, and
// the poll / send / cancel / close / list semantics.

import assert from "node:assert/strict";
import test from "node:test";

import {validateWorkerResult} from "../../src/contract/index.mjs";
import { flush, streamEvents, toolNames } from "./helpers/fake-claude-cli.mjs";
import { assertSnapshot, rejectsWith, startSession } from "./helpers/provider.mjs";

const PUBLIC_STATUSES = [
  "starting",
  "running",
  "waiting_permission",
  "completed",
  "failed",
  "cancelled",
  "closed"
];

const TERMINAL_STATUSES = ["completed", "failed", "cancelled", "closed"];

test("spawn reports starting before the CLI emits its first protocol event", async (t) => {
  const { spawned, provider, child, packet, workspace, cli } = await startSession(t, { emitInit: false });

  await assertSnapshot(spawned, { status: "starting", terminal: false, continuable: false });
  assert.ok(spawned.session_id.length > 0, "a provider-local opaque session id is required");
  assert.deepEqual(spawned.changed_paths, []);
  assert.deepEqual(spawned.verification_evidence, []);

  await child.emitEvent(streamEvents.init({
    model: packet.environment.model,
    cwd: workspace.main,
    tools: toolNames(cli.argsOf(), "--tools"),
    agents: ["bounded-reader"]
  }));
  const running = await provider.poll({ sessionId: spawned.session_id });
  await assertSnapshot(running, { status: "running", terminal: false });
});

test("assistant activity keeps the session running and non-terminal", async (t) => {
  const { provider, spawned, child } = await startSession(t);

  await child.emitEvent(streamEvents.assistant({ text: "reading the contract" }));
  const snapshot = await provider.poll({ sessionId: spawned.session_id });

  await assertSnapshot(snapshot, { status: "running", terminal: false });
  assert.ok(PUBLIC_STATUSES.includes(snapshot.status));
  assert.notEqual(snapshot.status, "idle", "there is no ambiguous idle status");
});

test("session methods accept the public snake_case session identifier", async (t) => {
  const { provider, spawned } = await startSession(t);
  const snapshot = await provider.poll({ session_id: spawned.session_id });
  assert.equal(snapshot.session_id, spawned.session_id);
});

test("an expected permission prompt surfaces as waiting_permission", async (t) => {
  const { provider, spawned, child, cli, workspace } = await startSession(t);
  const allowedTool = (toolNames(cli.argsOf(), "--allowedTools")[0] ?? "Read").replace(/\(.*$/, "");

  await child.emitEvent(streamEvents.permissionRequest({
    toolName: allowedTool,
    input: {file_path: `${workspace.main}/README.md`}
  }));
  const snapshot = await provider.poll({ sessionId: spawned.session_id });

  await assertSnapshot(snapshot, { status: "waiting_permission", terminal: false });
  assert.equal(snapshot.continuable, false, "the initial release never advertises continuation");
});

test("a file read outside the packet cwd fails as a path boundary violation", async (t) => {
  const { provider, spawned, child, workspace } = await startSession(t);

  await child.emitEvent(streamEvents.permissionRequest({
    toolName: "Read",
    input: {file_path: `${workspace.outside}/secret.txt`}
  }));
  await flush();

  const snapshot = await provider.poll({session_id: spawned.session_id});
  await assertSnapshot(snapshot, {status: "failed", terminal: true, continuable: false});
  assert.equal(snapshot.error.class, "path_boundary");
});

test("an unexpected permission request fails immediately and stays observable", async (t) => {
  const { provider, spawned, child } = await startSession(t);

  await child.emitEvent(streamEvents.permissionRequest({ toolName: "Bash", input: { command: "git push" } }));
  await flush();

  const snapshot = await provider.poll({ sessionId: spawned.session_id });
  await assertSnapshot(snapshot, { status: "failed", terminal: true, continuable: false });
  assert.equal(snapshot.error.class, "permission");
});

test("subagent permission requests stay bound to the packet agent identity", async (t) => {
  for (const toolName of ["Task", "Agent"]) {
    await t.test(`${toolName} rejects a foreign subagent`, async (t) => {
      const {provider, spawned, child} = await startSession(t);

      await child.emitEvent(streamEvents.permissionRequest({
        toolName,
        input: {subagent_type: "general-purpose", prompt: "inspect the repository"}
      }));
      await flush();

      const snapshot = await provider.poll({session_id: spawned.session_id});
      await assertSnapshot(snapshot, {status: "failed", terminal: true, continuable: false});
      assert.equal(snapshot.error.class, "permission");
      assert.equal(snapshot.error.provider_error_code, "unexpected_subagent_identity");
    });
  }

  await t.test("the exact packet-bound subagent remains allowed", async (t) => {
    const {provider, spawned, child} = await startSession(t);
    await child.emitEvent(streamEvents.permissionRequest({
      toolName: "Task",
      input: {subagent_type: "bounded-reader", prompt: "inspect the repository"}
    }));

    const snapshot = await provider.poll({session_id: spawned.session_id});
    await assertSnapshot(snapshot, {status: "waiting_permission", terminal: false});
  });
});

test("a write permission request outside owned paths fails as a path boundary violation", async (t) => {
  const { provider, spawned, child, workspace } = await startSession(t, {operation: "worker"});

  await child.emitEvent(streamEvents.permissionRequest({
    toolName: "Write",
    input: {file_path: `${workspace.outside}/foreign.mjs`, content: "no"}
  }));
  await flush();

  const snapshot = await provider.poll({session_id: spawned.session_id});
  await assertSnapshot(snapshot, {status: "failed", terminal: true, continuable: false});
  assert.equal(snapshot.error.class, "path_boundary");
});

test("a successful result maps to completed, terminal, and non-continuable", async (t) => {
  const { provider, spawned, child } = await startSession(t);

  await child.emitEvent(streamEvents.resultSuccess({ result: "contract summarised" }));
  await child.exit(0);

  const snapshot = await provider.poll({ sessionId: spawned.session_id });
  await assertSnapshot(snapshot, { status: "completed", terminal: true, continuable: false });
  assert.equal(snapshot.error ?? null, null);
  assert.equal(typeof snapshot.response, "string");
  assert.match(snapshot.response, /contract summarised/);
});

test("a CLI error result maps to failed with a provider error code", async (t) => {
  const { provider, spawned, child } = await startSession(t);

  await child.emitEvent(streamEvents.resultError({ subtype: "error_during_execution" }));
  await child.exit(1);

  const snapshot = await provider.poll({ sessionId: spawned.session_id });
  await assertSnapshot(snapshot, { status: "failed", terminal: true, continuable: false });
  assert.equal(snapshot.error.class, "provider");
  assert.equal(snapshot.error.provider_error_code, "error_during_execution");
});

test("a non-zero exit without a result is a failed terminal session", async (t) => {
  const { provider, spawned, child } = await startSession(t);

  await child.exit(2);

  const snapshot = await provider.poll({ sessionId: spawned.session_id });
  await assertSnapshot(snapshot, { status: "failed", terminal: true, continuable: false });
  assert.equal(snapshot.error.class, "provider");
});

test("terminal state and continuation capability never contradict each other", async (t) => {
  const { provider, spawned, child } = await startSession(t);

  await child.emitEvent(streamEvents.resultSuccess({}));
  await child.exit(0);
  const completed = await provider.poll({ sessionId: spawned.session_id });

  assert.ok(TERMINAL_STATUSES.includes(completed.status));
  assert.equal(completed.terminal, true);
  assert.equal(completed.continuable, false);
  await rejectsWith(
    provider.send({ sessionId: spawned.session_id, message: "continue" }),
    "capability",
    "send on a terminal session"
  );
});

test("send is refused while the session is not continuable", async (t) => {
  const { provider, spawned, child } = await startSession(t);

  const running = await provider.poll({ sessionId: spawned.session_id });
  assert.equal(running.continuable, false, "the initial release does not advertise continuation");
  await rejectsWith(
    provider.send({ sessionId: spawned.session_id, message: "continue" }),
    "capability",
    "send on a non-continuable session"
  );

  assert.doesNotMatch(child.stdinText, /continue/, "a refused send must not reach the CLI");
});

test("cancel is idempotent and terminal", async (t) => {
  const { provider, spawned, child } = await startSession(t);

  const first = await provider.cancel({ sessionId: spawned.session_id });
  await assertSnapshot(first, { status: "cancelled", terminal: true, continuable: false });
  assert.ok(child.killed, "cancel must signal the provider child");

  const second = await provider.cancel({ sessionId: spawned.session_id });
  await assertSnapshot(second, { status: "cancelled", terminal: true, continuable: false });
  assert.equal(second.session_id, first.session_id);

  const polled = await provider.poll({ sessionId: spawned.session_id });
  assert.equal(polled.status, "cancelled");
});

test("cancel escalates to SIGKILL when the provider child ignores SIGTERM", async (t) => {
  const { provider, spawned, child } = await startSession(t, {
    packetOverrides: {},
    providerOptions: {killGraceMs: 5}
  });
  child.kill = (signal = "SIGTERM") => {
    child.killed = true;
    child.signals.push(signal);
    if (signal === "SIGKILL") void child.exit(null, signal);
    return true;
  };

  await provider.cancel({session_id: spawned.session_id});
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
});

test("a completed result also reaps a child that does not exit", async (t) => {
  const { provider, spawned, child } = await startSession(t, {
    providerOptions: {killGraceMs: 5}
  });
  child.kill = (signal = "SIGTERM") => {
    child.killed = true;
    child.signals.push(signal);
    if (signal === "SIGKILL") void child.exit(null, signal);
    return true;
  };

  await child.emitEvent(streamEvents.resultSuccess({result: "done"}));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const snapshot = await provider.poll({session_id: spawned.session_id});
  assert.equal(snapshot.status, "completed");
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
});

test("close is refused until the provider child reaches a terminal state", async (t) => {
  const { provider, spawned, child } = await startSession(t);

  await rejectsWith(provider.close({ sessionId: spawned.session_id }), "capability", "close on a running session");
  assert.equal(child.killed, false, "a refused close must not kill the child");

  const stillRunning = await provider.poll({ sessionId: spawned.session_id });
  assert.equal(stillRunning.status, "running");
});

test("close releases retained state after a terminal session", async (t) => {
  const { provider, spawned, child, packet } = await startSession(t, {operation: "worker"});

  await child.emitEvent(streamEvents.resultSuccess({}));
  await child.exit(0);

  const closed = await provider.close({ sessionId: spawned.session_id });
  await assertSnapshot(closed, { status: "completed", terminal: true, continuable: false });
  assert.doesNotThrow(() => validateWorkerResult(packet, closed));
  assert.equal(closed.provider_status, "completed");
  assert.equal(closed.accepted, true);

  await rejectsWith(
    provider.poll({ sessionId: spawned.session_id }),
    "stale_activation",
    "poll after the session state was released"
  );
  assert.deepEqual(await provider.list(), {sessions: []}, "closed sessions are not retained");
});

test("list reports retained sessions without leaking request material", async (t) => {
  const { provider, spawned } = await startSession(t);

  const listed = await provider.list();
  assert.equal(listed.sessions.length, 1);
  const [entry] = listed.sessions;
  assert.equal(entry.session_id, spawned.session_id);
  assert.ok(PUBLIC_STATUSES.includes(entry.status));
  assert.equal(typeof entry.terminal, "boolean");
  assert.equal(typeof entry.continuable, "boolean");
  await assertSnapshot(entry, { session_id: spawned.session_id });
});

test("provider-wide close cancels live children and releases all retained state", async (t) => {
  const { provider, child } = await startSession(t);
  assert.deepEqual(await provider.close(), {closed: true});
  assert.equal(child.killed, true);
  assert.deepEqual(await provider.list(), {sessions: []});
});

test("terminal worker with changed files resolves intake instead of leaving it pending", async (t) => {
  const {provider, spawned, child} = await startSession(t, {
    operation: "worker",
    providerOptions: {
      worktreeObserverFactory: () => ({
        async captureBaseline() {
          return {observed_paths: 0, baseline_digest: "a".repeat(64), stats: {hashed_files: 0, hashed_bytes: 0}};
        },
        async captureStableFinal() {
          return {
            observation: "stable",
            snapshot_count: 2,
            baseline_digest: "a".repeat(64),
            final_digest: "b".repeat(64),
            changed_paths: ["tests/claude/owned.mjs"],
            owned_changes: ["tests/claude/owned.mjs"],
            outside_owned_changes: [],
            records: [],
            stats: {hashed_files: 1, hashed_bytes: 100, porcelain_bytes: 50, observed_paths: 1}
          };
        }
      })
    }
  });

  await child.emitEvent(streamEvents.resultError({subtype: "error_during_execution"}));
  await child.exit(1);
  await flush();

  const failed = await provider.poll({session_id: spawned.session_id});
  assert.equal(failed.status, "failed");
  assert.equal(failed.intake_status, "rejected", "terminal failed worker with changes must resolve intake");
  assert.notEqual(failed.intake_status, "pending", "terminal worker must never remain pending");
  assert.equal(failed.worktree_state.quarantined, true, "failed worker with changes must be quarantined");
  assert.equal(failed.worktree_state.recovery_required, true);
});

test("finalization waits for child exit before stable worktree observation", async (t) => {
  let exitHandled = false;
  const observerCalls = [];
  const {provider, spawned, child} = await startSession(t, {
    operation: "worker",
    providerOptions: {
      worktreeObserverFactory: () => ({
        async captureBaseline() {
          observerCalls.push("baseline");
          return {observed_paths: 0, baseline_digest: "a".repeat(64), stats: {hashed_files: 0, hashed_bytes: 0}};
        },
        async captureStableFinal() {
          observerCalls.push(`stable-final-after-exit:${exitHandled}`);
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
      })
    }
  });

  const originalExit = child.exit.bind(child);
  child.exit = async (code, signal) => {
    await new Promise(resolve => setTimeout(resolve, 10));
    exitHandled = true;
    return originalExit(code, signal);
  };

  await child.emitEvent(streamEvents.resultSuccess({result: "done"}));
  await child.exit(0);
  await flush();

  const completed = await provider.poll({session_id: spawned.session_id});
  assert.equal(completed.status, "completed");
  assert.ok(observerCalls.some(call => call.includes("stable-final-after-exit:true")),
    "captureStableFinal must wait for child exit");
});

test("repeated cancellation is idempotent and does not escalate termination twice", async (t) => {
  const signals = [];
  const {provider, spawned, child} = await startSession(t, {
    providerOptions: {killGraceMs: 100}
  });

  child.kill = (signal = "SIGTERM") => {
    signals.push(signal);
    child.killed = true;
    if (signal === "SIGKILL") void child.exit(null, signal);
    return true;
  };

  await provider.cancel({session_id: spawned.session_id});
  await provider.cancel({session_id: spawned.session_id});
  await provider.cancel({session_id: spawned.session_id});

  // Wait for potential escalation
  await new Promise(resolve => setTimeout(resolve, 150));

  const cancelled = await provider.poll({session_id: spawned.session_id});
  assert.equal(cancelled.status, "cancelled");
  assert.equal(signals.filter(s => s === "SIGTERM").length, 1, "SIGTERM should be sent exactly once");
  assert.ok(signals.filter(s => s === "SIGKILL").length <= 1, "SIGKILL should be sent at most once");
});

test("unproved child quiescence rejects and quarantines without observing a live worktree", async (t) => {
  let observationCalled = false;
  const {provider, spawned, child} = await startSession(t, {
    operation: "worker",
    providerOptions: {
      killGraceMs: 5,
      worktreeObserverFactory: () => ({
        async captureBaseline() {
          return {observed_paths: 0, baseline_digest: "a".repeat(64), stats: {hashed_files: 0, hashed_bytes: 0}};
        },
        async captureStableFinal() {
          observationCalled = true;
          throw new Error("must not observe before process quiescence");
        }
      })
    }
  });

  child.kill = () => {
    child.killed = true;
    return true;
  };
  await child.emitEvent(streamEvents.resultError({message: "provider failed"}));
  const pollPromise = provider.poll({session_id: spawned.session_id});
  let snapshot;
  try {
    snapshot = await Promise.race([
      pollPromise,
      new Promise((resolve) => setTimeout(() => resolve("still-pending"), 50))
    ]);
    assert.notEqual(snapshot, "still-pending", "quiescence proof must have a bounded failure path");
  } finally {
    await child.exit(null, "SIGKILL");
    await pollPromise;
  }

  assert.equal(observationCalled, false);
  assert.equal(snapshot.intake_status, "rejected");
  assert.equal(snapshot.worktree_state.observation, "failed");
  assert.equal(snapshot.worktree_state.disposition, "unknown");
  assert.equal(snapshot.worktree_state.quarantined, true);
});
