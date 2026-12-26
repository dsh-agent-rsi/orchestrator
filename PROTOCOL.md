# Orchestrator CLI · JSON v1

[简体中文](PROTOCOL.zh-CN.md) · [README](README.md)

Pass one UTF-8 JSON object to `dsh-orchestrator --json` (or `dsh-rsi-orchestrator --json`) on stdin, or use subcommand flags. All successful responses contain `schemaVersion: 1`, `producer: "dsh-agent-rsi/orchestrator"`, and `action`. Failures exit `1` and print `{"schemaVersion":1,"producer":"dsh-agent-rsi/orchestrator","error":{"message":"..."}}`.

## Actions

| action | Flags / Required fields | Description |
| --- | --- | --- |
| `validate` | `--config <FILE>` / `config` | Validates campaign config and returns deterministic `configHash` (excluding `budget` and `holdout`, so budget caps or post-search holdout verification can be raised/attached on `--resume`) |
| `discover` | `--id <ID>` (`--project <NAME>` optional), `--record <FILE>`, or `--project <NAME>` (batch mode; optional `--store <DIR>` for single mode, `--strategy auto\|before_delegation\|task_start\|before_failure\|last_end`, `--replay-timeout-ms N`) | Single mode runs `dsh-replay inspect --tree`, joins `subagentCheckpoints`, and emits replayable targets (`root.candidates` / `root.selectedStrategy`). Batch mode (`--project` alone) calls `dsh-replay list --project` over JSON v1, isolates per-recording errors, deduplicates task IDs case-insensitively with stable session-hash suffixes, and emits `recommendedTasks[]` (attach `spec` before running) |
| `run` | `--config <FILE> --archive <DIR>` (optional `--resume`, `--include-internal-errors` / `--debug` (JSON: `includeInternalErrors`), `--replay-timeout-ms N`, `--eval-timeout-ms N`) | Runs static candidates + iterative proposer loop, persists archive, immutable harness snapshots, and Reader reports (strips archive-internal `internalError` from CLI JSON output unless `--include-internal-errors` / `--debug` is passed; emits `budgetExhaustedDimension` (`"maxCandidates" \| "maxReplayCalls" \| null`) when `stopReason === "budget_exhausted"`, cleared on `--resume`; runs Phase 3 Fresh-Seed `holdout` verification when configured) |
| `init` | `--config <FILE> --archive <DIR>` (optional `--resume`, `--workspace-mode persistent\|ephemeral\|inherit`, `--workspace-dir <DIR>`, `--inherit-from <DIR>`, `--sandbox-mode auto\|bwrap\|container\|unsafe_local`, `--require-isolation`, `--quota-registry <FILE>`, `--reset-project-validation-quota`) | **Host-only.** Initializes a dual-view `archiveVersion: 2` lab archive (`vault/` + `public/`), freezes eval specs, binds validation quota in host `quota-registry.json` (`project_dataset` when `project` is set, or `campaign_local` otherwise), materializes `seed`, and initializes `research-workspace` (`--require-isolation` fails closed with `ISOLATION_REQUIRED` if no OS sandbox backend is available) |
| `register` | `--archive <DIR> --name <ID>` (optional `--parent <ID>` or `--parents <ID1,ID2>`, `--hypothesis <TEXT>`, `--system`/`--prompt`/`--inject`/`--patch`, JSON `workspaceRef`, `variant`) | **Agent-allowed.** Registers an immutable candidate snapshot (supporting 0, 1, or multi-parent `parentIds`), auto-captures Git `workspaceRef`, and runs 0-token `mutation` and L0 `preflight` gates |
| `eval-step` | `--archive <DIR> --candidate <ID>` (optional `--baseline <ID>`, `--split search\|validation`, `--tasks <T1,T2>`, `--repeats N`, `--no-merge-prior`, `--calibration`) | **Agent-allowed.** Executes an append-only `Experiment` with 2-phase `Reserve -> Settle` budget accounting (peak-aware token & USD reservation, between-task live cap checks, `budget.overage.{replayCalls,candidates}` & `budget.guarantee`), observed runtime model consistency checks (`modelConsistency`, `observedModels`, `canonicalEligible`), `seed` A/A noise calibration (`repeats >= 2`), incremental `mergePriorRuns` coalescing (excluding mismatched/over-budget runs), comparability grading (`canonical_full \| subset_paired \| insufficient_evidence \| incomparable`), explicit `evalVerdict` vs. `admissionDecision` separation, and quota-metered `validation` (with `evalVerdict.explain` stripped from `public/`) |
| `query` | `--archive <DIR>` (optional `--view overview\|candidates\|experiments\|runs\|tasks_matrix\|budget`, `--candidates`, `--tasks`, `--context-hash`, `--comparability`, `--status`, `--split`) | **Agent-allowed.** Reads pure structured facts strictly from `public/` (never exposes `vault/`, `holdout`, `verificationBudget`, or per-task `validation` details / `explain`). `tasks_matrix` and `runs` separate single-arm status from pairwise comparison status (`singleStatus`, `pairwiseStatus`; `tasks_matrix.passRate` uses `totalRuns` for v0.4 compatibility while `singlePassRate` uses `singleDecisiveRuns`) |
| `diff-candidates` | `--archive <DIR> --candidate-a <ID> --candidate-b <ID>` (optional `--context-hash <HASH>`, `--experiment-id <EXP_ID>`, `--scope both\|contemporaneous\|historical`) | **Agent-allowed.** Compares two frozen candidate snapshots (`inlineChanges`, `fileChanges`, `complexityDelta`) and explicitly separates `contemporaneousPaired` (same-batch paired outcomes) from `historicalPooled` (cross-batch pooled outcomes), keeping `pairedOutcomes` as a legacy compatibility field |
| `export` | `--archive <DIR> --out <DIR>` (optional `--candidate <ID>`) | **Host-only.** Verifies snapshot integrity and exports portable `bundle.json` + `harness/` with full DAG `lineage` |
| `serve` | `--archive <DIR>` (`--stdio` or `--socket <PATH>`) | **Host-only.** Runs Role ② Experiment Controller RPC server enforcing `AGENT_ALLOWED_ACTIONS = ['register', 'eval-step', 'query', 'diff-candidates']` and blocking binary/path overrides |
| `agent-exec` | `--archive <DIR> --command <CMD>` (optional `--timeout-ms N`, `--sandbox-mode`) | **Host-only.** Spawns Role ① Research Agent inside `bwrap` (or clean-env fallback unless `requireIsolation` is true) with `DSH_RSI_CONTROLLER_SOCKET` connected to an in-process Role ② controller |
| `verify` | `--archive <DIR> --holdout <FILE>` (optional `--candidate <ID>`, `--out <FILE>`, `--retry-attempt <ATTEMPT_ID>`, `--quota-registry <FILE>`, `--replay-timeout-ms N`, `--eval-timeout-ms N`) | **Host-only.** Runs standalone post-search holdout verification paired against a Fresh Seed baseline (on v2 archives, routes through `verifyLedgerHoldout` with 2-phase `Reserve -> Settle` budget enforcement respecting `budget.verification.mode: "within_total" \| "additional"`, keeping canonical 4-bucket `cost.buckets` unchanged while tracking Holdout-specific totals in host-only `verificationBudget`). Splits `holdoutDatasetHash` vs. `holdoutProtocolHash` (`holdoutHash` alias), records host-only append-only `holdout/attempts/<attemptId>/` (`0700`) + `index.json` (`0600`), classifies `verificationEligibility` against `verificationPlan` and host registry history, and preserves `evalVerdict` vs. `admissionDecision` (`modelMismatchOverride: true`). Never modifies `frontierIds` or `bestCandidateId` |
| `status` | `--archive <DIR>` (optional `--include-internal-errors` / `--debug` (JSON: `includeInternalErrors`)) | Reads `state.json` (merging host ledger fields such as `budget.overage` and `verificationBudget` on v2 archives) and returns campaign progress, `stopReason`, `budgetExhaustedDimension` (when present), frontier, candidates (with `internalError` stripped by default), and optional `holdout` summary (`verificationEligibility`, `holdoutDatasetHash`, `holdoutProtocolHash`, resolved `holdout.reportPath`) |
| `report` | `--archive <DIR>` (optional `--out <FILE>`) | Renders `summary.md` from archive state (including `budgetExhaustedDimension`, `Paired Δ (vs Round Base)`, Holdout `Attempt`/`Eligibility`/multi-attempt/legacy `firstAttempt` notes, `Admission note:` lines when `nonBlockingEvalFailure` is true, and relative links rewritten against `--out`) |

When `DSH_RSI_CONTROLLER_SOCKET` is set in the environment, `dsh-orchestrator` automatically proxies agent-invoked actions over the controller socket.

## Campaign Config Schema (`version: 1`)

Unknown keys are rejected.

- `version`: `1` (required)
- `campaign`: ID string matching `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/` (required)
- `project`: optional project ID matching `/^[a-z0-9][a-z0-9._-]{0,31}$/` (no trailing `.`, no Windows reserved device stems; requires `dsh-replay >= 0.2.1` when set; omitted when unset to preserve pre-0.2.1 `configHash` and `--resume` compatibility)
- `autonomous`: optional boolean (excluded from `configHash`; allows `candidates` and `proposer` to be omitted for atomic `init / register / eval-step / query` lab campaigns; `init` enables this automatically)
- `tasks`: non-empty array of `{ id, sessionId, at | turn, spec, store?, maxSteps?, maxTreeSteps?, account?, targetMode?: "root" | "subagent" }`
- `repeats`: integer `1..20` (default `1`)
- `seedVariant`: optional replay variant object (`inject | prompt | system | patch | provider | model | reasoningEffort | maxSteps | maxTreeSteps | account`)
- `candidates`: optional static batch `[{ name, hypothesis?, parentId?, parentIds?, variant }]`
- `proposer`: optional `{ command, timeoutMs?, env?, config?, maxProposalsPerRound? }`
- `selectionPolicy`: `"best" | "pareto" | "latest_admitted" | "explore_ucb"` (default `"pareto"`)
- `baselineMode`: `"seed" | "parent"` (default `"seed"`)
- `admission`: `{ mode?: "pass" | "improve_or_maintain" | "pareto_non_dominated", requireAggregatePass?: boolean, minPassRate?, minStrictPassRate?, maxTreeSteps?, maxTreeOutputTokens?, maxRegressionRate?, maxStrictRegressionRate?, maxRegressions?, maxEvalErrors? (default 0), maxInconclusiveRate?, requireCompletePairs?, allowZeroPass? (default false), maxSeedPassRateDrop?, maxSeedTreeStepsRatio?, maxSeedTreeOutputTokensRatio? }`
  - Error integrity runs first: `errorCount > maxEvalErrors` returns `status: "error"` (retryable on `--resume`) even if `passRate` is `1.0`.
  - Zero-pass guard rejects `passRate <= 0` or `strictPassRate <= 0` unless `allowZeroPass: true`.
  - Paired regression gates (`maxRegressions`, `maxRegressionRate`, `maxStrictRegressionRate`) read `comparison.regression` (with `mcnemar` fallback when `regression` is absent).
  - Seed drift guards (`maxSeedPassRateDrop`, `maxSeedTreeStepsRatio`, `maxSeedTreeOutputTokensRatio`) compare against cached `seed.metrics` during search (never during partial `canary` or `validation`).
  - `requireAggregatePass: true` (or `mode: "pass"`) enforces `evalVerdict.status` (`fail -> rejected`, `inconclusive -> inconclusive`, `error -> error`). When `requireAggregatePass: false` under `improve_or_maintain` / `pareto_non_dominated`, every stage records explicit `evalVerdict` alongside `admissionDecision` (`aggregateGateEnforced: false`, `nonBlockingEvalFailure`, `bypassedEvalGates`, `advisoryGateWarning`) so advisory Eval failures are never hidden.
  - `extractCandidateMetrics` preserves task-level and unit-separated metrics (`singlePassRate`, `taskPassRate`, `taskStrictPassRate`, `taskWilson95Low`, `taskWilson95High`, `equalWeightedTaskPassRate`, `equalWeightedTaskPassRateSe`) alongside run-level rates.
- `aggregateConfig`: optional file path or inline `dsh-eval aggregate` config object
- `mutation`: optional structural trust region & eval freeze config (omitted from `configHash` when unset): `{ allowFields? | frozenFields?, maxChangedFiles?, maxChangedLines?, maxChangedChars?, maxTotalChars?, maxTotalLines?, maxSystemChars?, includeFiles?, extraFrozenFiles?, freezeEvalSpecs?: boolean (default true) }`. `allowFields` and `frozenFields` are mutually exclusive.
  - Every candidate (and `seed`) is materialized into an immutable snapshot under `candidates/<id>/harness/` (or `public/candidates/<id>/harness/` in v2 lab archives). Replay executes against the snapshot path.
  - `verifyHarnessSnapshot(candidate)` re-verifies `manifest.json`, inline `.md` files, every file's `sha256` (with path-traversal protection), `filesHash`, and `manifestHash` before parent inheritance, immediately before **and** after every task Replay call, on `--resume`, and during `validation`/`holdout`. Any mismatch or missing manifest logs `harness_snapshot_violation` and fails closed with `HARNESS_SNAPSHOT_TAMPERED` (`status: "error"`, `stopReason: "harness_tampered"`) — never falling back to live workspace paths.
  - When a candidate delta omits `patch` and `includeFiles` is empty, it inherits its parent's verified frozen `harness/files/` directly (immune to later edits on disk).
  - Mutation budgets diff immutable parent vs. candidate snapshots (so rewriting a plugin behind an unchanged YAML patch still counts toward `changedFiles`/`changedLines`/`changedChars`).
  - `selectBestCandidate` breaks exact quality/cost rank ties in favor of lower `complexity.totalChars` then `complexity.totalLines` (Occam tie-breaker).
  - When `freezeEvalSpecs` is enabled, `state.evalFreeze` persistently hashes search/validation specs, `aggregateConfig` files, `command` overlays, `command`/`external` scripts and transitive JS/YAML/JSON deps, plus `extraFrozenFiles`. Active `holdout` specs are frozen in-memory per session.
- `preflight`: optional L0 deterministic pre-gate (0 LLM tokens; omitted from `configHash` when unset): `{ failFast?: boolean (default true), checks: [{ name, command, cwd?, timeoutMs? (1..3600000, default 60000), env?, when?: "always" | "has_patch" (default "always"), format?: "exit_code" | "json" (default "exit_code") }] }` (1–32 checks).
- `canary`: optional L1 small-sample fast-fail stage (omitted from `configHash` when unset): `{ tasks?: string[], repeats?: 1..repeats (default 1), admission?, aggregateConfig? }`.
- `validation`: optional validation stage (omitted from `configHash` when unset): `{ tasks, repeats?: 1..20 (default campaign repeats), baselineMode?: "seed" | "parent" (default "seed"), admission?, aggregateConfig?, requireProjectScope?: boolean }`. Disjoint from Search tasks; exposes strictly sanitized aggregate numbers only (and strips `evalVerdict.explain` from `public/`). Both Mode A (`run`) and Mode B (`eval-step`) share host `quota-registry.json` (`quotaScope: "project_dataset"` with `crossCampaignProtected: true` when `project` is set, otherwise `"campaign_local"`; `requireProjectScope: true` fails validation if `project` is omitted).
- `holdout`: optional post-search independent verification config (inline object or external YAML/JSON path; excluded from `configHash` alongside `budget`): `{ version?: 1, project?, tasks, repeats?: 1..20 (default 1), admission?, aggregateConfig? }`.
- `verificationPlan`: optional pre-registered Holdout verification plan (excluded from `configHash`): `{ targetRule?: "best_admitted" | "explicit_candidate" (default "best_admitted"), candidateId?, holdoutDatasetHash?, repeats?: 1..20, maxPlannedChecks?: 1..100 (default 1), requireSearchAdmitted?, requireValidationAdmitted? }`. Used to classify each Holdout attempt into `verificationEligibility` (`pre_registered_confirmatory`, `pre_registered_planned_check`, `unregistered_first_check`, `exploratory_unscreened`, `exploratory_reuse`, `unknown_prior_history`).
- `pricing`: optional per-1M-token rate table `{ "<model>" | "*": { input_miss, input_hit?, cache_write?, output, reasoning? } }` (excluded from `configHash`)
- `workspace`: optional `{ mode?: "persistent" | "ephemeral" | "inherit", dir?, inheritFrom? }` (excluded from `configHash`)
- `sandbox`: optional `{ mode?: "auto" | "bwrap" | "container" | "unsafe_local", requireIsolation?: boolean, quotaRegistryPath?, containerImage? }` (excluded from `configHash`)
- `reports`: `{ enabled?: boolean, formats?: ("html" | "md")[] }` (default `{ enabled: true, formats: ["html", "md"] }`)
- `budget`: `{ maxRounds?, maxCandidates?, maxReplayCalls?, maxConsecutiveErrors?, maxCostUsd?, maxTotalTokens?, maxValidationCalls? (default 5), verification?: { mode?: "within_total" | "additional", maxHoldoutAttempts?, maxReplayCalls?, maxTotalTokens?, maxCostUsd? }, untrackedSources? }` (`mode: "additional"` requires explicit `maxReplayCalls`; Holdout totals are tracked separately in host-only `verificationBudget`, and `mode: "additional"` does not settle into Search `cost.buckets` / `budget.overage` / `public/state.json`. Note: `budget.verification.{maxTotalTokens,maxCostUsd}` are enforced on Mode B v2 ledgers only).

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

- Context JSON is written atomically to `preflight-input.json` and passed via `DSH_RSI_PREFLIGHT_INPUT` (stdin is closed to avoid `EPIPE` on large prompts).
- Convenience env vars set per check (overridable by `check.env`): `DSH_RSI_PREFLIGHT_INPUT`, `DSH_RSI_CAMPAIGN`, `DSH_RSI_CANDIDATE_ID`, `DSH_RSI_CHECK_NAME`, `DSH_RSI_CANDIDATE_DIR`, `DSH_RSI_BASE_DIR`, `DSH_RSI_ARCHIVE_DIR`, optional `DSH_RSI_PROJECT`, and optional `DSH_RSI_VARIANT_PATCH` (removed from child env when unset).
- **Fail vs. Error**:
  - `fail` (terminal candidate rejection, `stage: "preflight"`, `consecutiveErrors = 0`, 0 `replayCalls`): non-zero exit in `exit_code` mode, `status: "fail"` in `json` mode, or `timeoutMs` expiration.
  - `error` (operational failure, `consecutiveErrors += 1`; static candidates retry automatically on `--resume`): spawn failures (`ENOENT`/`EACCES`), signal kills (`status === null`), shell execution errors (`126`/`127` on POSIX, `9009` or `cmd.exe` not-recognized exit `1` on Windows), malformed JSON or invalid status in `json` mode, or non-zero exit with `status: "pass"`.
  - When `failFast: false`, `fail` dominates `error`. Optional `json` `metrics` retains finite primitive values only.

## External Proposer Contract

- **Stdin**: `{ schemaVersion: 1, producer, campaign, project?, round, maxProposals, config, parent, frontierIds, bestCandidateId, tasks, history, searchTaskSummaries }` (`searchTaskSummaries` provides per-task Search `status`, `passRate`, `score`, `failedEvaluators`, and `taskArtifactDir` for evaluated candidates; `holdout` and per-task `validation` details are never included)
- **Stdout**: `{ proposals: [{ name, hypothesis?, variant }], stop?: boolean, reason?: string }`
- Candidate names cannot be `"baseline"` or `"seed"`. `prompt` and `inject` are mutually exclusive.

## Archive Layout

`dsh-orchestrator run` writes the compatible v1 layout (`state.json`, `events.jsonl`, `summary.md`, `candidates/<id>/...`, `rounds/<round>/...`, `holdout/<id>/...`).

`dsh-orchestrator init` initializes the dual-view append-only `archiveVersion: 2` layout (`DESIGN.md`) while keeping top-level `state.json`, `events.jsonl`, and `summary.md` synced for host `status`, `report`, and `verify`:

```text
<archive>/
  state.json                    # Host state (includes evalFreeze, reservedTasks, holdout)
  events.jsonl
  summary.md
  research-workspace/           # Git workspace when workspace.mode is persistent or inherit
  wt/<expId>-<hash>/
  vault/                        # Mode 0700 (Controller & Trusted Evaluator only)
    ledger.json
    eval-freeze.json
    experiments/<expId>/
    runs/<runId>/
  public/                       # Read-only projection for Research Agent
    state.json                  # Sanitized public state (zero Holdout, sanitized Validation only)
    candidates/<id>/
      candidate.json
      harness/
      preflight.json
    experiments/<expId>/
      experiment.json
      eval-aggregate.json       # Search split only
    runs/<runId>/               # Search split only
      run.json
      eval.json
      trace.diagnostic.json
      blobs/<sha256>.txt
```

## Balanced Scheduling, Crash Recovery, Capabilities & Evidence Binding (v1 additive)

- **Balanced execution order (`orderPolicy`, `orderSeed`)**: Optional top-level campaign fields (`ORDER_POLICIES`: `"fixed" | "balanced_block"`, excluded from legacy `configHash`; `orderPolicy` enters `baseContextHash` only when `"balanced_block"`). Forwarded to `replay` with deterministic per-task `orderSeed` across Mode A, Mode B `eval-step`, and `verify`; task-level `scheduling` provenance is stored on `experiment.json` (omitted from `validation` public projections).
- **Crash recovery & host-only `reconcile` (`reconcile.mjs`)**: Ledger tracks monotonic `commitSeq` (projected as `sourceCommitSeq` on `public/state.json` and `state.json`), `settledAttemptIds`, and `reconciliationHistory`. Reservations transition `reserved` → `dispatched` (persisted before first `replay` call) → `receipt_recorded` (`vault/receipts/<attemptId>.json`, `0600`) → `settled`. Host-only `reconcile --archive <DIR> [--reservation-id <ID>] [--resolution auto|release_unstarted|accept_unknown|replay_receipt] [--note <TEXT>] [--rebuild-projections] [--dry-run]` (blocked on agent RPC channel) auto-releases dead `reserved` holds without refunding validation quota, keeps dead `dispatched` holds in `pending_reconciliation` (`reserved.pendingReconciliationCount`) until host calls `accept_unknown` (which marks `tokenAccountingComplete: false` and appends `"reconciled_unknown_usage"` to `cost.untrackedSources`), replays persisted receipts idempotently, skips live PID/remote-host owners, guards against `STALE_RESERVATION_OWNER`, and rebuilds `public/state.json`, `state.json`, and `summary.md` from `vault/ledger.json`. `--resume` runs `reconcile` with `resolution: "auto"`.
- **Four-role capabilities & `evidenceBinding` (`capabilities.mjs`)**: `roleCapabilities` assesses `research_agent`, `controller`, `candidate_sandbox`, and `evaluator` across 6 domains (`workspace_isolation`, `holdout_isolation`, `session_store_isolation`, `network_egress_control`, `credential_isolation`, `accounting_completeness`), surfacing `unverifiedGaps` and `digest` in `public/state.json`, `query --view overview`, and `summary.md` (`## Runtime Capabilities & Isolation Gaps`). Optional `sandbox.requiredCapabilities` (excluded from `configHash`) fails closed pre-exec with `CAPABILITY_REQUIRED` across `init`, `agent-exec`, `eval-step`, and `verify`. `evidenceBinding` attaches manifest hashes, `baseContextHash`, `executionMode`, `split`, `roleCapabilitiesDigest`, `accountingComplete`, and `knownLimitations` to experiments (sanitized in `public/`), candidate summaries, and vault/host `verification.json` (which retains `holdoutDatasetHash` outside `public/`).
