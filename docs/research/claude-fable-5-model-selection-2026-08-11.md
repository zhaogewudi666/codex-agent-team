# Claude Fable 5 模型选择核对

日期：2026-08-11  
范围：Anthropic/Claude Code 官方资料、本机 Claude Code 2.1.221 只读帮助输出、本仓库 Claude 适配器的只读检查，以及主 Agent 执行的插件原生精确模型 canary 证据。未安装或升级软件。

## 结论

用户所说的 **Claude Fable 5 确实存在**，不是误称。官方精确模型 ID 是 `claude-fable-5`，Claude Code 别名是 `fable`。Anthropic 将它定位为当前最强的广泛发布模型，重点面向高难度推理、含糊架构决策和长程 Agent 工作。本机原生 canary 已确认当前账号能够实际调用该精确模型；对于这次“如何重构多 Agent 协同系统”的架构审查，**Fable 5 比 `claude-sonnet-4-5-20250929` 更合适，应当作为 Claude 主审模型**。

Sonnet 4.5 并非没有能力给出好建议：Anthropic 在发布时将它定位为擅长 Agent、编码、规划和复杂软件生命周期任务的模型。但截至本次核对日期，它已不是 Anthropic 的最高能力层；Fable 5 是跨代、跨能力层的更优选择。此前选用 Sonnet 4.5 可以产出有价值的独立意见，但不足以代表“调用当前可用 Claude 的最高审查能力”。

## 已核实事实

| 项目 | 结论 | 证据 |
| --- | --- | --- |
| 正式名称 | Claude Fable 5 | [Anthropic 发布公告](https://www.anthropic.com/news/claude-fable-5-mythos-5) |
| 精确 Claude API ID | `claude-fable-5` | [Claude Models overview](https://platform.claude.com/docs/en/about-claude/models/overview) |
| Claude Code 别名 | `fable`；`best` 在组织有权限时也会选择 Fable 5 | [Claude Code model configuration](https://code.claude.com/docs/en/model-config) |
| 模型定位 | Anthropic 当前广泛发布模型中能力最高，面向最困难推理和长程 Agent 工作 | [Fable 5 官方模型说明](https://platform.claude.com/docs/en/about-claude/models/introducing-claude-fable-5-and-claude-mythos-5) |
| Claude Code 最低版本 | 2.1.170 | [Claude Code v2.1.170 release](https://github.com/anthropics/claude-code/releases/tag/v2.1.170) |
| 本机版本 | 2.1.221，满足最低版本要求 | 本机只读命令 `claude --version` |
| 精确选择方式 | `claude --model claude-fable-5`；也可用 `claude --model fable` | [Claude Code CLI reference](https://code.claude.com/docs/en/cli-usage) 与本机 `claude --help` |
| 本机账号可调用性 | 已由插件原生 canary 验证 `claude-fable-5` 调用成功并验收通过 | 本报告“原生 canary 证据” |
| 全球可用状态 | 2026-07-01 起恢复向全球 Claude Code 用户提供；订阅使用随后受 usage credits 约束 | [Anthropic redeployment notice](https://www.anthropic.com/news/redeploying-fable-5) |

`claude-fable-5` 虽然没有日期后缀，但官方说明 4.6 代之后的无日期 ID 仍是固定快照，而不是自动漂移的“latest”指针。因此插件应使用精确 ID `claude-fable-5`，不应使用会随账户能力变化的 `best` 别名。[Model IDs and versioning](https://platform.claude.com/docs/en/about-claude/models/model-ids-and-versions)

## Fable 5 与 Sonnet 4.5 对本任务的能力差异

| 维度 | Claude Fable 5 | Claude Sonnet 4.5 | 对本任务的影响 |
| --- | --- | --- | --- |
| 当前能力层级 | Anthropic 最强广泛发布模型，位于 Opus 之上的 Mythos-class 能力层 | 2025 年发布的 Sonnet 层模型；仍为 active，但不再是当前最高层 | 高影响架构决策应优先 Fable 5 |
| 官方推荐任务 | 含糊问题、根因调查、架构决策、超长自主工作和困难推理 | 日常编码、端到端开发、规划、工具使用和规模化任务 | 本次 Agent 协同系统设计更贴合 Fable 5 的推荐区间 |
| 长程能力 | 默认 1M context，最多 128k 输出；始终启用 adaptive thinking | 200k context，最多 64k 输出；属于较早的手动 thinking 代 | 大代码库、多轮方案与跨 Agent 证据整合更利于 Fable 5 |
| 自检与验证 | Claude Code 官方说明其更经常主动调查和验证工作 | 能完成规划、测试与复杂编码，但官方没有赋予同等级定位 | 架构挑战与失败模式分析应由 Fable 5 主审 |
| 成本 | API 标价 $10/M input、$50/M output；订阅上通常需要 usage credits | API 标价 $3/M input、$15/M output | Fable 单 token 约为 Sonnet 4.5 的 3.3 倍，应放在高价值决策点 |

Anthropic 还报告 Fable 5 在长任务上的领先会随任务复杂度增加，并在其 FrontierCode 评估叙述中强调高质量生产代码任务与 token 效率。该证据支持“把 Fable 用在最困难审查节点”，但它不是本仓库任务的直接 A/B 测试，不能据此承诺本次审查一定提升多少百分比。[Fable 5 announcement](https://www.anthropic.com/news/claude-fable-5-mythos-5)

Sonnet 4.5 的官方页面仍证明它具备规划、复杂编码、Agent 协调和架构理解能力。因此，使用 Sonnet 4.5 得到的意见不能简单视为无效；问题在于当任务明确追求最高质量、且 Fable 5 已可用时，继续固定 Sonnet 4.5 是不合适的模型路由。[Claude Sonnet 4.5](https://www.anthropic.com/claude/sonnet)

## 本机和插件能否精确选择 Fable 5

本机只读输出为：

```text
$ claude --version
2.1.221 (Claude Code)

$ claude --help
--model <model>  Model for the current session. Provide an alias for the latest
                 model (e.g. 'fable', 'opus', or 'sonnet') or a model's full
                 name (e.g. 'claude-fable-5').
```

因此可以确认：**本机 CLI 具备解析并精确请求 `claude-fable-5` 的能力。**

本仓库适配器也已经把任务包中的 `environment.model` 原样传给 Claude Code 的 `--model`，并在 CLI 报告的模型身份不同时失败，而不是静默接受替代模型：

- [src/providers/claude/invocation.mjs](../../src/providers/claude/invocation.mjs)
- [tests/claude/identity-and-attestation.test.mjs](../../tests/claude/identity-and-attestation.test.mjs)

所以，仅就“精确传入 Fable 5 模型 ID”而言，当前插件不需要新增适配器架构；下一次 Claude 任务包可以把 `environment.model` 设置为 `claude-fable-5`。

### 原生 canary 证据

主 Agent 随后通过当前插件执行了精确模型原生 canary，结果如下：

| 字段 | 结果 |
| --- | --- |
| Plugin version | `0.4.0` |
| Plugin commit | `0ab54a996a39a172650be0f57587e7d96e4de9e1` |
| Claude Code version | `2.1.221` |
| Requested exact model | `claude-fable-5` |
| Status | `completed` |
| Accepted | `true` |
| Terminal | `true` |
| Response | `CODEX_AGENT_TEAM_CLAUDE_OK` |
| Error | `null` |
| Changed paths | `[]` |

这组证据确认了当前账号、本机 Claude Code 和插件 v0.4.0 的组合能够实际调用并验收精确的 `claude-fable-5`，而不仅是 CLI 能解析参数。canary 没有产生文件修改。它没有测量 usage credits 余额、周配额或持续调用上限，因此不能据此推断剩余额度。

## 尚未确认的边界

1. **具体 credits 和配额仍未测量。** 原生 canary 已验证当前账号 entitlement 和单次实际调用，但没有给出 usage credits 余额、周配额、限流阈值或可持续调用次数。
2. **后续每次调用仍需验证实际模型。** 官方说明 `availableModels`、组织限制、zero data retention、用量资格和安全分类器都可能阻止选择或触发替换；插件必须继续以 stream init 中的实际模型身份作为验收依据。
3. **没有官方“架构审查”专项 head-to-head。** Anthropic 提供的是模型定位、通用编码/长程 Agent 评估和客户评测，没有发布 Fable 5 对 Sonnet 4.5 在本项目方案审查上的直接分数。
4. **Fable 安全分类器可能触发回退。** 尤其是网络安全和生物领域。普通 Agent 调度架构评审不属于官方列出的高频触发领域，但不能假定永不触发；发生回退时不能把结果继续标记为 Fable 5 输出。

## 建议

1. **纠正这次模型路由：** 当前账号调用能力已经验证，应重新用精确 ID `claude-fable-5` 对多 Agent 协同重构方案做一次独立高强度审查；Sonnet 4.5 的既有结论保留为较低成本的第二意见，而不是 Claude 最高能力代表。
2. **按决策价值路由，不按品牌固定：** Fable 5 用于架构冻结、复杂根因、跨 Agent 冲突裁决和最终高风险审查；日常实现和大批量检查优先 Sonnet 5 或其他经本项目实测通过的高性价比模型。没有理由继续把 Sonnet 4.5 固定为所有 Claude 任务的默认模型。
3. **原生接入证据已经满足：** 插件 v0.4.0 的精确模型 canary 已确认认证、entitlement、模型身份、终态和验收结果；下一步应直接用 `claude-fable-5` 重做本次架构审查，并记录实际 attestation 和消耗情况。
4. **不要使用 `best` 做发布级固定：** 它会随组织权限解析；任务包和发布证据应固定 `claude-fable-5`，并记录 Claude Code 版本及实际 attestation。

## 官方来源

- [Claude Fable 5 and Claude Mythos 5 announcement](https://www.anthropic.com/news/claude-fable-5-mythos-5)
- [Introducing Claude Fable 5 and Claude Mythos 5 — Claude Platform Docs](https://platform.claude.com/docs/en/about-claude/models/introducing-claude-fable-5-and-claude-mythos-5)
- [Models overview — Claude Platform Docs](https://platform.claude.com/docs/en/about-claude/models/overview)
- [Model IDs and versioning — Claude Platform Docs](https://platform.claude.com/docs/en/about-claude/models/model-ids-and-versions)
- [Claude Code model configuration](https://code.claude.com/docs/en/model-config)
- [Claude Code CLI reference](https://code.claude.com/docs/en/cli-usage)
- [Claude Code v2.1.170 release](https://github.com/anthropics/claude-code/releases/tag/v2.1.170)
- [Redeploying Claude Fable 5](https://www.anthropic.com/news/redeploying-fable-5)
- [Claude Sonnet 4.5 model page](https://www.anthropic.com/claude/sonnet)
