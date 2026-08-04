// Frozen contract: read-only operations require an absolute existing cwd; a
// worker operation additionally requires an absolute linked Git worktree,
// non-empty owned paths, and confirmWriteScope: true.

import assert from "node:assert/strict";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { FakeClaudeCli, hasFlag } from "./helpers/fake-claude-cli.mjs";
import { createProviderUnderTest, rejectsWith } from "./helpers/provider.mjs";
import { buildTaskPacket } from "./helpers/task-packet.mjs";
import { createRepositoryFixture } from "./helpers/workspace.mjs";

const setup = async (t) => {
  const workspace = await createRepositoryFixture(t);
  const cli = new FakeClaudeCli();
  const provider = await createProviderUnderTest({ cli });
  return { workspace, cli, provider };
};

const workerRequest = (packet, extra = {}) => ({
  packet,
  operation: "worker",
  confirmWriteScope: true,
  ...extra
});

test("read-only work requires an absolute existing cwd", async (t) => {
  const { workspace, cli, provider } = await setup(t);

  await rejectsWith(
    provider.spawn({ packet: buildTaskPacket({ cwd: "relative/path" }), operation: "readonly" }),
    "configuration",
    "relative cwd"
  );
  await rejectsWith(
    provider.spawn({ packet: buildTaskPacket({ cwd: workspace.missing }), operation: "readonly" }),
    "configuration",
    "non-existent cwd"
  );
  assert.deepEqual(cli.launches, [], "path validation must precede the launch");
});

test("a worker operation requires an explicitly confirmed write scope", async (t) => {
  const { workspace, cli, provider } = await setup(t);
  const packet = buildTaskPacket({
    cwd: workspace.linked,
    worktree: workspace.linked,
    operation: "worker",
    ownedPaths: ["tests/claude"]
  });

  await rejectsWith(provider.spawn({ packet, operation: "worker" }), "configuration", "missing confirmWriteScope");
  await rejectsWith(
    provider.spawn({ packet, operation: "worker", confirmWriteScope: false }),
    "configuration",
    "declined confirmWriteScope"
  );
  await rejectsWith(
    provider.spawn({ packet, operation: "worker", confirmWriteScope: "true" }),
    "configuration",
    "non-boolean confirmWriteScope"
  );
  assert.deepEqual(cli.launches, [], "unconfirmed write scope must never launch the CLI");
});

test("a worker operation requires an absolute worktree path", async (t) => {
  const { workspace, cli, provider } = await setup(t);

  const missingWorktree = buildTaskPacket({
    cwd: workspace.linked,
    worktree: null,
    operation: "worker",
    ownedPaths: ["tests/claude"]
  });
  await rejectsWith(provider.spawn(workerRequest(missingWorktree)), "configuration", "null worktree");

  const relativeWorktree = buildTaskPacket({
    cwd: workspace.linked,
    worktree: workspace.relative,
    operation: "worker",
    ownedPaths: ["tests/claude"]
  });
  await rejectsWith(provider.spawn(workerRequest(relativeWorktree)), "configuration", "relative worktree");

  const missingPath = buildTaskPacket({
    cwd: workspace.linked,
    worktree: workspace.missing,
    operation: "worker",
    ownedPaths: ["tests/claude"]
  });
  await rejectsWith(provider.spawn(workerRequest(missingPath)), "configuration", "non-existent worktree");

  assert.deepEqual(cli.launches, []);
});

test("only a linked Git worktree may be written to", async (t) => {
  const { workspace, cli, provider } = await setup(t);

  const primaryWorktree = buildTaskPacket({
    cwd: workspace.main,
    worktree: workspace.main,
    operation: "worker",
    ownedPaths: ["tests/claude"]
  });
  await rejectsWith(provider.spawn(workerRequest(primaryWorktree)), "path_boundary", "primary worktree");

  const notAWorktree = buildTaskPacket({
    cwd: workspace.plain,
    worktree: workspace.plain,
    operation: "worker",
    ownedPaths: ["tests/claude"]
  });
  await rejectsWith(provider.spawn(workerRequest(notAWorktree)), "path_boundary", "plain directory");

  assert.deepEqual(cli.launches, [], "an unlinked worktree must never launch a writing CLI");
});

test("a worker operation requires non-empty owned paths inside the worktree", async (t) => {
  const { workspace, cli, provider } = await setup(t);

  const noOwnedPaths = buildTaskPacket({
    cwd: workspace.linked,
    worktree: workspace.linked,
    operation: "worker",
    ownedPaths: []
  });
  await rejectsWith(provider.spawn(workerRequest(noOwnedPaths)), "configuration", "empty owned paths");

  for (const ownedPath of ["../outside", workspace.outside, "/etc"]) {
    const escaping = buildTaskPacket({
      cwd: workspace.linked,
      worktree: workspace.linked,
      operation: "worker",
      ownedPaths: [ownedPath]
    });
    await rejectsWith(provider.spawn(workerRequest(escaping)), "path_boundary", `escaping owned path ${ownedPath}`);
  }

  assert.deepEqual(cli.launches, []);
});

test("a worker cannot own the entire linked worktree", async (t) => {
  const { workspace, cli, provider } = await setup(t);
  for (const ownedPath of [".", workspace.linked]) {
    const packet = buildTaskPacket({
      cwd: workspace.linked,
      worktree: workspace.linked,
      operation: "worker",
      ownedPaths: [ownedPath]
    });
    await rejectsWith(provider.spawn(workerRequest(packet)), "path_boundary", `worktree-root ownership ${ownedPath}`);
  }
  assert.deepEqual(cli.launches, []);
});

test("owned paths cannot escape the linked worktree through a symbolic link", async (t) => {
  const { workspace, cli, provider } = await setup(t);
  await symlink(workspace.outside, join(workspace.linked, "escape"), "dir");
  const packet = buildTaskPacket({
    cwd: workspace.linked,
    worktree: workspace.linked,
    operation: "worker",
    ownedPaths: ["escape/file.mjs"]
  });

  await rejectsWith(provider.spawn(workerRequest(packet)), "path_boundary", "symlink owned path escape");
  assert.deepEqual(cli.launches, []);
});

test("the cwd of a worker operation must stay inside the linked worktree", async (t) => {
  const { workspace, cli, provider } = await setup(t);
  const packet = buildTaskPacket({
    cwd: workspace.outside,
    worktree: workspace.linked,
    operation: "worker",
    ownedPaths: ["tests/claude"]
  });

  await rejectsWith(provider.spawn(workerRequest(packet)), "path_boundary", "cwd outside the worktree");
  assert.deepEqual(cli.launches, []);
});

test("a confirmed linked worktree launches inside that worktree", async (t) => {
  const { workspace, cli, provider } = await setup(t);
  const packet = buildTaskPacket({
    cwd: workspace.linked,
    worktree: workspace.linked,
    operation: "worker",
    ownedPaths: ["tests/claude"]
  });

  const snapshot = await provider.spawn(workerRequest(packet));

  assert.equal(cli.launches.length, 2);
  assert.ok(hasFlag(cli.argsOf(0), "--version"));
  assert.equal(cli.lastLaunch.cwd, workspace.linked);
  assert.equal(snapshot.attestation.worktree, workspace.linked);
  assert.equal(snapshot.attestation.operation, "worker");
});
