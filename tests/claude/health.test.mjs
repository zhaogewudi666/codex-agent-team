// Frozen contract: health() must report the official CLI identity without
// falling back to another provider, model, or binary.

import assert from "node:assert/strict";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";

import { FakeClaudeCli, flagValue, hasFlag, streamEvents, toolNames } from "./helpers/fake-claude-cli.mjs";
import { assertSanitizedErrorPayload, createProviderUnderTest } from "./helpers/provider.mjs";
import { CLAUDE_MODEL } from "./helpers/task-packet.mjs";
import {computeNativeWriterOwnedPathsDigest, computeNativeWriterProofDigest} from "../../src/shared/native-canary.mjs";

const FIRST_MARKER = "CODEX_AGENT_TEAM_CLAUDE_OK";
const SECOND_MARKER = "CODEX_AGENT_TEAM_CLAUDE_CONTINUATION_OK";

async function waitForTurn(child, count) {
  if (child.stdinLines.length < count) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.stdin.off("data", onData);
        reject(new Error(`timed out waiting for native turn ${count}`));
      }, 1_000);
      const onData = () => {
        if (child.stdinLines.length < count) return;
        clearTimeout(timer);
        child.stdin.off("data", onData);
        resolve();
      };
      child.stdin.on("data", onData);
      onData();
    });
  }
  assert.equal(child.stdinLines.length, count, `expected ${count} delivered native turns`);
}

function scriptTwoTurnCanary(cli, {secondFails = false, exitOnFinish = true, onFinish = null} = {}) {
  cli.onLaunch(async (child, launch) => {
    if (!exitOnFinish) {
      child.kill = (signal = "SIGTERM") => {
        child.killed = true;
        child.signals.push(signal);
        return true;
      };
    }
    const init = () => streamEvents.init({
      model: flagValue(launch.args, "--model"),
      cwd: launch.cwd,
      tools: toolNames(launch.args, "--tools"),
      mcpServers: [{name: "repo", status: "connected"}],
      agents: ["bounded-reader"]
    });
    await child.emitEvent(init());
    await child.emitEvent(streamEvents.resultSuccess({result: FIRST_MARKER}));
    await waitForTurn(child, 2);
    await child.emitEvent(init());
    await child.emitEvent(secondFails
      ? streamEvents.resultError({message: "continuation failed"})
      : streamEvents.resultSuccess({result: SECOND_MARKER}));
    if (exitOnFinish) {
      child.stdin.on("finish", () => {
        void Promise.resolve(onFinish?.()).then(() => child.exit(0));
      });
    }
  });
}

test("health probes the official Claude Code CLI and reports zero inherited MCP servers", async () => {
  const cli = new FakeClaudeCli();
  cli.scriptVersion("1.2.3");
  const provider = await createProviderUnderTest({ cli });

  const health = await provider.health();

  assert.equal(cli.launches.length, 1, "health must probe the CLI exactly once");
  assert.equal(cli.lastLaunch.command, "claude", "the official Claude Code CLI binary is required");
  assert.ok(hasFlag(cli.argsOf(), "--version"), "health must ask the CLI for its version");
  assert.equal(cli.lastLaunch.shell ?? false, false, "the CLI must never be launched through a shell");

  assert.equal(health.provider, "claude-code");
  assert.equal(health.healthy, true);
  assert.equal(health.available, true);
  assert.equal(health.provider_version, "1.2.3");
  assert.equal(health.protocol, "stream-json");
  assert.equal(health.inherited_mcp_count, 0);
  assert.equal(health.error ?? null, null);
  assert.equal(health.candidate_kind, "external-provider");
  assert.deepEqual(health.capabilities, {
    operations: ["readonly", "worker", "ask", "review", "challenge"],
    model_policy: "packet-exact",
    version_policy: "detected-no-exact-pin",
    continuations: ["poll", "restart-with-handoff"],
    repo_tools: ["search", "test", "lint", "build", "diff", "typecheck"],
    claude_flags: {
      enabled: ["autocompact", "include-partial-messages", "forward-subagent-text", "prompt-suggestions=false"],
      excluded: ["bare", "background", "json-schema", "ultrareview"]
    }
  });
  assert.deepEqual(health.health_evidence, {
    cli_probe: "passed",
    native_canary: "not_requested",
    continuation_canary: "not_requested",
    proven_operations: []
  });
});

test("health honours an explicit CLI path without inventing a fallback binary", async () => {
  const cli = new FakeClaudeCli();
  cli.scriptVersion("2.0.0");
  const provider = await createProviderUnderTest({ cli, cliPath: "/opt/claude-code/bin/claude" });

  await provider.health();

  assert.equal(cli.lastLaunch.command, "/opt/claude-code/bin/claude");
  assert.doesNotMatch(
    `${cli.lastLaunch.command} ${cli.argsText()}`,
    /npx|opencode|opencodex|openrouter|grok/i,
    "no alternative runner or provider may be substituted"
  );
});

test("health reports a missing CLI as unavailable with a sanitized configuration error", async () => {
  const cli = new FakeClaudeCli();
  cli.scriptMissingBinary();
  const provider = await createProviderUnderTest({ cli });

  const health = await provider.health();

  assert.equal(health.available, false, "health must stay diagnostic instead of throwing");
  assert.equal(health.healthy, false);
  assert.equal(health.provider_version ?? null, null);
  assert.equal(health.inherited_mcp_count, 0);
  assertSanitizedErrorPayload(health.error, { method: "health", errorClass: "configuration" });
});

test("health never negotiates MCP servers", async () => {
  const cli = new FakeClaudeCli();
  cli.scriptVersion("1.2.3");
  const provider = await createProviderUnderTest({ cli });

  await provider.health();

  const mcpConfig = flagValue(cli.argsOf(), "--mcp-config");
  if (mcpConfig !== null) {
    assert.deepEqual(JSON.parse(mcpConfig), { mcpServers: {} });
  }
  assert.doesNotMatch(cli.argsText(), /--dangerously-skip-permissions/);
});

test("native health runs a bounded authenticated canary with the exact model and packet-bound MCP", async () => {
  const cli = new FakeClaudeCli();
  cli.scriptVersion("2.1.220");
  scriptTwoTurnCanary(cli);
  const provider = await createProviderUnderTest({
    cli,
    nativeModel: CLAUDE_MODEL,
    nativeCanaryCwd: process.cwd(),
    nativeTimeoutSeconds: 30
  });

  const health = await provider.health({native: true});

  assert.equal(health.healthy, true);
  assert.equal(health.native_canary.status, "running");
  assert.equal(health.native_canary.attestation.model, CLAUDE_MODEL);
  assert.equal(health.native_canary.attestation.inherited_mcp_count, 0);
  assert.equal(health.continuation_canary.session_id, health.native_canary.session_id);
  assert.equal(health.continuation_canary.response, SECOND_MARKER);
  assert.equal(health.continuation_canary.status, "completed");
  assert.equal(health.continuation_canary.provider_status, "completed");
  assert.equal(health.continuation_canary.terminal, true);
  assert.equal(health.continuation_canary.error, null);
  assert.deepEqual(health.capabilities.continuations, ["poll", "restart-with-handoff", "send"]);
  assert.deepEqual(health.continuation_proof, {
    provider: "claude-code",
    provider_version: "2.1.220",
    model: CLAUDE_MODEL,
    protocol: "stream-json",
    same_session_send: true
  });
  assert.deepEqual(health.health_evidence, {
    cli_probe: "passed",
    native_canary: "passed",
    continuation_canary: "passed",
    proven_operations: ["readonly"]
  });
  assert.equal(cli.launches.length, 2);
  assert.deepEqual(await provider.list(), {sessions: []});
});

test("Claude native health withholds send when graceful close cannot prove process quiescence", async () => {
  const cli = new FakeClaudeCli();
  cli.scriptVersion("2.1.220");
  scriptTwoTurnCanary(cli, {exitOnFinish: false});
  const provider = await createProviderUnderTest({
    cli,
    nativeModel: CLAUDE_MODEL,
    nativeCanaryCwd: process.cwd(),
    nativeTimeoutSeconds: 30,
    killGraceMs: 1
  });

  const health = await provider.health({native: true});

  assert.equal(health.healthy, true);
  assert.equal(health.health_evidence.native_canary, "passed");
  assert.equal(health.health_evidence.continuation_canary, "failed");
  assert.deepEqual(health.capabilities.continuations, ["poll", "restart-with-handoff"]);
  assert.equal(Object.hasOwn(health, "continuation_proof"), false);
  assert.equal(health.continuation_canary.status, "failed");
  assert.equal(health.continuation_canary.terminal, true);
  assert.ok(health.continuation_canary.error);
});

test("Claude native health rechecks the read-only directory after graceful close", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "claude-native-close-digest-"));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  const cli = new FakeClaudeCli();
  cli.scriptVersion("2.1.220");
  scriptTwoTurnCanary(cli, {
    onFinish: () => writeFile(join(cwd, "late-mutation.txt"), "changed during close")
  });
  const provider = await createProviderUnderTest({
    cli,
    nativeModel: CLAUDE_MODEL,
    nativeCanaryCwd: cwd,
    nativeTimeoutSeconds: 30,
    killGraceMs: 1
  });

  const health = await provider.health({native: true});

  assert.equal(health.healthy, true);
  assert.equal(health.health_evidence.native_canary, "passed");
  assert.equal(health.health_evidence.continuation_canary, "failed");
  assert.equal(health.continuation_canary.status, "completed");
  assert.equal(health.continuation_canary.error, null);
  assert.deepEqual(health.capabilities.continuations, ["poll", "restart-with-handoff"]);
  assert.equal(Object.hasOwn(health, "continuation_proof"), false);
  assert.equal(health.continuation_error.provider_error_code, "native_canary_mutated_fixture");
});

test("native health accepts a per-call model without mutating provider defaults", async () => {
  const perCallModel = "claude-per-call-canary-model";
  const cli = new FakeClaudeCli();
  const scriptNativeCanary = () => {
    cli.scriptVersion("2.1.220");
    scriptTwoTurnCanary(cli);
  };
  scriptNativeCanary();
  const provider = await createProviderUnderTest({
    cli,
    nativeModel: CLAUDE_MODEL,
    nativeCanaryCwd: process.cwd(),
    nativeTimeoutSeconds: 30
  });

  const health = await provider.health({native: true, model: perCallModel});

  assert.equal(health.healthy, true);
  assert.equal(health.native_canary.attestation.model, perCallModel);
  assert.equal(flagValue(cli.launches[1].args, "--model"), perCallModel);

  scriptNativeCanary();
  const fallback = await provider.health({native: true});
  assert.equal(fallback.healthy, true);
  assert.equal(fallback.native_canary.attestation.model, CLAUDE_MODEL);
  assert.equal(flagValue(cli.launches[3].args, "--model"), CLAUDE_MODEL);
});

test("native worker health extends readonly proof through one provider-owned canary", async () => {
  const cli = new FakeClaudeCli();
  cli.scriptVersion("2.1.227");
  scriptTwoTurnCanary(cli);
  const calls = [];
  let proof = null;
  const provider = await createProviderUnderTest({
    cli,
    nativeCanaryCwd: process.cwd(),
    nativeWriterCanary: async (input) => {
      calls.push(input);
      const body = {
        proof_version: 1, operation: "worker", provider: input.provider, provider_version: input.providerVersion,
        model: input.model, protocol: input.protocol, plugin_version: input.buildInfo.version, build_commit: input.buildInfo.commit,
        facade_digest: input.buildInfo.digest, packet_digest: "1".repeat(64), base_sha: "2".repeat(40),
        worktree_identity_digest: "3".repeat(64), owned_paths: ["src/value.mjs"], owned_paths_digest: computeNativeWriterOwnedPathsDigest(),
        acceptance_digest: "5".repeat(64), final_result_digest: "6".repeat(64), deliberate_mcp_servers: ["repo"], same_session_turns: 2
      };
      proof = {...body, proof_digest: computeNativeWriterProofDigest(body)};
      return proof;
    }
  });
  const health = await provider.health({native: true, model: "claude-opus-5", operation: "worker"});

  assert.equal(health.healthy, true);
  assert.equal(health.health_evidence.worker_canary, "passed");
  assert.deepEqual(health.health_evidence.proven_operations, ["readonly", "worker"]);
  assert.deepEqual(health.writer_proof, proof);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].provider, "claude-code");
  assert.equal(calls[0].model, "claude-opus-5");
  assert.equal(calls[0].providerVersion, "2.1.227");
});

test("Claude keeps an invalid candidate writer proof private on health failure", async () => {
  const cli = new FakeClaudeCli();
  cli.scriptVersion("2.1.227");
  scriptTwoTurnCanary(cli);
  const secret = "candidate-secret-must-not-escape";
  const privatePath = "/tmp/candidate-writer-private-path";
  const provider = await createProviderUnderTest({
    cli,
    nativeCanaryCwd: process.cwd(),
    nativeWriterCanary: async () => ({
      proof_digest: "invalid",
      private_path: privatePath,
      api_token: secret,
      unbounded_candidate: "x".repeat(200_000)
    })
  });

  const health = await provider.health({native: true, model: "claude-opus-5", operation: "worker"});
  const serialized = JSON.stringify(health);
  assert.equal(health.healthy, false);
  assert.equal(health.health_evidence.worker_canary, "failed");
  assert.equal(Object.hasOwn(health, "writer_proof"), false);
  assert.doesNotMatch(serialized, /candidate-secret-must-not-escape|candidate-writer-private-path|unbounded_candidate/);
});

test("Claude health rejects writer operation without native mode and keeps readonly health write-free", async () => {
  const cli = new FakeClaudeCli();
  cli.scriptVersion("2.1.227");
  let writerCalls = 0;
  const provider = await createProviderUnderTest({cli, nativeWriterCanary: async () => { writerCalls += 1; }});
  const ordinary = await provider.health();
  assert.equal(ordinary.healthy, true);
  assert.equal(writerCalls, 0);
  const invalid = await provider.health({operation: "worker"});
  assert.equal(invalid.healthy, false);
  assert.equal(invalid.error.provider_error_code, "native_writer_operation_requires_native");
  assert.equal(writerCalls, 0);
});

test("native health falls back to environment model when per-call model is absent", async () => {
  const envModel = "claude-env-canary-model";
  const previous = process.env.CODEX_AGENT_TEAM_CLAUDE_MODEL;
  process.env.CODEX_AGENT_TEAM_CLAUDE_MODEL = envModel;
  try {
    const cli = new FakeClaudeCli();
    cli.scriptVersion("2.1.220");
    scriptTwoTurnCanary(cli);
    const provider = await createProviderUnderTest({
      cli,
      nativeCanaryCwd: process.cwd(),
      nativeTimeoutSeconds: 30
    });

    const health = await provider.health({native: true});

    assert.equal(health.healthy, true);
    assert.equal(health.native_canary.attestation.model, envModel);
    assert.equal(process.env.CODEX_AGENT_TEAM_CLAUDE_MODEL, envModel);
  } finally {
    if (previous === undefined) delete process.env.CODEX_AGENT_TEAM_CLAUDE_MODEL;
    else process.env.CODEX_AGENT_TEAM_CLAUDE_MODEL = previous;
  }
});

test("a failed second native Claude turn preserves one-shot health but withholds send", async () => {
  const cli = new FakeClaudeCli();
  cli.scriptVersion("2.1.220");
  scriptTwoTurnCanary(cli, {secondFails: true});
  const provider = await createProviderUnderTest({
    cli,
    nativeModel: CLAUDE_MODEL,
    nativeCanaryCwd: process.cwd(),
    nativeTimeoutSeconds: 30
  });

  const health = await provider.health({native: true});

  assert.equal(health.healthy, true, "the successful first turn still proves readonly one-shot health");
  assert.equal(health.health_evidence.native_canary, "passed");
  assert.equal(health.health_evidence.continuation_canary, "failed");
  assert.deepEqual(health.capabilities.continuations, ["poll", "restart-with-handoff"]);
  assert.equal(Object.hasOwn(health, "continuation_proof"), false);
  assert.equal(health.error, null, "one-shot health must not carry a contradictory top-level failure");
  assert.ok(health.continuation_error, "the failed native continuation remains observable separately");
});

test("native health remains native_model_required when no exact model is available", async () => {
  const previous = process.env.CODEX_AGENT_TEAM_CLAUDE_MODEL;
  delete process.env.CODEX_AGENT_TEAM_CLAUDE_MODEL;
  try {
    const cli = new FakeClaudeCli();
    cli.scriptVersion("2.1.220");
    const provider = await createProviderUnderTest({
      cli,
      nativeCanaryCwd: process.cwd(),
      nativeTimeoutSeconds: 30
    });

    const health = await provider.health({native: true});

    assert.equal(health.healthy, false);
    assert.equal(health.available, true);
    assert.equal(health.error.provider_error_code, "native_model_required");
    assert.equal(health.health_evidence.cli_probe, "passed");
    assert.equal(health.health_evidence.native_canary, "failed");
    assert.equal(cli.launches.length, 1, "native canary must not launch without an exact model");
  } finally {
    if (previous === undefined) delete process.env.CODEX_AGENT_TEAM_CLAUDE_MODEL;
    else process.env.CODEX_AGENT_TEAM_CLAUDE_MODEL = previous;
  }
});

test("provider maps release buildInfo into every Claude attestation", async () => {
  const cli = new FakeClaudeCli();
  const provider = await createProviderUnderTest({
    cli,
    identity: null,
    buildInfo: {version: "9.8.7", commit: "c".repeat(40), digest: "d".repeat(64)}
  });
  const workspace = process.cwd();
  const packet = {
    packet_version: 1,
    task_id: "build-info-attestation",
    task_level: "L1",
    mode: "SOLVE",
    objective: "Inspect only",
    non_goals: [],
    repository: {cwd: workspace, worktree: null, base_ref: "main", base_sha: "a".repeat(40)},
    ownership: {owned_paths: [], frozen_paths: [], forbidden_paths: [], core_seams: []},
    interfaces: {summary: "test", digest: "b".repeat(64)},
    worker_grants: {allow_read: true, allow_file_edits: false, allow_local_commit: false, allow_merge: false, allow_push: false, allow_publish: false, allow_deploy: false},
    environment: {provider: "claude-code", model: CLAUDE_MODEL, operation: "readonly", bootstrap_commands: [], network_required: false},
    budget: {timeout_seconds: 30, continuation: "poll"},
    acceptance: {commands: [], expected_behavior: [], diff_constraints: []},
    forbidden_actions: ["commit", "merge", "push", "publish", "deploy", "credential changes"],
    output: {required_statuses: ["DONE"], require_verification_evidence: true}
  };

  const snapshot = await provider.spawn({packet, operation: "readonly"});
  assert.equal(snapshot.attestation.plugin_version, "9.8.7");
  assert.equal(snapshot.attestation.build_commit, "c".repeat(40));
  assert.equal(snapshot.attestation.facade_digest, "d".repeat(64));
});
