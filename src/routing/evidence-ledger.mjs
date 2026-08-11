const bounded = (value, maximum = 128) => typeof value === "string" && value.trim()
  ? value.trim().slice(0, maximum)
  : null;

export function createRoutingEvidenceLedger({limit = 50} = {}) {
  const maximum = Math.max(1, Math.min(Number(limit) || 50, 50));
  const nodes = [];
  let totalRecorded = 0;

  const matches = (node, provider, model, taskClass) => node.task_class === taskClass
    && node.selected_provider === provider
    && node.selected_model === model;

  return Object.freeze({
    async record(signal) {
      if (signal?.kind !== "route_outcome") return;
      const taskClass = bounded(signal.task_class) ?? "unknown";
      const selectedProvider = bounded(signal.selected_provider);
      const selectedModel = bounded(signal.selected_model);
      const eligible = (Array.isArray(signal.eligible) ? signal.eligible : [])
        .filter((entry) => bounded(entry?.provider) && bounded(entry?.model))
        .slice(0, 256)
        .map((entry) => ({provider: bounded(entry.provider), model: bounded(entry.model)}));
      nodes.push(Object.freeze({
        task_class: taskClass,
        selected_provider: selectedProvider,
        selected_model: selectedModel,
        accepted: signal.accepted === true,
        material: signal.material === true,
        quality: Number.isFinite(Number(signal.quality)) ? Math.max(0, Math.min(1, Number(signal.quality))) : null,
        ttvr_ms: Number.isFinite(Number(signal.ttvr_ms)) ? Math.max(0, Math.round(Number(signal.ttvr_ms))) : null,
        cost_units: Number.isFinite(Number(signal.cost_units)) ? Math.max(0, Number(signal.cost_units)) : null,
        eligible_count: eligible.length,
        eligible
      }));
      totalRecorded += 1;
      while (nodes.length > maximum) nodes.shift();
    },
    starvation(provider, model, taskClass) {
      let value = 0;
      for (const node of nodes) {
        if (node.task_class !== taskClass || node.material !== true || node.accepted !== true
          || !node.eligible.some((entry) => entry.provider === provider && entry.model === model)) continue;
        value = node.selected_provider === provider && node.selected_model === model
          ? 0
          : Math.min(10_000, value + 1);
      }
      return value;
    },
    acceptedCount(provider, model, taskClass) {
      return nodes.filter((node) => node.material === true && node.accepted === true
        && matches(node, provider, model, taskClass)).length;
    },
    performance(provider, model, taskClass) {
      const samples = nodes.filter((node) => node.material === true && node.accepted === true
        && matches(node, provider, model, taskClass));
      const average = (field) => {
        const values = samples.map((node) => node[field]).filter((value) => value !== null);
        return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
      };
      return {
        samples: samples.length,
        quality: average("quality"),
        ttvr_ms: average("ttvr_ms"),
        cost_units: average("cost_units")
      };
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
