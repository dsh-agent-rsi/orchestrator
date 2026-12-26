# Orchestrator CLI · JSON v1

[English](PROTOCOL.md) · [README](README.zh-CN.md)

通过标准输入向 `dsh-orchestrator --json`（或 `dsh-rsi-orchestrator --json`）传入单个 UTF-8 JSON 对象，或使用子命令参数。成功响应均包含 `schemaVersion: 1`、`producer: "dsh-agent-rsi/orchestrator"` 与 `action`。失败时退出码为 `1`，标准输出打印 `{"schemaVersion":1,"producer":"dsh-agent-rsi/orchestrator","error":{"message":"..."}}`。

## 子命令

| action | 参数 / 必填字段 | 说明 |
| --- | --- | --- |
| `validate` | `--config <FILE>` / `config` | 校验活动配置并返回确定性 `configHash`（不包含 `budget` 与 `holdout`，便于 `--resume` 时扩充预算或补充独立验收） |
| `discover` | `--id <ID>`（可配 `--project <NAME>`）、`--record <FILE>` 或 `--project <NAME>`（批量模式；单目标模式可选 `--store <DIR>`，通用可选 `--strategy auto\|before_delegation\|task_start\|before_failure\|last_end`、`--replay-timeout-ms N`） | 单目标模式调用 `dsh-replay inspect --tree` 并关联 `subagentCheckpoints`；批量模式（仅传 `--project`）通过 JSON v1 调用 `dsh-replay list --project`，隔离单条会话检查失败、按会话哈希大小写不敏感去重任务 ID，并输出 `recommendedTasks[]`（补全 `spec` 后即可运行） |
| `run` | `--config <FILE> --archive <DIR>`（可选 `--resume`、`--include-internal-errors` / `--debug`（JSON：`includeInternalErrors`）、`--replay-timeout-ms N`、`--eval-timeout-ms N`） | 执行静态候选与多轮 proposer 循环，落盘 Archive、不可变 Harness 快照与 Reader 报告（CLI JSON 输出默认剥离 `internalError`，传 `--include-internal-errors` / `--debug` 可显式查看；`stopReason === "budget_exhausted"` 时输出 `budgetExhaustedDimension`（`"maxCandidates" \| "maxReplayCalls" \| null`），`--resume` 时重置为 `null`；配置了 `holdout` 时在搜索结束后自动执行 Fresh Seed 独立验收） |
| `init` | `--config <FILE> --archive <DIR>`（可选 `--resume`、`--workspace-mode persistent\|ephemeral\|inherit`、`--workspace-dir <DIR>`、`--inherit-from <DIR>`、`--sandbox-mode auto\|bwrap\|container\|unsafe_local`、`--require-isolation`、`--quota-registry <FILE>`、`--reset-project-validation-quota`） | **仅宿主机。** 初始化双视图 `archiveVersion: 2` 实验账本（`vault/` + `public/`），冻结评测规约，在宿主机 `quota-registry.json` 绑定验证配额（存在 `project` 时为 `project_dataset`，否则为 `campaign_local`），固化 `seed` 快照并初始化 Git `research-workspace`（启用 `--require-isolation` 时无 OS 沙箱将报错 `ISOLATION_REQUIRED`） |
| `register` | `--archive <DIR> --name <ID>`（可选 `--parent <ID>` 或 `--parents <ID1,ID2>`、`--hypothesis <TEXT>`、`--system`/`--prompt`/`--inject`/`--patch`，JSON `workspaceRef`、`variant`） | **Agent 白名单。** 注册不可变候选快照（支持 0、1 或多父代 `parentIds`），自动锚定 Git `workspaceRef`，执行 0 Token `mutation` 信赖域与 L0 `preflight` 预检 |
| `eval-step` | `--archive <DIR> --candidate <ID>`（可选 `--baseline <ID>`、`--split search\|validation`、`--tasks <T1,T2>`、`--repeats N`、`--no-merge-prior`、`--calibration`） | **Agent 白名单。** 执行仅追加 `Experiment`，内置两阶段 `Reserve -> Settle` 预算控制（`budget.overage.{replayCalls,candidates}` 与 `budget.guarantee`）、运行时模型一致性校验、A/A 噪声校准、`mergePriorRuns` 跨批次样本归并、四级可比性判定、`evalVerdict` 与 `admissionDecision` 显式分离，以及配额扣减的脱敏 `validation`（`public/` 剥离 `evalVerdict.explain`） |
| `query` | `--archive <DIR>`（可选 `--view overview\|candidates\|experiments\|runs\|tasks_matrix\|budget`、`--candidates`、`--tasks`、`--context-hash`、`--comparability`、`--status`、`--split`） | **Agent 白名单。** 严格从 `public/` 读取扁平结构化事实（绝不暴露 `vault/`、`holdout`、`verificationBudget` 或逐任务 `validation` 明细 / `explain`）。`tasks_matrix` 与 `runs` 分离单臂状态与配对比较状态（`singleStatus`、`pairwiseStatus`） |
| `diff-candidates` | `--archive <DIR> --candidate-a <ID> --candidate-b <ID>`（可选 `--context-hash <HASH>`、`--experiment-id <EXP_ID>`、`--scope both\|contemporaneous\|historical`） | **Agent 白名单。** 对比两个冻结候选快照的代码/提示词差异，并显式区分同批次配对结果 `contemporaneousPaired` 与跨批次汇总 `historicalPooled`（保留 `pairedOutcomes` 作为兼容字段） |
| `export` | `--archive <DIR> --out <DIR>`（可选 `--candidate <ID>`） | **仅宿主机。** 校验快照完整性并导出可移植 `bundle.json` + `harness/`（含完整 DAG `lineage`） |
| `serve` | `--archive <DIR>`（`--stdio` 或 `--socket <PATH>`） | **仅宿主机。** 启动 Role ② 实验控制器 RPC 服务，强制执行 `AGENT_ALLOWED_ACTIONS = ['register', 'eval-step', 'query', 'diff-candidates']` 白名单并拦截任何二进制/路径覆盖 |
| `agent-exec` | `--archive <DIR> --command <CMD>`（可选 `--timeout-ms N`、`--sandbox-mode`） | **仅宿主机。** 在 `bwrap`（或未开启 `requireIsolation` 时的清洗环境回退沙箱）内启动 Role ① 研究智能体，并通过 `DSH_RSI_CONTROLLER_SOCKET` 接入进程内 Role ② 控制器 |
| `verify` | `--archive <DIR> --holdout <FILE>`（可选 `--candidate <ID>`、`--out <FILE>`、`--retry-attempt <ATTEMPT_ID>`、`--quota-registry <FILE>`、`--replay-timeout-ms N`、`--eval-timeout-ms N`） | **仅宿主机。** 独立执行搜索后留出集验收，固定与 **Fresh Seed** 基线配对重放（在 v2 账本上经 `verifyLedgerHoldout` 执行两阶段 `Reserve -> Settle` 预算校验，遵循 `budget.verification.mode: "within_total" \| "additional"`，保持规范 4 桶 `cost.buckets` 不变并将 Holdout 专属总额记入宿主机 `verificationBudget`）。分离 `holdoutDatasetHash` 与 `holdoutProtocolHash`（`holdoutHash` 别名），维护仅宿主机可见的追加式 `holdout/attempts/<attemptId>/`（`0700`）与 `index.json`（`0600`），对照 `verificationPlan` 与历史记录判定 `verificationEligibility`，并保留 `evalVerdict` 与 `admissionDecision`（`modelMismatchOverride: true`） |
| `status` | `--archive <DIR>`（可选 `--include-internal-errors` / `--debug`（JSON：`includeInternalErrors`）） | 读取 `state.json`（在 v2 账本上合并宿主机 `budget.overage` 与 `verificationBudget` 字段），返回进度、`stopReason`、`budgetExhaustedDimension`、前沿、候选列表（默认剥离 `internalError`）及可选 `holdout` 摘要（含 `verificationEligibility`、`holdoutDatasetHash`、`holdoutProtocolHash` 与实时解析的 `holdout.reportPath`） |
| `report` | `--archive <DIR>`（可选 `--out <FILE>`） | 根据 Archive 状态重新生成 `summary.md`（包含 `budgetExhaustedDimension`、`Paired Δ (vs Round Base)` 列、Holdout `Attempt`/`Eligibility`/多次尝试/旧版 `firstAttempt` 说明、`nonBlockingEvalFailure` 时的 `Admission note:` 提示，以及相对 `--out` 的链接重写） |

当环境变量中存在 `DSH_RSI_CONTROLLER_SOCKET` 时，`dsh-orchestrator` 会自动通过控制器 Socket 转发研究智能体发起的动作请求。

## 活动配置格式（`version: 1`）

拒绝任何未知键。

- `version`：必须为 `1`
- `campaign`：匹配 `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/` 的标识
- `project`：可选项目标识，匹配 `/^[a-z0-9][a-z0-9._-]{0,31}$/`（不能以 `.` 结尾或使用 Windows 保留设备名）
- `autonomous`：可选布尔值（不参与 `configHash`；启用后允许省略静态 `candidates` 与 `proposer`，用于 `init / register / eval-step / query` 自主实验模式；`init` 默认自动允许）
- `tasks`：非空数组，每项为 `{ id, sessionId, at | turn, spec, store?, maxSteps?, maxTreeSteps?, account?, targetMode?: "root" | "subagent" }`
- `repeats`：整数 `1..20`（默认 `1`）
- `seedVariant`：可选基线变体（`inject | prompt | system | patch | provider | model | reasoningEffort | maxSteps | maxTreeSteps | account`）
- `candidates`：可选静态候选列表 `[{ name, hypothesis?, parentId?, parentIds?, variant }]`
- `proposer`：可选 `{ command, timeoutMs?, env?, config?, maxProposalsPerRound? }`
- `selectionPolicy`：`"best" | "pareto" | "latest_admitted" | "explore_ucb"`（默认 `"pareto"`）
- `baselineMode`：`"seed" | "parent"`（默认 `"seed"`）
- `admission`：准入规则（详见英文版协议字段说明）。`requireAggregatePass: true`（或 `mode: "pass"`）时硬性执行 `evalVerdict.status`；否则各阶段显式分离 `evalVerdict` 与 `admissionDecision`（`aggregateGateEnforced: false`、`nonBlockingEvalFailure`、`bypassedEvalGates`、`advisoryGateWarning`）。`extractCandidateMetrics` 同步保留 `singlePassRate`、`taskPassRate`、`taskStrictPassRate`、`taskWilson95Low`、`taskWilson95High`、`equalWeightedTaskPassRate` 与 `equalWeightedTaskPassRateSe`。
- `aggregateConfig`：可选文件路径或内联 `dsh-eval aggregate` 配置对象
- `mutation`：可选结构信赖域与评测冻结配置（未配置时省略以保持 `configHash` 不变）
- `preflight`：可选 L0 确定性预检门禁（0 LLM token）
- `canary`：可选 L1 小样本快速筛查阶段
- `validation`：可选验证集阶段（支持 `requireProjectScope?: boolean`）。Mode A（`run`）与 Mode B（`eval-step`）共享宿主机 `quota-registry.json` 验证配额（设置 `project` 时为 `quotaScope: "project_dataset"` 与 `crossCampaignProtected: true`，否则为 `"campaign_local"`；设 `requireProjectScope: true` 时缺少 `project` 直接拒绝）。`public/` 仅投射脱敏聚合指标并剥离 `evalVerdict.explain`。
- `holdout`：可选搜索后独立留出集验收配置（与 `budget` 一同排除出 `configHash`）
- `verificationPlan`：可选预注册 Holdout 验收计划（排除出 `configHash`）：`{ targetRule?: "best_admitted" | "explicit_candidate", candidateId?, holdoutDatasetHash?, repeats?, maxPlannedChecks?, requireSearchAdmitted?, requireValidationAdmitted? }`，用于判定每次验收的 `verificationEligibility`（`pre_registered_confirmatory`、`pre_registered_planned_check`、`unregistered_first_check`、`exploratory_unscreened`、`exploratory_reuse`、`unknown_prior_history`）。
- `pricing`：可选每百万 Token 费率表 `{ "<model>" | "*": { input_miss, input_hit?, cache_write?, output, reasoning? } }`（不参与 `configHash`）
- `workspace`：可选 `{ mode?: "persistent" | "ephemeral" | "inherit", dir?, inheritFrom? }`（不参与 `configHash`）
- `sandbox`：可选 `{ mode?: "auto" | "bwrap" | "container" | "unsafe_local", requireIsolation?: boolean, quotaRegistryPath?, containerImage? }`（不参与 `configHash`）
- `reports`：`{ enabled?: boolean, formats?: ("html" | "md")[] }`（默认 `{ enabled: true, formats: ["html", "md"] }`）
- `budget`：`{ maxRounds?, maxCandidates?, maxReplayCalls?, maxConsecutiveErrors?, maxCostUsd?, maxTotalTokens?, maxValidationCalls?（默认 5）, verification?: { mode?: "within_total" | "additional", maxHoldoutAttempts?, maxReplayCalls?, maxTotalTokens?, maxCostUsd? }, untrackedSources? }`（`mode: "additional"` 须显式指定 `maxReplayCalls`；Holdout 专属总额单独记入宿主机 `verificationBudget`，且 `mode: "additional"` 不会写入 Search 的 `cost.buckets` / `budget.overage` / `public/state.json`；`budget.verification.{maxTotalTokens,maxCostUsd}` 仅在 Mode B v2 账本生效）。

## 外部 Proposer 协议

- **Stdin**：`{ schemaVersion: 1, producer, campaign, project?, round, maxProposals, config, parent, frontierIds, bestCandidateId, tasks, history, searchTaskSummaries }`（`searchTaskSummaries` 为已评估候选提供 Search 分区逐任务 `status`、`passRate`、`score`、`failedEvaluators` 与 `taskArtifactDir`；绝不包含 `holdout` 或逐任务 `validation` 明细）
- **Stdout**：`{ proposals: [{ name, hypothesis?, variant }], stop?: boolean, reason?: string }`
- 候选名不能为 `"baseline"` 或 `"seed"`；`prompt` 与 `inject` 互斥。

## Archive 目录结构

`dsh-orchestrator run` 保持兼容 v1 布局；`dsh-orchestrator init` 创建双视图仅追加 `archiveVersion: 2` 布局（详见 `DESIGN.md`），同时同步顶层 `state.json`、`events.jsonl` 与 `summary.md` 以无缝兼容宿主机 `status`、`report` 与 `verify`：

```text
<archive>/
  state.json                    # 宿主机状态（含 evalFreeze、reservedTasks、holdout）
  events.jsonl
  summary.md
  research-workspace/           # persistent / inherit 模式下的 Git 研究工作区
  wt/<expId>-<hash>/
  vault/                        # 权限 0700（仅 Controller 与 Trusted Evaluator 可访问）
    ledger.json
    eval-freeze.json
    experiments/<expId>/
    runs/<runId>/
  public/                       # 向 Research Agent 开放的只读投射视图
    state.json                  # 脱敏公开账本（零 Holdout、Validation 仅保留脱敏聚合指标）
    candidates/<id>/
      candidate.json
      harness/
      preflight.json
    experiments/<expId>/
      experiment.json
      eval-aggregate.json       # 仅 Search 分区生成
    runs/<runId>/               # 仅 Search 分区生成
      run.json
      eval.json
      trace.diagnostic.json
      blobs/<sha256>.txt
```

## 均衡调度、崩溃恢复、能力矩阵与证据绑定（v1 增量）

- **均衡执行顺序（`orderPolicy`、`orderSeed`）**：可选顶层配置字段（`ORDER_POLICIES`：`"fixed" | "balanced_block"`，不计入历史 `configHash`；仅在 `"balanced_block"` 时将 `orderPolicy` 纳入 `baseContextHash`）。在 Mode A、Mode B `eval-step` 与 `verify` 中按任务生成确定性 `orderSeed` 透传给 `replay`，任务级 `scheduling` 溯源记录于 `experiment.json`（`validation` 公共投影中剔除）。
- **崩溃恢复与宿主机专用 `reconcile`（`reconcile.mjs`）**：账本维护单调递增 `commitSeq`（投影为 `public/state.json` 与 `state.json` 的 `sourceCommitSeq`）、`settledAttemptIds` 与 `reconciliationHistory`。预留按 `reserved` → `dispatched`（首次调用 `replay` 前落盘）→ `receipt_recorded`（`vault/receipts/<attemptId>.json`，`0600`）→ `settled` 流转。宿主机专用命令 `reconcile --archive <DIR> [--reservation-id <ID>] [--resolution auto|release_unstarted|accept_unknown|replay_receipt] [--note <TEXT>] [--rebuild-projections] [--dry-run]`（严禁暴露给研究代理 RPC 通道）会自动释放已死亡的 `reserved` 预留（不退还验证配额），将已死亡的 `dispatched` 预留保持在 `pending_reconciliation`（`reserved.pendingReconciliationCount`）直至宿主机显式 `accept_unknown`（标记 `tokenAccountingComplete: false` 并在 `cost.untrackedSources` 追加 `"reconciled_unknown_usage"`），幂等重放持久化收据，跳过存活 PID/异机所有者，防范 `STALE_RESERVATION_OWNER`，并可仅从 `vault/ledger.json` 重建 `public/state.json`、`state.json` 与 `summary.md`。`--resume` 自动执行 `resolution: "auto"`。
- **四角色能力矩阵与 `evidenceBinding`（`capabilities.mjs`）**：`roleCapabilities` 对 `research_agent`、`controller`、`candidate_sandbox`、`evaluator` 四个角色在 6 个能力域（`workspace_isolation`、`holdout_isolation`、`session_store_isolation`、`network_egress_control`、`credential_isolation`、`accounting_completeness`）进行诚实评估，并在 `public/state.json`、`query --view overview` 与 `summary.md`（`## Runtime Capabilities & Isolation Gaps`）中披露 `unverifiedGaps` 与 `digest`。可选 `sandbox.requiredCapabilities`（不计入 `configHash`）在 `init`、`agent-exec`、`eval-step` 与 `verify` 执行前以 `CAPABILITY_REQUIRED` 拒绝未验证环境且不扣预算。`evidenceBinding` 将清单哈希、`baseContextHash`、`executionMode`、`split`、`roleCapabilitiesDigest`、`accountingComplete` 与 `knownLimitations` 绑定至实验（`public/` 自动脱敏）、候选摘要及宿主机/vault `verification.json`（仅在 `public/` 外保留 `holdoutDatasetHash`）。
