export function aggregateUsage(entries) {
  const totals = new Map();
  for (const entry of entries) totals.set(entry.bucket, {...entry});
  return [...totals.values()];
}
