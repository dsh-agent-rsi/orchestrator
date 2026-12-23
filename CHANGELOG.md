# Changelog

All notable changes to `@dsh-agent-rsi/orchestrator` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
