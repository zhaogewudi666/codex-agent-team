import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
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
    repository_bound_bytes: 1024,
    repository_entry_count: 10,
    index_flags_digest: "8".repeat(64),
    top_level_generated_root_inventory_digest: "e".repeat(64),
    top_level_directory_count: 9
  },
  {
    worktree_list_digest: "d".repeat(64),
    repository_state_digest: "9".repeat(64),
    repository_bound_bytes: 1024,
    repository_entry_count: 10,
    index_flags_digest: "8".repeat(64),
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

const canonicalJson = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
};

function catalogDigest(value) {
  return createHash("sha256")
    .update("codex-agent-team/routing/model-catalog/v1\0")
    .update(canonicalJson(value))
    .digest("hex");
}

function freshCatalog(overrides = {}) {
  const body = {
    catalog_version: 1,
    invocation_id: "native-tier-test",
    generated_at: "2026-08-12T00:00:00.000Z",
    host_model_state: "unknown",
    entries: [
      {
        provider: "claude-code",
        discovery_id: "claude-opus-5",
        exact_model: "claude-opus-5",
        status: "verified",
        tier: "frontier",
        released_at: "2026-08-01T00:00:00.000Z",
        capabilities: ["code"],
        operations: ["readonly"],
        context_window: 128000,
        entitled: true,
        healthy: true,
        native_proof: true,
        provider_version: providerDetails.claude.version,
        quota_bucket: "default",
        source: "native-health",
        observed_at: "2026-08-12T00:00:00.000Z",
        selectable: true
      },
      {
        provider: "grok-build",
        discovery_id: "grok-4.5",
        exact_model: "grok-4.5",
        status: "verified",
        tier: "frontier",
        released_at: "2026-08-01T00:00:00.000Z",
        capabilities: ["code"],
        operations: ["readonly"],
        context_window: 128000,
        entitled: true,
        healthy: true,
        native_proof: true,
        provider_version: providerDetails.grok.version,
        quota_bucket: "default",
        source: "native-health",
        observed_at: "2026-08-12T00:00:00.000Z",
        selectable: true
      }
    ],
    ...overrides
  };
  return {...body, digest: catalogDigest(body)};
}

const canonicalCatalogOptions = () => ({
  clock: {now: () => Date.parse("2026-08-12T00:05:00.000Z")},
  loadCatalogManifest: async () => freshCatalog()
});

const withCatalog = (argv) => ["--catalog-file", "catalog.json", ...argv];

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
    cwd: "/native-canary-fixture",
    worktree: null,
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
    argv: withCatalog(["--claude-model", "claude-opus-5", "--claude-model=claude-opus-5", "--grok-model", "grok-4.5"]),
    env: {},
    ...canonicalCatalogOptions(),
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
    argv: withCatalog(["--claude-model", "claude-opus-5", "--grok-model", "grok-4.5"]),
    env: {},
    ...canonicalCatalogOptions(),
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
    stage: "native_attestation",
    category: "protocol"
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
    stage: "continuation_canary",
    category: "protocol"
  });
  assert.equal(report.cases[1].healthy, true);
});

test("a thrown provider case preserves earlier receipts and continues later candidates", async () => {
  const {runNativeTierCanaries} = await importRunner();
  let inventoryIndex = 0;
  const closed = [];
  const report = await runNativeTierCanaries({
    argv: [
      "--allow-subset",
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
  assert.deepEqual(report.cases[1].failure, {
    code: "provider_health_failed",
    stage: "health",
    category: "provider",
    failure_reason: "provider_unknown",
    retryability: "unknown"
  });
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
    argv: withCatalog(["--claude-model", "claude-opus-5", "--grok-model", "grok-4.5"]),
    env: {},
    ...canonicalCatalogOptions(),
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
    runNativeTierCanaries({...dependencies, argv: ["--allow-subset", "--claude-model", "claude-opus-5"]}),
    (error) => error?.code === "candidate_provider_missing"
  );

  const tooManyClaudeModels = Array.from({length: 9}, (_, index) => ["--claude-model", `claude-tier-${index}`]).flat();
  await assert.rejects(
    runNativeTierCanaries({
      ...dependencies,
      argv: ["--allow-subset", ...tooManyClaudeModels, "--grok-model", "grok-4.5"]
    }),
    (error) => error?.code === "candidate_limit_exceeded"
  );
});

test("adapter close failure becomes a bounded failed receipt and later cases still run", async () => {
  const runner = await importRunner();
  const {runNativeTierCanaries} = runner;
  let inventoryIndex = 0;
  const calls = [];
  const report = await runNativeTierCanaries({
    argv: ["--allow-subset", "--claude-model", "claude-opus-5", "--grok-model", "grok-4.5"],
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
  assert.deepEqual(report.cases[0].failure, {code: "adapter_close_failed", stage: "close", category: "transport"});
  assert.deepEqual(calls, [["close", "claude"], ["close", "grok"]]);
  assert.doesNotMatch(JSON.stringify(report), /private|path|diagnostic/);

  const conflictingPair = structuredClone(report);
  conflictingPair.cases[0].failure.failure_reason = "authentication";
  conflictingPair.cases[0].failure.retryability = "unknown";
  assert.ok(runner.validateNativeTierEvidence(conflictingPair).length > 0);

  const missingPairMember = structuredClone(report);
  missingPairMember.cases[0].failure.failure_reason = "authentication";
  assert.ok(runner.validateNativeTierEvidence(missingPairMember).length > 0);

  const missingReason = structuredClone(report);
  missingReason.cases[0].failure.retryability = "after_external_resolution";
  assert.ok(runner.validateNativeTierEvidence(missingReason).length > 0);
});

test("CLI surface accepts explicit env candidates and emits one bounded failed JSON receipt", async () => {
  const runner = await importRunner();
  const writes = [];
  let inventoryIndex = 0;
  const exitCode = await runner.runNativeTierCanariesCli({
    argv: ["--catalog-file", "catalog.json"],
    env: {
      CODEX_AGENT_TEAM_CLAUDE_MODEL: "claude-opus-5",
      CODEX_AGENT_TEAM_GROK_MODEL: "grok-4.5"
    },
    stdout: {write: (value) => writes.push(value)},
    dependencies: {
      ...canonicalCatalogOptions(),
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
  assert.match(inventory.index_flags_digest, /^[0-9a-f]{64}$/);
  assert.ok(inventory.repository_bound_bytes > 0);
  assert.ok(inventory.repository_entry_count > 0);
  assert.match(inventory.top_level_generated_root_inventory_digest, /^[0-9a-f]{64}$/);
  assert.ok(Number.isInteger(inventory.top_level_directory_count));
  assert.deepEqual(Object.keys(inventory).sort(), [
    "index_flags_digest",
    "repository_bound_bytes",
    "repository_entry_count",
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
    argv: ["--allow-subset", "--claude-model", "claude-opus-5", "--grok-model", "grok-4.5"],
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
    argv: ["--allow-subset", "--claude-model", "claude-opus-5", "--grok-model", "grok-4.5"],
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
  assert.deepEqual(report.cases[0].failure, {code: "exact_identity_mismatch", stage: "native_attestation", category: "protocol"});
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
  assert.deepEqual(runner.validateNativeTierEvidence(forged), ["$.cases[0].continuation_canary.same_native_session:const"]);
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

test("credential, path, and URI-shaped model candidates fail before provider startup without echo", async () => {
  const {runNativeTierCanaries} = await importRunner();
  const forbidden = [
    ["sk", "ant", "api03", "TEST", "SECRET", "VALUE"].join("-"),
    "token=private-value",
    "password:private-value",
    "private-key-value",
    "/opt/private/model",
    "~/private/model",
    "/Users/example/model",
    "C:\\Users\\example\\model",
    "https://models.example.invalid/frontier",
    "file:/private/model",
    "postgresql://user:password@example.invalid/db"
  ];
  for (const candidate of forbidden) {
    let starts = 0;
    await assert.rejects(runNativeTierCanaries({
      argv: ["--claude-model", candidate, "--grok-model", "grok-4.5", "--allow-subset"],
      env: {},
      loadBuildIdentity: async () => build,
      captureRepositoryInventory: async () => inventories[0],
      createProvider: async () => { starts += 1; }
    }), (error) => error?.code === "candidate_model_sensitive" && !String(error).includes(candidate));
    assert.equal(starts, 0);
  }
});

test("successful evidence requires identical attested cwd, null worktree, and a clean continuable first turn", async () => {
  const report = await runWithHealthOverride((provider, _model, health) => {
    if (provider === "claude") {
      health.continuation_canary.attestation = {...health.continuation_canary.attestation};
      health.continuation_canary.attestation.cwd = "/different-canary-fixture";
      health.native_canary.attestation.worktree = "/unexpected-worktree";
      health.native_canary.continuable = false;
      health.native_canary.error = {class: "provider"};
    }
    return health;
  });

  assert.equal(report.cases[0].healthy, false);
  assert.equal(report.cases[0].canary_cwd.same_cwd, false);
  assert.deepEqual(report.cases[0].failure, {code: "native_attestation_boundary_failed", stage: "native_attestation", category: "protocol"});
  assert.doesNotMatch(JSON.stringify(report), /different-canary-fixture|unexpected-worktree/);
});

test("repository byte binding detects ignored content and index masking flags and enforces its cap", async (t) => {
  const runner = await importRunner();
  const fixture = await mkdtemp(join(tmpdir(), "native-tier-byte-inventory-"));
  t.after(() => rm(fixture, {recursive: true, force: true}));
  await writeFile(join(fixture, ".gitignore"), "cache/\n");
  await writeFile(join(fixture, "tracked.txt"), "tracked\n");
  await mkdir(join(fixture, "cache"));
  await writeFile(join(fixture, "cache", "ignored.bin"), "ignored-before\n");
  for (const args of [
    ["init", "--quiet"],
    ["add", ".gitignore", "tracked.txt"],
    ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "fixture"]
  ]) {
    const completed = spawnSync("git", ["-C", fixture, ...args], {encoding: "utf8"});
    assert.equal(completed.status, 0, completed.stderr);
  }
  const before = await runner.captureRepositoryInventory({projectRoot: fixture});
  await writeFile(join(fixture, "cache", "ignored.bin"), "ignored-after\n");
  const ignoredChanged = await runner.captureRepositoryInventory({projectRoot: fixture});
  assert.notEqual(before.repository_state_digest, ignoredChanged.repository_state_digest);

  const masked = spawnSync("git", ["-C", fixture, "update-index", "--assume-unchanged", "tracked.txt"], {encoding: "utf8"});
  assert.equal(masked.status, 0, masked.stderr);
  const flagsChanged = await runner.captureRepositoryInventory({projectRoot: fixture});
  assert.notEqual(ignoredChanged.repository_state_digest, flagsChanged.repository_state_digest);

  await assert.rejects(
    runner.captureRepositoryInventory({projectRoot: fixture, maximumBytes: 16}),
    (error) => error?.code === "inventory_budget_exceeded"
  );
});

test("checked-in JSON Schema is the validator for healthy conditions and additional properties", async () => {
  const runner = await importRunner();
  const report = await runWithHealthOverride((_provider, _model, health) => health);
  const extra = structuredClone(report);
  extra.cases[0].forged = true;
  const missingHealthy = structuredClone(report);
  delete missingHealthy.cases[0].healthy;

  assert.ok(runner.validateNativeTierEvidence(extra).some((error) => error.includes("additionalProperties")));
  assert.ok(runner.validateNativeTierEvidence(missingHealthy).some((error) => error.includes("required")));
  assert.equal(runner.nativeTierEvidenceSchemaId(), "https://github.com/zhaogewudi666/codex-agent-team/schemas/native-canary-evidence.schema.json");
});

test("adapter shutdown requires exact closed true", async () => {
  const {runNativeTierCanaries} = await importRunner();
  let inventoryIndex = 0;
  const report = await runNativeTierCanaries({
    argv: ["--claude-model", "claude-opus-5", "--grok-model", "grok-4.5", "--allow-subset"],
    env: {},
    loadBuildIdentity: async () => build,
    captureRepositoryInventory: async () => inventories[inventoryIndex++],
    createProvider: async ({provider}) => ({
      health: async ({model}) => successfulHealth(provider, model),
      close: async () => provider === "claude" ? {closed: false} : {closed: true}
    })
  });

  assert.equal(report.cases[0].healthy, false);
  assert.deepEqual(report.cases[0].failure, {code: "adapter_close_unproved", stage: "close", category: "transport"});
});

test("post-inventory failure preserves all case receipts and reports unproven repository scope", async () => {
  const {runNativeTierCanaries} = await importRunner();
  let calls = 0;
  const report = await runNativeTierCanaries({
    argv: ["--claude-model", "claude-opus-5", "--grok-model", "grok-4.5", "--allow-subset"],
    env: {},
    loadBuildIdentity: async () => build,
    captureRepositoryInventory: async () => {
      calls += 1;
      if (calls === 1) return inventories[0];
      throw new Error("/private/repository path must not print");
    },
    createProvider: async ({provider}) => ({
      health: async ({model}) => successfulHealth(provider, model),
      close: async () => ({closed: true})
    })
  });

  assert.equal(report.healthy, false);
  assert.equal(report.cases.length, 2);
  assert.ok(report.cases.every(({healthy}) => healthy));
  assert.deepEqual(report.repository_scope, {
    before: inventories[0],
    after: null,
    unchanged: false,
    proven: false,
    failure: "inventory_capture_failed",
    drift: null
  });
  assert.ok(report.failure_codes.includes("post_inventory_failed"));
  assert.doesNotMatch(JSON.stringify(report), /private|repository path/);
});

test("public health failures retain a bounded taxonomy and claim attestation source only when present", async () => {
  const report = await runWithHealthOverride((provider, _model, health) => {
    if (provider === "claude") {
      return {
        healthy: false,
        provider: "claude-code",
        error: {failure_reason: "authentication", message: "token=must-not-print"}
      };
    }
    return health;
  });

  assert.deepEqual(report.cases[0].failure, {
    code: "provider_authentication",
    stage: "health",
    category: "authentication",
    failure_reason: "authentication",
    retryability: "after_external_resolution"
  });
  assert.equal(report.cases[0].provider_attestation_source, "unavailable");
  assert.doesNotMatch(JSON.stringify(report), /must-not-print|token=/);
});

test("catalog-complete coverage is fresh, digest-bound, exact, and one-to-one with candidate cases", async () => {
  const {runNativeTierCanaries} = await importRunner();
  let inventoryIndex = 0;
  const catalog = freshCatalog();
  const report = await runNativeTierCanaries({
    argv: [
      "--catalog-file", "catalog.json",
      "--claude-model", "claude-opus-5",
      "--grok-model", "grok-4.5"
    ],
    env: {},
    clock: {now: () => Date.parse("2026-08-12T00:05:00.000Z")},
    loadCatalogManifest: async () => catalog,
    loadBuildIdentity: async () => build,
    captureRepositoryInventory: async () => inventories[inventoryIndex++],
    createProvider: async ({provider}) => ({
      health: async ({model}) => successfulHealth(provider, model),
      close: async () => ({closed: true})
    })
  });

  assert.equal(report.healthy, true);
  assert.deepEqual(report.coverage, {
    mode: "catalog_complete",
    catalog_coverage_complete: true,
    task10_complete: true,
    catalog_digest: catalog.digest,
    catalog_age_ms: 300000
  });
  assert.deepEqual(report.cases.map(({catalog_tier, catalog_digest}) => ({catalog_tier, catalog_digest})), [
    {catalog_tier: "frontier", catalog_digest: catalog.digest},
    {catalog_tier: "frontier", catalog_digest: catalog.digest}
  ]);
});

test("missing catalog requires explicit subset mode and subset mode cannot claim Task10 completion", async () => {
  const {runNativeTierCanaries} = await importRunner();
  const common = {
    env: {},
    loadBuildIdentity: async () => build,
    captureRepositoryInventory: async () => inventories[0],
    createProvider: async ({provider}) => ({
      health: async ({model}) => successfulHealth(provider, model),
      close: async () => ({closed: true})
    })
  };
  await assert.rejects(runNativeTierCanaries({
    ...common,
    argv: ["--claude-model", "claude-opus-5", "--grok-model", "grok-4.5"]
  }), (error) => error?.code === "catalog_required");

  const subset = await runNativeTierCanaries({
    ...common,
    argv: ["--allow-subset", "--claude-model", "claude-opus-5", "--grok-model", "grok-4.5"]
  });
  assert.equal(subset.healthy, false);
  assert.deepEqual(subset.coverage, {
    mode: "explicit_subset",
    catalog_coverage_complete: false,
    task10_complete: false,
    catalog_digest: null,
    catalog_age_ms: null
  });
  assert.ok(subset.failure_codes.includes("catalog_subset_only"));
});

test("catalog-bound CLI rejects sensitive and unrecognized raw candidates without echo or adapter startup", async () => {
  const runner = await importRunner();
  const fixtures = [
    {value: `hf_${"a".repeat(32)}`, code: "candidate_model_sensitive", source: "env"},
    {value: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJtb2RlbCJ9.signature", code: "candidate_model_sensitive"},
    {value: "../../private-model", code: "candidate_model_sensitive"},
    {value: "claude/models/private", code: "candidate_model_sensitive"},
    {value: "claude-password-secret", code: "candidate_model_sensitive"},
    {value: "claude-opus-5\u0000secret", code: "candidate_model_sensitive"},
    {value: "claude-sonnet-not-in-catalog", code: "candidate_model_unrecognized"}
  ];
  for (const fixture of fixtures) {
    const writes = [];
    let starts = 0;
    const exitCode = await runner.runNativeTierCanariesCli({
      argv: [
        "--catalog-file", "catalog.json",
        ...(fixture.source === "env" ? [] : ["--claude-model", fixture.value]),
        "--grok-model", "grok-4.5"
      ],
      env: fixture.source === "env" ? {CODEX_AGENT_TEAM_CLAUDE_MODEL: fixture.value} : {},
      stdout: {write: (value) => writes.push(value)},
      dependencies: {
        ...canonicalCatalogOptions(),
        loadBuildIdentity: async () => build,
        captureRepositoryInventory: async () => inventories[0],
        createProvider: async () => { starts += 1; }
      }
    });
    assert.equal(exitCode, 1);
    assert.equal(starts, 0);
    assert.equal(writes.length, 1);
    assert.doesNotMatch(writes[0], new RegExp(fixture.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    const report = JSON.parse(writes[0]);
    assert.deepEqual(report.failure_codes, [fixture.code]);
    assert.deepEqual(report.candidates, {claude: [], grok: []});
    assert.equal(report.coverage.task10_complete, false);
  }
});

test("catalog date-time fields require semantically valid RFC3339 timestamps", async () => {
  const runner = await importRunner();
  const malformedCatalogs = [
    freshCatalog({generated_at: "2026-08-12"}),
    freshCatalog({entries: freshCatalog().entries.map((entry, index) => index === 0 ? {...entry, observed_at: "2026-08-12"} : entry)}),
    freshCatalog({entries: freshCatalog().entries.map((entry, index) => index === 0 ? {...entry, released_at: "2026-08-12"} : entry)}),
    freshCatalog({entries: freshCatalog().entries.map((entry, index) => index === 0 ? {...entry, released_at: "2026-02-30T00:00:00Z"} : entry)}),
    freshCatalog({generated_at: "2026-08-12T00:00:00+24:00"}),
    freshCatalog({generated_at: "2026-08-12T00:00:60Z"}),
    freshCatalog({generated_at: "2016-12-31T23:58:60Z"})
  ];
  for (const catalogWithoutDigest of malformedCatalogs) {
    const body = {...catalogWithoutDigest};
    delete body.digest;
    const catalog = {...body, digest: catalogDigest(body)};
    const writes = [];
    let starts = 0;
    const exitCode = await runner.runNativeTierCanariesCli({
      argv: withCatalog(["--claude-model", "claude-opus-5", "--grok-model", "grok-4.5"]),
      env: {},
      stdout: {write: (value) => writes.push(value)},
      dependencies: {
        clock: {now: () => Date.parse("2026-08-12T00:05:00.000Z")},
        loadCatalogManifest: async () => catalog,
        loadBuildIdentity: async () => build,
        captureRepositoryInventory: async () => inventories[0],
        createProvider: async () => { starts += 1; }
      }
    });
    assert.equal(exitCode, 1);
    assert.equal(starts, 0);
    assert.equal(JSON.parse(writes[0]).coverage.task10_complete, false);
  }
});

test("typed and Grok string health errors preserve exact public class and retryability without raw text", async () => {
  const typed = await runWithHealthOverride((provider, _model, health) => provider === "claude"
    ? {
        healthy: false,
        provider: "claude-code",
        error: {
          class: "permission",
          failure_reason: "permission",
          retryability: "fresh_session",
          message: "token=must-not-print"
        }
      }
    : health);
  assert.deepEqual(typed.cases[0].failure, {
    code: "provider_permission",
    stage: "health",
    category: "permission",
    failure_reason: "permission",
    retryability: "fresh_session"
  });
  assert.doesNotMatch(JSON.stringify(typed), /must-not-print|token=/);

  const grokString = await runWithHealthOverride((provider, _model, health) => provider === "grok"
    ? {healthy: false, provider: "grok-build", error: "Grok configuration failure token=must-not-print"}
    : health);
  assert.deepEqual(grokString.cases[1].failure, {
    code: "provider_configuration",
    stage: "health",
    category: "configuration",
    failure_reason: "provider_unknown",
    retryability: "unknown"
  });
  assert.doesNotMatch(JSON.stringify(grokString), /must-not-print|token=/);
});

test("Grok diagnostic strings retain exact balance quota rate and budget failure reasons", async () => {
  const runner = await importRunner();
  const fixtures = [
    ["Grok account balance is exhausted token=must-not-print", "balance_exhausted", "after_external_resolution"],
    ["Grok usage quota has been exhausted token=must-not-print", "quota_exhausted", "after_external_resolution"],
    ["Grok rate limit exceeded token=must-not-print", "rate_limited", "backoff"],
    ["Grok immutable budget timeout token=must-not-print", "budget_timeout", "fresh_session"]
  ];
  for (const [diagnostic, failureReason, retryability] of fixtures) {
    const report = await runWithHealthOverride((provider, _model, health) => provider === "grok"
      ? {healthy: false, provider: "grok-build", error: diagnostic}
      : health);
    assert.equal(report.healthy, false);
    assert.equal(report.coverage.task10_complete, false);
    assert.deepEqual(report.cases.map(({provider, healthy}) => ({provider, healthy})), [
      {provider: "claude-code", healthy: true},
      {provider: "grok-build", healthy: false}
    ]);
    assert.deepEqual(report.cases[1].failure, {
      code: failureReason === "budget_timeout" ? "provider_timeout" : "provider_budget",
      stage: "health",
      category: failureReason === "budget_timeout" ? "timeout" : "budget",
      failure_reason: failureReason,
      retryability
    });
    assert.deepEqual(report.failure_codes, []);
    assert.deepEqual(runner.validateNativeTierEvidence(report), []);
    assert.doesNotMatch(JSON.stringify(report), /must-not-print|token=/);
  }
});

test("typed code fields map through the provider contract at every public nesting level", async () => {
  const runner = await importRunner();
  const fixtures = [
    {code: "invalid_api_key"},
    {provider_error_code: "invalid_api_key"},
    {code: "INVALID_API_KEY"},
    {payload: {provider_error_code: "invalid_api_key"}},
    {payload: {error: {provider_error_code: "invalid_api_key"}}},
    {error: {code: "invalid_api_key"}},
    {error: {payload: {provider_error_code: "invalid_api_key"}}},
    {error: {payload: {error: {provider_error_code: "invalid_api_key"}}}}
  ];
  for (const typed of fixtures) {
    const report = await runWithHealthOverride((provider, _model, health) => provider === "claude"
      ? {healthy: false, provider: "claude-code", message: "token=must-not-print", ...typed}
      : health);
    assert.deepEqual(report.cases[0].failure, {
      code: "provider_authentication",
      stage: "health",
      category: "authentication",
      failure_reason: "authentication",
      retryability: "after_external_resolution"
    });
    assert.deepEqual(runner.validateNativeTierEvidence(report), []);
    assert.doesNotMatch(JSON.stringify(report), /must-not-print|token=/);
  }

  const separateClass = await runWithHealthOverride((provider, _model, health) => provider === "claude"
    ? {
        healthy: false,
        provider: "claude-code",
        error: {class: "configuration", provider_error_code: "invalid_api_key"}
      }
    : health);
  assert.deepEqual(separateClass.cases[0].failure, {
    code: "provider_authentication",
    stage: "health",
    category: "authentication",
    failure_reason: "authentication",
    retryability: "after_external_resolution"
  });

  const globalConflict = await runWithHealthOverride((provider, _model, health) => provider === "claude"
    ? {
        healthy: false,
        provider: "claude-code",
        class: "provider",
        failure_reason: "provider_unknown",
        retryability: "unknown",
        error: {
          code: "invalid_api_key",
          failure_reason: "provider_unknown",
          retryability: "not_retryable",
          message: "token=must-not-print"
        }
      }
    : health);
  assert.deepEqual(globalConflict.cases[0].failure, {
    code: "provider_authentication",
    stage: "health",
    category: "authentication",
    failure_reason: "authentication",
    retryability: "after_external_resolution"
  });
  assert.deepEqual(runner.validateNativeTierEvidence(globalConflict), []);
  assert.doesNotMatch(JSON.stringify(globalConflict), /must-not-print|token=/);

  const forgedRetryability = structuredClone(globalConflict);
  forgedRetryability.cases[0].failure.retryability = "unknown";
  assert.ok(runner.validateNativeTierEvidence(forgedRetryability).length > 0);

  let ninthNestedCode = {code: "invalid_api_key"};
  for (let depth = 0; depth < 8; depth += 1) ninthNestedCode = {error: ninthNestedCode};
  const deepExactCode = await runWithHealthOverride((provider, _model, health) => provider === "claude"
    ? {healthy: false, provider: "claude-code", error: ninthNestedCode}
    : health);
  assert.deepEqual(deepExactCode.cases[0].failure, {
    code: "provider_authentication",
    stage: "health",
    category: "authentication",
    failure_reason: "authentication",
    retryability: "after_external_resolution"
  });

  let excessiveDepth = {message: "token=must-not-print"};
  for (let depth = 0; depth < 16; depth += 1) excessiveDepth = {error: excessiveDepth};
  const overflow = await runWithHealthOverride((provider, _model, health) => provider === "claude"
    ? {healthy: false, provider: "claude-code", error: excessiveDepth}
    : health);
  assert.deepEqual(overflow.cases[0].failure, {
    code: "provider_protocol",
    stage: "health",
    category: "protocol",
    failure_reason: "protocol",
    retryability: "not_retryable"
  });
  assert.deepEqual(runner.validateNativeTierEvidence(overflow), []);
  assert.doesNotMatch(JSON.stringify(overflow), /must-not-print|token=/);

  const wideTree = (depth) => depth === 0
    ? {message: "token=must-not-print"}
    : {payload: wideTree(depth - 1), error: wideTree(depth - 1)};
  const objectOverflow = await runWithHealthOverride((provider, _model, health) => provider === "claude"
    ? {healthy: false, provider: "claude-code", error: wideTree(6)}
    : health);
  assert.deepEqual(objectOverflow.cases[0].failure, {
    code: "provider_protocol",
    stage: "health",
    category: "protocol",
    failure_reason: "protocol",
    retryability: "not_retryable"
  });
  assert.doesNotMatch(JSON.stringify(objectOverflow), /must-not-print|token=/);

  const cyclic = {code: "invalid_api_key"};
  cyclic.error = cyclic;
  const cycleProtected = await runWithHealthOverride((provider, _model, health) => provider === "claude"
    ? {healthy: false, provider: "claude-code", error: cyclic}
    : health);
  assert.equal(cycleProtected.cases[0].failure.failure_reason, "authentication");
});

test("every public provider class remains exact instead of collapsing into another category", async () => {
  const fixtures = [
    ["permission", "provider_permission", "permission", "fresh_session"],
    ["timeout", "provider_timeout", "budget_timeout", "fresh_session"],
    ["configuration", "provider_configuration", "provider_unknown", "unknown"],
    ["capability", "provider_capability", "provider_unknown", "unknown"],
    ["path_boundary", "provider_path_boundary", "permission", "fresh_session"],
    ["stale_activation", "provider_stale_activation", "provider_unknown", "unknown"],
    ["cancelled", "provider_cancelled", "provider_unknown", "unknown"]
  ];
  for (const [failureClass, code, failureReason, retryability] of fixtures) {
    const report = await runWithHealthOverride((provider, _model, health) => provider === "claude"
      ? {
          healthy: false,
          provider: "claude-code",
          error: {
            class: failureClass,
            failure_reason: failureReason,
            retryability,
            message: "credential=must-not-print"
          }
        }
      : health);
    assert.deepEqual(report.cases[0].failure, {
      code,
      stage: "health",
      category: failureClass,
      failure_reason: failureReason,
      retryability
    });
    assert.doesNotMatch(JSON.stringify(report), /must-not-print|credential=/);
  }
});

test("non-contract typed reasons normalize conservatively without changing the public class", async () => {
  const fixtures = [
    ["configuration", "provider_configuration", "provider_unknown", "unknown", "protocol configuration failed"],
    ["capability", "provider_capability", "provider_unknown", "unknown", "permission capability unavailable"],
    ["path_boundary", "provider_path_boundary", "permission", "fresh_session", "outside frozen path"],
    ["stale_activation", "provider_stale_activation", "provider_unknown", "unknown", "identity version mismatch"],
    ["cancelled", "provider_cancelled", "provider_unknown", "unknown", "transport aborted"]
  ];
  for (const [failureClass, code, failureReason, retryability, message] of fixtures) {
    const report = await runWithHealthOverride((provider, _model, health) => provider === "claude"
      ? {
          healthy: false,
          provider: "claude-code",
          error: {class: failureClass, failure_reason: failureClass, message}
        }
      : health);
    assert.deepEqual(report.cases[0].failure, {
      code,
      stage: "health",
      category: failureClass,
      failure_reason: failureReason,
      retryability
    });
    assert.doesNotMatch(JSON.stringify(report), new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
});

test("runtime failure reasons are sourced from the checked-in nine-value provider contract", async () => {
  const runner = await importRunner();
  assert.deepEqual(runner.nativeTierPublicFailureTaxonomy().failure_reasons, [
    "authentication",
    "balance_exhausted",
    "quota_exhausted",
    "rate_limited",
    "budget_timeout",
    "transport",
    "protocol",
    "permission",
    "provider_unknown"
  ]);

  const report = await runWithHealthOverride((provider, _model, health) => provider === "claude"
    ? {healthy: false, provider: "claude-code", error: {class: "configuration"}}
    : health);
  assert.deepEqual(runner.validateNativeTierEvidence(report), []);
  const forged = structuredClone(report);
  forged.cases[0].failure.failure_reason = "configuration";
  assert.ok(runner.validateNativeTierEvidence(forged).some((error) => /:enum$|:oneOf$/.test(error)));
});

test("catalog date-time accepts lowercase RFC3339 and leap seconds", async () => {
  const {runNativeTierCanaries} = await importRunner();
  const accepted = [
    {
      catalog: freshCatalog({
        generated_at: "2026-08-12t00:00:00z",
        entries: freshCatalog().entries.map((entry) => ({
          ...entry,
          released_at: "2026-08-01t00:00:00z",
          observed_at: "2026-08-12t00:00:00z"
        }))
      }),
      now: Date.parse("2026-08-12T00:05:00Z")
    },
    {
      catalog: freshCatalog({
        generated_at: "2016-12-31T23:59:60Z",
        entries: freshCatalog().entries.map((entry) => ({
          ...entry,
          released_at: "2016-12-01T00:00:00Z",
          observed_at: "2016-12-31T23:59:60Z"
        }))
      }),
      now: Date.parse("2017-01-01T00:04:59Z")
    },
    {
      catalog: freshCatalog({
        generated_at: "2017-01-01T00:59:60+01:00",
        entries: freshCatalog().entries.map((entry) => ({
          ...entry,
          released_at: "2016-12-01T00:00:00Z",
          observed_at: "2016-12-31T18:59:60-05:00"
        }))
      }),
      now: Date.parse("2017-01-01T00:04:59Z")
    }
  ];
  for (const fixture of accepted) {
    const body = {...fixture.catalog};
    delete body.digest;
    const catalog = {...body, digest: catalogDigest(body)};
    let inventoryIndex = 0;
    let starts = 0;
    const report = await runNativeTierCanaries({
      argv: withCatalog(["--claude-model", "claude-opus-5", "--grok-model", "grok-4.5"]),
      env: {},
      clock: {now: () => fixture.now},
      loadCatalogManifest: async () => catalog,
      loadBuildIdentity: async () => build,
      captureRepositoryInventory: async () => inventories[inventoryIndex++],
      createProvider: async ({provider}) => {
        starts += 1;
        return {
          health: async ({model}) => successfulHealth(provider, model),
          close: async () => ({closed: true})
        };
      }
    });
    assert.equal(starts, 2);
    assert.equal(report.healthy, true);
    assert.equal(report.coverage.task10_complete, true);
  }
});

test("Task10 completion requires both catalog coverage and every successful canary", async () => {
  const runner = await importRunner();
  const report = await runWithHealthOverride((provider, _model, health) => provider === "claude"
    ? {healthy: false, provider: "claude-code", error: {class: "authentication", retryability: "after_external_resolution"}}
    : health);

  assert.equal(report.coverage.catalog_coverage_complete, true);
  assert.equal(report.coverage.task10_complete, false);
  assert.equal(report.healthy, false);

  const forged = structuredClone(report);
  forged.coverage.task10_complete = true;
  assert.ok(runner.validateNativeTierEvidence(forged).some((error) => error.endsWith(":const")));
});
