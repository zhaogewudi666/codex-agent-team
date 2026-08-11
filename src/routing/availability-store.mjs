const keyOf = (provider, bucket) => `${provider}\0${bucket}`;
const clone = (value) => value === null || value === undefined ? null : structuredClone(value);

export function createAvailabilityStore({initial = [], limit = 128} = {}) {
  const maximum = Math.max(1, Math.min(Number(limit) || 128, 128));
  const records = new Map();
  for (const entry of (Array.isArray(initial) ? initial : []).slice(-maximum)) {
    if (typeof entry?.provider !== "string" || typeof entry?.bucket !== "string") continue;
    records.set(keyOf(entry.provider, entry.bucket), {
      ...clone(entry),
      revision: Number.isInteger(entry.revision) && entry.revision >= 0 ? entry.revision : 0
    });
  }

  return Object.freeze({
    async get(provider, bucket) {
      return clone(records.get(keyOf(provider, bucket)) ?? null);
    },
    async compareAndSwap(provider, bucket, expectedRevision, patch) {
      const key = keyOf(provider, bucket);
      const current = records.get(key) ?? null;
      const currentRevision = current?.revision ?? 0;
      const expected = expectedRevision === null || expectedRevision === undefined ? 0 : expectedRevision;
      if (currentRevision !== expected) return {updated: false, current: clone(current)};
      const next = {
        ...(current ?? {provider, bucket}),
        ...clone(patch),
        provider,
        bucket,
        revision: currentRevision + 1
      };
      records.set(key, next);
      while (records.size > maximum) records.delete(records.keys().next().value);
      return {updated: true, current: clone(next)};
    },
    async snapshot() {
      return [...records.values()]
        .sort((left, right) => left.provider.localeCompare(right.provider) || left.bucket.localeCompare(right.bucket))
        .map(clone);
    }
  });
}
