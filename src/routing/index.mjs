import {createModelCatalog, routingDigest} from "./model-catalog.mjs";
import {createQuotaCatalog} from "./quota-catalog.mjs";
import {createRoutingEvidenceLedger} from "./evidence-ledger.mjs";
import {createTaskRouter} from "./task-router.mjs";

const ROUTE_DIGEST_KEYS = Object.freeze([
  "model_catalog_digest",
  "quota_snapshot_digest",
  "route_decision_digest"
]);

const bounded = (value, maximum = 128) => typeof value === "string" && value.trim()
  ? value.trim().slice(0, maximum)
  : null;

export const computeRoutingDigest = (domain, value) => routingDigest(domain, value);

export function inspectRouteEvidence(packet) {
  const dispatch = packet?.dispatch && typeof packet.dispatch === "object" ? packet.dispatch : {};
  const present = ROUTE_DIGEST_KEYS.filter((key) => typeof dispatch[key] === "string" && dispatch[key].length > 0);
  return {
    legacy: present.length === 0,
    complete: present.length === ROUTE_DIGEST_KEYS.length,
    present,
    missing: ROUTE_DIGEST_KEYS.filter((key) => !present.includes(key)),
    values: Object.fromEntries(ROUTE_DIGEST_KEYS.map((key) => [key, dispatch[key] ?? null]))
  };
}

export class RoutingError extends Error {
  constructor(message, {code, kind = "capability", nextRoute = null, parameterKeys = ["packet.dispatch"]} = {}) {
    super(message);
    this.name = "RoutingError";
    this.code = code;
    this.kind = kind;
    this.next_route = nextRoute;
    this.parameterKeys = parameterKeys;
    this.remediation = nextRoute
      ? `Create a new frozen packet for ${nextRoute.provider}/${nextRoute.model}; no fallback was started.`
      : "Resolve a fresh route and create a new frozen packet; no fallback was started.";
  }
}

export function createRoutingEngine({
  clock = {now: Date.now},
  modelAdapters = {},
  quotaAdapters = {},
  withProviderProbe = async (_provider, callback) => callback(),
  modelCatalog = createModelCatalog({adapters: modelAdapters, clock, withProviderProbe}),
  quotaCatalog = createQuotaCatalog({adapters: quotaAdapters, clock, withProviderProbe}),
  ledger = createRoutingEvidenceLedger(),
  router = createTaskRouter({ledger, clock})
} = {}) {
  const decisions = new Map();
  const catalogs = new Map();
  const quotas = new Map();
  let latestPlan = null;

  const resolve = async (taskFacts = {}) => {
    const invocationId = bounded(taskFacts.invocation_id) ?? `route-${clock.now()}`;
    const providerKeys = [...new Set([...Object.keys(modelAdapters), ...Object.keys(quotaAdapters)])]
      .filter((provider) => provider === "claude-code" || provider === "grok-build");
    const [catalog] = await Promise.all([
      modelCatalog.refresh({
        invocation_id: invocationId,
        host_model_evidence: taskFacts.host_model_evidence,
        provider_model_evidence: taskFacts.provider_model_evidence
      }),
      quotaCatalog.refresh({
        invocation_id: invocationId,
        providers: taskFacts.quota_buckets ?? providerKeys,
        host_feeds: taskFacts.host_quota_evidence
      })
    ]);
    const quota = await quotaCatalog.snapshot();
    catalogs.set(catalog.digest, catalog);
    quotas.set(quota.digest, quota);
    if (catalogs.size > 50) catalogs.delete(catalogs.keys().next().value);
    if (quotas.size > 50) quotas.delete(quotas.keys().next().value);

    const routed = router.resolve({...taskFacts, invocation_id: invocationId}, {
      models: catalog.entries,
      availability: quota.entries
    });
    const selected = routed.selected;
    const decision = {
      decision_version: 1,
      invocation_id: invocationId,
      task_class: bounded(taskFacts.task_class) ?? "unknown",
      task_level: bounded(taskFacts.task_level) ?? "unknown",
      operation: bounded(taskFacts.operation) ?? "readonly",
      quality_floor: bounded(taskFacts.quality_floor) ?? "balanced",
      required_capabilities: (Array.isArray(taskFacts.required_capabilities) ? taskFacts.required_capabilities : []).slice(0, 32).map(String).sort(),
      context_tokens: Number.isFinite(Number(taskFacts.context_tokens)) ? Math.max(0, Math.round(Number(taskFacts.context_tokens))) : 0,
      selected: selected === null ? null : {
        provider: selected.provider,
        model: selected.model,
        tier: selected.tier,
        provider_version: selected.provider_version,
        quota_bucket: selected.quota_bucket,
        quota_state: selected.quota_state,
        reserve_override: selected.reserve_override === true,
        exploration: selected.exploration === true
      },
      alternatives: routed.alternatives.map((entry) => ({
        provider: entry.provider,
        model: entry.model,
        quota_bucket: entry.quota_bucket,
        quota_state: entry.quota_state
      })),
      rejection_metrics: Object.fromEntries([...new Set(routed.rejections.map(({reason}) => reason))]
        .sort()
        .map((reason) => [reason, routed.rejections.filter((entry) => entry.reason === reason).length])),
      model_catalog_digest: catalog.digest,
      quota_snapshot_digest: quota.digest
    };
    const routeDecisionDigest = routingDigest("route-decision", decision);
    decisions.set(routeDecisionDigest, decision);
    if (decisions.size > 50) decisions.delete(decisions.keys().next().value);
    latestPlan = {
      status: selected === null ? "unavailable" : "selected",
      selected: selected === null ? null : {...decision.selected},
      alternatives: structuredClone(decision.alternatives),
      rejections: structuredClone(routed.rejections),
      model_catalog_digest: catalog.digest,
      quota_snapshot_digest: quota.digest,
      route_decision_digest: routeDecisionDigest,
      decision: structuredClone(decision)
    };
    return structuredClone(latestPlan);
  };

  const nextRoute = async (decision = null) => {
    const quota = await quotaCatalog.snapshot();
    const currentCatalog = modelCatalog.snapshot();
    const candidates = [decision?.selected, ...(decision?.alternatives ?? []), latestPlan?.selected, ...(latestPlan?.alternatives ?? [])]
      .filter(Boolean);
    for (const candidate of candidates) {
      const model = currentCatalog?.entries?.find((entry) => entry.provider === candidate.provider
        && entry.exact_model === candidate.model);
      if (!model?.selectable) continue;
      const availability = quota.entries.find((entry) => entry.provider === candidate.provider
        && entry.bucket === (candidate.quota_bucket ?? "default"))
        ?? quota.entries.find((entry) => entry.provider === candidate.provider);
      if (!availability || availability.state === "unknown" || availability.state === "available") {
        return {provider: candidate.provider, model: candidate.model};
      }
    }
    return null;
  };

  const admit = async ({packet, phase = "spawn"} = {}) => {
    const evidence = inspectRouteEvidence(packet);
    if (evidence.legacy) return {admitted: true, legacy: true, phase};
    if (!evidence.complete) {
      throw new RoutingError("Route evidence is partially bound; all three digests are required.", {
        code: "route_evidence_incomplete",
        kind: "configuration",
        parameterKeys: evidence.missing.map((key) => `packet.dispatch.${key}`),
        nextRoute: await nextRoute()
      });
    }
    const decision = decisions.get(evidence.values.route_decision_digest);
    if (!decision) {
      throw new RoutingError("The route decision digest is unknown or stale.", {
        code: "route_decision_unknown",
        kind: "configuration",
        nextRoute: await nextRoute()
      });
    }
    if (decision.model_catalog_digest !== evidence.values.model_catalog_digest
      || !catalogs.has(evidence.values.model_catalog_digest)) {
      throw new RoutingError("The bound model catalog is unknown or does not match the route decision.", {
        code: "model_catalog_stale",
        kind: "configuration",
        nextRoute: await nextRoute(decision)
      });
    }
    if (decision.quota_snapshot_digest !== evidence.values.quota_snapshot_digest
      || !quotas.has(evidence.values.quota_snapshot_digest)) {
      throw new RoutingError("The bound quota snapshot is unknown or does not match the route decision.", {
        code: "quota_snapshot_stale",
        kind: "configuration",
        nextRoute: await nextRoute(decision)
      });
    }
    if (!decision.selected
      || packet?.environment?.provider !== decision.selected.provider
      || packet?.environment?.model !== decision.selected.model
      || (packet?.environment?.operation && packet.environment.operation !== decision.operation)) {
      throw new RoutingError("The packet identity does not match the frozen route decision.", {
        code: "route_identity_mismatch",
        kind: "configuration",
        nextRoute: await nextRoute(decision)
      });
    }
    const liveModel = modelCatalog.snapshot()?.entries?.find((entry) =>
      entry.provider === decision.selected.provider && entry.exact_model === decision.selected.model);
    if (!liveModel?.selectable) {
      throw new RoutingError("The selected exact model is no longer verified and available.", {
        code: "model_unavailable",
        nextRoute: await nextRoute(decision)
      });
    }
    const liveQuota = await quotaCatalog.snapshot();
    const availability = liveQuota.entries.find((entry) => entry.provider === decision.selected.provider
      && entry.bucket === decision.selected.quota_bucket)
      ?? liveQuota.entries.find((entry) => entry.provider === decision.selected.provider);
    if (availability?.state === "low" && decision.selected.reserve_override !== true) {
      throw new RoutingError("The selected provider quota is reserved and requires a current explicit override.", {
        code: "provider_quota_reserved",
        nextRoute: await nextRoute(decision)
      });
    }
    if (availability && ["exhausted", "cooldown", "probing"].includes(availability.state)) {
      throw new RoutingError("The selected provider quota is exhausted or cooling down.", {
        code: "provider_quota_exhausted",
        nextRoute: await nextRoute(decision)
      });
    }
    return {admitted: true, legacy: false, phase, route_decision_digest: evidence.values.route_decision_digest};
  };

  const record = async (signal = {}) => {
    if (signal.kind === "route_outcome") return ledger.record(signal);
    if (signal.kind === "provider_availability" || signal.failure_reason) {
      if (!["quota_exhausted", "balance_exhausted", "rate_limited"].includes(signal.failure_reason)
        && !["unknown", "available", "low", "exhausted", "cooldown", "probing"].includes(signal.state)) {
        return null;
      }
      let bucket = signal.bucket;
      if (!bucket && typeof signal.route_decision_digest === "string") {
        bucket = decisions.get(signal.route_decision_digest)?.selected?.quota_bucket;
      }
      return quotaCatalog.record({...signal, bucket: bucket ?? "default"});
    }
    return null;
  };

  const snapshot = async () => {
    const [quota, evidence] = await Promise.all([quotaCatalog.snapshot(), ledger.snapshot()]);
    return {
      routing_version: 1,
      model_catalog_digest: modelCatalog.snapshot()?.digest ?? null,
      quota_snapshot_digest: quota.digest,
      availability: quota.entries.slice(0, 32).map((entry) => ({
        provider: entry.provider,
        bucket: entry.bucket,
        state: entry.state,
        reset_at: entry.reset_at ?? null,
        next_probe_at: entry.next_probe_at ?? null,
        evidence_digest: entry.evidence_digest ?? null
      })),
      decisions_retained: decisions.size,
      evidence_nodes: evidence.nodes.length
    };
  };

  return Object.freeze({resolve, admit, record, snapshot});
}
