import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdtemp, readFile, realpath, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";

function gitEnvironment(overrides = {}) {
  const environment = {...process.env};
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) {
    delete environment[name];
  }
  return {...environment, ...overrides};
}

function gitRaw(root, args, options = {}) {
  const completed = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    timeout: 10_000,
    env: options.env || gitEnvironment()
  });
  if (completed.status !== 0) throw new Error((completed.stderr || "Git identity query failed.").trim());
  return completed.stdout;
}

const git = (root, args, options) => gitRaw(root, args, options).trim();

function hasMaskedIndexFlags(root) {
  return gitRaw(root, ["ls-files", "-v", "-z"])
    .split("\0")
    .some((entry) => entry && (entry[0] === "S" || (entry[0] >= "a" && entry[0] <= "z")));
}

async function hashTrackedWorktree(root) {
  const scratch = await mkdtemp(join(tmpdir(), "codex-agent-team-index-"));
  try {
    const environment = gitEnvironment({GIT_INDEX_FILE: join(scratch, "index")});
    const options = {env: environment};
    git(root, ["-c", "core.sparseCheckout=false", "read-tree", "HEAD"], options);
    git(root, ["-c", "core.sparseCheckout=false", "add", "-u", "--", "."], options);
    return git(root, ["write-tree"], options);
  } finally {
    await rm(scratch, {recursive: true, force: true});
  }
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function createBuildInfo(root, {generatedAt} = {}) {
  const projectRoot = resolve(root);
  const packageJson = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"));
  const facade = await readFile(join(projectRoot, "src", "mcp", "server.mjs"));
  return {
    schema_version: 1,
    version: packageJson.version,
    source_commit: git(projectRoot, ["rev-parse", "HEAD"]),
    source_tree: git(projectRoot, ["rev-parse", "HEAD^{tree}"]),
    facade_digest: sha256(facade),
    inherited_mcp_count: 0,
    generated_at: generatedAt || git(projectRoot, ["show", "-s", "--format=%cI", "HEAD"])
  };
}

export async function loadBuildInfo(serverUrl) {
  const packageJson = JSON.parse(await readFile(new URL("../../package.json", serverUrl), "utf8"));
  const facade = await readFile(new URL("./server.mjs", serverUrl));
  const digest = sha256(facade);
  try {
    const release = JSON.parse(await readFile(new URL("../../build-info.json", serverUrl), "utf8"));
    if (release.version !== packageJson.version || release.facade_digest !== digest) {
      throw Object.assign(new Error("Release build identity does not match the active facade bytes."), {kind: "stale_activation"});
    }
    return {version: release.version, commit: release.source_commit, digest: release.facade_digest, tree: release.source_tree};
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    try {
      const projectRoot = await realpath(resolve(fileURLToPath(new URL("../..", serverUrl))));
      const gitRoot = await realpath(resolve(git(projectRoot, ["rev-parse", "--show-toplevel"])));
      if (gitRoot !== projectRoot) throw new Error("Plugin directory is not the Git checkout root.");
      if (hasMaskedIndexFlags(projectRoot)) throw new Error("Plugin checkout uses masked Git index flags.");
      const trackedChanges = git(projectRoot, ["status", "--porcelain=v1", "--untracked-files=no", "--ignore-submodules=none"]);
      if (trackedChanges) throw new Error("Plugin checkout has modified tracked files.");
      const headTree = git(projectRoot, ["rev-parse", "HEAD^{tree}"]);
      if (await hashTrackedWorktree(projectRoot) !== headTree) {
        throw new Error("Plugin checkout bytes do not match the HEAD tree.");
      }
      return {
        version: packageJson.version,
        commit: git(projectRoot, ["rev-parse", "HEAD"]),
        digest,
        tree: headTree
      };
    } catch {
      // Development copies outside Git can still expose a local, non-release identity.
    }
    return {
      version: packageJson.version,
      commit: "development",
      digest
    };
  }
}
