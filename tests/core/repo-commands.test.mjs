import assert from "node:assert/strict";
import {mkdtemp, mkdir, realpath, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";

import {
  createRepoCommandRunner,
  packageManagerExecutable,
  REPO_OPERATIONS
} from "../../src/repo-commands/index.mjs";
import {createBoundRepoMcpServer} from "../../src/repo-commands/mcp-server.mjs";

async function fixture(t, packageJson = {scripts: {test: "node --test", lint: "eslint ."}}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "repo-commands-")));
  await mkdir(join(root, ".git"));
  await writeFile(join(root, "package.json"), `${JSON.stringify(packageJson)}\n`);
  t.after(() => rm(root, {recursive: true, force: true}));
  return root;
}

const commandResult = (stdout = "", stderr = "") => ({stdout, stderr, exitCode: 0});

function fakeExecFor(root, calls) {
  return async (executable, args, options) => {
    calls.push({executable, args, options});
    if (executable === "git" && args.includes("--show-toplevel")) return commandResult(`${root}\n`);
    if (args.includes("--version")) return commandResult(`${executable} 1.2.3\n`);
    return commandResult("ok\n");
  };
}

test("repo command surface is frozen to six typed operations", () => {
  assert.deepEqual(REPO_OPERATIONS, ["repo.search", "repo.test", "repo.lint", "repo.build", "repo.diff", "repo.typecheck"]);
});

test("search uses an argv vector, fixed canonical cwd, version probe, and bounded environment", async (t) => {
  const root = await fixture(t);
  const calls = [];
  const runner = createRepoCommandRunner({execFile: fakeExecFor(root, calls), platform: "darwin", now: (() => { let value = 100; return () => value += 5; })()});
  const result = await runner.run({operation: "repo.search", cwd: root, query: "needle", globs: ["*.mjs"], max_results: 12});

  assert.equal(result.status, "completed");
  assert.equal(result.cwd, root);
  assert.equal(result.executable, "rg");
  assert.deepEqual(result.argv, ["--line-number", "--column", "--no-heading", "--color", "never", "--max-count", "12", "--glob", "*.mjs", "--", "needle", "."]);
  assert.equal(calls.at(-1).options.cwd, root);
  assert.equal(calls.at(-1).options.shell, false);
  assert.ok(result.env_names.includes("PATH"));
  assert.ok(!result.env_names.some((name) => /TOKEN|PASSWORD|SECRET|KEY/i.test(name)));
  assert.match(result.stdout.sha256, /^[0-9a-f]{64}$/);
});

test("search terminates options before an untrusted query", async (t) => {
  const root = await fixture(t);
  const calls = [];
  const runner = createRepoCommandRunner({execFile: fakeExecFor(root, calls), platform: "linux"});
  const result = await runner.run({operation: "repo.search", cwd: root, query: "--files"});

  assert.deepEqual(result.argv.slice(-3), ["--", "--files", "."]);
});

test("script operations select a repository-declared script without accepting a command string", async (t) => {
  const root = await fixture(t, {packageManager: "pnpm@10.0.0", scripts: {test: "node --test"}});
  const calls = [];
  const runner = createRepoCommandRunner({execFile: fakeExecFor(root, calls), platform: "linux"});
  const result = await runner.run({operation: "repo.test", cwd: root, args: ["--test-name-pattern", "capsule"]});

  assert.equal(result.executable, "pnpm");
  assert.deepEqual(result.argv, ["run", "test", "--", "--test-name-pattern", "capsule"]);
  await assert.rejects(
    runner.run({operation: "repo.test", cwd: root, command: "npm test && git push"}),
    (error) => error.code === "input_unknown"
  );
});

test("script operations fail explicitly when the repository does not declare the requested capability", async (t) => {
  const root = await fixture(t, {scripts: {test: "node --test"}});
  const runner = createRepoCommandRunner({execFile: fakeExecFor(root, []), platform: "linux"});
  const result = await runner.run({operation: "repo.typecheck", cwd: root});

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure.code, "script_unavailable");
  assert.equal(result.exit_code, null);
});

test("diff rejects option injection and path escapes before execution", async (t) => {
  const root = await fixture(t);
  const calls = [];
  const runner = createRepoCommandRunner({execFile: fakeExecFor(root, calls), platform: "linux"});

  await assert.rejects(
    runner.run({operation: "repo.diff", cwd: root, base_ref: "--output=/tmp/leak"}),
    (error) => error.code === "base_ref_invalid"
  );
  await assert.rejects(
    runner.run({operation: "repo.diff", cwd: root, paths: ["../outside"]}),
    (error) => error.code === "path_invalid"
  );
  assert.equal(calls.filter(({args}) => args.includes("diff")).length, 0);
});

test("diff resolves a requested ref to an exact commit before execution", async (t) => {
  const root = await fixture(t);
  const calls = [];
  const exactCommit = "0123456789abcdef0123456789abcdef01234567";
  const runner = createRepoCommandRunner({
    execFile: async (executable, args, options) => {
      calls.push({executable, args, options});
      if (executable === "git" && args.includes("--show-toplevel")) return commandResult(`${root}\n`);
      if (executable === "git" && args.includes("--verify")) return commandResult(`${exactCommit}\n`);
      if (args.includes("--version")) return commandResult(`${executable} 1.2.3\n`);
      return commandResult("diff output\n");
    },
    platform: "linux"
  });

  const result = await runner.run({operation: "repo.diff", cwd: root, base_ref: "main"});

  assert.deepEqual(calls.find(({args}) => args.includes("--verify")).args, [
    "rev-parse", "--verify", "--end-of-options", "main^{commit}"
  ]);
  assert.deepEqual(result.argv, ["-c", "core.pager=cat", "diff", "--no-ext-diff", "--no-color", exactCommit]);
});

test("diff rejects an unresolved ref before running git diff", async (t) => {
  const root = await fixture(t);
  const calls = [];
  const runner = createRepoCommandRunner({
    execFile: async (executable, args) => {
      calls.push({executable, args});
      if (executable === "git" && args.includes("--show-toplevel")) return commandResult(`${root}\n`);
      if (executable === "git" && args.includes("--verify")) return {stdout: "", stderr: "bad revision", exitCode: 128};
      return commandResult("unexpected\n");
    },
    platform: "linux"
  });

  await assert.rejects(
    runner.run({operation: "repo.diff", cwd: root, base_ref: "missing-ref"}),
    (error) => error.code === "base_ref_unresolved"
  );
  assert.equal(calls.filter(({args}) => args.includes("diff")).length, 0);
});

test("cwd must be the canonical repository root", async (t) => {
  const root = await fixture(t);
  const child = join(root, "src");
  await mkdir(child);
  const runner = createRepoCommandRunner({execFile: fakeExecFor(root, []), platform: "linux"});
  await assert.rejects(
    runner.run({operation: "repo.search", cwd: child, query: "x"}),
    (error) => error.code === "cwd_not_repository_root"
  );
});

test("package manager executable is cross-platform without shell assumptions", () => {
  assert.equal(packageManagerExecutable("npm", "win32"), "npm.cmd");
  assert.equal(packageManagerExecutable("pnpm", "win32"), "pnpm.cmd");
  assert.equal(packageManagerExecutable("yarn", "win32"), "yarn.cmd");
  assert.equal(packageManagerExecutable("bun", "win32"), "bun.exe");
  assert.equal(packageManagerExecutable("npm", "darwin"), "npm");
});

test("worker repo MCP binds every tool call to the packet repository root", async () => {
  const calls = [];
  const server = createBoundRepoMcpServer({
    cwd: "/repo/root",
    allowedTools: ["search", "test", "lint", "build", "diff", "typecheck"],
    runner: {run: async (request) => {
      calls.push(request);
      return {operation: request.operation, status: "completed"};
    }}
  });
  const listed = await server.handle({jsonrpc: "2.0", id: 1, method: "tools/list", params: {}});
  assert.deepEqual(listed.result.tools.map(({name}) => name), ["search", "test", "lint", "build", "diff", "typecheck"]);
  assert.ok(listed.result.tools.every(({inputSchema}) => !Object.hasOwn(inputSchema.properties, "cwd")));

  const called = await server.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {name: "search", arguments: {query: "needle"}}
  });
  assert.equal(JSON.parse(called.result.content[0].text).status, "completed");
  assert.deepEqual(calls, [{operation: "repo.search", cwd: "/repo/root", query: "needle"}]);
});

test("read-only repo MCP lists and accepts only search and diff", async () => {
  const calls = [];
  const server = createBoundRepoMcpServer({
    cwd: "/repo/root",
    runner: {run: async (request) => {
      calls.push(request);
      return {operation: request.operation, status: "completed"};
    }}
  });

  const listed = await server.handle({jsonrpc: "2.0", id: 1, method: "tools/list", params: {}});
  assert.deepEqual(listed.result.tools.map(({name}) => name), ["search", "diff"]);
  const denied = await server.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {name: "test", arguments: {}}
  });
  assert.equal(denied.result.isError, true);
  assert.equal(calls.length, 0);
});
