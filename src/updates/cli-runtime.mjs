import {homedir} from "node:os";
import {isAbsolute, join} from "node:path";
import {createJsonActivationStore} from "./activation-store.mjs";
import {deriveUpdatePlan} from "./coordinator.mjs";
import {createUpdateCoordinator} from "./coordinator.mjs";
import {PROVIDER_KEYS} from "./provider-names.mjs";
import {createProviderRegistry} from "./provider-registry.mjs";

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

function exactProviderDefinitions(env) {
  const paths = {
    "claude-code": env?.CODEX_AGENT_TEAM_CLAUDE_CODE_EXECUTABLE,
    "grok-build": env?.CODEX_AGENT_TEAM_GROK_BUILD_EXECUTABLE
  };
  const definitions = {};
  for (const provider of PROVIDER_KEYS) {
    const executablePath = paths[provider];
    if (typeof executablePath !== "string" || executablePath.length === 0) continue;
    definitions[provider] = Object.freeze({
      executablePath,
      versionArgs: ["--version"],
      helpArgs: ["--help"],
      installMethod: "external"
    });
  }
  return Object.freeze(definitions);
}

function defaultStateFilePath(env, homeDirectory) {
  const explicit = env?.CODEX_AGENT_TEAM_UPDATE_STATE_PATH;
  if (typeof explicit === "string" && explicit.length > 0) {
    if (!isAbsolute(explicit)) {
      const error = new Error("Provider update state path must be exact and absolute.");
      error.code = "invalid_store_path";
      throw error;
    }
    return explicit;
  }
  const xdgState = env?.XDG_STATE_HOME;
  const stateRoot = typeof xdgState === "string" && isAbsolute(xdgState)
    ? xdgState
    : join(homeDirectory, ".local", "state");
  return join(stateRoot, "codex-agent-team", "provider-updates.json");
}

export function createProductionUpdatesRuntime({
  env = process.env,
  homeDirectory = homedir(),
  providerDefinitions = exactProviderDefinitions(env),
  registry = null,
  registryFactory = createProviderRegistry,
  store = null,
  storeFactory = createJsonActivationStore,
  stateFilePath = null,
  checkUpdate,
  invocationIdFactory = randomInvocationId
} = {}) {
  const hasExplicitRegistry = registry !== null;
  const localRegistry = registry ?? (Object.keys(providerDefinitions).length > 0
    ? registryFactory({providers: providerDefinitions})
    : null);
  const exactRegistry = Object.freeze({
    inspect(provider) {
      if (!hasExplicitRegistry && providerDefinitions[provider] === undefined) {
        const error = new Error("An exact provider executable is not configured.");
        error.code = "identity_unproven";
        throw error;
      }
      return localRegistry.inspect(provider);
    }
  });
  const activationStore = store ?? storeFactory({
    filePath: stateFilePath ?? defaultStateFilePath(env, homeDirectory)
  });
  const coordinator = createUpdateCoordinator({
    registry: exactRegistry,
    store: activationStore,
    checkUpdate
  });
  return createCoordinatorUpdatesRuntime({coordinator, invocationIdFactory});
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
