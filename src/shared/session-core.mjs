const defaultClock = Object.freeze({
  now: () => Date.now(),
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (timer) => clearTimeout(timer)
});

const ACTIVITY_WAKE_INTERVAL_MS = 10_000;

function sessionError(message, code) {
  return Object.assign(new Error(message), {name: "SessionCoreError", kind: "configuration", code});
}

function eventBytes(event) {
  return Buffer.byteLength(JSON.stringify(event));
}

export function pollPayloadBytes(snapshot = {}) {
  if (snapshot?.poll_outcome === "not_modified") return 0;
  let bytes = 0;
  if (Object.hasOwn(snapshot, "response")) {
    bytes += Buffer.byteLength(String(snapshot.response ?? ""));
  }
  if (Array.isArray(snapshot?.events) && snapshot.events.length > 0) {
    bytes += Buffer.byteLength(JSON.stringify(snapshot.events));
  }
  return bytes;
}

export function createSessionCore({
  id,
  budgetMs,
  maxWaitMs = 30_000,
  clock = defaultClock,
  maxEvents = 256,
  maxEventBytes = 64 * 1024
}) {
  if (!id) throw sessionError("session id is required", "session_id_required");
  const startedAt = clock.now();
  let revision = 0;
  let released = false;
  let events = [];
  let bufferedBytes = 0;
  let lastActivityMs = null;
  let lastActivitySignalMs = null;
  const waiters = new Set();
  const timings = {
    spawn_ms: 0,
    first_event_ms: null,
    terminal_ms: null,
    observation_ms: 0
  };
  const overhead = {
    poll_count: 0,
    poll_not_modified_count: 0,
    poll_wait_ms_total: 0,
    bytes_returned: 0,
    hashed_files: 0,
    hashed_bytes: 0,
    activity_event_count: 0,
    activity_wake_count: 0
  };

  const elapsed = () => Math.max(0, clock.now() - startedAt);
  const settle = (waiter, outcome) => {
    if (!waiters.delete(waiter)) return;
    clock.clearTimeout(waiter.timer);
    const waitedMs = Math.max(0, clock.now() - waiter.startedAt);
    overhead.poll_wait_ms_total += waitedMs;
    if (outcome === "not_modified") overhead.poll_not_modified_count += 1;
    waiter.resolve({revision, outcome, waited_ms: waitedMs});
  };
  const wakeChanged = () => {
    for (const waiter of [...waiters]) settle(waiter, "changed");
  };
  const appendEvent = (kind, payload = null) => {
    revision += 1;
    if (timings.first_event_ms === null) timings.first_event_ms = elapsed();
    const event = {revision, kind, payload: structuredClone(payload)};
    let size = eventBytes(event);
    if (size > maxEventBytes) {
      event.payload = {truncated: true, sha256: null, total_bytes: size};
      size = eventBytes(event);
    }
    events.push(event);
    bufferedBytes += size;
    while (events.length > maxEvents || bufferedBytes > maxEventBytes) {
      const removed = events.shift();
      bufferedBytes -= eventBytes(removed);
    }
    if (kind === "status" && ["completed", "failed", "cancelled", "closed"].includes(payload?.status)) {
      timings.terminal_ms ??= elapsed();
    }
    wakeChanged();
    return revision;
  };

  const api = {
    get revision() {
      return revision;
    },
    get activeWaiters() {
      return waiters.size;
    },
    get timings() {
      const now = elapsed();
      return {
        ...structuredClone(timings),
        last_activity_ms: lastActivityMs,
        silence_ms: Math.max(0, now - (lastActivityMs ?? 0)),
        deadline_remaining_ms: Math.max(0, Number(budgetMs) - now)
      };
    },
    get overhead() {
      return structuredClone(overhead);
    },
    bump(kind, payload = null) {
      if (released) throw sessionError("session core is released", "session_released");
      return appendEvent(kind, payload);
    },
    touchActivity({revisionAlreadyAdvanced = false} = {}) {
      if (released) throw sessionError("session core is released", "session_released");
      const now = elapsed();
      lastActivityMs = now;
      overhead.activity_event_count += 1;
      if (revisionAlreadyAdvanced) {
        lastActivitySignalMs = now;
        return revision;
      }
      if (lastActivitySignalMs !== null && now - lastActivitySignalMs < ACTIVITY_WAKE_INTERVAL_MS) {
        return revision;
      }
      lastActivitySignalMs = now;
      overhead.activity_wake_count += 1;
      return appendEvent("activity", {last_activity_ms: now});
    },
    eventsSince(afterRevision) {
      if (!Number.isInteger(afterRevision) || afterRevision < 0) throw sessionError("after revision must be a non-negative integer", "revision_invalid");
      if (afterRevision > revision) throw sessionError("after revision is ahead of the session", "revision_ahead");
      const oldestRevision = events[0]?.revision ?? revision + 1;
      return {
        events: events.filter((event) => event.revision > afterRevision).map((event) => structuredClone(event)),
        reset_required: afterRevision < oldestRevision - 1,
        truncated: afterRevision < oldestRevision - 1
      };
    },
    waitForChange(afterRevision, waitMs) {
      overhead.poll_count += 1;
      if (!Number.isInteger(afterRevision) || afterRevision < 0) return Promise.reject(sessionError("after revision must be a non-negative integer", "revision_invalid"));
      if (afterRevision > revision) return Promise.reject(sessionError("after revision is ahead of the session", "revision_ahead"));
      if (revision > afterRevision) return Promise.resolve({revision, outcome: "changed", waited_ms: 0});
      const remaining = Math.max(0, Number(budgetMs) - elapsed());
      const boundedWait = Math.max(0, Math.min(
        Number(waitMs) || 0,
        30_000,
        Math.max(0, Number(maxWaitMs) || 0),
        remaining
      ));
      if (released || boundedWait === 0) {
        overhead.poll_not_modified_count += 1;
        return Promise.resolve({revision, outcome: "not_modified", waited_ms: 0});
      }
      return new Promise((resolve) => {
        const waiter = {resolve, startedAt: clock.now(), timer: null};
        waiter.timer = clock.setTimeout(() => settle(waiter, "not_modified"), boundedWait);
        waiters.add(waiter);
      });
    },
    recordPollResult({outcome, bytesReturned = 0, observationMs = 0, hashedFiles = 0, hashedBytes = 0} = {}) {
      overhead.bytes_returned += Math.max(0, bytesReturned);
      overhead.hashed_files += Math.max(0, hashedFiles);
      overhead.hashed_bytes += Math.max(0, hashedBytes);
      timings.observation_ms += Math.max(0, observationMs);
      if (outcome === "not_modified") overhead.poll_not_modified_count += 1;
    },
    release() {
      released = true;
      for (const waiter of [...waiters]) settle(waiter, "not_modified");
      events = [];
      bufferedBytes = 0;
    }
  };
  return api;
}
