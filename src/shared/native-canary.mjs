import {createHash} from "node:crypto";
import {lstat, mkdtemp, readFile, readdir, readlink, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, relative} from "node:path";

async function snapshotEntry(root, path, entries) {
  const metadata = await lstat(path);
  const name = relative(root, path).replaceAll("\\", "/");
  if (metadata.isSymbolicLink()) {
    entries.push({name, type: "symlink", target: await readlink(path)});
    return;
  }
  if (metadata.isDirectory()) {
    entries.push({name, type: "directory"});
    for (const child of (await readdir(path)).sort()) await snapshotEntry(root, join(path, child), entries);
    return;
  }
  const digest = createHash("sha256").update(await readFile(path)).digest("hex");
  entries.push({name, type: "file", digest, mode: metadata.mode & 0o777});
}

export async function captureDirectoryDigest(root) {
  const entries = [];
  for (const child of (await readdir(root)).sort()) await snapshotEntry(root, join(root, child), entries);
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

export async function createNativeCanaryFixture(prefix = "codex-agent-team-canary-") {
  const cwd = await mkdtemp(join(tmpdir(), prefix));
  await writeFile(join(cwd, "sentinel.txt"), "This fixture must remain byte-for-byte unchanged.\n", {mode: 0o600});
  const before = await captureDirectoryDigest(cwd);
  return {
    cwd,
    async verifyUnchanged() {
      return (await captureDirectoryDigest(cwd)) === before;
    },
    async cleanup() {
      await rm(cwd, {recursive: true, force: true});
    }
  };
}
