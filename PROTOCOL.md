# Orchestrator CLI · JSON v1

[简体中文](PROTOCOL.zh-CN.md) · [README](README.md)

Pass one UTF-8 JSON object to `dsh-orchestrator --json` (or `dsh-rsi-orchestrator --json`) on stdin, or use subcommand flags. All successful responses contain `schemaVersion: 1`, `producer: "dsh-agent-rsi/orchestrator"`, and `action`. Failures exit `1` and print `{"schemaVersion":1,"producer":"dsh-agent-rsi/orchestrator","error":{"message":"..."}}`.

## Actions

| action | Flags / Required fields | Description |
| --- | --- | --- |
| `validate` | `--config <FILE>` / `config` | Validates campaign config and returns deterministic `configHash` (excluding `budget`, so budget caps can be raised on `--resume`) |
| `discover` | `--id <ID>` (`--project <NAME>` optional), `--record <FILE>`, or `--project <NAME>` (batch mode; optional `--store <DIR>` for single mode, `--strategy auto\|before_delegation\|task_start\|before_failure\|last_end`, `--replay-timeout-ms N`) | Single mode runs `dsh-replay inspect --tree`, joins `subagentCheckpoints`, and emits replayable targets (`root.candidates` / `root.selectedStrategy`). Batch mode (`--project` alone) calls `dsh-replay list --project` over JSON v1, isolates per-recording errors, deduplicates task IDs case-insensitively with stable session-hash suffixes, and emits `recommendedTasks[]` (attach `spec` before running) |
| `run` | `--config <FILE> --archive <DIR>` (optional `--resume`, `--replay-timeout-ms N`, `--eval-timeout-ms N`) | Runs static candidates + iterative proposer loop, persists archive and Reader reports (variant fields inherit from `parentId`/`seedVariant`; Reader failures set `reportError` without discarding admission verdicts) |
| `status` | `--archive <DIR>` | Reads `state.json` and returns campaign progress, frontier, and candidates |
| `report` | `--archive <DIR>` (optional `--out <FILE>`) | Renders `summary.md` from archive state |

## Campaign Config Schema (`version: 1`)

Unknown keys are rejected.

- `version`: `1` (required)
- `campaign`: ID string matching `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/` (required)
- `project`: optional project ID matching `/^[a-z0-9][a-z0-9._-]{0,31}$/` (no trailing `.`, no Windows reserved device stems; requires `dsh-replay >= 0.2.1` when set; omitted when unset to preserve pre-0.2.1 `configHash` and `--resume` compatibility)
- `tasks`: non-empty array of `{ id, sessionId, at | turn, spec, store?, maxSteps?, maxTreeSteps?, account?, targetMode?: "root" | "subagent" }`
- `repeats`: integer `1..20` (default `1`)
- `seedVariant`: optional replay variant object (`inject | prompt | system | patch | provider | model | reasoningEffort | maxSteps | maxTreeSteps | account`)
- `candidates`: optional static batch `[{ name, hypothesis?, parentId?, variant }]`
- `proposer`: optional `{ command, timeoutMs?, env?, config?, maxProposalsPerRound? }`
- `selectionPolicy`: `"best" | "pareto" | "latest_admitted" | "explore_ucb"` (default `"pareto"`)
- `baselineMode`: `"seed" | "parent"` (default `"seed"`)
- `admission`: `{ mode?: "pass" | "improve_or_maintain" | "pareto_non_dominated", requireAggregatePass?: boolean, minPassRate?, maxTreeSteps?, maxTreeOutputTokens? }`
- `aggregateConfig`: optional file path or inline `dsh-eval aggregate` config object
- `reports`: `{ enabled?: boolean, formats?: ("html" | "md")[] }` (default `{ enabled: true, formats: ["html", "md"] }`)
- `budget`: `{ maxRounds?, maxCandidates?, maxReplayCalls?, maxConsecutiveErrors? }`

## External Proposer Contract

- **Stdin**: `{ schemaVersion: 1, producer, campaign, project?, round, maxProposals, config, parent, frontierIds, bestCandidateId, tasks, history }`
- **Stdout**: `{ proposals: [{ name, hypothesis?, variant }], stop?: boolean, reason?: string }`
- Candidate names cannot be `"baseline"`. `prompt` and `inject` are mutually exclusive.

## Archive Layout

```text
<archive>/
  state.json
  events.jsonl
  summary.md
  wt/
    <hash>/
  candidates/<id>/
    candidate.json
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

`<hash>` is `sha256(JSON.stringify([candidateId, taskId])).slice(0, 12)`. Each arm's checkout path is recorded in `tasks/<taskId>/replay-compare.json`.
