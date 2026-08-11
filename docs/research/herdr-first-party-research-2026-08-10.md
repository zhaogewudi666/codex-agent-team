# Herdr 一手资料调研（2026-08-10）

状态：只读外部调研；未安装、未登录、未运行 Herdr，也未执行原生 canary

访问日期：2026-08-10（Asia/Taipei）

研究对象：`herdrdev/herdr` / `herdr.dev` 所指的 Herdr，不是其他同名产品

## 1. 结论先行

Herdr 是一个**本地/目标主机上的终端原生 coding-agent runtime 与 multiplexer**，不是新的模型、agent provider、IDE，也不是完整的多-agent 项目管理系统。它把 Claude Code、Codex、Grok CLI、OpenCode 等既有 CLI 放进真实 PTY，提供持久化的 workspace/tab/pane、agent 状态识别、CLI/本地 socket API、SSH 远程 attach、原生会话恢复、Git worktree 和插件扩展。官方反复强调它“不包装或替代 agent，只拥有它们所在的终端”。[官网](https://herdr.dev/)；[官方 GitHub](https://github.com/herdrdev/herdr)；[Concepts](https://herdr.dev/docs/concepts/)

基于官方能力边界，Herdr 对现有 agent 协同**有明显帮助，但适合做下层运行时/工作台，不适合接管上层编排与治理**：

- 可直接复用、可能节省大量开发的部分：PTY 与后台 server、detach/reattach、终端 TUI、workspace/tab/pane、agent 状态聚合、通知、CLI/socket API、SSH attach、会话恢复、Git worktree 基础操作、插件宿主。[Agent automation](https://herdr.dev/docs/agent-automation/)；[Socket API](https://herdr.dev/docs/socket-api/)；[Persistence and remote access](https://herdr.dev/docs/persistence-remote/)
- 仍需由现有系统保留的部分：provider/model 路由、typed task packet、任务依赖图、结构化 agent 消息/回执、预算与超时策略、一写者/写集租约、权限策略、验收证据、独立 review、Git 提交/发布门禁、长期记忆与正式事实治理。Herdr v0.8.0 的公开核心 API 没有这些一等对象；其 `agent prompt --wait` 还明确说明“不跟踪 individual turns”。[Agent automation](https://herdr.dev/docs/agent-automation/)；[Socket API 方法清单](https://herdr.dev/docs/socket-api/)
- 最有希望的 “1 + 1 > 2” 组合是：**现有 Codex Agent Team 继续做 control plane；Herdr 做 terminal/runtime plane 与人类工作台**。不要让两边同时成为任务真相源、worktree 所有者或权限决策者。

以上第三点是基于已核实能力的架构推断，不是 Herdr 官方承诺。

## 2. 身份、公司与当前状态

### 2.1 正确产品与团队

- 官方名称就是 **Herdr**；官网页脚显示主体为 **Herdr, Inc.**。[官网](https://herdr.dev/)
- 创始人是 **Can Celik**。他在 2026-08-06 的官方公告中称，此前 Herdr 是自己一人开发，并宣布加入 **Y Combinator F26**、准备组建小团队。[官方公告](https://herdr.dev/blog/herdr-is-joining-y-combinator/)
- 截至访问日，没有一手资料证明团队已经完成招聘或披露了更多正式成员；GitHub 组织也没有公开成员。这一项应记为**未知**，不能把社区贡献者等同于公司员工。[官方 GitHub 组织](https://github.com/herdrdev)

### 2.2 版本与平台

- 当前最新稳定版为 **v0.8.0**，GitHub 标记为 Latest，发布于 2026-08-03；其后存在 2026-08-04 的 preview prerelease，基础稳定版仍是 v0.8.0。[官方 Releases](https://github.com/herdrdev/herdr/releases/tag/v0.8.0)；[全部 Releases](https://github.com/herdrdev/herdr/releases)
- Linux 与 macOS 有稳定二进制；原生 Windows 仍是 preview-only beta。支持 Homebrew、mise、Nix、手动二进制和官方安装器。[安装文档](https://herdr.dev/docs/install/)
- 本调研没有安装或运行，因此“官网/发布页可用”已核实，“在当前 Mac、当前 agent CLI 版本与当前仓库中实际可用”尚未核实。

### 2.3 开源与价格

- Herdr runtime 使用 **Apache License 2.0**。创始人明确表示 runtime 保持免费，并解释已从 AGPL 改为 Apache-2.0。[LICENSE](https://github.com/herdrdev/herdr/blob/v0.8.0/LICENSE)；[官方公告](https://herdr.dev/blog/herdr-is-joining-y-combinator/)
- 截至访问日，官网没有公开产品价格表或已发布的付费套餐。官方只说未来会在开放 runtime 之上建设多客户端、跨机器连接等功能；这些未来功能是否收费、如何收费均为**未知**。[官方公告](https://herdr.dev/blog/herdr-is-joining-y-combinator/)
- GitHub Sponsors/赞助不等于产品定价，不应据此推断商业套餐。[SPONSORS.md](https://github.com/herdrdev/herdr/blob/master/SPONSORS.md)

## 3. 产品定位与核心运行模型

Herdr 的对象层级是：

```text
Herdr session (一个后台 server namespace)
└── workspace (repo / task / investigation 的顶层容器)
    └── tab (agents / logs / server / review 等布局)
        └── pane (真实 PTY，运行 shell、agent、server、test 等)
```

- server 拥有 pane 与进程状态，TUI/CLI/attach 都是 client；client 退出后 server 与 agent 可继续运行。[Concepts](https://herdr.dev/docs/concepts/)
- named session 有独立的 panes、tabs、workspaces、sockets 与 runtime state，但共享一个全局 config。[Persistence and remote access](https://herdr.dev/docs/persistence-remote/)
- agent 是 Herdr 在 pane 中识别出的前台进程；状态为 `blocked`、`working`、`done`、`idle`、`unknown`，并从 pane 向 tab/workspace 聚合。[Agents](https://herdr.dev/docs/agents/)
- 状态来源有两类：完整 lifecycle integration/hook，或对 live terminal bottom buffer 的 screen manifest 检测。对 Claude Code、Codex、Grok 等，官方 integration 主要报告会话标识，生命周期状态仍来自 screen manifest；异常的新 UI 可能被误判为 `idle`。[Agents](https://herdr.dev/docs/agents/)；[Integrations](https://herdr.dev/docs/integrations/)

因此 Herdr 的核心协同模型不是“中央 planner 分发结构化任务”，而是：**创建终端拓扑 → 启动 agent → 发送 prompt/keys → 观察语义状态或输出 → 读取结果**。[Agent automation](https://herdr.dev/docs/agent-automation/)

## 4. 支持的 agent、provider、IDE 与 CLI

### 4.1 自动识别与启动

v0.8.0 文档列出的 19 个正式 agent 条目为：Pi、OMP、GitHub Copilot CLI、Devin CLI、Kimi Code CLI、Hermes Agent、Qoder CLI、Droid、OpenCode、Kilo Code CLI、MastraCode、Claude Code、Codex、Cursor Agent CLI、Amp、Grok CLI、Antigravity CLI、Kiro CLI、Maki；Gemini CLI 与 Cline 可检测但测试较少。[Agents](https://herdr.dev/docs/agents/)

`agent start --kind` 支持 21 种 kind：`pi`、`claude`、`codex`、`gemini`、`cursor`、`devin`、`agy`、`cline`、`omp`、`mastracode`、`opencode`、`copilot`、`kimi`、`kiro`、`droid`、`amp`、`grok`、`hermes`、`kilo`、`qodercli`、`maki`。Herdr 选择 canonical executable，`--` 后参数原样交给该 CLI。[Agent automation](https://herdr.dev/docs/agent-automation/)

### 4.2 provider 与模型边界

- Herdr 管的是 **agent CLI 进程**，不直接管理 Anthropic/OpenAI/xAI 等模型 provider、账号、API key、模型目录、预算或 fallback。[官网](https://herdr.dev/)；[Agent automation](https://herdr.dev/docs/agent-automation/)
- `agent start` 可以把模型参数透传给底层 CLI，但这不构成 Herdr 的 provider/model router。[Agent automation](https://herdr.dev/docs/agent-automation/)
- 因此现有动态 provider 选择、CLI 版本探测、精确 model/operation attestation、配额/余额错误分类不能被 Herdr 自动替代。这是基于边界的推断。

### 4.3 IDE 与终端边界

- 官方支持的是 **Cursor Agent CLI**，不是 Cursor 图形 IDE；公开文档没有 VS Code/JetBrains 等原生 IDE 插件。[Agents](https://herdr.dev/docs/agents/)
- Herdr 运行在现有 terminal 中，不替换 terminal；普通编辑器或命令当然可运行在 pane 里，但没有 agent-aware 的 IDE 级项目/变更审查语义。[官网](https://herdr.dev/)；[官方 Compare](https://herdr.dev/compare/)

## 5. 协同能力：已经具备什么

### 5.1 agent 间启动、提示、等待、读回

Herdr 官方明确把自己描述为 coding-agent automation layer。脚本或一个 agent 可以：

- 创建 workspace/tab/pane 拓扑；
- 在已有空闲 shell pane 中 `agent start` 启动 helper；
- 用 `agent prompt` 发送 prompt；
- 用 `agent wait` 等待 `blocked`/`done`/`idle` 等精确状态；
- 用 `agent read` 或 `pane read` 读回 terminal 内容；
- 对普通命令使用 `pane run` 与 `pane wait-output`。

官方给出了“启动 Codex reviewer → 提交 Review prompt → 等待 → 读回结果”的完整配方。[Agent automation](https://herdr.dev/docs/agent-automation/)

这已经不是单纯的多窗口展示：CLI 与 socket API 能形成自动化闭环，官方 agent skill 也会教处在 Herdr pane 内的 agent 检查邻居、拆 pane、启动 helper、等待并读取结果。[Agent skill](https://herdr.dev/docs/agent-skill/)

### 5.2 可编程接口

- CLI 与 raw socket API 共用控制面；raw API 使用本地 socket 上的 newline-delimited JSON，Unix 为 Unix domain socket，Windows 为 named pipe。[Socket API](https://herdr.dev/docs/socket-api/)
- API 可管理 workspace/tab/pane/agent/worktree、发送输入、读取输出、订阅事件、等待状态、安装 integration、控制 plugin，并能输出随当前二进制匹配的 JSON Schema。[Socket API](https://herdr.dev/docs/socket-api/)
- protocol 有版本号，但官方只要求客户端在依赖新行为前检查 protocol 并容忍未知字段；这不是长期不变的稳定 ABI 承诺。[Socket API - Protocol stability](https://herdr.dev/docs/socket-api/)

### 5.3 Git worktree

- `herdr worktree create/open/list/remove` 是内建能力。创建时可从现有或新分支建立 checkout，并作为 Herdr workspace 打开、与 parent repo 分组。[CLI reference](https://herdr.dev/docs/cli-reference/)
- `workspace close` 只关闭 Herdr 状态；`worktree remove` 才执行 `git worktree remove`，不会删除 branch。脏 checkout 被 Git 拒绝时，`--force` 或二次确认可强制移除。[CLI reference](https://herdr.dev/docs/cli-reference/)；[Configuration](https://herdr.dev/docs/configuration/)
- Herdr 记录 workspace 的 worktree provenance，并发出 `worktree.created/opened/removed` 事件。[Socket API](https://herdr.dev/docs/socket-api/)

### 5.4 会话与远程

- 正常 detach/reattach 时原进程未停止，这是最强的持久路径。[Session state](https://herdr.dev/docs/session-state/)
- server 冷重启后只保证恢复 workspace/tab/pane/cwd/layout/focus；普通 shell/server/test 进程不会恢复。支持的 agent 可借官方 integration 提供的 native session reference 重新 `resume`。[Session state](https://herdr.dev/docs/session-state/)
- `herdr --remote` 通过正常 OpenSSH 认证连接目标主机，本地成为 thin client，远端运行 Herdr server；也可先 SSH 到远端再直接运行 Herdr。[Persistence and remote access](https://herdr.dev/docs/persistence-remote/)
- 如果远端没有匹配二进制，交互运行会询问后安装到远端，非交互运行则失败而不是静默修改主机。[Persistence and remote access](https://herdr.dev/docs/persistence-remote/)

## 6. 工作区、任务、消息、记忆、权限、审计逐项判断

| 维度 | 已核实事实 | 判断 |
| --- | --- | --- |
| 工作区 | workspace/tab/pane/session 是核心一等对象，支持持久化布局、状态聚合、CLI/API 与 SSH attach。[Concepts](https://herdr.dev/docs/concepts/) | 强，可直接充当人类工作台和运行时容器。 |
| 任务 | 官方建议一个 workspace 可代表 repo、task 或 investigation，但 v0.8.0 API 没有 task、dependency、owner、acceptance、budget 等对象。[Concepts](https://herdr.dev/docs/concepts/)；[Socket API](https://herdr.dev/docs/socket-api/) | 只有“用 workspace/prompt 表示任务”的约定，不是任务系统。 |
| 消息 | `agent prompt/send-keys/read` 能把文本送入另一 agent 的 terminal 并读回结果。[Agent automation](https://herdr.dev/docs/agent-automation/) | 有 terminal 级交互，没有结构化 inbox、message id、delivery/ack、typed result。 |
| turn 关联 | `agent prompt --wait` 明确“不跟踪 individual turns”；若目标已经 working，当前活跃 turn 的完成可能满足新 prompt 的 wait。[Agent automation](https://herdr.dev/docs/agent-automation/) | 不能仅靠 Herdr 状态证明某个具体任务包已完成，需上层 receipt/marker/evidence。 |
| 记忆 | 保存 layout/cwd/focus；可保存 native agent session reference。实验性 pane history 默认关闭，因为 terminal 输出可能含 secret/token/prompt；它恢复的是画面，不是旧进程。[Session state](https://herdr.dev/docs/session-state/) | 不是长期语义记忆、共享知识库或正式事实源。 |
| 权限 | Unix API socket 在 v0.8.0 源码中被设为 owner-only `0600`；远程用 OpenSSH 认证。[socket_paths.rs](https://github.com/herdrdev/herdr/blob/v0.8.0/src/server/socket_paths.rs)；[api/server.rs](https://github.com/herdrdev/herdr/blob/v0.8.0/src/api/server.rs)；[Remote](https://herdr.dev/docs/persistence-remote/) | 有本机用户/SSH 边界；未发现 per-agent RBAC、命令 allowlist、路径写权限或审批策略。 |
| agent skill guard | 官方 skill 要求只有 `HERDR_ENV=1` 时才能控制 Herdr，以免 pane 外 agent 误控 session。[Agent skill](https://herdr.dev/docs/agent-skill/) | 这是 instruction guard，不是 socket 层身份授权；同一用户进程的能力隔离仍需外层实现。 |
| 审计 | 有 rotating logs，API 源码记录 request id、method、outcome/失败等运维事件；plugin 也有 command logs。[Configuration](https://herdr.dev/docs/configuration/)；[logging.rs](https://github.com/herdrdev/herdr/blob/v0.8.0/src/logging.rs)；[Plugins](https://herdr.dev/docs/plugins/) | 不是可归责、不可篡改的完整审计：没有文档化 actor identity、授权决策、完整 task/写集/验收链。 |
| Git/worktree | 内建 create/open/remove 与 provenance/event；删除分支不在范围，但可对脏 checkout 强制 remove。[CLI reference](https://herdr.dev/docs/cli-reference/) | 很有用，但没有一写者 lease、owned paths 校验、基线 diff 归因、commit/push 门禁。 |

表中“未发现”以 v0.8.0 官方 docs、完整公开 API 方法清单和标记版本源码为依据；它不等于对未来版本的永久否定。

## 7. 插件、导入与集成能力

### 7.1 官方 integrations

- Herdr 可安装 Pi、OMP、Claude、Codex、Copilot、Devin、Droid、Kimi、OpenCode、Kilo、Hermes、Qoder、Cursor、MastraCode、Antigravity、Grok integrations。[Integrations](https://herdr.dev/docs/integrations/)
- 对 Codex，installer 会写入 `~/.codex`/`CODEX_HOME` 下的 hook 脚本和 `hooks.json`，并确保 `config.toml` 的 hooks feature 开启；uninstall 删除 Herdr hook 条目与脚本，但保留 `config.toml` 变更。[Integrations - Codex](https://herdr.dev/docs/integrations/)
- 对 Claude Code，installer 会更新 Claude 的 hook/settings 文件；对 Grok CLI 等也会写入相应 integration。它们主要用于 session identity/restore 或 lifecycle state。[Integrations](https://herdr.dev/docs/integrations/)

这意味着把现有工作台搬到 Herdr 前，必须把 integration 安装视为**会修改各 agent 用户级配置的独立动作**，不能当作“零改动观察”。本调研没有执行这些动作。

### 7.2 agent skill

- 官方提供 Markdown skill，可安装到支持 skill/custom instructions 的 agent；其作用是教 agent 使用 Herdr CLI，不是新的服务或协议。[Agent skill](https://herdr.dev/docs/agent-skill/)
- v0.8.0 可用 `herdr --skill` 输出与二进制版本匹配的 skill；官方也提供 tag 固定的源文件。[v0.8.0 SKILL.md](https://github.com/herdrdev/herdr/blob/v0.8.0/skills/herdr/SKILL.md)

### 7.3 plugins

- plugin 是本机可执行 workflow package；Herdr 提供 manifest 校验、事件、pane、调用上下文、日志和 socket/CLI，plugin 自己负责语言、依赖、文件和持久状态。[Plugins](https://herdr.dev/docs/plugins/)
- plugin 作为当前用户运行，可访问完整 Herdr CLI；Herdr**不审查、不 sandbox** plugin。安装时可预览 build/runtime commands 和 pin ref，但 marketplace 只是自动收录带 `herdr-plugin` topic 的公开 GitHub repo，不是经过审核的 catalog。[Plugins](https://herdr.dev/docs/plugins/)；[Marketplace](https://herdr.dev/docs/marketplace/)
- plugin v1 没有 Herdr-managed storage API；plugin 自己管理文件、schema、migration 与 cleanup。[Plugins](https://herdr.dev/docs/plugins/)

### 7.4 可以“导入/接入”的东西

已核实可接入：

- 用现有目录创建 workspace；
- 打开现有 Git worktree 或新建 worktree；
- 通过官方 integration 记录并恢复支持的原生 agent session；
- 通过 CLI/socket JSON、event subscription、agent skill 或 plugin 连接自定义工具；
- 通过 `layout.export/apply` 与 session snapshot 复用终端布局/客户端缓存。[CLI reference](https://herdr.dev/docs/cli-reference/)；[Socket API](https://herdr.dev/docs/socket-api/)

未发现原生导入：现有协同系统的 task database、typed packet、消息历史、验收回执、provider health/cache、权限策略、长期记忆或正式知识库。因此真正迁移时更合理的是**连接运行平面**，不是把所有控制面数据迁进 Herdr。

## 8. 本地、云端与网络边界

### 8.1 已核实

- agent、shell、repo、PTY 与 Herdr server 位于本机或你控制的远端主机；TUI/CLI/SSH 是 client。[官网](https://herdr.dev/)；[Persistence and remote access](https://herdr.dev/docs/persistence-remote/)
- local socket API 默认位于 Herdr config/session 目录；named session 有独立 socket。[Socket API](https://herdr.dev/docs/socket-api/)
- 默认会在后台检查 `herdr.dev` 的新版本与 agent detection manifest 更新，两项均可在 config 中关闭。[Config reference](https://herdr.dev/docs/config-reference/)
- 安装/更新会下载 release；plugin marketplace/安装会访问 GitHub；remote attach 在需要时可能下载或复制 Herdr 二进制到目标主机。[Install](https://herdr.dev/docs/install/)；[Plugins](https://herdr.dev/docs/plugins/)；[Remote](https://herdr.dev/docs/persistence-remote/)

### 8.2 未知或尚未证明

- 未找到 Herdr, Inc. 的正式 privacy/telemetry/data-processing 文档；config reference 没有 telemetry 设置，但“没有设置项”不能证明“绝不采集”。
- 官网没有公开的云账号、团队租户、跨设备同步或 hosted control plane 使用说明。创始人反而明确说目前各机器仍是 disconnected，未来希望连接它们。[官方公告](https://herdr.dev/blog/herdr-is-joining-y-combinator/)
- 因此截至 v0.8.0，不能把 Herdr 当成成熟的云端多用户协同平台；也不能对未来联网层的数据驻留、权限或价格作出保证。

## 9. 与现有 Agent Team 组合的价值判断（推断）

### 9.1 可以由 Herdr 承担，减少重复开发

1. **人类工作台与可见性**：多个 agent、日志、server、test 在同一 TUI；状态自动聚合，blocked/done 直接提醒。
2. **进程与会话托管**：后台 server、detach/reattach、SSH、native session resume。
3. **基础执行原语**：pane/agent start、prompt、read、wait、event subscription。
4. **Git 隔离的基础设施**：worktree create/open/remove、workspace 分组与 provenance。
5. **扩展宿主**：可把当前项目的窄控制适配层做成 Herdr plugin/skill/CLI client，而无需再造 terminal UI、PTY server 或 event bus。

这些是最可能真正节省开发消耗的区域。

### 9.2 不能交给 Herdr，或必须加适配层

1. **任务确定性**：需要 task id、prompt hash、provider/model/operation、cwd/worktree、owned paths、deadline、验收标准与 receipt；Herdr 的 prompt/read/status 不足以唯一关联任务。
2. **写入安全**：Herdr worktree 是 checkout 管理，不是 writer lease；必须避免 Herdr 和现有系统同时创建/删除同一 worktree，并继续执行一写者与写集不重叠策略。
3. **权限与外部副作用**：Herdr 能向 terminal 发送任意输入，agent/plugin 以当前用户权限运行；每个 agent 的 sandbox、网络、凭据、publish/deploy 权限仍由现有系统和底层 CLI 控制。
4. **验收与审计**：`done` 表示 agent 终端进入已见/未见的 idle 语义，不代表测试通过、diff 合规或业务验收；必须继续由 Codex 做最终验证并保留结构化证据。
5. **provider 管理**：Herdr 不做 provider health、版本 canary、配额失败、模型 fallback 或成本路由。
6. **记忆与知识治理**：session resume 与 screen history 都不是共享事实/长期记忆。

### 9.3 推荐边界

```text
Codex Agent Team / Codex
  负责：任务拆分、动态路由、task packet、权限、writer ownership、验收与事实
                    │
                    │ 窄适配：Herdr CLI/socket（带 task id/marker/receipt）
                    ▼
Herdr runtime
  负责：workspace/tab/pane、PTY、进程持久、状态与事件、SSH、基础 worktree UI
                    │
                    ▼
Claude Code / Codex / Grok / 其他 agent CLI
```

关键约束：

- control plane 只有一个；Herdr 不自动重选 provider。
- worktree owner 只有一个；建议由现有系统创建并把现成路径交给 Herdr `worktree open`/workspace，而不是两边都 create/remove。
- 每次 dispatch 在 prompt 与结果中加入不可混淆的 task marker；不能只等 `done`。
- Herdr 只提供运行状态，现有系统观察 Git diff、tests 与验证证据后才接受结果。
- 先做可逆、只读的单仓试验，再决定是否把 TUI/PTY/session 相关自研范围删除。

### 9.4 一个决定成败的集成事实：可见性不会自动贯通

当前 Codex Agent Team 的 Claude/Grok adapter 由活动 MCP runtime 启动并跟踪 Provider
进程；它们不是用户手工启动在独立 Herdr pane 中的前台 agent。Herdr 的 agent
识别与状态聚合则以 pane 中的前台进程为基本单位。因此，只把一个带现有插件的
Codex CLI 放入 Herdr 后，Herdr 会看到顶层 Codex pane，但**不会自动把插件内部的
每个 Claude/Grok worker 显示成独立侧栏 agent**。[当前插件工作流](../../README.md)；
[Herdr Concepts](https://herdr.dev/docs/concepts/)；[Herdr Agents](https://herdr.dev/docs/agents/)

有三种组合方式：

1. **Herdr 只承载顶层 Codex 与普通终端**：零桥接、风险最低，立刻获得持久会话、
   布局和人工关注面，但内部 worker 仍由 Codex Agent Team 展示与验收。
2. **状态单向投影（推荐目标）**：保持 Provider 仍由现有 adapter 启动，只把经过
   脱敏的 `task_id/provider/operation/status/attention/worktree` 摘要投影到一个 Herdr
   plugin pane 或 metadata 视图；不转发 prompt、完整输出、环境或凭据，也不允许
   Herdr 直接 dispatch/cancel。这样能获得每个 worker 的可见性而不改变执行权。
3. **让 Herdr 直接启动并 prompt 每个 Provider CLI**：界面最直观、代码最少，但会
   绕过现有 task packet、精确身份、零 ambient MCP、owned paths、intake 和失败分类。
   只适合人类监督下的低风险只读探索，不适合作为正式写任务路径。

因此“搬工作台”更准确的表述是：**把终端执行区和人工观察面放进 Herdr，不把
控制面、Provider adapter 与最终验收迁走**。Codex 桌面端的富交互、文件预览、
连接器和最终决策入口也不必迁入终端；Herdr 更适合承载长时间、终端密集的开发 lane。

## 10. 适合先验证的最小试验（未执行）

若后续获得明确安装/配置授权，建议只验证以下最小闭环：

1. 在隔离测试仓库中启动 Herdr，不改生产/主工作区；
2. 第一轮不装 Herdr integration、agent skill 或第三方 plugin，也不启用 pane history，
   先验证纯终端托管、detach/reattach、布局和 screen-manifest 状态是否有实际价值；
3. 由现有系统创建一个 linked Git worktree，Herdr 只打开该路径，不执行
   `worktree create/remove`；
4. 在 Herdr 中运行一个带现有插件的顶层 Codex CLI，执行一次只读多 Agent Review，
   明确记录 Herdr 能看到和看不到的状态；
5. 若确实需要 native session restore，再对 Codex/Claude integration 做逐文件预览、
   备份与 diff 后单独批准安装；
6. 对照 provider/version/model/cwd/worktree、状态误判、完整输出、取消、超时、quota、
   restart/restore，并证明 Herdr 的 `done/idle` 从未被当作验收；
7. 只有上述试验通过后，才实现状态单向投影；控制动作与任何第三方 plugin 继续单独评估。

这不是当前调研已完成的验证，而是根据证据缺口提出的后续 canary。

## 11. 事实、推断与未知项总表

### 已核实事实

- Herdr v0.8.0 是 Apache-2.0、Linux/macOS stable、Windows preview beta 的 terminal agent runtime。
- 有真实 PTY、后台 server、workspace/tab/pane、agent 状态、CLI/socket API、SSH、worktree、plugins、agent skill。
- 能启动、提示、等待和读取多个 agent，且能恢复多个官方 agent 的 native session。
- `agent prompt --wait` 不跟踪 individual turns。
- plugin 不 sandbox；marketplace 不审核。
- pane history 默认关闭且可能保存 secrets/tokens/prompts。

### 基于事实的推断

- Herdr 很适合替代/减少自研 terminal UI、PTY/session daemon、状态看板与基础 worktree UI。
- 它不能单独替代现有 deterministic orchestration、权限、writer lease、验收、审计与记忆治理。
- 最佳组合是“现有 control plane + Herdr runtime plane”，而不是双调度器或全量迁移。

### 仍未知

- 当前用户机器与现有 agent CLI 版本的实际兼容性、性能与稳定性。
- screen manifest 在当前 Codex/Claude/Grok UI 版本上的误判率。
- Herdr integration 与现有 hooks/config 的冲突情况。
- 未来跨机器连接层的交付时间、架构、账号、数据驻留、权限与定价。
- 正式 privacy/telemetry 政策与企业支持/SLA。
- 公司当前实际团队规模（官方只确认截至 2026-08-06 此前为一人并计划招聘）。

## 12. 调研方法与来源边界

### 12.1 路由 provenance

```text
route_id=tavily
tool=mcp__tavily__tavily_search, registry-pinned 0.2.21
query_bounds=one advanced general query, max_results=10, public official domains in query, no raw content
started_at=2026-08-10T01:52:19.530Z
latency_ms=1203
cost_class=metered-low
privacy_class=public-web
freshness_class=current-web
citation_completeness=complete for cited decisive claims after direct official checks; retrieved 2026-08-10
result_digest_sha256=4d270d135be09b0c49672d95cbaf0caeade5c3bb3e0d7517a0c2c61ee59edcba
truncated=false
failure_class=none
worker_isolation=ok
```

发现阶段另做了 4 个 Herdr 关键词查询（每个最多 6 条）和 `herdr.dev` 两层站点 map（最多 20 URL）；所有决定性结论均回到官方站点、官方文档、官方 GitHub、标记版本源码或官方公告核验。第三方文章、视频与社区 plugin 只作为发现线索，没有用作决定性事实来源。

### 12.2 主要一手来源（均访问于 2026-08-10）

- [Herdr 官网](https://herdr.dev/)
- [Herdr 官方文档首页](https://herdr.dev/docs/)
- [Concepts](https://herdr.dev/docs/concepts/)
- [Agents](https://herdr.dev/docs/agents/)
- [Agent automation](https://herdr.dev/docs/agent-automation/)
- [CLI reference](https://herdr.dev/docs/cli-reference/)
- [Socket API](https://herdr.dev/docs/socket-api/)
- [Integrations](https://herdr.dev/docs/integrations/)
- [Agent skill](https://herdr.dev/docs/agent-skill/)
- [Session state and restore](https://herdr.dev/docs/session-state/)
- [Persistence and remote access](https://herdr.dev/docs/persistence-remote/)
- [Configuration](https://herdr.dev/docs/configuration/)
- [Config reference](https://herdr.dev/docs/config-reference/)
- [Plugins](https://herdr.dev/docs/plugins/)
- [Marketplace](https://herdr.dev/docs/marketplace/)
- [Install](https://herdr.dev/docs/install/)
- [Official compare](https://herdr.dev/compare/)
- [官方 GitHub](https://github.com/herdrdev/herdr)
- [v0.8.0 release](https://github.com/herdrdev/herdr/releases/tag/v0.8.0)
- [v0.8.0 LICENSE](https://github.com/herdrdev/herdr/blob/v0.8.0/LICENSE)
- [v0.8.0 socket permission source](https://github.com/herdrdev/herdr/blob/v0.8.0/src/server/socket_paths.rs)
- [v0.8.0 API server source](https://github.com/herdrdev/herdr/blob/v0.8.0/src/api/server.rs)
- [v0.8.0 logging source](https://github.com/herdrdev/herdr/blob/v0.8.0/src/logging.rs)
- [YC/公司方向官方公告](https://herdr.dev/blog/herdr-is-joining-y-combinator/)

### 12.3 证据限制

- 这是文档与源码调研，不是运行时验收；未证明当前主机上的真实集成质量。
- 官网与 `master` 会继续变化；版本相关结论尽量绑定 v0.8.0 tag，未来应重新核对。
- “没有 task/memory/RBAC 等”是对 v0.8.0 公开核心 schema、CLI、docs 与源码的限定性结论，不排除社区 plugin 或未来版本补充。
- 未使用登录态、未查看私有路线图、未联系公司，因此商业计划、SLA 与未来云功能保持未知。
