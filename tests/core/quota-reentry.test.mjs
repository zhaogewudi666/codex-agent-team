import assert from "node:assert/strict";
import test from "node:test";

import {createAvailabilityStore} from "../../src/routing/availability-store.mjs";
import {createQuotaCatalog} from "../../src/routing/quota-catalog.mjs";

function manualClock(start = 0) {
  let value = start;
  return {now: () => value, advance: (milliseconds) => { value += milliseconds; }};
}

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return {promise, resolve};
}

test("reset re-entry probes once on the next invocation and a successful probe returns the bucket", async () => {
  const clock = manualClock(1_000);
  const store = createAvailabilityStore({
    initial: [{
      provider: "claude-code",
      bucket: "weekly",
      state: "exhausted",
      reset_at: 2_000,
      next_probe_at: 2_000,
      revision: 1,
      failures: 1
    }]
  });
  let probes = 0;
  const catalog = createQuotaCatalog({
    clock,
    store,
    adapters: {
      "claude-code": {probe: async () => {
        probes += 1;
        return [{provider: "claude-code", bucket: "weekly", remaining_ratio: 0.8, observed_at: clock.now()}];
      }}
    }
  });

  const before = await catalog.refresh({invocation_id: "before-reset", providers: ["claude-code"]});
  assert.equal(before.entries[0].state, "exhausted");
  assert.equal(probes, 0);

  clock.advance(1_000);
  const [first, duplicate] = await Promise.all([
    catalog.refresh({invocation_id: "after-reset", providers: ["claude-code"]}),
    catalog.refresh({invocation_id: "after-reset", providers: ["claude-code"]})
  ]);
  assert.equal(probes, 1);
  assert.equal(first.entries[0].state, "available");
  assert.equal(duplicate.entries[0].state, "available");
});

test("failed recovery enters bounded cooldown backoff without a daemon or timer", async () => {
  const clock = manualClock(10_000);
  const store = createAvailabilityStore({
    initial: [{
      provider: "grok-build",
      bucket: "weekly",
      state: "cooldown",
      reset_at: 9_000,
      next_probe_at: 10_000,
      revision: 1,
      failures: 1
    }]
  });
  let probes = 0;
  const catalog = createQuotaCatalog({
    clock,
    store,
    backoffMs: [1_000, 2_000, 4_000],
    adapters: {
      "grok-build": {probe: async () => {
        probes += 1;
        throw Object.assign(new Error("rate limited"), {failure_reason: "rate_limited"});
      }}
    }
  });

  const failed = await catalog.refresh({invocation_id: "probe-fails", providers: ["grok-build"]});
  assert.equal(failed.entries[0].state, "cooldown");
  assert.equal(failed.entries[0].next_probe_at, 12_000);
  assert.equal(probes, 1);

  clock.advance(1_999);
  await catalog.refresh({invocation_id: "not-due", providers: ["grok-build"]});
  assert.equal(probes, 1);
  assert.equal(Object.hasOwn(catalog, "start"), false);
  assert.equal(Object.hasOwn(catalog, "schedule"), false);
});

test("availability compare-and-swap rejects stale concurrent writers", async () => {
  const store = createAvailabilityStore({
    initial: [{provider: "grok-build", bucket: "weekly", state: "unknown", revision: 3}]
  });

  const accepted = await store.compareAndSwap("grok-build", "weekly", 3, {state: "available"});
  const rejected = await store.compareAndSwap("grok-build", "weekly", 3, {state: "exhausted"});
  const current = await store.get("grok-build", "weekly");

  assert.equal(accepted.updated, true);
  assert.equal(rejected.updated, false);
  assert.equal(current.state, "available");
  assert.equal(current.revision, 4);
});

test("concurrent recovery invocations use a CAS probing claim so only one canary runs", async () => {
  const clock = manualClock(5_000);
  const store = createAvailabilityStore({
    initial: [{
      provider: "grok-build",
      bucket: "weekly",
      state: "exhausted",
      reset_at: 5_000,
      next_probe_at: 5_000,
      revision: 1,
      failures: 1
    }]
  });
  const gate = deferred();
  let probes = 0;
  const catalog = createQuotaCatalog({
    clock,
    store,
    adapters: {
      "grok-build": {probe: async () => {
        probes += 1;
        await gate.promise;
        return [{provider: "grok-build", bucket: "weekly", remaining_ratio: 0.8, observed_at: clock.now()}];
      }}
    }
  });

  const first = catalog.refresh({invocation_id: "concurrent-a", providers: ["grok-build"]});
  const second = catalog.refresh({invocation_id: "concurrent-b", providers: ["grok-build"]});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(probes, 1);
  gate.resolve();
  await Promise.all([first, second]);
  assert.equal((await catalog.snapshot()).entries[0].state, "available");
});
