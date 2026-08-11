import {normalizeQuotaEvidence} from "./quota-catalog.mjs";

const unknown = (provider, bucket, source, now) => normalizeQuotaEvidence({
  provider,
  bucket,
  state: "unknown",
  source,
  observed_at: now
}, {now});

export function parseClaudeRateLimitEvent(event, {now = Date.now()} = {}) {
  if (!event || event.type !== "rate_limit_event") return unknown("claude-code", "unknown", "claude-stream", now);
  return normalizeQuotaEvidence({
    provider: "claude-code",
    bucket: event.bucket ?? "unknown",
    remaining_ratio: event.remaining_ratio,
    reset_at: event.reset_at,
    retry_at: event.retry_at,
    state: event.state,
    source: "claude-stream",
    observed_at: event.observed_at ?? now
  }, {now});
}

export function parseGrokBillingResult(result, {now = Date.now()} = {}) {
  if (result?.error?.code === -32601) return unknown("grok-build", "unknown", "grok-acp-method-missing", now);
  const remaining = Number(result?.remaining);
  const limit = Number(result?.limit);
  if (!Number.isFinite(remaining) || !Number.isFinite(limit) || limit <= 0 || remaining < 0) {
    return unknown("grok-build", result?.bucket ?? "unknown", "grok-acp-malformed", now);
  }
  return normalizeQuotaEvidence({
    provider: "grok-build",
    bucket: result.bucket ?? "unknown",
    remaining_ratio: Math.min(1, remaining / limit),
    reset_at: result.resetsAt,
    source: "grok-acp-billing",
    observed_at: result.observed_at ?? now
  }, {now});
}

export function normalizeHostUsageFeed(feed, {now = Date.now(), freshnessMs = 60_000} = {}) {
  const provider = feed?.provider === "claude-code" || feed?.provider === "grok-build"
    ? feed.provider
    : "unknown";
  const bucket = typeof feed?.bucket === "string" && feed.bucket.trim() ? feed.bucket.trim().slice(0, 128) : "unknown";
  const observedAt = typeof feed?.observed_at === "number" ? feed.observed_at : Date.parse(feed?.observed_at);
  if (!Number.isFinite(observedAt) || observedAt > now + 5_000 || now - observedAt > freshnessMs) {
    return unknown(provider, bucket, "host-feed-stale", now);
  }
  return normalizeQuotaEvidence({
    provider,
    bucket,
    remaining_ratio: feed.remaining_ratio,
    reset_at: feed.reset_at,
    source: "host-feed",
    observed_at: observedAt
  }, {now});
}

export function createQuotaTelemetryAdapters({claudeTelemetry = null, grokTelemetry = null} = {}) {
  const adapters = {};
  if (typeof claudeTelemetry === "function") {
    adapters["claude-code"] = Object.freeze({
      async probe(context) {
        const result = await claudeTelemetry(context);
        return (Array.isArray(result) ? result : [result])
          .slice(0, 128)
          .map((event) => event?.provider === "claude-code"
            ? normalizeQuotaEvidence(event, {now: Date.now()})
            : parseClaudeRateLimitEvent(event));
      }
    });
  }
  if (typeof grokTelemetry === "function") {
    adapters["grok-build"] = Object.freeze({
      async probe(context) {
        const result = await grokTelemetry(context);
        return (Array.isArray(result) ? result : [result])
          .slice(0, 128)
          .map((entry) => entry?.provider === "grok-build"
            ? normalizeQuotaEvidence(entry, {now: Date.now()})
            : parseGrokBillingResult(entry));
      }
    });
  }
  return Object.freeze(adapters);
}
