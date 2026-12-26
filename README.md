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

**Programmable experimental orchestration, candidate management, and evolutionary execution infrastructure** for [DSH Agent RSI](https://github.com/dsh-agent-rsi) — built strictly over public JSON v1 contracts ([Design Philosophy](https://dsh-agent-rsi.github.io/introduction/design-philosophy.html) · [Autonomous Researcher Guide](https://dsh-agent-rsi.github.io/agent-integration/autonomous-researcher-guide.html)).

Replay runs controlled forks, Eval decides whether a variant passed, and Reader renders reviewable reports. Orchestrator provides reusable campaign mechanics — candidate lineage, multi-agent target discovery, strict admission gates, Pareto/UCB strategies, immutable snapshots, and resumable filesystem archiving. **Built-in strategies are optional defaults and baselines, not the sole research decision center**: external AI agents can plug in as `proposer.command` (**Mode A**) or drive the entire toolchain directly (**Mode B**).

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
dsh-orchestrator discover --project bench-a --strategy auto
dsh-orchestrator run --config campaign.yaml --archive ./archive
dsh-orchestrator run --config campaign.yaml --archive ./archive --resume
dsh-orchestrator verify --holdout holdout.yaml --archive ./archive
dsh-orchestrator status --archive ./archive
dsh-orchestrator report --archive ./archive
```

## Actions

| Action | Purpose |
| --- | --- |
| `validate` | Validate `campaign.yaml`/JSON (including `project`, `preflight`, `canary`, `mutation`, `validation`, `holdout`, and cross-split `(project, store, sessionId, at\|turn)` identity isolation) and emit a deterministic SHA-256 `configHash` (excluding `budget` and `holdout`). |
| `discover` | Recommend a root checkpoint via `--strategy auto\|before_delegation\|task_start\|before_failure\|last_end` (default `auto`: `before_delegation` → `task_start` → `last_end`), either for one `--record` or in batch via `--project <NAME>`, and join `dsh-replay inspect --tree` with `subagentCheckpoints` plus `accountingComplete` and `concurrentWriters` warnings. |
| `run` | Execute static `candidates[]` batches or iterative external `proposer` loops through immutable harness snapshots, `mutation` trust region checks, L0 `preflight`, L1 `canary`, L2 full search, sanitized L3 `validation`, and optional post-search Fresh-Seed `holdout` verification with `--resume` support. |
| `verify` | Run standalone Fresh-Seed `holdout` verification against an existing archive (`holdoutDatasetHash` vs. `holdoutProtocolHash`, append-only host-only `holdout/attempts/<attemptId>/`, `verificationEligibility`, and 2-phase `budget.verification` enforcement) without reopening search or leaking holdout details into `public/`. |
| `status` | Read `state.json` (merging host `budget.overage` and `verificationBudget` on v2 archives) and return campaign progress, Pareto frontier IDs, `budgetExhaustedDimension`, and candidate summaries (`holdout.reportPath` is resolved against the current archive dir for relocated/legacy archives; `internalError` is stripped by default unless `--include-internal-errors` / `--debug` is passed). |
| `report` | Render `summary.md` from archive state (including Holdout `Attempt`/`Eligibility`/multi-attempt/legacy notes, `Admission note:` lines for `nonBlockingEvalFailure`, and `--out <FILE>` relative link rewriting). |

## Trust region, tiered screening & archive

- **Project scoping (`v0.2.1+`)**: Campaign-level `project` tags flow through `replay`, `eval`, and `reader`, and `discover --project <NAME>` scans recorded sessions in batch.
- **Tiered L0 / L1 screening (`v0.2.2+`)**: Zero-replay L0 `preflight` checks filter invalid or pure-refactor candidates before spending model calls; L1 `canary` runs fast-fail screening on a small task subset before full L2 search.
- **Immutable harness snapshots & `mutation` trust region (`v0.3.0`–`v0.3.2`)**: Each candidate is materialized under `candidates/<id>/harness/` (copying Cordis patches plus transitively referenced `.yml`/`.yaml`/`.json`/`.mjs`/`.js`/`.cjs` deps and `includeFiles`), verified via SHA-256 before/after every task Replay (halting with `harness_tampered` on mismatch), and bounded by `mutation` (`allowFields`/`frozenFields`, `maxChangedFiles`, `maxChangedLines`, `maxChangedChars`, `maxTotalChars`, `maxTotalLines`, `maxSystemChars`, `extraFrozenFiles`). Equal candidates tie-break by Occam `complexity` (`totalChars`, `totalLines`).
- **Anti-tampering & dataset isolation (`v0.3.0`–`v0.3.2`)**: `freezeEvalSpecs` hashes search/validation specs, `aggregateConfig`, `command` overlays/scripts, transitive deps, and `extraFrozenFiles` (`eval_tampered` on change); cross-split duplicate `(project, store, sessionId, at|turn)` checkpoints — including mixing `at` and `turn` on the same session — are rejected.
- **Admission integrity, regression & seed-drift gates**: Supports `pass`, `improve_or_maintain`, and `pareto_non_dominated` plus `requireAggregatePass`, `minPassRate`, `maxEvalErrors` (default `0`), `allowZeroPass` (default `false`), `requireCompletePairs`, `maxInconclusiveRate`, `minStrictPassRate`, `maxRegressions`, `maxRegressionRate`, `maxStrictRegressionRate`, `maxTreeSteps`, `maxTreeOutputTokens`, and cached seed-drift bounds (`maxSeedPassRateDrop`, `maxSeedTreeStepsRatio`, `maxSeedTreeOutputTokensRatio`). Every stage records explicit `evalVerdict` alongside `admissionDecision` (`aggregateGateEnforced`, `nonBlockingEvalFailure`, `bypassedEvalGates`). Missing/`null` metrics yield `inconclusive` and never falsely dominate.
- **Evidence integrity & comparison scopes (`v0.5` unreleased)**: `diff-candidates` separates `contemporaneousPaired` (same-batch) from `historicalPooled` (cross-batch) outcomes (`--scope both|contemporaneous|historical`, `--experiment-id`), while `runs` / `tasks_matrix` separate `singleStatus` from `pairwiseStatus`. `extractCandidateMetrics` adds task-level and unit-separated rates (`singlePassRate`, `taskPassRate`, `taskStrictPassRate`, `taskWilson95Low`, `taskWilson95High`, `equalWeightedTaskPassRate`, `equalWeightedTaskPassRateSe`).
- **Shared Validation quota & Fresh-Seed holdout**: Mode A (`run`) and Mode B (`eval-step`) share host `quota-registry.json` (`quotaScope: "project_dataset"` when `project` is set, else `"campaign_local"`; opt in to strict enforcement via `validation.requireProjectScope: true`). Optional in-loop `validation` feeds strictly sanitized aggregate metrics (stripping `evalVerdict.explain` from `public/`). Post-search `holdout` (and standalone `verify`) compares against a freshly sampled seed baseline, tracks split `holdoutDatasetHash` vs. `holdoutProtocolHash`, enforces atomic `budget.verification` (`within_total` / `additional`) with host-only `verificationBudget` and append-only `holdout/attempts/<attemptId>/` (`0700`), classifies `verificationEligibility` against `verificationPlan`, and marks exhausted-budget reruns as `unverified`.
- **Budget exhaustion dimension & multi-round paired deltas**: When `stopReason === "budget_exhausted"`, `state.json`, `campaign_finished`, `status`, `run`, and `summary.md` report `budgetExhaustedDimension` (`"maxCandidates"` or `"maxReplayCalls"`, reset to `null` on `--resume`) so callers can distinguish candidate caps from replay-call caps. Full L2 Search evaluations also record per-round `pairedBaselineMetrics` and `pairedDelta`, and `summary.md` renders a `Paired Δ (vs Round Base)` column alongside a cumulative multi-round paired seed baseline summary note next to the canonical first-valid `seed` row.
- **Parent selection policies**: `best`, `pareto`, `latest_admitted`, and `explore_ucb`.
- **Filesystem archive**: Atomic `state.json`, append-only `events.jsonl`, per-candidate `harness/` snapshots, `replay-compare.json`, `eval-compare.json`, `eval-aggregate.json`, `reports/*.html|md`, per-round proposer logs, `verification.json`, and `summary.md`. Reader failures record `reportError` without discarding admission verdicts.
- **CLI resolution order** (`replay` / `eval` / `reader`):
  1. Explicit flag (`--replay-bin`, `--eval-bin`, `--reader-bin`)
  2. Environment variable (`DSH_REPLAY_BIN`, `DSH_EVAL_BIN`, `DSH_READER_BIN`)
  3. Sibling repo checkout (`../replay/cli.mjs`, `../eval/cli.mjs`, `../reader/bin/cli.mjs`)
  4. Executable on `PATH` (`dsh-replay`, `dsh-eval`, `dsh-reader`)

See the full [JSON v1 & campaign config contract](PROTOCOL.md) (or [中文协议](PROTOCOL.zh-CN.md)), including the recommended strict autonomous RSI preset.

## Test from source

```bash
npm test
```

Additive `schemaVersion: 1` controls include optional `orderPolicy: "fixed" | "balanced_block"` / `orderSeed`, host-only `reconcile` crash recovery and projection rebuild (`reconcile.mjs`, `vault/receipts/`, `commitSeq`/`sourceCommitSeq`, `--rebuild-projections`), four-role `roleCapabilities` with optional strict `sandbox.requiredCapabilities` (`CAPABILITY_REQUIRED`), and `evidenceBinding` (sanitized in `public/`, retaining `holdoutDatasetHash` strictly in vault/host `verification.json`). See [PROTOCOL.md](PROTOCOL.md) and [DESIGN.md](DESIGN.md).

## License

[MIT](./LICENSE)
