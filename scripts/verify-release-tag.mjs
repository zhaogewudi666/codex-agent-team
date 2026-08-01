#!/usr/bin/env node

import {readFile} from "node:fs/promises";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

export async function verifyReleaseTag(tag) {
  const [packageJson, manifest] = await Promise.all([
    readFile(join(root, "package.json"), "utf8").then(JSON.parse),
    readFile(join(root, ".codex-plugin", "plugin.json"), "utf8").then(JSON.parse)
  ]);
  if (packageJson.version !== manifest.version) throw new Error("package.json and plugin.json versions differ.");
  if (tag !== `v${packageJson.version}`) throw new Error(`Release tag must be v${packageJson.version}, received ${tag || "<empty>"}.`);
  return {tag, version: packageJson.version};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const report = await verifyReleaseTag(process.argv[2]);
  process.stdout.write(`${JSON.stringify(report)}\n`);
}
