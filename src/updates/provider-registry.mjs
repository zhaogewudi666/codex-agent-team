import {execFile} from "node:child_process";
import {createHash} from "node:crypto";
import * as defaultFs from "node:fs/promises";
import {isAbsolute} from "node:path";
import {assertProviderKey} from "./provider-names.mjs";

const VERSION_PATTERN = /\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/;
const MAX_PROBE_BYTES = 256 * 1024;
const PROBE_ENV_ALLOWLIST = Object.freeze([
  "HOME", "LANG", "LC_ALL", "LC_CTYPE", "PATH", "SHELL", "SystemRoot", "SYSTEMROOT", "TMP", "TEMP", "TMPDIR"
]);

function registryError(code, message) {
  const error = new Error(message);
  error.name = "ProviderRegistryError";
  error.code = code;
  return error;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function stableStatIdentity(stat) {
  return [stat.ino ?? null, stat.size, stat.mtimeMs, stat.mode].join(":");
}

async function defaultRunProcess(command, args, options) {
  return new Promise((resolve, reject) => {
    execFile(command, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      maxBuffer: MAX_PROBE_BYTES,
      timeout: options.timeoutMs
    }, (error, stdout, stderr) => {
      if (error) {
        reject(registryError("probe_failed", "The provider identity probe failed."));
        return;
      }
      resolve({stdout, stderr, exitCode: error?.code ?? 0});
    });
  });
}

function validateArgv(argv, fallback) {
  const value = argv ?? fallback;
  if (!Array.isArray(value) || value.length > 32 || value.some((item) => typeof item !== "string" || item.length > 4096)) {
    throw registryError("invalid_probe_argv", "Provider probe arguments must be a string array.");
  }
  return [...value];
}

async function stableRead(fs, path) {
  const before = await fs.stat(path);
  if (!before.isFile() || (before.mode & 0o111) === 0) {
    throw registryError("executable_unavailable", "The configured provider path is not an executable file.");
  }
  const bytes = await fs.readFile(path);
  const after = await fs.stat(path);
  if (stableStatIdentity(before) !== stableStatIdentity(after) || bytes.length !== after.size) {
    throw registryError("identity_drift", "Provider executable identity changed during inspection.");
  }
  return {bytes, stat: after};
}

async function inspectCandidate(fs, path) {
  if (typeof path !== "string" || !isAbsolute(path)) {
    throw registryError("invalid_executable_path", "Provider executable paths must be exact absolute paths.");
  }
  try {
    const realPath = await fs.realpath(path);
    const {bytes} = await stableRead(fs, realPath);
    return {path, realPath, sha256: sha256(bytes)};
  } catch (error) {
    if (error?.name === "ProviderRegistryError") throw error;
    throw registryError("executable_unavailable", "The configured provider executable could not be inspected.");
  }
}

function normalizeVersion(stdout) {
  const text = String(stdout ?? "").slice(0, 4096);
  return text.match(VERSION_PATTERN)?.[0] ?? null;
}

function buildProbeEnvironment(source) {
  const result = {};
  for (const key of PROBE_ENV_ALLOWLIST) {
    if (typeof source?.[key] === "string") result[key] = source[key];
  }
  return result;
}

export function publicProviderIdentity(identity) {
  return Object.freeze({
    provider: identity.provider,
    version: identity.version,
    identity_digest: identity.identity_digest
  });
}

export function createProviderRegistry({
  providers,
  runProcess = defaultRunProcess,
  fs = defaultFs,
  env = process.env,
  cwd = process.cwd(),
  timeoutMs = 15_000
} = {}) {
  if (!providers || typeof providers !== "object") {
    throw registryError("invalid_provider_registry", "Provider definitions are required.");
  }
  for (const provider of Object.keys(providers)) assertProviderKey(provider);

  async function inspect(provider) {
    assertProviderKey(provider);
    const definition = providers[provider];
    if (!definition || typeof definition !== "object") {
      throw registryError("unknown_provider", "The requested provider is not registered.");
    }
    const executablePath = definition.executablePath;
    if (typeof executablePath !== "string" || !isAbsolute(executablePath)) {
      throw registryError("invalid_executable_path", "Provider executable paths must be exact absolute paths.");
    }
    const versionArgs = validateArgv(definition.versionArgs, ["--version"]);
    const helpArgs = validateArgv(definition.helpArgs, ["--help"]);
    if (definition.pathCandidates !== undefined
      && (!Array.isArray(definition.pathCandidates) || definition.pathCandidates.length > 32)) {
      throw registryError("invalid_path_candidates", "Provider path candidates must be a bounded array.");
    }
    const exact = await inspectCandidate(fs, executablePath);
    const candidates = [];
    const candidatePaths = [...new Set([executablePath, ...(definition.pathCandidates ?? [])])];
    for (const candidatePath of candidatePaths) {
      candidates.push(await inspectCandidate(fs, candidatePath));
    }
    const runOptions = Object.freeze({cwd, env: buildProbeEnvironment(env), shell: false, timeoutMs});
    const versionProbe = await runProcess(exact.realPath, versionArgs, runOptions);
    const helpProbe = await runProcess(exact.realPath, helpArgs, runOptions);
    if (versionProbe?.exitCode !== 0 || helpProbe?.exitCode !== 0) {
      throw registryError("probe_failed", "The provider identity probe failed.");
    }
    const version = normalizeVersion(versionProbe.stdout);
    if (version === null) {
      throw registryError("version_unproven", "The provider version could not be proven.");
    }
    const helpText = String(helpProbe.stdout ?? "");
    if (Buffer.byteLength(helpText) > MAX_PROBE_BYTES) {
      throw registryError("probe_output_too_large", "Provider help output exceeded the identity bound.");
    }
    const helpSha256 = sha256(Buffer.from(helpText));
    const postProbeExact = await inspectCandidate(fs, executablePath);
    const postProbeCandidates = [];
    for (const candidatePath of candidatePaths) {
      postProbeCandidates.push(await inspectCandidate(fs, candidatePath));
    }
    const stableExact = postProbeExact.realPath === exact.realPath && postProbeExact.sha256 === exact.sha256;
    const stableCandidates = postProbeCandidates.length === candidates.length
      && postProbeCandidates.every((candidate, index) =>
        candidate.realPath === candidates[index].realPath && candidate.sha256 === candidates[index].sha256);
    if (!stableExact || !stableCandidates) {
      throw registryError("identity_drift", "Provider executable identity changed during probing.");
    }
    const pathCandidatesSha256 = sha256(JSON.stringify(candidates.map((candidate) => ({
      real_path: candidate.realPath,
      executable_sha256: candidate.sha256
    }))));
    const shadowStatus = candidates.some((candidate) => candidate.realPath !== exact.realPath)
      ? "shadowed"
      : "none";
    const identityEvidence = {
      provider,
      executable_path: executablePath,
      real_path: exact.realPath,
      executable_sha256: exact.sha256,
      help_sha256: helpSha256,
      path_candidates_sha256: pathCandidatesSha256,
      version,
      install_method: typeof definition.installMethod === "string" ? definition.installMethod : "unknown",
      shadow_status: shadowStatus
    };
    return Object.freeze({
      ...identityEvidence,
      identity_digest: sha256(JSON.stringify(identityEvidence))
    });
  }

  return Object.freeze({inspect});
}
