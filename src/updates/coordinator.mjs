import {randomUUID} from "node:crypto";
import {assertProviderKey, normalizeProviderKeys, PROVIDER_KEYS} from "./provider-names.mjs";

const CHECK_STATUSES = new Set(["current", "update_ready", "adapter_update_required"]);
const FAILURE_CLASSES = new Set([
  "provider_check_failed",
  "provider_check_unconfigured",
  "identity_unproven",
  "provider_busy",
  "external_process_unproven",
  "install_failed",
  "help_protocol_failed",
  "model_validation_failed",
  "canary_failed",
  "store_failed",
  "activation_failed",
  "rollback_failed",
  "rollback_identity_mismatch",
  "identity_drift"
]);
const CANDIDATE_VALIDATION_PERMIT = Symbol("candidate-validation-permit");

function coordinatorError(code, message) {
  const error = new Error(message);
  error.name = "UpdateCoordinatorError";
  error.code = code;
  return error;
}

function safeFailureClass(value, fallback) {
  return FAILURE_CLASSES.has(value) ? value : fallback;
}

function identityView(identity, expectedProvider = null) {
  if (!identity || typeof identity !== "object") {
    throw coordinatorError("identity_unproven", "Provider identity is unavailable.");
  }
  const provider = identity.provider;
  const version = identity.version;
  const digest = identity.identity_digest;
  if (typeof provider !== "string" || typeof version !== "string" || !/^[a-f0-9]{64}$/.test(digest ?? "")) {
    throw coordinatorError("identity_unproven", "Provider identity is incomplete.");
  }
  if (expectedProvider !== null && provider !== expectedProvider) {
    throw coordinatorError("identity_unproven", "Provider identity is attributed to a different provider.");
  }
  return {provider, version, identity_digest: digest};
}

function stateForIdentity(identity, patch = {}) {
  return {
    provider: identity.provider,
    status: "current",
    current_version: identity.version,
    current_identity_digest: identity.identity_digest,
    candidate_version: null,
    candidate_identity_digest: null,
    stage: "checked",
    failure_class: null,
    ...patch
  };
}

function createCore({
  registry,
  store,
  checkUpdate,
  checkTimeoutMs = 15_000,
  maxInvocationCache = 64,
  simulation = null
} = {}) {
  if (!registry || typeof registry.inspect !== "function") {
    throw coordinatorError("invalid_registry", "A provider identity registry is required.");
  }
  if (!store || typeof store.read !== "function" || typeof store.compareAndSwap !== "function") {
    throw coordinatorError("invalid_store", "A provider activation store is required.");
  }
  const configuredCheckUpdate = typeof checkUpdate === "function"
    ? checkUpdate
    : async () => {
      throw coordinatorError("provider_check_unconfigured", "A provider update checker is not configured.");
    };

  const invocations = new Map();
  const invocationProviderChecks = new Map();
  const expectedIdentities = new Map();
  const leases = new Map();
  const boundedCheckTimeoutMs = Math.min(Math.max(Number(checkTimeoutMs) || 15_000, 1), 60_000);
  const boundedInvocationCache = Math.min(Math.max(Number(maxInvocationCache) || 64, 1), 256);
  const invocationRecords = new Map();

  function touchInvocation(invocationId) {
    let record = invocationRecords.get(invocationId);
    if (record) {
      invocationRecords.delete(invocationId);
      invocationRecords.set(invocationId, record);
      return record;
    }
    if (invocationRecords.size >= boundedInvocationCache) {
      const settledEntry = [...invocationRecords.entries()].find(([, candidate]) => candidate.inFlightCount === 0);
      if (!settledEntry) {
        throw coordinatorError("invocation_cache_busy", "The bounded invocation cache is fully in use.");
      }
      const [settledId, settled] = settledEntry;
      invocationRecords.delete(settledId);
      for (const key of settled.resultKeys) invocations.delete(key);
      for (const key of settled.providerKeys) invocationProviderChecks.delete(key);
    }
    record = {resultKeys: new Set(), providerKeys: new Set(), inFlightCount: 0};
    invocationRecords.set(invocationId, record);
    return record;
  }

  async function runBoundedCheck(payload) {
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(coordinatorError("provider_check_failed", "Provider update check timed out."));
      }, boundedCheckTimeoutMs);
    });
    try {
      return await Promise.race([
        Promise.resolve().then(() => configuredCheckUpdate({...payload, signal: controller.signal})),
        timeout
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function leaseState(provider) {
    assertProviderKey(provider);
    let state = leases.get(provider);
    if (!state) {
      state = {session: new Set(), probe: new Set(), update: new Set()};
      leases.set(provider, state);
    }
    return state;
  }

  function activeLeaseCount(provider) {
    const state = leaseState(provider);
    return state.session.size + state.probe.size + state.update.size;
  }

  function acquireLease(provider, kind) {
    assertProviderKey(provider);
    if (!new Set(["session", "probe", "update"]).has(kind)) {
      throw coordinatorError("invalid_lease", "Unknown provider lease kind.");
    }
    const state = leaseState(provider);
    const incompatible = kind === "session"
      ? state.probe.size > 0 || state.update.size > 0
      : activeLeaseCount(provider) > 0;
    if (incompatible) {
      throw coordinatorError("provider_busy", "Provider lifecycle is busy.");
    }
    const token = randomUUID();
    state[kind].add(token);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      state[kind].delete(token);
    };
  }

  async function writeState(provider, expected, next) {
    assertProviderKey(provider);
    const expectedGeneration = expected?.generation ?? 0;
    return store.compareAndSwap(provider, expectedGeneration, next);
  }

  function ephemeralFailure(provider, {stage, failureClass, previous = null}) {
    return Object.freeze({
      provider,
      generation: previous?.generation ?? 0,
      status: "check_failed",
      current_version: previous?.current_version ?? null,
      current_identity_digest: previous?.current_identity_digest ?? null,
      candidate_version: previous?.candidate_version ?? null,
      candidate_identity_digest: previous?.candidate_identity_digest ?? null,
      stage,
      failure_class: failureClass
    });
  }

  async function recordCheck(provider) {
    assertProviderKey(provider);
    let release;
    try {
      release = acquireLease(provider, "probe");
    } catch (error) {
      if (error?.code !== "provider_busy") throw error;
      const previous = await store.read(provider);
      if (previous) {
        return writeState(provider, previous, {
          ...previous,
          status: "check_failed",
          stage: "deferred",
          failure_class: "provider_busy"
        });
      }
      return ephemeralFailure(provider, {
        stage: "deferred",
        failureClass: "provider_busy"
      });
    }
    try {
      const previous = await store.read(provider);
      let identity;
      try {
        identity = identityView(await registry.inspect(provider), provider);
      } catch {
        if (previous) {
          return ephemeralFailure(provider, {
            stage: "identity_unproven",
            failureClass: "identity_unproven",
            previous
          });
        }
        return ephemeralFailure(provider, {
          stage: "identity_unproven",
          failureClass: "identity_unproven"
        });
      }
      if (previous?.current_identity_digest
        && (previous.current_identity_digest !== identity.identity_digest
          || previous.current_version !== identity.version)) {
        const lastProven = {
          provider,
          version: previous.current_version,
          identity_digest: previous.current_identity_digest
        };
        expectedIdentities.set(provider, lastProven);
        return writeState(provider, previous, stateForIdentity(lastProven, {
          status: "adapter_update_required",
          candidate_version: identity.version,
          candidate_identity_digest: identity.identity_digest,
          stage: "identity_drift",
          failure_class: "identity_drift"
        }));
      }
      expectedIdentities.set(provider, identity);
      let check;
      try {
        check = await runBoundedCheck({provider, identity: {...identity}, mode: "check_only"});
      } catch (error) {
        const unconfigured = error?.code === "provider_check_unconfigured";
        return writeState(provider, previous, stateForIdentity(identity, {
          status: "check_failed",
          stage: unconfigured ? "checker_unconfigured" : "check_failed",
          failure_class: unconfigured ? "provider_check_unconfigured" : "provider_check_failed"
        }));
      }
      if (!check || !CHECK_STATUSES.has(check.status)) {
        return writeState(provider, previous, stateForIdentity(identity, {
          status: "check_failed",
          stage: "check_failed",
          failure_class: "provider_check_failed"
        }));
      }
      const candidateVersion = typeof check.candidateVersion === "string"
        ? check.candidateVersion.slice(0, 128)
        : null;
      const candidateDigest = /^[a-f0-9]{64}$/.test(check.candidateIdentityDigest ?? "")
        ? check.candidateIdentityDigest
        : null;
      if (check.status === "update_ready" && (candidateVersion === null || candidateDigest === null)) {
        return writeState(provider, previous, stateForIdentity(identity, {
          status: "check_failed",
          stage: "check_failed",
          failure_class: "provider_check_failed"
        }));
      }
      return writeState(provider, previous, stateForIdentity(identity, {
        status: check.status,
        candidate_version: candidateVersion,
        candidate_identity_digest: candidateDigest,
        stage: "checked",
        failure_class: check.status === "adapter_update_required"
          ? safeFailureClass(check.failureClass, "provider_check_failed")
          : null
      }));
    } finally {
      release?.();
    }
  }

  function prepare({invocationId, providers} = {}) {
    if (typeof invocationId !== "string" || invocationId.length === 0) {
      return Promise.reject(coordinatorError("invalid_invocation", "A stable invocation identifier is required."));
    }
    let normalizedProviders;
    try {
      normalizedProviders = normalizeProviderKeys(providers);
    } catch (error) {
      return Promise.reject(error);
    }
    let invocationRecord;
    try {
      invocationRecord = touchInvocation(invocationId);
    } catch (error) {
      return Promise.reject(error);
    }
    const invocationKey = `${invocationId}:${JSON.stringify(normalizedProviders)}`;
    if (invocations.has(invocationKey)) return invocations.get(invocationKey);
    const checks = normalizedProviders.map((provider) => {
      const key = `${invocationId}:${provider}`;
      if (!invocationProviderChecks.has(key)) {
        invocationProviderChecks.set(key, recordCheck(provider));
        invocationRecord.providerKeys.add(key);
      }
      return invocationProviderChecks.get(key);
    });
    invocationRecord.inFlightCount += 1;
    const operation = Promise.allSettled(checks)
      .then((settled) => {
        const result = {};
        for (let index = 0; index < normalizedProviders.length; index += 1) {
          const provider = normalizedProviders[index];
          const item = settled[index];
          if (item.status === "fulfilled") result[provider] = item.value;
          else {
            result[provider] = {
              provider,
              generation: 0,
              status: "check_failed",
              current_version: null,
              current_identity_digest: null,
              candidate_version: null,
              candidate_identity_digest: null,
              stage: "check_failed",
              failure_class: safeFailureClass(item.reason?.code, "provider_check_failed")
            };
          }
        }
        return Object.freeze(result);
      })
      .finally(() => {
        invocationRecord.inFlightCount -= 1;
      });
    invocations.set(invocationKey, operation);
    invocationRecord.resultKeys.add(invocationKey);
    return operation;
  }

  async function assertFreshIdentity(provider) {
    assertProviderKey(provider);
    let expected = expectedIdentities.get(provider);
    if (!expected) {
      const persistent = await store.read(provider);
      if (persistent?.current_version && persistent?.current_identity_digest) {
        expected = {
          provider,
          version: persistent.current_version,
          identity_digest: persistent.current_identity_digest
        };
        expectedIdentities.set(provider, expected);
      }
    }
    const identity = identityView(await registry.inspect(provider), provider);
    if (expected && (identity.identity_digest !== expected.identity_digest || identity.version !== expected.version)) {
      throw coordinatorError("identity_drift", "Provider identity changed after update preparation.");
    }
    if (!expected) expectedIdentities.set(provider, identity);
    return identity;
  }

  async function status({providers = PROVIDER_KEYS} = {}) {
    const normalizedProviders = normalizeProviderKeys(providers);
    const states = {};
    for (const provider of normalizedProviders) states[provider] = await store.read(provider);
    return Object.freeze(states);
  }

  function plan({states} = {}) {
    return deriveUpdatePlan(states);
  }

  const publicCoordinator = {
    prepare,
    status,
    plan,
    acquireLease,
    activeLeaseCount,
    assertFreshIdentity,
    readState: (provider) => {
      assertProviderKey(provider);
      return store.read(provider);
    }
  };

  if (simulation === null) return Object.freeze(publicCoordinator);

  async function simulateUpdate({provider} = {}) {
    if (typeof provider !== "string" || provider.length === 0) {
      throw coordinatorError("invalid_provider", "A provider is required for update simulation.");
    }
    const release = acquireLease(provider, "update");
    let oldIdentity;
    let candidateInstalled = false;
    try {
      const baseline = await store.read(provider);
      oldIdentity = identityView(await registry.inspect(provider), provider);
      const processState = await simulation.processState({provider});
      if (processState !== "idle") {
        return writeState(provider, baseline, stateForIdentity(oldIdentity, {
          status: "adapter_update_required",
          stage: "external_process_unproven",
          failure_class: "external_process_unproven"
        }));
      }
      const prepared = await store.read(provider);
      if (prepared?.status !== "update_ready"
        || prepared.candidate_version === null
        || prepared.candidate_identity_digest === null) {
        return writeState(provider, prepared, stateForIdentity(oldIdentity, {
          status: "adapter_update_required",
          stage: "candidate_unprepared",
          failure_class: "provider_check_failed"
        }));
      }
      const validating = await writeState(provider, prepared, stateForIdentity(oldIdentity, {
        status: "validating",
        candidate_version: prepared?.candidate_version ?? null,
        candidate_identity_digest: prepared?.candidate_identity_digest ?? null,
        stage: "installing",
        failure_class: null
      }));
      let candidate;
      try {
        candidateInstalled = true;
        candidate = identityView(await simulation.installCandidate({
          provider,
          expectedIdentity: {...oldIdentity},
          candidateVersion: validating.candidate_version,
          candidateIdentityDigest: validating.candidate_identity_digest
        }), provider);
        if (candidate.version !== validating.candidate_version
          || candidate.identity_digest !== validating.candidate_identity_digest) {
          throw Object.assign(coordinatorError("activation_failed", "Installed provider identity does not match the prepared candidate."), {
            failureClass: "activation_failed"
          });
        }
        await simulation.validateHelpProtocol({provider, candidateIdentity: {...candidate}, permit: CANDIDATE_VALIDATION_PERMIT});
        await simulation.validateModel({provider, candidateIdentity: {...candidate}, permit: CANDIDATE_VALIDATION_PERMIT});
        await simulation.runCandidateCanary({provider, candidateIdentity: {...candidate}, permit: CANDIDATE_VALIDATION_PERMIT});
        await simulation.activateCandidate({provider, candidateIdentity: {...candidate}});
        const activeIdentity = identityView(await simulation.inspectActiveIdentity({provider}), provider);
        if (activeIdentity.version !== candidate.version || activeIdentity.identity_digest !== candidate.identity_digest) {
          throw Object.assign(coordinatorError("activation_failed", "Activated provider identity does not match the candidate."), {
            failureClass: "activation_failed"
          });
        }
        const active = await writeState(provider, validating, stateForIdentity(activeIdentity, {
          status: "active",
          stage: "activated",
          failure_class: null
        }));
        expectedIdentities.set(provider, activeIdentity);
        return active;
      } catch (cause) {
        const failureClass = cause?.code === "store_write_failed"
          ? "store_failed"
          : safeFailureClass(cause?.failureClass, "activation_failed");
        if (!candidateInstalled) throw cause;
        try {
          await simulation.rollback({provider, expectedIdentity: {...oldIdentity}});
          const restored = identityView(await simulation.inspectRollbackIdentity({provider}), provider);
          if (restored.version !== oldIdentity.version || restored.identity_digest !== oldIdentity.identity_digest) {
            return writeState(provider, validating, stateForIdentity(oldIdentity, {
              status: "adapter_update_required",
              stage: "rollback_identity_mismatch",
              failure_class: "rollback_identity_mismatch"
            }));
          }
          await simulation.validateRollbackHealth({
            provider,
            restoredIdentity: {...restored},
            permit: CANDIDATE_VALIDATION_PERMIT
          });
          const rolledBack = await writeState(provider, validating, stateForIdentity(restored, {
            status: "rolled_back",
            stage: "rolled_back",
            failure_class: failureClass
          }));
          expectedIdentities.set(provider, restored);
          return rolledBack;
        } catch (rollbackError) {
          if (rollbackError?.code === "generation_conflict") throw rollbackError;
          return writeState(provider, validating, stateForIdentity(oldIdentity, {
            status: "adapter_update_required",
            stage: "rollback_failed",
            failure_class: "rollback_failed"
          }));
        }
      }
    } finally {
      release();
    }
  }

  return Object.freeze({...publicCoordinator, simulateUpdate});
}

export function createUpdateCoordinator(options) {
  if (options?.simulation !== undefined && options.simulation !== null) {
    throw coordinatorError("activation_disabled", "Production update activation is disabled.");
  }
  return createCore({...options, simulation: null});
}

export function createSimulatedUpdateCoordinator(options = {}) {
  if (!options.simulation || typeof options.simulation !== "object") {
    throw coordinatorError("simulation_required", "An explicit fake update simulation is required.");
  }
  const required = [
    "processState",
    "installCandidate",
    "validateHelpProtocol",
    "validateModel",
    "runCandidateCanary",
    "activateCandidate",
    "inspectActiveIdentity",
    "rollback",
    "inspectRollbackIdentity",
    "validateRollbackHealth"
  ];
  if (required.some((method) => typeof options.simulation[method] !== "function")) {
    throw coordinatorError("invalid_simulation", "The fake update simulation contract is incomplete.");
  }
  return createCore(options);
}

export function createProviderGate({providerName, provider, coordinator} = {}) {
  if (typeof providerName !== "string" || !provider || !coordinator) {
    throw coordinatorError("invalid_provider_gate", "Provider gate configuration is incomplete.");
  }
  assertProviderKey(providerName);
  const sessionReleases = new Map();
  const terminalStatuses = new Set(["completed", "failed", "cancelled", "closed"]);

  const requireMethod = (name) => {
    if (typeof provider[name] !== "function") {
      throw coordinatorError("unsupported_provider_method", "Provider method is unavailable.");
    }
    return provider[name].bind(provider);
  };

  async function spawn(request) {
    const release = coordinator.acquireLease(providerName, "session");
    try {
      await coordinator.assertFreshIdentity(providerName);
      const result = await requireMethod("spawn")(request);
      const sessionId = result?.sessionId ?? result?.session_id;
      if (typeof sessionId !== "string" || sessionId.length === 0) {
        throw coordinatorError("session_identity_unproven", "Provider spawn did not return a session identifier.");
      }
      if (sessionReleases.has(sessionId)) {
        throw coordinatorError("duplicate_session", "Provider spawn returned a retained session identifier.");
      }
      sessionReleases.set(sessionId, release);
      return result;
    } catch (error) {
      release();
      throw error;
    }
  }

  async function close(request) {
    const result = await requireMethod("close")(request);
    const sessionId = request?.sessionId ?? request?.session_id;
    if (typeof sessionId === "string") {
      const resultSessionId = result?.sessionId ?? result?.session_id;
      const proven = resultSessionId === sessionId
        && result?.terminal === true
        && result?.continuable === false
        && terminalStatuses.has(result?.status)
        && terminalStatuses.has(result?.provider_status);
      if (!proven) {
        throw coordinatorError("session_close_unproven", "Provider close did not prove exact terminal session convergence.");
      }
      sessionReleases.get(sessionId)?.();
      sessionReleases.delete(sessionId);
    } else {
      if (result?.closed !== true) {
        throw coordinatorError("provider_close_unproven", "Provider-wide close did not attest shutdown.");
      }
      const inventory = await requireMethod("list")();
      if (!Array.isArray(inventory?.sessions) || inventory.sessions.length !== 0) {
        throw coordinatorError("provider_close_unproven", "Provider-wide close retained unproven sessions.");
      }
      for (const release of sessionReleases.values()) release();
      sessionReleases.clear();
    }
    return result;
  }

  async function health(request = {}) {
    const release = coordinator.acquireLease(providerName, "probe");
    try {
      await coordinator.assertFreshIdentity(providerName);
      return await requireMethod("health")(request);
    } finally {
      release();
    }
  }

  return Object.freeze({
    spawn,
    poll: (request) => requireMethod("poll")(request),
    send: (request) => requireMethod("send")(request),
    cancel: (request) => requireMethod("cancel")(request),
    close,
    health,
    list: (request) => requireMethod("list")(request)
  });
}

export function deriveUpdatePlan(states) {
  if (!states || typeof states !== "object" || Array.isArray(states)) {
    throw coordinatorError("invalid_update_states", "Provider update states are required.");
  }
  const providers = {};
  for (const provider of PROVIDER_KEYS) {
    const state = states[provider] ?? null;
    let action = "run_local_check";
    let reason = "identity_unproven";
    if (state) {
      reason = state.failure_class ?? state.status;
      if (state.status === "update_ready") action = "review_update";
      else if (state.status === "check_failed" && state.failure_class === "provider_check_unconfigured") action = "configure_checker";
      else if (state.status === "check_failed" && state.failure_class === "identity_unproven") action = "run_local_check";
      else if (state.status === "check_failed") action = "retry_check";
      else if (state.status === "adapter_update_required") action = "block_new_session";
      else action = "none";
    }
    providers[provider] = Object.freeze({action, reason});
  }
  return Object.freeze({activation: "disabled", providers: Object.freeze(providers)});
}
