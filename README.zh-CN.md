# @dsh-agent-rsi/orchestrator

[English](README.md) · [Protocol (EN)](PROTOCOL.md) · [协议文档 (ZH)](PROTOCOL.zh-CN.md)

基于 **`dsh-replay`**、**`dsh-eval`** 和 **`dsh-reader`** JSON v1 协议之上的轻量级 RSI 编排器、文件系统 Archive 与多代理节点调度器。

不依赖兄弟仓库的任何私有内部模块，仅包含一个运行时依赖（`yaml`）。

## 核心能力

- **活动编排（`run`）**：支持静态候选批次（`candidates[]`）与外部 `proposer` 多轮迭代搜索，内置确定性 SHA-256 `configHash` 与 `--resume` 断点续跑。
- **文件系统 Archive**：原子写 `state.json`、只追加 `events.jsonl`、按候选归档 `replay-compare.json` / `eval-compare.json` / `eval-aggregate.json` / `reports/*.html|md`、每轮 proposer 输入输出及 `summary.md`。
- **多代理目标发现（`discover`）**：结合 `dsh-replay inspect --tree` 与 `record` 产出的 `subagentCheckpoints`，自动识别可做隔离重放的子代理 `step/start (step 1)` 节点，并标注 `accountingComplete` 与 `concurrentWriters` 风险。
- **严格准入与 Pareto 前沿**：支持 `pass`、`improve_or_maintain`、`pareto_non_dominated` 准入模式及 `minPassRate` / `maxTreeSteps` / `maxTreeOutputTokens` 上限；缺失/`null` 指标一律返回 `inconclusive`，绝不当作 `0` 或虚假支配。
- **父节点选择策略**：`best`、`pareto`、`latest_admitted`、`explore_ucb`。

## 快速开始

需要 **Node.js >= 22**。

```bash
dsh-orchestrator validate --config campaign.yaml
dsh-orchestrator discover --record recorded.json
dsh-orchestrator run --config campaign.yaml --archive ./archive
dsh-orchestrator status --archive ./archive
dsh-orchestrator report --archive ./archive
```

工具解析顺序（`replay` / `eval` / `reader`）：
1. 显式参数（`--replay-bin`、`--eval-bin`、`--reader-bin`）
2. 环境变量（`DSH_REPLAY_BIN`、`DSH_EVAL_BIN`、`DSH_READER_BIN`）
3. 同级目录源码（`../replay/cli.mjs`、`../eval/cli.mjs`、`../reader/bin/cli.mjs`）
4. `PATH` 中的可执行文件（`dsh-replay`、`dsh-eval`、`dsh-reader`）

## 许可

MIT
