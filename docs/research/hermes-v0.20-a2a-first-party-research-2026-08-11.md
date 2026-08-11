# Hermes Agent v0.20.0 A2A 与 Codex Agent Team 适配评估

- 评估日期：2026-08-11
- Hermes 发布提交：`3c27eb6234bf91b8ceee9e9071591b31e9b148cb`
- 本机检查提交：`3bd844edf1777a680115f88a68474b4fb434092f`
- 本机 CLI：Hermes Agent `v0.20.0 (2026.8.3)`
- 结论等级：适合试点为 Hermes 通道和通用任务传输；不适合单独承担完整团队编排

## 结论

Hermes A2A 是真实的 Agent 间协议实现，不是终端工作台包装。它解决了独立 Agent 之间的发现、投递、任务状态、持续对话和结果回传问题，明显比 Herdr/Orca 更接近本项目需要的运行时能力。

它仍然不是完整的团队控制面。A2A 只规定 Agent 如何互相发现、发消息和跟踪任务；谁拆任务、谁参与设计讨论、谁审查谁、代码怎样隔离、结果怎样验收与集成，仍需要 Codex 和本插件负责。

推荐：不要让 Hermes 替代 Codex Agent Team，也不要再造工作台。将现有插件重构为“控制面 + 多种 Agent 传输”，新增 Hermes A2A adapter；随后把 Claude Code 与 Grok 的一次性会话升级为可继续的原生会话。可选的第二阶段才是把插件暴露为 A2A server，让 Hermes 能反向调用 Claude/Grok。

## v0.20.0 实际提供的能力

发布提交的信息明确把 A2A v1.0 列为 v0.20.0 内容。A2A 代码最早于 2026-06-07 合入，7 月补齐 v1.0、SSE、推送、反循环、租户/多 Agent 路由和 SDK 兼容修复；v0.20.0 发布提交已经包含完整实现。发布提交与本机当前提交在 A2A 源码和测试路径上无差异。

Hermes 同时提供入站和出站能力：

- `a2a_discover(url)`：读取 Agent Card。
- `a2a_call(agent, message, context_id?)`：发送任务，使用 `context_id` 继续多轮会话。
- `a2a_list()` / `a2a_history()`：查看 peer、指标和持久化会话。
- `a2a_orchestrate(capability, message, mode)`：按静态 capability 并发调用多个 peer。
- 入站 Agent Card、JSON-RPC `SendMessage`、`SendStreamingMessage`、任务查询/列表/订阅/取消、SSE 与 push notification。
- 入站任务进入 Hermes live gateway session，因此使用该 Hermes Agent 自己的模型、memory 和 tools。
- 一个 A2A endpoint 可以按 URL path 或 `tenant` 路由多个 Hermes profile。转发 profile 通过独立 `HERMES_HOME` 启动 `hermes chat`，同一 A2A context 后续会恢复具体 Hermes session。

这使“多个有独立配置和上下文的 Hermes Agent 互相协作”成为真实能力，而不只是复制提示词的临时 subagent。

## 关键局限

### 1. A2A 是传输协议，不是团队大脑

Agent Card、Task、Message、Artifact 和 `contextId` 解决互操作，但不提供设计评审规则、任务依赖图、角色分配、写入所有权、验收或集成决策。这些属于 client/orchestrator。

### 2. Hermes 的出站 client 比入站 server 简单

`a2a_call` 当前同步执行一次 `SendMessage` 并等待 HTTP 返回；没有在模型工具层完整消费 SSE、push 或异步 poll。`a2a_orchestrate` 只按配置里的 capability 做并发 fan-out：

- `all` 返回所有结果；
- `first` 返回第一个成功结果；
- `best` 只是选“最长成功回复”，不是质量裁判；
- peer 需要预先知道 URL 或写入配置，不是自动扫描网络发现；
- `first` 取消 Python future 不等于终止已经运行的远端 Agent。

因此它可用于并发咨询和委派，但不能直接承担高质量自动团队调度。

### 3. 取消不是真正终止

Hermes 明确记录：`tasks/cancel` 只把任务标为 canceled 并丢弃后续回复，不能中止 live session 正在执行的 turn。

### 4. 对话轮次有限

同一 `contextId` 默认最多 5 次 ping-pong，硬上限 20。它足够做一两轮设计交锋，但不适合把无边界群聊当作主要工作流。

### 5. Codex、Claude Code、Grok CLI 不是现成 A2A server

本机三者的当前 CLI help 都没有 A2A endpoint。Codex 有 MCP/app-server，Claude Code 和 Grok 有 session resume，Grok 还使用 ACP；这些能被包装成 A2A，但 Hermes v0.20.0 不会自动完成包装。

## 对当前插件的适配方式

### 直接适配：推荐先做

新增 `HermesA2ATransport`，由 Codex 通过现有 MCP 插件调用 Hermes endpoint：

- `discover`
- `startTask`
- `pollTask`
- `continueContext`
- `cancelTask`
- `history`

这样 Hermes 是独立、持续、全能力的 Agent，而不是隐藏的一次性 CLI worker。A2A `contextId` 映射插件 session，A2A `taskId` 映射 task attempt，Artifact 映射结构化结果。

需要扩展当前只有 `claude-code` / `grok-build` 的 provider enum、MCP tools、health、attestation 和 result contract。现有 worktree observer、任务 packet、增量 poll、changed-path 验收和 Codex 最终集成可以继续复用。

### 间接适配：随后做

将 provider-specific MCP tools 收敛到一个通用 `AgentSession` 接口：

```text
discover / health
start / poll / send
cancel / close
attest / collectArtifacts
```

适配器分别为：

- Claude Code native CLI/session
- Grok native ACP/session
- Hermes A2A/context

当前插件的 Claude/Grok `send` 明确总是拒绝，`continuable` 固定为 `false`；而本机 Claude Code 和 Grok CLI 均已提供 resume 能力。因此实现用户想要的设计讨论时，真正需要重构的是插件会话合同，而不是 A2A 协议本身。

### 可选 A2A bridge：不是第一阶段

在通用会话层稳定后，可把 Claude/Grok adapter 暴露成 A2A Agent Card/endpoint。这样 Hermes 可以主动调用它们，形成双向 peer 协作。但这会新增 HTTP 生命周期、端口、异步任务和协议一致性维护，不应阻塞最先可用的 Codex 主导工作流。

## 对开发效率和 token 利用率的判断

A2A 能消除人工复制消息并复用 Hermes 的独立上下文，因此会提高多 Agent 实际利用率；它本身不会降低 token。若把所有任务广播给所有 Agent，反而会增加重复上下文和汇总成本。

建议的高效模式是：

1. Codex 拆分任务并挑选真正需要的 specialist。
2. 设计阶段并行获取独立方案，只进行一轮有针对性的交叉质疑。
3. Codex 综合并冻结接口。
4. 实现阶段使用不重叠 deliverable/worktree。
5. 只把 diff、契约、测试失败和必要上下文发给 reviewer。
6. Codex 最终验收和集成。

这能让 Claude、Grok、Hermes 的订阅用于各自高价值工作，同时避免为了“看起来像团队”制造无效 Agent 对话。

## 本机验证

在未启动真实 gateway、未调用模型、未改 Hermes 配置的条件下运行：

```text
venv/bin/python -m pytest tests/plugins/test_a2a_plugin.py tests/plugins/test_a2a_phase23.py -q
151 passed, 17 deselected

venv/bin/python -m pytest tests/plugins/test_a2a_plugin.py tests/plugins/test_a2a_phase23.py -q -m integration
17 passed, 151 deselected
```

合计 168 个相关测试通过。集成测试启动本地 HTTP adapter 并使用 mock/fake Agent；它证明协议实现和本地 round-trip，不证明真实模型质量、订阅稳定性或长时间生产运行。官方文档声称与 Python `a2a-sdk` 做过互操作验证，但仓库所选测试中没有直接导入官方 SDK，因此本次没有独立复现该声明。

## 一手来源

- Hermes v0.20.0 发布提交：<https://github.com/NousResearch/hermes-agent/commit/3c27eb6234bf91b8ceee9e9071591b31e9b148cb>
- Hermes A2A 官方文档：<https://hermes-agent.nousresearch.com/docs/user-guide/messaging/a2a>
- v0.20.0 A2A client 源码：<https://github.com/NousResearch/hermes-agent/blob/3c27eb6234bf91b8ceee9e9071591b31e9b148cb/plugins/platforms/a2a/tools.py>
- v0.20.0 A2A adapter 源码：<https://github.com/NousResearch/hermes-agent/blob/3c27eb6234bf91b8ceee9e9071591b31e9b148cb/plugins/platforms/a2a/adapter.py>
- A2A v1.0 任务生命周期：<https://a2a-protocol.org/latest/topics/life-of-a-task/>
- A2A v1.0 Agent Discovery：<https://a2a-protocol.org/latest/topics/agent-discovery/>
- A2A v1.0 specification：<https://a2a-protocol.org/latest/specification/>
