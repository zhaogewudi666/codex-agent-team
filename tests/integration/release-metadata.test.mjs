import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";

import {verifyReleaseTag} from "../../scripts/verify-release-tag.mjs";
import {parseNativeCanaryAttestation} from "../../scripts/verify-native-release-tag.mjs";

const read = (path) => readFile(new URL(`../../${path}`, import.meta.url), "utf8");

test("public documentation is bilingual and MIT licensed", async () => {
  const [chinese, english, license, security] = await Promise.all([
    read("README.md"),
    read("README.en.md"),
    read("LICENSE"),
    read("SECURITY.md")
  ]);
  assert.match(chinese, /README\.en\.md/);
  assert.match(english, /README\.md/);
  assert.match(license, /MIT License/);
  assert.match(security, /Codex is the sole orchestrator/);
});

test("third-party attribution binds the reviewed Grok baseline", async () => {
  const notices = await read("THIRD_PARTY_NOTICES.md");
  assert.match(notices, /Walvez\/grok-subagent/);
  assert.match(notices, /v0\.3\.1/);
  assert.match(notices, /a4ce05a7e0da3e94f1f64f68b055a871a68e3174/);
  assert.match(notices, /MIT/);
  assert.match(notices, /Copyright \(c\) 2026 Walvez/);
  assert.match(notices, /Permission is hereby granted/);
});

test("release tag is bound to package and plugin manifest versions", async () => {
  assert.deepEqual(await verifyReleaseTag("v0.3.1"), {tag: "v0.3.1", version: "0.3.1"});
  await assert.rejects(verifyReleaseTag("v0.3.0"), /must be v0\.3\.1/);
  await assert.rejects(verifyReleaseTag("v0.2.2"), /must be v0\.3\.1/);
  await assert.rejects(verifyReleaseTag("v0.2.1"), /must be v0\.3\.1/);
});

test("source identity is local 0.3.1 while public install stays pinned to v0.2.2", async () => {
  const [packageJson, manifest, chinese, english] = await Promise.all([
    read("package.json").then(JSON.parse),
    read(".codex-plugin/plugin.json").then(JSON.parse),
    read("README.md"),
    read("README.en.md")
  ]);
  assert.equal(packageJson.version, "0.3.1");
  assert.equal(manifest.version, "0.3.1");
  assert.match(chinese, /0\.3\.1/);
  assert.match(english, /0\.3\.1/);
  assert.match(chinese, /未发布的源码候选版本/);
  assert.match(english, /unpublished source candidate/);
  assert.match(chinese, /--ref v0\.2\.2/);
  assert.match(english, /--ref v0\.2\.2/);
  assert.doesNotMatch(chinese, /--ref v0\.3\.1/);
  assert.doesNotMatch(english, /--ref v0\.3\.1/);
});

test("native release attestation binds both providers to the exact commit", () => {
  const commit = "a".repeat(40);
  const message = [
    "Codex Agent Team v0.2.0",
    "",
    "Native-Canary-Schema: 1",
    `Native-Canary-Commit: ${commit}`,
    "Native-Canary-Run-UTC: 2026-08-01T10:00:00Z",
    "Native-Canary-Claude: PASS",
    "Native-Canary-Claude-Version: 2.1.220",
    "Native-Canary-Claude-Model: claude-exact-model",
    "Native-Canary-Grok: PASS",
    "Native-Canary-Grok-Version: 0.2.118",
    "Native-Canary-Grok-Model: grok-4.5",
    "Native-Canary-Inherited-MCP: 0"
  ].join("\n");
  const parsed = parseNativeCanaryAttestation(message, {expectedCommit: commit});
  assert.equal(parsed.claude, "PASS");
  assert.equal(parsed.grok, "PASS");
  assert.equal(parsed.inherited_mcp, "0");
  assert.throws(() => parseNativeCanaryAttestation(message.replace("Native-Canary-Grok: PASS", "Native-Canary-Grok: FAIL"), {expectedCommit: commit}), /both providers/);
  assert.throws(() => parseNativeCanaryAttestation(message, {expectedCommit: "b".repeat(40)}), /does not match/);
});

test("release workflow never overwrites existing assets", async () => {
  const workflow = await read(".github/workflows/release.yml");
  assert.match(workflow, /verify:release-tag/);
  assert.match(workflow, /verify:native-release-tag/);
  assert.match(workflow, /cmp dist\/SHA256SUMS/);
  assert.doesNotMatch(workflow, /--clobber/);
});

test("release build and publication use separate least-privilege jobs", async () => {
  const workflow = await read(".github/workflows/release.yml");
  assert.match(workflow, /build:\s*[\s\S]*?permissions:\s*\n\s+contents: read/);
  assert.match(workflow, /publish:\s*[\s\S]*?needs: build[\s\S]*?permissions:\s*\n\s+contents: write/);
  assert.match(workflow, /persist-credentials: false/);
  assert.match(workflow, /git fetch --force origin "refs\/tags\/\$\{GITHUB_REF_NAME\}:refs\/tags\/\$\{GITHUB_REF_NAME\}"/);
  assert.match(workflow, /merge-base --is-ancestor "\$GITHUB_SHA" "origin\/main"/);
});

test("GitHub Actions are pinned to reviewed commits", async () => {
  const [ci, release] = await Promise.all([
    read(".github/workflows/ci.yml"),
    read(".github/workflows/release.yml")
  ]);
  for (const workflow of [ci, release]) {
    assert.doesNotMatch(workflow, /uses:\s+actions\/[\w-]+@v\d+/);
    for (const reference of workflow.matchAll(/uses:\s+actions\/[\w-]+@([^\s#]+)/g)) {
      assert.match(reference[1], /^[a-f0-9]{40}$/);
    }
  }
});

test("CI covers Linux, macOS, and Windows without provider credentials", async () => {
  const ci = await read(".github/workflows/ci.yml");
  for (const runner of ["ubuntu-latest", "macos-latest", "windows-latest"]) assert.match(ci, new RegExp(runner));
  assert.doesNotMatch(ci, /ANTHROPIC_API_KEY|XAI_API_KEY|GROK_API_KEY/);
});
