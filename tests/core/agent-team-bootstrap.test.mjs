import assert from "node:assert/strict";
import {mkdtemp, readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";

import {
  createJsonActivationStore,
  createMemoryActivationStore
} from "../../src/updates/activation-store.mjs";
import {runBootstrap, TEST_SIMULATION_PERMIT} from "../../scripts/agent-team-bootstrap.mjs";

test("fake bootstrap finishes update simulation before launch", async () => {
  const events = [];
  const report = await runBootstrap({
    mode: "test-simulation",
    permit: TEST_SIMULATION_PERMIT,
    providers: ["claude", "grok"],
    coordinator: {
      simulateUpdate: async ({provider}) => {
        events.push(`update:${provider}`);
        return {provider, status: "active"};
      }
    },
    launch: async () => {
      events.push("launch");
      return {launched: true};
    }
  });
  assert.deepEqual(events, ["update:claude", "update:grok", "launch"]);
  assert.equal(report.status, "launched");
});

for (const mode of ["production", "desktop"]) {
  test(`${mode} bootstrap never updates or launches`, async () => {
    let called = false;
    const report = await runBootstrap({
      mode,
      coordinator: {simulateUpdate: async () => { called = true; }},
      launch: async () => { called = true; }
    });
    assert.equal(called, false);
    assert.equal(report.status, mode === "desktop" ? "host_restart_required" : "activation_disabled");
  });
}

test("memory store partitions providers and enforces generation CAS", async () => {
  const store = createMemoryActivationStore();
  const claude = await store.compareAndSwap("claude", 0, {
    provider: "claude",
    status: "current",
    current_version: "1",
    current_identity_digest: "a".repeat(64),
    stage: "checked",
    failure_class: null
  });
  const grok = await store.compareAndSwap("grok", 0, {
    provider: "grok",
    status: "current",
    current_version: "2",
    current_identity_digest: "b".repeat(64),
    stage: "checked",
    failure_class: null
  });
  assert.equal(claude.generation, 1);
  assert.equal(grok.generation, 1);
  await assert.rejects(store.compareAndSwap("claude", 0, claude), {code: "generation_conflict"});
  assert.equal((await store.read("grok")).current_version, "2");

  const grokBuild = await store.compareAndSwap("grok-build", 0, {
    provider: "grok-build",
    status: "current",
    current_version: "2",
    current_identity_digest: "b".repeat(64),
    stage: "checked",
    failure_class: null
  });
  assert.equal(grokBuild.provider, "grok-build");
});

test("atomic JSON store persists only bounded public update state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-team-update-store-"));
  const filePath = join(directory, "state.json");
  const store = createJsonActivationStore({filePath});
  await store.compareAndSwap("claude", 0, {
    provider: "claude",
    status: "update_ready",
    current_version: "1",
    current_identity_digest: "a".repeat(64),
    candidate_version: "2",
    candidate_identity_digest: "b".repeat(64),
    stage: "checked",
    failure_class: null,
    executable_path: "/private/path",
    argv: ["--token", "secret"],
    output: "password=secret"
  });
  const text = await readFile(filePath, "utf8");
  const parsed = JSON.parse(text);
  assert.equal(parsed.providers.claude.generation, 1);
  assert.equal(text.includes("private"), false);
  assert.equal(text.includes("secret"), false);
  assert.equal(text.includes("argv"), false);

  const reopened = createJsonActivationStore({filePath});
  assert.equal((await reopened.read("claude")).candidate_version, "2");
});

test("independent JSON store instances preserve generation CAS", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agent-team-update-cas-"));
  const filePath = join(directory, "state.json");
  const first = createJsonActivationStore({filePath});
  const second = createJsonActivationStore({filePath});
  const state = {
    provider: "claude",
    status: "current",
    current_version: "1",
    current_identity_digest: "a".repeat(64),
    stage: "checked",
    failure_class: null
  };
  const results = await Promise.allSettled([
    first.compareAndSwap("claude", 0, state),
    second.compareAndSwap("claude", 0, state)
  ]);
  assert.equal(results.filter((item) => item.status === "fulfilled").length, 1);
  assert.equal(results.filter((item) => item.status === "rejected" && item.reason.code === "generation_conflict").length, 1);
});

test("activation stores never return unbounded private fields", async () => {
  const store = createMemoryActivationStore({
    version: 1,
    providers: {
      claude: {
        provider: "claude",
        generation: 1,
        status: "current",
        current_version: "1",
        current_identity_digest: "a".repeat(64),
        stage: "checked",
        failure_class: null,
        executable_path: "/private/provider",
        output: "token=secret"
      }
    }
  });
  const state = await store.read("claude");
  assert.equal("executable_path" in state, false);
  assert.equal("output" in state, false);
});
