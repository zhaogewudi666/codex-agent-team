import {createHash} from "node:crypto";

const MODEL_STATES = new Set(["candidate", "verified", "degraded", "deprecated", "unavailable"]);
const TIERS = new Set(["frontier", "balanced", "fast"]);
const MAX_DISCOVERY_BYTES = 64 * 1024;
export const MAX_WORKER_PROOF_TTL_MS = 60 * 60_000;

const canonicalJson = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
};

export const routingDigest = (domain, value) => createHash("sha256")
  .update(`codex-agent-team/routing/${domain}/v1\0`)
  .update(canonicalJson(value))
  .digest("hex");

export class ModelCatalogError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "ModelCatalogError";
    this.code = code;
    this.kind = "configuration";
  }
}

const boundedText = (value, maximum = 512) => typeof value === "string"
  ? value.trim().slice(0, maximum)
  : null;

const boundedStrings = (value, maximum = 32) => [...new Set(
  (Array.isArray(value) ? value : [])
    .filter((entry) => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim().slice(0, 128))
)].slice(0, maximum).sort();

const timestamp = (value) => {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const milliseconds = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : null;
};

const normalizeWorkerProof = (value, {provider, exactModel, providerVersion, now}) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const proofDigest = typeof value.proof_digest === "string" ? value.proof_digest : null;
  const observedAt = timestamp(value.observed_at);
  const expiresAt = timestamp(value.expires_at);
  const buildIdentityDigest = typeof value.build_identity_digest === "string" ? value.build_identity_digest : null;
  const observedAtMs = Date.parse(observedAt ?? "");
  const expiresAtMs = Date.parse(expiresAt ?? "");
  if (!/^[0-9a-f]{64}$/.test(proofDigest ?? "")
    || !/^[0-9a-f]{64}$/.test(buildIdentityDigest ?? "")
    || value.provider !== provider
    || value.model !== exactModel
    || value.provider_version !== providerVersion
    || observedAt === null
    || expiresAt === null
    || !Number.isFinite(now)
    || observedAtMs > now
    || expiresAtMs <= now
    || expiresAtMs <= observedAtMs
    || expiresAtMs - observedAtMs > MAX_WORKER_PROOF_TTL_MS) return null;
  return Object.freeze({
    proof_digest: proofDigest,
    provider,
    model: exactModel,
    provider_version: providerVersion,
    observed_at: observedAt,
    expires_at: expiresAt,
    build_identity_digest: buildIdentityDigest
  });
};

function normalizeModel(provider, input, observedAt) {
  const state = MODEL_STATES.has(input?.status) ? input.status : "candidate";
  const exactModel = boundedText(input?.exact_model, 256);
  const discoveryId = boundedText(input?.discovery_id, 256) ?? exactModel;
  if (discoveryId === null) {
    throw new ModelCatalogError("A discovered model requires a bounded discovery identity.", "model_catalog_malformed");
  }
  const entitled = input?.entitled === true;
  const healthy = input?.healthy === true;
  const nativeProof = input?.native_proof === true;
  const providerVersion = boundedText(input?.provider_version, 128);
  const rawOperations = boundedStrings(input?.operations);
  const workerProof = normalizeWorkerProof(input?.worker_proof, {
    provider,
    exactModel,
    providerVersion,
    now: Date.parse(observedAt)
  });
  return Object.freeze({
    provider,
    discovery_id: discoveryId,
    exact_model: exactModel,
    status: state,
    tier: TIERS.has(input?.tier) ? input.tier : "balanced",
    released_at: timestamp(input?.released_at),
    capabilities: boundedStrings(input?.capabilities),
    operations: workerProof === null ? rawOperations.filter((operation) => operation !== "worker") : rawOperations,
    context_window: Number.isInteger(input?.context_window) && input.context_window > 0
      ? Math.min(input.context_window, 10_000_000)
      : null,
    entitled,
    healthy,
    native_proof: nativeProof,
    provider_version: providerVersion,
    quota_bucket: boundedText(input?.quota_bucket, 128) ?? "default",
    source: boundedText(input?.source, 128) ?? "unknown",
    observed_at: timestamp(input?.observed_at) ?? observedAt,
    worker_proof: workerProof,
    selectable: state === "verified" && exactModel !== null && providerVersion !== null && entitled && healthy && nativeProof
  });
}

export function parseGrokModels(value) {
  if (typeof value !== "string") {
    throw new ModelCatalogError("Grok model discovery output must be text.", "model_catalog_malformed");
  }
  if (Buffer.byteLength(value) > MAX_DISCOVERY_BYTES) {
    throw new ModelCatalogError("Grok model discovery output exceeds the bounded parser limit.", "model_catalog_too_large");
  }
  const models = [];
  for (const line of value.split(/\r?\n/)) {
    const match = /(?:^|[\s|*`-])(grok-[A-Za-z0-9][A-Za-z0-9._-]{0,127})(?=$|[\s|*`])/i.exec(line);
    if (match !== null && !models.includes(match[1])) models.push(match[1]);
  }
  if (models.length === 0) {
    throw new ModelCatalogError("Grok model discovery output contained no bounded model identifiers.", "model_catalog_malformed");
  }
  return models.slice(0, 64);
}

export function createModelDiscoveryAdapters({
  claudeDiscovery = null,
  grokModelsText = null,
  grokNativeEvidence = null
} = {}) {
  const adapters = {};
  if (typeof claudeDiscovery === "function") {
    adapters["claude-code"] = Object.freeze({
      async discover(context) {
        const values = await claudeDiscovery(context);
        return Array.isArray(values) ? values.slice(0, 256) : [];
      }
    });
  }
  if (typeof grokModelsText === "function") {
    adapters["grok-build"] = Object.freeze({
      async discover(context) {
        const candidates = parseGrokModels(await grokModelsText(context));
        const nativeValues = typeof grokNativeEvidence === "function"
          ? await grokNativeEvidence({...context, candidates: [...candidates]})
          : [];
        const verifiedByExactModel = new Map((Array.isArray(nativeValues) ? nativeValues : [])
          .filter((entry) => typeof entry?.exact_model === "string" && candidates.includes(entry.exact_model))
          .slice(0, 64)
          .map((entry) => [entry.exact_model, entry]));
        return candidates.map((discoveryId) => {
          const native = verifiedByExactModel.get(discoveryId);
          return native
            ? {...native, discovery_id: native.discovery_id ?? discoveryId}
            : {
                discovery_id: discoveryId,
                exact_model: null,
                status: "candidate",
                native_proof: false,
                entitled: false,
                healthy: false,
                source: "grok-models"
              };
        });
      }
    });
  }
  return Object.freeze(adapters);
}

export function createModelCatalog({
  adapters = {},
  clock = {now: Date.now},
  withProviderProbe = async (_provider, callback) => callback()
} = {}) {
  const prior = new Map();
  const invocations = new Map();
  let latest = null;

  const refreshOnce = async ({invocation_id, host_model_evidence = null, provider_model_evidence = []} = {}) => {
    const observedAt = new Date(clock.now()).toISOString();
    const discovered = [];
    const externalAdapters = Object.entries(adapters).filter(([provider]) => provider !== "codex-host");
    const settled = await Promise.allSettled(externalAdapters.map(async ([provider, adapter]) => {
      const values = await withProviderProbe(provider, () => adapter.discover({invocation_id, observed_at: observedAt}));
      if (!Array.isArray(values)) throw new ModelCatalogError(`${provider} discovery did not return an array.`, "model_catalog_malformed");
      return values.slice(0, 256).map((entry) => normalizeModel(provider, entry, observedAt));
    }));
    for (const outcome of settled) {
      if (outcome.status === "fulfilled") discovered.push(...outcome.value);
    }
    for (const entry of (Array.isArray(provider_model_evidence) ? provider_model_evidence : []).slice(0, 256)) {
      if (entry?.provider === "claude-code" || entry?.provider === "grok-build") {
        discovered.push(normalizeModel(entry.provider, entry, observedAt));
      }
    }

    let hostModelState = "unknown";
    if (host_model_evidence && typeof host_model_evidence === "object") {
      const host = normalizeModel("codex-host", {
        ...host_model_evidence,
        discovery_id: host_model_evidence.discovery_id ?? host_model_evidence.exact_model,
        native_proof: true,
        source: "host-capability"
      }, observedAt);
      discovered.push(host);
      hostModelState = host.exact_model === null ? "unknown" : "known";
    }

    const discoveredKeys = new Set();
    for (const entry of discovered) {
      const key = `${entry.provider}\0${entry.discovery_id}`;
      discoveredKeys.add(key);
      prior.set(key, entry);
    }
    while (prior.size > 256) prior.delete(prior.keys().next().value);
    for (const [key, entry] of prior) {
      if (entry.provider !== "codex-host" && Object.hasOwn(adapters, entry.provider) && !discoveredKeys.has(key)) {
        prior.set(key, Object.freeze({...entry, status: "unavailable", selectable: false, observed_at: observedAt}));
      }
    }

    const entries = [...prior.values()]
      .map((entry) => normalizeModel(entry.provider, entry, observedAt))
      .filter((entry) => entry.provider !== "codex-host" || discoveredKeys.has(`${entry.provider}\0${entry.discovery_id}`))
      .sort((left, right) => left.provider.localeCompare(right.provider)
        || left.discovery_id.localeCompare(right.discovery_id));
    const body = {
      catalog_version: 1,
      invocation_id: boundedText(invocation_id, 128) ?? "unknown",
      generated_at: observedAt,
      host_model_state: hostModelState,
      entries
    };
    latest = Object.freeze({...body, digest: routingDigest("model-catalog", body)});
    return structuredClone(latest);
  };

  return Object.freeze({
    refresh(input = {}) {
      const invocationId = boundedText(input.invocation_id, 128) ?? `anonymous-${clock.now()}`;
      if (!invocations.has(invocationId)) {
        invocations.set(invocationId, refreshOnce({...input, invocation_id: invocationId}));
        if (invocations.size > 50) invocations.delete(invocations.keys().next().value);
      }
      return invocations.get(invocationId);
    },
    snapshot() {
      return latest === null ? null : structuredClone(latest);
    }
  });
}
