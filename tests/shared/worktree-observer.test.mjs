import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtemp, mkdir, readFile, rm, stat, symlink, utimes, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";

import {createWorktreeObserver} from "../../src/shared/worktree-observer.mjs";

async function gitWorkspace(t) {
  const root = await mkdtemp(join(tmpdir(), "agent-team-observer-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  execFileSync("git", ["init", "--quiet", root]);
  await mkdir(join(root, "owned"), {recursive: true});
  await mkdir(join(root, "foreign"), {recursive: true});
  return root;
}

test("observer reports only changes relative to its baseline", async (t) => {
  const root = await gitWorkspace(t);
  const owned = join(root, "owned", "predirty.txt");
  await writeFile(owned, "one");

  const observer = createWorktreeObserver({worktree: root, ownedPaths: ["owned"]});
  const baseline = await observer.captureBaseline();
  const unchanged = await observer.captureFinal();

  assert.equal(baseline.observed_paths, 1);
  assert.deepEqual(unchanged.changed_paths, []);

  const originalTimes = await stat(owned);
  await writeFile(owned, "two");
  await utimes(owned, originalTimes.atime, originalTimes.mtime);

  const changed = await observer.captureFinal();
  assert.deepEqual(changed.changed_paths, ["owned/predirty.txt"]);
  assert.deepEqual(changed.owned_changes, ["owned/predirty.txt"]);
  assert.deepEqual(changed.outside_owned_changes, []);
  assert.equal(changed.records[0].disposition, "owned");
  assert.ok(changed.stats.hashed_files >= 1);
  assert.ok(changed.stats.hashed_bytes >= 3);
});

test("observer classifies newly changed paths outside ownership", async (t) => {
  const root = await gitWorkspace(t);
  const observer = createWorktreeObserver({worktree: root, ownedPaths: ["owned"]});
  await observer.captureBaseline();

  await writeFile(join(root, "owned", "inside.txt"), "inside");
  await writeFile(join(root, "foreign", "outside.txt"), "outside");
  const result = await observer.captureFinal();

  assert.deepEqual(result.changed_paths, ["foreign/outside.txt", "owned/inside.txt"]);
  assert.deepEqual(result.owned_changes, ["owned/inside.txt"]);
  assert.deepEqual(result.outside_owned_changes, ["foreign/outside.txt"]);
  assert.deepEqual(result.records.map(({path, disposition}) => [path, disposition]), [
    ["foreign/outside.txt", "outside_owned"],
    ["owned/inside.txt", "owned"]
  ]);
});

test("observer fingerprints symlinks without following them", async (t) => {
  const root = await gitWorkspace(t);
  const firstTarget = join(root, "foreign", "first.txt");
  const secondTarget = join(root, "foreign", "second.txt");
  await writeFile(firstTarget, "first");
  await writeFile(secondTarget, "second");
  await symlink(firstTarget, join(root, "owned", "link"));

  const observer = createWorktreeObserver({worktree: root, ownedPaths: ["owned"]});
  await observer.captureBaseline();
  await rm(join(root, "owned", "link"));
  await symlink(secondTarget, join(root, "owned", "link"));

  const result = await observer.captureFinal();
  assert.deepEqual(result.changed_paths, ["owned/link"]);
  assert.equal(result.records[0].after.type, "symlink");
  assert.notEqual(result.records[0].before.content_sha256, result.records[0].after.content_sha256);
  assert.equal(await readFile(secondTarget, "utf8"), "second");
});

test("observer rejects an oversized baseline before provider launch", async (t) => {
  const root = await gitWorkspace(t);
  await writeFile(join(root, "owned", "one.txt"), "one");
  await writeFile(join(root, "owned", "two.txt"), "two");

  const observer = createWorktreeObserver({worktree: root, ownedPaths: ["owned"], maxPaths: 1});
  await assert.rejects(
    observer.captureBaseline(),
    (error) => error.code === "worktree_baseline_too_large" && error.kind === "configuration"
  );
});

test("observer fails closed when the final observation exceeds its path cap", async (t) => {
  const root = await gitWorkspace(t);
  const observer = createWorktreeObserver({worktree: root, ownedPaths: ["owned"], maxPaths: 1});
  await observer.captureBaseline();
  await writeFile(join(root, "owned", "one.txt"), "one");
  await writeFile(join(root, "owned", "two.txt"), "two");

  await assert.rejects(
    observer.captureFinal(),
    (error) => error.code === "observation_limit" && error.kind === "configuration"
  );
});
