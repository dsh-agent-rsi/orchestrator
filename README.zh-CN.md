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

基于 [`@dsh-agent-rsi/replay`](https://github.com/dsh-agent-rsi/replay)、[`@dsh-agent-rsi/eval`](https://github.com/dsh-agent-rsi/eval) 和 [`@dsh-agent-rsi/reader`](https://github.com/dsh-agent-rsi/reader) 公共 JSON v1 协议的轻量级演化式 RSI 编排器、文件系统 Archive 与多代理节点调度器。

Replay 负责受控分叉执行，Eval 负责判断变体是否通过，Reader 负责生成人类可读报告；Orchestrator 把三者串成闭环——统一管理候选血统、多代理节点发现、严格准入门禁、Pareto 前沿追踪与可断点续跑的磁盘归档。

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
dsh-orchestrator run --config campaign.yaml --archive ./archive
dsh-orchestrator run --config campaign.yaml --archive ./archive --resume
dsh-orchestrator status --archive ./archive
dsh-orchestrator report --archive ./archive
```

## 命令与动作

| 动作 | 用途 |
| --- | --- |
| `validate` | 校验 `campaign.yaml`/JSON 并返回确定性 SHA-256 `configHash`（排除 `budget`，方便 `--resume` 时扩充预算）。 |
| `discover` | 支持 `--strategy auto\|before_delegation\|task_start\|before_failure\|last_end`（默认 `auto`：`before_delegation` → `task_start` → `last_end`，返回 `root.selectedStrategy` 与 `root.candidates`）；并结合 `dsh-replay inspect --tree` 与 `subagentCheckpoints` 识别子代理隔离重放目标、标注 `accountingComplete` 与 `concurrentWriters` 风险。 |
| `run` | 执行静态候选批次（`candidates[]`）与外部 `proposer` 多轮迭代搜索，内置原子写归档、Reader 报告生成与 `--resume` 断点续跑。 |
| `status` | 读取 `state.json`，返回活动进度、Pareto 前沿 ID 与候选摘要。 |
| `report` | 从归档状态渲染 `summary.md`（支持 `--out <FILE>` 指定输出路径）。 |

## 准入、选择与归档

- **准入模式**：支持 `pass`、`improve_or_maintain`、`pareto_non_dominated`，以及可选的 `requireAggregatePass`、`minPassRate`、`maxTreeSteps`、`maxTreeOutputTokens` 上限；缺失/`null` 指标一律返回 `inconclusive`，绝不当作 `0` 或虚假支配。
- **父节点选择策略**：`best`、`pareto`、`latest_admitted`、`explore_ucb`。
- **文件系统 Archive**：原子写 `state.json`、只追加 `events.jsonl`、按候选归档 `replay-compare.json` / `eval-compare.json` / `eval-aggregate.json` / `reports/*.html|md`、每轮 proposer 输入输出及 `summary.md`。Reader 失败会记录 `reportError`，不会丢弃准入结论。
- **工具解析顺序**（`replay` / `eval` / `reader`）：
  1. 显式参数（`--replay-bin`、`--eval-bin`、`--reader-bin`）
  2. 环境变量（`DSH_REPLAY_BIN`、`DSH_EVAL_BIN`、`DSH_READER_BIN`）
  3. 同级目录源码（`../replay/cli.mjs`、`../eval/cli.mjs`、`../reader/bin/cli.mjs`）
  4. `PATH` 中的可执行文件（`dsh-replay`、`dsh-eval`、`dsh-reader`）

完整协议见 [PROTOCOL.zh-CN.md](PROTOCOL.zh-CN.md)（英文版：[PROTOCOL.md](PROTOCOL.md)）。

## 本地测试

```bash
npm test
```

## 许可

[MIT](./LICENSE)
