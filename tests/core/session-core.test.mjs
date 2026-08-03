import assert from "node:assert/strict";
import test from "node:test";

import {createSessionCore, pollPayloadBytes} from "../../src/shared/session-core.mjs";

function fakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(callback, delay) {
      const id = nextId++;
      timers.set(id, {at: now + delay, callback});
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    tick(milliseconds) {
      now += milliseconds;
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= now);
      for (const [id, timer] of due) {
        timers.delete(id);
        timer.callback();
      }
    },
    get activeTimers() {
      return timers.size;
    },
    get nextTimerAt() {
      return Math.min(...[...timers.values()].map(({at}) => at));
    }
  };
}

test("session revision records only new bounded events", () => {
  const clock = fakeClock();
  const core = createSessionCore({id: "session-1", budgetMs: 10_000, clock, maxEvents: 4, maxEventBytes: 4096});

  assert.equal(core.revision, 0);
  core.bump("status", {status: "running"});
  core.bump("output", {text: "one"});
  core.bump("output", {text: "two"});

  assert.equal(core.revision, 3);
  assert.deepEqual(core.eventsSince(1).events.map(({revision, kind}) => [revision, kind]), [[2, "output"], [3, "output"]]);
  assert.throws(() => core.eventsSince(4), (error) => error.code === "revision_ahead");
});

test("waiters wake on change or return not modified at the deadline", async () => {
  const clock = fakeClock();
  const core = createSessionCore({id: "session-2", budgetMs: 10_000, clock});

  const changed = core.waitForChange(0, 1000);
  assert.equal(core.activeWaiters, 1);
  core.bump("status", {status: "running"});
  assert.deepEqual(await changed, {revision: 1, outcome: "changed", waited_ms: 0});

  const timedOut = core.waitForChange(1, 1000);
  clock.tick(1000);
  assert.deepEqual(await timedOut, {revision: 1, outcome: "not_modified", waited_ms: 1000});
  assert.equal(core.activeWaiters, 0);
  assert.equal(clock.activeTimers, 0);
});

test("observable activity updates telemetry and coalesces revision-neutral wakeups", async () => {
  const clock = fakeClock();
  const core = createSessionCore({id: "session-activity", budgetMs: 30_000, clock});

  core.touchActivity();
  assert.equal(core.revision, 1);
  assert.deepEqual(core.eventsSince(0).events.map(({kind}) => kind), ["activity"]);
  assert.deepEqual(core.timings, {
    spawn_ms: 0,
    first_event_ms: 0,
    terminal_ms: null,
    observation_ms: 0,
    last_activity_ms: 0,
    silence_ms: 0,
    deadline_remaining_ms: 30_000
  });
  assert.equal(core.overhead.activity_event_count, 1);
  assert.equal(core.overhead.activity_wake_count, 1);

  const waiting = core.waitForChange(core.revision, 5_000);
  clock.tick(1_000);
  core.touchActivity();
  assert.equal(core.revision, 1, "activity inside the coalescing window must stay revision-neutral");
  assert.equal(core.overhead.activity_event_count, 2);
  assert.equal(core.overhead.activity_wake_count, 1);
  assert.equal(core.timings.last_activity_ms, 1_000);
  assert.equal(core.timings.silence_ms, 0);

  clock.tick(4_000);
  assert.deepEqual(await waiting, {revision: 1, outcome: "not_modified", waited_ms: 5_000});
  assert.equal(core.revision, 1, "a not-modified poll must not mutate the session");

  clock.tick(5_000);
  core.touchActivity();
  assert.equal(core.revision, 2);
  assert.equal(core.overhead.activity_event_count, 3);
  assert.equal(core.overhead.activity_wake_count, 2);
});

test("an already-signalled event records activity without a duplicate wakeup", () => {
  const clock = fakeClock();
  const core = createSessionCore({id: "session-output-activity", budgetMs: 30_000, clock});

  core.bump("output", {text: "one"});
  core.touchActivity({revisionAlreadyAdvanced: true});
  assert.equal(core.revision, 1);
  assert.deepEqual(core.eventsSince(0).events.map(({kind}) => kind), ["output"]);
  assert.equal(core.overhead.activity_event_count, 1);
  assert.equal(core.overhead.activity_wake_count, 0);

  clock.tick(9_999);
  core.touchActivity();
  assert.equal(core.revision, 1, "recent output must suppress a redundant activity wakeup");
  clock.tick(1);
  core.touchActivity();
  assert.equal(core.revision, 2);
  assert.deepEqual(core.eventsSince(0).events.map(({kind}) => kind), ["output", "activity"]);
});

test("activity never extends the immutable packet deadline", async () => {
  const clock = fakeClock();
  const core = createSessionCore({id: "session-deadline", budgetMs: 10_000, clock});

  clock.tick(9_999);
  core.touchActivity();
  assert.equal(core.timings.deadline_remaining_ms, 1);
  clock.tick(1);
  core.touchActivity();
  assert.equal(core.timings.deadline_remaining_ms, 0);
  assert.deepEqual(await core.waitForChange(core.revision, 1_000), {
    revision: core.revision,
    outcome: "not_modified",
    waited_ms: 0
  });
});

test("coalesced activity stays below the retained event ring during a long session", () => {
  const clock = fakeClock();
  const core = createSessionCore({id: "session-long-activity", budgetMs: 1_800_000, clock});

  for (let elapsed = 0; elapsed < 1_800_000; elapsed += 10_000) {
    core.touchActivity();
    clock.tick(10_000);
  }

  assert.equal(core.overhead.activity_event_count, 180);
  assert.equal(core.overhead.activity_wake_count, 180);
  assert.equal(core.eventsSince(0).reset_required, false);
  assert.equal(core.eventsSince(0).events.length, 180);
});

test("packet wait limits clamp a caller requested long poll", async () => {
  const clock = fakeClock();
  const core = createSessionCore({id: "session-limited", budgetMs: 10_000, maxWaitMs: 1000, clock});
  const waiting = core.waitForChange(0, 5000);

  assert.equal(clock.nextTimerAt, 1000);
  clock.tick(1000);
  assert.deepEqual(await waiting, {revision: 0, outcome: "not_modified", waited_ms: 1000});
});

test("event overflow requests a same-response snapshot reset", () => {
  const core = createSessionCore({id: "session-3", budgetMs: 10_000, clock: fakeClock(), maxEvents: 2, maxEventBytes: 4096});
  core.bump("output", {text: "one"});
  core.bump("output", {text: "two"});
  core.bump("output", {text: "three"});

  const result = core.eventsSince(0);
  assert.equal(result.reset_required, true);
  assert.equal(result.events.length, 2);
  assert.deepEqual(result.events.map(({revision}) => revision), [2, 3]);
});

test("release resolves waiters and leaves no active timer", async () => {
  const clock = fakeClock();
  const core = createSessionCore({id: "session-4", budgetMs: 10_000, clock});
  const waiting = core.waitForChange(0, 5000);

  core.release();

  assert.deepEqual(await waiting, {revision: 0, outcome: "not_modified", waited_ms: 0});
  assert.equal(core.activeWaiters, 0);
  assert.equal(clock.activeTimers, 0);
});

test("poll payload bytes count only returned response and serialized events", () => {
  const events = [{revision: 1, kind: "output", payload: {text: "🙂"}}];
  const expected = Buffer.byteLength("é") + Buffer.byteLength(JSON.stringify(events));

  assert.equal(pollPayloadBytes({
    response: "é",
    events,
    overhead: {bytes_returned: 999_999}
  }), expected);
  assert.equal(pollPayloadBytes({poll_outcome: "not_modified", events: []}), 0);
});
