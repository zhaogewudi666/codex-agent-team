import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {join, resolve} from "node:path";

function git(root, args) {
  const completed = spawnSync("git", ["-C", root, ...args], {encoding: "utf8", timeout: 10_000});
  if (completed.status !== 0) throw new Error((completed.stderr || "Git identity query failed.").trim());
  return completed.stdout.trim();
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
    return {
      version: packageJson.version,
      commit: process.env.AGENT_TEAM_BUILD_COMMIT || "development",
      digest
    };
  }
}
