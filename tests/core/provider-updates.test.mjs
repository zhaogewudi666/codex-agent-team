import assert from "node:assert/strict";
import {chmod, mkdtemp, realpath, symlink, unlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";

import {
  createProviderGate,
  createUpdateCoordinator
} from "../../src/updates/coordinator.mjs";
import {
  createProviderRegistry,
  publicProviderIdentity
} from "../../src/updates/provider-registry.mjs";
import {createMemoryActivationStore} from "../../src/updates/activation-store.mjs";

async function executable(directory, name, contents = "provider-binary") {
  const path = join(directory, name);
  await writeFile(path, contents);
  await chmod(path, 0o755);
  return path;
}

function registryFor(definition, runs = []) {
  return createProviderRegistry({
    providers: {claude: definition},
    runProcess: async (command, args, options) => {
      runs.push({command, args, options});
      return args[0] === "--version"
        ? {stdout: "1.2.3\n", stderr: "", exitCode: 0}
        : {stdout: "usage: provider [--safe]\n", stderr: "", exitCode: 0};
    }
  });
}

test("provider registry proves exact executable identity without shell lookup", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-team-identity-"));
  const exactPath = await executable(directory, "claude", "first");
  const aliasPath = join(directory, "claude-alias");
  await symlink(exactPath, aliasPath);
  const runs = [];
  const registry = registryFor({
    executablePath: aliasPath,
    pathCandidates: [exactPath, aliasPath],
    versionArgs: ["--version"],
    helpArgs: ["--help"],
    installMethod: "managed"
  }, runs);

  const identity = await registry.inspect("claude");
  assert.equal(identity.executable_path, aliasPath);
  assert.equal(identity.real_path, await realpath(exactPath));
  assert.equal(identity.version, "1.2.3");
  assert.equal(identity.install_method, "managed");
  assert.equal(identity.shadow_status, "none");
  assert.match(identity.executable_sha256, /^[a-f0-9]{64}$/);
  assert.match(identity.help_sha256, /^[a-f0-9]{64}$/);
  assert.match(identity.path_candidates_sha256, /^[a-f0-9]{64}$/);
  assert.match(identity.identity_digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(runs.map(({command, args}) => ({command, args})), [
    {command: await realpath(exactPath), args: ["--version"]},
    {command: await realpath(exactPath), args: ["--help"]}
  ]);
  assert.ok(runs.every(({options}) => options.shell === false));
  assert.deepEqual(Object.keys(publicProviderIdentity(identity)).sort(), [
    "identity_digest", "provider", "version"
  ]);
});

test("provider registry detects PATH shadows and stable-read identity drift", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-team-shadow-"));
  const exactPath = await executable(directory, "claude", "first");
  const shadowPath = await executable(directory, "shadow-claude", "second");
  const registry = registryFor({
    executablePath: exactPath,
    pathCandidates: [shadowPath, exactPath],
    installMethod: "managed"
  });
  assert.equal((await registry.inspect("claude")).shadow_status, "shadowed");

  let statCount = 0;
  const drifting = createProviderRegistry({
    providers: {claude: {executablePath: exactPath, pathCandidates: [exactPath]}},
    fs: {
      realpath: async () => exactPath,
      readFile: async () => Buffer.from("first"),
      stat: async () => ({
        isFile: () => true,
        mode: 0o755,
        size: 5,
        mtimeMs: statCount++ === 0 ? 1 : 2,
        ino: 7
      })
    },
    runProcess: async () => ({stdout: "1.2.3", stderr: "", exitCode: 0})
  });
  await assert.rejects(drifting.inspect("claude"), {code: "identity_drift"});
});

test("provider registry rejects a symlink retargeted between read and probes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-team-symlink-race-"));
  const first = await executable(directory, "claude-v1", "first");
  const second = await executable(directory, "claude-v2", "second");
  const alias = join(directory, "claude");
  await symlink(first, alias);
  let retargeted = false;
  const registry = createProviderRegistry({
    providers: {claude: {executablePath: alias, pathCandidates: [alias]}},
    runProcess: async (command, args) => {
      assert.equal(command, await realpath(first));
      if (!retargeted) {
        retargeted = true;
        await unlink(alias);
        await symlink(second, alias);
      }
      return {stdout: args[0] === "--version" ? "1.0.0" : "help", stderr: "", exitCode: 0};
    }
  });
  await assert.rejects(registry.inspect("claude"), {code: "identity_drift"});
});

test("prepare is invocation-deduplicated, provider-isolated, and never executes updates", async () => {
  const calls = [];
  const identities = {
    claude: {provider: "claude", version: "1", identity_digest: "a".repeat(64)},
    grok: {provider: "grok", version: "2", identity_digest: "b".repeat(64)}
  };
  const coordinator = createUpdateCoordinator({
    registry: {inspect: async (provider) => identities[provider]},
    store: createMemoryActivationStore(),
    checkUpdate: async ({provider}) => {
      calls.push(provider);
      if (provider === "grok") throw new Error("token=secret diagnostic");
      return {status: "update_ready", candidateVersion: "1.1", candidateIdentityDigest: "c".repeat(64)};
    },
    executor: () => assert.fail("check-only coordinator must not execute updates")
  });

  const left = coordinator.prepare({invocationId: "same", providers: ["claude", "grok"]});
  const right = coordinator.prepare({invocationId: "same", providers: ["grok", "claude"]});
  assert.equal(left, right);
  const result = await left;
  assert.deepEqual(calls.sort(), ["claude", "grok"]);
  assert.equal(result.claude.status, "update_ready");
  assert.equal(result.grok.status, "check_failed");
  assert.equal(result.grok.failure_class, "provider_check_failed");
  assert.equal(JSON.stringify(result).includes("secret"), false);
  assert.equal("apply" in coordinator, false);
  assert.equal("activate" in coordinator, false);
  assert.equal("simulateUpdate" in coordinator, false);
  assert.throws(() => createUpdateCoordinator({
    registry: {inspect: async () => identities.claude},
    store: createMemoryActivationStore(),
    checkUpdate: async () => ({status: "current"}),
    simulation: {}
  }), {code: "activation_disabled"});
});

test("a check-only probe is bounded and leaves no update lease", async () => {
  const coordinator = createUpdateCoordinator({
    registry: {inspect: async () => ({provider: "claude", version: "1", identity_digest: "a".repeat(64)})},
    store: createMemoryActivationStore(),
    checkTimeoutMs: 5,
    checkUpdate: async () => new Promise(() => {})
  });
  const state = (await coordinator.prepare({invocationId: "timeout", providers: ["claude"]})).claude;
  assert.equal(state.status, "check_failed");
  assert.equal(state.failure_class, "provider_check_failed");
  assert.equal(coordinator.activeLeaseCount("claude"), 0);
});

test("invocation dedupe is bounded and evicts old completed invocations", async () => {
  let checks = 0;
  const coordinator = createUpdateCoordinator({
    registry: {inspect: async () => ({provider: "claude", version: "1", identity_digest: "a".repeat(64)})},
    store: createMemoryActivationStore(),
    maxInvocationCache: 2,
    checkUpdate: async () => { checks += 1; return {status: "current"}; }
  });
  await coordinator.prepare({invocationId: "one", providers: ["claude"]});
  await coordinator.prepare({invocationId: "two", providers: ["claude"]});
  await coordinator.prepare({invocationId: "three", providers: ["claude"]});
  await coordinator.prepare({invocationId: "one", providers: ["claude"]});
  assert.equal(checks, 4);
});

test("bounded invocation cache never evicts an in-flight dedupe record", async () => {
  const resolvers = new Map();
  const coordinator = createUpdateCoordinator({
    registry: {inspect: async (provider) => ({provider, version: "1", identity_digest: "a".repeat(64)})},
    store: createMemoryActivationStore(),
    maxInvocationCache: 2,
    checkUpdate: async ({provider}) => {
      if (provider === "provider-c") return {status: "current"};
      return new Promise((resolve) => resolvers.set(provider, resolve));
    }
  });
  const first = coordinator.prepare({invocationId: "one", providers: ["provider-a"]});
  const second = coordinator.prepare({invocationId: "two", providers: ["provider-b"]});
  await new Promise((resolve) => setImmediate(resolve));
  try {
    await assert.rejects(
      coordinator.prepare({invocationId: "three", providers: ["provider-c"]}),
      {code: "invocation_cache_busy"}
    );
    assert.equal(coordinator.prepare({invocationId: "one", providers: ["provider-a"]}), first);
  } finally {
    resolvers.get("provider-a")?.({status: "current"});
    resolvers.get("provider-b")?.({status: "current"});
  }
  await Promise.all([first, second]);
  assert.equal((await coordinator.prepare({invocationId: "three", providers: ["provider-c"]}))["provider-c"].status, "current");
});

test("session, probe, and update leases are mutually exclusive and terminal sessions stay leased", async () => {
  const identity = {provider: "claude", version: "1", identity_digest: "a".repeat(64)};
  const coordinator = createUpdateCoordinator({
    registry: {inspect: async () => identity},
    store: createMemoryActivationStore(),
    checkUpdate: async () => ({status: "current"})
  });
  const calls = [];
  const provider = {
    spawn: async () => ({sessionId: "s1"}),
    poll: async () => ({sessionId: "s1", status: "completed"}),
    send: async () => ({sessionId: "s1"}),
    cancel: async () => ({sessionId: "s1", status: "cancelled"}),
    close: async (request) => calls.push(["close", request ?? null]),
    health: async () => ({healthy: true})
  };
  const gate = createProviderGate({providerName: "claude", provider, coordinator});

  await gate.spawn({task: "safe"});
  await gate.poll({sessionId: "s1"});
  const blocked = await coordinator.prepare({invocationId: "blocked", providers: ["claude"]});
  assert.equal(blocked.claude.status, "adapter_update_required");
  assert.equal(blocked.claude.failure_class, "provider_busy");
  await assert.rejects(gate.health({native: true}), {code: "provider_busy"});
  await gate.close({sessionId: "s1"});
  assert.equal((await coordinator.prepare({invocationId: "open", providers: ["claude"]})).claude.status, "current");

  const releaseProbe = coordinator.acquireLease("claude", "probe");
  await assert.rejects(gate.spawn({task: "blocked"}), {code: "provider_busy"});
  releaseProbe();
  await gate.close();
  assert.deepEqual(calls, [["close", {sessionId: "s1"}], ["close", null]]);
});

test("every provider process spawn revalidates identity and rejects drift", async () => {
  let inspections = 0;
  let spawns = 0;
  const coordinator = createUpdateCoordinator({
    registry: {
      inspect: async () => ({
        provider: "claude",
        version: "1",
        identity_digest: (inspections++ === 0 ? "a" : "b").repeat(64)
      })
    },
    store: createMemoryActivationStore(),
    checkUpdate: async () => ({status: "current"})
  });
  await coordinator.prepare({invocationId: "baseline", providers: ["claude"]});
  const gate = createProviderGate({
    providerName: "claude",
    coordinator,
    provider: {spawn: async () => { spawns += 1; return {sessionId: "s1"}; }}
  });
  await assert.rejects(gate.spawn({}), {code: "identity_drift"});
  assert.equal(spawns, 0);
});

test("a provider-native background identity change is gated before spawn", async () => {
  const store = createMemoryActivationStore();
  await store.compareAndSwap("claude", 0, {
    provider: "claude",
    status: "current",
    current_version: "1",
    current_identity_digest: "a".repeat(64),
    stage: "checked",
    failure_class: null
  });
  let checked = false;
  const coordinator = createUpdateCoordinator({
    registry: {inspect: async () => ({provider: "claude", version: "2", identity_digest: "b".repeat(64)})},
    store,
    checkUpdate: async () => { checked = true; return {status: "current"}; }
  });
  const state = (await coordinator.prepare({invocationId: "background-change", providers: ["claude"]})).claude;
  assert.equal(state.status, "adapter_update_required");
  assert.equal(state.failure_class, "identity_drift");
  assert.equal(state.current_version, "1");
  assert.equal(state.candidate_version, "2");
  assert.equal(checked, false);

  let spawned = false;
  const gate = createProviderGate({
    providerName: "claude",
    coordinator,
    provider: {spawn: async () => { spawned = true; return {sessionId: "s1"}; }}
  });
  await assert.rejects(gate.spawn({}), {code: "identity_drift"});
  assert.equal(spawned, false);
});

test("all provider health probes take the process lease and revalidate identity", async () => {
  let inspections = 0;
  let healthCalls = 0;
  const coordinator = createUpdateCoordinator({
    registry: {inspect: async () => { inspections += 1; return {provider: "claude", version: "1", identity_digest: "a".repeat(64)}; }},
    store: createMemoryActivationStore(),
    checkUpdate: async () => ({status: "current"})
  });
  const gate = createProviderGate({
    providerName: "claude",
    coordinator,
    provider: {health: async () => { healthCalls += 1; return {healthy: true}; }}
  });
  const release = coordinator.acquireLease("claude", "session");
  await assert.rejects(gate.health({native: false}), {code: "provider_busy"});
  assert.equal(healthCalls, 0);
  release();
  assert.equal((await gate.health({native: false})).healthy, true);
  assert.equal(inspections, 1);
});

test("argument arrays remain literal and unsafe executable definitions fail closed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-team-argv-"));
  const exactPath = await executable(directory, "claude;echo-owned", "safe");
  const runs = [];
  const registry = registryFor({
    executablePath: exactPath,
    versionArgs: ["--version", "$(touch should-not-run)"],
    helpArgs: ["--help", "`touch should-not-run`"]
  }, runs);
  await registry.inspect("claude");
  assert.deepEqual(runs[0].args, ["--version", "$(touch should-not-run)"]);
  assert.deepEqual(runs[1].args, ["--help", "`touch should-not-run`"]);
  assert.ok(runs.every((run) => run.options.shell === false));

  const relative = createProviderRegistry({
    providers: {claude: {executablePath: "claude"}},
    runProcess: async () => assert.fail("must not run")
  });
  await assert.rejects(relative.inspect("claude"), {code: "invalid_executable_path"});
});
