#!/usr/bin/env node

import {spawn} from "node:child_process";
import {access, readFile, readdir, realpath} from "node:fs/promises";
import {join, relative, resolve} from "node:path";
import process from "node:process";
import {pathToFileURL} from "node:url";

const REQUIRED_MANIFEST_FIELDS = ["name", "version", "description", "license", "skills", "mcpServers"];
const ACTIVE_ROOTS = ["src", "skills"];
const EXCLUDED_PUBLISHABLE_DIRECTORIES = new Set([".git", "dist", "node_modules"]);
const FORBIDDEN_RUNTIME_PATTERNS = [
  ["macOS user path", /\/Users\/[A-Za-z0-9._-]+\//],
  ["Windows user path", /[A-Za-z]:\\Users\\[^\\]+\\/],
  ["retired loopback", /127\.0\.0\.1:10100/],
  ["unfinished placeholder", /implementation pending|TODO\b|FIXME\b/]
];
const FORBIDDEN_PUBLISHABLE_PATTERNS = [
  ["macOS user path", /\/Users\/[A-Za-z0-9._-]+\//],
  ["Linux user path", /\/home\/[A-Za-z0-9._-]+\//],
  ["Windows user path", /[A-Za-z]:[\\/]Users[\\/][^\\/\s]+[\\/]/],
  ["UNC user path", /(?:\\\\|\/\/)[^\\/\s]+[\\/](?:Users|Documents and Settings)[\\/][^\\/\s]+[\\/]/],
  ["credential-shaped token", /\b(?:sk|xai)-[A-Za-z0-9._-]{16,}\b|\b(?:ghp|github_pat)_[A-Za-z0-9_]{16,}\b/],
  ["private key", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/]
];
const ALLOWED_RETIRED_REFERENCE_FILES = new Set([
  "AGENTS.md",
  "README.md",
  "README.en.md",
  "docs/research/herdr-first-party-research-2026-08-10.md",
  "scripts/validate-plugin.mjs",
  "tests/claude/README.md",
  "tests/claude/health.test.mjs",
  "tests/claude/spawn-invocation.test.mjs"
]);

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

async function walkFiles(root, {excludeDirectories = new Set()} = {}) {
  const files = [];
  if (!(await fileExists(root))) return files;
  for (const entry of await readdir(root, {withFileTypes: true})) {
    if (excludeDirectories.has(entry.name)) continue;
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...await walkFiles(path, {excludeDirectories}));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

function isAllowedFixture(relativePath, line) {
  if (!relativePath.startsWith("tests/")) return false;
  return [
    ["", "Users", "example", ""].join("/"),
    ["", "home", "user", ""].join("/"),
    ["sk", "ant", "api03", "TEST", "SECRET", "VALUE"].join("-")
  ]
    .some((sentinel) => line.includes(sentinel));
}

async function runGit(projectRoot, args, input = "") {
  return new Promise((resolveResult) => {
    const child = spawn("git", ["-C", projectRoot, ...args], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true
    });
    const chunks = [];
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolveResult(result);
    };

    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.on("error", () => finish(null));
    child.on("close", (code) => finish({code, stdout: Buffer.concat(chunks)}));
    child.stdin.on("error", () => finish(null));
    child.stdin.end(input);
  });
}

async function findIgnoredLocalState(projectRoot, files) {
  const candidates = files
    .map((path) => relative(projectRoot, path).replaceAll("\\", "/"))
    .filter((path) => path.startsWith(".superpowers/"));
  if (candidates.length === 0) return new Set();

  const rootResult = await runGit(projectRoot, ["rev-parse", "--show-toplevel"]);
  if (rootResult?.code !== 0) return new Set();
  const gitRoot = resolve(rootResult.stdout.toString("utf8").trim());
  let exactRoot;
  try {
    exactRoot = await Promise.all([realpath(gitRoot), realpath(projectRoot)]);
  } catch {
    return new Set();
  }
  if (exactRoot[0] !== exactRoot[1]) return new Set();

  const ignoredResult = await runGit(
    projectRoot,
    ["check-ignore", "--stdin", "-z"],
    `${candidates.join("\0")}\0`
  );
  if (ignoredResult?.code !== 0) return new Set();
  const ignored = ignoredResult.stdout
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((path) => path.replaceAll("\\", "/"));
  return new Set(ignored);
}

async function readPublishableFiles(projectRoot) {
  const files = await walkFiles(projectRoot, {excludeDirectories: EXCLUDED_PUBLISHABLE_DIRECTORIES});
  const ignoredLocalState = await findIgnoredLocalState(projectRoot, files);
  const readable = [];
  for (const path of files) {
    const relativePath = relative(projectRoot, path).replaceAll("\\", "/");
    if (ignoredLocalState.has(relativePath)) continue;
    const bytes = await readFile(path);
    if (!bytes.includes(0)) readable.push({path, text: bytes.toString("utf8")});
  }
  return readable;
}

export async function scanPublishableContent(root = ".") {
  const projectRoot = resolve(root);
  const files = await readPublishableFiles(projectRoot);
  const violations = [];
  const retiredRoutes = [];
  for (const {path, text} of files) {
    const relativePath = relative(projectRoot, path).replaceAll("\\", "/");
    if (/\b(?:opencode|opencodex)\b/i.test(text) && !ALLOWED_RETIRED_REFERENCE_FILES.has(relativePath)) {
      retiredRoutes.push(relativePath);
    }
    for (const [index, line] of text.split("\n").entries()) {
      for (const [label, pattern] of FORBIDDEN_PUBLISHABLE_PATTERNS) {
        if (pattern.test(line) && !isAllowedFixture(relativePath, line)) {
          violations.push(`${relativePath}:${index + 1}: ${label}`);
        }
      }
    }
  }
  return {
    ok: violations.length === 0,
    detail: violations.length
      ? violations.join("; ")
      : "Publishable files contain no machine-specific user paths or credential-shaped values.",
    retiredRoutes
  };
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
    const marketplace = await readJson(join(projectRoot, ".agents", "plugins", "marketplace.json"));
    const entry = marketplace.plugins?.find((plugin) => plugin.name === "codex-agent-team");
    const valid = marketplace.name === "codex-agent-team"
      && entry?.source?.source === "local"
      && entry?.source?.path === "./"
      && entry?.policy?.installation === "AVAILABLE"
      && entry?.policy?.authentication === "ON_USE";
    checks.push(check(
      "marketplace",
      valid,
      valid ? "Repository root is a directly installable Git marketplace." : "Marketplace entry must bind codex-agent-team to the repository root."
    ));
  } catch (error) {
    checks.push(check("marketplace", false, error.message));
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

  const publishableScan = await scanPublishableContent(projectRoot);
  checks.push(check("publishable-content", publishableScan.ok, publishableScan.detail));

  const retiredRoutes = publishableScan.retiredRoutes;
  checks.push(check(
    "retired-routes",
    retiredRoutes.length === 0,
    retiredRoutes.length ? `Unexpected retired route references remain: ${retiredRoutes.join(", ")}` : "Publishable files contain no unapproved retired route references."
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
