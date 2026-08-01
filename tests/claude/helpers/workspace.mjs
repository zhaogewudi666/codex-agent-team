// Temporary filesystem fixtures for path and linked-worktree validation.
//
// Nothing here writes outside the OS temp directory, and every fixture is
// removed by the owning test through t.after().

import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Creates a repository fixture containing:
 * - main:     a primary worktree (.git directory)
 * - linked:   a linked git worktree (.git file with a gitdir pointer)
 * - plain:    an ordinary directory that is not a git worktree
 * - missing:  a path that does not exist
 * - outside:  an existing directory outside the linked worktree
 */
export async function createRepositoryFixture(t) {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, "codex-agent-team-claude-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const main = join(root, "main");
  const worktreeAdmin = join(main, ".git", "worktrees", "claude");
  await mkdir(worktreeAdmin, { recursive: true });
  await writeFile(join(main, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");

  const linked = join(root, "worktrees", "claude");
  await mkdir(join(linked, "tests", "claude"), { recursive: true });
  await mkdir(join(linked, "src", "providers", "claude"), { recursive: true });
  await writeFile(join(linked, ".git"), `gitdir: ${join(worktreeAdmin)}\n`, "utf8");
  await writeFile(join(worktreeAdmin, "gitdir"), `${join(linked, ".git")}\n`, "utf8");
  await writeFile(join(worktreeAdmin, "commondir"), "../..\n", "utf8");
  await writeFile(join(worktreeAdmin, "HEAD"), "ref: refs/heads/claude\n", "utf8");

  const plain = join(root, "plain");
  await mkdir(plain, { recursive: true });

  const outside = join(root, "outside");
  await mkdir(outside, { recursive: true });

  return {
    root,
    main,
    linked,
    plain,
    outside,
    missing: join(root, "does-not-exist"),
    relative: "relative/worktree"
  };
}
