export function selectCandidate({candidates}) {
  return {selected: candidates[0]?.id ?? null, rejected: []};
}
