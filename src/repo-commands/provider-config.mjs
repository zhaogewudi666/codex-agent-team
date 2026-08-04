import {fileURLToPath} from "node:url";

export const WORKER_REPO_MCP_NAME = "repo";
export const WORKER_REPO_MCP_PATH = fileURLToPath(new URL("./mcp-server.mjs", import.meta.url));
export const WORKER_REPO_READ_TOOLS = Object.freeze(["search", "diff"]);
export const WORKER_REPO_WRITE_TOOLS = Object.freeze(["search", "test", "lint", "build", "diff", "typecheck"]);

export const workerRepoToolNames = (writing) => (writing ? WORKER_REPO_WRITE_TOOLS : WORKER_REPO_READ_TOOLS)
  .map((name) => `mcp__${WORKER_REPO_MCP_NAME}__${name}`);

const repoMcpArgs = (cwd, writing) => [
  WORKER_REPO_MCP_PATH,
  "--cwd",
  cwd,
  "--tools",
  (writing ? WORKER_REPO_WRITE_TOOLS : WORKER_REPO_READ_TOOLS).join(",")
];

export const claudeRepoMcpConfig = (cwd, writing = false) => ({
  mcpServers: {
    [WORKER_REPO_MCP_NAME]: {
      type: "stdio",
      command: process.execPath,
      args: repoMcpArgs(cwd, writing),
      env: {}
    }
  }
});

export const acpRepoMcpServers = (cwd, writing = false) => [{
  name: WORKER_REPO_MCP_NAME,
  command: process.execPath,
  args: repoMcpArgs(cwd, writing),
  env: []
}];
