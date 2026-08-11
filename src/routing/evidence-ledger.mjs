const bounded = (value, maximum = 128) => typeof value === "string" && value.trim()
  ? value.trim().slice(0, maximum)
  : null;

export function createRoutingEvidenceLedger({limit = 50} = {}) {
  const maximum = Math.max(1, Math.min(Number(limit) || 50, 50));
  const nodes = [];
  const starvation = new Map();
  const acceptedCounts = new Map();
  let totalRecorded = 0;

  const key = (provider, model, taskClass) => `${provider}\0${model}\0${taskClass}`;

  return Object.freeze({
    async record(signal) {
      if (signal?.kind !== "route_outcome") return;
      const taskClass = bounded(signal.task_class) ?? "unknown";
      const selectedProvider = bounded(signal.selected_provider);
      const selectedModel = bounded(signal.selected_model);
      const eligible = (Array.isArray(signal.eligible) ? signal.eligible : [])
        .filter((entry) => bounded(entry?.provider) && bounded(entry?.model))
        .slice(0, 32)
        .map((entry) => ({provider: bounded(entry.provider), model: bounded(entry.model)}));
      for (const entry of eligible) {
        const routeKey = key(entry.provider, entry.model, taskClass);
        if (entry.provider === selectedProvider && entry.model === selectedModel) starvation.set(routeKey, 0);
        else starvation.set(routeKey, Math.min(10_000, (starvation.get(routeKey) ?? 0) + 1));
      }
      if (signal.accepted === true && selectedProvider && selectedModel) {
        const routeKey = key(selectedProvider, selectedModel, taskClass);
        acceptedCounts.set(routeKey, (acceptedCounts.get(routeKey) ?? 0) + 1);
      }
      nodes.push(Object.freeze({
        task_class: taskClass,
        selected_provider: selectedProvider,
        selected_model: selectedModel,
        accepted: signal.accepted === true,
        quality: Number.isFinite(Number(signal.quality)) ? Math.max(0, Math.min(1, Number(signal.quality))) : null,
        ttvr_ms: Number.isFinite(Number(signal.ttvr_ms)) ? Math.max(0, Math.round(Number(signal.ttvr_ms))) : null,
        cost_units: Number.isFinite(Number(signal.cost_units)) ? Math.max(0, Number(signal.cost_units)) : null,
        eligible_count: eligible.length
      }));
      totalRecorded += 1;
      while (nodes.length > maximum) nodes.shift();
    },
    starvation(provider, model, taskClass) {
      return starvation.get(key(provider, model, taskClass)) ?? 0;
    },
    acceptedCount(provider, model, taskClass) {
      return acceptedCounts.get(key(provider, model, taskClass)) ?? 0;
    },
    async snapshot() {
      return {
        ledger_version: 1,
        limit: maximum,
        total_recorded: totalRecorded,
        nodes: structuredClone(nodes)
      };
    }
  });
}
