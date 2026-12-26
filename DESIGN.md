# DSH Agent RSI · v0.4 Architecture & Protocol Specification

- **Status**: Accepted (`v0.4` Programmable Agent RSI Lab Environment)
- **Scope**: `@dsh-agent-rsi/orchestrator` · `@dsh-agent-rsi/eval` · `@dsh-agent-rsi/replay` · `@dsh-agent-rsi/reader` · `dsh-agent-rsi/demo`
- **Runtime Constraints**: Node.js `>= 22` (ESM), Git, strict one-way dependency DAG, JSON v1 stdin/stdout protocol compatibility

---

## 1. Motivation & Three Charter Principles

### 1.1 Structural Bottlenecks Addressed in `v0.4`

`v0.3.x` established deterministic execution and statistical evaluation primitives: Git worktree snapshots and multi-agent tree attribution (`replay`), immutable harness snapshots and tamper checks (`orchestrator/harness.mjs`), exact `BigInt` one-sided McNemar tests (`eval/stats.mjs`), and Fresh-Seed Holdout verification (`orchestrator/loop.mjs`).

To support frontier coding and research models acting as autonomous Agent RSI researchers rather than passive single-step prompt proposers, `v0.4` resolves five architectural bottlenecks:

1. **Inverted Control & Over-Compressed Feedback**: `runCampaign` previously owned parent selection, sampling schedule, and stopping rules, feeding proposers scalar summaries instead of per-task evidence and atomic experimental control.
2. **Diagnostic Trace Truncation**: `replay` previously projected only tool names and boolean failure flags, stripping tool call arguments and structured error payloads needed for root-cause diagnosis.
3. **Overwrite-Oriented Archive Layout**: Fixed `candidates/<id>/tasks/<taskId>/` paths and duplicate-`taskId` rejection prevented multi-batch adaptive sampling, A/A noise calibration, and subset ablations on the same candidate.
4. **Same-UID Privilege Leakage**: Running the Research Agent, untrusted candidate Cordis patches/tools, and `command` evaluators in the same filesystem view risked accidental or malicious reads of hidden answers, Validation tasks, or Holdout specs without mutating SHA-256 hashes.
5. **Subset Incomparability & Unaccounted Research Cost**: Arbitrary task subsets cannot be ranked directly against canonical full-split pass rates, and omitting the Research Agent's own reasoning cost overstates search efficiency.

### 1.2 Architectural Positioning & Charter

`v0.4` defines DSH Agent RSI as a **Programmable Agent RSI Lab Environment** governed by three permanent charter principles:

1. **Maximize research freedom**: Infrastructure does not hardcode complex evolutionary search algorithms, reflection templates, or research-note directory layouts. Frontier models are free to write custom optimizers, ablation scripts, SQLite indices, and multi-parent synthesis workflows.
2. **Maximize experimental observability**: Within the authorized `search` split, agents can inspect graded, secret-redacted diagnostic traces, tool inputs/outputs, candidate snapshot diffs, and per-task evaluator failure indices on demand.
3. **Preserve the independence of evidence**: Exploration policy (AI-controlled) is strictly separated from evidence policy (infrastructure-controlled) through OS isolation boundaries, dataset-bound Validation quotas, explicit `evaluationContext` comparability tags, and host-only Fresh-Seed Holdout verification.

---

## 2. Four-Role Privilege & Sandbox Topology (`P0.6`)

```text
Host / CI Operator
  │  (privileged CLI: init, run, verify, export, serve, agent-exec)
  ▼
② Experiment Controller (dsh-orchestrator)
  ├──► ① Research Agent Sandbox (RW: research-workspace/, RO: archive/public/, IPC: allowlisted socket)
  ├──► ③ Candidate Execution Sandbox (dsh-replay: RW: single run worktree, RO: frozen harness/, masked vault & answers)
  └──► ④ Trusted Evaluator (dsh-eval: isolated/bwrap command execution without vault or secret env leakage)
```

### 2.1 Filesystem & Capability Matrix

| Role | Component | Read-Write | Read-Only | Physically Masked / Prohibited |
| :--- | :--- | :--- | :--- | :--- |
| **① Research Agent** | External frontier model / `agent-exec` | `research-workspace/` | `archive/public/`, public Search task metadata | `archive/vault/`, `evaluators/`, `answers`, `$DSH_HOME`, Validation/Holdout specs, `init`/`verify` actions |
| **② Experiment Controller** | `dsh-orchestrator` | `archive/vault/`, `archive/public/`, host `quota-registry.json` | Frozen eval specs & candidate snapshots | Never executes untrusted candidate code in-process |
| **③ Candidate Sandbox** | `dsh-replay` child sandbox | Per-run branch worktree `wt/<expId>-<hash>/compare` (and `$DSH_HOME` session fork store) | Frozen `candidates/<id>/harness/` | `archive/vault/`, `archive/public/`, `research-workspace/`, `campaign.yaml`, `holdout.yaml`, `evalFreeze` specs/answers, `quota-registry.json` |
| **④ Trusted Evaluator** | `dsh-eval` | Isolated scratch evaluation worktree | Role ③ static outputs + frozen task spec | `command` evaluators run under `clean_env` or Linux `bwrap` (`--unshare-all --clearenv`) without host secrets or global Vault |

> **Boundary Note on Role ③ `$DSH_HOME`**: Under `P0` checkpoint-fork execution, Role ③ mounts `$DSH_HOME` so `dsh-replay` can materialize forked branch sessions (which carry task trajectories, not evaluation specs or answer keys). When evaluating untrusted structural Cordis plugins (`L3`), operators should point `DSH_HOME` to a Search-only store or use `P1` `Fresh Episode` store isolation so Validation/Holdout session logs are stored separately.

### 2.2 Split Visibility & Dataset-Bound Validation Quotas

| Split | Research Agent Visibility | Quota & Budget Binding | Purpose |
| :--- | :--- | :--- | :--- |
| **Search** | Full white-box (`run.json`, `eval.json`, `trace.diagnostic.json`, blobs, worktree diffs) | Governed by 2-phase `Reserve -> Settle` compute/USD budget | Diagnosis, A/A calibration, subset ablations, full-split promotion |
| **Validation** | Sanitized aggregates only (`passRate`, `strictPassRate`, `score`, resource means, regression rates, `evalVerdict` without `explain`; zero task IDs or error strings) | Shared Mode A/B scarce `maxValidationCalls` (default `5`) in host `quota-registry.json`: `quotaScope: "project_dataset"` (`crossCampaignProtected: true`) when `project` is set, or `"campaign_local"` unless `validation.requireProjectScope: true` | Guard against adaptive overfitting across rounds and (with `project`) across recreated campaigns |
| **Holdout** | Zero visibility during research (`verify` blocked on Agent RPC channel; omitted from `public/`; `verificationBudget` and `holdout/attempts/` are host-only) | Host-only post-research `dsh-orchestrator verify` against a Fresh Seed baseline with 2-phase `Reserve -> Settle` budget (`budget.verification.mode: "within_total" \| "additional"`), split `holdoutDatasetHash` vs. `holdoutProtocolHash`, append-only `attempts/` history, and `verificationEligibility` classification | Independent final scientific confirmation without selective rerun hiding |

### 2.3 Pluggable Sandbox Backends & Execution-Path Matrix

`sandbox.mode` supports `"auto" | "bwrap" | "container" | "unsafe_local"`:
- `"bwrap"`: Linux mount/PID namespace isolation via `bubblewrap` (`--tmpfs` masking `archive` and sensitive dirs, selective `--ro-bind` of `archive/public` or `harness/`, and `0o000` empty-file `--ro-bind` over every `evalFreeze` / answer / quota file). Fails closed if unavailable.
- `"container"`: Rootless Podman/Docker isolation. Fails closed if unavailable.
- `"unsafe_local"`: Local process fallback with clean environment scrubbing; records `isolationLevel: "process_untrusted"` in `ledger.json` and `public/state.json`.
- `"auto"` (default): Selects `"bwrap"` (`isolationLevel: "bwrap_namespace"`) on Linux hosts where user namespaces are available, and falls back to `"unsafe_local"` (`isolationLevel: "process_untrusted"`) on Windows/macOS or restricted hosts.

| Execution Path | Linux (`bwrap` available) | Non-Linux / Restricted Host (`auto`) | Notes |
| :--- | :--- | :--- | :--- |
| **Mode A (`run`)** | Host loop + `dsh-eval` `command` sandbox (`clean_env` / `bwrap`) | Host loop + `dsh-eval` `clean_env` | Uses the same shared validation quota registry and `evalVerdict` / `admissionDecision` separation as Mode B |
| **Mode B (`agent-exec` / `eval-step` / `verify`)** | `bwrap_namespace` isolation (`--require-isolation` fails closed if missing) | `process_untrusted` fallback (clean env scrubbing, stamped in ledger) | `public/` strictly omits Holdout, `verificationBudget`, and Validation `explain` |

---

## 3. Append-Only Four-Entity Ledger & Comparability (`P0.1`)

### 3.1 Core Entities (`archiveVersion: 2`)

1. **`Candidate`**: Immutable harness snapshot (`parentIds: string[]` supporting `[]` de-novo, `[p1]` single-parent mutation, and `[p1, p2, ...]` multi-parent crossover; `workspaceRef` recording Git commit & dirty state; `complexity`, `mutation`, and L0 `preflight` verdict).
2. **`Experiment`**: An atomic `eval-step` batch (`exp-0001`, ...) bound to a normalized `evaluationContext`, `comparability` grade, 2-phase `budgetReceipt`, batch aggregate, and optional cumulative aggregate across prior batches sharing `(candidateId, baseContextHash)`.
3. **`Run`**: A single arm repeat on a single task (`run-000001`, ...) mapped to a unique `resultId` and `branchSessionId`. Never overwritten by subsequent experiments.
4. **`Artifact`**: Content-addressed diagnostic trace slices (`trace.diagnostic.json`), oversized payload blobs (`blobs/<sha256>.txt`), and per-run evaluation outputs (`run.json`, `eval.json`).

### 3.2 Dual-View Archive Layout

```text
<archive>/
  state.json                          # Host-compatible summary state (v1/v2 tools: status, report, verify)
  events.jsonl                        # Append-only audit log
  summary.md                          # Rendered Markdown leaderboard
  vault/                              # Mode 0700 (Controller & Trusted Evaluator only)
    ledger.json                       # Authoritative v2 ledger, reservations, cost buckets, validation raw records
    eval-freeze.json                  # SHA-256 manifest of frozen specs, scripts, overlays, and answer files
    experiments/<expId>/              # Raw replay-compare.json, eval-compare.json, and validation aggregates
    runs/<runId>/                     # Raw per-run records (including validation runs)
    wt/<expId>-<hash>/                # Isolated per-experiment replay worktrees
  public/                             # Mode 0755 (Read-only projection for Research Agent)
    state.json                        # Sanitized public ledger state (zero Holdout, sanitized Validation only)
    candidates/<candId>/
      candidate.json                  # Lineage, hypothesis, workspaceRef, complexity, mutation, preflight
      harness/                        # Immutable snapshot (manifest.json, system.md, files/...)
      preflight.json                  # L0 deterministic check report
    experiments/<expId>/
      experiment.json                 # Full metadata for Search; sanitized aggregate receipt for Validation
      eval-aggregate.json             # Search experiments only (omitted for Validation)
    runs/<runId>/                     # Search split runs only
      run.json                        # Status, 5-token usage, tree metrics, workspaceDiff summary
      eval.json                       # Evaluator verdicts and failedEvaluators index
      trace.diagnostic.json           # Secret-redacted diagnostic event projection
      blobs/<sha256>.txt              # Content-addressed full redacted payloads
```

### 3.3 `evaluationContext` & Four-Tier Comparability

`baseContextHash` hashes `{ split, datasetVersion, taskSetHash, evaluatorHash, executionMode, modelLock, baselineId }`, intentionally excluding `repeats` so sequential batches (`--repeats 2` followed by `--repeats 5`) under identical conditions share one `baseContextHash` and coalesce cleanly via `dsh-eval aggregate` (`merge_task_batches: true`) while duplicate `resultId`s remain rejected.

Every experiment is tagged with one of four bounded comparability levels:
- `canonical_full`: Full Search split matching the campaign's canonical `baseContextHash` with zero operational errors. **Only `canonical_full` evaluations (that have not failed `validation`) are eligible to update global `frontierIds` and `bestCandidateId`.**
- `subset_paired`: Non-canonical task subset paired against the baseline under matching `datasetVersion`, `evaluatorHash`, `executionMode`, and `modelLock`.
- `insufficient_evidence`: Under-sampled single-task single-repeat probes or runs with operational evaluation errors.
- `incomparable`: Mismatched dataset, evaluator freeze hash, execution mode, or locked model.

---

## 4. Two-Phase Budget & Four-Bucket Three-State Cost Ledger (`P0.3` & `P0.6`)

### 4.1 `Reserve -> Settle` Protocol

Before launching any `eval-step`, the Controller acquires the ledger lock, computes the reservation (`replayCalls`, `arms`, and estimated USD when `maxCostUsd` / `pricing` is active), verifies `settled + reserved + request <= hardCap`, writes the active reservation to `vault/ledger.json`, and atomically settles actual usage in `finally` (releasing unused reservation).

### 4.2 Four Cost Buckets & Honest Completeness

Token usage preserves all five fields separately (`inputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `outputTokens`, `reasoningTokens`; missing values stay `null`, never coerced to `0`). Cost is tracked across four buckets:
1. `researchAgent` (`"measured" | "estimated" | "untracked" | "none"`)
2. `subjectCandidate`
3. `baseline`
4. `evaluatorJudge` (aggregated from `evidence.judge` including swap-order `forward`/`reversed` judge calls)

Whenever any active source is `"untracked"` (e.g., an external un-proxied Research Agent client), lacks a pricing rate, or reports `subagents.accountingComplete === false`, `cost.accountingComplete` is `false` and `cost.totals.estimatedUsd` is `null` (exposing partial known spend separately as `observedFloorUsd`).

---

## 5. Atomic Protocol Surface (`P0.2` – `P0.5`)

### 5.1 `@dsh-agent-rsi/replay` (`P0.2`)
- `--detail summary | diagnostic | detailed` (default `summary` preserves byte-compatibility).
- Composable filters: `--step` / `--step-from` / `--step-to` (`stepRange`), `--tools`, `--failed-only` (retains failed `tool/result` plus its paired `tool/call`), `--subagent` (verified descendant drill-down), `--max-payload-bytes` + `--blob-dir` (UTF-8 codepoint-safe truncation + atomic `<sha256>.txt` blob persistence).
- Mandatory secret redaction across env secret values, Bearer/Authorization headers, common API token prefixes, PEM keys, and sensitive JSON keys; hidden reasoning/thinking streams are stripped at every detail level.

### 5.2 `@dsh-agent-rsi/eval` (`P0.3` & `P0.6`)
- `merge_task_batches: true` in `aggregate` coalesces multi-batch `eval compare` outputs per `taskId` with per-batch arm disambiguation while enforcing `seenResultIds` uniqueness.
- `groups[group].perTask[]` exposes `failedEvaluators: string[]` and `runs: [{ resultId, repeat, status, score, failedEvaluators }]`.
- Top-level `judgeResources` and `cost` ledger via `pricing` + `untracked_sources`.
- `command` evaluator `sandbox: "none" | "clean_env" | "bwrap"` and `allow_network` (plus `DSH_EVAL_COMMAND_SANDBOX` controller override).

### 5.3 `@dsh-agent-rsi/orchestrator` (`P0.4` & `P0.5`)
- **Privileged Host Actions**:
  - `init`: Creates `vault/` + `public/` v2 ledger, freezes eval specs, binds validation quota in host `quota-registry.json` (`project_dataset` / `campaign_local`), materializes `seed`, and initializes `research-workspace` (`persistent` Git repo, `inherit` cloned lineage, or `ephemeral`).
  - `serve`: Hosts newline-delimited JSON v1 RPC over Unix socket / Windows named pipe / `--stdio`, enforcing `AGENT_ALLOWED_ACTIONS = ['register', 'eval-step', 'query', 'diff-candidates']`.
  - `agent-exec`: Launches Role ① Research Agent inside the configured sandbox connected to an in-process Role ② `serve` socket.
  - `verify`: Host-only Fresh-Seed Holdout verification with 2-phase `Reserve -> Settle` budget (`budget.verification.mode`), host-only `verificationBudget`, split `holdoutDatasetHash` vs. `holdoutProtocolHash`, append-only `holdout/attempts/<attemptId>/` (`0700`) + `index.json` (`0600`), and `verificationEligibility` classification against `verificationPlan` and host registry history.
  - `export`: Verifies snapshot integrity and exports portable candidate bundle (`bundle.json` + `harness/`).
  - `run` / `validate` / `discover` / `status` / `report`: Preserved with full `v0.3.2` compatibility (`run` additionally enriches `proposerInput` with `searchTaskSummaries`, shares the host validation quota registry with Mode B, and records explicit `evalVerdict` vs. `admissionDecision`).
- **Research Agent Allowlisted Actions** (direct CLI or automatic proxy via `DSH_RSI_CONTROLLER_SOCKET`):
  - `register`: Multi-parent `parentIds`, `hypothesis`, auto-detected Git `workspaceRef`, immutable `harness/` snapshot, 0-token `mutation` trust-region gate, and L0 `preflight` checks.
  - `eval-step`: Supports `seed` A/A noise calibration (`repeats >= 2`), arbitrary `search` task subsets, `mergePriorRuns` incremental sampling, explicit `evalVerdict` vs. `admissionDecision` separation, and quota-metered `validation` (with `evalVerdict.explain` stripped from `public/`).
  - `query`: Pure structured fact views (`overview`, `candidates`, `experiments`, `runs`, `tasks_matrix`, `budget`) read strictly from `public/`; separates single-arm vs. pairwise statuses (`singleStatus`, `pairwiseStatus`).
  - `diff-candidates`: Snapshot inline/file diffs plus separated `contemporaneousPaired` (same-batch) vs. `historicalPooled` (cross-batch) task outcomes (`--scope both|contemporaneous|historical`, `--experiment-id <EXP_ID>`), keeping `pairedOutcomes` as a legacy compatibility field.

---

## 6. Resolved Architectural Decisions (ADRs)

1. **ADR-01 (Specification Placement)**: This document lives at `orchestrator/DESIGN.md` as the authoritative protocol reference and is mirrored in the bilingual ecosystem documentation (`dsh-agent-rsi.github.io`).
2. **ADR-02 (Archive & Wire Versioning)**: CLI stdin/stdout requests and responses remain `schemaVersion: 1` (additive evolution). The dual-view append-only archive uses `archiveVersion: 2` while projecting top-level `state.json`, `events.jsonl`, and `summary.md` so all `v0.3.x` host commands (`status`, `report`, `verify`) and `demo` workflows operate without regression.
3. **ADR-03 (Cross-Platform Sandbox Strategy)**: `bwrap` provides zero-daemon kernel mount/PID isolation on Linux; `auto` gracefully degrades to clean-env `unsafe_local` on non-Linux or unprivileged hosts while explicitly stamping `isolationLevel: "process_untrusted"` in the ledger so benchmark consumers can distinguish hardware/OS-isolated runs from local debug runs.
4. **ADR-04 (v0.5 Evidence Integrity Guardrails)**: Comparison scope (`contemporaneousPaired` vs. `historicalPooled`), validation quota enforcement (`Mode A` and `Mode B` sharing `quota.mjs` with explicit `quotaScope`), Holdout verification budget/attempt history (`verificationBudget`, `holdoutDatasetHash` vs. `holdoutProtocolHash`, `verificationEligibility`), multi-unit statistical reporting (`eval` `run`/`task_rule`/`task_mean`), and `evalVerdict` vs. `admissionDecision` separation are all additive within `schemaVersion: 1`. Canonical 4-bucket `cost.buckets` remains unchanged; Holdout-specific totals live solely in host-only `verificationBudget`.
5. **ADR-05 (Delta Increments — Recovery, Scheduling, Paired Resources & Capabilities)**: Within `schemaVersion: 1`, `eval` adds `noise_gates` `mode: "paired_task_delta"` (`weighting: "task_equal" | "run_weighted"`, `min_tasks >= 2`); `replay` and `harbor-replay` add `orderPolicy: "balanced_block"` with explicit `baselineGroup`/`role`/`pairKey` and `baselineMissing` handling; `orchestrator` adds crash recovery & host-only `reconcile` (`reconcile.mjs`, `commitSeq`/`sourceCommitSeq`, `vault/receipts/`, `settledAttemptIds`, conservative `pending_reconciliation` / `accept_unknown` accounting taint), and four-role `roleCapabilities` / `sandbox.requiredCapabilities` (`CAPABILITY_REQUIRED`) / `evidenceBinding` (`capabilities.mjs`). Legacy `configHash` and default behaviors stay unchanged when new optional fields are omitted.
