#!/usr/bin/env node

import {access, readFile, readdir} from "node:fs/promises";
import {join, relative, resolve} from "node:path";
import process from "node:process";
import {pathToFileURL} from "node:url";

const REQUIRED_MANIFEST_FIELDS = ["name", "version", "description", "license", "skills", "mcpServers"];
const ACTIVE_ROOTS = ["src", "skills"];
const FORBIDDEN_RUNTIME_PATTERNS = [
  ["macOS user path", /\/Users\/[A-Za-z0-9._-]+\//],
  ["Windows user path", /[A-Za-z]:\\Users\\[^\\]+\\/],
  ["retired loopback", /127\.0\.0\.1:10100/],
  ["unfinished placeholder", /implementation pending|TODO\b|FIXME\b/]
];

const check = (id, ok, detail) => ({id, ok: Boolean(ok), detail});

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function fileExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function walkFiles(root) {
  const files = [];
  if (!(await fileExists(root))) return files;
  for (const entry of await readdir(root, {withFileTypes: true})) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...await walkFiles(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

function parseSkillFrontmatter(text) {
  const match = text.match(/^---\s*\n([\s\S]*?)\n---\s*\n/);
  if (!match) return null;
  const frontmatter = {};
  for (const line of match[1].split("\n")) {
    const separator = line.indexOf(":");
    if (separator > 0) frontmatter[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
  }
  return frontmatter;
}

export async function validatePlugin(root = ".") {
  const projectRoot = resolve(root);
  const checks = [];
  let manifest;

  try {
    manifest = await readJson(join(projectRoot, ".codex-plugin", "plugin.json"));
    const missing = REQUIRED_MANIFEST_FIELDS.filter((field) => !manifest[field]);
    const prompts = manifest.interface?.defaultPrompt;
    const promptValid = Array.isArray(prompts) && prompts.length > 0 && prompts.length <= 3;
    checks.push(check(
      "manifest",
      missing.length === 0 && manifest.name === "codex-agent-team" && promptValid,
      missing.length ? `Missing fields: ${missing.join(", ")}` : "Manifest fields and default prompts are valid."
    ));
  } catch (error) {
    checks.push(check("manifest", false, error.message));
  }

  try {
    const mcp = await readJson(join(projectRoot, ".mcp.json"));
    const config = mcp.mcpServers?.["codex-agent-team"];
    const valid = config?.command === "node"
      && JSON.stringify(config.args) === JSON.stringify(["./src/mcp/server.mjs"])
      && config.cwd === ".";
    checks.push(check("mcp-config", valid, valid
      ? "MCP command is plugin-relative."
      : "Expected node ./src/mcp/server.mjs with cwd '.'."));
  } catch (error) {
    checks.push(check("mcp-config", false, error.message));
  }

  const references = manifest
    ? [manifest.skills, manifest.mcpServers, "./src/mcp/server.mjs"].filter(Boolean)
    : [];
  const missingReferences = [];
  for (const reference of references) {
    if (!(await fileExists(resolve(projectRoot, reference)))) missingReferences.push(reference);
  }
  checks.push(check(
    "referenced-paths",
    references.length > 0 && missingReferences.length === 0,
    missingReferences.length ? `Missing paths: ${missingReferences.join(", ")}` : "Referenced plugin paths exist."
  ));

  try {
    const skillsRoot = join(projectRoot, "skills");
    const skillDirectories = (await readdir(skillsRoot, {withFileTypes: true})).filter((entry) => entry.isDirectory());
    const invalidSkills = [];
    for (const entry of skillDirectories) {
      const skillPath = join(skillsRoot, entry.name, "SKILL.md");
      if (!(await fileExists(skillPath))) {
        invalidSkills.push(`${entry.name}: missing SKILL.md`);
        continue;
      }
      const frontmatter = parseSkillFrontmatter(await readFile(skillPath, "utf8"));
      if (!frontmatter?.name || !frontmatter?.description) invalidSkills.push(`${entry.name}: invalid frontmatter`);
    }
    checks.push(check(
      "skills",
      skillDirectories.length > 0 && invalidSkills.length === 0,
      invalidSkills.length ? invalidSkills.join("; ") : `${skillDirectories.length} Skills have valid frontmatter.`
    ));
  } catch (error) {
    checks.push(check("skills", false, error.message));
  }

  const runtimeFiles = [join(projectRoot, ".mcp.json"), join(projectRoot, ".codex-plugin", "plugin.json")];
  for (const activeRoot of ACTIVE_ROOTS) runtimeFiles.push(...await walkFiles(join(projectRoot, activeRoot)));
  const violations = [];
  for (const path of runtimeFiles) {
    const text = await readFile(path, "utf8");
    for (const [label, pattern] of FORBIDDEN_RUNTIME_PATTERNS) {
      if (pattern.test(text)) violations.push(`${relative(projectRoot, path)}: ${label}`);
    }
  }
  checks.push(check(
    "portable-runtime",
    violations.length === 0,
    violations.length ? violations.join("; ") : "Active runtime is portable and contains no retired endpoint or placeholder."
  ));

  try {
    const packageJson = await readJson(join(projectRoot, "package.json"));
    const dependencyNames = Object.keys(packageJson.dependencies || {});
    checks.push(check(
      "minimal-runtime",
      dependencyNames.length === 0,
      dependencyNames.length ? `Unexpected runtime dependencies: ${dependencyNames.join(", ")}` : "Runtime uses the Node.js standard library only."
    ));
  } catch (error) {
    checks.push(check("minimal-runtime", false, error.message));
  }

  return {valid: checks.every((item) => item.ok), checks};
}

async function main() {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const root = args.find((argument) => !argument.startsWith("-")) || ".";
  const report = await validatePlugin(root);
  if (json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    for (const item of report.checks) process.stdout.write(`${item.ok ? "PASS" : "FAIL"} ${item.id}: ${item.detail}\n`);
  }
  if (!report.valid) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
