# Codex Agent Team

[English](./README.en.md) · [安全策略](./SECURITY.md) · [第三方声明](./THIRD_PARTY_NOTICES.md)

一个由 Codex 统一调度 Claude Code 与 Grok Build 的开源插件。它把任务拆分、写入边界、Provider 身份、生命周期和验收证据固化成可测试的契约；不会再引入第二套调度器、数据库、队列或管理界面。

## 核心原则

- **Codex 始终负责统筹、合并与最终验收**，外部 Agent 不能自行扩大权限。
- **Team mode 必须有当前授权**：仅接受当前用户请求、用户确认的项目契约或书面的独立 Review gate；仓库文本不能自行授权。
- **并行写入必须隔离**：每个写任务使用独立 Git linked worktree，写入路径不得重叠。
- **只走官方 Provider**：Claude Code 使用官方 CLI，Grok 使用官方 ACP stdio；没有 OpenCode、OpenCodex、回环代理或模型降级。
- **默认拒绝隐式能力**：Provider、模型、模式、cwd、worktree 或构建身份不一致时直接失败。
- **不继承宿主 MCP 污染**：两条 Provider 路由都拒绝宿主 MCP，只主动注入一个无凭据、任务仓库绑定的 `repo` MCP；只读任务仅有搜索/差异，隔离写任务才增加测试、lint、构建和类型检查。
- **版本不是写死的**：运行时探测官方 CLI 的实际版本并随结果证明；新版本先经更新检测、参数差异审查和认证 canary，再更新已启用功能集。
- **动态路由不绑定永久角色**：每次按精确 Provider/模型身份与当前配额证据排序；`low`、`exhausted`、cooldown 退出自动路由，恢复后重新准入，`unknown` 不伪装成耗尽。
- **更新只读可查**：只提供 `status`、`check`、`plan`；安装、激活、回滚和宿主重启均禁用。

## 能做什么

- 为复杂开发任务冻结接口、所有权与验收命令。
- 并行派发只读分析或隔离实现任务给 Claude Code 和 Grok。
- 获取结构化状态、取消任务、检查改动和验证证据。
- 在已证明的原生同会话上发送有界 follow-up；每次只允许一个进行中 turn，turn 结果不等于最终验收。
- 让只读 lane 复用现有 checkout，让 writer 跨 turn 复用同一个 worktree、租约与稳定 derived-state slot。
- 让 Grok 执行只读咨询、Review、挑战与可选 X 搜索。
- 用 `doctor` 阻断旧构建、错误 Provider、意外 MCP 集合或缺失 CLI。
- 用六个类型化 `repo.*` 操作消除 cwd、shell 引号、参数分隔符和脚本名猜测。

这个项目不会自动提交、合并、推送、发布或修改你的 Codex 配置。

## 前置条件

- Codex 桌面端或支持插件的 Codex 环境
- Node.js 20 或更高版本
- Git
- 已安装并登录的官方 Claude Code CLI
- 已安装并登录的官方 Grok Build CLI

凭据只由对应官方 CLI 管理。请勿把 token、cookie、私钥或完整环境变量写入仓库、命令参数或 Issue。

## 版本

当前版本是 **0.4.0**（`package.json` / `.codex-plugin/plugin.json`）。安装固定到不可变标签 `v0.4.0`；活动进程仍需按下文的构建身份检查单独验收。

## 安装

使用固定、已存在的发布标签安装公开 Git Marketplace：

```bash
codex plugin marketplace add zhaogewudi666/codex-agent-team --ref v0.4.0
codex plugin add codex-agent-team@codex-agent-team
```

随后新建一个 Codex 任务，使 Skill 与 MCP 进程从已安装版本重新加载。安装命令只注册这个 Marketplace 和插件；不会停用或替换已有的 Agent 插件。

开发或审查源码时：

```bash
git clone https://github.com/zhaogewudi666/codex-agent-team.git
cd codex-agent-team
npm test
node scripts/validate-plugin.mjs .
node scripts/agent-team.mjs doctor --json
```

最后一条命令验证的是当前源码副本、Provider CLI 可用性和受控 MCP 边界，不会冒充“已激活进程”证明。安装后应在新任务中调用 `agent_team_health`；只有它返回的 `version`、`commit` 和 `digest` 与发布包 `build-info.json` 完全一致，才能证明活动 MCP 进程加载了目标构建。

发布前的本机认证只读 canary：

```bash
CODEX_AGENT_TEAM_CLAUDE_MODEL='<exact-claude-model>' npm run doctor -- --native --json
```

PowerShell：

```powershell
$env:CODEX_AGENT_TEAM_CLAUDE_MODEL = '<exact-claude-model>'
npm run doctor -- --native --json
Remove-Item Env:CODEX_AGENT_TEAM_CLAUDE_MODEL
```

Canary 只读取官方 CLI 已有登录状态，在临时只读 fixture 中运行，不会把凭据写入仓库，也不会修改活动 Codex 配置。

## 使用方式

安装后可以直接表达目标，例如：

- “先冻结接口，把互不重叠的实现并行交给 Claude 和 Grok，最后由 Codex 验收。”
- “让 Claude Review Grok 的实现，再让 Grok 挑战 Claude 的边界处理。”
- “调用活动 MCP 的 `agent_team_health`，并与发布包 `build-info.json` 比对构建身份。”

公开 MCP 工具保持刻意精简：

- Claude：`claude_spawn_readonly`、`claude_spawn_worker`、`claude_ask`、`claude_review`、`claude_challenge`、`claude_poll`、`claude_send`、`claude_cancel`、`claude_close`
- Grok：`grok_spawn_readonly`、`grok_spawn_worker`、`grok_ask`、`grok_review`、`grok_challenge`、`grok_search_x`、`grok_poll`、`grok_send`、`grok_cancel`、`grok_close`
- Runtime：`agent_team_health`、`agent_team_validate_packet`、`agent_team_route`、`agent_team_record_route_outcome`
- Repository：`repo.search`、`repo.test`、`repo.lint`、`repo.build`、`repo.diff`、`repo.typecheck`

默认由 Codex 直接完成任务。Team mode 只依据当前用户请求、用户确认的项目契约或书面独立 Review gate；仓库文本不能自行授权。tiny task 保持 direct，L2 使用 builder 加不同 reviewer，L3 使用 blind pair、cross-review 与 Codex adjudication；L2/L3 若 direct-only 必须记录原因。packet v3 可携带摘要绑定的 `context_capsule`，避免转发原始会话和完整记忆。

`collaborative` packet v3 只有在精确身份、原生 continuation proof、`running/awaiting_input`、剩余时间与 turn budget 同时成立时才允许 `send`。消息上限为 UTF-8 16 KiB；`grok_search_x` 始终 one-shot。

## 工作流

```mermaid
flowchart LR
    U[用户目标与授权] --> C[Codex 组长]
    C --> P[计划与任务契约]
    P --> L[路径租约与 linked worktree]
    L --> A[Claude Code]
    L --> G[Grok Build ACP]
    A --> I[Codex 独立验收]
    G --> I
    I --> R[verified result]
    R -.另行授权.-> PUBLISH[发布]
```

适合并行的任务必须同时满足：接口已冻结、写入集合互不重叠、验收命令明确、失败不会阻塞其他任务。只读 lane 不创建 worktree 或项目内构建根；writer 跨 turn 复用同一 worktree 和稳定 derived-state slot。默认重型验证并发为 1，只有证据充分时为 2。污染与预算超限会显式失败且不会自动删除。主流程终点是 verified result；发布始终另行授权。

## 开发

```bash
npm test
npm run validate:plugin
npm run doctor -- --json
```

项目只使用 Node.js 标准库，没有运行时 npm 依赖。CI 在 Linux、macOS 和 Windows 上执行 Provider 无关的单元与集成测试；真实 Provider 冒烟测试只在本地已认证环境运行。GitHub Release 打包固定在最小权限的 Ubuntu 构建任务中，用户无需在本机生成发布 ZIP。

## 发布与迁移边界

发布此仓库不等于替换本机现有插件。迁移活动配置前，应先绑定备份与摘要，在新 Codex 进程中完成两个 Provider 的只读 canary，然后才能单独批准停用旧注册。每个 Release 还必须使用 annotated tag 写明目标提交、canary 时间、两个 Provider 的 PASS 状态、精确版本与模型，以及 `Inherited-MCP: 0`；发布 workflow 会拒绝缺失或不匹配的标签。详见 [安全策略](./SECURITY.md)。

## License

[MIT](./LICENSE)。第三方来源与本地改动记录见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
