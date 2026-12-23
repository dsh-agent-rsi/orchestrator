# Orchestrator CLI · JSON v1

[English](PROTOCOL.md) · [README](README.zh-CN.md)

通过标准输入向 `dsh-orchestrator --json`（或 `dsh-rsi-orchestrator --json`）传入单个 UTF-8 JSON 对象，或使用子命令参数。成功响应均包含 `schemaVersion: 1`、`producer: "dsh-agent-rsi/orchestrator"` 与 `action`。失败时退出码为 `1`，标准输出打印 `{"schemaVersion":1,"producer":"dsh-agent-rsi/orchestrator","error":{"message":"..."}}`。

## 子命令

| action | 参数 / 必填字段 | 说明 |
| --- | --- | --- |
| `validate` | `--config <FILE>` / `config` | 校验活动配置并返回确定性 `configHash`（不包含 `budget`，便于 `--resume` 时扩充预算） |
| `discover` | `--id <ID>`（可配 `--project <NAME>`）、`--record <FILE>` 或 `--project <NAME>`（批量模式；单目标模式可选 `--store <DIR>`，通用可选 `--strategy auto\|before_delegation\|task_start\|before_failure\|last_end`、`--replay-timeout-ms N`） | 单目标模式调用 `dsh-replay inspect --tree` 并关联 `subagentCheckpoints`；批量模式（仅传 `--project`）通过 JSON v1 调用 `dsh-replay list --project`，隔离单条会话检查失败、按会话哈希大小写不敏感去重任务 ID，并输出 `recommendedTasks[]`（补全 `spec` 后即可运行） |
| `run` | `--config <FILE> --archive <DIR>`（可选 `--resume`、`--replay-timeout-ms N`、`--eval-timeout-ms N`） | 执行静态候选与多轮 proposer 循环，落盘 Archive 与 Reader 报告（变体自动继承 `parentId`/`seedVariant`；Reader 渲染失败仅记录 `reportError` 而不覆写准入结果） |
| `status` | `--archive <DIR>` | 读取 `state.json` 返回进度、前沿与候选列表 |
| `report` | `--archive <DIR>`（可选 `--out <FILE>`） | 根据 Archive 状态重新生成 `summary.md` |

## 活动配置格式（`version: 1`）

拒绝任何未知键。

- `version`：必须为 `1`
- `campaign`：匹配 `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/` 的标识
- `project`：可选项目标识，匹配 `/^[a-z0-9][a-z0-9._-]{0,31}$/`（不能以 `.` 结尾或使用 Windows 保留设备名；启用时需配合 `dsh-replay >= 0.2.1`；未配置时省略以保持历史 `configHash` 与 `--resume` 兼容）
- `tasks`：非空数组，每项为 `{ id, sessionId, at | turn, spec, store?, maxSteps?, maxTreeSteps?, account?, targetMode?: "root" | "subagent" }`
- `repeats`：整数 `1..20`（默认 `1`）
- `seedVariant`：可选基线变体（`inject | prompt | system | patch | provider | model | reasoningEffort | maxSteps | maxTreeSteps | account`）
- `candidates`：可选静态候选列表 `[{ name, hypothesis?, parentId?, variant }]`
- `proposer`：可选 `{ command, timeoutMs?, env?, config?, maxProposalsPerRound? }`
- `selectionPolicy`：`"best" | "pareto" | "latest_admitted" | "explore_ucb"`（默认 `"pareto"`）
- `baselineMode`：`"seed" | "parent"`（默认 `"seed"`）
- `admission`：`{ mode?: "pass" | "improve_or_maintain" | "pareto_non_dominated", requireAggregatePass?: boolean, minPassRate?, maxTreeSteps?, maxTreeOutputTokens? }`
- `aggregateConfig`：可选文件路径或内联 `dsh-eval aggregate` 配置对象
- `preflight`：可选 L0 确定性预检门禁（0 LLM token；未配置时省略以保持 `configHash` 不变）：`{ failFast?: boolean（默认 true）, checks: [{ name, command, cwd?, timeoutMs?（1..3600000，默认 60000）, env?, when?: "always" | "has_patch"（默认 "always"）, format?: "exit_code" | "json"（默认 "exit_code"） }] }`（1–32 项）。跨平台推荐使用数组形式 `command`（如 `["node", "scripts/check-patch.mjs"]`）；含路径分隔符的相对 `command[0]` 基于 `cwd`（默认为活动配置 `baseDir`）解析。字符串命令在 POSIX 下经 `/bin/sh`、在 Windows 下经 `cmd.exe` 执行。
- `canary`：可选 L1 小样本快速筛查阶段（未配置时省略以保持 `configHash` 不变）：`{ tasks?: string[], repeats?: 1..repeats（默认 1）, admission?, aggregateConfig? }`。必须选择少于全量 `tasks` 的任务子集，或少于全量 `repeats` 的重复次数。`canary.admission` 使用独立默认值（`{ mode: "improve_or_maintain", requireAggregatePass: false }`），不会隐式继承顶层 `admission` 或 `aggregateConfig`。仅当出现明确 `rejected` 时在 L2 前早停（`admitted` 与 `inconclusive` 均晋级 L2；`error` 计入 `consecutiveErrors`）。当 `canary.repeats === repeats` 时，晋级后的 L1 任务结果与 worktree 直接复用到 L2、零重复回放（注：以 L1 通过为条件进入 L2 会引入约 K/N 量级的 optional-stopping 选择偏差，以换取显著的回放成本节省）；当 `canary.repeats < repeats` 时，L1 写入 `canary/tasks/`，L2 按全量配对 `repeats` 重新执行所有任务。部分 canary 基线绝不会写入 `seed.metrics`。
- `reports`：`{ enabled?: boolean, formats?: ("html" | "md")[] }`（默认 `{ enabled: true, formats: ["html", "md"] }`）
- `budget`：`{ maxRounds?, maxCandidates?, maxReplayCalls?, maxConsecutiveErrors? }`。每个候选开始前按 `maxReplayCallsPerCandidate(config)`（`tasks.length`，若 `canary.repeats < repeats` 则为 `canary.tasks.length + tasks.length`）预留预算，确保 `budgetUsed.replayCalls` 绝不超限。

## L0 Preflight 预检协议

- 上下文 JSON 原子写入 `candidates/<id>/preflight-input.json`，通过环境变量 `DSH_RSI_PREFLIGHT_INPUT` 传递路径（不经 stdin 传输，避免大 prompt 触发 `EPIPE`）。
- 默认注入环境变量（可被 `check.env` 覆盖）：`DSH_RSI_PREFLIGHT_INPUT`、`DSH_RSI_CAMPAIGN`、`DSH_RSI_CANDIDATE_ID`、`DSH_RSI_CHECK_NAME`、`DSH_RSI_CANDIDATE_DIR`、`DSH_RSI_BASE_DIR`、`DSH_RSI_ARCHIVE_DIR`，以及可选的 `DSH_RSI_PROJECT`、`DSH_RSI_VARIANT_PATCH`（未设置时会从子进程环境中移除）。
- **`fail` 与 `error` 区分**：
  - `fail`（正常淘汰，`stage: "preflight"`，`consecutiveErrors = 0`，消耗 0 次 `replayCalls`）：`exit_code` 模式非零退出、`json` 模式返回 `status: "fail"`，或触发 `timeoutMs` 超时（捕获正则回溯/解压死循环）。
  - `error`（运行期故障，`consecutiveErrors += 1`；静态候选可在 `--resume` 时自动重试）：进程启动失败（`ENOENT`/`EACCES`）、信号终止（`status === null`）、shell 执行错误（POSIX `126`/`127`、Windows `9009` 或 `cmd.exe` 命令未识别的退出码 `1`）、`json` 模式输出非法 JSON/状态，或非零退出却返回 `status: "pass"`。
  - `failFast: false` 时 `fail` 优先于 `error`；`json` 模式的 `metrics` 仅保留有限标量值。

## 外部 Proposer 协议

- **Stdin**：`{ schemaVersion: 1, producer, campaign, project?, round, maxProposals, config, parent, frontierIds, bestCandidateId, tasks, history }`（启用分层门禁时，`history[]` 会附带 `stage`、`preflight`、`canary` 摘要）
- **Stdout**：`{ proposals: [{ name, hypothesis?, variant }], stop?: boolean, reason?: string }`
- 候选名不能为 `"baseline"`；`prompt` 与 `inject` 互斥。

## Archive 目录结构

```text
<archive>/
  state.json
  events.jsonl
  summary.md
  wt/
    <hash>/
  candidates/<id>/
    candidate.json
    preflight-input.json
    preflight.json
    canary/
      eval-aggregate.json
      tasks/<taskId>/
        replay-compare.json
        eval-compare.json
    eval-aggregate.json
    tasks/<taskId>/
      replay-compare.json
      eval-compare.json
    reports/
      aggregate.html
      aggregate.md
  rounds/<round>/
    proposer-input.json
    proposer-output.json
```

`<hash>` 在 L2 及复用 L1 任务中为 `sha256(JSON.stringify([candidateId, taskId])).slice(0, 12)`，在独立重复次数 L1 任务中为 `sha256(JSON.stringify([candidateId, "canary", taskId])).slice(0, 12)`；每个 arm 的 checkout 路径记录在 `replay-compare.json` 中。
