import {createHash} from "node:crypto";
import {execFile} from "node:child_process";
import {lstat, readFile, readlink} from "node:fs/promises";
import {join} from "node:path";
import {promisify} from "node:util";

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_PATHS = 10_000;
const DEFAULT_MAX_PORCELAIN_BYTES = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const STABLE_INTERVAL_MS = 25;
const MAX_STABLE_SNAPSHOTS = 3;

const defaultWait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function observerError(message, code, extras = {}) {
  return Object.assign(new Error(message), {
    name: "WorktreeObserverError",
    kind: "configuration",
    code,
    ...extras
  });
}

function normalizeRelativePath(path) {
  return String(path).replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
}

function normalizeOwnedPaths(ownedPaths) {
  if (!Array.isArray(ownedPaths)) return [];
  return ownedPaths.map((ownedPath) => normalizeRelativePath(ownedPath)).filter(Boolean);
}

function pathIsOwned(relativePath, ownedPaths) {
  const normalized = normalizeRelativePath(relativePath);
  return ownedPaths.some(
    (ownedPath) => normalized === ownedPath || normalized.startsWith(`${ownedPath}/`)
  );
}

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function safeErrorCode(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value)
    ? value
    : "observation_failed";
}

function entryType(stats) {
  if (stats.isSymbolicLink()) return "symlink";
  if (stats.isFile()) return "file";
  if (stats.isDirectory()) return "directory";
  if (stats.isFIFO()) return "fifo";
  if (stats.isSocket()) return "socket";
  if (stats.isBlockDevice() || stats.isCharacterDevice()) return "device";
  return "other";
}

function parsePorcelain(buffer) {
  const fields = buffer.toString("utf8").split("\0");
  const entries = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (!field) continue;
    const status = field.slice(0, 2);
    const firstPath = field.slice(3);
    if (!firstPath) continue;
    const renameOrCopy = /[RC]/.test(status);
    let secondPath = null;
    if (renameOrCopy && fields[index + 1]) {
      secondPath = fields[++index];
    }
    // For rename/copy, porcelain -z is "XY orig\0new\0"; surface both sides.
    if (secondPath) {
      entries.push({status, path: normalizeRelativePath(firstPath), pairedPath: normalizeRelativePath(secondPath)});
      entries.push({status, path: normalizeRelativePath(secondPath), pairedPath: normalizeRelativePath(firstPath)});
    } else {
      entries.push({status, path: normalizeRelativePath(firstPath), pairedPath: null});
    }
  }
  return entries;
}

function lightIdentity(record) {
  if (!record) return null;
  return {
    status: record.status,
    type: record.type,
    mode: record.mode,
    size: record.size,
    mtimeMs: record.mtimeMs,
    ino: record.ino,
    dev: record.dev
  };
}

function recordsEqual(before, after, owned) {
  if (!before && !after) return true;
  if (!before || !after) return false;
  if (before.type !== after.type) return false;
  if (owned) {
    if (before.content_sha256 != null || after.content_sha256 != null) {
      return before.content_sha256 === after.content_sha256 && before.type === after.type;
    }
    return (
      before.mode === after.mode &&
      before.size === after.size &&
      before.mtimeMs === after.mtimeMs &&
      before.status === after.status
    );
  }
  const left = lightIdentity(before);
  const right = lightIdentity(after);
  return (
    left.status === right.status &&
    left.type === right.type &&
    left.mode === right.mode &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ino === right.ino &&
    left.dev === right.dev
  );
}

async function inspectPath(worktree, relativePath, status, owned, statsAcc) {
  const absolute = join(worktree, relativePath);
  let stats;
  try {
    stats = await lstat(absolute);
  } catch {
    return {
      path: relativePath,
      status,
      type: "missing",
      mode: null,
      size: null,
      mtimeMs: null,
      ino: null,
      dev: null,
      content_sha256: null
    };
  }

  const type = entryType(stats);
  const record = {
    path: relativePath,
    status,
    type,
    mode: stats.mode,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    ino: stats.ino,
    dev: stats.dev,
    content_sha256: null
  };

  if (!owned) return record;

  if (type === "file") {
    const content = await readFile(absolute);
    record.content_sha256 = sha256(content);
    statsAcc.hashed_files += 1;
    statsAcc.hashed_bytes += content.byteLength;
  } else if (type === "symlink") {
    const target = await readlink(absolute);
    const encoded = Buffer.from(target, "utf8");
    record.content_sha256 = sha256(encoded);
    statsAcc.hashed_files += 1;
    statsAcc.hashed_bytes += encoded.byteLength;
  }

  return record;
}

async function defaultGitStatus(worktree) {
  const {stdout} = await execFileAsync(
    "git",
    ["-C", worktree, "status", "--porcelain=v1", "-z", "--untracked-files=all"],
    {
      encoding: "buffer",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER
    }
  );
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? "");
}

async function captureSnapshot({worktree, ownedPaths, collectPorcelain, limitCode, maxPaths, maxPorcelainBytes}) {
  const porcelain = await collectPorcelain(worktree);
  const porcelainBytes = porcelain.byteLength;

  if (porcelainBytes > maxPorcelainBytes) {
    throw observerError(
      `Worktree observation porcelain exceeds maxPorcelainBytes (${porcelainBytes} > ${maxPorcelainBytes}).`,
      limitCode,
      {porcelain_bytes: porcelainBytes, max_porcelain_bytes: maxPorcelainBytes}
    );
  }

  const entries = parsePorcelain(porcelain);
  const byPath = new Map();
  for (const entry of entries) {
    // Keep the first status seen; path set is what matters for observation.
    if (!byPath.has(entry.path)) byPath.set(entry.path, entry);
  }

  if (byPath.size > maxPaths) {
    throw observerError(
      `Worktree observation path count exceeds maxPaths (${byPath.size} > ${maxPaths}).`,
      limitCode,
      {observed_paths: byPath.size, max_paths: maxPaths}
    );
  }

  const stats = {hashed_files: 0, hashed_bytes: 0, porcelain_bytes: porcelainBytes};
  const records = new Map();
  for (const [relativePath, entry] of byPath) {
    const owned = pathIsOwned(relativePath, ownedPaths);
    const record = await inspectPath(worktree, relativePath, entry.status, owned, stats);
    records.set(relativePath, record);
  }

  return {
    observed_paths: records.size,
    porcelain_bytes: porcelainBytes,
    records,
    stats,
    digest: sha256(JSON.stringify([...records.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([path, record]) => [path, lightIdentity(record), record.content_sha256])))
  };
}

function publicRecordView(record) {
  if (!record) return null;
  return {
    path: record.path,
    status: record.status,
    type: record.type,
    mode: record.mode,
    size: record.size,
    mtimeMs: record.mtimeMs,
    content_sha256: record.content_sha256
  };
}

/**
 * Create a baseline-relative worktree observer.
 * Hashes content only for owned paths; owned symlinks hash the link target without following.
 *
 * @param {{
 *   worktree: string,
 *   ownedPaths: string[],
 *   maxPaths?: number,
 *   maxPorcelainBytes?: number,
 *   collectPorcelain?: (worktree: string) => Promise<Buffer>,
 *   wait?: (milliseconds: number) => Promise<void>
 * }} options
 */
export function createWorktreeObserver({
  worktree,
  ownedPaths,
  maxPaths = DEFAULT_MAX_PATHS,
  maxPorcelainBytes = DEFAULT_MAX_PORCELAIN_BYTES,
  collectPorcelain = defaultGitStatus,
  wait = defaultWait
} = {}) {
  if (!worktree || typeof worktree !== "string") {
    throw observerError("worktree is required", "worktree_required");
  }
  const normalizedOwned = normalizeOwnedPaths(ownedPaths);
  let baseline = null;

  return {
    async captureBaseline() {
      baseline = await captureSnapshot({
        worktree,
        ownedPaths: normalizedOwned,
        collectPorcelain,
        limitCode: "worktree_baseline_too_large",
        maxPaths,
        maxPorcelainBytes
      });
      return {
        observed_paths: baseline.observed_paths,
        porcelain_bytes: baseline.porcelain_bytes,
        stats: {...baseline.stats},
        baseline_digest: baseline.digest
      };
    },

    async captureFinal() {
      if (!baseline) {
        throw observerError("captureBaseline must run before captureFinal", "baseline_required");
      }

      const finalSnap = await captureSnapshot({
        worktree,
        ownedPaths: normalizedOwned,
        collectPorcelain,
        limitCode: "observation_limit",
        maxPaths,
        maxPorcelainBytes
      });

      const pathSet = new Set([...baseline.records.keys(), ...finalSnap.records.keys()]);
      const changedPaths = [];
      const ownedChanges = [];
      const outsideOwnedChanges = [];
      const changeRecords = [];

      for (const relativePath of [...pathSet].sort()) {
        const before = baseline.records.get(relativePath) ?? null;
        const after = finalSnap.records.get(relativePath) ?? null;
        const owned = pathIsOwned(relativePath, normalizedOwned);
        if (recordsEqual(before, after, owned)) continue;

        const disposition = owned ? "owned" : "outside_owned";
        changedPaths.push(relativePath);
        if (owned) ownedChanges.push(relativePath);
        else outsideOwnedChanges.push(relativePath);
        changeRecords.push({
          path: relativePath,
          disposition,
          before: publicRecordView(before),
          after: publicRecordView(after)
        });
      }

      return {
        changed_paths: changedPaths,
        owned_changes: ownedChanges,
        outside_owned_changes: outsideOwnedChanges,
        records: changeRecords,
        baseline_digest: baseline.digest,
        final_digest: finalSnap.digest,
        stats: {
          hashed_files: finalSnap.stats.hashed_files,
          hashed_bytes: finalSnap.stats.hashed_bytes,
          porcelain_bytes: finalSnap.stats.porcelain_bytes,
          observed_paths: finalSnap.observed_paths
        }
      };
    },

    async captureStableFinal() {
      if (!baseline) {
        throw observerError("captureBaseline must run before captureStableFinal", "baseline_required");
      }
      let previous = null;
      let latest = null;
      for (let index = 0; index < MAX_STABLE_SNAPSHOTS; index += 1) {
        try {
          latest = await this.captureFinal();
        } catch (error) {
          return {
            observation: "failed",
            snapshot_count: index + 1,
            baseline_digest: baseline.digest,
            final_digest: null,
            changed_paths: [],
            owned_changes: [],
            outside_owned_changes: [],
            records: [],
            stats: {hashed_files: 0, hashed_bytes: 0, porcelain_bytes: 0, observed_paths: 0},
            observation_error_code: safeErrorCode(error?.code)
          };
        }
        if (previous?.final_digest === latest.final_digest) {
          return {...latest, observation: "stable", snapshot_count: index + 1};
        }
        previous = latest;
        if (index < MAX_STABLE_SNAPSHOTS - 1) await wait(STABLE_INTERVAL_MS);
      }
      return {
        observation: "unstable",
        snapshot_count: MAX_STABLE_SNAPSHOTS,
        baseline_digest: baseline.digest,
        final_digest: null,
        changed_paths: [],
        owned_changes: [],
        outside_owned_changes: [],
        records: [],
        stats: latest?.stats ?? {hashed_files: 0, hashed_bytes: 0, porcelain_bytes: 0, observed_paths: 0},
        observation_error_code: null
      };
    }
  };
}
