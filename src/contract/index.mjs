import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, normalize, relative, resolve } from "node:path";

const PRIVILEGED_GRANTS = [
  "allow_local_commit",
  "allow_merge",
  "allow_push",
  "allow_publish",
  "allow_deploy"
];
const PROVIDERS = new Set(["claude-code", "grok-build"]);
const WRITE_OPERATION = "worker";
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "closed"]);

export class ContractError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "ContractError";
    this.kind = "configuration";
    this.details = details;
  }
}

const requireObject = (value, label) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ContractError(`${label} must be an object`);
  }
  return value;
};

const requireString = (value, label) => {
  if (typeof value !== "string" || !value.trim()) {
    throw new ContractError(`${label} must be a non-empty string`);
  }
  return value;
};

const normalizeOwnedPath = (value) => {
  const text = requireString(value, "owned path").replaceAll("\\", "/");
  const normalized = text.replace(/^\.\//, "").replace(/\/+$/, "");
  if (!normalized || normalized === "." || normalized.includes("../")) {
    throw new ContractError(`invalid owned path: ${value}`);
  }
  return normalized;
};

const pathsOverlap = (left, right) =>
  left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);

const clone = (value) => structuredClone(value);

export function validateTaskPacket(input) {
  const packet = requireObject(input, "packet");
  if (packet.packet_version !== 1) throw new ContractError("packet_version must be 1");
  requireString(packet.task_id, "task_id");
  if (!["L0", "L1", "L2", "L3", "L4"].includes(packet.task_level)) {
    throw new ContractError("unsupported task_level");
  }
  if (!["SOLVE", "EXECUTE"].includes(packet.mode)) throw new ContractError("unsupported mode");
  requireString(packet.objective, "objective");

  const repository = requireObject(packet.repository, "repository");
  if (!isAbsolute(requireString(repository.cwd, "repository.cwd"))) {
    throw new ContractError("repository.cwd must be absolute");
  }
  requireString(repository.base_ref, "repository.base_ref");
  if (!/^[0-9a-f]{40,64}$/.test(repository.base_sha || "")) {
    throw new ContractError("repository.base_sha must be a full hex object id");
  }

  const ownership = requireObject(packet.ownership, "ownership");
  for (const key of ["owned_paths", "frozen_paths", "forbidden_paths", "core_seams"]) {
    if (!Array.isArray(ownership[key])) throw new ContractError(`ownership.${key} must be an array`);
  }
  ownership.owned_paths.map(normalizeOwnedPath);

  const grants = requireObject(packet.worker_grants, "worker_grants");
  for (const key of PRIVILEGED_GRANTS) {
    if (grants[key] !== false) throw new ContractError(`${key} must remain false`);
  }

  const environment = requireObject(packet.environment, "environment");
  if (!PROVIDERS.has(environment.provider)) throw new ContractError("unsupported provider");
  requireString(environment.model, "environment.model");
  const writing = grants.allow_file_edits === true || environment.operation === WRITE_OPERATION;
  if (writing) {
    if (grants.allow_file_edits !== true || environment.operation !== WRITE_OPERATION) {
      throw new ContractError("writing grants and operation must agree");
    }
    if (!isAbsolute(repository.worktree || "")) {
      throw new ContractError("writing packets require an absolute linked worktree");
    }
    if (ownership.owned_paths.length === 0) {
      throw new ContractError("writing packets require non-empty owned paths");
    }
  } else if (repository.worktree !== null) {
    throw new ContractError("read-only packets must not carry a worktree");
  }

  const interfaces = requireObject(packet.interfaces, "interfaces");
  if (!/^[0-9a-f]{64}$/.test(interfaces.digest || "")) {
    throw new ContractError("interfaces.digest must be SHA-256");
  }
  const budget = requireObject(packet.budget, "budget");
  if (!Number.isInteger(budget.timeout_seconds) || budget.timeout_seconds < 30 || budget.timeout_seconds > 1800) {
    throw new ContractError("budget.timeout_seconds must be between 30 and 1800");
  }
  if (!Array.isArray(packet.forbidden_actions) || packet.forbidden_actions.length === 0) {
    throw new ContractError("forbidden_actions must be non-empty");
  }
  for (const action of ["commit", "merge", "push", "publish", "deploy", "credential changes"]) {
    if (!packet.forbidden_actions.includes(action)) {
      throw new ContractError(`forbidden_actions must include ${action}`);
    }
  }
  return packet;
}

export function buildWorkerPacket(input) {
  const packet = clone(input);
  delete packet.orchestrator_authority;
  validateTaskPacket(packet);
  return packet;
}

export function computeInterfaceDigest(entries, summary) {
  if (!Array.isArray(entries)) throw new ContractError("entries must be an array");
  const digest = createHash("sha256");
  const writePart = (part) => {
    const bytes = Buffer.isBuffer(part) ? part : Buffer.from(String(part));
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(bytes.length));
    digest.update(length);
    digest.update(bytes);
  };
  writePart(summary ?? "");
  for (const entry of entries) {
    requireObject(entry, "interface entry");
    writePart(requireString(entry.path, "interface path"));
    writePart(entry.bytes);
  }
  return digest.digest("hex");
}

export function validatePlan(packets) {
  if (!Array.isArray(packets) || packets.length === 0) throw new ContractError("plan must contain tasks");
  const validated = packets.map((packet) => validateTaskPacket(packet));
  const ids = new Set();
  for (const packet of validated) {
    if (ids.has(packet.task_id)) throw new ContractError(`duplicate task_id: ${packet.task_id}`);
    ids.add(packet.task_id);
  }
  const writers = validated.filter((packet) => packet.worker_grants.allow_file_edits);
  for (let leftIndex = 0; leftIndex < writers.length; leftIndex += 1) {
    const left = writers[leftIndex];
    const leftPaths = left.ownership.owned_paths.map(normalizeOwnedPath);
    for (const right of writers.slice(leftIndex + 1)) {
      const rightPaths = right.ownership.owned_paths.map(normalizeOwnedPath);
      for (const leftPath of leftPaths) {
        for (const rightPath of rightPaths) {
          if (pathsOverlap(leftPath, rightPath)) {
            throw new ContractError(`parallel write overlap: ${left.task_id}:${leftPath} and ${right.task_id}:${rightPath}`);
          }
        }
      }
    }
  }
  return validated;
}

export function acquireLease(leases, packet, sessionId) {
  validateTaskPacket(packet);
  requireString(sessionId, "sessionId");
  if (!packet.worker_grants.allow_file_edits) throw new ContractError("read-only tasks do not acquire write leases");
  const active = leases.filter((lease) => lease.state !== "released");
  for (const lease of active) {
    for (const left of lease.owned_paths) {
      for (const right of packet.ownership.owned_paths) {
        if (pathsOverlap(normalizeOwnedPath(left), normalizeOwnedPath(right))) {
          throw new ContractError(`write lease overlap with ${lease.task_id}`);
        }
      }
    }
  }
  return [...clone(leases), {
    task_id: packet.task_id,
    session_id: sessionId,
    worktree: packet.repository.worktree,
    owned_paths: clone(packet.ownership.owned_paths),
    state: "active"
  }];
}

export function releaseLease(leases, {taskId, sessionStatus, snapshots}) {
  if (!TERMINAL_STATUSES.has(sessionStatus)) throw new ContractError("lease release requires terminal provider state");
  if (!Array.isArray(snapshots) || snapshots.length < 2 || snapshots.at(-1) !== snapshots.at(-2)) {
    throw new ContractError("lease release requires two unchanged snapshots");
  }
  let found = false;
  const updated = clone(leases).map((lease) => {
    if (lease.task_id !== taskId) return lease;
    found = true;
    return {...lease, state: "released", terminal_status: sessionStatus, final_snapshot: snapshots.at(-1)};
  });
  if (!found) throw new ContractError(`unknown lease task: ${taskId}`);
  return updated;
}

export function assertPathWithin(root, target, label = "path") {
  const rootPath = resolve(requireString(root, "root"));
  const targetPath = resolve(requireString(target, label));
  const canonicalize = (path) => {
    const tail = [];
    let cursor = path;
    while (true) {
      try {
        return resolve(realpathSync(cursor), ...tail.reverse());
      } catch (error) {
        if (error?.code !== "ENOENT") throw new ContractError(`${label} cannot be resolved`, {path});
        const parent = dirname(cursor);
        if (parent === cursor) return resolve(path);
        tail.push(basename(cursor));
        cursor = parent;
      }
    }
  };
  const canonicalRoot = canonicalize(rootPath);
  const canonicalTarget = canonicalize(targetPath);
  const child = relative(canonicalRoot, canonicalTarget);
  if (child === "" || (!child.startsWith("..") && !isAbsolute(child))) return targetPath;
  throw new ContractError(`${label} escapes root`, {root: canonicalRoot});
}

export function validateWorkerResult(packet, result) {
  validateTaskPacket(packet);
  requireObject(result, "result");
  const terminal = TERMINAL_STATUSES.has(result.status);
  if (result.terminal !== terminal) throw new ContractError("terminal flag contradicts status");
  if (terminal && result.continuable !== false) throw new ContractError("terminal result cannot be continuable");
  const attestation = requireObject(result.attestation, "result.attestation");
  const expected = {
    provider: packet.environment.provider,
    model: packet.environment.model,
    operation: packet.environment.operation,
    cwd: normalize(packet.repository.cwd),
    worktree: packet.repository.worktree ? normalize(packet.repository.worktree) : null
  };
  for (const [key, value] of Object.entries(expected)) {
    const actual = key === "cwd" || key === "worktree"
      ? (attestation[key] ? normalize(attestation[key]) : attestation[key])
      : attestation[key];
    if (actual !== value) throw new ContractError(`attestation ${key} mismatch`);
  }
  if (attestation.inherited_mcp_count !== 0) throw new ContractError("inherited MCP must be zero");
  if (!Array.isArray(result.changed_paths)) throw new ContractError("changed_paths must be an array");
  if (!Array.isArray(result.verification_evidence) || result.verification_evidence.length === 0) {
    throw new ContractError("verification evidence is required");
  }
  if (!packet.worker_grants.allow_file_edits && result.changed_paths.length !== 0) {
    throw new ContractError("read-only result contains changed paths");
  }
  if (packet.worker_grants.allow_file_edits) {
    for (const changedPath of result.changed_paths) {
      const normalized = normalizeOwnedPath(changedPath);
      if (!packet.ownership.owned_paths.some((owned) => pathsOverlap(normalizeOwnedPath(owned), normalized))) {
        throw new ContractError(`changed path is outside ownership: ${changedPath}`);
      }
    }
  }
  return result;
}
