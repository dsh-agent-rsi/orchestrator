<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg">
  <img alt="DSH Orchestrator — Evolutionary campaigns, Pareto archive & multi-agent loops" src="./assets/banner-light.svg">
</picture>

<div align="center">
  <p>
    <strong>English</strong> |
    <a href="README.zh-CN.md">简体中文</a> |
    <a href="PROTOCOL.md">JSON Protocol (v1)</a> |
    <a href="CHANGELOG.md">Changelog</a>
  </p>
  <p>
    <a href="https://www.npmjs.com/package/@dsh-agent-rsi/orchestrator"><img src="https://img.shields.io/npm/v/%40dsh-agent-rsi%2Forchestrator?style=flat&logo=npm&color=cb3837" alt="npm version"></a>
    <a href="https://github.com/dsh-agent-rsi/orchestrator/actions/workflows/ci.yml"><img src="https://github.com/dsh-agent-rsi/orchestrator/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
    <a href="https://github.com/dsh-agent-rsi/orchestrator"><img src="https://img.shields.io/github/stars/dsh-agent-rsi/orchestrator?style=flat&logo=github" alt="GitHub stars"></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white" alt="Node.js 22+"></a>
    <a href="./LICENSE"><img src="https://img.shields.io/github/license/dsh-agent-rsi/orchestrator" alt="MIT License"></a>
  </p>
</div>

# DSH Orchestrator

Orchestrate evolutionary Recursive Self-Improvement (RSI) campaigns across [`@dsh-agent-rsi/replay`](https://github.com/dsh-agent-rsi/replay), [`@dsh-agent-rsi/eval`](https://github.com/dsh-agent-rsi/eval), and [`@dsh-agent-rsi/reader`](https://github.com/dsh-agent-rsi/reader) using strict JSON v1 contracts.

Replay runs controlled forks, Eval decides whether a variant passed, and Reader renders human-reviewable reports. Orchestrator closes the loop — managing candidate lineage, multi-agent target discovery, strict admission gates, Pareto frontier tracking, and resumable filesystem archiving.

> Zero private imports from sibling packages and only one runtime dependency (`yaml`). All cross-tool calls go through the public JSON v1 CLIs. Missing or `null` metrics evaluate to `inconclusive` and never falsely dominate the Pareto frontier.

## Install

Requires Node.js 22+ (plus `dsh-replay`, `dsh-eval`, and optionally `dsh-reader`).

```bash
npm install -g @dsh-agent-rsi/orchestrator
dsh-orchestrator --help
```

Or run from a local checkout:

```bash
npm install
node cli.mjs --help
```

## Quick start

Create a `campaign.yaml`:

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
    hypothesis: Avoid redundant file reads before editing.
    variant:
      inject: Read target files once and keep the final answer concise.

admission:
  mode: pareto_non_dominated
  minPassRate: 0.8

budget:
  maxCandidates: 5
  maxConsecutiveErrors: 2
```

Validate the campaign, discover replayable multi-agent nodes, run (or resume) the loop, inspect progress, and render a summary:

```bash
dsh-orchestrator validate --config campaign.yaml
dsh-orchestrator discover --record recorded.json --strategy auto
dsh-orchestrator run --config campaign.yaml --archive ./archive
dsh-orchestrator run --config campaign.yaml --archive ./archive --resume
dsh-orchestrator status --archive ./archive
dsh-orchestrator report --archive ./archive
```

## Actions

| Action | Purpose |
| --- | --- |
| `validate` | Validate `campaign.yaml`/JSON and emit a deterministic SHA-256 `configHash` (excluding `budget`, so caps can be raised on `--resume`). |
| `discover` | Recommend a root checkpoint via `--strategy auto\|before_delegation\|task_start\|before_failure\|last_end` (default `auto`: `before_delegation` → `task_start` → `last_end`, returning `root.selectedStrategy` & `root.candidates`), and join `dsh-replay inspect --tree` with `subagentCheckpoints` to surface isolated subagent targets plus `accountingComplete` and `concurrentWriters` warnings. |
| `run` | Execute static `candidates[]` batches and optional iterative external `proposer` loops with atomic archive writes, Reader report generation, and `--resume` support. |
| `status` | Read `state.json` and return campaign progress, Pareto frontier IDs, and candidate summaries. |
| `report` | Render `summary.md` from archive state (optionally writing to `--out <FILE>`). |

## Admission, selection & archive

- **Admission modes**: `pass`, `improve_or_maintain`, and `pareto_non_dominated`, with optional `requireAggregatePass`, `minPassRate`, `maxTreeSteps`, and `maxTreeOutputTokens` caps. Missing/`null` metrics yield `inconclusive` and never falsely dominate.
- **Parent selection policies**: `best`, `pareto`, `latest_admitted`, and `explore_ucb`.
- **Filesystem archive**: atomic `state.json`, append-only `events.jsonl`, per-candidate artifacts (`replay-compare.json`, `eval-compare.json`, `eval-aggregate.json`, `reports/*.html|md`), per-round proposer logs, and `summary.md`. Reader failures record `reportError` without discarding admission verdicts.
- **CLI resolution order** (`replay` / `eval` / `reader`):
  1. Explicit flag (`--replay-bin`, `--eval-bin`, `--reader-bin`)
  2. Environment variable (`DSH_REPLAY_BIN`, `DSH_EVAL_BIN`, `DSH_READER_BIN`)
  3. Sibling repo checkout (`../replay/cli.mjs`, `../eval/cli.mjs`, `../reader/bin/cli.mjs`)
  4. Executable on `PATH` (`dsh-replay`, `dsh-eval`, `dsh-reader`)

See the full [JSON v1 & campaign config contract](PROTOCOL.md) (or [中文协议](PROTOCOL.zh-CN.md)).

## Test from source

```bash
npm test
```

## License

[MIT](./LICENSE)
