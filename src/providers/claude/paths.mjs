// Filesystem and linked-worktree validation helpers.
//
// Write scopes are only ever granted to a linked Git worktree. A primary
// worktree, a plain directory, a submodule, or any path escaping the confirmed
// worktree is a hard path_boundary failure.

import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep, basename } from "node:path";

export async function directoryExists(path) {
  try {
    const stats = await stat(path);
    return stats.isDirectory();
  } catch {
    return false;
  }
}

/** True when `candidate` is the same path as `root` or lives beneath it. */
export function isInside(root, candidate) {
  const normalizedRoot = resolve(root);
  const normalizedCandidate = resolve(candidate);
  if (normalizedCandidate === normalizedRoot) {
    return true;
  }
  return normalizedCandidate.startsWith(normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`);
}

/** Resolves an owned path declaration against the confirmed worktree root. */
export const resolveOwnedPath = (worktree, ownedPath) =>
  isAbsolute(ownedPath) ? resolve(ownedPath) : resolve(worktree, ownedPath);

/** Resolves existing symlinks while preserving a not-yet-created path tail. */
export async function canonicalizePath(path) {
  const tail = [];
  let cursor = resolve(path);
  while (true) {
    try {
      return resolve(await realpath(cursor), ...tail.reverse());
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
      const parent = dirname(cursor);
      if (parent === cursor) {
        return resolve(path);
      }
      tail.push(basename(cursor));
      cursor = parent;
    }
  }
}

/** Worktree-relative POSIX form used when scoping tool grants. */
export function toWorktreeRelativePosix(worktree, absolutePath) {
  const relativePath = relative(resolve(worktree), resolve(absolutePath));
  if (relativePath.length === 0) {
    return "";
  }
  return relativePath.split(sep).join("/");
}

/**
 * Classifies a directory as a linked Git worktree.
 *
 * A linked worktree has a `.git` *file* pointing at an administrative
 * directory that itself contains a `gitdir` back-pointer. A primary worktree
 * has a `.git` *directory*, and a submodule has no `gitdir` back-pointer.
 *
 * @returns {Promise<{linked: boolean, reason: string}>}
 */
export async function inspectLinkedWorktree(worktree) {
  const dotGit = join(worktree, ".git");

  let stats;
  try {
    stats = await stat(dotGit);
  } catch {
    return { linked: false, reason: "not_a_git_worktree" };
  }

  if (stats.isDirectory()) {
    return { linked: false, reason: "primary_worktree" };
  }
  if (!stats.isFile()) {
    return { linked: false, reason: "not_a_git_worktree" };
  }

  let contents;
  try {
    contents = await readFile(dotGit, "utf8");
  } catch {
    return { linked: false, reason: "not_a_git_worktree" };
  }

  const match = /^gitdir:\s*(.+)$/m.exec(contents);
  if (!match) {
    return { linked: false, reason: "not_a_git_worktree" };
  }

  const pointer = match[1].trim();
  if (pointer.length === 0) {
    return { linked: false, reason: "not_a_git_worktree" };
  }

  const administrativeDirectory = isAbsolute(pointer) ? resolve(pointer) : resolve(dirname(dotGit), pointer);

  try {
    const backPointer = await stat(join(administrativeDirectory, "gitdir"));
    if (!backPointer.isFile()) {
      return { linked: false, reason: "not_a_linked_worktree" };
    }
  } catch {
    return { linked: false, reason: "not_a_linked_worktree" };
  }

  return { linked: true, reason: "linked_worktree" };
}
