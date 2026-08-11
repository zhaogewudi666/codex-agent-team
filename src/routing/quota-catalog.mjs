import {createAvailabilityStore} from "./availability-store.mjs";
import {routingDigest} from "./model-catalog.mjs";

const QUOTA_STATES = new Set(["unknown", "available", "low", "exhausted", "cooldown", "probing"]);
const EVIDENCE_PRIORITY = Object.freeze({
  "native-status": 5,
  "claude-stream": 5,
  "grok-acp-billing": 5,
  "provider-terminal": 6,
  "host-feed": 3,
  "host-feed-stale": 0,
  unknown: 0
});
const evidencePriority = (source) => EVIDENCE_PRIORITY[source] ?? 1;

const bounded = (value, maximum = 128) => typeof value === "string" && value.trim()
  ? value.trim().slice(0, maximum)
  : null;

const toMillis = (value) => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

const ratio = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 && numeric <= 1 ? numeric : null;
};

export function normalizeQuotaEvidence(input, {now = Date.now(), reserveThreshold = 0.15} = {}) {
  const provider = bounded(input?.provider) ?? "unknown";
  const bucket = bounded(input?.bucket) ?? "unknown";
  const remainingRatio = ratio(input?.remaining_ratio);
  let state = QUOTA_STATES.has(input?.state) ? input.state : "unknown";
  if (remainingRatio === 0) state = "exhausted";
  else if (remainingRatio !== null && remainingRatio <= reserveThreshold) state = "low";
  else if (remainingRatio !== null) state = "available";
  const observedAt = toMillis(input?.observed_at) ?? now;
  const resetAt = toMillis(input?.reset_at);
  const nextProbeAt = toMillis(input?.next_probe_at ?? input?.retry_at);
  const source = bounded(input?.source) ?? "unknown";
  const evidence = {
    provider,
    bucket,
    state,
    remaining_ratio: remainingRatio,
    reset_at: resetAt,
    next_probe_at: nextProbeAt,
    observed_at: observedAt,
    source
  };
  return Object.freeze({...evidence, evidence_digest: routingDigest("quota-evidence", evidence)});
}

const requestedBuckets = (providers) => {
  const results = [];
  for (const entry of (Array.isArray(providers) ? providers : []).slice(0, 256)) {
    const provider = typeof entry === "string" ? entry : entry?.provider;
    const bucket = typeof entry === "string" ? null : entry?.bucket ?? "default";
    if (typeof provider !== "string" || !provider) continue;
    if (!results.some((item) => item.provider === provider && item.bucket === bucket)) results.push({provider, bucket});
  }
  return results;
};

export function createQuotaCatalog({
  adapters = {},
  store = createAvailabilityStore(),
  clock = {now: Date.now},
  reserveThreshold = 0.15,
  hostFeedFreshnessMs = 60_000,
  backoffMs = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000],
  withProviderProbe = async (_provider, callback) => callback()
} = {}) {
  const invocations = new Map();
  let latest = null;

  const rebuildLatest = async ({invocationId = latest?.invocation_id ?? null, observedAt = latest?.observed_at ?? null} = {}) => {
    const entries = await store.snapshot();
    const body = {
      snapshot_version: 1,
      invocation_id: invocationId,
      observed_at: observedAt,
      entries
    };
    latest = Object.freeze({...body, digest: routingDigest("quota-snapshot", body)});
    return structuredClone(latest);
  };

  const upsert = async (entry) => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const current = await store.get(entry.provider, entry.bucket);
      if (current !== null) {
        const currentPriority = evidencePriority(current.source);
        const incomingPriority = evidencePriority(entry.source);
        if (currentPriority > incomingPriority) return current;
        if (currentPriority === incomingPriority
          && Number.isFinite(current.observed_at)
          && Number.isFinite(entry.observed_at)
          && current.observed_at > entry.observed_at) return current;
      }
      const updated = await store.compareAndSwap(
        entry.provider,
        entry.bucket,
        current?.revision ?? 0,
        {...entry, failures: Number.isInteger(entry.failures) ? entry.failures : current?.failures ?? 0}
      );
      if (updated.updated) return updated.current;
    }
    return store.get(entry.provider, entry.bucket);
  };

  const failureEntry = (provider, bucket, current, error) => {
    const failures = (current?.failures ?? 0) + 1;
    const failureReason = error?.failure_reason ?? error?.code;
    const state = failureReason === "quota_exhausted" || failureReason === "balance_exhausted"
      ? "exhausted"
      : "cooldown";
    const delay = backoffMs[Math.min(failures - 1, backoffMs.length - 1)] ?? 60 * 60_000;
    const resetAt = Number.isFinite(current?.reset_at) ? current.reset_at : null;
    return normalizeQuotaEvidence({
      provider,
      bucket,
      state,
      observed_at: clock.now(),
      reset_at: resetAt,
      next_probe_at: resetAt !== null && resetAt > clock.now() ? resetAt : clock.now() + delay,
      source: "probe-failure"
    }, {now: clock.now(), reserveThreshold});
  };

  const refreshOnce = async ({invocation_id, providers = [], host_feeds = []} = {}) => {
    const stored = await store.snapshot();
    const requested = requestedBuckets(providers).flatMap((entry) => {
      if (entry.bucket !== null) return [entry];
      const known = stored.filter((candidate) => candidate.provider === entry.provider);
      return known.length > 0
        ? known.map((candidate) => ({provider: entry.provider, bucket: candidate.bucket}))
        : [{provider: entry.provider, bucket: null}];
    });
    const grouped = new Map();
    for (const entry of requested) {
      let current = await store.get(entry.provider, entry.bucket);
      const retryAt = current?.next_probe_at ?? current?.reset_at;
      if ((current?.state === "exhausted" || current?.state === "cooldown")
        && Number.isFinite(retryAt) && retryAt > clock.now()) {
        continue;
      }
      if (current?.state === "probing" && Number.isFinite(retryAt) && retryAt > clock.now()) continue;
      if (["exhausted", "cooldown", "probing"].includes(current?.state)) {
        const claim = await store.compareAndSwap(entry.provider, entry.bucket, current.revision, {
          ...current,
          state: "probing",
          observed_at: clock.now(),
          next_probe_at: clock.now() + Math.max(1_000, backoffMs[0] ?? 60_000),
          source: "recovery-probe"
        });
        if (!claim.updated) continue;
        current = claim.current;
      }
      if (!grouped.has(entry.provider)) grouped.set(entry.provider, []);
      grouped.get(entry.provider).push(entry.bucket);
    }

    await Promise.all([...grouped].map(async ([provider, buckets]) => {
      const adapter = adapters[provider];
      if (!adapter || typeof adapter.probe !== "function") {
        for (const bucket of buckets) {
          const normalizedBucket = bucket ?? "default";
          const current = await store.get(provider, normalizedBucket);
          if (current === null) await upsert(normalizeQuotaEvidence({provider, bucket: normalizedBucket, state: "unknown", observed_at: clock.now()}, {now: clock.now(), reserveThreshold}));
        }
        return;
      }
      try {
        const result = await withProviderProbe(provider, () => adapter.probe({invocation_id, buckets: [...buckets]}));
        const entries = Array.isArray(result) ? result : [result];
        const observedBuckets = new Set();
        for (const raw of entries) {
          const normalized = normalizeQuotaEvidence({
            ...raw,
            source: bounded(raw?.source) ?? "native-status"
          }, {now: clock.now(), reserveThreshold});
          if (normalized.provider !== provider) continue;
          observedBuckets.add(normalized.bucket);
          await upsert({...normalized, failures: 0});
        }
        for (const bucket of buckets) {
          if (bucket !== null && !observedBuckets.has(bucket) && !(await store.get(provider, bucket))) {
            await upsert(normalizeQuotaEvidence({provider, bucket, state: "unknown", observed_at: clock.now()}, {now: clock.now(), reserveThreshold}));
          }
        }
      } catch (error) {
        for (const bucket of buckets) {
          const normalizedBucket = bucket ?? "default";
          const current = await store.get(provider, normalizedBucket);
          await upsert({...failureEntry(provider, normalizedBucket, current, error), failures: (current?.failures ?? 0) + 1});
        }
      }
    }));

    for (const raw of (Array.isArray(host_feeds) ? host_feeds : []).slice(0, 128)) {
      const observedAt = toMillis(raw?.observed_at);
      const stale = observedAt === null
        || observedAt > clock.now() + 5_000
        || clock.now() - observedAt > hostFeedFreshnessMs;
      const normalized = normalizeQuotaEvidence(stale ? {
        provider: raw?.provider,
        bucket: raw?.bucket,
        state: "unknown",
        observed_at: clock.now(),
        source: "host-feed-stale"
      } : raw, {now: clock.now(), reserveThreshold});
      const current = await store.get(normalized.provider, normalized.bucket);
      if (current !== null && evidencePriority(current.source) > evidencePriority(normalized.source)) continue;
      await upsert(normalized);
    }

    return rebuildLatest({
      invocationId: bounded(invocation_id) ?? "unknown",
      observedAt: new Date(clock.now()).toISOString()
    });
  };

  const record = async (signal) => {
    const provider = bounded(signal?.provider);
    const bucket = bounded(signal?.bucket) ?? "default";
    if (provider === null) return null;
    const current = await store.get(provider, bucket);
    const failureReason = signal?.failure_reason;
    let state = signal?.state;
    if (failureReason === "quota_exhausted" || failureReason === "balance_exhausted") state = "exhausted";
    if (failureReason === "rate_limited") state = "cooldown";
    if (!QUOTA_STATES.has(state)) state = "unknown";
    const failures = (current?.failures ?? 0) + (state === "exhausted" || state === "cooldown" ? 1 : 0);
    const delay = backoffMs[Math.min(Math.max(0, failures - 1), backoffMs.length - 1)] ?? 60 * 60_000;
    const normalized = normalizeQuotaEvidence({
      provider,
      bucket,
      state,
      remaining_ratio: signal?.remaining_ratio,
      reset_at: signal?.reset_at ?? current?.reset_at,
      next_probe_at: signal?.next_probe_at ?? ((state === "exhausted" || state === "cooldown") ? clock.now() + delay : null),
      observed_at: signal?.observed_at ?? clock.now(),
      source: signal?.source ?? "provider-terminal"
    }, {now: clock.now(), reserveThreshold});
    const result = await upsert({...normalized, failures});
    await rebuildLatest({
      invocationId: latest?.invocation_id ?? null,
      observedAt: new Date(clock.now()).toISOString()
    });
    return result;
  };

  return Object.freeze({
    refresh(input = {}) {
      const invocationId = bounded(input.invocation_id) ?? `anonymous-${clock.now()}`;
      if (!invocations.has(invocationId)) {
        invocations.set(invocationId, refreshOnce({...input, invocation_id: invocationId}));
        if (invocations.size > 50) invocations.delete(invocations.keys().next().value);
      }
      return invocations.get(invocationId);
    },
    record,
    async snapshot() {
      return rebuildLatest();
    }
  });
}
