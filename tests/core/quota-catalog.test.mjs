import assert from "node:assert/strict";
import test from "node:test";

import {createAvailabilityStore} from "../../src/routing/availability-store.mjs";
import {
  createQuotaCatalog,
  normalizeQuotaEvidence
} from "../../src/routing/quota-catalog.mjs";
import {
  createQuotaTelemetryAdapters,
  parseClaudeRateLimitEvent,
  parseGrokBillingResult,
  normalizeHostUsageFeed
} from "../../src/routing/quota-adapters.mjs";
import {assertMatchesSchema} from "../claude/helpers/schema-validator.mjs";

const NOW = Date.parse("2026-08-11T00:00:00.000Z");
const clock = {now: () => NOW};

test("quota evidence normalizes all routing states with bounded bucket and reset identity", () => {
  const examples = [
    [{provider: "claude-code", bucket: "weekly", remaining_ratio: null}, "unknown"],
    [{provider: "claude-code", bucket: "weekly", remaining_ratio: 0.8}, "available"],
    [{provider: "claude-code", bucket: "weekly", remaining_ratio: 0.15}, "low"],
    [{provider: "claude-code", bucket: "weekly", remaining_ratio: 0}, "exhausted"],
    [{provider: "claude-code", bucket: "weekly", state: "cooldown", retry_at: "2026-08-11T00:05:00.000Z"}, "cooldown"],
    [{provider: "claude-code", bucket: "weekly", state: "probing"}, "probing"]
  ];

  for (const [input, expected] of examples) {
    const normalized = normalizeQuotaEvidence(input, {now: NOW, reserveThreshold: 0.15});
    assert.equal(normalized.state, expected);
    assert.equal(normalized.provider, "claude-code");
    assert.equal(normalized.bucket, "weekly");
    assert.match(normalized.evidence_digest, /^[0-9a-f]{64}$/);
    assert.ok(Buffer.byteLength(JSON.stringify(normalized)) <= 4096);
  }
});

test("native and host quota adapters fail closed to unknown without reading credentials", () => {
  const claude = parseClaudeRateLimitEvent({
    type: "rate_limit_event",
    bucket: "five-hour",
    remaining_ratio: 0.1,
    reset_at: "2026-08-11T01:00:00.000Z"
  }, {now: NOW});
  const grok = parseGrokBillingResult({
    bucket: "weekly",
    remaining: 72,
    limit: 100,
    resetsAt: "2026-08-12T00:00:00.000Z"
  }, {now: NOW});
  const methodMissing = parseGrokBillingResult({error: {code: -32601, message: "Method not found"}}, {now: NOW});
  const malformed = parseGrokBillingResult({remaining: "secret"}, {now: NOW});
  const freshHost = normalizeHostUsageFeed({
    provider: "grok-build",
    bucket: "weekly",
    remaining_ratio: 0.7,
    observed_at: "2026-08-10T23:59:45.000Z"
  }, {now: NOW, freshnessMs: 60_000});
  const staleHost = normalizeHostUsageFeed({
    provider: "grok-build",
    bucket: "weekly",
    remaining_ratio: 0,
    observed_at: "2026-08-10T23:00:00.000Z"
  }, {now: NOW, freshnessMs: 60_000});

  assert.equal(claude.state, "low");
  assert.equal(grok.state, "available");
  assert.equal(methodMissing.state, "unknown");
  assert.equal(malformed.state, "unknown");
  assert.equal(freshHost.state, "available");
  assert.equal(staleHost.state, "unknown", "stale zero must never fabricate exhaustion");
  const serialized = JSON.stringify([claude, grok, methodMissing, malformed, freshHost, staleHost]);
  assert.doesNotMatch(serialized, /credential|cookie|authorization|token/i);
});

test("server-owned quota telemetry composes native Claude and Grok parsers", async () => {
  const adapters = createQuotaTelemetryAdapters({
    claudeTelemetry: async () => [{
      type: "rate_limit_event",
      bucket: "five-hour",
      remaining_ratio: 0.1,
      observed_at: NOW
    }],
    grokTelemetry: async () => ({bucket: "weekly", remaining: 80, limit: 100, observed_at: NOW})
  });
  const [claude, grok] = await Promise.all([
    adapters["claude-code"].probe({buckets: ["five-hour"]}),
    adapters["grok-build"].probe({buckets: ["weekly"]})
  ]);

  assert.equal(claude[0].state, "low");
  assert.equal(grok[0].state, "available");
});

test("quota refresh is deduplicated once per invocation and produces an exact snapshot digest", async () => {
  let probes = 0;
  const catalog = createQuotaCatalog({
    clock,
    adapters: {
      "claude-code": {probe: async () => {
        probes += 1;
        return [{provider: "claude-code", bucket: "weekly", remaining_ratio: 0.7, observed_at: NOW}];
      }}
    }
  });

  const [left, right] = await Promise.all([
    catalog.refresh({invocation_id: "same", providers: ["claude-code"]}),
    catalog.refresh({invocation_id: "same", providers: ["claude-code"]})
  ]);

  assert.equal(probes, 1);
  assert.equal(left.digest, right.digest);
  assert.match(left.digest, /^[0-9a-f]{64}$/);
  assert.equal(left.entries[0].state, "available");
  await assertMatchesSchema("provider-availability.schema.json", left, "provider availability");
});

test("a stale host feed cannot overwrite live availability with fabricated exhaustion", async () => {
  const catalog = createQuotaCatalog({clock});
  const snapshot = await catalog.refresh({
    invocation_id: "stale-host",
    providers: [],
    host_feeds: [{
      provider: "grok-build",
      bucket: "weekly",
      remaining_ratio: 0,
      observed_at: NOW - 3_600_000,
      source: "host-feed"
    }]
  });

  assert.equal(snapshot.entries[0].state, "unknown");
});

test("lower-priority host evidence cannot overwrite provider-native quota evidence", async () => {
  const catalog = createQuotaCatalog({
    clock,
    adapters: {
      "grok-build": {probe: async () => [{
        provider: "grok-build",
        bucket: "weekly",
        remaining_ratio: 0.7,
        observed_at: NOW,
        source: "grok-acp-billing"
      }]}
    }
  });
  const snapshot = await catalog.refresh({
    invocation_id: "evidence-priority",
    providers: ["grok-build"],
    host_feeds: [{
      provider: "grok-build",
      bucket: "weekly",
      remaining_ratio: 0,
      observed_at: NOW,
      source: "host-feed"
    }]
  });

  assert.equal(snapshot.entries[0].state, "available");
  assert.equal(snapshot.entries[0].source, "grok-acp-billing");
});

test("every CAS retry rechecks evidence priority against a concurrent native writer", async () => {
  const base = createAvailabilityStore();
  let injected = false;
  const store = {
    get: (...args) => base.get(...args),
    snapshot: (...args) => base.snapshot(...args),
    async compareAndSwap(provider, bucket, revision, patch) {
      if (!injected && patch.source === "host-feed") {
        injected = true;
        await base.compareAndSwap(provider, bucket, 0, normalizeQuotaEvidence({
          provider,
          bucket,
          remaining_ratio: 0.8,
          observed_at: NOW,
          source: "grok-acp-billing"
        }, {now: NOW}));
        return {updated: false, current: await base.get(provider, bucket)};
      }
      return base.compareAndSwap(provider, bucket, revision, patch);
    }
  };
  const catalog = createQuotaCatalog({clock, store});
  const snapshot = await catalog.refresh({
    invocation_id: "priority-cas-race",
    providers: [],
    host_feeds: [{
      provider: "grok-build",
      bucket: "weekly",
      remaining_ratio: 0,
      observed_at: NOW,
      source: "host-feed"
    }]
  });

  assert.equal(snapshot.entries[0].state, "available");
  assert.equal(snapshot.entries[0].source, "grok-acp-billing");
});
