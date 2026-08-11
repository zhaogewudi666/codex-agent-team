import {deriveUpdatePlan} from "./coordinator.mjs";
import {PROVIDER_KEYS} from "./provider-names.mjs";

function unconfiguredState(provider) {
  return Object.freeze({
    provider,
    generation: 0,
    status: "check_failed",
    current_version: null,
    current_identity_digest: null,
    candidate_version: null,
    candidate_identity_digest: null,
    stage: "checker_unconfigured",
    failure_class: "provider_check_unconfigured"
  });
}

export function createUnavailableUpdatesRuntime() {
  return Object.freeze({
    async status() {
      return Object.freeze(Object.fromEntries(PROVIDER_KEYS.map((provider) => [provider, null])));
    },
    async check() {
      return Object.freeze(Object.fromEntries(PROVIDER_KEYS.map((provider) => [provider, unconfiguredState(provider)])));
    },
    async plan() {
      return deriveUpdatePlan(Object.fromEntries(PROVIDER_KEYS.map((provider) => [provider, null])));
    }
  });
}

export function createCoordinatorUpdatesRuntime({coordinator, invocationIdFactory = randomInvocationId} = {}) {
  if (!coordinator || typeof coordinator.status !== "function"
    || typeof coordinator.prepare !== "function" || typeof coordinator.plan !== "function") {
    const error = new Error("A check-only update coordinator is required.");
    error.code = "invalid_update_runtime";
    throw error;
  }
  return Object.freeze({
    status: () => coordinator.status({providers: PROVIDER_KEYS}),
    check: () => coordinator.prepare({invocationId: invocationIdFactory(), providers: PROVIDER_KEYS}),
    async plan() {
      return coordinator.plan({states: await coordinator.status({providers: PROVIDER_KEYS})});
    }
  });
}

function randomInvocationId() {
  return `updates-check-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
