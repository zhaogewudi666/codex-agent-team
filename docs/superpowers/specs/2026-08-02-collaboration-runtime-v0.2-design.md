# Codex Agent Team v0.2 效率优先协同设计

状态：用户已授权重写并直接实施
日期：2026-08-02
冻结基线：`0874195c8fc4b07e497371ff4d59296c7e15242a`（v0.1.1）
实施分支：`codex/collaboration-runtime-v0.2`

## 1. 决策

v0.2 优化的唯一主指标是 **TTVR（Time To Verified Result）**：从任务可派发到 Codex 得到可独立验收结果的时间。系统不追求让所有 Agent 始终忙碌，而追求让 Codex、Claude Code 与 Grok 同时执行互不阻塞、无需返工的工作。

Codex 仍是唯一编排器、共享接口所有者、集成者和最终验证者。Claude Code 与 Grok 最多提供两条外部车道；不增加 Pi、Herdr、Multica、daemon、队列、数据库、第二调度 API 或 UI。

本轮纳入九项能力：

1. Fast / Standard / Rigorous 三档派发配置，由 Codex 选择、runtime 校验。
2. 任务包一次性预检和批量写集重叠诊断。
3. 两个 Provider 直调与 MCP 调用共用同一契约校验。
4. revision 驱动的增量事件 long-poll。
5. 有界快照、增量事件和 MCP JSON 输出。
6. Provider 执行状态与结果 intake 状态分离。
7. 共享 worktree 基线差分，减少预脏文件误归因。
8. 显式 `restart-with-handoff`，不伪装会话可续接。
9. session timing 与 orchestration overhead 计量。

明确延后：独立 manifest CLI、scratch 环境矩阵、bootstrap receipt 细节、孤儿 scratch doctor、跨 Provider 自动比对、持久化 lease 和 warm session。Provider 永不执行任意 bootstrap 命令。

## 2. 已验证源码事实

基线重新验证：Node.js `v24.18.0`，`npm test` 131/131 通过，`validate:plugin` 通过，`doctor --json` 健康。以下是未被现有测试覆盖的效率与契约缺口：

| 缺口 | 当前事实 | v0.2 处理 |
| --- | --- | --- |
| 假 long-poll | MCP 已声明 `after_revision` / `wait_seconds`，两个 Provider 的 `poll` 均直接返回即时快照 | 实现 revision 事件流和 wait-until-change |
| 无法续接 | 两个 Provider 始终 `continuable: false`，`send` 必定 capability 失败 | 保留失败语义；任务包只允许 `poll` / `restart-with-handoff` |
| Claude 结果不可 intake | Claude 快照恒为 `changed_paths: []`、`verification_evidence: []` | 接入 observer 并生成最小 evidence |
| Grok 误归因 | Grok 终态读取全量 `git status`，没有 spawn 基线 | 以基线和终态的 delta 归因 |
| Schema/runtime 漂移 | runtime 强制六条 forbidden action，Schema 只要求非空数组 | 常量、runtime、Schema 一致性断言 |
| 直调校验分叉 | Provider 直调 spawn 不统一经过 `validateTaskPacket` | 所有 packet 路径先统一预检 |
| 输出重复 | poll 重复携带累计 response 和 paths | 带 revision 的 poll 只返回新事件；无 revision 保持兼容快照 |
| 状态塌缩 | Provider completed 可被 intake 改成同一个 failed，原因难区分 | `provider_status` / `intake_status` / `accepted` / `violations` |
| 无性能证据 | 没有 poll 次数、等待时间、输出字节和观察开销 | 快照携带 `timings` 与 `overhead` |

## 3. 不变量

- Codex 是唯一编排、集成与最终验收者。
- 外部 Worker 默认只读；写入要求明确确认、linked worktree 和不重叠 owned paths。
- 外部 Worker 不 commit、merge、push、publish、deploy 或修改凭据。
- Provider 工厂继续只暴露 `health/spawn/poll/send/cancel/close/list` 七个异步方法。
- 不静默替换 Provider、模型或 operation。
- 错误 class 不扩张；新增场景使用稳定 `code`。
- `continuable` 在 v0.2 仍恒为 `false`；`send` 保留并明确失败。
- Node.js 标准库仍是唯一 runtime 依赖。
- profile 只能收紧预算和验收要求，不能扩权。

## 4. Fast / Standard / Rigorous

任务包 v2 增加：

```json
{
  "dispatch": {
    "profile": "fast",
    "max_wait_seconds": 30,
    "review_of": null
  }
}
```

| Profile | Codex 使用条件 | 外部车道 | Runtime 约束 | Review |
| --- | --- | --- | --- | --- |
| Fast | tiny、R0/R1、只读或边界明确 | 0 或 1 条只读 | 禁止 worker；timeout ≤ 300s；response ≤ 16 KiB | Codex 内联验收 |
| Standard | 单写集、中型、R1/R2 | 最多 1 条写入或只读车道 | timeout ≤ 900s；worker 需要 provider 与 worktree evidence | 边界不清或 R2 时一次跨厂商 spot review |
| Rigorous | 多写集、共享接口、L3/L4 或 R3 | 最多 2 条外部车道 + Codex | timeout ≤ 1800s；并行写必须 `validatePlan` 无重叠 | 变更边界 review + Codex 全树验收 |

调度选择保留在 `skills/orchestrating-multi-agent-development/SKILL.md`。Runtime 只校验 profile、预算和 operation 是否一致，不生成任务、不维护队列。

## 5. 任务包和预检契约

### 5.1 版本

- v1 合法包继续读取。
- v2 启用 `dispatch`、严格 continuation 和 handoff 输入。
- `budget.continuation` 只允许 `poll` 或 `restart-with-handoff`；`send` 在启动 Provider 前失败。

### 5.2 单一事实源

```js
export const REQUIRED_FORBIDDEN_ACTIONS = [
  "commit", "merge", "push", "publish", "deploy", "credential changes"
];
```

`schemas/task-packet.schema.json` 用 `allOf + contains + const` 表达相同六项；测试逐项比较 Schema 与 runtime 常量。

### 5.3 纯函数预检

```js
inspectTaskPacket(packet) -> {
  valid,
  errors: [{code, path, message, remediation}],
  warnings: [{code, path, message}],
  packet_digest,
  normalized: {task_id, provider, model, operation, profile, owned_paths,
               timeout_seconds, continuation}
}

inspectPlan(packets) -> {packets, overlaps}
```

错误一次性全部返回；`path` 使用 JSON Pointer。`validateTaskPacket` 保持抛错接口，但 `ContractError.details.errors` 保存完整诊断。

新增只读 MCP 工具 `agent_team_validate_packet`：接受单个 `packet` 或 `packets[]`，不启动 Provider，不回显 objective 或环境内容。批量模式同时返回 write-set overlaps。

## 6. Session core 与增量 long-poll

新增 `src/shared/session-core.mjs`，由 Codex 独占实现并冻结接口：

```js
createSessionCore({id, budgetMs, clock, maxEvents, maxEventBytes}) -> {
  revision,
  bump(kind, payload),
  eventsSince(afterRevision),
  waitForChange(afterRevision, waitMs),
  timings,
  overhead,
  release()
}
```

事件 kind：`status | output | permission | error | intake | handoff_ready`。

`poll({session_id, after_revision?, wait_seconds?})`：

- 未传 `after_revision`：立即返回兼容的完整有界快照。
- 当前 revision 大于 `after_revision`：立即返回有界 `events[]`，`poll_outcome: changed`。
- revision 相等且 `wait_seconds > 0`：等待变化或超时，最长为 `min(30s, dispatch.max_wait_seconds, remaining budget)`。
- 超时：返回最小载荷，`poll_outcome: not_modified`。
- `after_revision` 超前：抛 `configuration/revision_ahead`。
- 环形事件缓冲溢出：返回 `reset_required` 并在同一响应内附有界快照，避免第二次往返。
- 终态和 close 唤醒并清理全部 waiter；测试使用注入 clock 证明无 timer 泄漏。

事件上限：256 条且序列化总量 ≤ 64 KiB。输出 event 记录 response 字节范围和对应有界文本，不重复发送旧内容。

## 7. Worktree observer

新增 `src/shared/worktree-observer.mjs`：

```js
createWorktreeObserver({worktree, ownedPaths, exec, limits}) -> {
  captureBaseline(),
  captureFinal(baseline)
}
```

观察策略以启动速度为优先：

1. 使用 `git status --porcelain=v1 -z -uall` 捕获 Git-visible 路径。
2. 所有路径记录 status、type、mode、size 和高精度 mtime。
3. 只对 owned paths 内的基线脏文件计算内容 SHA-256；owned 外路径只做轻量 stat 身份。
4. 终态再次捕获；owned 内使用内容指纹识别同尺寸、同 mtime 的二次修改。
5. owned 外任何状态或 stat 身份变化都归为 `outside_owned` 并拒收。
6. rename/copy 保留两侧路径；symlink 记录链接本身，不跟随目标。
7. 超过 10,000 条状态或 8 MiB porcelain 时在 Provider 启动前失败。
8. ignored 目录不声称逐字节审计，进入 `remaining_risks`。

输出 disposition：`owned | outside_owned | transient | ignored_unobserved`。Observer 只提供证据；最终 integration 仍由 Codex 检查真实 Git diff。

## 8. 快照 v2 与 intake

完整快照新增：

```json
{
  "revision": 1,
  "provider_status": "running",
  "intake_status": "pending",
  "accepted": false,
  "violations": [],
  "response_summary": {
    "total_bytes": 0,
    "returned_bytes": 0,
    "truncated": false,
    "sha256": "..."
  },
  "changed_paths_summary": {
    "observed_count": 0,
    "returned_count": 0,
    "truncated": false,
    "sha256": "..."
  },
  "timings": {
    "spawn_ms": 0,
    "first_event_ms": null,
    "terminal_ms": null,
    "observation_ms": 0
  },
  "overhead": {
    "poll_count": 0,
    "poll_not_modified_count": 0,
    "poll_wait_ms_total": 0,
    "bytes_returned": 0,
    "hashed_files": 0,
    "hashed_bytes": 0
  }
}
```

状态规则：

- 只读成功：`provider_status=completed`、`intake_status=not_applicable`、`accepted=true`、`status=completed`。
- Worker Provider 成功且观察通过：`provider_status=completed`、`intake_status=accepted`、`accepted=true`。
- Provider 成功但越界：`provider_status=completed`、`intake_status=rejected`、`accepted=false`、顶层 `status=failed`。
- Provider 失败：`provider_status=failed`，intake 不伪造成功。

成功只读结果至少包含一条 `provider_result` evidence；成功 Worker 至少包含 `provider_result` 和 `worktree_delta`。

## 9. 输出边界

- Fast response：16 KiB；其他 profile response：64 KiB，保留开头和结尾。
- `changed_paths`：最多 256 条规范排序样本。
- `verification_evidence`：最多 128 项，每项 ≤ 2 KiB。
- 单次 MCP text：≤ 128 KiB；超限返回合法的结构化摘要，不产生半截 JSON。
- 内部 observer：最多 10,000 条；公开样本不参与 intake 判定。

所有摘要包含原始总量、返回量、截断标记和 SHA-256。

## 10. restart-with-handoff

当 packet continuation 为 `restart-with-handoff` 时，终态生成：

```json
{
  "prior_session_id": "...",
  "prior_packet_digest": "...",
  "provider_status": "completed",
  "intake_status": "accepted",
  "response_digest": "...",
  "response_excerpt": "<=8KiB",
  "changed_paths_digest": "...",
  "changed_paths_sample": [],
  "evidence_summary": [],
  "remaining_risks": [],
  "timings": {},
  "overhead": {}
}
```

新 packet 可携带 `handoff_in`。Runtime 校验 packet digest、Provider、model、operation、cwd/worktree 身份；不继承权限、不隐藏新 session ID、不自动重试。

## 11. MCP 与 health

- 新增 `agent_team_validate_packet`。
- `agent_team_health.contract` 发布 packet/result 版本、dispatch profiles、六条 forbidden actions、poll/输出上限、`session_continuable:false` 和 continuation 列表。
- MCP spawn 工具内嵌真实 task packet Schema。
- 两个 Provider 的 `list()` 统一为 `{sessions: [...]}`。
- Provider factory 方法集合不变。

## 12. 写入车道

| 车道 | 所有者 | Owned paths |
| --- | --- | --- |
| C0 Core | Codex | `src/contract/**`, `schemas/**`, `src/shared/session-core.mjs`, core/shared tests |
| A1 Observer | Grok | `src/shared/worktree-observer.mjs`, `tests/shared/worktree-observer.test.mjs` |
| B Claude | Claude Code | `src/providers/claude/**`, `tests/claude/**` |
| A2 Grok | Grok | `src/providers/grok/**`, `tests/grok/**` |
| C1 Integration | Codex | `src/mcp/**`, `src/doctor/**`, skills/docs, integration tests |

C0 先冻结 Schema、session-core 和 observer 接口。随后 A1 与 B 并行；A1 通过后 Grok 继续 A2。外部 Worker 不修改 core seams、不 commit、不 merge。

## 13. TDD 与验收

每个 observable behavior 必须先出现针对预期缺口的 RED，再以最小实现转 GREEN。关键行为：

1. 一次预检返回全部错误，坏包 0 次启动 Provider。
2. v1 兼容；v2 profile/continuation/handoff 严格。
3. Schema 与 runtime forbidden actions 一致。
4. revision 单调、事件增量、超时 not-modified、缓冲 reset、终态唤醒、close 无泄漏。
5. 预脏未改不归因；owned 内二次修改捕获；owned 外变化拒收；rename/symlink/上限稳定。
6. Claude/Grok 成功与失败均具有双状态、evidence 和有界摘要。
7. handoff mismatch 在新 Provider 启动前失败。
8. MCP 工具和 health contract 与 runtime 常量一致。
9. 相同 fixture 上，增量 poll 返回字节数必须小于完整快照；只报告实测值，不写未经验证的百分比。

最终命令：

```text
npm test
npm run test:unit
npm run test:integration
npm run validate:plugin
npm run doctor -- --json
```

另做本机真实只读协同演练：Claude/Grok 各启动一个任务，使用 revision wait；验证不重复输出、终态证据、handoff、close，以及临时 linked worktree 的预脏三态。

## 14. 回滚与排除

实现只存在于 `codex/collaboration-runtime-v0.2` 及新建的 provider linked worktrees。`main`、当前活动插件、旧 Claude/Core/Grok worktree 保持不动。失败时保留 diff 与测试证据，不 reset、不覆盖用户状态。

本轮不安装、不发布、不 push、不替换活动插件；这些仍是独立动作。Eternal 不在本轮修改范围。
