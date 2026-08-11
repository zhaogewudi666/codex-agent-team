export function parseRetryAfter(value, {nowMs = Date.now(), maxDelayMs = 300_000} = {}) {
  if (typeof value !== "string") return null;
  const seconds = Number.parseInt(value, 10);
  if (Number.isFinite(seconds)) return Math.min(seconds * 1000, maxDelayMs);
  return null;
}
