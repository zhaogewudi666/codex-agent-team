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
    providers: {"claude-code": definition},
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
  const exactPath = await executable(directory, "claude-code", "first");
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

  const identity = await registry.inspect("claude-code");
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
  const exactPath = await executable(directory, "claude-code", "first");
  const shadowPath = await executable(directory, "shadow-claude", "second");
  const registry = registryFor({
    executablePath: exactPath,
    pathCandidates: [shadowPath, exactPath],
    installMethod: "managed"
  });
  assert.equal((await registry.inspect("claude-code")).shadow_status, "shadowed");

  let statCount = 0;
  const drifting = createProviderRegistry({
    providers: {"claude-code": {executablePath: exactPath, pathCandidates: [exactPath]}},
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
  await assert.rejects(drifting.inspect("claude-code"), {code: "identity_drift"});
});

test("provider registry rejects a symlink retargeted between read and probes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-team-symlink-race-"));
  const first = await executable(directory, "claude-v1", "first");
  const second = await executable(directory, "claude-v2", "second");
  const alias = join(directory, "claude-code");
  await symlink(first, alias);
  let retargeted = false;
  const registry = createProviderRegistry({
    providers: {"claude-code": {executablePath: alias, pathCandidates: [alias]}},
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
  await assert.rejects(registry.inspect("claude-code"), {code: "identity_drift"});
});

test("prepare is invocation-deduplicated, provider-isolated, and never executes updates", async () => {
  const calls = [];
  const identities = {
    "claude-code": {provider: "claude-code", version: "1", identity_digest: "a".repeat(64)},
    "grok-build": {provider: "grok-build", version: "2", identity_digest: "b".repeat(64)}
  };
  const coordinator = createUpdateCoordinator({
    registry: {inspect: async (provider) => identities[provider]},
    store: createMemoryActivationStore(),
    checkUpdate: async ({provider}) => {
      calls.push(provider);
      if (provider === "grok-build") throw new Error("token=secret diagnostic");
      return {status: "update_ready", candidateVersion: "1.1", candidateIdentityDigest: "c".repeat(64)};
    },
    executor: () => assert.fail("check-only coordinator must not execute updates")
  });

  const left = coordinator.prepare({invocationId: "same", providers: ["claude-code", "grok-build"]});
  const right = coordinator.prepare({invocationId: "same", providers: ["grok-build", "claude-code"]});
  assert.equal(left, right);
  const result = await left;
  assert.deepEqual(calls.sort(), ["claude-code", "grok-build"]);
  assert.equal(result["claude-code"].status, "update_ready");
  assert.equal(result["grok-build"].status, "check_failed");
  assert.equal(result["grok-build"].failure_class, "provider_check_failed");
  assert.equal(JSON.stringify(result).includes("secret"), false);
  assert.equal("apply" in coordinator, false);
  assert.equal("activate" in coordinator, false);
  assert.equal("simulateUpdate" in coordinator, false);
  assert.throws(() => createUpdateCoordinator({
    registry: {inspect: async () => identities["claude-code"]},
    store: createMemoryActivationStore(),
    checkUpdate: async () => ({status: "current"}),
    simulation: {}
  }), {code: "activation_disabled"});
});

test("a check-only probe is bounded and leaves no update lease", async () => {
  const coordinator = createUpdateCoordinator({
    registry: {inspect: async () => ({provider: "claude-code", version: "1", identity_digest: "a".repeat(64)})},
    store: createMemoryActivationStore(),
    checkTimeoutMs: 5,
    checkUpdate: async () => new Promise(() => {})
  });
  const state = (await coordinator.prepare({invocationId: "timeout", providers: ["claude-code"]}))["claude-code"];
  assert.equal(state.status, "check_failed");
  assert.equal(state.failure_class, "provider_check_failed");
  assert.equal(coordinator.activeLeaseCount("claude-code"), 0);
});

test("invocation dedupe is bounded and evicts old completed invocations", async () => {
  let checks = 0;
  const coordinator = createUpdateCoordinator({
    registry: {inspect: async () => ({provider: "claude-code", version: "1", identity_digest: "a".repeat(64)})},
    store: createMemoryActivationStore(),
    maxInvocationCache: 2,
    checkUpdate: async () => { checks += 1; return {status: "current"}; }
  });
  await coordinator.prepare({invocationId: "one", providers: ["claude-code"]});
  await coordinator.prepare({invocationId: "two", providers: ["claude-code"]});
  await coordinator.prepare({invocationId: "three", providers: ["claude-code"]});
  await coordinator.prepare({invocationId: "one", providers: ["claude-code"]});
  assert.equal(checks, 4);
});

test("bounded invocation cache never evicts an in-flight dedupe record", async () => {
  const resolvers = [];
  let settleImmediately = false;
  const coordinator = createUpdateCoordinator({
    registry: {inspect: async (provider) => ({provider, version: "1", identity_digest: "a".repeat(64)})},
    store: createMemoryActivationStore(),
    maxInvocationCache: 2,
    checkUpdate: async () => {
      if (settleImmediately) return {status: "current"};
      return new Promise((resolve) => resolvers.push(resolve));
    }
  });
  const first = coordinator.prepare({invocationId: "one", providers: ["claude-code"]});
  const second = coordinator.prepare({invocationId: "two", providers: ["grok-build"]});
  await new Promise((resolve) => setImmediate(resolve));
  try {
    await assert.rejects(
      coordinator.prepare({invocationId: "three", providers: ["claude-code"]}),
      {code: "invocation_cache_busy"}
    );
    assert.equal(coordinator.prepare({invocationId: "one", providers: ["claude-code"]}), first);
  } finally {
    for (const resolve of resolvers) resolve({status: "current"});
  }
  await Promise.all([first, second]);
  settleImmediately = true;
  assert.equal((await coordinator.prepare({invocationId: "three", providers: ["claude-code"]}))["claude-code"].status, "current");
});

test("session, probe, and update leases are mutually exclusive and terminal sessions stay leased", async () => {
  const identity = {provider: "claude-code", version: "1", identity_digest: "a".repeat(64)};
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
    close: async (request) => {
      calls.push(["close", request ?? null]);
      return request
        ? {sessionId: "s1", status: "completed", provider_status: "completed", terminal: true, continuable: false}
        : {closed: true};
    },
    health: async () => ({healthy: true}),
    list: async () => ({sessions: []})
  };
  const gate = createProviderGate({providerName: "claude-code", provider, coordinator});

  await gate.spawn({task: "safe"});
  await gate.poll({sessionId: "s1"});
  const blocked = await coordinator.prepare({invocationId: "blocked", providers: ["claude-code"]});
  assert.equal(blocked["claude-code"].status, "check_failed");
  assert.equal(blocked["claude-code"].stage, "deferred");
  assert.equal(blocked["claude-code"].failure_class, "provider_busy");
  await assert.rejects(gate.health({native: true}), {code: "provider_busy"});
  await gate.close({sessionId: "s1"});
  assert.equal((await coordinator.prepare({invocationId: "open", providers: ["claude-code"]}))["claude-code"].status, "current");

  const releaseProbe = coordinator.acquireLease("claude-code", "probe");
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
        provider: "claude-code",
        version: "1",
        identity_digest: (inspections++ === 0 ? "a" : "b").repeat(64)
      })
    },
    store: createMemoryActivationStore(),
    checkUpdate: async () => ({status: "current"})
  });
  await coordinator.prepare({invocationId: "baseline", providers: ["claude-code"]});
  const gate = createProviderGate({
    providerName: "claude-code",
    coordinator,
    provider: {spawn: async () => { spawns += 1; return {sessionId: "s1"}; }}
  });
  await assert.rejects(gate.spawn({}), {code: "identity_drift"});
  assert.equal(spawns, 0);
});

test("a provider-native background identity change is gated before spawn", async () => {
  const store = createMemoryActivationStore();
  await store.compareAndSwap("claude-code", 0, {
    provider: "claude-code",
    status: "current",
    current_version: "1",
    current_identity_digest: "a".repeat(64),
    stage: "checked",
    failure_class: null
  });
  let checked = false;
  const coordinator = createUpdateCoordinator({
    registry: {inspect: async () => ({provider: "claude-code", version: "2", identity_digest: "b".repeat(64)})},
    store,
    checkUpdate: async () => { checked = true; return {status: "current"}; }
  });
  const state = (await coordinator.prepare({invocationId: "background-change", providers: ["claude-code"]}))["claude-code"];
  assert.equal(state.status, "adapter_update_required");
  assert.equal(state.failure_class, "identity_drift");
  assert.equal(state.current_version, "1");
  assert.equal(state.candidate_version, "2");
  assert.equal(checked, false);

  let spawned = false;
  const gate = createProviderGate({
    providerName: "claude-code",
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
    registry: {inspect: async () => { inspections += 1; return {provider: "claude-code", version: "1", identity_digest: "a".repeat(64)}; }},
    store: createMemoryActivationStore(),
    checkUpdate: async () => ({status: "current"})
  });
  const gate = createProviderGate({
    providerName: "claude-code",
    coordinator,
    provider: {health: async () => { healthCalls += 1; return {healthy: true}; }}
  });
  const release = coordinator.acquireLease("claude-code", "session");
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
  await registry.inspect("claude-code");
  assert.deepEqual(runs[0].args, ["--version", "$(touch should-not-run)"]);
  assert.deepEqual(runs[1].args, ["--help", "`touch should-not-run`"]);
  assert.ok(runs.every((run) => run.options.shell === false));

  const relative = createProviderRegistry({
    providers: {"claude-code": {executablePath: "claude-code"}},
    runProcess: async () => assert.fail("must not run")
  });
  await assert.rejects(relative.inspect("claude-code"), {code: "invalid_executable_path"});
});

test("provider update lifecycle accepts canonical provider keys only", async () => {
  const coordinator = createUpdateCoordinator({
    registry: {inspect: async (provider) => ({provider, version: "1", identity_digest: "a".repeat(64)})},
    store: createMemoryActivationStore(),
    checkUpdate: async () => ({status: "current"})
  });

  await assert.rejects(
    coordinator.prepare({invocationId: "legacy-key", providers: ["claude"]}),
    {code: "invalid_provider"}
  );
  assert.throws(
    () => createProviderGate({providerName: "grok", provider: {}, coordinator}),
    {code: "invalid_provider"}
  );
});

test("provider gate preserves seven methods and releases a session lease only after close converges", async () => {
  const identity = {provider: "claude-code", version: "1", identity_digest: "a".repeat(64)};
  const coordinator = createUpdateCoordinator({
    registry: {inspect: async () => identity},
    store: createMemoryActivationStore(),
    checkUpdate: async () => ({status: "current"})
  });
  let closeAttempts = 0;
  const provider = {
    spawn: async () => ({session_id: "session-1"}),
    poll: async () => ({session_id: "session-1"}),
    send: async () => ({session_id: "session-1"}),
    cancel: async () => ({session_id: "session-1"}),
    close: async () => {
      closeAttempts += 1;
      if (closeAttempts === 1) throw new Error("not quiescent");
      return {session_id: "session-1", status: "completed", provider_status: "completed", terminal: true, continuable: false};
    },
    health: async () => ({healthy: true}),
    list: async () => [{session_id: "session-1"}]
  };
  const gate = createProviderGate({providerName: "claude-code", provider, coordinator});

  assert.deepEqual(Object.keys(gate).sort(), ["cancel", "close", "health", "list", "poll", "send", "spawn"]);
  await gate.spawn({});
  assert.equal(coordinator.activeLeaseCount("claude-code"), 1);
  assert.deepEqual(await gate.list(), [{session_id: "session-1"}]);
  await assert.rejects(gate.close({session_id: "session-1"}), /not quiescent/);
  assert.equal(coordinator.activeLeaseCount("claude-code"), 1);
  await gate.close({session_id: "session-1"});
  assert.equal(coordinator.activeLeaseCount("claude-code"), 0);
});

test("provider gate retains leases for contradictory close evidence and releases after exact terminal proof", async () => {
  const coordinator = createUpdateCoordinator({
    registry: {inspect: async () => ({provider: "claude-code", version: "1", identity_digest: "a".repeat(64)})},
    store: createMemoryActivationStore(),
    checkUpdate: async () => ({status: "current"})
  });
  let converged = false;
  const provider = {
    spawn: async () => ({session_id: "session-1"}),
    close: async () => converged
      ? {session_id: "session-1", status: "failed", provider_status: "failed", terminal: true, continuable: false}
      : {session_id: "session-1", status: "completed", provider_status: "running", terminal: true, continuable: false}
  };
  const gate = createProviderGate({providerName: "claude-code", provider, coordinator});

  await gate.spawn({});
  await assert.rejects(gate.close({session_id: "session-1"}), {code: "session_close_unproven"});
  assert.equal(coordinator.activeLeaseCount("claude-code"), 1);
  converged = true;
  await gate.close({session_id: "session-1"});
  assert.equal(coordinator.activeLeaseCount("claude-code"), 0);
});

test("provider-wide close requires an empty retained-session list before releasing leases", async () => {
  const coordinator = createUpdateCoordinator({
    registry: {inspect: async () => ({provider: "grok-build", version: "1", identity_digest: "b".repeat(64)})},
    store: createMemoryActivationStore(),
    checkUpdate: async () => ({status: "current"})
  });
  let listEmpty = false;
  const provider = {
    spawn: async () => ({session_id: "session-1"}),
    close: async () => ({closed: true}),
    list: async () => ({sessions: listEmpty ? [] : [{session_id: "session-1", status: "running"}]})
  };
  const gate = createProviderGate({providerName: "grok-build", provider, coordinator});

  await gate.spawn({});
  await assert.rejects(gate.close(), {code: "provider_close_unproven"});
  assert.equal(coordinator.activeLeaseCount("grok-build"), 1);
  listEmpty = true;
  await gate.close();
  assert.equal(coordinator.activeLeaseCount("grok-build"), 0);
});

test("duplicate provider session identifiers fail closed without replacing the original lease", async () => {
  const coordinator = createUpdateCoordinator({
    registry: {inspect: async () => ({provider: "claude-code", version: "1", identity_digest: "a".repeat(64)})},
    store: createMemoryActivationStore(),
    checkUpdate: async () => ({status: "current"})
  });
  const provider = {
    spawn: async () => ({session_id: "duplicate"}),
    close: async () => ({session_id: "duplicate", status: "cancelled", provider_status: "cancelled", terminal: true, continuable: false})
  };
  const gate = createProviderGate({providerName: "claude-code", provider, coordinator});

  await gate.spawn({});
  await assert.rejects(gate.spawn({}), {code: "duplicate_session"});
  assert.equal(coordinator.activeLeaseCount("claude-code"), 1);
  await gate.close({session_id: "duplicate"});
  assert.equal(coordinator.activeLeaseCount("claude-code"), 0);
});

test("fresh coordinator gates cross-process drift against persistent current identity", async () => {
  const events = [];
  const store = createMemoryActivationStore();
  await store.compareAndSwap("claude-code", 0, {
    provider: "claude-code",
    status: "current",
    current_version: "1.0.0",
    current_identity_digest: "a".repeat(64),
    stage: "checked",
    failure_class: null
  });
  const coordinator = createUpdateCoordinator({
    registry: {
      inspect: async () => {
        events.push("inspect");
        return {
          provider: "claude-code",
          version: "2.0.0",
          identity_digest: "b".repeat(64)
        };
      }
    },
    store: {
      read: async (provider) => {
        events.push("store");
        return store.read(provider);
      },
      compareAndSwap: (...args) => store.compareAndSwap(...args)
    },
    checkUpdate: async () => ({status: "current"})
  });

  await assert.rejects(coordinator.assertFreshIdentity("claude-code"), {code: "identity_drift"});
  assert.deepEqual(events, ["store", "inspect"]);
});

test("busy check is recorded as deferred without overwriting the last proven identity", async () => {
  const store = createMemoryActivationStore();
  await store.compareAndSwap("claude-code", 0, {
    provider: "claude-code",
    status: "current",
    current_version: "1.0.0",
    current_identity_digest: "a".repeat(64),
    stage: "checked",
    failure_class: null
  });
  let checked = false;
  const coordinator = createUpdateCoordinator({
    registry: {inspect: async () => assert.fail("busy check must not inspect a process")},
    store,
    checkUpdate: async () => { checked = true; return {status: "current"}; }
  });
  const release = coordinator.acquireLease("claude-code", "session");
  const state = (await coordinator.prepare({
    invocationId: "busy-check",
    providers: ["claude-code"]
  }))["claude-code"];
  release();

  assert.equal(checked, false);
  assert.equal(state.status, "check_failed");
  assert.equal(state.stage, "deferred");
  assert.equal(state.failure_class, "provider_busy");
  assert.equal(state.current_version, "1.0.0");
  assert.equal(state.current_identity_digest, "a".repeat(64));
});

test("unconfigured checker fails honestly while retaining the proven local identity", async () => {
  const coordinator = createUpdateCoordinator({
    registry: {
      inspect: async () => ({provider: "grok-build", version: "3.0.0", identity_digest: "c".repeat(64)})
    },
    store: createMemoryActivationStore()
  });

  const state = (await coordinator.prepare({
    invocationId: "checker-unconfigured",
    providers: ["grok-build"]
  }))["grok-build"];
  assert.equal(state.status, "check_failed");
  assert.equal(state.failure_class, "provider_check_unconfigured");
  assert.equal(state.current_version, "3.0.0");
  assert.equal(state.current_identity_digest, "c".repeat(64));
});

test("identity-unproven check returns an ephemeral historical view without advancing persistent generation", async () => {
  const store = createMemoryActivationStore();
  await store.compareAndSwap("claude-code", 0, {
    provider: "claude-code",
    status: "current",
    current_version: "1.2.3",
    current_identity_digest: "a".repeat(64),
    candidate_version: null,
    candidate_identity_digest: null,
    stage: "checked",
    failure_class: null
  });
  const before = await store.read("claude-code");
  const coordinator = createUpdateCoordinator({
    registry: {inspect: async () => { throw Object.assign(new Error("not configured"), {code: "identity_unproven"}); }},
    store
  });

  const state = (await coordinator.prepare({
    invocationId: "historical-identity-unproven",
    providers: ["claude-code"]
  }))["claude-code"];
  assert.equal(state.status, "check_failed");
  assert.equal(state.stage, "identity_unproven");
  assert.equal(state.current_version, "1.2.3");
  assert.equal(state.current_identity_digest, "a".repeat(64));
  assert.equal(state.generation, before.generation);
  assert.deepEqual(await store.read("claude-code"), before);
});

test("stale check decisions cannot overwrite a newer update-ready generation", async () => {
  const store = createMemoryActivationStore();
  let releaseStaleCheck;
  const staleCheck = new Promise((resolve) => { releaseStaleCheck = resolve; });
  const identity = {provider: "claude-code", version: "1.0.0", identity_digest: "a".repeat(64)};
  const stale = createUpdateCoordinator({
    registry: {inspect: async () => identity},
    store,
    checkUpdate: async () => staleCheck
  });
  const fresh = createUpdateCoordinator({
    registry: {inspect: async () => identity},
    store,
    checkUpdate: async () => ({
      status: "update_ready",
      candidateVersion: "2.0.0",
      candidateIdentityDigest: "b".repeat(64)
    })
  });

  const staleResult = stale.prepare({invocationId: "stale", providers: ["claude-code"]});
  await new Promise((resolve) => setImmediate(resolve));
  const freshState = (await fresh.prepare({invocationId: "fresh", providers: ["claude-code"]}))["claude-code"];
  assert.equal(freshState.status, "update_ready");
  releaseStaleCheck({status: "current"});
  await staleResult;

  const persisted = await store.read("claude-code");
  assert.equal(persisted.status, "update_ready");
  assert.equal(persisted.candidate_version, "2.0.0");
  assert.equal(persisted.generation, freshState.generation);
});

test("status is read-only and plan is a pure activation-disabled derivation", async () => {
  const store = createMemoryActivationStore();
  await store.compareAndSwap("grok-build", 0, {
    provider: "grok-build",
    status: "update_ready",
    current_version: "1.0.0",
    current_identity_digest: "a".repeat(64),
    candidate_version: "2.0.0",
    candidate_identity_digest: "b".repeat(64),
    stage: "checked",
    failure_class: null
  });
  let inspections = 0;
  let checks = 0;
  const coordinator = createUpdateCoordinator({
    registry: {inspect: async () => { inspections += 1; throw new Error("must not inspect"); }},
    store,
    checkUpdate: async () => { checks += 1; throw new Error("must not check"); }
  });

  const states = await coordinator.status({providers: ["claude-code", "grok-build"]});
  const first = coordinator.plan({states});
  const second = coordinator.plan({states: structuredClone(states)});
  assert.deepEqual(first, second);
  assert.equal(inspections, 0);
  assert.equal(checks, 0);
  assert.equal(first.activation, "disabled");
  assert.equal(first.providers["claude-code"].action, "run_local_check");
  assert.equal(first.providers["grok-build"].action, "review_update");
  const checkerPlan = coordinator.plan({states: {
    ...states,
    "claude-code": {
      provider: "claude-code",
      status: "check_failed",
      stage: "checker_unconfigured",
      failure_class: "provider_check_unconfigured"
    }
  }});
  assert.equal(checkerPlan.providers["claude-code"].action, "configure_checker");
  assert.equal(JSON.stringify(first).includes("argv"), false);
  assert.equal("apply" in first, false);
});
