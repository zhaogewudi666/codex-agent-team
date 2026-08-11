import {createModelCatalog, routingDigest} from "./model-catalog.mjs";
import {createQuotaCatalog} from "./quota-catalog.mjs";
import {createRoutingEvidenceLedger} from "./evidence-ledger.mjs";
import {createTaskRouter, freshWorkerProof} from "./task-router.mjs";
import {identityAllowed, normalizeIdentityConstraints} from "./identity-constraints.mjs";

const ROUTE_DIGEST_KEYS = Object.freeze([
  "model_catalog_digest",
  "quota_snapshot_digest",
  "route_decision_digest"
]);

const bounded = (value, maximum = 128) => typeof value === "string" && value.trim()
  ? value.trim().slice(0, maximum)
  : null;

const exactFact = (value, maximum) => typeof value === "string"
  && value.length > 0
  && value.length <= maximum
  ? value
  : null;

const normalizedOverride = (value) => {
  const provider = bounded(value?.provider);
  const bucket = bounded(value?.bucket);
  const invocationId = bounded(value?.invocation_id);
  const overrideId = bounded(value?.override_id);
  return provider && bucket && invocationId && overrideId
    ? {provider, bucket, invocation_id: invocationId, override_id: overrideId}
    : null;
};

const packetBinding = (value) => {
  const objective = exactFact(value?.objective, 16 * 1024);
  return {
    task_id: exactFact(value?.task_id, 128) ?? "unbound",
    task_level: exactFact(value?.task_level, 16) ?? "unknown",
    operation: exactFact(value?.operation ?? value?.environment?.operation, 128) ?? "readonly",
    objective_digest: routingDigest("task-objective", objective ?? "")
  };
};

const hasPacketBindingFacts = (value) => exactFact(value?.task_id, 128) !== null
  && exactFact(value?.task_level, 16) !== null
  && exactFact(value?.operation ?? value?.environment?.operation, 128) !== null
  && exactFact(value?.objective, 16 * 1024) !== null;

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
  const eligibleByDecision = new Map();
  const catalogs = new Map();
  const quotas = new Map();
  const consumedOverrides = new Map();
  const recordedOutcomes = new Map();
  const workerProofClaims = new Map();
  let latestPlan = null;

  const resolve = async (taskFacts = {}) => {
    const identityConstraints = normalizeIdentityConstraints(taskFacts?.identity_constraints);
    if (identityConstraints === null && Object.hasOwn(taskFacts, "identity_constraints")) {
      const {identity_constraints: _ignored, ...unconstrainedFacts} = taskFacts;
      taskFacts = unconstrainedFacts;
    } else if (identityConstraints !== null) {
      taskFacts = {...taskFacts, identity_constraints: identityConstraints};
    }
    const invocationId = bounded(taskFacts.invocation_id) ?? `route-${clock.now()}`;
    const providerKeys = [...new Set([...Object.keys(modelAdapters), ...Object.keys(quotaAdapters)])]
      .filter((provider) => provider === "claude-code" || provider === "grok-build");
    const [catalog] = await Promise.all([
      modelCatalog.refresh({
        invocation_id: invocationId
      }),
      quotaCatalog.refresh({
        invocation_id: invocationId,
        providers: taskFacts.quota_buckets ?? providerKeys
      })
    ]);
    const quota = await quotaCatalog.snapshot();
    for (const [proofDigest, claim] of workerProofClaims) {
      if (claim.expires_at < clock.now()) workerProofClaims.delete(proofDigest);
    }
    catalogs.set(catalog.digest, catalog);
    quotas.set(quota.digest, quota);
    if (catalogs.size > 50) catalogs.delete(catalogs.keys().next().value);
    if (quotas.size > 50) quotas.delete(quotas.keys().next().value);

    const routingModels = catalog.entries.map((entry) => {
      const proofDigest = entry.worker_proof?.proof_digest;
      const unavailable = typeof proofDigest === "string" && (workerProofClaims.has(proofDigest) || workerProofClaims.size >= 256);
      return unavailable ? {...entry, worker_proof: null} : entry;
    });
    const routed = hasPacketBindingFacts(taskFacts)
      ? router.resolve({...taskFacts, invocation_id: invocationId}, {
          models: routingModels,
          availability: quota.entries
        })
      : {
          selected: null,
          alternatives: [],
          eligible: [],
          rejections: [{provider: null, model: null, reason: "packet_facts_incomplete"}]
        };
    const selected = routed.selected;
    const reserveOverride = selected?.reserve_override === true
      ? normalizedOverride(taskFacts.user_quota_override)
      : null;
    const eligibleRoutes = routed.eligible.slice(0, 256).map((entry) => ({
      provider: entry.provider,
      model: entry.model,
      quota_bucket: entry.quota_bucket,
      quota_state: entry.quota_state
    }));
    const eligibleIds = eligibleRoutes.map(({provider, model}) => ({provider, model}));
    const decision = {
      decision_version: identityConstraints === null ? 1 : 2,
      invocation_id: invocationId,
      task_class: bounded(taskFacts.task_class) ?? "unknown",
      task_level: bounded(taskFacts.task_level) ?? "unknown",
      operation: bounded(taskFacts.operation) ?? "readonly",
      quality_floor: bounded(taskFacts.quality_floor) ?? "balanced",
      required_capabilities: (Array.isArray(taskFacts.required_capabilities) ? taskFacts.required_capabilities : []).slice(0, 32).map(String).sort(),
      ...(identityConstraints === null ? {} : {identity_constraints: identityConstraints}),
      context_tokens: Number.isFinite(Number(taskFacts.context_tokens)) ? Math.max(0, Math.round(Number(taskFacts.context_tokens))) : 0,
      packet_binding: packetBinding(taskFacts),
      quota_reserve_override_digest: reserveOverride === null
        ? null
        : routingDigest("quota-reserve-override", reserveOverride),
      eligible_digest: routingDigest("route-eligible", eligibleIds),
      selected: selected === null ? null : {
        provider: selected.provider,
        model: selected.model,
        tier: selected.tier,
        provider_version: selected.provider_version,
        quota_bucket: selected.quota_bucket,
        quota_state: selected.quota_state,
        reserve_override: selected.reserve_override === true,
        exploration: selected.exploration === true,
        worker_exploration: selected.worker_exploration === true,
        worker_proof_digest: selected.worker_proof_digest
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
    if (decision.selected?.worker_exploration === true) {
      const selectedModel = catalog.entries.find((entry) => entry.provider === decision.selected.provider
        && entry.exact_model === decision.selected.model);
      const expiresAt = Date.parse(selectedModel?.worker_proof?.expires_at ?? "");
      workerProofClaims.set(decision.selected.worker_proof_digest, {
        state: "reserved",
        decision_digest: routeDecisionDigest,
        expires_at: Number.isFinite(expiresAt) ? expiresAt : clock.now()
      });
    }
    decisions.set(routeDecisionDigest, decision);
    eligibleByDecision.set(routeDecisionDigest, eligibleRoutes);
    if (decisions.size > 50) {
      const expired = decisions.keys().next().value;
      decisions.delete(expired);
      eligibleByDecision.delete(expired);
    }
    latestPlan = {
      status: selected === null ? "unavailable" : "selected",
      ...(identityConstraints !== null && selected === null ? {failure: {
        kind: "capability",
        code: "identity_constraint_unmatched",
        retryability: "fresh_route_required"
      }} : {}),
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
    const retainedDigest = decision === null ? latestPlan?.route_decision_digest : routingDigest("route-decision", decision);
    const retainedEligible = retainedDigest ? eligibleByDecision.get(retainedDigest) ?? [] : [];
    const identityConstraints = decision?.decision_version === 2
      ? normalizeIdentityConstraints(decision.identity_constraints)
      : null;
    const latestCandidates = identityConstraints === null
      ? [latestPlan?.selected, ...(latestPlan?.alternatives ?? [])]
      : [];
    const candidates = [...retainedEligible, decision?.selected, ...(decision?.alternatives ?? []), ...latestCandidates]
      .filter(Boolean);
    for (const candidate of candidates) {
      if (!identityAllowed({provider: candidate.provider, model: candidate.model}, identityConstraints)) continue;
      const model = currentCatalog?.entries?.find((entry) => entry.provider === candidate.provider
        && entry.exact_model === candidate.model);
      if (!model?.selectable) continue;
      const availability = quota.entries.find((entry) => entry.provider === candidate.provider
        && entry.bucket === (candidate.quota_bucket ?? "default"));
      if (!availability || ["unknown", "available"].includes(availability.state)) {
        return {provider: candidate.provider, model: candidate.model};
      }
    }
    return null;
  };

  const admit = async ({packet, phase = "spawn", quotaReserveOverride = null} = {}) => {
    const evidence = inspectRouteEvidence(packet);
    if (evidence.legacy) return {admitted: true, legacy: true, phase};
    if (!evidence.complete) {
      throw new RoutingError("Route evidence is partially bound; all three digests are required.", {
        code: "route_evidence_incomplete",
        kind: "configuration",
        parameterKeys: evidence.missing.map((key) => `packet.dispatch.${key}`),
        nextRoute: null
      });
    }
    const decision = decisions.get(evidence.values.route_decision_digest);
    if (!decision) {
      throw new RoutingError("The route decision digest is unknown or stale.", {
        code: "route_decision_unknown",
        kind: "configuration",
        nextRoute: null
      });
    }
    if (routingDigest("route-decision", decision) !== evidence.values.route_decision_digest) {
      throw new RoutingError("The stored route decision no longer matches its digest.", {
        code: "route_decision_tampered",
        kind: "configuration",
        nextRoute: await nextRoute(decision)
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
    if (!decision.selected) {
      throw new RoutingError("The frozen route decision has no admitted identity.", {
        code: "route_identity_unavailable",
        kind: "capability",
        nextRoute: await nextRoute(decision)
      });
    }
    if (packet?.environment?.provider !== decision.selected.provider
      || packet?.environment?.model !== decision.selected.model
      || (packet?.environment?.operation && packet.environment.operation !== decision.operation)) {
      throw new RoutingError("The packet identity does not match the frozen route decision.", {
        code: "route_identity_mismatch",
        kind: "configuration",
        nextRoute: await nextRoute(decision)
      });
    }
    if (JSON.stringify(packetBinding(packet)) !== JSON.stringify(decision.packet_binding)) {
      throw new RoutingError("The packet facts do not match the route decision binding.", {
        code: "route_packet_mismatch",
        kind: "configuration",
        nextRoute: await nextRoute(decision)
      });
    }
    let workerExploration = false;
    if (decision.selected.worker_exploration === true) {
      workerExploration = true;
      const proofDigest = decision.selected.worker_proof_digest;
      const claim = workerProofClaims.get(proofDigest);
      if (phase === "spawn") {
        if (!claim || claim.decision_digest !== evidence.values.route_decision_digest || claim.state !== "reserved") {
          throw new RoutingError("This isolated writer exploration proof was already consumed or does not match the route decision.", {
            code: "worker_exploration_consumed",
            kind: "capability",
            parameterKeys: ["packet.dispatch.route_decision_digest"]
          });
        }
        claim.state = "consumed";
        claim.consumed_at = clock.now();
      } else if (phase === "send") {
        if (!claim || claim.decision_digest !== evidence.values.route_decision_digest || claim.state !== "consumed") {
          throw new RoutingError("The writer exploration session has no consumed spawn proof.", {
            code: "worker_exploration_unadmitted",
            kind: "capability",
            parameterKeys: ["packet.dispatch.route_decision_digest"]
          });
        }
      }
    }
    const liveModel = modelCatalog.snapshot()?.entries?.find((entry) =>
      entry.provider === decision.selected.provider && entry.exact_model === decision.selected.model);
    if (!liveModel?.selectable || typeof liveModel.provider_version !== "string"
      || liveModel.provider_version !== decision.selected.provider_version) {
      throw new RoutingError("The selected exact model is no longer verified and available.", {
        code: "model_unavailable",
        nextRoute: await nextRoute(decision)
      });
    }
    if (decision.operation === "worker") {
      const proof = freshWorkerProof(liveModel, clock);
      const fresh = proof?.proof_digest === decision.selected.worker_proof_digest;
      if (!fresh) {
        throw new RoutingError("The provider-owned writer proof is stale or no longer matches the exact selected identity.", {
          code: "worker_proof_stale",
          kind: "capability",
          parameterKeys: ["packet.dispatch.route_decision_digest"]
        });
      }
    }
    const liveQuota = await quotaCatalog.snapshot();
    const availability = liveQuota.entries.find((entry) => entry.provider === decision.selected.provider
      && entry.bucket === decision.selected.quota_bucket)
      ?? {provider: decision.selected.provider, bucket: decision.selected.quota_bucket, state: "unknown"};
    if (availability?.state === "low") {
      const currentOverride = normalizedOverride(quotaReserveOverride);
      const overrideDigest = currentOverride === null
        ? null
        : routingDigest("quota-reserve-override", currentOverride);
      const identityMatches = currentOverride?.provider === decision.selected.provider
        && currentOverride?.bucket === decision.selected.quota_bucket
        && currentOverride?.invocation_id === decision.invocation_id;
      const initialEvidenceMatches = phase !== "spawn"
        || overrideDigest === decision.quota_reserve_override_digest;
      const consumptionKey = currentOverride === null
        ? null
        : `${evidence.values.route_decision_digest}\0${phase}\0${overrideDigest}`;
      if (!identityMatches || !initialEvidenceMatches || consumedOverrides.has(consumptionKey)) {
        throw new RoutingError("The selected provider quota is reserved and requires fresh explicit override evidence.", {
          code: "provider_quota_reserved",
          nextRoute: await nextRoute(decision)
        });
      }
      consumedOverrides.set(consumptionKey, clock.now());
      while (consumedOverrides.size > 256) consumedOverrides.delete(consumedOverrides.keys().next().value);
    }
    if (["exhausted", "cooldown"].includes(availability.state)) {
      throw new RoutingError("The selected provider quota is exhausted or cooling down.", {
        code: "provider_quota_exhausted",
        nextRoute: await nextRoute(decision)
      });
    }
    if (availability.state === "probing") {
      throw new RoutingError("The selected provider quota bucket is reserved for an internal recovery probe.", {
        code: "provider_quota_probing",
        nextRoute: await nextRoute(decision)
      });
    }
    return {
      admitted: true,
      legacy: false,
      phase,
      route_decision_digest: evidence.values.route_decision_digest,
      expected_identity: {
        provider: decision.selected.provider,
        model: decision.selected.model,
        provider_version: decision.selected.provider_version
      },
      worker_exploration: workerExploration
    };
  };

  const record = async (signal = {}) => {
    if (signal.kind === "route_outcome") {
      const decisionDigest = bounded(signal.route_decision_digest, 64);
      const decision = decisionDigest === null ? null : decisions.get(decisionDigest);
      if (!decision?.selected) {
        throw new RoutingError("The route outcome does not identify a retained selected decision.", {
          code: "route_decision_unknown",
          kind: "configuration",
          parameterKeys: ["route_decision_digest"]
        });
      }
      if (recordedOutcomes.has(decisionDigest)) {
        throw new RoutingError("This route decision already has a recorded outcome.", {
          code: "route_outcome_duplicate",
          kind: "configuration",
          parameterKeys: ["route_decision_digest"]
        });
      }
      if (recordedOutcomes.size >= 256) {
        const completed = [...recordedOutcomes].find(([, entry]) => entry.state === "recorded");
        if (!completed) {
          throw new RoutingError("The bounded route outcome claim cache is fully in use.", {
            code: "route_outcome_capacity",
            kind: "capability",
            parameterKeys: ["route_decision_digest"]
          });
        }
        recordedOutcomes.delete(completed[0]);
      }
      const claim = Symbol("route-outcome-claim");
      recordedOutcomes.set(decisionDigest, {state: "pending", claim});
      try {
        const eligible = eligibleByDecision.get(decisionDigest);
        const eligibleIds = (Array.isArray(eligible) ? eligible : [])
          .slice(0, 256)
          .map(({provider, model}) => ({provider, model}));
        if (routingDigest("route-eligible", eligibleIds) !== decision.eligible_digest) {
          throw new RoutingError("The retained eligible route set no longer matches the frozen decision.", {
            code: "route_eligible_tampered",
            kind: "configuration",
            parameterKeys: ["route_decision_digest"]
          });
        }
        await ledger.record({
          kind: "route_outcome",
          task_class: decision.task_class,
          selected_provider: decision.selected.provider,
          selected_model: decision.selected.model,
          eligible: eligibleIds,
          accepted: signal.accepted === true,
          material: signal.material === true,
          quality: signal.quality,
          ttvr_ms: signal.ttvr_ms,
          cost_units: signal.cost_units
        });
        recordedOutcomes.set(decisionDigest, {state: "recorded", recorded_at: clock.now()});
        return {recorded: true};
      } catch (error) {
        if (recordedOutcomes.get(decisionDigest)?.claim === claim) recordedOutcomes.delete(decisionDigest);
        throw error;
      }
    }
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
