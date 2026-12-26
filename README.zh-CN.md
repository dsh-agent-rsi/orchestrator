<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg">
  <img alt="DSH Orchestrator — 演化式 RSI 活动编排、Pareto 归档与多代理闭环" src="./assets/banner-light.svg">
</picture>

<div align="center">
  <p>
    <a href="README.md">English</a> |
    <strong>简体中文</strong> |
    <a href="PROTOCOL.zh-CN.md">JSON 协议 (v1)</a> |
    <a href="CHANGELOG.md">更新日志</a>
  </p>
  <p>
    <a href="https://www.npmjs.com/package/@dsh-agent-rsi/orchestrator"><img src="https://img.shields.io/npm/v/%40dsh-agent-rsi%2Forchestrator?style=flat&logo=npm&color=cb3837" alt="npm 版本"></a>
    <a href="https://github.com/dsh-agent-rsi/orchestrator/actions/workflows/ci.yml"><img src="https://github.com/dsh-agent-rsi/orchestrator/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI 状态"></a>
    <a href="https://github.com/dsh-agent-rsi/orchestrator"><img src="https://img.shields.io/github/stars/dsh-agent-rsi/orchestrator?style=flat&logo=github" alt="GitHub stars"></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white" alt="Node.js 22+"></a>
    <a href="./LICENSE"><img src="https://img.shields.io/github/license/dsh-agent-rsi/orchestrator" alt="MIT 许可"></a>
  </p>
</div>

# DSH Orchestrator

[DSH Agent RSI](https://github.com/dsh-agent-rsi)（AI-first、Agent-native 递归自我改进实验基础设施）的**可编程实验编排、候选管理与进化执行基础设施**，严格基于公共 JSON v1 协议（[设计理念](https://dsh-agent-rsi.github.io/zh-CN/introduction/design-philosophy.html) · [自主研究智能体指南](https://dsh-agent-rsi.github.io/zh-CN/agent-integration/autonomous-researcher-guide.html)）。

Replay 负责受控分叉执行，Eval 负责判断变体是否通过，Reader 负责生成审查报告；Orchestrator 提供候选血统、多代理节点发现、严格准入门禁、Pareto/UCB 策略、不可变快照与可续跑归档。**内置搜索与筛选策略是可选的默认工具与实验基线，而非唯一的研究决策中心**：外部前沿 Agent 既可作为 `proposer.command` 接入现有循环（**Mode A**），也可直接操控整条工具链（**Mode B**）。

> 不依赖兄弟仓库的任何私有内部模块，仅包含一个运行时依赖（`yaml`）。所有跨工具调用均通过公开 JSON v1 CLI 完成；缺失/`null` 指标一律判定为 `inconclusive`，绝不会虚假支配 Pareto 前沿。

## 安装

需要 Node.js 22+（并配合 `dsh-replay`、`dsh-eval` 以及可选的 `dsh-reader` 使用）。

```bash
npm install -g @dsh-agent-rsi/orchestrator
dsh-orchestrator --help
```

也可以从源码目录直接运行：

```bash
npm install
node cli.mjs --help
```

## 快速开始

创建 `campaign.yaml`：

```yaml
version: 1
campaign: concise-prompt-search

tasks:
  - id: fix-login-bug
    sessionId: "<SESSION_ID>"
    at: 4
    spec: ./evaluation.yaml

repeats: 2
selectionPolicy: pareto

candidates:
  - name: concise-v1
    hypothesis: 避免编辑前重复读取文件。
    variant:
      inject: 目标文件仅读取一次，并保持最终回答简洁。

admission:
  mode: pareto_non_dominated
  minPassRate: 0.8

budget:
  maxCandidates: 5
  maxConsecutiveErrors: 2
```

校验配置、发现可重放的多代理节点、运行或续跑实验活动，查看进度并导出总结：

```bash
dsh-orchestrator validate --config campaign.yaml
dsh-orchestrator discover --record recorded.json --strategy auto
dsh-orchestrator discover --project bench-a --strategy auto
dsh-orchestrator run --config campaign.yaml --archive ./archive
dsh-orchestrator run --config campaign.yaml --archive ./archive --resume
dsh-orchestrator verify --holdout holdout.yaml --archive ./archive
dsh-orchestrator status --archive ./archive
dsh-orchestrator report --archive ./archive
```

## 命令与动作

| 动作 | 用途 |
| --- | --- |
| `validate` | 校验 `campaign.yaml`/JSON（含 `project`、`preflight`、`canary`、`mutation`、`validation`、`holdout` 及跨数据集 `(project, store, sessionId, at\|turn)` 身份隔离）并返回确定性 SHA-256 `configHash`（排除 `budget` 与 `holdout`）。 |
| `discover` | 支持 `--strategy auto\|before_delegation\|task_start\|before_failure\|last_end`（默认 `auto`：`before_delegation` → `task_start` → `last_end`），支持单条 `--record` 或批量 `--project <NAME>`；并结合 `dsh-replay inspect --tree` 与 `subagentCheckpoints` 识别子代理隔离重放目标及 `accountingComplete` / `concurrentWriters` 风险。 |
| `run` | 按不可变 Harness 快照、`mutation` 信赖域、L0 `preflight`、L1 `canary`、L2 全量搜索、脱敏 L3 `validation` 及可选 Fresh-Seed `holdout` 验收执行静态候选或外部 `proposer` 循环，支持 `--resume` 断点续跑。 |
| `verify` | 对既有 Archive 独立执行 Fresh-Seed `holdout` 验收（分离 `holdoutDatasetHash` 与 `holdoutProtocolHash`，维护仅宿主机可见的追加式 `holdout/attempts/<attemptId>/`、`verificationEligibility` 与两阶段 `budget.verification`），不重开搜索也不向 `public/` 泄露留出集明细。 |
| `status` | 读取 `state.json`（在 v2 账本上合并宿主机 `budget.overage` 与 `verificationBudget`），返回活动进度、Pareto 前沿 ID、`budgetExhaustedDimension` 与候选摘要（`holdout.reportPath` 按当前归档目录解析；默认过滤 `internalError`）。 |
| `report` | 从归档状态渲染 `summary.md`（包含 Holdout `Attempt`/`Eligibility`/多次尝试/旧版说明、`nonBlockingEvalFailure` 时的 `Admission note:`，以及相对 `--out` 的链接重写）。 |

## 信赖域、分层筛选与归档

- **项目作用域（`v0.2.1+`）**：campaign 级 `project` 标签贯通 `replay`、`eval` 与 `reader`，并支持 `discover --project <NAME>` 批量发现切点。
- **L0 / L1 分层预筛（`v0.2.2+`）**：零回放成本的 L0 `preflight` 在调用模型前拦截无效或纯重构候选；L1 `canary` 在少量代表性任务上执行快速失败预筛，通过后再进入全量 L2。
- **不可变 Harness 快照与 `mutation` 信赖域（`v0.3.0`–`v0.3.2`）**：每个候选在 `candidates/<id>/harness/` 下物化不可变快照（递归复制 Cordis patch 及其引用的 `.yml`/`.yaml`/`.json`/`.mjs`/`.js`/`.cjs` 依赖和 `includeFiles`），每次任务 Replay 前后均执行 SHA-256 复验（篡改即以 `harness_tampered` 终止），并受 `mutation`（`allowFields`/`frozenFields`、`maxChangedFiles`、`maxChangedLines`、`maxChangedChars`、`maxTotalChars`、`maxTotalLines`、`maxSystemChars`、`extraFrozenFiles`）约束；同等候选按奥卡姆 `complexity`（`totalChars`、`totalLines`）平局裁决。
- **防篡改冻结与数据集隔离（`v0.3.0`–`v0.3.2`）**：`freezeEvalSpecs` 对 search/validation 评测规范、`aggregateConfig`、`command` overlay/脚本、传递依赖及 `extraFrozenFiles` 建立哈希清单（变更即 `eval_tampered`）；严格拦截跨数据集重复的 `(project, store, sessionId, at|turn)` 切点（含同会话混用 `at` 与 `turn`）。
- **完整性、退化率与 Seed 漂移准入门禁**：支持 `pass`、`improve_or_maintain`、`pareto_non_dominated`，以及 `requireAggregatePass`、`minPassRate`、`maxEvalErrors`（默认 `0`）、`allowZeroPass`（默认 `false`）、`requireCompletePairs`、`maxInconclusiveRate`、`minStrictPassRate`、`maxRegressions`、`maxRegressionRate`、`maxStrictRegressionRate`、`maxTreeSteps`、`maxTreeOutputTokens` 与缓存 Seed 漂移护栏（`maxSeedPassRateDrop`、`maxSeedTreeStepsRatio`、`maxSeedTreeOutputTokensRatio`）。各阶段显式记录 `evalVerdict` 与 `admissionDecision`（`aggregateGateEnforced`、`nonBlockingEvalFailure`、`bypassedEvalGates`）。缺失/`null` 指标一律判定为 `inconclusive`，绝不当作 `0` 或虚假支配。
- **证据完整性与比较作用域（`v0.5` 未发布）**：`diff-candidates` 显式分离同批次 `contemporaneousPaired` 与跨批次 `historicalPooled`（`--scope both|contemporaneous|historical`、`--experiment-id`）；`runs` 与 `tasks_matrix` 分离 `singleStatus` 与 `pairwiseStatus`。`extractCandidateMetrics` 同步输出任务级与单位分离指标（`singlePassRate`、`taskPassRate`、`taskStrictPassRate`、`taskWilson95Low`、`taskWilson95High`、`equalWeightedTaskPassRate`、`equalWeightedTaskPassRateSe`）。
- **共享 Validation 配额与 Fresh-Seed Holdout**：Mode A（`run`）与 Mode B（`eval-step`）共享宿主机 `quota-registry.json`（设置 `project` 时为 `quotaScope: "project_dataset"`，否则 `"campaign_local"`；设 `validation.requireProjectScope: true` 可强制要求 `project`）。环内 `validation` 仅投射脱敏聚合指标（并从 `public/` 剥离 `evalVerdict.explain`）。搜索后 `holdout`（及独立 `verify`）分离 `holdoutDatasetHash` 与 `holdoutProtocolHash`，以 `budget.verification`（`within_total` / `additional`）原子记账并在宿主机 `verificationBudget` 与 `holdout/attempts/<attemptId>/`（`0700`）记录历史，对照 `verificationPlan` 判定 `verificationEligibility`。
- **预算触顶维度与每轮配对基线差值**：当 `stopReason === "budget_exhausted"` 时，`state.json`、`campaign_finished`、`status`、`run` 与 `summary.md` 会明确报告 `budgetExhaustedDimension`（`"maxCandidates"` 或 `"maxReplayCalls"`，`--resume` 时重置为 `null`），便于调用方区分候选数上限与回放调用上限。全量 L2 Search 评估还会记录当轮 `pairedBaselineMetrics` 与 `pairedDelta`，`summary.md` 会同步渲染 `Paired Δ (vs Round Base)` 列并在首次有效 `seed` 基线旁附注多轮配对 Seed 基线的均值与波动范围。
- **父节点选择策略**：`best`、`pareto`、`latest_admitted`、`explore_ucb`。
- **文件系统 Archive**：原子写 `state.json`、只追加 `events.jsonl`、按候选保存 `harness/` 快照、`replay-compare.json` / `eval-compare.json` / `eval-aggregate.json` / `reports/*.html|md`、每轮 proposer 输入输出、`verification.json` 与 `summary.md`。Reader 失败会记录 `reportError`，不会丢弃准入结论。
- **工具解析顺序**（`replay` / `eval` / `reader`）：
  1. 显式参数（`--replay-bin`、`--eval-bin`、`--reader-bin`）
  2. 环境变量（`DSH_REPLAY_BIN`、`DSH_EVAL_BIN`、`DSH_READER_BIN`）
  3. 同级目录源码（`../replay/cli.mjs`、`../eval/cli.mjs`、`../reader/bin/cli.mjs`）
  4. `PATH` 中的可执行文件（`dsh-replay`、`dsh-eval`、`dsh-reader`）

完整协议见 [PROTOCOL.zh-CN.md](PROTOCOL.zh-CN.md)（英文版：[PROTOCOL.md](PROTOCOL.md)），其中包含官方推荐的严格自主 RSI 配置预设。

## 本地测试

```bash
npm test
```

`schemaVersion: 1` 增量能力包括：可选 `orderPolicy: "fixed" | "balanced_block"` / `orderSeed`、宿主机专用 `reconcile` 崩溃恢复与投影重建（`reconcile.mjs`、`vault/receipts/`、`commitSeq`/`sourceCommitSeq`、`--rebuild-projections`）、四角色 `roleCapabilities` 与可选严格 `sandbox.requiredCapabilities`（`CAPABILITY_REQUIRED`），以及 `evidenceBinding`（`public/` 自动脱敏，仅在 vault/宿主机 `verification.json` 中保留 `holdoutDatasetHash`）。详见 [PROTOCOL.zh-CN.md](PROTOCOL.zh-CN.md) 与 [DESIGN.md](DESIGN.md)。

## 许可

[MIT](./LICENSE)
