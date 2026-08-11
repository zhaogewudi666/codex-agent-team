import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";

const runnerUrl = new URL("../../scripts/run-native-tier-canaries.mjs", import.meta.url);
const projectRoot = fileURLToPath(new URL("../..", import.meta.url));

async function importRunner() {
  try {
    return await import(runnerUrl);
  } catch (error) {
    if (error?.code === "ERR_MODULE_NOT_FOUND") return null;
    throw error;
  }
}

test("native tier runner exposes a single-run injectable verification surface", async () => {
  const runner = await importRunner();

  assert.equal(typeof runner?.runNativeTierCanaries, "function");
});

const build = Object.freeze({
  version: "0.5.0-rc.1",
  commit: "a".repeat(40),
  tree: "b".repeat(40),
  digest: "c".repeat(64)
});

const inventories = [
  {
    worktree_list_digest: "d".repeat(64),
    repository_state_digest: "9".repeat(64),
    top_level_generated_root_inventory_digest: "e".repeat(64),
    top_level_directory_count: 9
  },
  {
    worktree_list_digest: "d".repeat(64),
    repository_state_digest: "9".repeat(64),
    top_level_generated_root_inventory_digest: "e".repeat(64),
    top_level_directory_count: 9
  }
];

const providerDetails = Object.freeze({
  claude: {
    name: "claude-code",
    version: "2.1.220",
    protocol: "stream-json",
    first: "CODEX_AGENT_TEAM_CLAUDE_OK",
    second: "CODEX_AGENT_TEAM_CLAUDE_CONTINUATION_OK"
  },
  grok: {
    name: "grok-build",
    version: "1.2.3",
    protocol: "acp",
    first: "CODEX_AGENT_TEAM_GROK_OK",
    second: "CODEX_AGENT_TEAM_GROK_CONTINUATION_OK"
  }
});

function successfulHealth(provider, model) {
  const detail = providerDetails[provider];
  const attestation = {
    plugin_version: build.version,
    build_commit: build.commit,
    facade_digest: build.digest,
    provider: detail.name,
    provider_version: detail.version,
    model,
    operation: "readonly",
    protocol: detail.protocol,
    inherited_mcp_count: 0,
    injected_mcp_servers: ["repo"]
  };
  return {
    healthy: true,
    provider: detail.name,
    provider_version: detail.version,
    protocol: detail.protocol,
    inherited_mcp_count: 0,
    injected_mcp_servers: ["repo"],
    capabilities: {continuations: ["poll", "restart-with-handoff", "send"]},
    health_evidence: {
      cli_probe: "passed",
      native_canary: "passed",
      continuation_canary: "passed",
      proven_operations: ["readonly"]
    },
    continuation_proof: {
      provider: detail.name,
      provider_version: detail.version,
      model,
      protocol: detail.protocol,
      same_session_send: true
    },
    native_canary: {
      session_id: `${provider}-native-session`,
      status: "running",
      provider_status: "running",
      terminal: false,
      continuable: true,
      attestation,
      response: detail.first,
      turn: {index: 1, state: "awaiting_input"},
      error: null
    },
    continuation_canary: {
      session_id: `${provider}-native-session`,
      status: "completed",
      provider_status: "completed",
      terminal: true,
      continuable: false,
      attestation,
      response: detail.second,
      turn: {index: 2, state: "final"},
      error: null
    }
  };
}

test("dual-provider success records exact two-turn evidence and closes every fresh adapter", async () => {
  const {runNativeTierCanaries} = await importRunner();
  const calls = [];
  let inventoryIndex = 0;

  const report = await runNativeTierCanaries({
    argv: ["--claude-model", "claude-opus-5", "--claude-model=claude-opus-5", "--grok-model", "grok-4.5"],
    env: {},
    loadBuildIdentity: async () => build,
    captureRepositoryInventory: async () => inventories[inventoryIndex++],
    createProvider: async ({provider}) => {
      calls.push(["create", provider]);
      return {
        async health(options) {
          calls.push(["health", provider, options]);
          return successfulHealth(provider, options.model);
        },
        async close() {
          calls.push(["close", provider]);
          return {closed: true};
        }
      };
    }
  });

  assert.equal(report.healthy, true);
  assert.deepEqual(report.build, {
    plugin_version: build.version,
    source_commit: build.commit,
    source_tree: build.tree,
    facade_digest: build.digest,
    identity_source: "loadBuildInfo"
  });
  assert.deepEqual(report.candidates, {
    claude: ["claude-opus-5"],
    grok: ["grok-4.5"]
  });
  assert.equal(report.cases.length, 2);
  assert.deepEqual(report.cases.map(({provider, exact_model, healthy}) => ({provider, exact_model, healthy})), [
    {provider: "claude-code", exact_model: "claude-opus-5", healthy: true},
    {provider: "grok-build", exact_model: "grok-4.5", healthy: true}
  ]);
  for (const receipt of report.cases) {
    assert.equal(receipt.provider_attested, true);
    assert.equal(receipt.native_canary.status, "passed");
    assert.equal(receipt.native_canary.turn_index, 1);
    assert.equal(receipt.continuation_canary.status, "passed");
    assert.equal(receipt.continuation_canary.turn_index, 2);
    assert.equal(receipt.continuation_canary.same_native_session, true);
    assert.equal(receipt.turn_count, 2);
    assert.equal(receipt.graceful_close.status, "completed");
    assert.equal(receipt.graceful_close.terminal, true);
    assert.equal(receipt.graceful_close.continuable, false);
    assert.equal(receipt.graceful_close.no_error, true);
    assert.equal(receipt.canary_cwd.digest_unchanged, true);
    assert.equal(receipt.canary_cwd.evidence_source, "provider_internal_digest_gate");
    assert.deepEqual(receipt.deliberate_mcp_servers, ["repo"]);
    assert.deepEqual(receipt.continuations, ["poll", "restart-with-handoff", "send"]);
  }
  assert.equal(report.repository_scope.unchanged, true);
  assert.deepEqual(calls, [
    ["create", "claude"],
    ["health", "claude", {native: true, model: "claude-opus-5"}],
    ["close", "claude"],
    ["create", "grok"],
    ["health", "grok", {native: true, model: "grok-4.5"}],
    ["close", "grok"]
  ]);
});

async function runWithHealthOverride(override) {
  const {runNativeTierCanaries} = await importRunner();
  let inventoryIndex = 0;
  return runNativeTierCanaries({
    argv: ["--claude-model", "claude-opus-5", "--grok-model", "grok-4.5"],
    env: {},
    loadBuildIdentity: async () => build,
    captureRepositoryInventory: async () => inventories[inventoryIndex++],
    createProvider: async ({provider}) => ({
      health: async ({model}) => override(provider, model, structuredClone(successfulHealth(provider, model))),
      close: async () => ({closed: true})
    })
  });
}

test("an exact model mismatch is retained as a failed provider receipt", async () => {
  const report = await runWithHealthOverride((provider, _model, health) => {
    if (provider === "grok") {
      health.native_canary.attestation.model = "grok-different-model";
      health.continuation_canary.attestation.model = "grok-different-model";
    }
    return health;
  });

  assert.equal(report.healthy, false);
  assert.equal(report.cases.length, 2);
  assert.equal(report.cases[0].healthy, true);
  assert.equal(report.cases[1].healthy, false);
  assert.equal(report.cases[1].provider_attested, false);
  assert.deepEqual(report.cases[1].failure, {
    code: "exact_identity_mismatch",
    stage: "native_attestation"
  });
});

test("a failed continuation canary withholds native-tier acceptance", async () => {
  const report = await runWithHealthOverride((provider, _model, health) => {
    if (provider === "claude") {
      health.health_evidence.continuation_canary = "failed";
      health.capabilities.continuations = ["poll", "restart-with-handoff"];
      delete health.continuation_proof;
      health.continuation_canary.status = "failed";
      health.continuation_canary.provider_status = "failed";
      health.continuation_canary.error = {class: "provider"};
    }
    return health;
  });

  assert.equal(report.healthy, false);
  assert.equal(report.cases[0].healthy, false);
  assert.equal(report.cases[0].provider_attested, true);
  assert.deepEqual(report.cases[0].failure, {
    code: "continuation_canary_failed",
    stage: "continuation_canary"
  });
  assert.equal(report.cases[1].healthy, true);
});

test("a thrown provider case preserves earlier receipts and continues later candidates", async () => {
  const {runNativeTierCanaries} = await importRunner();
  let inventoryIndex = 0;
  const closed = [];
  const report = await runNativeTierCanaries({
    argv: [
      "--claude-model", "claude-opus-5",
      "--claude-model", "claude-sonnet-5",
      "--grok-model", "grok-4.5"
    ],
    env: {},
    loadBuildIdentity: async () => build,
    captureRepositoryInventory: async () => inventories[inventoryIndex++],
    createProvider: async ({provider, model}) => ({
      async health() {
        if (model === "claude-sonnet-5") throw new Error("token=do-not-print provider exploded");
        return successfulHealth(provider, model);
      },
      async close() {
        closed.push(model);
        return {closed: true};
      }
    })
  });

  assert.equal(report.healthy, false);
  assert.deepEqual(report.cases.map(({exact_model, healthy}) => ({exact_model, healthy})), [
    {exact_model: "claude-opus-5", healthy: true},
    {exact_model: "claude-sonnet-5", healthy: false},
    {exact_model: "grok-4.5", healthy: true}
  ]);
  assert.deepEqual(report.cases[1].failure, {code: "provider_health_failed", stage: "health"});
  assert.doesNotMatch(JSON.stringify(report), /do-not-print|exploded/);
  assert.deepEqual(closed, ["claude-opus-5", "claude-sonnet-5", "grok-4.5"]);
});

test("generated-root inventory drift fails the run without discarding provider receipts", async () => {
  const {runNativeTierCanaries} = await importRunner();
  const changedInventories = [
    inventories[0],
    {
      ...inventories[1],
      top_level_generated_root_inventory_digest: "f".repeat(64),
      top_level_directory_count: 10
    }
  ];
  let inventoryIndex = 0;
  const report = await runNativeTierCanaries({
    argv: ["--claude-model", "claude-opus-5", "--grok-model", "grok-4.5"],
    env: {},
    loadBuildIdentity: async () => build,
    captureRepositoryInventory: async () => changedInventories[inventoryIndex++],
    createProvider: async ({provider}) => ({
      health: async ({model}) => successfulHealth(provider, model),
      close: async () => ({closed: true})
    })
  });

  assert.equal(report.healthy, false);
  assert.deepEqual(report.cases.map(({healthy}) => healthy), [true, true]);
  assert.deepEqual(report.failure_codes, ["repository_inventory_drift"]);
  assert.deepEqual(report.repository_scope.drift, {
    worktree_list_changed: false,
    repository_state_changed: false,
    top_level_generated_roots_changed: true
  });
});

test("candidate input requires both providers and caps each deduplicated set at eight", async () => {
  const {runNativeTierCanaries} = await importRunner();
  const dependencies = {
    env: {},
    loadBuildIdentity: async () => build,
    captureRepositoryInventory: async () => inventories[0],
    createProvider: async () => { throw new Error("must not start"); }
  };

  await assert.rejects(
    runNativeTierCanaries({...dependencies, argv: ["--claude-model", "claude-opus-5"]}),
    (error) => error?.code === "candidate_provider_missing"
  );

  const tooManyClaudeModels = Array.from({length: 9}, (_, index) => ["--claude-model", `claude-tier-${index}`]).flat();
  await assert.rejects(
    runNativeTierCanaries({
      ...dependencies,
      argv: [...tooManyClaudeModels, "--grok-model", "grok-4.5"]
    }),
    (error) => error?.code === "candidate_limit_exceeded"
  );
});

test("adapter close failure becomes a bounded failed receipt and later cases still run", async () => {
  const {runNativeTierCanaries} = await importRunner();
  let inventoryIndex = 0;
  const calls = [];
  const report = await runNativeTierCanaries({
    argv: ["--claude-model", "claude-opus-5", "--grok-model", "grok-4.5"],
    env: {},
    loadBuildIdentity: async () => build,
    captureRepositoryInventory: async () => inventories[inventoryIndex++],
    createProvider: async ({provider}) => ({
      health: async ({model}) => successfulHealth(provider, model),
      async close() {
        calls.push(["close", provider]);
        if (provider === "claude") throw new Error("private/path close diagnostic");
        return {closed: true};
      }
    })
  });

  assert.equal(report.healthy, false);
  assert.deepEqual(report.cases.map(({healthy}) => healthy), [false, true]);
  assert.deepEqual(report.cases[0].failure, {code: "adapter_close_failed", stage: "close"});
  assert.deepEqual(calls, [["close", "claude"], ["close", "grok"]]);
  assert.doesNotMatch(JSON.stringify(report), /private|path|diagnostic/);
});

test("CLI surface accepts explicit env candidates and emits one bounded failed JSON receipt", async () => {
  const runner = await importRunner();
  const writes = [];
  let inventoryIndex = 0;
  const exitCode = await runner.runNativeTierCanariesCli({
    argv: [],
    env: {
      CODEX_AGENT_TEAM_CLAUDE_MODEL: "claude-opus-5",
      CODEX_AGENT_TEAM_GROK_MODEL: "grok-4.5"
    },
    stdout: {write: (value) => writes.push(value)},
    dependencies: {
      loadBuildIdentity: async () => build,
      captureRepositoryInventory: async () => inventories[inventoryIndex++],
      createProvider: async ({provider}) => ({
        health: async ({model}) => {
          const health = successfulHealth(provider, model);
          if (provider === "grok") health.health_evidence.continuation_canary = "failed";
          return health;
        },
        close: async () => ({closed: true})
      })
    }
  });

  assert.equal(exitCode, 1);
  assert.equal(writes.length, 1);
  assert.ok(Buffer.byteLength(writes[0]) < 128 * 1024);
  const report = JSON.parse(writes[0]);
  assert.equal(report.healthy, false);
  assert.deepEqual(report.candidates, {claude: ["claude-opus-5"], grok: ["grok-4.5"]});
  assert.equal(report.cases.length, 2);
});

test("default read-only inventory exposes only digests and binds loadBuildInfo to the active facade", async () => {
  const runner = await importRunner();
  let observedUrl;
  const identity = await runner.loadIntegratedBuildIdentity({
    loader: async (url) => {
      observedUrl = url;
      return build;
    }
  });
  const inventory = await runner.captureRepositoryInventory({projectRoot});

  assert.equal(identity, build);
  assert.equal(fileURLToPath(observedUrl), fileURLToPath(new URL("../../src/mcp/server.mjs", import.meta.url)));
  assert.match(inventory.worktree_list_digest, /^[0-9a-f]{64}$/);
  assert.match(inventory.repository_state_digest, /^[0-9a-f]{64}$/);
  assert.match(inventory.top_level_generated_root_inventory_digest, /^[0-9a-f]{64}$/);
  assert.ok(Number.isInteger(inventory.top_level_directory_count));
  assert.deepEqual(Object.keys(inventory).sort(), [
    "repository_state_digest",
    "top_level_directory_count",
    "top_level_generated_root_inventory_digest",
    "worktree_list_digest"
  ]);
  assert.doesNotMatch(JSON.stringify(inventory), /codex-agent-team|Users|Documents/);
});

test("repository inventory digest changes when tracked bytes change without a new top-level root", async (t) => {
  const runner = await importRunner();
  const fixture = await mkdtemp(join(tmpdir(), "native-tier-inventory-"));
  t.after(() => rm(fixture, {recursive: true, force: true}));
  await writeFile(join(fixture, "tracked.txt"), "before\n");
  for (const args of [
    ["init", "--quiet"],
    ["add", "tracked.txt"],
    ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "fixture"]
  ]) {
    const completed = spawnSync("git", ["-C", fixture, ...args], {encoding: "utf8"});
    assert.equal(completed.status, 0, completed.stderr);
  }
  const before = await runner.captureRepositoryInventory({projectRoot: fixture});
  await writeFile(join(fixture, "tracked.txt"), "after\n");
  const after = await runner.captureRepositoryInventory({projectRoot: fixture});

  assert.equal(before.worktree_list_digest, after.worktree_list_digest);
  assert.equal(
    before.top_level_generated_root_inventory_digest,
    after.top_level_generated_root_inventory_digest
  );
  assert.notEqual(before.repository_state_digest, after.repository_state_digest);
});

test("default provider factory creates a fresh native adapter per provider case without starting it", async () => {
  const runner = await importRunner();
  const firstClaude = await runner.createNativeCanaryProvider({provider: "claude", model: "claude-opus-5", buildInfo: build});
  const secondClaude = await runner.createNativeCanaryProvider({provider: "claude", model: "claude-opus-5", buildInfo: build});
  const grok = await runner.createNativeCanaryProvider({provider: "grok", model: "grok-4.5", buildInfo: build});

  assert.notEqual(firstClaude, secondClaude);
  for (const adapter of [firstClaude, secondClaude, grok]) {
    assert.equal(typeof adapter.health, "function");
    assert.equal(typeof adapter.close, "function");
    await adapter.close();
  }
});

test("an unbound development build identity fails before any provider starts", async () => {
  const {runNativeTierCanaries} = await importRunner();
  let providerStarts = 0;

  await assert.rejects(runNativeTierCanaries({
    argv: ["--claude-model", "claude-opus-5", "--grok-model", "grok-4.5"],
    env: {},
    loadBuildIdentity: async () => ({version: "0.5.0-rc.1", commit: "development", digest: "c".repeat(64)}),
    captureRepositoryInventory: async () => inventories[0],
    createProvider: async () => {
      providerStarts += 1;
      throw new Error("must not start");
    }
  }), (error) => error?.code === "build_identity_unbound");

  assert.equal(providerStarts, 0);
});

test("untrusted provider health cannot expand bounded JSON or erase the failed case receipt", async () => {
  const runner = await importRunner();
  const writes = [];
  let inventoryIndex = 0;
  const huge = `SECRET-${"x".repeat(200_000)}`;
  const exitCode = await runner.runNativeTierCanariesCli({
    argv: ["--claude-model", "claude-opus-5", "--grok-model", "grok-4.5"],
    env: {},
    stdout: {write: (value) => writes.push(value)},
    dependencies: {
      loadBuildIdentity: async () => build,
      captureRepositoryInventory: async () => inventories[inventoryIndex++],
      createProvider: async ({provider}) => ({
        async health({model}) {
          const health = successfulHealth(provider, model);
          if (provider === "claude") {
            health.provider_version = huge;
            health.native_canary.response = huge;
            health.capabilities.continuations = Array.from({length: 10_000}, () => huge);
            health.injected_mcp_servers = Array.from({length: 10_000}, () => huge);
          }
          return health;
        },
        close: async () => ({closed: true})
      })
    }
  });

  assert.equal(exitCode, 1);
  assert.equal(writes.length, 1);
  assert.ok(Buffer.byteLength(writes[0]) < 128 * 1024);
  assert.doesNotMatch(writes[0], /SECRET-/);
  const report = JSON.parse(writes[0]);
  assert.equal(report.cases.length, 2);
  assert.deepEqual(report.cases[0].failure, {code: "exact_identity_mismatch", stage: "native_attestation"});
  assert.notDeepEqual(report.failure_codes, ["evidence_output_limit_exceeded"]);
});

test("evidence schema and runtime validation reject a forged successful continuation receipt", async () => {
  const runner = await importRunner();
  let schema = null;
  try {
    schema = JSON.parse(await readFile(new URL("../../schemas/native-canary-evidence.schema.json", import.meta.url), "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const report = await runWithHealthOverride((_provider, _model, health) => health);

  assert.equal(schema?.$id, "https://github.com/zhaogewudi666/codex-agent-team/schemas/native-canary-evidence.schema.json");
  assert.deepEqual(runner.validateNativeTierEvidence(report), []);

  const forged = structuredClone(report);
  forged.cases[0].continuation_canary.same_native_session = false;
  assert.deepEqual(runner.validateNativeTierEvidence(forged), ["case_success_evidence_invalid"]);
});

test("package native-tier command emits bounded JSON before any provider on invalid candidate input", () => {
  const completed = spawnSync(
    "npm",
    ["run", "--silent", "verify:native-tier", "--", "--unexpected"],
    {cwd: projectRoot, encoding: "utf8", timeout: 15_000}
  );

  assert.equal(completed.status, 1);
  const report = JSON.parse(completed.stdout);
  assert.equal(report.healthy, false);
  assert.deepEqual(report.failure_codes, ["candidate_argument_invalid"]);
  assert.equal(report.cases.length, 0);
});
