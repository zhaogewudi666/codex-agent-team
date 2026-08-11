import {randomUUID} from "node:crypto";
import {mkdir, open, readFile, rename, unlink, writeFile} from "node:fs/promises";
import {dirname} from "node:path";
import {setTimeout as delay} from "node:timers/promises";

const PUBLIC_FIELDS = Object.freeze([
  "provider",
  "status",
  "current_version",
  "current_identity_digest",
  "candidate_version",
  "candidate_identity_digest",
  "stage",
  "failure_class"
]);

const STATUSES = new Set([
  "current",
  "check_failed",
  "update_ready",
  "adapter_update_required",
  "validating",
  "active",
  "rolled_back"
]);
const SAFE_PROVIDER = /^[a-z][a-z0-9_-]{0,63}$/;
const SAFE_TOKEN = /^[a-z][a-z0-9_]{0,63}$/;
const SAFE_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,127}$/;
const SHA256 = /^[a-f0-9]{64}$/;

function storeError(code, message) {
  const error = new Error(message);
  error.name = "ActivationStoreError";
  error.code = code;
  return error;
}

function clone(value) {
  return value === null || value === undefined ? value : structuredClone(value);
}

function sanitizeState(provider, generation, state) {
  if (!state || typeof state !== "object"
    || state.provider !== provider
    || !SAFE_PROVIDER.test(provider)
    || !STATUSES.has(state.status)
    || !Number.isInteger(generation)
    || generation < 0) {
    throw storeError("invalid_update_state", "Provider update state is invalid.");
  }
  const clean = {};
  for (const key of PUBLIC_FIELDS) {
    if (!(key in state)) continue;
    if (key === "provider" || key === "status") clean[key] = state[key];
    else if (key.endsWith("identity_digest")) clean[key] = SHA256.test(state[key] ?? "") ? state[key] : null;
    else if (key.endsWith("version")) clean[key] = SAFE_VERSION.test(state[key] ?? "") ? state[key] : null;
    else clean[key] = SAFE_TOKEN.test(state[key] ?? "") ? state[key] : null;
  }
  clean.provider = provider;
  clean.generation = generation;
  return clean;
}

function createCasBackend({readDocument, writeDocument, withTransaction = (operation) => operation()}) {
  let queue = Promise.resolve();

  const withLock = (operation) => {
    const result = queue.then(operation, operation);
    queue = result.catch(() => {});
    return result;
  };

  return Object.freeze({
    read(provider) {
      return withLock(async () => {
        const document = await readDocument();
        const current = document.providers?.[provider] ?? null;
        if (current === null) return null;
        return clone(sanitizeState(provider, current.generation, current));
      });
    },
    compareAndSwap(provider, expectedGeneration, state) {
      return withLock(() => withTransaction(async () => {
        if (typeof provider !== "string" || provider.length === 0) {
          throw storeError("invalid_provider", "A provider partition is required.");
        }
        const document = await readDocument();
        const rawCurrent = document.providers?.[provider] ?? null;
        const current = rawCurrent === null
          ? null
          : sanitizeState(provider, rawCurrent.generation, rawCurrent);
        const generation = current?.generation ?? 0;
        if (generation !== expectedGeneration) {
          throw storeError("generation_conflict", "Provider update state generation changed.");
        }
        const next = sanitizeState(provider, generation + 1, state);
        const sanitizedProviders = {};
        for (const [storedProvider, storedState] of Object.entries(document.providers ?? {})) {
          sanitizedProviders[storedProvider] = sanitizeState(storedProvider, storedState.generation, storedState);
        }
        const nextDocument = {
          version: 1,
          providers: {...sanitizedProviders, [provider]: next}
        };
        await writeDocument(nextDocument);
        return clone(next);
      }));
    }
  });
}

export function createMemoryActivationStore(initialDocument = {version: 1, providers: {}}) {
  let document = clone(initialDocument);
  return createCasBackend({
    readDocument: async () => clone(document),
    writeDocument: async (next) => { document = clone(next); }
  });
}

export function createJsonActivationStore({filePath} = {}) {
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw storeError("invalid_store_path", "A JSON activation-store path is required.");
  }
  const lockPath = `${filePath}.lock`;
  const withTransaction = async (operation) => {
    await mkdir(dirname(filePath), {recursive: true, mode: 0o700});
    let handle = null;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      try {
        handle = await open(lockPath, "wx", 0o600);
        break;
      } catch (error) {
        if (error?.code !== "EEXIST") {
          throw storeError("store_lock_failed", "Provider update state lock could not be acquired.");
        }
        await delay(5);
      }
    }
    if (handle === null) throw storeError("store_busy", "Provider update state is busy.");
    try {
      return await operation();
    } finally {
      await handle.close().catch(() => {});
      await unlink(lockPath).catch(() => {});
    }
  };
  return createCasBackend({
    withTransaction,
    readDocument: async () => {
      try {
        const parsed = JSON.parse(await readFile(filePath, "utf8"));
        return parsed && typeof parsed === "object" ? parsed : {version: 1, providers: {}};
      } catch (error) {
        if (error?.code === "ENOENT") return {version: 1, providers: {}};
        throw storeError("store_read_failed", "Provider update state could not be read.");
      }
    },
    writeDocument: async (document) => {
      await mkdir(dirname(filePath), {recursive: true, mode: 0o700});
      const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporaryPath, `${JSON.stringify(document, null, 2)}\n`, {
          encoding: "utf8",
          mode: 0o600,
          flag: "wx"
        });
        await rename(temporaryPath, filePath);
      } catch {
        await unlink(temporaryPath).catch(() => {});
        throw storeError("store_write_failed", "Provider update state could not be written.");
      }
    }
  });
}
