#!/usr/bin/env node

import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdtemp, mkdir, readFile, rm, utimes, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename, dirname, join, resolve} from "node:path";
import process from "node:process";
import {fileURLToPath} from "node:url";

import {createBuildInfo} from "../src/shared/build-info.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function execute(command, args, cwd = root) {
  const completed = spawnSync(command, args, {cwd, encoding: "utf8", timeout: 60_000});
  if (completed.status !== 0) throw new Error((completed.stderr || completed.stdout || `${command} failed`).trim());
  return completed.stdout.trim();
}

export async function buildRelease(outputRoot = join(root, "dist")) {
  const status = execute("git", ["status", "--porcelain=v1"]);
  if (status) throw new Error("Release packaging requires a clean Git worktree.");
  const info = await createBuildInfo(root);
  const dist = resolve(outputRoot);
  await rm(dist, {recursive: true, force: true});
  await mkdir(dist, {recursive: true});
  const staging = await mkdtemp(join(tmpdir(), "codex-agent-team-release-"));
  try {
    const prefix = `codex-agent-team-${info.version}`;
    const archive = join(dist, `${prefix}.zip`);
    const externalBuildInfo = join(dist, "build-info.json");
    const buildInfoBytes = `${JSON.stringify(info, null, 2)}\n`;
    await writeFile(externalBuildInfo, buildInfoBytes, "utf8");
    execute("git", ["archive", "--format=zip", `--prefix=${prefix}/`, "-o", archive, info.source_commit]);
    const identityDir = join(staging, prefix);
    await mkdir(identityDir, {recursive: true});
    const stagedBuildInfo = join(identityDir, "build-info.json");
    await writeFile(stagedBuildInfo, buildInfoBytes, {encoding: "utf8", mode: 0o644});
    const releaseTime = new Date(info.generated_at);
    await utimes(stagedBuildInfo, releaseTime, releaseTime);
    execute("zip", ["-X", "-q", "-g", archive, `${prefix}/build-info.json`], staging);
    const archiveChecksum = createHash("sha256").update(await readFile(archive)).digest("hex");
    const buildInfoChecksum = createHash("sha256").update(await readFile(externalBuildInfo)).digest("hex");
    const checksumFile = join(dist, "SHA256SUMS");
    await writeFile(checksumFile, `${archiveChecksum}  ${basename(archive)}\n${buildInfoChecksum}  build-info.json\n`, "utf8");
    return {archive, checksum: archiveChecksum, checksum_file: checksumFile, build_info: info};
  } finally {
    await rm(staging, {recursive: true, force: true});
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const report = await buildRelease();
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}
