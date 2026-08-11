import {MAX_WORKER_PROOF_TTL_MS} from "./model-catalog.mjs";
import {identityAllowed, normalizeIdentityConstraints} from "./identity-constraints.mjs";

const TIER = Object.freeze({fast: 1, balanced: 2, frontier: 3});
const EXTERNAL_PROVIDERS = new Set(["claude-code", "grok-build"]);

const availabilityFor = (entries, model) => entries.find((entry) =>
  entry.provider === model.provider && entry.bucket === (model.quota_bucket ?? "default"))
  ?? {provider: model.provider, bucket: model.quota_bucket ?? "default", state: "unknown"};

const releasedAt = (value) => {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? parsed : 0;
};

export const freshWorkerProof = (entry, clock) => {
  const proof = entry?.worker_proof;
  const observedAt = Date.parse(proof?.observed_at ?? "");
  const expiresAt = Date.parse(proof?.expires_at ?? "");
  const now = clock.now();
  return proof
    && /^[0-9a-f]{64}$/.test(proof.proof_digest ?? "")
    && /^[0-9a-f]{64}$/.test(proof.build_identity_digest ?? "")
    && proof.provider === entry.provider
    && proof.model === entry.exact_model
    && proof.provider_version === entry.provider_version
    && Number.isFinite(observedAt)
    && Number.isFinite(expiresAt)
    && observedAt <= now
    && expiresAt > now
    && expiresAt > observedAt
    && expiresAt - observedAt <= MAX_WORKER_PROOF_TTL_MS
    ? proof
    : null;
};

export function createTaskRouter({ledger = null, clock = {now: Date.now}} = {}) {
  return Object.freeze({
    resolve(taskFacts, {models = [], availability = []} = {}) {
      const identityConstraints = normalizeIdentityConstraints(taskFacts?.identity_constraints);
      const required = new Set((Array.isArray(taskFacts?.required_capabilities) ? taskFacts.required_capabilities : []).slice(0, 32));
      const qualityFloor = Object.hasOwn(TIER, taskFacts?.quality_floor) ? taskFacts.quality_floor : "balanced";
      const minimumTier = TIER[qualityFloor];
      const invocationId = typeof taskFacts?.invocation_id === "string" ? taskFacts.invocation_id : null;
      const operation = typeof taskFacts?.operation === "string" ? taskFacts.operation : "readonly";
      const contextTokens = Number.isFinite(Number(taskFacts?.context_tokens)) ? Number(taskFacts.context_tokens) : 0;
      const eligible = [];
      const rejections = [];

      for (const entry of Array.isArray(models) ? models : []) {
        if (!EXTERNAL_PROVIDERS.has(entry.provider)) continue;
        let reason = null;
        if (entry.status !== "verified" || !entry.exact_model || entry.native_proof !== true) reason = "model_unverified";
        else if (entry.entitled !== true) reason = "model_unentitled";
        else if (entry.healthy !== true) reason = "provider_unhealthy";
        else if (!Array.isArray(entry.operations) || !entry.operations.includes(operation)) reason = "operation_unsupported";
        else if ([...required].some((capability) => !entry.capabilities?.includes(capability))) reason = "capability_missing";
        else if (!Number.isInteger(entry.context_window) || entry.context_window < contextTokens) reason = "context_window";
        else if ((TIER[entry.tier] ?? 0) < minimumTier) reason = "quality_floor";
        const quota = availabilityFor(availability, entry);
        const override = taskFacts?.user_quota_override;
        const acceptedCount = ledger?.acceptedCount(entry.provider, entry.exact_model, taskFacts?.task_class ?? "unknown") ?? 0;
        const evidence = ledger?.performance(entry.provider, entry.exact_model, taskFacts?.task_class ?? "unknown")
          ?? {samples: 0, quality: null, ttvr_ms: null, cost_units: null};
        const workerProof = operation === "worker" ? freshWorkerProof(entry, clock) : null;
        const currentOverride = quota.state === "low"
          && override?.provider === entry.provider
          && override?.bucket === quota.bucket
          && override?.invocation_id === invocationId
          && typeof override?.override_id === "string"
          && override.override_id.trim().length > 0;
        if (reason === null && quota.state === "low" && !currentOverride) reason = "provider_quota_reserved";
        if (reason === null && (quota.state === "exhausted" || quota.state === "cooldown")) reason = "provider_quota_exhausted";
        if (reason === null && quota.state === "probing") reason = "provider_quota_probing";
        if (reason === null && operation === "worker" && workerProof === null) reason = "model_unproven_for_write";
        if (reason === null && !identityAllowed({provider: entry.provider, model: entry.exact_model}, identityConstraints)) {
          reason = "identity_constraint_mismatch";
        }
        if (reason !== null) {
          rejections.push({provider: entry.provider, model: entry.exact_model, reason});
          continue;
        }
        eligible.push({
          provider: entry.provider,
          model: entry.exact_model,
          tier: entry.tier,
          released_at: entry.released_at,
          provider_version: entry.provider_version,
          quota_bucket: quota.bucket,
          quota_state: quota.state,
          reserve_override: currentOverride,
          starvation: ledger?.starvation(entry.provider, entry.exact_model, taskFacts?.task_class ?? "unknown") ?? 0,
          accepted_count: acceptedCount,
          worker_proof_digest: workerProof?.proof_digest ?? null,
          evidence
        });
      }

      const canExplore = operation !== "worker";
      eligible.sort((left, right) => {
        if (canExplore) {
          const leftStarved = left.starvation >= 10 ? 1 : 0;
          const rightStarved = right.starvation >= 10 ? 1 : 0;
          if (leftStarved !== rightStarved) return rightStarved - leftStarved;
        }
        const leftFit = left.tier === qualityFloor ? 1 : 0;
        const rightFit = right.tier === qualityFloor ? 1 : 0;
        if (leftFit !== rightFit) return rightFit - leftFit;
        const leftProven = left.evidence.samples > 0 ? 1 : 0;
        const rightProven = right.evidence.samples > 0 ? 1 : 0;
        if (leftProven !== rightProven) return rightProven - leftProven;
        const leftQuality = left.evidence.quality ?? -1;
        const rightQuality = right.evidence.quality ?? -1;
        if (leftQuality !== rightQuality) return rightQuality - leftQuality;
        const leftTtvr = left.evidence.ttvr_ms ?? Number.POSITIVE_INFINITY;
        const rightTtvr = right.evidence.ttvr_ms ?? Number.POSITIVE_INFINITY;
        if (leftTtvr !== rightTtvr) return leftTtvr - rightTtvr;
        const leftCost = left.evidence.cost_units ?? Number.POSITIVE_INFINITY;
        const rightCost = right.evidence.cost_units ?? Number.POSITIVE_INFINITY;
        if (leftCost !== rightCost) return leftCost - rightCost;
        if (left.evidence.samples !== right.evidence.samples) return right.evidence.samples - left.evidence.samples;
        const releaseDifference = releasedAt(right.released_at) - releasedAt(left.released_at);
        if (releaseDifference !== 0) return releaseDifference;
        return left.provider.localeCompare(right.provider) || left.model.localeCompare(right.model);
      });

      const selected = eligible[0] ? {
        ...eligible[0],
        exploration: canExplore
          ? (eligible[0].starvation >= 10 || eligible[0].accepted_count === 0)
          : operation === "worker" && eligible[0].accepted_count === 0 && eligible[0].worker_proof_digest !== null,
        worker_exploration: operation === "worker" && eligible[0].accepted_count === 0 && eligible[0].worker_proof_digest !== null
      } : null;
      return {
        selected,
        alternatives: eligible.slice(1, 6).map((entry) => ({...entry, exploration: false})),
        eligible,
        rejections
      };
    }
  });
}
