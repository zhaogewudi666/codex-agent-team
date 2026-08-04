import {execFile as nodeExecFile} from "node:child_process";
import {createHash} from "node:crypto";
import {readFile, realpath} from "node:fs/promises";
import {isAbsolute, normalize, relative, resolve} from "node:path";
import process from "node:process";

export const REPO_OPERATIONS = Object.freeze([
  "repo.search",
  "repo.test",
  "repo.lint",
  "repo.build",
  "repo.diff",
  "repo.typecheck"
]);

const SAFE_ENV_NAMES = Object.freeze([
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM",
  "TMPDIR", "TMP", "TEMP", "SystemRoot", "SYSTEMROOT", "COMSPEC", "PATHEXT", "USERPROFILE",
  "APPDATA", "LOCALAPPDATA", "ProgramData", "WINDIR", "CI", "NO_COLOR", "FORCE_COLOR",
  "CODEX_AGENT_SECRET_BRIDGE"
]);
const OUTPUT_BYTES = 64 * 1024;
const TIMEOUT_MS = 10 * 60 * 1000;
const SAFE_REF = /^(?!-)[A-Za-z0-9_./@{}~^:+-]{1,256}$/;
const SECRET_PATTERN = /(authorization|api[-_ ]?key|client[-_ ]?secret|access[-_ ]?token|refresh[-_ ]?token|password|cookie|token)(\s*["']?\s*[:=]\s*["']?)[^\s,"';}]+/gi;

const commandError = (code, message, parameterKeys = []) => Object.assign(new Error(message), {
  code,
  kind: "configuration",
  parameterKeys
});

const defaultExecFile = (executable, args, options) => new Promise((resolvePromise) => {
  nodeExecFile(executable, args, options, (error, stdout = "", stderr = "") => {
    resolvePromise({
      stdout: String(stdout),
      stderr: String(stderr),
      exitCode: error ? (Number.isInteger(error.code) ? error.code : null) : 0,
      signal: error?.signal ?? null,
      errorCode: error && !Number.isInteger(error.code) ? String(error.code || "execution_failed") : null
    });
  });
});

const clean = (value) => String(value ?? "").replace(SECRET_PATTERN, "$1$2[REDACTED]");

const boundedText = (value) => {
  const text = clean(value);
  const bytes = Buffer.byteLength(text);
  const bounded = Buffer.from(text).subarray(0, OUTPUT_BYTES).toString("utf8");
  return {
    text: bounded,
    bytes,
    truncated: bytes > OUTPUT_BYTES,
    sha256: createHash("sha256").update(text).digest("hex")
  };
};

const childEnvironment = (baseEnvironment) => Object.fromEntries(
  SAFE_ENV_NAMES.flatMap((name) => typeof baseEnvironment?.[name] === "string" ? [[name, baseEnvironment[name]]] : [])
);

const samePath = (left, right, platform) => {
  const normalizedLeft = normalize(left);
  const normalizedRight = normalize(right);
  return platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
};

const assertKnownInput = (request, fields) => {
  const unknown = Object.keys(request ?? {}).filter((key) => !fields.includes(key));
  if (unknown.length > 0) throw commandError("input_unknown", `Unsupported input fields: ${unknown.join(", ")}.`, unknown);
};

const stringArray = (value, name, {maxItems = 64} = {}) => {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > maxItems || value.some((entry) => typeof entry !== "string" || entry.includes("\0") || Buffer.byteLength(entry) > 512)) {
    throw commandError(`${name}_invalid`, `${name} must be a bounded array of strings.`, [name]);
  }
  return value;
};

const relativePaths = (value) => stringArray(value, "paths").map((path) => {
  const normalized = normalize(path).replaceAll("\\", "/");
  if (!path || isAbsolute(path) || normalized === ".." || normalized.startsWith("../")) {
    throw commandError("path_invalid", "paths must remain relative to the repository root.", ["paths"]);
  }
  return normalized;
});

export function packageManagerExecutable(manager, platform = process.platform) {
  const normalized = ["npm", "pnpm", "yarn", "bun"].includes(manager) ? manager : "npm";
  if (platform !== "win32") return normalized;
  return normalized === "bun" ? "bun.exe" : `${normalized}.cmd`;
}

const parsePackageManager = (value) => {
  const name = String(value ?? "npm").split("@")[0];
  return ["npm", "pnpm", "yarn", "bun"].includes(name) ? name : "npm";
};

export function createRepoCommandRunner({
  execFile = defaultExecFile,
  readFileImpl = readFile,
  realpathImpl = realpath,
  env = process.env,
  platform = process.platform,
  now = Date.now
} = {}) {
  const runChild = async (executable, args, cwd) => execFile(executable, args, {
    cwd,
    env: childEnvironment(env),
    encoding: "utf8",
    timeout: TIMEOUT_MS,
    maxBuffer: OUTPUT_BYTES * 4,
    windowsHide: true,
    shell: false
  });

  const resolveRoot = async (cwd) => {
    if (typeof cwd !== "string" || !isAbsolute(cwd)) {
      throw commandError("cwd_invalid", "cwd must be an absolute repository root.", ["cwd"]);
    }
    const canonical = await realpathImpl(cwd).catch(() => {
      throw commandError("cwd_unavailable", "cwd does not exist or cannot be resolved.", ["cwd"]);
    });
    const probe = await runChild("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], canonical);
    const root = probe.exitCode === 0 ? probe.stdout.trim() : "";
    if (!root || !samePath(root, canonical, platform)) {
      throw commandError("cwd_not_repository_root", "cwd must equal the canonical Git repository root.", ["cwd"]);
    }
    return canonical;
  };

  const unavailable = ({operation, cwd, code, message, startedAt}) => ({
    operation,
    status: "unavailable",
    cwd,
    executable: null,
    executable_version: null,
    argv: [],
    env_names: Object.keys(childEnvironment(env)).sort(),
    exit_code: null,
    duration_ms: Math.max(0, now() - startedAt),
    stdout: boundedText(""),
    stderr: boundedText(""),
    failure: {class: "capability", code, message}
  });

  return {
    async run(request = {}) {
      const operation = request.operation;
      if (!REPO_OPERATIONS.includes(operation)) {
        throw commandError("operation_invalid", `operation must be one of: ${REPO_OPERATIONS.join(", ")}.`, ["operation"]);
      }
      const startedAt = now();
      let cwd;
      let executable;
      let argv;

      if (operation === "repo.search") {
        assertKnownInput(request, ["operation", "cwd", "query", "globs", "max_results"]);
        if (typeof request.query !== "string" || !request.query || request.query.includes("\0") || Buffer.byteLength(request.query) > 4096) {
          throw commandError("query_invalid", "query must be a non-empty bounded string.", ["query"]);
        }
        const globs = stringArray(request.globs, "globs", {maxItems: 32});
        const maxResults = request.max_results ?? 200;
        if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 2000) {
          throw commandError("max_results_invalid", "max_results must be between 1 and 2000.", ["max_results"]);
        }
        cwd = await resolveRoot(request.cwd);
        executable = "rg";
        argv = ["--line-number", "--column", "--no-heading", "--color", "never", "--max-count", String(maxResults)];
        for (const glob of globs) argv.push("--glob", glob);
        argv.push("--", request.query, ".");
      } else if (operation === "repo.diff") {
        assertKnownInput(request, ["operation", "cwd", "base_ref", "paths"]);
        cwd = await resolveRoot(request.cwd);
        const baseRef = request.base_ref ?? null;
        if (baseRef !== null && (typeof baseRef !== "string" || !SAFE_REF.test(baseRef))) {
          throw commandError("base_ref_invalid", "base_ref is not a safe Git revision expression.", ["base_ref"]);
        }
        const paths = relativePaths(request.paths);
        executable = "git";
        argv = ["-c", "core.pager=cat", "diff", "--no-ext-diff", "--no-color"];
        if (baseRef) {
          const resolvedRef = await runChild("git", ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`], cwd);
          const exactCommit = resolvedRef.exitCode === 0 ? resolvedRef.stdout.trim() : "";
          if (!/^[0-9a-f]{40,64}$/.test(exactCommit)) {
            throw commandError("base_ref_unresolved", "base_ref does not resolve to an exact commit.", ["base_ref"]);
          }
          argv.push(exactCommit);
        }
        if (paths.length > 0) argv.push("--", ...paths);
      } else {
        assertKnownInput(request, ["operation", "cwd", "args"]);
        cwd = await resolveRoot(request.cwd);
        const packagePath = resolve(cwd, "package.json");
        let manifest;
        try {
          manifest = JSON.parse(await readFileImpl(packagePath, "utf8"));
        } catch {
          return unavailable({operation, cwd, code: "package_manifest_unavailable", message: "package.json is unavailable or invalid.", startedAt});
        }
        const script = operation.slice("repo.".length);
        if (typeof manifest?.scripts?.[script] !== "string" || !manifest.scripts[script].trim()) {
          return unavailable({operation, cwd, code: "script_unavailable", message: `package.json does not declare scripts.${script}.`, startedAt});
        }
        const manager = parsePackageManager(manifest.packageManager);
        executable = packageManagerExecutable(manager, platform);
        argv = ["run", script];
        const scriptArgs = stringArray(request.args, "args");
        if (scriptArgs.length > 0) argv.push("--", ...scriptArgs);
      }

      const versionProbe = await runChild(executable, ["--version"], cwd);
      if (versionProbe.exitCode !== 0) {
        return unavailable({operation, cwd, code: "executable_unavailable", message: `${executable} failed its version probe.`, startedAt});
      }
      const result = await runChild(executable, argv, cwd);
      const status = result.exitCode === 0 ? "completed" : "failed";
      return {
        operation,
        status,
        cwd,
        executable,
        executable_version: clean(versionProbe.stdout).trim().split("\n")[0].slice(0, 256),
        argv,
        env_names: Object.keys(childEnvironment(env)).sort(),
        exit_code: result.exitCode,
        signal: result.signal ?? null,
        duration_ms: Math.max(0, now() - startedAt),
        stdout: boundedText(result.stdout),
        stderr: boundedText(result.stderr),
        failure: status === "completed" ? null : {
          class: "command",
          code: result.errorCode || "nonzero_exit",
          message: result.exitCode === null ? "Command could not be executed." : `Command exited with code ${result.exitCode}.`
        }
      };
    }
  };
}

export const defaultRepoCommandRunner = createRepoCommandRunner();
