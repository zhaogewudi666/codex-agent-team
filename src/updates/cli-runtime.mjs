import {homedir} from "node:os";
import {isAbsolute, join} from "node:path";
import {createJsonActivationStore} from "./activation-store.mjs";
import {createProviderGate, createUpdateCoordinator, deriveUpdatePlan} from "./coordinator.mjs";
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

const SAFE_STATUS_TOKEN = /^[a-z][a-z0-9_]{0,63}$/;
const safeStatusToken = (value, fallback) => typeof value === "string" && SAFE_STATUS_TOKEN.test(value)
  ? value
  : fallback;

export async function readCheckOnlyUpdateStatus(updates, {configuredProviders = []} = {}) {
  const configured = [...new Set(configuredProviders)].filter((provider) => PROVIDER_KEYS.includes(provider));
  if (typeof updates?.status !== "function") {
    return Object.freeze({
      mode: "check_only",
      activation: "disabled",
      configured_providers: Object.freeze(configured),
      providers: null,
      status: "unconfigured"
    });
  }
  try {
    return Object.freeze({
      mode: "check_only",
      activation: "disabled",
      configured_providers: Object.freeze(configured),
      providers: await updates.status(),
      status: "available"
    });
  } catch (error) {
    return Object.freeze({
      mode: "check_only",
      activation: "disabled",
      configured_providers: Object.freeze(configured),
      providers: null,
      status: "unavailable",
      error: Object.freeze({
        kind: safeStatusToken(error?.kind || error?.class, "provider"),
        code: safeStatusToken(error?.code, "update_status_failed")
      })
    });
  }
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

export function createProductionUpdateComposition({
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
  const configuredProviders = new Set(Object.keys(providerDefinitions));
  const configuredProviderList = Object.freeze([...configuredProviders].filter((provider) => PROVIDER_KEYS.includes(provider)));
  const probeGroups = new Map();
  const updates = createCoordinatorUpdatesRuntime({coordinator, invocationIdFactory});
  return Object.freeze({
    updates,
    configuredProviders: configuredProviderList,
    executablePath(provider) {
      const value = providerDefinitions[provider]?.executablePath;
      return typeof value === "string" && value.length > 0 ? value : null;
    },
    wrapProvider(provider, runtime) {
      return configuredProviders.has(provider)
        ? createProviderGate({providerName: provider, provider: runtime, coordinator})
        : runtime;
    },
    async withProviderProbe(provider, callback) {
      if (typeof callback !== "function") {
        const error = new Error("A provider probe callback is required.");
        error.code = "invalid_probe_callback";
        throw error;
      }
      if (!configuredProviders.has(provider)) return callback();
      let group = probeGroups.get(provider);
      if (!group) {
        const release = coordinator.acquireLease(provider, "probe");
        group = {
          users: 0,
          release,
          ready: coordinator.assertFreshIdentity(provider),
          tail: Promise.resolve()
        };
        probeGroups.set(provider, group);
      }
      group.users += 1;
      const predecessor = group.tail;
      const operation = group.ready.then(() => predecessor).then(() => callback());
      group.tail = operation.catch(() => {});
      try {
        return await operation;
      } finally {
        group.users -= 1;
        if (group.users === 0 && probeGroups.get(provider) === group) {
          probeGroups.delete(provider);
          group.release();
        }
      }
    }
  });
}

export function createProductionUpdatesRuntime(options = {}) {
  return createProductionUpdateComposition(options).updates;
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
