# @dsh-agent-rsi/orchestrator

[简体中文](README.zh-CN.md) · [Protocol (EN)](PROTOCOL.md) · [协议文档 (ZH)](PROTOCOL.zh-CN.md)

A lightweight evolutionary RSI orchestrator, filesystem archive, and multi-agent node scheduler built strictly on top of **`dsh-replay`**, **`dsh-eval`**, and **`dsh-reader`** JSON v1 contracts.

It has zero private imports from sibling packages and only one runtime dependency (`yaml`).

## Features

- **Campaign Runner (`run`)**: Evaluates static `candidates[]` batches and optional iterative external `proposer` loops with deterministic SHA-256 `configHash` and resumable `--resume` execution.
- **Filesystem Archive**: Atomic `state.json` writes, append-only `events.jsonl`, per-candidate artifacts (`replay-compare.json`, `eval-compare.json`, `eval-aggregate.json`, `reports/*.html|md`), per-round proposer logs, and `summary.md`.
- **Multi-Agent Target Discovery (`discover`)**: Joins `dsh-replay inspect --tree` with `record` `subagentCheckpoints` to surface replayable isolated subagent `step/start (step 1)` targets alongside `accountingComplete` and `concurrentWriters` warnings.
- **Strict Admission & Pareto Frontier**: Supports `pass`, `improve_or_maintain`, and `pareto_non_dominated` admission modes with optional `minPassRate` / `maxTreeSteps` / `maxTreeOutputTokens` caps. Missing/`null` metrics yield `inconclusive` and never falsely dominate.
- **Parent Selection Policies**: `best`, `pareto`, `latest_admitted`, and `explore_ucb`.

## Quick Start

Requires **Node.js >= 22**.

```bash
dsh-orchestrator validate --config campaign.yaml
dsh-orchestrator discover --record recorded.json
dsh-orchestrator run --config campaign.yaml --archive ./archive
dsh-orchestrator status --archive ./archive
dsh-orchestrator report --archive ./archive
```

Tool resolution order for each CLI (`replay`, `eval`, `reader`):
1. Explicit flag (`--replay-bin`, `--eval-bin`, `--reader-bin`)
2. Environment variable (`DSH_REPLAY_BIN`, `DSH_EVAL_BIN`, `DSH_READER_BIN`)
3. Sibling repo checkout (`../replay/cli.mjs`, `../eval/cli.mjs`, `../reader/bin/cli.mjs`)
4. Executable on `PATH` (`dsh-replay`, `dsh-eval`, `dsh-reader`)

## License

MIT
