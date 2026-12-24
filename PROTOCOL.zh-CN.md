# Orchestrator CLI · JSON v1

[English](PROTOCOL.md) · [README](README.zh-CN.md)

通过标准输入向 `dsh-orchestrator --json`（或 `dsh-rsi-orchestrator --json`）传入单个 UTF-8 JSON 对象，或使用子命令参数。成功响应均包含 `schemaVersion: 1`、`producer: "dsh-agent-rsi/orchestrator"` 与 `action`。失败时退出码为 `1`，标准输出打印 `{"schemaVersion":1,"producer":"dsh-agent-rsi/orchestrator","error":{"message":"..."}}`。

## 子命令

| action | 参数 / 必填字段 | 说明 |
| --- | --- | --- |
| `validate` | `--config <FILE>` / `config` | 校验活动配置并返回确定性 `configHash`（不包含 `budget` 与 `holdout`，便于 `--resume` 时扩充预算或补充独立验收） |
| `discover` | `--id <ID>`（可配 `--project <NAME>`）、`--record <FILE>` 或 `--project <NAME>`（批量模式；单目标模式可选 `--store <DIR>`，通用可选 `--strategy auto\|before_delegation\|task_start\|before_failure\|last_end`、`--replay-timeout-ms N`） | 单目标模式调用 `dsh-replay inspect --tree` 并关联 `subagentCheckpoints`；批量模式（仅传 `--project`）通过 JSON v1 调用 `dsh-replay list --project`，隔离单条会话检查失败、按会话哈希大小写不敏感去重任务 ID，并输出 `recommendedTasks[]`（补全 `spec` 后即可运行） |
| `run` | `--config <FILE> --archive <DIR>`（可选 `--resume`、`--include-internal-errors` / `--debug`（JSON：`includeInternalErrors`）、`--replay-timeout-ms N`、`--eval-timeout-ms N`） | 执行静态候选与多轮 proposer 循环，落盘 Archive、不可变 Harness 快照与 Reader 报告（CLI JSON 输出默认剥离 `internalError`，传 `--include-internal-errors` / `--debug` 可显式查看；`stopReason === "budget_exhausted"` 时输出 `budgetExhaustedDimension`（`"maxCandidates" \| "maxReplayCalls" \| null`），`--resume` 时重置为 `null`；配置了 `holdout` 时在搜索结束后自动执行 Fresh Seed 独立验收） |
| `init` | `--config <FILE> --archive <DIR>`（可选 `--resume`、`--workspace-mode persistent\|ephemeral\|inherit`、`--workspace-dir <DIR>`、`--inherit-from <DIR>`、`--sandbox-mode auto\|bwrap\|container\|unsafe_local`、`--require-isolation`、`--quota-registry <FILE>`、`--reset-project-validation-quota`） | **仅宿主机。** 初始化双视图 `archiveVersion: 2` 实验账本（`vault/` + `public/`），冻结评测规约，在宿主机 `quota-registry.json` 绑定 `(project, validationDatasetHash)` 验证配额，固化 `seed` 快照并初始化 Git `research-workspace`（启用 `--require-isolation` 时无 OS 沙箱将报错 `ISOLATION_REQUIRED`） |
| `register` | `--archive <DIR> --name <ID>`（可选 `--parent <ID>` 或 `--parents <ID1,ID2>`、`--hypothesis <TEXT>`、`--system`/`--prompt`/`--inject`/`--patch`，JSON `workspaceRef`、`variant`） | **Agent 白名单。** 注册不可变候选快照（支持 0、1 或多父代 `parentIds`），自动锚定 Git `workspaceRef`，执行 0 Token `mutation` 信赖域与 L0 `preflight` 预检 |
| `eval-step` | `--archive <DIR> --candidate <ID>`（可选 `--baseline <ID>`、`--split search\|validation`、`--tasks <T1,T2>`、`--repeats N`、`--no-merge-prior`、`--calibration`） | **Agent 白名单。** 执行仅追加 `Experiment`，内置两阶段 `Reserve -> Settle` 预算控制（基于峰值与历史均值的 Token/USD 预留、任务间实时预算检查、`budget.overage` 与 `budget.guarantee`）、运行时模型一致性校验（`modelConsistency`、`observedModels`、`canonicalEligible`）、`seed` A/A 噪声校准（`repeats >= 2`）、`mergePriorRuns` 跨批次样本归并（自动排除模型不一致或超预算批次）、四级可比性判定及配额扣减的脱敏 `validation` |
| `query` | `--archive <DIR>`（可选 `--view overview\|candidates\|experiments\|runs\|tasks_matrix\|budget`、`--candidates`、`--tasks`、`--context-hash`、`--comparability`、`--status`、`--split`） | **Agent 白名单。** 严格从 `public/` 读取扁平结构化事实（绝不暴露 `vault/`、`holdout` 或逐任务 `validation` 明细） |
| `diff-candidates` | `--archive <DIR> --candidate-a <ID> --candidate-b <ID>`（可选 `--context-hash <HASH>`） | **Agent 白名单。** 对比任意两个冻结候选快照的代码/提示词差异与共享上下文下的配对任务胜负差集 |
| `export` | `--archive <DIR> --out <DIR>`（可选 `--candidate <ID>`） | **仅宿主机。** 校验快照完整性并导出可移植 `bundle.json` + `harness/`（含完整 DAG `lineage`） |
| `serve` | `--archive <DIR>`（`--stdio` 或 `--socket <PATH>`） | **仅宿主机。** 启动 Role ② 实验控制器 RPC 服务，强制执行 `AGENT_ALLOWED_ACTIONS = ['register', 'eval-step', 'query', 'diff-candidates']` 白名单并拦截任何二进制/路径覆盖 |
| `agent-exec` | `--archive <DIR> --command <CMD>`（可选 `--timeout-ms N`、`--sandbox-mode`） | **仅宿主机。** 在 `bwrap`（或未开启 `requireIsolation` 时的清洗环境回退沙箱）内启动 Role ① 研究智能体，并通过 `DSH_RSI_CONTROLLER_SOCKET` 接入进程内 Role ② 控制器 |
| `verify` | `--archive <DIR> --holdout <FILE>`（可选 `--candidate <ID>`、`--out <FILE>`、`--replay-timeout-ms N`、`--eval-timeout-ms N`） | **仅宿主机。** 独立执行搜索后留出集验收，固定与 **Fresh Seed** 基线配对重放（在 v2 账本上经 `verifyLedgerHoldout` 执行 `bwrap` 隔离、自动 `sessionHoldoutFreeze`、运行时模型一致性校验、Token/USD 成本结算与 `vault/` 独立落盘；绝不修改 `frontierIds` 或 `bestCandidateId`；落盘 `holdout/<id>/verification.json` 与 `state.json` 时保存可迁移的归档相对路径，并在返回值及 `--out` 中解析为当前归档绝对路径） |
| `status` | `--archive <DIR>`（可选 `--include-internal-errors` / `--debug`（JSON：`includeInternalErrors`）） | 读取 `state.json` 返回进度、`stopReason`、`budgetExhaustedDimension`（如有）、前沿、候选列表（默认剥离 `internalError`）及可选 `holdout` 摘要（`holdout.reportPath` 会按当前归档目录实时解析，兼容已迁移与旧版归档） |
| `report` | `--archive <DIR>`（可选 `--out <FILE>`） | 根据 Archive 状态重新生成 `summary.md`（包含 `budgetExhaustedDimension`、`Paired Δ (vs Round Base)` 列、多轮配对 Seed 基线汇总说明；指定自定义 `--out` 时自动按目标文件目录重写相对报告链接） |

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
- `admission`：准入规则（详见英文版协议字段说明）
- `aggregateConfig`：可选文件路径或内联 `dsh-eval aggregate` 配置对象
- `mutation`：可选结构信赖域与评测冻结配置（未配置时省略以保持 `configHash` 不变）
- `preflight`：可选 L0 确定性预检门禁（0 LLM token）
- `canary`：可选 L1 小样本快速筛查阶段
- `validation`：可选 L3 验证集阶段。在 v2 自主实验账本中，Validation 调用受宿主机 `quota-registry.json` 中绑定 `(project, validationDatasetHash)` 的验证配额约束，且仅向 `public/` 投射脱敏聚合指标。
- `holdout`：可选搜索后独立留出集验收配置（与 `budget` 一同排除出 `configHash`）
- `pricing`：可选每百万 Token 费率表 `{ "<model>" | "*": { input_miss, input_hit?, cache_write?, output, reasoning? } }`（不参与 `configHash`）
- `workspace`：可选 `{ mode?: "persistent" | "ephemeral" | "inherit", dir?, inheritFrom? }`（不参与 `configHash`）
- `sandbox`：可选 `{ mode?: "auto" | "bwrap" | "container" | "unsafe_local", requireIsolation?: boolean, quotaRegistryPath?, containerImage? }`（不参与 `configHash`）
- `reports`：`{ enabled?: boolean, formats?: ("html" | "md")[] }`（默认 `{ enabled: true, formats: ["html", "md"] }`）
- `budget`：`{ maxRounds?, maxCandidates?, maxReplayCalls?, maxConsecutiveErrors?, maxCostUsd?, maxTotalTokens?, maxValidationCalls?（默认 5）, untrackedSources? }`。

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
