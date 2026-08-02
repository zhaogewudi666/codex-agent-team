// spawn() request validation.
//
// Every check runs before the official CLI is launched, so an invalid request,
// an unusable identity, a foreign provider packet, or a path boundary
// violation can never start a provider process.

import { isAbsolute } from "node:path";

import { ContractError, validateTaskPacket } from "../../contract/index.mjs";
import {
  DEFAULT_IDENTITY,
  FACADE_DIGEST_PATTERN,
  isSupportedOperation,
  isWriteOperation,
  PROVIDER_NAME
} from "./constants.mjs";
import { providerError, REMEDIATION } from "./errors.mjs";
import {
  directoryExists,
  canonicalizePath,
  inspectLinkedWorktree,
  isInside,
  resolveOwnedPath,
  toWorktreeRelativePosix
} from "./paths.mjs";

const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

const fail = ({ errorClass, operation, safeParameterKeys, remediation, message, providerErrorCode = null }) =>
  providerError({
    errorClass,
    operation,
    method: "spawn",
    providerErrorCode,
    safeParameterKeys,
    remediation,
    message
  });

/**
 * Resolves the build identity reported in every attestation. A supplied but
 * malformed identity is a configuration failure; it is never silently
 * replaced.
 */
export function resolveIdentity(rawIdentity, operation) {
  if (rawIdentity === undefined || rawIdentity === null) {
    return { ...DEFAULT_IDENTITY };
  }
  if (!isPlainObject(rawIdentity)) {
    throw fail({
      errorClass: "configuration",
      operation,
      safeParameterKeys: ["identity"],
      remediation: REMEDIATION.identity,
      message: "The provider build identity must be an object."
    });
  }
  const { plugin_version: pluginVersion, build_commit: buildCommit, facade_digest: facadeDigest } = rawIdentity;
  const invalid = [];
  if (typeof pluginVersion !== "string" || pluginVersion.length === 0) {
    invalid.push("identity.plugin_version");
  }
  if (typeof buildCommit !== "string" || buildCommit.length === 0) {
    invalid.push("identity.build_commit");
  }
  if (typeof facadeDigest !== "string" || !FACADE_DIGEST_PATTERN.test(facadeDigest)) {
    invalid.push("identity.facade_digest");
  }
  if (invalid.length > 0) {
    throw fail({
      errorClass: "configuration",
      operation,
      safeParameterKeys: invalid,
      remediation: REMEDIATION.identity,
      message: "The provider build identity is incomplete or malformed."
    });
  }
  return { plugin_version: pluginVersion, build_commit: buildCommit, facade_digest: facadeDigest };
}

/**
 * Validates a spawn request and returns the normalized launch plan.
 *
 * @throws {Error} a typed provider error with a sanitized payload.
 */
export async function planSpawn(request, { identity: rawIdentity }) {
  if (!isPlainObject(request)) {
    throw fail({
      errorClass: "configuration",
      operation: null,
      safeParameterKeys: ["request"],
      remediation: REMEDIATION.request,
      message: "spawn requires a request object."
    });
  }

  const operation = typeof request.operation === "string" && request.operation.length > 0 ? request.operation : null;

  if (!isPlainObject(request.packet)) {
    throw fail({
      errorClass: "configuration",
      operation,
      safeParameterKeys: ["packet"],
      remediation: REMEDIATION.packet,
      message: "spawn requires a validated task packet."
    });
  }

  try {
    validateTaskPacket(request.packet);
  } catch (error) {
    if (error instanceof ContractError) {
      const pathBoundary = error.details?.errors?.some((entry) => entry.code === "owned_path_invalid") === true;
      throw fail({
        errorClass: pathBoundary ? "path_boundary" : "configuration",
        operation,
        providerErrorCode: "packet_invalid",
        safeParameterKeys: ["packet"],
        remediation: REMEDIATION.packet,
        message: error.message
      });
    }
    throw error;
  }

  if (operation === null) {
    throw fail({
      errorClass: "configuration",
      operation: null,
      safeParameterKeys: ["operation"],
      remediation: REMEDIATION.operation,
      message: "spawn requires an explicit operation; it is never inferred."
    });
  }

  const packet = request.packet;
  const environment = isPlainObject(packet.environment) ? packet.environment : null;
  const repository = isPlainObject(packet.repository) ? packet.repository : null;
  const ownership = isPlainObject(packet.ownership) ? packet.ownership : null;
  const budget = isPlainObject(packet.budget) ? packet.budget : null;

  if (environment === null || repository === null) {
    throw fail({
      errorClass: "configuration",
      operation,
      safeParameterKeys: ["packet.environment", "packet.repository"],
      remediation: REMEDIATION.packet,
      message: "The task packet is missing its environment or repository block."
    });
  }

  if (environment.provider !== PROVIDER_NAME) {
    throw fail({
      errorClass: "configuration",
      operation,
      safeParameterKeys: ["packet.environment.provider"],
      remediation: REMEDIATION.provider_mismatch,
      message: "This task packet names a different provider; it is never silently adapted."
    });
  }

  if (environment.operation !== operation) {
    throw fail({
      errorClass: "configuration",
      operation,
      safeParameterKeys: ["operation", "packet.environment.operation"],
      remediation: REMEDIATION.operation,
      message: "The request operation must match the task packet operation."
    });
  }

  if (!isSupportedOperation(operation)) {
    throw fail({
      errorClass: "capability",
      operation,
      safeParameterKeys: ["operation"],
      remediation: REMEDIATION.capability,
      message: "This provider adapter does not serve the requested operation."
    });
  }

  const model = environment.model;
  if (typeof model !== "string" || model.length === 0) {
    throw fail({
      errorClass: "configuration",
      operation,
      safeParameterKeys: ["packet.environment.model"],
      remediation: REMEDIATION.model,
      message: "An explicit model is required; no default or environment model is substituted."
    });
  }

  const identity = resolveIdentity(rawIdentity, operation);

  const cwd = repository.cwd;
  if (typeof cwd !== "string" || cwd.length === 0 || !isAbsolute(cwd)) {
    throw fail({
      errorClass: "configuration",
      operation,
      safeParameterKeys: ["packet.repository.cwd"],
      remediation: REMEDIATION.cwd,
      message: "The working directory must be an absolute path."
    });
  }
  if (!(await directoryExists(cwd))) {
    throw fail({
      errorClass: "configuration",
      operation,
      safeParameterKeys: ["packet.repository.cwd"],
      remediation: REMEDIATION.cwd,
      message: "The working directory does not exist."
    });
  }
  const canonicalCwd = await canonicalizePath(cwd);

  const timeoutSeconds = Number.isFinite(budget?.timeout_seconds) ? Number(budget.timeout_seconds) : null;

  if (!isWriteOperation(operation)) {
    return {
      operation,
      identity,
      model,
      cwd: canonicalCwd,
      worktree: null,
      ownedPaths: [],
      timeoutSeconds,
      packet
    };
  }

  if (request.confirmWriteScope !== true) {
    throw fail({
      errorClass: "configuration",
      operation,
      safeParameterKeys: ["confirmWriteScope"],
      remediation: REMEDIATION.confirm_write_scope,
      message: "A write operation requires an explicitly confirmed write scope."
    });
  }

  const worktree = repository.worktree;
  if (typeof worktree !== "string" || worktree.length === 0 || !isAbsolute(worktree)) {
    throw fail({
      errorClass: "configuration",
      operation,
      safeParameterKeys: ["packet.repository.worktree"],
      remediation: REMEDIATION.worktree,
      message: "A write operation requires an absolute linked worktree path."
    });
  }
  if (!(await directoryExists(worktree))) {
    throw fail({
      errorClass: "configuration",
      operation,
      safeParameterKeys: ["packet.repository.worktree"],
      remediation: REMEDIATION.worktree,
      message: "The declared worktree does not exist."
    });
  }
  const canonicalWorktree = await canonicalizePath(worktree);

  const inspection = await inspectLinkedWorktree(canonicalWorktree);
  if (!inspection.linked) {
    throw fail({
      errorClass: "path_boundary",
      operation,
      providerErrorCode: inspection.reason,
      safeParameterKeys: ["packet.repository.worktree"],
      remediation: REMEDIATION.linked_worktree,
      message: "Write work is only permitted inside a linked Git worktree."
    });
  }

  const declaredOwnedPaths = Array.isArray(ownership?.owned_paths) ? ownership.owned_paths : null;
  if (declaredOwnedPaths === null || declaredOwnedPaths.length === 0) {
    throw fail({
      errorClass: "configuration",
      operation,
      safeParameterKeys: ["packet.ownership.owned_paths"],
      remediation: REMEDIATION.owned_paths,
      message: "A write operation requires at least one owned path."
    });
  }

  const ownedPaths = [];
  for (const declared of declaredOwnedPaths) {
    if (typeof declared !== "string" || declared.length === 0) {
      throw fail({
        errorClass: "configuration",
        operation,
        safeParameterKeys: ["packet.ownership.owned_paths"],
        remediation: REMEDIATION.owned_paths,
        message: "Every owned path must be a non-empty string."
      });
    }
    const absolute = resolveOwnedPath(canonicalWorktree, declared);
    if (!isInside(canonicalWorktree, absolute)) {
      throw fail({
        errorClass: "path_boundary",
        operation,
        providerErrorCode: "owned_path_escapes_worktree",
        safeParameterKeys: ["packet.ownership.owned_paths"],
        remediation: REMEDIATION.path_escape,
        message: "An owned path escapes the confirmed linked worktree."
      });
    }
    const canonicalOwnedPath = await canonicalizePath(absolute);
    if (!isInside(canonicalWorktree, canonicalOwnedPath)) {
      throw fail({
        errorClass: "path_boundary",
        operation,
        providerErrorCode: "owned_path_symlink_escape",
        safeParameterKeys: ["packet.ownership.owned_paths"],
        remediation: REMEDIATION.path_escape,
        message: "An owned path escapes the confirmed linked worktree through a symbolic link."
      });
    }
    const relativeOwnedPath = toWorktreeRelativePosix(canonicalWorktree, canonicalOwnedPath);
    if (relativeOwnedPath.length === 0) {
      throw fail({
        errorClass: "path_boundary",
        operation,
        providerErrorCode: "worktree_root_ownership_forbidden",
        safeParameterKeys: ["packet.ownership.owned_paths"],
        remediation: REMEDIATION.owned_paths,
        message: "Owned paths must be narrower than the linked-worktree root."
      });
    }
    ownedPaths.push(relativeOwnedPath);
  }

  if (!isInside(canonicalWorktree, canonicalCwd)) {
    throw fail({
      errorClass: "path_boundary",
      operation,
      providerErrorCode: "cwd_escapes_worktree",
      safeParameterKeys: ["packet.repository.cwd", "packet.repository.worktree"],
      remediation: REMEDIATION.path_escape,
      message: "The working directory of a write operation must stay inside the linked worktree."
    });
  }

  return {
    operation,
    identity,
    model,
    cwd: canonicalCwd,
    worktree: canonicalWorktree,
    ownedPaths,
    timeoutSeconds,
    packet
  };
}
