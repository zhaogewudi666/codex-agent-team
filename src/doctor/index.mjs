import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import {readCheckOnlyUpdateStatus} from "../updates/cli-runtime.mjs";

const sameBuild = (left, right) =>
  left?.version === right?.version && left?.commit === right?.commit && left?.digest === right?.digest;

const result = (id, ok, detail, remediation = null) => ({id, ok: Boolean(ok), detail, remediation});

const defaultRunCommand = async (command, args = []) => {
  const completed = spawnSync(command, args, {encoding: "utf8", timeout: 10_000});
  return {
    exitCode: completed.status ?? 1,
    stdout: completed.stdout || "",
    stderr: completed.stderr || completed.error?.message || ""
  };
};

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

export function createDoctor({
  root,
  expectedBuild,
  activeBuild = null,
  runCommand = defaultRunCommand,
  providers = {},
  updates = null,
  updateProviders = []
}) {
  const projectRoot = resolve(root);
  if (!expectedBuild) {
    throw new Error("expectedBuild is required");
  }

  return {
    async run({native = false} = {}) {
      const checks = [];
      let updateStatus = await readCheckOnlyUpdateStatus(null, {configuredProviders: updateProviders});
      try {
        const manifest = await readJson(join(projectRoot, ".codex-plugin", "plugin.json"));
        checks.push(result(
          "plugin-manifest",
          manifest.name === "codex-agent-team" && manifest.version === expectedBuild.version,
          `${manifest.name}@${manifest.version}`,
          "Install the expected plugin release."
        ));
      } catch (error) {
        checks.push(result("plugin-manifest", false, error.message, "Restore a valid plugin manifest."));
      }

      try {
        const mcpText = await readFile(join(projectRoot, ".mcp.json"), "utf8");
        const portable = !/\/Users\/|[A-Za-z]:\\\\Users\\\\|127\.0\.0\.1:10100/.test(mcpText);
        checks.push(result(
          "portable-paths",
          portable,
          portable ? "MCP configuration contains only portable paths." : "MCP configuration contains a machine-specific or retired loopback path.",
          "Use plugin-relative commands and the official provider CLI."
        ));
      } catch (error) {
        checks.push(result("portable-paths", false, error.message, "Restore .mcp.json."));
      }

      if (typeof activeBuild === "function") {
        try {
          const active = await activeBuild();
          checks.push(result(
            "active-build",
            sameBuild(active, expectedBuild),
            sameBuild(active, expectedBuild)
              ? `Active build ${active.version}/${active.commit}/${active.digest}`
              : `Expected ${JSON.stringify(expectedBuild)}, active ${JSON.stringify(active)}`,
            "Reinstall the plugin and start a fresh Codex process."
          ));
        } catch (error) {
          checks.push(result("active-build", false, error.message, "Start a fresh Codex process after installation."));
        }
      } else {
        checks.push(result(
          "source-build",
          true,
          `Source build ${expectedBuild.version}/${expectedBuild.commit}/${expectedBuild.digest}; active-process identity was not inferred.`,
          "Call agent_team_health from the active MCP process to prove activation identity."
        ));
      }

      for (const [id, command, args] of [
        ["node-version", process.execPath, ["--version"]],
        ["git-version", "git", ["--version"]]
      ]) {
        try {
          const observed = await runCommand(command, args);
          checks.push(result(id, observed.exitCode === 0, (observed.stdout || observed.stderr).trim(), `Install a supported ${id.split("-")[0]} executable.`));
        } catch (error) {
          checks.push(result(id, false, error.message, `Install a supported ${id.split("-")[0]} executable.`));
        }
      }

      for (const [name, provider] of Object.entries(providers)) {
        try {
          const health = await provider.health({native});
          const oneShotHealthy = health?.healthy === true && health?.inherited_mcp_count === 0;
          const nativeContinuationProven = native !== true || (
            health?.health_evidence?.native_canary === "passed"
            && health?.health_evidence?.continuation_canary === "passed"
            && Array.isArray(health?.capabilities?.continuations)
            && health.capabilities.continuations.includes("send")
          );
          const ok = oneShotHealthy && nativeContinuationProven;
          checks.push(result(
            `${name}-provider`,
            ok,
            JSON.stringify(health),
            `Repair the official ${name} CLI path, authentication, protocol, or empty-MCP boundary.`
          ));
        } catch (error) {
          checks.push(result(`${name}-provider`, false, error.message, `Repair the official ${name} provider before dispatch.`));
        }
      }

      if (typeof updates?.status === "function") {
        updateStatus = await readCheckOnlyUpdateStatus(updates, {configuredProviders: updateProviders});
        const configured = new Set(updateStatus.configured_providers);
        const blocked = updateStatus.status !== "available"
          || Object.entries(updateStatus.providers ?? {}).some(([provider, state]) =>
            configured.has(provider) && state?.status === "adapter_update_required");
        checks.push(result(
          "provider-update-status",
          !blocked,
          JSON.stringify(updateStatus),
          blocked ? "Repair the configured provider update identity before dispatch." : null
        ));
      }

      return {
        healthy: checks.every((check) => check.ok),
        native,
        activation_verified: checks.some((check) => check.id === "active-build" && check.ok),
        expected_build: expectedBuild,
        updates: updateStatus,
        checks
      };
    }
  };
}
