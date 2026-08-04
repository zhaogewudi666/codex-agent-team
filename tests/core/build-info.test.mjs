import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdir, mkdtemp, rm, stat, utimes, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {fileURLToPath, pathToFileURL} from "node:url";

import {createBuildInfo, loadBuildInfo} from "../../src/shared/build-info.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const git = (cwd, args) => execFileSync("git", ["-C", cwd, ...args], {encoding: "utf8"}).trim();

async function createCheckout(t) {
  const checkout = await mkdtemp(join(tmpdir(), "codex-agent-team-build-info-"));
  t.after(() => rm(checkout, {recursive: true, force: true}));
  await mkdir(join(checkout, "src", "mcp"), {recursive: true});
  await writeFile(join(checkout, "package.json"), `${JSON.stringify({version: "9.8.7"})}\n`);
  await writeFile(join(checkout, "src", "mcp", "server.mjs"), "export const marker = true;\n");
  await writeFile(join(checkout, "src", "worker.mjs"), "export const worker = true;\n");
  git(checkout, ["init", "--quiet"]);
  git(checkout, ["add", "."]);
  git(checkout, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "fixture"]);
  return {checkout, serverUrl: pathToFileURL(join(checkout, "src", "mcp", "server.mjs"))};
}

test("release build info binds version, commit, tree, and facade bytes", async () => {
  const info = await createBuildInfo(root, {generatedAt: "2026-08-01T00:00:00.000Z"});
  assert.equal(info.schema_version, 1);
  assert.equal(info.version, "0.3.1");
  assert.match(info.source_commit, /^[0-9a-f]{40,64}$/);
  assert.match(info.source_tree, /^[0-9a-f]{40,64}$/);
  assert.match(info.facade_digest, /^[0-9a-f]{64}$/);
  assert.equal(info.inherited_mcp_count, 0);
  assert.equal(info.generated_at, "2026-08-01T00:00:00.000Z");
});

test("marketplace checkout identity binds a clean Git root without a release sidecar", async (t) => {
  const {checkout, serverUrl} = await createCheckout(t);
  const identity = await loadBuildInfo(serverUrl);

  assert.equal(identity.version, "9.8.7");
  assert.equal(identity.commit, git(checkout, ["rev-parse", "HEAD"]));
  assert.equal(identity.tree, git(checkout, ["rev-parse", "HEAD^{tree}"]));
  assert.match(identity.digest, /^[0-9a-f]{64}$/);
});

test("dirty tracked bytes cannot claim the checkout HEAD identity", async (t) => {
  const {checkout, serverUrl} = await createCheckout(t);
  const head = git(checkout, ["rev-parse", "HEAD"]);
  const previousCommit = process.env.AGENT_TEAM_BUILD_COMMIT;
  process.env.AGENT_TEAM_BUILD_COMMIT = head;
  t.after(() => {
    if (previousCommit === undefined) delete process.env.AGENT_TEAM_BUILD_COMMIT;
    else process.env.AGENT_TEAM_BUILD_COMMIT = previousCommit;
  });
  await writeFile(join(checkout, "src", "worker.mjs"), "export const worker = false;\n");

  const identity = await loadBuildInfo(serverUrl);

  assert.notEqual(identity.commit, head);
  assert.equal(identity.tree, undefined);
});

test("tracked bytes hidden by the Git stat cache cannot claim the checkout HEAD identity", async (t) => {
  const {checkout, serverUrl} = await createCheckout(t);
  const head = git(checkout, ["rev-parse", "HEAD"]);
  const workerPath = join(checkout, "src", "worker.mjs");
  const originalStat = await stat(workerPath, {bigint: true});
  const indexMtime = git(checkout, ["ls-files", "--debug", "src/worker.mjs"]).match(/mtime: (\d+):(\d+)/);
  assert.ok(indexMtime);
  const futureIndexTime = new Date(Date.now() + 10_000);
  await utimes(join(checkout, ".git", "index"), futureIndexTime, futureIndexTime);
  git(checkout, ["config", "core.trustctime", "false"]);
  git(checkout, ["config", "core.checkStat", "minimal"]);
  await writeFile(workerPath, "export const worker = null;\n");
  await utimes(workerPath, Number(originalStat.atimeNs) / 1e9, Number(indexMtime[1]) + Number(indexMtime[2]) / 1e9);
  assert.equal(git(checkout, ["status", "--porcelain=v1", "--untracked-files=no"]), "");

  const identity = await loadBuildInfo(serverUrl);

  assert.notEqual(identity.commit, head);
  assert.equal(identity.tree, undefined);
});

for (const indexFlag of ["--assume-unchanged", "--skip-worktree"]) {
  test(`tracked bytes hidden by ${indexFlag} cannot claim the checkout HEAD identity`, async (t) => {
    const {checkout, serverUrl} = await createCheckout(t);
    const head = git(checkout, ["rev-parse", "HEAD"]);
    git(checkout, ["update-index", indexFlag, "src/worker.mjs"]);
    await writeFile(join(checkout, "src", "worker.mjs"), "export const worker = false;\n");
    assert.equal(git(checkout, ["status", "--porcelain=v1", "--untracked-files=no"]), "");

    const identity = await loadBuildInfo(serverUrl);

    assert.notEqual(identity.commit, head);
    assert.equal(identity.tree, undefined);
  });
}

test("a plugin nested under an unrelated Git parent cannot claim the parent identity", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "codex-agent-team-parent-"));
  t.after(() => rm(parent, {recursive: true, force: true}));
  await writeFile(join(parent, "README.md"), "parent\n");
  git(parent, ["init", "--quiet"]);
  git(parent, ["add", "README.md"]);
  git(parent, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "parent"]);
  const parentHead = git(parent, ["rev-parse", "HEAD"]);
  const plugin = join(parent, "nested-plugin");
  await mkdir(join(plugin, "src", "mcp"), {recursive: true});
  await writeFile(join(plugin, "package.json"), `${JSON.stringify({version: "9.8.7"})}\n`);
  const serverPath = join(plugin, "src", "mcp", "server.mjs");
  await writeFile(serverPath, "export const marker = true;\n");

  const identity = await loadBuildInfo(pathToFileURL(serverPath));

  assert.notEqual(identity.commit, parentHead);
  assert.equal(identity.tree, undefined);
});
