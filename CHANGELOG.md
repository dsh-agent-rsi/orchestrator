# Changelog

All notable changes to `@dsh-agent-rsi/orchestrator` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- `diff-candidates` comparison-scope separation (`DIFF_SCOPES`: `"both" | "contemporaneous" | "historical"`, CLI `--scope` and `--experiment-id`): emits strict same-`experimentId` / distinct-`armRole` `contemporaneousPaired` evidence (zero historical fallback, `no_shared_experiment` and `multiple_distinct_contexts` guards, repeat alignment, unrounded `rawPassRate` deltas) alongside explicit cross-experiment `historicalPooled` (`sourceExperimentIdsA/B`, `contextHashesA/B`, `mixedContexts`, `sampleImbalance`). Legacy `pairedOutcomes` is retained and labeled `legacySemantics: "pooled_public_runs_v04"` (`preferField: "contemporaneousPaired"`).
- Single-arm vs. pairwise status persistence on `runRecord` (`singleStatus`, `singleScore`, `admissionStatus`, optional `pairwiseStatus`/`opponentBaselineId`, `singleFailedEvaluators`, optional `pairwiseFailedEvaluators`) and enriched `tasks_matrix` cells (`inconclusiveRuns`, `decisiveRuns`, `singlePassRuns`, `singleFailRuns`, `singleDecisiveRuns`, `singlePassRate`, `pairwiseRejectedRuns`, `experimentIds`).
- Shared Mode A / Mode B quota and Holdout lifecycle module (`quota.mjs`): `QUOTA_SCOPES` (`"project_dataset" | "campaign_local"`), `crossCampaignProtected`, `validation.requireProjectScope` (fail closed when `project` is omitted), `computeHoldoutDatasetHash` (distinct from `holdoutProtocolHash` / legacy `holdoutHash` alias), `VERIFICATION_ELIGIBILITIES`, `VERIFICATION_BUDGET_MODES` (`"within_total" | "additional"`), `VERIFICATION_TARGET_RULES`, top-level `verificationPlan` (excluded from `configHash`), and CLI `--retry-attempt` / `--quota-registry` on `verify`.
- Host-only append-only Holdout attempt history (`vault/holdout/attempts/<attemptId>/` and `holdout/attempts/<attemptId>/` with `0700` permissions and `holdout/attempts/index.json` with `0600`; never projected into `public/`), `firstAttempt` (flagging pre-v0.5 archives with `unknownLegacyArchive: true`), `latestAttempt`, `datasetAttemptsInRegistry` tracking across candidate switches and copied archives, and pre-execution `candidateEligibility` snapshots.
- Explicit `evalVerdict` vs. `admissionDecision` separation across Canary, Search, Validation (sanitized without `explain` in `public/`), and Holdout (`modelMismatchOverride: true` when model consistency overrides admission), plus task-level and single-arm metrics in `extractCandidateMetrics` and `Admission note:` lines in `summary.md` when `requireAggregatePass: false` bypasses required Eval gate(s).
- `readHostLedgerStatusFields` exported from `ledger.mjs` / `index.mjs` and merged into host `status` CLI responses; `ensureBudgetOverageFields` applied in `query --view overview|budget` so legacy archives report `overage.replayCalls` and `overage.candidates` honestly.
- Balanced-block scheduling passthrough (`ORDER_POLICIES`: `"fixed" | "balanced_block"`, optional `orderPolicy`/`orderSeed` excluded from legacy `configHash`; `orderPolicy` enters `baseContextHash` only when `"balanced_block"`), forwarding per-task `orderSeed` across Mode A, Mode B `eval-step`, and `verify`, and recording task-level `scheduling` provenance (omitted from `validation` public projections).
- Crash recovery, idempotent receipt settlement, and projection rebuild (`reconcile.mjs`, host-only `reconcile` action — never in `AGENT_ALLOWED_ACTIONS`): monotonic `commitSeq` / `sourceCommitSeq`, `settledAttemptIds`, `reconciliationHistory`, reservation lifecycle (`reserved` → `dispatched` → `receipt_recorded` → `settled` / `released_unstarted` / `pending_reconciliation` / `reconciled_unknown_usage`), `vault/receipts/<attemptId>.json` (`0600`), live-owner PID/host guard, `STALE_RESERVATION_OWNER` guard, auto-reconcile on `--resume`, `reserved.pendingReconciliationCount`, conservative `accept_unknown` tainting `tokenAccountingComplete = false` and `cost.untrackedSources` (`"reconciled_unknown_usage"`), and `reconcile --rebuild-projections` restoring `public/state.json`, `state.json`, and `summary.md`.
- Four-role runtime capabilities matrix and evidence binding (`capabilities.mjs`, `CAPABILITY_ROLES`, `CAPABILITY_DOMAINS`, `CAPABILITY_STATUSES`, optional `sandbox.requiredCapabilities` excluded from `configHash`): strict pre-exec `CAPABILITY_REQUIRED` rejection before spending budget across `init`, `agent-exec`, `eval-step`, and `verify`; exploratory `unverifiedGaps` surfaced in `public/state.json`, `query --view overview`, and `summary.md` (`## Runtime Capabilities & Isolation Gaps`); and `evidenceBinding` attached to experiments (sanitized in `public/`), candidate summaries, and vault/host `verification.json` (retaining `holdoutDatasetHash` strictly outside `public/`).

### Changed
- Mode A `runCampaign` now initializes and enforces the shared validation quota via `quota.mjs` (setting `status: "inconclusive"`, `validation.status: "quota_exceeded"` with `0` validation Replay calls when exhausted) and checks `maxReplayCalls` / `budget.verification` before executing Holdout (`runTaskEvaluation` accepts `chargeBudget` so `mode: "additional"` never inflates Search `budgetUsed.replayCalls`).
- Both Mode B `verifyLedgerHoldout` and Mode A `verifyHoldout` now enforce Holdout budget pre-execution (`BUDGET_INSUFFICIENT`) using atomic 2-phase `Reserve -> Settle` while keeping the canonical 4-bucket `cost.buckets` schema unchanged (tracking Holdout-specific totals in host-only `verificationBudget`).

### Fixed
- Eliminated cross-experiment Seed contamination in `diff-candidates` default paired comparison output.
- Fixed anonymous-project validation quota campaigns silently appearing cross-campaign protected (`quotaScope: "campaign_local"`, `crossCampaignProtected: false`).
- Isolated `orchestrator.test.mjs` `DSH_RSI_QUOTA_REGISTRY` to a per-process temp directory so tests never pollute or collide with host `~/.dsh/rsi-quota-registry.json`.

## [0.4.1] - 2026-12-24

### Added
- `budgetExhaustedDimension` (`BUDGET_EXHAUSTED_DIMENSIONS`: `"maxCandidates"` | `"maxReplayCalls"`) persisted on `state.json`, emitted in `campaign_finished` events, returned by `run` and `status`, rendered in `summary.md` when `stopReason === "budget_exhausted"`, and cleared to `null` on `--resume`.
- Per-round `pairedBaselineMetrics` and `pairedDelta` (`computePairedDelta`, `summarizeSeedBaselines` exported from `index.mjs` / `archive.mjs`): recorded on full L2 Search evaluations (and exposed in `proposer-input.json` Search summaries) plus sanitized 7-field `pairedBaselineMetrics` / `pairedDelta` inside `record.validation` (no task IDs, sessionIds, or evaluator explain text).
- `summary.md` leaderboard column `Paired Δ (vs Round Base)` and a cumulative multi-round paired seed baseline summary note alongside the canonical first-valid `seed` row.
- `resolveHoldoutForArchive` helper exported from `archive.mjs` and `index.mjs`.

### Fixed
- Fixed relocated archive `holdout.reportPath`: v1 (`loop.mjs`) and v2 (`ledger.mjs`) archives now persist portable archive-relative POSIX paths (`holdout/<candidateId>/verification.json`) on disk while `run`, `verify` (and `--out`), and `status` resolve `holdout.reportPath` against the current archive directory (also rebasing stale POSIX/Windows/external legacy absolute paths and confining relative traversal).
- Fixed `dsh-orchestrator report --archive <DIR> --out <FILE>` emitting broken report links when `--out` lives outside the archive root: `renderArchiveSummaryMd(state, { archiveDir, outPath })` now normalizes and rewrites `## Reports` links relative to `dirname(outPath)` (including rebasing stale Windows/POSIX `/candidates/` paths and encoding spaces/parentheses).

## [0.4.0] - 2026-12-24

### Added
- Dual-view append-only `archiveVersion: 2` ledger (`ledger.mjs`, separating private `vault/` state from read-only `public/` projections) and formal `DESIGN.md` charter.
- Atomic programmable lab API (`init`, `register`, `eval-step`, `query`, `diff-candidates`, `serve` JSON v1 RPC, `agent-exec`, `export`) supporting multi-parent `parentIds`, A/A calibration (`--calibration`), incremental `mergePriorRuns`, and 4-tier `comparability` (`canonical_full`, `subset_paired`, `insufficient_evidence`, `incomparable`).
- Persistent, `inherit`, and `ephemeral` Git `research-workspace` lineage modes for cross-session and cross-task research accumulation.
- Four-role Linux `bwrap` sandbox (`sandbox.mjs`) with fail-closed `sandbox.requireIsolation` (`--require-isolation`, `ISOLATION_REQUIRED`) and dataset-bound non-resettable `validation` quota registry.
- Two-phase `Reserve -> Settle` budget ledger with peak-aware token/USD reservations, live between-task cap halting, `budget.overage`, `budget.guarantee` (tracking `tokenAccountingComplete` independently of pricing), and 4-bucket honest cost accounting.
- Observed runtime model consistency (`MODEL_CONSISTENCY_STATUSES`, `evaluateBatchModelConsistency`, `canonicalObservedModel`/`Provider` locking) enforced across Search, Validation, and Holdout.
- Unified v2 `verifyLedgerHoldout` enforcing `requireIsolation`, automatic `sessionHoldoutFreeze`, model consistency, and vault-only cost settlement.
- Search-only `searchTaskSummaries` in Mode A `proposer-input.json`.

### Changed
- Aligned bilingual `README` and `PROTOCOL` documentation with AI-first Mode A / Mode B architecture and corrected `verify --holdout` CLI flag documentation.

### Fixed
- Failed closed with `ISOLATION_REQUIRED` for non-`bwrap` backends when `sandbox.requireIsolation=true` (covering unimplemented `container` image wrappers and `init --resume`) and rejected unsupported `container` execution under `useSandbox=true`.
- Propagated locked `canonicalObservedModel`/`Provider` into `evaluateBatchModelConsistency`, excluded `incomparable` experiments from `mergePriorRuns`, and rejected `validation` on `crossArmModelDrift` (matching Holdout).
- Moved `aggregate` calls inside the inner `try/catch` and reused shared arm/judge cost-settlement helpers so `aggregate` failures and outer fallback catches settle full USD, buckets, peaks, and overage metadata.
- Refreshed live `vault/ledger.json` settled and active-reservation totals between tasks to avoid stale baselines across concurrent host `eval-step` processes.
- Made `v0.4` tests hermetic for standalone CI and `prepublishOnly`.

## [0.3.2] - 2026-12-23

### Fixed
- Rejected mixing `at` and `turn` checkpoint styles on the same `(project, store, sessionId)` across search `tasks`, `validation.tasks`, and `holdout.tasks` (including standalone `verify` via `state.reservedTasks`), closing the `turn: 1` vs `at: 6` cross-split alias gap with zero extra subprocess overhead (`config.mjs`).
- Added per-task pre- and post-Replay `checkHarnessSnapshot` verification for both baseline and candidate inside `runTaskEvaluation` (covering canary, full L2, validation, and holdout), halting immediately with `harness_tampered` if a snapshot is modified between tasks (`loop.mjs`).
- Stripped archive-internal `internalError` from `run` and `status` CLI JSON responses by default so direct CLI callers cannot observe private validation `sessionId`s, exposing it only with explicit `--include-internal-errors` / `--debug` (`includeInternalErrors: true`) (`cli.mjs`).

## [0.3.1] - 2026-12-23

### Fixed
- Added `holdoutHash` (`computeHoldoutHash`) covering holdout tasks/checkpoints, eval spec & dependency file hashes, aggregate/admission config, repeats, and candidate/seed `manifestHash`. On `--resume`, cached `state.holdout` results are reused only when `holdoutHash` matches and status is neither `error` nor `unverified`; when holdout changes with insufficient remaining `replayCalls` budget, `state.holdout` is overwritten with `status: "unverified"` (`holdout_unverified` event) instead of keeping a stale `admitted` verdict (`harness.mjs`, `loop.mjs`).
- Separated persistent `state.evalFreeze` (search/validation specs only, allowing operators to swap holdout specs legitimately before `--resume`) from an in-memory session holdout freeze so mid-run holdout tampering by a proposer still halts immediately with `eval_tampered`.
- Added `verifyHarnessSnapshot(candidate)` enforcing `manifest.json`, inline `.md` content, file-level `sha256` (with path-traversal checks), `filesHash`, and `manifestHash` before parent inheritance, before Replay execution, on `--resume`, after preflight, and during `validation`/`holdout` verification. Removed the silent fallback in `resolveExecVariant`; tampering logs `harness_snapshot_violation` and fails closed with `HARNESS_SNAPSHOT_TAMPERED` (`status: "error"`, `stopReason: "harness_tampered"`).
- Sanitized operational exceptions thrown during the `validation` stage so raw `err.message` (which may contain private validation `sessionId`s) is preserved only in archive-internal `candidate.internalError`, while `candidate.reason` and `proposer-input.json` always expose `"Validation infrastructure error."` (with defense-in-depth masking in `summarizeCandidatesForProposer`).
- Enforced cross-split task identity isolation (`(project, store, sessionId, at|turn)`) across search `tasks`, `validation.tasks`, and `holdout.tasks` so renaming a task ID cannot leak the same session checkpoint across splits (`config.mjs`).

### Added
- Documented a recommended strict autonomous RSI configuration template in `PROTOCOL.md` and `PROTOCOL.zh-CN.md`.

## [0.3.0] - 2026-12-23

### Added
- Immutable per-candidate harness snapshots (`candidates/<id>/harness/` with `manifest.json`, inline `.md` files, and `files/` recursively copying Cordis patch files plus transitively referenced `.yml`/`.yaml`/`.json`/`.mjs`/`.js`/`.cjs` plugins/configs and `includeFiles`), inheriting parent snapshots when `variantDelta.patch` is omitted and adding Occam `complexity` (`totalChars`, `totalLines`) tie-breaking in `selectBestCandidate` (`harness.mjs`, `archive.mjs`, `loop.mjs`).
- Structural `mutation` trust region (`allowFields` / `frozenFields`, `maxChangedFiles`, `maxChangedLines`, `maxChangedChars`, `maxTotalChars`, `maxTotalLines`, `maxSystemChars`, `includeFiles`, `extraFrozenFiles`, `freezeEvalSpecs`) comparing immutable parent/candidate snapshots so rewriting plugins behind an unchanged YAML patch still trips the mutation budget (`stage: "mutation"`, 0 replay calls).
- Deep `freezeEvalSpecs` anti-tampering manifest (`state.evalFreeze`) hashing search/validation/holdout specs, `aggregateConfig` files, `command` overlays, `command`/`external` scripts with transitive JS/YAML/JSON deps, and `extraFrozenFiles`, halting immediately with `eval_freeze_violation`, `status: "error"`, and `stopReason: "eval_tampered"` on modification or deletion.
- Extended `admitCandidate` evaluation integrity, paired regression, zero-pass, and cached seed-drift gates (`maxEvalErrors` default `0`, `allowZeroPass` default `false`, `requireCompletePairs`, `maxInconclusiveRate`, `minStrictPassRate`, `maxRegressions`, `maxRegressionRate`, `maxStrictRegressionRate`, `maxSeedPassRateDrop`, `maxSeedTreeStepsRatio`, `maxSeedTreeOutputTokensRatio`) with `errorCount` checked before pass-rate/mode verdicts so operational errors never masquerade as admissions.
- Optional in-loop `validation` stage (`stage: "validation"`) running after L2 `admitted` and feeding strictly sanitized aggregate metrics (no task IDs, session IDs, or raw `explain` text) into `proposer-input.json`.
- Post-search independent `holdout` verification (inline or external YAML/JSON path, excluded from `configHash` alongside `budget`, reserving `holdout.tasks.length` from `budget.maxReplayCalls`) paired against a **Fresh Seed** baseline in Phase 3 (idempotent on `--resume` for the same non-error candidate) and via the new standalone `dsh-orchestrator verify` CLI action, recording `holdout/<id>/verification.json`, `state.holdout`, `status` output, and `## Holdout Verification` in `summary.md` without modifying `frontierIds` or `bestCandidateId`.

### Fixed
- Preserved same-drive directory layout in `computeCommonAncestor` when `mutation.includeFiles` contains a path on a different Windows drive, and removed `configPath` from `validateHoldout` return objects so `loadHoldoutConfig(config.holdout)` is idempotent.

## [0.2.2] - 2026-12-23

### Added
- L0 deterministic `preflight` pre-gate in `campaign.yaml` (`failFast`, `checks[]` with `when: "always" | "has_patch"`, `format: "exit_code" | "json"`, `cwd`, `timeoutMs`, `env`), passing context atomically via `candidates/<id>/preflight-input.json` and `DSH_RSI_PREFLIGHT_INPUT` (zero stdin `EPIPE` risk, zero LLM replay calls on failure), classifying timeouts and non-zero exits as candidate `fail` while mapping spawn failures, signal kills, shell `126`/`127`/`9009`, and malformed JSON to operational `error`.
- L1 small-sample `canary` fast-fail stage in `campaign.yaml` (`tasks`, `repeats`, independent `admission` defaults, optional `aggregateConfig`), rejecting decisively regressing candidates before full L2 execution while promoting `admitted` and `inconclusive` candidates, reusing L1 task results and worktrees in L2 when `canary.repeats === repeats` (zero duplicate replays), and keeping `seed.metrics` strictly isolated from partial canary baselines.
- Enriched `proposer-input.json` history, `events.jsonl` (`preflight_completed`, `canary_completed`), `validate` output, and `summary.md` (`Stage` column when tiered gating is active), while preserving bit-identical `configHash` and legacy archive structure (aside from the `consecutiveErrors` accounting fix below) when `preflight` and `canary` are omitted.

### Fixed
- Aligned `consecutiveErrors` accounting across all evaluation stages so an L2 `admission.status === "error"` verdict increments `consecutiveErrors` instead of resetting it to `0`.

## [0.2.1] - 2026-12-23

### Added
- Optional top-level `project` field in `campaign.yaml` (strict lowercase 32-char Windows-safe ID validation), propagated conditionally to `dsh-replay compare`, `state.json`, `proposer-input.json`, and `summary.md` (omitted when unset to preserve pre-0.2.1 `configHash` and `--resume` compatibility).
- Batch project discovery via `dsh-orchestrator discover --project <NAME>` (calling `dsh-replay list --project` strictly over JSON v1), isolating per-recording inspect failures, deduplicating task IDs case-insensitively with deterministic session-hash suffixes, surfacing `corruptFiles` warnings, and emitting `recommendedTasks[]`.

### Fixed
- Placed per-task replay checkouts under a short deterministic `<archiveDir>/wt/<12hex>` directory (`taskWorktreesDir()`) instead of deeply nested `candidates/<id>/tasks/<taskId>/worktrees` paths to prevent Windows `MAX_PATH` failures on deep archive directories. Resuming a v0.2.0 archive leaves any prior `candidates/<id>/tasks/<taskId>/worktrees/` directories untouched on disk.

## [0.2.0] - 2026-12-22

### Added
- Adaptive light/dark SVG cover banners (`assets/banner-light.svg`, `assets/banner-dark.svg`) and aligned README navigation and Shields.io status badges, bundled in npm tarballs.

### Fixed
- Changed `discover` default root checkpoint recommendation from `last_end` (which can inherit completed subagent/tool outputs and produce false wins) to `strategy: "auto"` (`before_delegation` → `task_start` → `last_end`), added `--strategy auto|before_delegation|task_start|before_failure|last_end`, exposed `root.selectedStrategy` and `root.candidates` (`task_start`, `before_delegation`, `before_failure`, `last_end`), and warned when `last_end` is at final completion.
- Added Windows `.cmd`/`.bat` shim resolution (`parseWin32Shim`, `buildWin32CmdInvocation`, `resolveWin32Command`) in `tools.mjs` (used for `dsh-replay`, `dsh-eval`, `dsh-reader`, and array-form `proposer` commands) and E2E `dsh` detection in `orchestrator.test.mjs`.

## [0.1.2] - 2026-12-22

### Fixed
- Added `npm ci` to the `publish-npm` job in `.github/workflows/release.yml` so `prepublishOnly` (`npm test`) has `yaml` installed before `npm publish --provenance` runs.

## [0.1.1] - 2026-12-22

### Changed
- Excluded `budget` from `configHash` so campaigns can increase `maxRounds`, `maxCandidates`, or `maxReplayCalls` and resume cleanly with `--resume` without hitting a `configHash mismatch`.
- Updated `compareParetoPair()` to skip dimensions that are `null` on both candidates (e.g., `score` on pass/fail-only specs) while keeping one-sided `null` values and all-`null` pairs strictly `incomparable`.

### Added
- Expanded real `@dsh-agent-rsi/eval` integration test coverage to verify treatment rejection through `aggregate` alongside admission and `baselineMode: "parent"` inheritance.
- First release published via GitHub Actions OIDC Trusted Publishing with npm provenance.

## [0.1.0] - 2026-12-22

### Added
- Initial release of `@dsh-agent-rsi/orchestrator` (`dsh-orchestrator` / `dsh-rsi-orchestrator` CLI and ESM library), speaking strictly JSON v1 to `dsh-replay`, `dsh-eval`, and `dsh-reader` with zero private sibling imports and a single runtime dependency (`yaml`).
- Declarative `version: 1` YAML/JSON campaign configuration validation (`validate`) rejecting unknown keys, reserved candidate names (`baseline`, `seed`), forward/unknown static `parentId` references, and computing a deterministic SHA-256 `configHash`.
- Multi-agent target discovery (`discover`) joining `dsh-replay inspect --tree` with `record` `subagentCheckpoints`, surfacing replayable isolated subagent `step/start (step 1)` targets plus `accountingComplete` (`null` when unknown) and `concurrentWriters` warnings.
- Atomic filesystem archive (`state.json`, append-only `events.jsonl`, `candidates/<id>/candidate.json`, per-task `replay-compare.json` / `eval-compare.json`, `eval-aggregate.json`, per-round proposer logs, `reports/*.html|md`, and `summary.md`) with `--resume` retry for errored candidates and `consecutiveErrors` reset.
- Evolutionary campaign loop (`run`) supporting static candidate batches, iterative external `proposer` loops, `effectiveVariant` inheritance with `variantDelta` tracking, isolated Reader `reportError` handling, configurable `--replay-timeout-ms` / `--eval-timeout-ms`, and budget caps (`maxRounds`, `maxCandidates`, `maxReplayCalls`, `maxConsecutiveErrors`).
- Strict null-preserving Pareto frontier (never falling back from `null` or partial `missing > 0` tree metrics to root-only cost), admission gates (`pass`, `improve_or_maintain`, `pareto_non_dominated` with optional `minPassRate` / `maxTreeSteps` / `maxTreeOutputTokens`), and parent selection policies (`best`, `pareto`, `latest_admitted`, `explore_ucb`).
- CLI subcommands (`validate`, `discover`, `run`, `status`, `report`, `--json`, `--version`, `--help`) with per-action allowed-key validation and automated CI/release workflows (`ci.yml`, `release.yml`).
