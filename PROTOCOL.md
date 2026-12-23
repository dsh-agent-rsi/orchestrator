# Orchestrator CLI · JSON v1

[简体中文](PROTOCOL.zh-CN.md) · [README](README.md)

Pass one UTF-8 JSON object to `dsh-orchestrator --json` (or `dsh-rsi-orchestrator --json`) on stdin, or use subcommand flags. All successful responses contain `schemaVersion: 1`, `producer: "dsh-agent-rsi/orchestrator"`, and `action`. Failures exit `1` and print `{"schemaVersion":1,"producer":"dsh-agent-rsi/orchestrator","error":{"message":"..."}}`.

## Actions

| action | Flags / Required fields | Description |
| --- | --- | --- |
| `validate` | `--config <FILE>` / `config` | Validates campaign config and returns deterministic `configHash` (excluding `budget` and `holdout`, so budget caps or post-search holdout verification can be raised/attached on `--resume`) |
| `discover` | `--id <ID>` (`--project <NAME>` optional), `--record <FILE>`, or `--project <NAME>` (batch mode; optional `--store <DIR>` for single mode, `--strategy auto\|before_delegation\|task_start\|before_failure\|last_end`, `--replay-timeout-ms N`) | Single mode runs `dsh-replay inspect --tree`, joins `subagentCheckpoints`, and emits replayable targets (`root.candidates` / `root.selectedStrategy`). Batch mode (`--project` alone) calls `dsh-replay list --project` over JSON v1, isolates per-recording errors, deduplicates task IDs case-insensitively with stable session-hash suffixes, and emits `recommendedTasks[]` (attach `spec` before running) |
| `run` | `--config <FILE> --archive <DIR>` (optional `--resume`, `--include-internal-errors` / `--debug` (JSON: `includeInternalErrors`), `--replay-timeout-ms N`, `--eval-timeout-ms N`) | Runs static candidates + iterative proposer loop, persists archive, immutable harness snapshots, and Reader reports (strips archive-internal `internalError` from CLI JSON output unless `--include-internal-errors` / `--debug` is passed; runs Phase 3 Fresh-Seed `holdout` verification when configured) |
| `verify` | `--archive <DIR> --holdout <FILE>` (optional `--candidate <ID>`, `--out <FILE>`, `--replay-timeout-ms N`, `--eval-timeout-ms N`) | Runs standalone post-search holdout verification paired against a Fresh Seed baseline (always executes fresh; writes `holdout/<id>/verification.json`, updates `state.holdout` and `summary.md`, never modifies `frontierIds` or `bestCandidateId`) |
| `status` | `--archive <DIR>` (optional `--include-internal-errors` / `--debug` (JSON: `includeInternalErrors`)) | Reads `state.json` and returns campaign progress, frontier, candidates (with `internalError` stripped by default), and optional `holdout` summary |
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
- `admission`: `{ mode?: "pass" | "improve_or_maintain" | "pareto_non_dominated", requireAggregatePass?: boolean, minPassRate?, minStrictPassRate?, maxTreeSteps?, maxTreeOutputTokens?, maxRegressionRate?, maxStrictRegressionRate?, maxRegressions?, maxEvalErrors? (default 0), maxInconclusiveRate?, requireCompletePairs?, allowZeroPass? (default false), maxSeedPassRateDrop?, maxSeedTreeStepsRatio?, maxSeedTreeOutputTokensRatio? }`
  - Error integrity runs first: `errorCount > maxEvalErrors` returns `status: "error"` (retryable on `--resume`) even if `passRate` is `1.0`.
  - Zero-pass guard rejects `passRate <= 0` or `strictPassRate <= 0` unless `allowZeroPass: true`.
  - Paired regression gates (`maxRegressions`, `maxRegressionRate`, `maxStrictRegressionRate`) read `comparison.regression` (with `mcnemar` fallback when `regression` is absent).
  - Seed drift guards (`maxSeedPassRateDrop`, `maxSeedTreeStepsRatio`, `maxSeedTreeOutputTokensRatio`) compare against cached `seed.metrics` during search (never during partial `canary` or `validation`).
- `aggregateConfig`: optional file path or inline `dsh-eval aggregate` config object
- `mutation`: optional structural trust region & eval freeze config (omitted from `configHash` when unset): `{ allowFields? | frozenFields?, maxChangedFiles?, maxChangedLines?, maxChangedChars?, maxTotalChars?, maxTotalLines?, maxSystemChars?, includeFiles?, extraFrozenFiles?, freezeEvalSpecs?: boolean (default true) }`. `allowFields` and `frozenFields` are mutually exclusive.
  - Every candidate (and `seed`) is materialized into an immutable snapshot under `candidates/<id>/harness/` (`manifest.json`, inline `.md` files, and `files/` containing the Cordis patch plus transitively referenced `.yml`/`.yaml`/`.json`/`.mjs`/`.js`/`.cjs` files and `includeFiles`). Replay executes against the snapshot path.
  - `verifyHarnessSnapshot(candidate)` re-verifies `manifest.json`, inline `.md` files, every file's `sha256` (with path-traversal protection), `filesHash`, and `manifestHash` before parent inheritance, immediately before **and** after every task Replay call, on `--resume`, and during `validation`/`holdout`. Any mismatch or missing manifest logs `harness_snapshot_violation` and fails closed with `HARNESS_SNAPSHOT_TAMPERED` (`status: "error"`, `stopReason: "harness_tampered"`) — never falling back to live workspace paths.
  - When a candidate delta omits `patch` and `includeFiles` is empty, it inherits its parent's verified frozen `harness/files/` directly (immune to later edits on disk).
  - Mutation budgets diff immutable parent vs. candidate snapshots (so rewriting a plugin behind an unchanged YAML patch still counts toward `changedFiles`/`changedLines`/`changedChars`).
  - `selectBestCandidate` breaks exact quality/cost rank ties in favor of lower `complexity.totalChars` then `complexity.totalLines` (Occam tie-breaker).
  - When `freezeEvalSpecs` is enabled, `state.evalFreeze` persistently hashes search/validation specs, `aggregateConfig` files, `command` overlays, `command`/`external` scripts and transitive JS/YAML/JSON deps, plus `extraFrozenFiles`. Active `holdout` specs are frozen in-memory per session (so operators may legitimately swap holdout before `--resume`, while mid-run tampering by a proposer still triggers `eval_freeze_violation` and stops with `status: "error"`, `stopReason: "eval_tampered"`).
- `preflight`: optional L0 deterministic pre-gate (0 LLM tokens; omitted from `configHash` when unset): `{ failFast?: boolean (default true), checks: [{ name, command, cwd?, timeoutMs? (1..3600000, default 60000), env?, when?: "always" | "has_patch" (default "always"), format?: "exit_code" | "json" (default "exit_code") }] }` (1–32 checks). Array-form `command` (e.g., `["node", "scripts/check-patch.mjs"]`) is recommended across platforms; relative `command[0]` containing a path separator resolves against `cwd` (default: campaign `baseDir`). String commands run under `/bin/sh` (POSIX) or `cmd.exe` (Windows).
- `canary`: optional L1 small-sample fast-fail stage (omitted from `configHash` when unset): `{ tasks?: string[], repeats?: 1..repeats (default 1), admission?, aggregateConfig? }`. Must select fewer tasks than `tasks` or fewer repeats than `repeats`. `canary.admission` uses independent defaults (`{ mode: "improve_or_maintain", requireAggregatePass: false }`) and does not implicitly inherit top-level `admission` or `aggregateConfig`. Only decisive `rejected` halts early before L2 (`admitted` and `inconclusive` promote to L2; `error` increments `consecutiveErrors`). When `canary.repeats === repeats`, promoted canary task results and worktrees are reused directly in L2 with zero duplicate replays (note: conditioning L2 on L1 success introduces optional-stopping bias proportional to K/N in exchange for replay cost savings); when `canary.repeats < repeats`, L1 runs under `canary/tasks/` and L2 runs full paired `repeats` across all tasks. Partial canary baselines never populate `seed.metrics`.
- `validation`: optional L3 in-loop validation stage (omitted from `configHash` when unset): `{ tasks, repeats?: 1..20 (default campaign repeats), baselineMode?: "seed" | "parent" (default "seed"), admission?, aggregateConfig? }`. Task IDs and task identities `(project, store, sessionId, at|turn)` must not overlap with campaign `tasks`, and the same session cannot mix `at` and `turn` checkpoint styles across splits. Runs only after L2 returns `admitted`; if validation does not return `admitted`, candidate `status` is overridden to validation's verdict (`stage: "validation"`). Proposer history receives strictly sanitized aggregate numbers (`passRate`, `strictPassRate`, `score`, `treeSteps`, `treeOutputTokens`, `regressionRate`, `strictRegressionRate`) with zero task IDs, session IDs, or raw `explain` text; validation infrastructure exceptions keep raw `err.message` in `candidate.internalError` (archive-only, stripped from `run`/`status` CLI output unless `--include-internal-errors` / `--debug` is set) and expose only `"Validation infrastructure error."` to the proposer.
- `holdout`: optional post-search independent verification config (inline object or external YAML/JSON path; excluded from `configHash` alongside `budget`): `{ version?: 1, project?, tasks, repeats?: 1..20 (default 1), admission?, aggregateConfig? }`. Task IDs and task identities `(project, store, sessionId, at|turn)` must not overlap with campaign or validation tasks, and the same session cannot mix `at` and `turn` checkpoint styles across splits. Runs automatically in Phase 3 against a **Fresh Seed** paired baseline (never cached `seed.metrics`), never feeds back into `proposer-input.json`, `frontierIds`, or `bestCandidateId`. Every verification records a deterministic `holdoutHash` (covering holdout tasks/checkpoints, eval spec & dependency file hashes, aggregate/admission, repeats, plus candidate and seed `manifestHash`). On `--resume`, a prior holdout result is reused **only** when `candidateId`, `status` (neither `error` nor `unverified`), and `holdoutHash` all match; if holdout changed and remaining `replayCalls` budget is insufficient, `state.holdout` is overwritten with `status: "unverified"` (never retaining a stale `admitted`).
- `reports`: `{ enabled?: boolean, formats?: ("html" | "md")[] }` (default `{ enabled: true, formats: ["html", "md"] }`)
- `budget`: `{ maxRounds?, maxCandidates?, maxReplayCalls?, maxConsecutiveErrors? }`. Before each candidate, orchestrator reserves `maxReplayCallsPerCandidate(config)` (`tasks.length + (canary && canary.repeats < repeats ? canary.tasks.length : 0) + (validation ? validation.tasks.length : 0)`) plus `holdoutReserve` (`holdout ? holdout.tasks.length : 0`) so `budgetUsed.replayCalls` never exceeds `maxReplayCalls`.

### Recommended Strict Preset (Autonomous RSI Starting Point)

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

Configure `validation.admission` and `holdout.admission` explicitly with comparable strict integrity thresholds.

## L0 Preflight Check Contract

- Context JSON is written atomically to `candidates/<id>/preflight-input.json` and passed via `DSH_RSI_PREFLIGHT_INPUT` (stdin is closed to avoid `EPIPE` on large prompts).
- Convenience env vars set per check (overridable by `check.env`): `DSH_RSI_PREFLIGHT_INPUT`, `DSH_RSI_CAMPAIGN`, `DSH_RSI_CANDIDATE_ID`, `DSH_RSI_CHECK_NAME`, `DSH_RSI_CANDIDATE_DIR`, `DSH_RSI_BASE_DIR`, `DSH_RSI_ARCHIVE_DIR`, optional `DSH_RSI_PROJECT`, and optional `DSH_RSI_VARIANT_PATCH` (removed from child env when unset).
- **Fail vs. Error**:
  - `fail` (terminal candidate rejection, `stage: "preflight"`, `consecutiveErrors = 0`, 0 `replayCalls`): non-zero exit in `exit_code` mode, `status: "fail"` in `json` mode, or `timeoutMs` expiration (catches ReDoS / infinite loops).
  - `error` (operational failure, `consecutiveErrors += 1`; static candidates retry automatically on `--resume`): spawn failures (`ENOENT`/`EACCES`), signal kills (`status === null`), shell execution errors (`126`/`127` on POSIX, `9009` or `cmd.exe` not-recognized exit `1` on Windows), malformed JSON or invalid status in `json` mode, or non-zero exit with `status: "pass"`.
  - When `failFast: false`, `fail` dominates `error`. Optional `json` `metrics` retains finite primitive values only.

## External Proposer Contract

- **Stdin**: `{ schemaVersion: 1, producer, campaign, project?, round, maxProposals, config, parent, frontierIds, bestCandidateId, tasks, history }` (`history[]` includes optional `stage`, `complexity`, `mutation`, `preflight`, `canary`, and sanitized `validation` summaries; `holdout` is never included)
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

`<hash>` is `sha256(JSON.stringify([candidateId, taskId])).slice(0, 12)` for L2 / reused L1 tasks, `sha256(JSON.stringify([candidateId, "canary", taskId])).slice(0, 12)` for separate-repeat L1 tasks, or `sha256(JSON.stringify([candidateId, stage, taskId])).slice(0, 12)` for `validation` and `holdout` tasks. Each arm's checkout path is recorded in `replay-compare.json`.
