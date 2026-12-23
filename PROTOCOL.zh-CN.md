# Orchestrator CLI · JSON v1

[English](PROTOCOL.md) · [README](README.zh-CN.md)

通过标准输入向 `dsh-orchestrator --json`（或 `dsh-rsi-orchestrator --json`）传入单个 UTF-8 JSON 对象，或使用子命令参数。成功响应均包含 `schemaVersion: 1`、`producer: "dsh-agent-rsi/orchestrator"` 与 `action`。失败时退出码为 `1`，标准输出打印 `{"schemaVersion":1,"producer":"dsh-agent-rsi/orchestrator","error":{"message":"..."}}`。

## 子命令

| action | 参数 / 必填字段 | 说明 |
| --- | --- | --- |
| `validate` | `--config <FILE>` / `config` | 校验活动配置并返回确定性 `configHash`（不包含 `budget` 与 `holdout`，便于 `--resume` 时扩充预算或补充独立验收） |
| `discover` | `--id <ID>`（可配 `--project <NAME>`）、`--record <FILE>` 或 `--project <NAME>`（批量模式；单目标模式可选 `--store <DIR>`，通用可选 `--strategy auto\|before_delegation\|task_start\|before_failure\|last_end`、`--replay-timeout-ms N`） | 单目标模式调用 `dsh-replay inspect --tree` 并关联 `subagentCheckpoints`；批量模式（仅传 `--project`）通过 JSON v1 调用 `dsh-replay list --project`，隔离单条会话检查失败、按会话哈希大小写不敏感去重任务 ID，并输出 `recommendedTasks[]`（补全 `spec` 后即可运行） |
| `run` | `--config <FILE> --archive <DIR>`（可选 `--resume`、`--include-internal-errors` / `--debug`（JSON：`includeInternalErrors`）、`--replay-timeout-ms N`、`--eval-timeout-ms N`） | 执行静态候选与多轮 proposer 循环，落盘 Archive、不可变 Harness 快照与 Reader 报告（CLI JSON 输出默认剥离 `internalError`，传 `--include-internal-errors` / `--debug` 可显式查看；配置了 `holdout` 时在搜索结束后自动执行 Fresh Seed 独立验收） |
| `verify` | `--archive <DIR> --holdout <FILE>`（可选 `--candidate <ID>`、`--out <FILE>`、`--replay-timeout-ms N`、`--eval-timeout-ms N`） | 独立执行搜索后留出集验收，固定与 **Fresh Seed** 基线配对重放（始终重新执行；落盘 `holdout/<id>/verification.json`，更新 `state.holdout` 与 `summary.md`，绝不修改 `frontierIds` 或 `bestCandidateId`） |
| `status` | `--archive <DIR>`（可选 `--include-internal-errors` / `--debug`（JSON：`includeInternalErrors`）） | 读取 `state.json` 返回进度、前沿、候选列表（默认剥离 `internalError`）及可选 `holdout` 摘要 |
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
- `admission`：`{ mode?: "pass" | "improve_or_maintain" | "pareto_non_dominated", requireAggregatePass?: boolean, minPassRate?, minStrictPassRate?, maxTreeSteps?, maxTreeOutputTokens?, maxRegressionRate?, maxStrictRegressionRate?, maxRegressions?, maxEvalErrors?（默认 0）, maxInconclusiveRate?, requireCompletePairs?, allowZeroPass?（默认 false）, maxSeedPassRateDrop?, maxSeedTreeStepsRatio?, maxSeedTreeOutputTokensRatio? }`
  - 错误完整性优先判定：`errorCount > maxEvalErrors` 时返回可重试的 `status: "error"`（即使 `passRate` 为 `1.0`）。
  - 零通过率守卫默认拒绝 `passRate <= 0` 或 `strictPassRate <= 0`（除非显式设置 `allowZeroPass: true`）。
  - 配对退化门禁（`maxRegressions`、`maxRegressionRate`、`maxStrictRegressionRate`）读取 `comparison.regression`（缺失时回退到 `mcnemar`）。
  - Seed 全局防漂移守卫（`maxSeedPassRateDrop`、`maxSeedTreeStepsRatio`、`maxSeedTreeOutputTokensRatio`）仅在搜索阶段对比缓存 `seed.metrics`（不会在部分 `canary` 或 `validation` 中使用）。
- `aggregateConfig`：可选文件路径或内联 `dsh-eval aggregate` 配置对象
- `mutation`：可选结构信赖域与评测冻结配置（未配置时省略以保持 `configHash` 不变）：`{ allowFields? | frozenFields?, maxChangedFiles?, maxChangedLines?, maxChangedChars?, maxTotalChars?, maxTotalLines?, maxSystemChars?, includeFiles?, extraFrozenFiles?, freezeEvalSpecs?: boolean（默认 true） }`。`allowFields` 与 `frozenFields` 互斥。
  - 每个候选（含 `seed`）均会物化为不可变快照 `candidates/<id>/harness/`（含 `manifest.json`、内联 `.md` 与 `files/`，递归冻结 Cordis patch 引用的 `.yml`/`.yaml`/`.json`/`.mjs`/`.js`/`.cjs` 依赖及 `includeFiles`），Replay 直接针对快照路径执行。
  - `verifyHarnessSnapshot(candidate)` 会在继承父快照、每次单任务 Replay **前后**、`--resume` 恢复以及 `validation`/`holdout` 验收前重新校验 `manifest.json`、内联 `.md`、每个文件 `sha256`（含路径穿越防护）、`filesHash` 与 `manifestHash`。任何缺失或篡改都会记录 `harness_snapshot_violation` 并以 `HARNESS_SNAPSHOT_TAMPERED`（`status: "error"`、`stopReason: "harness_tampered"`） fail-closed 中止，绝不静默回退到工作区原文件。
  - 候选 delta 未修改 `patch` 且 `includeFiles` 为空时，直接继承父节点经校验的冻结 `harness/files/`，不受磁盘后续修改影响。
  - 变异预算对比不可变的父子快照内容（即使 YAML patch 未改动，背后插件被重写也会计入 `changedFiles`/`changedLines`/`changedChars`）。
  - `selectBestCandidate` 在质量与成本完全相同时，优先选择 `complexity.totalChars` / `complexity.totalLines` 更小的 Harness（奥卡姆平局裁决）。
  - 启用 `freezeEvalSpecs` 时，`state.evalFreeze` 持久化冻结 search/validation spec、`aggregateConfig` 文件、`command` overlay、`command`/`external` 脚本及传递依赖和 `extraFrozenFiles`；当前 `holdout` 改为会话内内存冻结（允许人工在 `--resume` 前合法更换验收集，同时仍能拦截 proposer 在运行期篡改 holdout 并以 `eval_freeze_violation`、`stopReason: "eval_tampered"` 终止）。
- `preflight`：可选 L0 确定性预检门禁（0 LLM token；未配置时省略以保持 `configHash` 不变）：`{ failFast?: boolean（默认 true）, checks: [{ name, command, cwd?, timeoutMs?（1..3600000，默认 60000）, env?, when?: "always" | "has_patch"（默认 "always"）, format?: "exit_code" | "json"（默认 "exit_code"） }] }`（1–32 项）。跨平台推荐使用数组形式 `command`（如 `["node", "scripts/check-patch.mjs"]`）；含路径分隔符的相对 `command[0]` 基于 `cwd`（默认为活动配置 `baseDir`）解析。字符串命令在 POSIX 下经 `/bin/sh`、在 Windows 下经 `cmd.exe` 执行。
- `canary`：可选 L1 小样本快速筛查阶段（未配置时省略以保持 `configHash` 不变）：`{ tasks?: string[], repeats?: 1..repeats（默认 1）, admission?, aggregateConfig? }`。必须选择少于全量 `tasks` 的任务子集，或少于全量 `repeats` 的重复次数。`canary.admission` 使用独立默认值（`{ mode: "improve_or_maintain", requireAggregatePass: false }`），不会隐式继承顶层 `admission` 或 `aggregateConfig`。仅当出现明确 `rejected` 时在 L2 前早停（`admitted` 与 `inconclusive` 均晋级 L2；`error` 计入 `consecutiveErrors`）。当 `canary.repeats === repeats` 时，晋级后的 L1 任务结果与 worktree 直接复用到 L2、零重复回放（注：以 L1 通过为条件进入 L2 会引入约 K/N 量级的 optional-stopping 选择偏差，以换取显著的回放成本节省）；当 `canary.repeats < repeats` 时，L1 写入 `canary/tasks/`，L2 按全量配对 `repeats` 重新执行所有任务。部分 canary 基线绝不会写入 `seed.metrics`。
- `validation`：可选 L3 循环内验证集阶段（未配置时省略以保持 `configHash` 不变）：`{ tasks, repeats?: 1..20（默认沿用活动 repeats）, baselineMode?: "seed" | "parent"（默认 "seed"）, admission?, aggregateConfig? }`。任务 ID 及任务身份 `(project, store, sessionId, at|turn)` 均不能与主 `tasks` 重叠，且同一会话跨数据集禁止混用 `at` 与 `turn` 两种切点写法。仅在 L2 准入为 `admitted` 后执行；未通过时覆盖候选 `status`（`stage: "validation"`）。回传给 proposer 的历史仅包含脱敏聚合指标（`passRate`、`strictPassRate`、`score`、`treeSteps`、`treeOutputTokens`、`regressionRate`、`strictRegressionRate`），绝不泄露任务 ID、session ID 或原始 `explain` 文本；验证阶段发生基础设施异常时，原始 `err.message` 仅保存在归档内部的 `candidate.internalError`（`run`/`status` CLI 默认剥离，需传 `--include-internal-errors` / `--debug` 才展示），对外与 proposer 统一暴露 `"Validation infrastructure error."`。
- `holdout`：可选搜索后独立留出集验收配置（内联对象或外部 YAML/JSON 路径；与 `budget` 一同排除出 `configHash`）：`{ version?: 1, project?, tasks, repeats?: 1..20（默认 1）, admission?, aggregateConfig? }`。任务 ID 及任务身份 `(project, store, sessionId, at|turn)` 均不能与主任务或验证集重叠，且同一会话跨数据集禁止混用 `at` 与 `turn` 两种切点写法。Phase 3 自动针对 **Fresh Seed** 配对基线运行（不使用缓存 `seed.metrics`），结果绝不回传 `proposer-input.json`、不修改 `frontierIds`/`bestCandidateId`。每次验收记录确定性 `holdoutHash`（涵盖 holdout 任务/切点、评测规则与依赖文件内容哈希、aggregate/admission、repeats 及候选与 seed 的 `manifestHash`）。`--resume` 仅当 `candidateId`、`status`（非 `error`/`unverified`）且 `holdoutHash` 全部一致时复用旧结果；若 holdout 已变更且剩余预算不足以重验，会将 `state.holdout` 覆写为 `status: "unverified"`，绝不保留过期 `admitted`。
- `reports`：`{ enabled?: boolean, formats?: ("html" | "md")[] }`（默认 `{ enabled: true, formats: ["html", "md"] }`）
- `budget`：`{ maxRounds?, maxCandidates?, maxReplayCalls?, maxConsecutiveErrors? }`。每个候选开始前按 `maxReplayCallsPerCandidate(config)`（`tasks.length + (canary && canary.repeats < repeats ? canary.tasks.length : 0) + (validation ? validation.tasks.length : 0)`）外加 `holdoutReserve`（`holdout ? holdout.tasks.length : 0`）预留预算，确保 `budgetUsed.replayCalls` 绝不超限。

### 推荐严格准入模板（自主 RSI 实验起点）

```yaml
mutation:
  allowFields: [system, patch]
  maxChangedFiles: 3
  maxChangedLines: 40
  maxChangedChars: 1500
  maxTotalChars: 30000
  freezeEvalSpecs: true

admission:
  mode: improve_or_maintain
  requireAggregatePass: true
  requireCompletePairs: true
  maxEvalErrors: 0
  maxInconclusiveRate: 0
  maxRegressions: 0
  allowZeroPass: false
  maxSeedPassRateDrop: 0.03
  maxSeedTreeStepsRatio: 1.2
  maxSeedTreeOutputTokensRatio: 1.2
```

`validation.admission` 与 `holdout.admission` 建议也显式配置同等级的严格完整性门禁。

## L0 Preflight 预检协议

- 上下文 JSON 原子写入 `candidates/<id>/preflight-input.json`，通过环境变量 `DSH_RSI_PREFLIGHT_INPUT` 传递路径（不经 stdin 传输，避免大 prompt 触发 `EPIPE`）。
- 默认注入环境变量（可被 `check.env` 覆盖）：`DSH_RSI_PREFLIGHT_INPUT`、`DSH_RSI_CAMPAIGN`、`DSH_RSI_CANDIDATE_ID`、`DSH_RSI_CHECK_NAME`、`DSH_RSI_CANDIDATE_DIR`、`DSH_RSI_BASE_DIR`、`DSH_RSI_ARCHIVE_DIR`，以及可选的 `DSH_RSI_PROJECT`、`DSH_RSI_VARIANT_PATCH`（未设置时会从子进程环境中移除）。
- **`fail` 与 `error` 区分**：
  - `fail`（正常淘汰，`stage: "preflight"`，`consecutiveErrors = 0`，消耗 0 次 `replayCalls`）：`exit_code` 模式非零退出、`json` 模式返回 `status: "fail"`，或触发 `timeoutMs` 超时（捕获正则回溯/解压死循环）。
  - `error`（运行期故障，`consecutiveErrors += 1`；静态候选可在 `--resume` 时自动重试）：进程启动失败（`ENOENT`/`EACCES`）、信号终止（`status === null`）、shell 执行错误（POSIX `126`/`127`、Windows `9009` 或 `cmd.exe` 命令未识别的退出码 `1`）、`json` 模式输出非法 JSON/状态，或非零退出却返回 `status: "pass"`。
  - `failFast: false` 时 `fail` 优先于 `error`；`json` 模式的 `metrics` 仅保留有限标量值。

## 外部 Proposer 协议

- **Stdin**：`{ schemaVersion: 1, producer, campaign, project?, round, maxProposals, config, parent, frontierIds, bestCandidateId, tasks, history }`（`history[]` 可附带 `stage`、`complexity`、`mutation`、`preflight`、`canary` 与脱敏 `validation` 摘要；绝不包含 `holdout`）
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
  holdout/<id>/
    verification.json
    eval-aggregate.json
    tasks/<taskId>/
      replay-compare.json
      eval-compare.json
  candidates/<id>/
    candidate.json
    harness/
      manifest.json
      system.md | prompt.md | inject.md
      files/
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
    validation/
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

`<hash>` 在 L2 及复用 L1 任务中为 `sha256(JSON.stringify([candidateId, taskId])).slice(0, 12)`，在独立重复次数 L1 任务中为 `sha256(JSON.stringify([candidateId, "canary", taskId])).slice(0, 12)`，在 `validation` / `holdout` 任务中为 `sha256(JSON.stringify([candidateId, stage, taskId])).slice(0, 12)`；每个 arm 的 checkout 路径记录在 `replay-compare.json` 中。
