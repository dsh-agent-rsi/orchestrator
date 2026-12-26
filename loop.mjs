import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import {
  appendArchiveEvent,
  canaryTaskDir,
  canaryWorktreesDir,
  candidateDir,
  compareParetoPair,
  computePairedDelta,
  computeParetoFrontier,
  createArchive,
  extractCandidateMetrics,
  holdoutTaskDir,
  loadArchive,
  renderArchiveSummaryMd,
  resolveHoldoutForArchive,
  saveArchiveState,
  selectBestCandidate,
  selectParent,
  stageWorktreesDir,
  taskDir,
  taskWorktreesDir,
  validationTaskDir,
  writeJsonAtomic,
  writeTextAtomic
} from './archive.mjs'
import {
  evaluateBatchModelConsistency,
  extractObservedModelInfo,
  loadHoldoutConfig,
  maxReplayCallsPerCandidate,
  validateCandidateName
} from './config.mjs'
import {
  buildEvalFreezeManifest,
  computeHoldoutDatasetHash,
  computeHoldoutHash,
  evaluateMutationBudget,
  materializeHarnessSnapshot,
  verifyEvalFreeze,
  verifyHarnessSnapshot
} from './harness.mjs'
import {
  classifyHoldoutEligibility,
  consumeOneValidationCall,
  defaultQuotaRegistryPath,
  finalizeHoldoutDatasetAttempt,
  loadOrInitValidationQuota,
  recordHoldoutDatasetAttemptStart
} from './quota.mjs'

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function buildEvalVerdictFromComparison(aggregateComparison) {
  if (!aggregateComparison || typeof aggregateComparison !== 'object') {
    return {
      status: null,
      score: null,
      explain: null,
      failedRequiredGates: [],
      inconclusiveRequiredGates: [],
      erroredGates: []
    }
  }
  const v = aggregateComparison.verdict ?? {}
  const gates = Array.isArray(aggregateComparison.gates) ? aggregateComparison.gates : []
  return {
    status: v.status ?? null,
    score: finiteOrNull(v.score),
    explain: typeof v.explain === 'string' ? v.explain : null,
    failedRequiredGates: gates.filter(g => g?.required && g?.verdict?.status === 'fail').map(g => g.id),
    inconclusiveRequiredGates: gates.filter(g => g?.required && g?.verdict?.status === 'inconclusive').map(g => g.id),
    erroredGates: gates.filter(g => g?.verdict?.status === 'error').map(g => g.id)
  }
}

export function sanitizeEvalVerdictForPublic(evalVerdict) {
  if (!evalVerdict || typeof evalVerdict !== 'object') return null
  const { explain: _explain, ...rest } = evalVerdict
  return rest
}

export function admitCandidate(candidateMetrics, baselineMetrics, aggregateComparison, admissionCfg = {}, { seedMetrics = null } = {}) {
  const mode = admissionCfg.mode ?? 'improve_or_maintain'
  const requireAggregatePass = admissionCfg.requireAggregatePass === true
  const evalVerdict = buildEvalVerdictFromComparison(aggregateComparison)
  const aggStatus = evalVerdict.status
  const aggregateGateEnforced = requireAggregatePass || mode === 'pass'
  const hasRequiredFailure = evalVerdict.failedRequiredGates.length > 0 || (aggStatus === 'fail' && (!aggregateComparison?.gates?.length))
  const bypassedEvalGates = (!aggregateGateEnforced && hasRequiredFailure)
    ? (evalVerdict.failedRequiredGates.length > 0 ? evalVerdict.failedRequiredGates : ['aggregate'])
    : []
  const finish = (status, reason) => {
    const nonBlockingEvalFailure = status === 'admitted' && !aggregateGateEnforced && hasRequiredFailure
    const admissionDecision = {
      status,
      mode,
      requireAggregatePass,
      aggregateGateEnforced,
      nonBlockingEvalFailure,
      bypassedEvalGates,
      ...(nonBlockingEvalFailure && {
        advisoryGateWarning: `Admitted under ${mode} while required Eval gate(s) [${bypassedEvalGates.join(', ')}] failed (requireAggregatePass=false).`
      })
    }
    return { status, reason, evalVerdict, admissionDecision }
  }

  if (!candidateMetrics) {
    return finish('inconclusive', 'Missing candidate aggregate metrics.')
  }

  // 1. Operational evaluation error integrity check (before zero-pass / mode checks so errors remain retryable).
  const maxEvalErrors = admissionCfg.maxEvalErrors ?? 0
  const candErrorCount = finiteOrNull(candidateMetrics.errorCount) ?? 0
  const baseErrorCount = finiteOrNull(baselineMetrics?.errorCount) ?? 0
  if (candErrorCount > maxEvalErrors || baseErrorCount > maxEvalErrors) {
    const detail = candErrorCount > maxEvalErrors
      ? `candidate produced ${candErrorCount} error run(s)`
      : `baseline produced ${baseErrorCount} error run(s)`
    return finish('error', `Evaluation ${detail} (> maxEvalErrors ${maxEvalErrors}).`)
  }

  if (requireAggregatePass) {
    if (aggStatus === 'error') return finish('error', `Aggregate verdict errored: ${evalVerdict.explain ?? ''}`.trim())
    if (aggStatus === 'fail') return finish('rejected', `Aggregate verdict failed: ${evalVerdict.explain ?? ''}`.trim())
  } else if (mode === 'pass' && aggStatus === 'error') {
    return finish('error', 'Aggregate verdict errored.')
  }

  const reasons = []
  let hasInconclusive = false

  if (requireAggregatePass && aggStatus !== 'pass') {
    hasInconclusive = true
    reasons.push(`aggregate status is ${aggStatus ?? 'missing'}`)
  }

  // 2. Reject 0% vs 0% fake admissions by default unless explicitly opted in.
  const cprCheck = finiteOrNull(candidateMetrics.passRate)
  const csprCheck = finiteOrNull(candidateMetrics.strictPassRate)
  if (admissionCfg.allowZeroPass !== true) {
    if (cprCheck !== null && cprCheck <= 0) {
      return finish('rejected', 'Candidate passRate is 0.000 (zero passing runs; set allowZeroPass: true to override).')
    }
    if (csprCheck !== null && csprCheck <= 0) {
      return finish('rejected', 'Candidate strictPassRate is 0.000 (zero passing runs; set allowZeroPass: true to override).')
    }
  }

  // 3. Pair completeness and inconclusive-rate integrity checks.
  const regObj = aggregateComparison?.regression ?? null
  if (admissionCfg.requireCompletePairs === true) {
    const completePairs = regObj && typeof regObj.completePairs === 'boolean'
      ? regObj.completePairs
      : (typeof candidateMetrics.completePairs === 'boolean' ? candidateMetrics.completePairs : null)
    if (completePairs === false) {
      const excl = regObj?.excludedTasks ?? 0
      const unpB = regObj?.unpairedBaselineTasks ?? 0
      const unpT = regObj?.unpairedTreatmentTasks ?? 0
      if (unpB > 0 || unpT > 0) {
        return finish('rejected', `Incomplete task pairs (unpaired baseline=${unpB}, treatment=${unpT}).`)
      }
      hasInconclusive = true
      reasons.push(`incomplete task pairs (excludedTasks=${excl})`)
    } else if (completePairs === null) {
      hasInconclusive = true
      reasons.push('missing completePairs metadata')
    }
  }

  if (admissionCfg.maxInconclusiveRate !== undefined) {
    const ir = finiteOrNull(candidateMetrics.inconclusiveRate)
    if (ir === null) {
      hasInconclusive = true
      reasons.push('inconclusiveRate is N/A')
    } else if (ir > admissionCfg.maxInconclusiveRate) {
      return finish('rejected', `inconclusiveRate ${ir.toFixed(3)} > maxInconclusiveRate ${admissionCfg.maxInconclusiveRate}`)
    }
  }

  if (admissionCfg.minStrictPassRate !== undefined) {
    if (csprCheck === null) {
      hasInconclusive = true
      reasons.push('strictPassRate is N/A')
    } else if (csprCheck < admissionCfg.minStrictPassRate) {
      return finish('rejected', `strictPassRate ${csprCheck.toFixed(3)} < minStrictPassRate ${admissionCfg.minStrictPassRate}`)
    }
  }

  // 4. Paired regression gates (prevent silent trade-offs where overall pass rate stays flat).
  if (admissionCfg.maxRegressions !== undefined) {
    const rc = finiteOrNull(regObj?.regressedCount ?? candidateMetrics.regressedCount)
    if (rc === null) {
      hasInconclusive = true
      reasons.push('regressedCount is N/A')
    } else if (rc > admissionCfg.maxRegressions) {
      return finish('rejected', `regressedCount ${rc} > maxRegressions ${admissionCfg.maxRegressions}`)
    }
  }

  if (admissionCfg.maxRegressionRate !== undefined) {
    const rr = finiteOrNull(regObj?.regressionRate ?? candidateMetrics.regressionRate)
    if (rr === null) {
      hasInconclusive = true
      reasons.push('regressionRate is N/A')
    } else if (rr > admissionCfg.maxRegressionRate) {
      return finish('rejected', `regressionRate ${rr.toFixed(3)} > maxRegressionRate ${admissionCfg.maxRegressionRate}`)
    }
  }

  if (admissionCfg.maxStrictRegressionRate !== undefined) {
    const srr = finiteOrNull(regObj?.strictRegressionRate ?? candidateMetrics.strictRegressionRate)
    if (srr === null) {
      hasInconclusive = true
      reasons.push('strictRegressionRate is N/A')
    } else if (srr > admissionCfg.maxStrictRegressionRate) {
      return finish('rejected', `strictRegressionRate ${srr.toFixed(3)} > maxStrictRegressionRate ${admissionCfg.maxStrictRegressionRate}`)
    }
  }

  // 5. Absolute pass rate & resource caps.
  if (admissionCfg.minPassRate !== undefined) {
    if (cprCheck === null) {
      hasInconclusive = true
      reasons.push('passRate is N/A')
    } else if (cprCheck < admissionCfg.minPassRate) {
      return finish('rejected', `passRate ${cprCheck.toFixed(3)} < minPassRate ${admissionCfg.minPassRate}`)
    }
  }

  if (admissionCfg.maxTreeSteps !== undefined) {
    const ts = finiteOrNull(candidateMetrics.treeSteps)
    if (ts === null) {
      hasInconclusive = true
      reasons.push('treeSteps is N/A')
    } else if (ts > admissionCfg.maxTreeSteps) {
      return finish('rejected', `treeSteps ${ts} > maxTreeSteps ${admissionCfg.maxTreeSteps}`)
    }
  }

  if (admissionCfg.maxTreeOutputTokens !== undefined) {
    const to = finiteOrNull(candidateMetrics.treeOutputTokens)
    if (to === null) {
      hasInconclusive = true
      reasons.push('treeOutputTokens is N/A')
    } else if (to > admissionCfg.maxTreeOutputTokens) {
      return finish('rejected', `treeOutputTokens ${to} > maxTreeOutputTokens ${admissionCfg.maxTreeOutputTokens}`)
    }
  }

  // 6. Cached seed drift guards (global anti-drift anchor when evolving from parent).
  if (admissionCfg.maxSeedPassRateDrop !== undefined) {
    const spr = finiteOrNull(seedMetrics?.passRate)
    if (cprCheck === null || spr === null) {
      hasInconclusive = true
      reasons.push('missing passRate for seed drift check')
    } else if (spr - cprCheck > admissionCfg.maxSeedPassRateDrop + 1e-12) {
      return finish('rejected', `passRate dropped ${(spr - cprCheck).toFixed(3)} from seed ${spr.toFixed(3)} (> maxSeedPassRateDrop ${admissionCfg.maxSeedPassRateDrop})`)
    }
  }

  if (admissionCfg.maxSeedTreeStepsRatio !== undefined) {
    const cts = finiteOrNull(candidateMetrics.treeSteps)
    const sts = finiteOrNull(seedMetrics?.treeSteps)
    if (cts === null || sts === null || sts <= 0) {
      hasInconclusive = true
      reasons.push('missing positive seed treeSteps for drift check')
    } else if (cts / sts > admissionCfg.maxSeedTreeStepsRatio + 1e-12) {
      return finish('rejected', `treeSteps ratio ${(cts / sts).toFixed(3)} vs seed ${sts} > maxSeedTreeStepsRatio ${admissionCfg.maxSeedTreeStepsRatio}`)
    }
  }

  if (admissionCfg.maxSeedTreeOutputTokensRatio !== undefined) {
    const cto = finiteOrNull(candidateMetrics.treeOutputTokens)
    const sto = finiteOrNull(seedMetrics?.treeOutputTokens)
    if (cto === null || sto === null || sto <= 0) {
      hasInconclusive = true
      reasons.push('missing positive seed treeOutputTokens for drift check')
    } else if (cto / sto > admissionCfg.maxSeedTreeOutputTokensRatio + 1e-12) {
      return finish('rejected', `treeOutputTokens ratio ${(cto / sto).toFixed(3)} vs seed ${sto} > maxSeedTreeOutputTokensRatio ${admissionCfg.maxSeedTreeOutputTokensRatio}`)
    }
  }

  // 7. Primary admission mode.
  if (mode === 'pass') {
    if (aggStatus === 'fail') return finish('rejected', 'Aggregate verdict failed.')
    if (aggStatus !== 'pass') {
      hasInconclusive = true
      reasons.push(`aggregate status is ${aggStatus ?? 'missing'}`)
    }
  } else if (mode === 'improve_or_maintain') {
    const bpr = finiteOrNull(baselineMetrics?.passRate)
    if (cprCheck === null || bpr === null) {
      hasInconclusive = true
      reasons.push('missing passRate for baseline comparison')
    } else if (cprCheck < bpr) {
      return finish('rejected', `passRate regressed (${cprCheck.toFixed(3)} < baseline ${bpr.toFixed(3)})`)
    }
    const bspr = finiteOrNull(baselineMetrics?.strictPassRate)
    if (csprCheck !== null && bspr !== null && csprCheck < bspr - 1e-12) {
      return finish('rejected', `strictPassRate regressed (${csprCheck.toFixed(3)} < baseline ${bspr.toFixed(3)})`)
    }
  } else if (mode === 'pareto_non_dominated') {
    const rel = compareParetoPair({ metrics: candidateMetrics }, { metrics: baselineMetrics })
    if (rel === 'dominated') {
      return finish('rejected', 'Candidate is Pareto-dominated by baseline.')
    }
    if (rel === 'incomparable') {
      hasInconclusive = true
      reasons.push('Pareto comparison is incomparable due to missing metrics')
    }
  } else {
    throw new Error(`Unsupported admission mode: ${String(mode)}`)
  }

  if (hasInconclusive) {
    return finish('inconclusive', `Inconclusive: ${reasons.join('; ')}.`)
  }
  return finish('admitted', `Admitted under ${mode}${aggStatus ? ` (aggregate: ${aggStatus})` : ''}.`)
}

function summarizeCandidatesForProposer(state) {
  return state.candidates.map(c => ({
    id: c.id,
    name: c.name,
    parentId: c.parentId,
    round: c.round,
    status: c.status,
    reason: (c.stage === 'validation' && c.status === 'error')
      ? 'Validation infrastructure error.'
      : c.reason,
    hypothesis: c.hypothesis,
    variant: c.variant,
    metrics: c.metrics,
    ...(c.pairedBaselineMetrics !== undefined && { pairedBaselineMetrics: c.pairedBaselineMetrics }),
    ...(c.pairedDelta !== undefined && { pairedDelta: c.pairedDelta }),
    ...(c.stage !== undefined && { stage: c.stage }),
    ...(c.complexity !== undefined && { complexity: c.complexity }),
    ...(c.mutation !== undefined && { mutation: c.mutation }),
    ...(c.preflight !== undefined && { preflight: c.preflight }),
    ...(c.canary !== undefined && { canary: c.canary }),
    ...(c.validation !== undefined && { validation: c.validation })
  }))
}

function buildSearchTaskSummariesForProposer(archiveDir, state, searchTasks) {
  const allowedIds = new Set((searchTasks ?? []).map(t => t.id))
  const summaries = {}

  const extractGroupPerTask = (agg, groupName, candId) => {
    const perTask = agg?.groups?.[groupName]?.perTask
    if (!Array.isArray(perTask)) return null
    const rows = []
    for (const pt of perTask) {
      if (!pt || !allowedIds.has(pt.taskId)) continue
      const candidateTaskRel = relative(archiveDir, taskDir(archiveDir, candId, pt.taskId)).replaceAll('\\', '/')
      rows.push({
        taskId: pt.taskId,
        status: typeof pt.taskOutcome === 'string' ? pt.taskOutcome : (pt.taskOutcome?.status ?? null),
        passRate: finiteOrNull(pt.binary?.passRate),
        strictPassRate: finiteOrNull(pt.binary?.strictPassRate),
        flaky: typeof pt.binary?.flaky === 'boolean' ? pt.binary.flaky : null,
        score: finiteOrNull(pt.scores?.['verdict.score']?.mean),
        failedEvaluators: Array.isArray(pt.failedEvaluators) ? pt.failedEvaluators : [],
        taskArtifactDir: candidateTaskRel
      })
    }
    return rows.length > 0 ? rows : null
  }

  for (const cand of state.candidates ?? []) {
    if (!cand?.id || cand.id === 'seed') continue
    const aggPath = join(candidateDir(archiveDir, cand.id), 'eval-aggregate.json')
    if (!existsSync(aggPath)) continue
    let agg
    try {
      agg = JSON.parse(readFileSync(aggPath, 'utf8'))
    } catch {
      continue
    }
    const candRows = extractGroupPerTask(agg, cand.id, cand.id)
    if (candRows) summaries[cand.id] = candRows
    if (!summaries.seed && cand.baselineId === 'seed') {
      const seedRows = extractGroupPerTask(agg, 'baseline', cand.id)
      if (seedRows) summaries.seed = seedRows
    }
  }
  return summaries
}

function updateFrontierAndBest(state) {
  state.frontierIds = computeParetoFrontier(state.candidates)
  const best = selectBestCandidate(state.candidates)
  state.bestCandidateId = best ? best.id : null
}

export function effectiveVariant(parent = {}, delta = {}) {
  const merged = { ...(parent ?? {}), ...(delta ?? {}) }
  if (delta?.prompt !== undefined) delete merged.inject
  if (delta?.inject !== undefined) delete merged.prompt
  return merged
}

function renderReports({ archiveDir, candDir, candidateId, aggregateResult, evalResults, formats, tools }) {
  const reportsDir = join(candDir, 'reports')
  mkdirSync(reportsDir, { recursive: true })
  const out = {}
  for (const fmt of formats) {
    const ext = fmt === 'html' ? 'html' : 'md'
    const aggPath = join(reportsDir, `aggregate.${ext}`)
    tools.runReader(aggregateResult, { format: fmt, title: `Aggregate · ${candidateId}`, out: aggPath })
    out[`aggregate.${ext}`] = relative(archiveDir, aggPath).replaceAll('\\', '/')
  }
  if (evalResults.length === 1) {
    const only = evalResults[0]
    for (const fmt of formats) {
      const ext = fmt === 'html' ? 'html' : 'md'
      const cmpPath = join(reportsDir, `${only.taskId}.replay-compare.${ext}`)
      tools.runReader(only.replayCompare, { format: fmt, title: `${candidateId} · ${only.taskId} (replay)`, out: cmpPath })
      out[`${only.taskId}.replay-compare.${ext}`] = relative(archiveDir, cmpPath).replaceAll('\\', '/')
    }
  }
  return out
}

function checkEvalFreeze(archiveDir, state, round, candidateId = null, extraFreeze = null) {
  for (const freeze of [state?.evalFreeze, extraFreeze]) {
    if (!freeze) continue
    try {
      verifyEvalFreeze(freeze)
    } catch (err) {
      if (err?.code === 'EVAL_FREEZE_VIOLATION') {
        appendArchiveEvent(archiveDir, {
          event: 'eval_freeze_violation',
          round,
          ...(candidateId && { candidateId }),
          error: err.message
        })
      }
      throw err
    }
  }
}

function checkHarnessSnapshot(archiveDir, candidate, round = 0) {
  if (!candidate?.harness) return null
  try {
    if (candidate.variant === undefined || candidate.variant === null || typeof candidate.variant !== 'object' || Array.isArray(candidate.variant)) {
      const err = new Error(`Harness snapshot violation: missing or invalid variant metadata for candidate "${candidate.id ?? 'unknown'}"`)
      err.code = 'HARNESS_SNAPSHOT_TAMPERED'
      throw err
    }
    return verifyHarnessSnapshot(candidate)
  } catch (err) {
    if (err?.code === 'HARNESS_SNAPSHOT_TAMPERED') {
      appendArchiveEvent(archiveDir, {
        event: 'harness_snapshot_violation',
        round,
        candidateId: candidate.id,
        error: err.message
      })
    }
    throw err
  }
}

function resolveExecVariant(candidate, { archiveDir = null, round = 0 } = {}) {
  if (!candidate) return {}
  const base = { ...(candidate.variant ?? {}) }
  if (candidate.harness) {
    const manifest = archiveDir
      ? checkHarnessSnapshot(archiveDir, candidate, round)
      : verifyHarnessSnapshot(candidate)
    if (manifest?.patchSnapshotRelPath) {
      base.patch = join(candidate.harness.dir, manifest.patchSnapshotRelPath)
    }
  }
  return base
}

function runTaskEvaluation({
  archiveDir,
  state,
  config,
  projectOverride,
  round = 0,
  task,
  candidateName,
  baselineVariant,
  candVariant,
  baselineCandidate = null,
  candCandidate = null,
  repeats,
  outTaskDir,
  worktreesDir,
  tools,
  extraFreeze = null,
  chargeBudget = true
}) {
  checkHarnessSnapshot(archiveDir, baselineCandidate, round)
  checkHarnessSnapshot(archiveDir, candCandidate, round)

  // Clear partial checkouts from any interrupted prior attempt of this candidate/task.
  rmSync(worktreesDir, { recursive: true, force: true })
  mkdirSync(dirname(worktreesDir), { recursive: true })
  mkdirSync(outTaskDir, { recursive: true })

  const activeProject = projectOverride !== undefined ? projectOverride : config.project
  const replayReq = {
    action: 'compare',
    id: task.sessionId,
    ...(activeProject !== undefined && { project: activeProject }),
    ...(task.at !== undefined ? { at: task.at } : { turn: task.turn }),
    ...(task.store && { store: task.store }),
    out: worktreesDir,
    ...(task.maxSteps !== undefined && { maxSteps: task.maxSteps }),
    ...(task.maxTreeSteps !== undefined && { maxTreeSteps: task.maxTreeSteps }),
    ...(task.account !== undefined && { account: task.account }),
    ...(config.orderPolicy !== undefined && { orderPolicy: config.orderPolicy }),
    ...((config.orderPolicy === 'balanced_block' || config.orderSeed !== undefined) && {
      orderSeed: `${config.orderSeed ?? config.campaign}:${task.id}`
    }),
    repeats,
    variants: [
      { name: 'baseline', ...baselineVariant },
      { name: candidateName, ...candVariant }
    ]
  }
  if (chargeBudget) {
    state.budgetUsed.replayCalls += 1
  }
  let replayCompare
  try {
    replayCompare = tools.runReplayJson(replayReq)
  } catch (replayErr) {
    checkEvalFreeze(archiveDir, state, round, candidateName, extraFreeze)
    checkHarnessSnapshot(archiveDir, baselineCandidate, round)
    checkHarnessSnapshot(archiveDir, candCandidate, round)
    throw replayErr
  }
  writeJsonAtomic(join(outTaskDir, 'replay-compare.json'), replayCompare)

  checkEvalFreeze(archiveDir, state, round, candidateName, extraFreeze)
  checkHarnessSnapshot(archiveDir, baselineCandidate, round)
  checkHarnessSnapshot(archiveDir, candCandidate, round)
  const evalCompare = tools.runEvalJson({
    action: 'compare',
    result: replayCompare,
    spec: task.spec
  })
  writeJsonAtomic(join(outTaskDir, 'eval-compare.json'), evalCompare)
  return { taskId: task.id, replayCompare, evalCompare }
}

export function runPreflightStage({
  archiveDir,
  candDir,
  baseDir,
  config,
  record,
  parentCandidate,
  baselineCandidate,
  baselineVariant,
  candVariant,
  round,
  tools
}) {
  const preflightInput = {
    schemaVersion: 1,
    producer: 'dsh-agent-rsi/orchestrator',
    stage: 'preflight',
    campaign: config.campaign,
    ...(config.project !== undefined && { project: config.project }),
    round,
    candidate: {
      id: record.id,
      name: record.name,
      parentId: record.parentId,
      baselineId: record.baselineId,
      hypothesis: record.hypothesis,
      variant: candVariant,
      variantDelta: record.variantDelta
    },
    parent: {
      id: parentCandidate?.id ?? 'seed',
      variant: parentCandidate?.variant ?? {},
      metrics: parentCandidate?.metrics ?? null
    },
    baseline: {
      id: baselineCandidate?.id ?? 'seed',
      variant: baselineVariant
    },
    paths: {
      baseDir,
      archiveDir,
      candidateDir: candDir
    }
  }
  const inputFile = join(candDir, 'preflight-input.json')
  writeJsonAtomic(inputFile, preflightInput)

  const fullChecks = []
  let passed = 0
  let failed = 0
  let skipped = 0
  let errored = 0
  let durationMs = 0

  for (const check of config.preflight.checks) {
    if (check.when === 'has_patch' && candVariant.patch === undefined) {
      skipped += 1
      fullChecks.push({
        name: check.name,
        status: 'skipped',
        exitCode: null,
        signal: null,
        durationMs: 0,
        reason: 'skipped (variant has no patch)'
      })
      continue
    }

    let res
    const started = Date.now()
    try {
      res = tools.runPreflightCheck(preflightInput, check, { baseDir, inputFile })
    } catch (err) {
      res = {
        name: check.name,
        status: 'error',
        exitCode: null,
        signal: null,
        durationMs: Math.max(0, Date.now() - started),
        reason: err.message
      }
    }
    const status = res?.status === 'pass' || res?.status === 'fail' || res?.status === 'error'
      ? res.status
      : 'error'
    const checkDuration = typeof res?.durationMs === 'number' && Number.isFinite(res.durationMs) ? res.durationMs : 0
    const normalized = {
      name: check.name,
      status,
      exitCode: res?.exitCode ?? null,
      signal: res?.signal ?? null,
      durationMs: checkDuration,
      reason: typeof res?.reason === 'string' && res.reason.trim()
        ? res.reason.trim()
        : (status === 'pass' ? 'passed' : `Preflight check "${check.name}" returned status="${status}"`),
      ...(res?.metrics && { metrics: res.metrics }),
      ...(res?.stdout !== undefined && { stdout: res.stdout }),
      ...(res?.stderr !== undefined && { stderr: res.stderr })
    }
    fullChecks.push(normalized)
    durationMs += checkDuration
    if (status === 'pass') passed += 1
    else if (status === 'fail') failed += 1
    else errored += 1

    if (config.preflight.failFast && (status === 'fail' || status === 'error')) {
      break
    }
  }

  // Deterministic fail-dominates-error aggregation so a definitively failed candidate
  // does not consume retry or consecutiveErrors slots when failFast is false.
  const overallStatus = failed > 0 ? 'fail' : (errored > 0 ? 'error' : 'pass')
  const fullReport = {
    schemaVersion: 1,
    producer: 'dsh-agent-rsi/orchestrator',
    stage: 'preflight',
    candidateId: record.id,
    status: overallStatus,
    passed,
    failed,
    skipped,
    errored,
    durationMs,
    checks: fullChecks
  }
  writeJsonAtomic(join(candDir, 'preflight.json'), fullReport)
  appendArchiveEvent(archiveDir, {
    event: 'preflight_completed',
    round,
    candidateId: record.id,
    status: overallStatus,
    passed,
    failed,
    skipped,
    errored,
    durationMs
  })

  const compactSummary = {
    status: overallStatus,
    passed,
    failed,
    skipped,
    errored,
    durationMs,
    checks: fullChecks.map(c => ({
      name: c.name,
      status: c.status,
      durationMs: c.durationMs,
      reason: c.reason,
      ...(c.metrics && { metrics: c.metrics })
    }))
  }
  const firstFail = fullChecks.find(c => c.status === 'fail') ?? null
  const firstError = fullChecks.find(c => c.status === 'error') ?? null
  return { summary: compactSummary, firstFail, firstError }
}

function evaluateCandidate({
  archiveDir,
  baseDir,
  state,
  config,
  candidateSpec,
  parentCandidate,
  round,
  tools,
  sessionHoldoutFreeze = null
}) {
  const seedCandidate = state.candidates.find(c => c.id === 'seed') ?? null
  const baselineCandidate = config.baselineMode === 'parent'
    ? parentCandidate
    : (seedCandidate ?? parentCandidate)
  const baselineVariant = baselineCandidate?.variant ?? {}
  let baselineExecVariant = baselineVariant
  const candVariant = effectiveVariant(parentCandidate?.variant, candidateSpec.variant)
  const candDir = candidateDir(archiveDir, candidateSpec.name)
  mkdirSync(candDir, { recursive: true })
  const now = new Date().toISOString()
  const hasTieredGating = Boolean(config.mutation || config.preflight || config.canary || config.validation)

  const record = {
    id: candidateSpec.name,
    name: candidateSpec.name,
    parentId: parentCandidate?.id ?? 'seed',
    baselineId: baselineCandidate?.id ?? 'seed',
    round,
    hypothesis: candidateSpec.hypothesis ?? null,
    variant: candVariant,
    variantDelta: candidateSpec.variant ?? {},
    status: 'error',
    reason: 'Evaluation did not complete.',
    metrics: null,
    reports: {},
    createdAt: now
  }

  let currentStage = config.mutation ? 'mutation' : (config.preflight ? 'preflight' : (config.canary ? 'canary' : 'full'))
  let finalizedEarly = false
  let evalTampered = false
  let harnessTampered = false
  let candExecVariant = candVariant

  try {
    // Stage 0a: verify baseline & parent snapshots, then materialize immutable candidate harness snapshot
    baselineExecVariant = resolveExecVariant(baselineCandidate, { archiveDir, round })
    const verifiedParentManifest = checkHarnessSnapshot(archiveDir, parentCandidate, round)
    const includeFiles = config.mutation?.includeFiles ?? []
    const snap = materializeHarnessSnapshot({
      archiveDir,
      baseDir,
      candidateId: candidateSpec.name,
      parentId: record.parentId,
      variant: candVariant,
      variantDelta: record.variantDelta,
      parentCandidate,
      includeFiles
    })
    record.harness = snap.summary
    record.complexity = snap.complexity
    candExecVariant = snap.execVariant

    // Stage 0b: structural mutation budget trust region (0 LLM tokens)
    if (config.mutation) {
      currentStage = 'mutation'
      const parentManifest = verifiedParentManifest ?? { files: [], filesHash: '' }
      const parentHarnessDir = parentCandidate?.harness?.dir ?? null
      const mutation = evaluateMutationBudget({
        mutationCfg: config.mutation,
        parentVariant: parentCandidate?.variant ?? {},
        candVariant,
        parentManifest,
        candManifest: snap.manifest,
        parentHarnessDir,
        candHarnessDir: snap.harnessDir
      })
      record.mutation = mutation
      appendArchiveEvent(archiveDir, {
        event: 'mutation_checked',
        round,
        candidateId: record.id,
        passed: mutation.passed,
        changedFields: mutation.changedFields,
        changedFiles: mutation.changedFiles.length,
        changedLines: mutation.changedLines,
        changedChars: mutation.changedChars
      })
      if (!mutation.passed) {
        record.status = 'rejected'
        record.stage = 'mutation'
        record.reason = `Mutation budget exceeded: ${mutation.violations.join('; ')}`
        state.budgetUsed.consecutiveErrors = 0
        finalizedEarly = true
      }
    }

    // Stage L0: deterministic preflight checks (0 LLM tokens)
    if (!finalizedEarly && config.preflight) {
      currentStage = 'preflight'
      const { summary, firstFail, firstError } = runPreflightStage({
        archiveDir,
        candDir,
        baseDir,
        config,
        record,
        parentCandidate,
        baselineCandidate,
        baselineVariant: baselineExecVariant,
        candVariant: candExecVariant,
        round,
        tools
      })
      checkEvalFreeze(archiveDir, state, round, record.id, sessionHoldoutFreeze)
      checkHarnessSnapshot(archiveDir, record, round)
      record.preflight = summary
      if (summary.status === 'fail') {
        record.status = 'rejected'
        record.stage = 'preflight'
        record.reason = `Preflight failed (${firstFail.name}): ${firstFail.reason}`
        state.budgetUsed.consecutiveErrors = 0
        finalizedEarly = true
      } else if (summary.status === 'error') {
        record.status = 'error'
        record.stage = 'preflight'
        record.reason = `Preflight error (${firstError.name}): ${firstError.reason}`
        state.budgetUsed.consecutiveErrors += 1
        finalizedEarly = true
      }
    }

    // Stage L1: canary small-sample fast-fail screening
    const reusableCanaryResults = new Map()
    if (!finalizedEarly && config.canary) {
      currentStage = 'canary'
      const taskById = new Map(config.tasks.map(t => [t.id, t]))
      const reuseInFull = config.canary.repeats === config.repeats
      const canaryEvalResults = []

      for (const taskId of config.canary.tasks) {
        const task = taskById.get(taskId)
        const outTaskDir = reuseInFull
          ? taskDir(archiveDir, candidateSpec.name, task.id)
          : canaryTaskDir(archiveDir, candidateSpec.name, task.id)
        const worktreesDir = reuseInFull
          ? taskWorktreesDir(archiveDir, candidateSpec.name, task.id)
          : canaryWorktreesDir(archiveDir, candidateSpec.name, task.id)
        const entry = runTaskEvaluation({
          archiveDir,
          state,
          config,
          round,
          task,
          candidateName: candidateSpec.name,
          baselineVariant: baselineExecVariant,
          candVariant: candExecVariant,
          baselineCandidate,
          candCandidate: record,
          repeats: config.canary.repeats,
          outTaskDir,
          worktreesDir,
          tools,
          extraFreeze: sessionHoldoutFreeze
        })
        canaryEvalResults.push(entry)
        if (reuseInFull) reusableCanaryResults.set(task.id, entry)
      }

      const canaryAggInput = canaryEvalResults.length === 1
        ? canaryEvalResults[0].evalCompare
        : { tasks: canaryEvalResults.map(e => ({ ...e.evalCompare, taskId: e.taskId })) }
      const canaryAggReq = {
        action: 'aggregate',
        result: canaryAggInput,
        ...(config.canary.aggregateConfig && { config: config.canary.aggregateConfig })
      }
      checkEvalFreeze(archiveDir, state, round, record.id, sessionHoldoutFreeze)
      const canaryAggregateResult = tools.runEvalJson(canaryAggReq)
      writeJsonAtomic(join(candDir, 'canary', 'eval-aggregate.json'), canaryAggregateResult)

      const canaryCandMetrics = extractCandidateMetrics(canaryAggregateResult, candidateSpec.name)
      const canaryBaseMetrics = extractCandidateMetrics(canaryAggregateResult, 'baseline')
      const canaryAggComp = Array.isArray(canaryAggregateResult.comparisons)
        ? canaryAggregateResult.comparisons.find(c => c.name === candidateSpec.name) ?? null
        : null
      // Never fall back to full-L2 seed.metrics when evaluating partial canary results.
      const canaryAdmission = admitCandidate(canaryCandMetrics, canaryBaseMetrics, canaryAggComp, config.canary.admission, { seedMetrics: null })
      const promoted = canaryAdmission.status === 'admitted' || canaryAdmission.status === 'inconclusive'

      record.canary = {
        status: canaryAdmission.status,
        promoted,
        reason: canaryAdmission.reason,
        taskIds: config.canary.tasks,
        repeats: config.canary.repeats,
        reusedInFull: reuseInFull && promoted,
        metrics: canaryCandMetrics,
        aggregateVerdict: canaryAggComp?.verdict ?? canaryAggregateResult.verdict ?? null,
        evalVerdict: canaryAdmission.evalVerdict,
        admissionDecision: canaryAdmission.admissionDecision
      }
      appendArchiveEvent(archiveDir, {
        event: 'canary_completed',
        round,
        candidateId: record.id,
        status: canaryAdmission.status,
        promoted,
        taskCount: config.canary.tasks.length,
        repeats: config.canary.repeats,
        reason: canaryAdmission.reason
      })

      if (!promoted) {
        record.stage = 'canary'
        if (canaryAdmission.status === 'error') {
          record.status = 'error'
          record.reason = `Canary error: ${canaryAdmission.reason}`
          state.budgetUsed.consecutiveErrors += 1
        } else {
          record.status = 'rejected'
          record.reason = `Canary rejected: ${canaryAdmission.reason}`
          state.budgetUsed.consecutiveErrors = 0
        }
        finalizedEarly = true
      }
    }

    // Stage L2: full evaluation across all search tasks and repeats
    if (!finalizedEarly) {
      currentStage = 'full'
      const evalResults = []
      for (const task of config.tasks) {
        if (reusableCanaryResults.has(task.id)) {
          evalResults.push(reusableCanaryResults.get(task.id))
          continue
        }
        const entry = runTaskEvaluation({
          archiveDir,
          state,
          config,
          round,
          task,
          candidateName: candidateSpec.name,
          baselineVariant: baselineExecVariant,
          candVariant: candExecVariant,
          baselineCandidate,
          candCandidate: record,
          repeats: config.repeats,
          outTaskDir: taskDir(archiveDir, candidateSpec.name, task.id),
          worktreesDir: taskWorktreesDir(archiveDir, candidateSpec.name, task.id),
          tools,
          extraFreeze: sessionHoldoutFreeze
        })
        evalResults.push(entry)
      }

      const aggInput = evalResults.length === 1
        ? evalResults[0].evalCompare
        : { tasks: evalResults.map(e => ({ ...e.evalCompare, taskId: e.taskId })) }
      const aggReq = {
        action: 'aggregate',
        result: aggInput,
        ...(config.aggregateConfig && { config: config.aggregateConfig })
      }
      checkEvalFreeze(archiveDir, state, round, record.id, sessionHoldoutFreeze)
      const aggregateResult = tools.runEvalJson(aggReq)
      writeJsonAtomic(join(candDir, 'eval-aggregate.json'), aggregateResult)

      const candMetrics = extractCandidateMetrics(aggregateResult, candidateSpec.name)
      const baseMetrics = extractCandidateMetrics(aggregateResult, 'baseline')
      if (
        baselineCandidate?.id === 'seed' &&
        baselineCandidate.metrics === null &&
        baseMetrics !== null &&
        (finiteOrNull(baseMetrics.errorCount) ?? 0) === 0
      ) {
        baselineCandidate.metrics = baseMetrics
      }
      const aggComp = Array.isArray(aggregateResult.comparisons)
        ? aggregateResult.comparisons.find(c => c.name === candidateSpec.name) ?? null
        : null
      const admission = admitCandidate(
        candMetrics,
        baseMetrics ?? baselineCandidate?.metrics ?? null,
        aggComp,
        config.admission,
        { seedMetrics: seedCandidate?.metrics ?? null }
      )

      record.status = admission.status
      record.reason = admission.reason
      record.metrics = candMetrics
      if (baseMetrics !== null) {
        record.pairedBaselineMetrics = baseMetrics
        record.pairedDelta = computePairedDelta(candMetrics, baseMetrics)
      }
      record.aggregateVerdict = aggComp?.verdict ?? aggregateResult.verdict ?? null
      record.evalVerdict = admission.evalVerdict
      record.admissionDecision = admission.admissionDecision
      if (hasTieredGating) record.stage = 'full'

      if (config.reports.enabled) {
        try {
          record.reports = renderReports({
            archiveDir,
            candDir,
            candidateId: candidateSpec.name,
            aggregateResult,
            evalResults,
            formats: config.reports.formats,
            tools
          })
        } catch (err) {
          record.reportError = err.message
          appendArchiveEvent(archiveDir, {
            event: 'report_error',
            round,
            candidateId: record.id,
            error: err.message
          })
        }
      }

      // Stage L3: optional in-loop Validation set (sanitized aggregate metrics only; no task IDs leaked to proposer)
      if (record.status === 'admitted' && config.validation) {
        currentStage = 'validation'
        let quotaExceeded = false
        if (state.validationQuota) {
          try {
            state.validationQuota = consumeOneValidationCall(state.validationQuota)
          } catch (qErr) {
            if (qErr?.code !== 'VALIDATION_QUOTA_EXCEEDED') throw qErr
            quotaExceeded = true
            const usedCalls = qErr.usedCalls ?? state.validationQuota.usedCalls ?? 0
            const maxCalls = qErr.maxCalls ?? state.validationQuota.maxCalls
            state.validationQuota = {
              ...state.validationQuota,
              usedCalls,
              maxCalls,
              remainingCalls: 0
            }
            record.validation = {
              status: 'quota_exceeded',
              quotaScope: state.validationQuota.quotaScope ?? 'campaign_local',
              crossCampaignProtected: state.validationQuota.crossCampaignProtected ?? false,
              maxCalls,
              usedCalls,
              remainingCalls: 0
            }
            record.stage = 'validation'
            record.status = 'inconclusive'
            record.reason = qErr.message
            appendArchiveEvent(archiveDir, {
              event: 'validation_quota_exceeded',
              round,
              candidateId: record.id,
              quotaScope: record.validation.quotaScope,
              crossCampaignProtected: record.validation.crossCampaignProtected,
              maxCalls,
              usedCalls
            })
          }
        }
        if (!quotaExceeded) {
          const valBaselineCand = config.validation.baselineMode === 'parent'
            ? parentCandidate
            : (seedCandidate ?? parentCandidate)
          const valBaselineExecVariant = resolveExecVariant(valBaselineCand, { archiveDir, round })
          const valEvalResults = []
          for (const task of config.validation.tasks) {
            const entry = runTaskEvaluation({
              archiveDir,
              state,
              config,
              round,
              task,
              candidateName: candidateSpec.name,
              baselineVariant: valBaselineExecVariant,
              candVariant: candExecVariant,
              baselineCandidate: valBaselineCand,
              candCandidate: record,
              repeats: config.validation.repeats,
              outTaskDir: validationTaskDir(archiveDir, candidateSpec.name, task.id),
              worktreesDir: stageWorktreesDir(archiveDir, 'validation', candidateSpec.name, task.id),
              tools,
              extraFreeze: sessionHoldoutFreeze
            })
            valEvalResults.push(entry)
          }
          const valAggInput = valEvalResults.length === 1
            ? valEvalResults[0].evalCompare
            : { tasks: valEvalResults.map(e => ({ ...e.evalCompare, taskId: e.taskId })) }
          const valAggReq = {
            action: 'aggregate',
            result: valAggInput,
            ...(config.validation.aggregateConfig && { config: config.validation.aggregateConfig })
          }
          checkEvalFreeze(archiveDir, state, round, record.id, sessionHoldoutFreeze)
          const valAggResult = tools.runEvalJson(valAggReq)
          writeJsonAtomic(join(candDir, 'validation', 'eval-aggregate.json'), valAggResult)

          const valCandMetrics = extractCandidateMetrics(valAggResult, candidateSpec.name)
          const valBaseMetrics = extractCandidateMetrics(valAggResult, 'baseline')
          const valAggComp = Array.isArray(valAggResult.comparisons)
            ? valAggResult.comparisons.find(c => c.name === candidateSpec.name) ?? null
            : null
          const valAdmission = admitCandidate(
            valCandMetrics,
            valBaseMetrics,
            valAggComp,
            config.validation.admission,
            { seedMetrics: config.validation.baselineMode === 'seed' ? valBaseMetrics : null }
          )
          // Expose strictly sanitized aggregate numbers (no task IDs, sessionIds, or raw explain text).
          const sanitizeValMetrics = m => m
            ? {
                passRate: m.passRate,
                strictPassRate: m.strictPassRate,
                score: m.score,
                treeSteps: m.treeSteps,
                treeOutputTokens: m.treeOutputTokens,
                regressionRate: m.regressionRate,
                strictRegressionRate: m.strictRegressionRate
              }
            : null
          const valCandSanitized = sanitizeValMetrics(valCandMetrics)
          const valBaseSanitized = sanitizeValMetrics(valBaseMetrics)
          record.validation = {
            status: valAdmission.status,
            baselineMode: config.validation.baselineMode,
            taskCount: config.validation.tasks.length,
            repeats: config.validation.repeats,
            ...(state.validationQuota && {
              quotaScope: state.validationQuota.quotaScope,
              crossCampaignProtected: state.validationQuota.crossCampaignProtected
            }),
            evalVerdict: sanitizeEvalVerdictForPublic(valAdmission.evalVerdict),
            admissionDecision: valAdmission.admissionDecision,
            metrics: valCandSanitized,
            ...(valBaseSanitized !== null && {
              pairedBaselineMetrics: valBaseSanitized,
              pairedDelta: computePairedDelta(valCandSanitized, valBaseSanitized)
            })
          }
          record.stage = 'validation'
          appendArchiveEvent(archiveDir, {
            event: 'validation_completed',
            round,
            candidateId: record.id,
            status: valAdmission.status,
            taskCount: config.validation.tasks.length,
            repeats: config.validation.repeats
          })
          if (valAdmission.status !== 'admitted') {
            record.status = valAdmission.status
            record.reason = valAdmission.status === 'error'
              ? 'Validation error: evaluation produced operational error(s).'
              : `Validation ${valAdmission.status}: aggregate gate did not pass.`
          }
        }
      }

      if (record.status === 'error') {
        state.budgetUsed.consecutiveErrors += 1
      } else {
        state.budgetUsed.consecutiveErrors = 0
      }
    }
  } catch (err) {
    record.status = 'error'
    if (hasTieredGating) record.stage = currentStage
    state.budgetUsed.consecutiveErrors += 1
    if (err?.code === 'EVAL_FREEZE_VIOLATION') {
      evalTampered = true
      record.reason = err.message
    } else if (err?.code === 'HARNESS_SNAPSHOT_TAMPERED') {
      harnessTampered = true
      record.reason = err.message
    } else if (currentStage === 'validation') {
      // Keep raw error details inside the archive only; never leak validation session/task IDs to proposer.
      record.internalError = err.message
      record.reason = 'Validation infrastructure error.'
    } else {
      record.reason = err.message
    }
  }

  writeJsonAtomic(join(candDir, 'candidate.json'), record)
  const existingIdx = state.candidates.findIndex(c => c.id === record.id)
  if (existingIdx >= 0) {
    state.candidates[existingIdx] = record
  } else {
    state.candidates.push(record)
    state.budgetUsed.candidates += 1
  }
  updateFrontierAndBest(state)
  saveArchiveState(archiveDir, state)
  appendArchiveEvent(archiveDir, {
    event: 'candidate_evaluated',
    round,
    candidateId: record.id,
    parentId: record.parentId,
    status: record.status,
    ...(record.stage !== undefined && { stage: record.stage }),
    reason: record.reason
  })
  return { record, evalTampered, harnessTampered }
}

function ensureLoopVerificationState(state) {
  let hasLegacyUnknownHistory = false
  let legacyHoldoutSnapshot = null
  if (!Array.isArray(state.holdoutHistory)) {
    if (state.holdout && typeof state.holdout === 'object') {
      hasLegacyUnknownHistory = true
      legacyHoldoutSnapshot = structuredClone(state.holdout)
    }
    state.holdoutHistory = []
  }
  if (!state.counters || typeof state.counters !== 'object') {
    state.counters = { nextHoldoutAttemptSeq: state.holdoutHistory.length + 1 }
  }
  if (!Number.isSafeInteger(state.counters.nextHoldoutAttemptSeq) || state.counters.nextHoldoutAttemptSeq < 1) {
    state.counters.nextHoldoutAttemptSeq = state.holdoutHistory.length + 1
  }
  if (!state.verificationBudget || typeof state.verificationBudget !== 'object') {
    const vCfg = state.budgetCaps?.verification ?? {}
    state.verificationBudget = {
      mode: vCfg.mode ?? 'within_total',
      caps: {
        maxHoldoutAttempts: vCfg.maxHoldoutAttempts ?? null,
        maxReplayCalls: vCfg.maxReplayCalls ?? null,
        maxTotalTokens: vCfg.maxTotalTokens ?? null,
        maxCostUsd: vCfg.maxCostUsd ?? null
      },
      settled: { attempts: 0, replayCalls: 0, arms: 0, totalTokens: 0, costUsd: 0 }
    }
  }
  return { hasLegacyUnknownHistory, legacyHoldoutSnapshot }
}

function canAffordHoldoutBudget(state, taskCount) {
  const vBudget = state.verificationBudget
  const vMode = vBudget?.mode ?? state.budgetCaps?.verification?.mode ?? 'within_total'
  const vCaps = vBudget?.caps ?? {}
  const vSettled = vBudget?.settled ?? { attempts: 0, replayCalls: 0 }

  if (vCaps.maxHoldoutAttempts !== null && vCaps.maxHoldoutAttempts !== undefined) {
    if ((vSettled.attempts ?? 0) + 1 > vCaps.maxHoldoutAttempts) {
      return {
        ok: false,
        reason: `Holdout attempt budget exhausted: ${vSettled.attempts ?? 0}/${vCaps.maxHoldoutAttempts} attempts used`
      }
    }
  }
  if (vMode === 'within_total' && state.budgetCaps?.maxReplayCalls !== undefined && state.budgetCaps?.maxReplayCalls !== null) {
    const remaining = Math.max(0, state.budgetCaps.maxReplayCalls - (state.budgetUsed?.replayCalls ?? 0))
    if (taskCount > remaining) {
      return {
        ok: false,
        reason: `Budget insufficient for holdout verification (mode=within_total): requires ${taskCount} replay call(s), only ${remaining} remaining (cap: ${state.budgetCaps.maxReplayCalls})`
      }
    }
  }
  if (vCaps.maxReplayCalls !== null && vCaps.maxReplayCalls !== undefined) {
    const vRemCalls = Math.max(0, vCaps.maxReplayCalls - (vSettled.replayCalls ?? 0))
    if (taskCount > vRemCalls) {
      return {
        ok: false,
        reason: `Verification budget insufficient: requires ${taskCount} replay call(s), only ${vRemCalls} remaining (verification cap: ${vCaps.maxReplayCalls})`
      }
    }
  }
  return { ok: true, mode: vMode }
}

export function verifyHoldout(archiveDir, holdoutInput, {
  candidateId,
  outPath,
  retryOfAttemptId = null,
  quotaRegistryPath: quotaRegOverride = null,
  tools,
  state: existingState,
  sessionHoldoutFreeze = null
} = {}) {
  const loaded = existingState ? { dir: archiveDir, state: existingState } : loadArchive(archiveDir)
  const { dir, state } = loaded
  const { hasLegacyUnknownHistory, legacyHoldoutSnapshot } = ensureLoopVerificationState(state)
  const holdout = loadHoldoutConfig(holdoutInput, {
    project: state.project,
    campaignTasks: state.reservedTasks ?? []
  })

  const targetId = candidateId || state.bestCandidateId
  if (!targetId || targetId === 'seed') {
    throw new Error('No admitted non-seed candidate available for holdout verification')
  }
  const targetCandidate = state.candidates.find(c => c.id === targetId)
  if (!targetCandidate) {
    throw new Error(`Holdout target candidate not found: "${targetId}"`)
  }
  const seedCandidate = state.candidates.find(c => c.id === 'seed')
  if (!seedCandidate) {
    throw new Error('Archive is missing seed candidate required for Fresh Seed holdout verification')
  }

  const budgetCheck = canAffordHoldoutBudget(state, holdout.tasks.length)
  if (!budgetCheck.ok) {
    const err = new Error(budgetCheck.reason)
    err.code = 'BUDGET_INSUFFICIENT'
    throw err
  }
  const vMode = budgetCheck.mode

  const seedExecVariant = resolveExecVariant(seedCandidate, { archiveDir: dir, round: state.round })
  const targetExecVariant = resolveExecVariant(targetCandidate, { archiveDir: dir, round: state.round })
  const holdoutDatasetHash = computeHoldoutDatasetHash(holdout)
  const holdoutProtocolHash = computeHoldoutHash(holdout, { candidate: targetCandidate, seedCandidate })
  const holdoutHash = holdoutProtocolHash

  const attemptSeq = state.counters.nextHoldoutAttemptSeq++
  const attemptId = `attempt-${String(attemptSeq).padStart(4, '0')}`
  const startedAt = new Date().toISOString()

  const quotaRegistryPath = quotaRegOverride ?? state.validationQuota?.quotaRegistryPath ?? defaultQuotaRegistryPath()
  const registryScopeProject = holdout.project ?? state.project ?? null
  const candidateEligibility = {
    searchEvaluated: targetCandidate.metrics !== null,
    canonicalSearchAdmitted: targetCandidate.status === 'admitted',
    validationConfigured: Boolean(state.validationQuota || targetCandidate.validation),
    validationEvaluated: Boolean(targetCandidate.validation),
    validationAdmitted: targetCandidate.validation?.status === 'admitted',
    wasBestCandidateAtVerifyTime: state.bestCandidateId === targetId
  }
  const priorArchiveAttempts = state.holdoutHistory.filter(h => h.holdoutDatasetHash === holdoutDatasetHash).length
  const registryTouch = recordHoldoutDatasetAttemptStart({
    quotaRegistryPath,
    project: registryScopeProject,
    campaign: state.campaign,
    archiveDir: dir,
    holdoutDatasetHash,
    attemptId,
    candidateId: targetId,
    retryOfAttemptId
  })
  const eligibility = classifyHoldoutEligibility({
    verificationPlan: state.verificationPlan ?? null,
    preRegisteredHoldout: state.preRegisteredHoldout ?? null,
    holdoutDatasetHash,
    holdoutRepeats: holdout.repeats,
    candidateId: targetId,
    candidateEligibility,
    priorArchiveAttempts,
    priorRegistryAttempts: registryTouch.priorRegistryAttempts,
    hasLegacyUnknownHistory,
    hasProjectScope: Boolean(registryScopeProject)
  })

  const holdoutDir = join(dir, 'holdout', targetId)
  const attemptsRootDir = join(dir, 'holdout', 'attempts')
  const hostAttemptDir = join(attemptsRootDir, attemptId)
  mkdirSync(holdoutDir, { recursive: true })
  mkdirSync(hostAttemptDir, { recursive: true })
  if (process.platform !== 'win32') {
    try { chmodSync(attemptsRootDir, 0o700) } catch { /* ignore */ }
    try { chmodSync(hostAttemptDir, 0o700) } catch { /* ignore */ }
  }
  const preExecAttempt = {
    schemaVersion: 1,
    producer: 'dsh-agent-rsi/orchestrator',
    attemptId,
    attemptNumber: attemptSeq,
    candidateId: targetId,
    baselineId: 'seed (fresh)',
    status: 'in_progress',
    verificationMode: vMode,
    holdoutDatasetHash,
    holdoutProtocolHash,
    holdoutHash,
    verificationEligibility: eligibility.classification,
    verificationEligibilityReasons: eligibility.reasons,
    candidateEligibility,
    priorArchiveAttempts,
    priorRegistryAttempts: registryTouch.priorRegistryAttempts,
    ...(retryOfAttemptId && { retryOfAttemptId }),
    startedAt
  }
  writeJsonAtomic(join(hostAttemptDir, 'attempt.json'), preExecAttempt)
  saveArchiveState(dir, state)

  const writeAttemptsIndex = firstAttempt => {
    const indexPath = join(attemptsRootDir, 'index.json')
    writeJsonAtomic(indexPath, {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/orchestrator',
      totalAttempts: state.holdoutHistory.length,
      firstAttempt,
      attempts: state.holdoutHistory
    })
    if (process.platform !== 'win32' && existsSync(indexPath)) {
      try { chmodSync(indexPath, 0o600) } catch { /* ignore */ }
    }
  }
  const computeFirstAttempt = currentSummary => {
    if (hasLegacyUnknownHistory) {
      return {
        status: 'unknown',
        unknownLegacyArchive: true,
        legacySnapshotStatus: legacyHoldoutSnapshot?.status ?? null,
        legacyCandidateId: legacyHoldoutSnapshot?.candidateId ?? null
      }
    }
    return state.holdoutHistory.length > 0 ? state.holdoutHistory[0] : currentSummary
  }

  const pseudoConfig = { project: holdout.project }
  const effectiveHoldoutFreeze = (sessionHoldoutFreeze === null && state.evalFreeze)
    ? buildEvalFreezeManifest(
      { tasks: [], holdout },
      { baseDir: typeof holdoutInput === 'string' ? dirname(resolve(holdoutInput)) : process.cwd(), includeHoldout: true }
    )
    : sessionHoldoutFreeze

  const evalResults = []
  let actualReplayCalls = 0
  let actualArms = 0
  try {
    for (const task of holdout.tasks) {
      actualReplayCalls += 1
      const entry = runTaskEvaluation({
        archiveDir: dir,
        state,
        config: pseudoConfig,
        projectOverride: holdout.project,
        round: state.round,
        task,
        candidateName: targetId,
        baselineVariant: seedExecVariant,
        candVariant: targetExecVariant,
        baselineCandidate: seedCandidate,
        candCandidate: targetCandidate,
        repeats: holdout.repeats,
        outTaskDir: join(hostAttemptDir, 'tasks', task.id),
        worktreesDir: stageWorktreesDir(dir, 'holdout', targetId, task.id),
        tools,
        extraFreeze: effectiveHoldoutFreeze,
        chargeBudget: vMode === 'within_total'
      })
      actualArms += Array.isArray(entry.replayCompare?.arms) ? entry.replayCompare.arms.length : 0
      writeJsonAtomic(join(holdoutTaskDir(dir, targetId, task.id), 'replay-compare.json'), entry.replayCompare)
      writeJsonAtomic(join(holdoutTaskDir(dir, targetId, task.id), 'eval-compare.json'), entry.evalCompare)
      evalResults.push(entry)
    }

    const aggInput = evalResults.length === 1
      ? evalResults[0].evalCompare
      : { tasks: evalResults.map(e => ({ ...e.evalCompare, taskId: e.taskId })) }
    const aggReq = {
      action: 'aggregate',
      result: aggInput,
      ...(holdout.aggregateConfig && { config: holdout.aggregateConfig })
    }
    checkEvalFreeze(dir, state, state.round, targetId, effectiveHoldoutFreeze)
    const aggregateResult = tools.runEvalJson(aggReq)
    writeJsonAtomic(join(hostAttemptDir, 'eval-aggregate.json'), aggregateResult)
    writeJsonAtomic(join(holdoutDir, 'eval-aggregate.json'), aggregateResult)

    const consistencyArms = []
    for (const entry of evalResults) {
      const rArms = Array.isArray(entry.replayCompare?.arms) ? entry.replayCompare.arms : []
      const eArms = Array.isArray(entry.evalCompare?.arms) ? entry.evalCompare.arms : []
      for (let i = 0; i < rArms.length; i++) {
        const rArm = rArms[i]
        const armIdKey = rArm?.resultId ?? rArm?.id ?? null
        const eArm = (armIdKey ? eArms.find(a => a.resultId === armIdKey) : null) ?? eArms[i] ?? null
        const isBaselineArm = (rArm.group ?? rArm.name ?? '') === 'baseline'
        const reqVar = isBaselineArm ? seedExecVariant : targetExecVariant
        const obs = extractObservedModelInfo(rArm, eArm)
        consistencyArms.push({
          armRole: isBaselineArm ? 'baseline' : 'candidate',
          taskId: entry.taskId,
          repeat: rArm?.repeat ?? 1,
          requestedProvider: reqVar?.provider ?? null,
          requestedModel: reqVar?.model ?? null,
          requestedReasoningEffort: reqVar?.reasoningEffort ?? null,
          observedProvider: obs.provider,
          observedModel: obs.model,
          observedReasoningEffort: obs.reasoningEffort
        })
      }
    }
    const modelCheck = evaluateBatchModelConsistency({
      arms: consistencyArms,
      canonicalModelLock: {
        provider: seedCandidate.variant?.provider ?? null,
        model: seedCandidate.variant?.model ?? null
      },
      isCalibration: false
    })

    const candMetrics = extractCandidateMetrics(aggregateResult, targetId)
    const freshSeedMetrics = extractCandidateMetrics(aggregateResult, 'baseline')
    const aggComp = Array.isArray(aggregateResult.comparisons)
      ? aggregateResult.comparisons.find(c => c.name === targetId) ?? null
      : null
    // Always evaluate against the Fresh Seed baseline paired on the exact same holdout run.
    const admission = admitCandidate(candMetrics, freshSeedMetrics, aggComp, holdout.admission, { seedMetrics: freshSeedMetrics })
    const modelMismatch = modelCheck.status === 'mismatch' || modelCheck.crossArmModelDrift === true
    const finalStatus = modelMismatch ? 'rejected' : admission.status
    const finalReason = modelMismatch
      ? `Holdout rejected: model consistency mismatch (${modelCheck.violations.length > 0 ? modelCheck.violations.map(v => `${v.type}:${v.field}`).join(', ') : 'cross_arm_model_drift'}).`
      : admission.reason

    state.verificationBudget.settled.attempts = (state.verificationBudget.settled.attempts ?? 0) + 1
    state.verificationBudget.settled.replayCalls = (state.verificationBudget.settled.replayCalls ?? 0) + actualReplayCalls
    state.verificationBudget.settled.arms = (state.verificationBudget.settled.arms ?? 0) + actualArms

    const verifiedAt = new Date().toISOString()
    const attemptSummary = {
      attemptId,
      attemptNumber: attemptSeq,
      candidateId: targetId,
      status: finalStatus,
      verificationMode: vMode,
      verificationEligibility: eligibility.classification,
      verificationEligibilityReasons: eligibility.reasons,
      holdoutDatasetHash,
      holdoutProtocolHash,
      ...(retryOfAttemptId && { retryOfAttemptId }),
      verifiedAt,
      attemptReportPath: `holdout/attempts/${attemptId}/verification.json`
    }
    const firstAttempt = computeFirstAttempt(attemptSummary)
    state.holdoutHistory.push(attemptSummary)
    const historyIndexPath = 'holdout/attempts/index.json'

    const absReportPath = join(holdoutDir, 'verification.json')
    const relReportPath = relative(dir, absReportPath).replaceAll('\\', '/')
    const result = {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/orchestrator',
      candidateId: targetId,
      baselineId: 'seed (fresh)',
      attemptId,
      attemptNumber: attemptSeq,
      totalArchiveHoldoutAttempts: state.holdoutHistory.length,
      datasetAttemptsInRegistry: registryTouch.totalRegistryAttempts,
      holdoutDatasetHash,
      holdoutProtocolHash,
      holdoutHash,
      verificationMode: vMode,
      verificationEligibility: eligibility.classification,
      verificationEligibilityReasons: eligibility.reasons,
      candidateEligibility,
      firstAttempt,
      latestAttempt: attemptSummary,
      historyIndexPath,
      ...(retryOfAttemptId && { retryOfAttemptId }),
      status: finalStatus,
      reason: finalReason,
      taskCount: holdout.tasks.length,
      repeats: holdout.repeats,
      metrics: candMetrics,
      baselineMetrics: freshSeedMetrics,
      aggregateVerdict: aggComp?.verdict ?? aggregateResult.verdict ?? null,
      evalVerdict: admission.evalVerdict,
      admissionDecision: modelMismatch
        ? { ...admission.admissionDecision, status: 'rejected', modelMismatchOverride: true }
        : admission.admissionDecision,
      modelConsistency: modelMismatch ? 'mismatch' : modelCheck.status,
      observedModels: modelCheck.observedModels,
      ...(modelCheck.violations.length > 0 && { modelConsistencyViolations: modelCheck.violations }),
      verifiedAt,
      reportPath: relReportPath
    }
    const resolvedResult = resolveHoldoutForArchive(dir, result)
    writeJsonAtomic(join(hostAttemptDir, 'verification.json'), result)
    writeJsonAtomic(join(hostAttemptDir, 'attempt.json'), { ...attemptSummary, completed: true })
    writeJsonAtomic(absReportPath, result)
    writeAttemptsIndex(firstAttempt)
    if (outPath) {
      writeJsonAtomic(outPath, resolvedResult)
    }

    state.holdout = result
    saveArchiveState(dir, state)
    const summaryPath = join(dir, 'summary.md')
    writeTextAtomic(summaryPath, renderArchiveSummaryMd(state, { archiveDir: dir, outPath: summaryPath }))
    finalizeHoldoutDatasetAttempt({
      quotaRegistryPath: registryTouch.quotaRegistryPath,
      registryKey: registryTouch.registryKey,
      attemptId,
      archiveDir: dir,
      status: result.status,
      verificationEligibility: result.verificationEligibility
    })
    appendArchiveEvent(dir, {
      event: 'holdout_verified',
      attemptId,
      attemptNumber: attemptSeq,
      candidateId: targetId,
      baselineId: 'seed (fresh)',
      holdoutDatasetHash,
      holdoutHash,
      verificationEligibility: result.verificationEligibility,
      status: result.status,
      taskCount: result.taskCount,
      repeats: result.repeats,
      reason: result.reason
    })
    return resolvedResult
  } catch (err) {
    state.verificationBudget.settled.attempts = (state.verificationBudget.settled.attempts ?? 0) + 1
    state.verificationBudget.settled.replayCalls = (state.verificationBudget.settled.replayCalls ?? 0) + actualReplayCalls
    state.verificationBudget.settled.arms = (state.verificationBudget.settled.arms ?? 0) + actualArms
    const errSummary = {
      attemptId,
      attemptNumber: attemptSeq,
      candidateId: targetId,
      status: 'error',
      error: err?.message ?? String(err),
      verificationMode: vMode,
      verificationEligibility: eligibility.classification,
      holdoutDatasetHash,
      holdoutProtocolHash,
      ...(retryOfAttemptId && { retryOfAttemptId }),
      verifiedAt: new Date().toISOString()
    }
    const firstAttempt = computeFirstAttempt(errSummary)
    state.holdoutHistory.push(errSummary)
    writeJsonAtomic(join(hostAttemptDir, 'attempt.json'), errSummary)
    writeAttemptsIndex(firstAttempt)
    saveArchiveState(dir, state)
    finalizeHoldoutDatasetAttempt({
      quotaRegistryPath: registryTouch.quotaRegistryPath,
      registryKey: registryTouch.registryKey,
      attemptId,
      archiveDir: dir,
      status: 'error',
      verificationEligibility: eligibility.classification
    })
    appendArchiveEvent(dir, {
      event: 'holdout_error',
      attemptId,
      candidateId: targetId,
      holdoutDatasetHash,
      error: err?.message ?? String(err)
    })
    throw err
  }
}

export function runCampaign(loadedConfig, { archiveDir, resume = false, tools, quotaRegistryPath: quotaRegOverride = null }) {
  const { config, configHash, baseDir } = loadedConfig
  if (config.preflight && typeof tools?.runPreflightCheck !== 'function') {
    throw new Error('Campaign config specifies preflight checks, but tools.runPreflightCheck is not provided')
  }
  const { dir, state, resumed } = createArchive(archiveDir, {
    campaign: config.campaign,
    ...(config.project !== undefined && { project: config.project }),
    configHash,
    seedVariant: config.seedVariant,
    resume
  })

  // Archive-internal task identity registry so standalone `verify` rejects leaked search/validation tasks.
  if (!Array.isArray(state.reservedTasks)) {
    state.reservedTasks = [...config.tasks, ...(config.validation?.tasks ?? [])].map(t => ({
      id: t.id,
      sessionId: t.sessionId,
      ...(t.at !== undefined ? { at: t.at } : { turn: t.turn }),
      ...(t.store && { store: t.store })
    }))
    saveArchiveState(dir, state)
  }

  state.budgetCaps = config.budget
  if (!state.verificationPlan && config.verificationPlan) {
    state.verificationPlan = config.verificationPlan
  }
  if (!state.preRegisteredHoldout && config.holdout) {
    state.preRegisteredHoldout = {
      holdoutDatasetHash: computeHoldoutDatasetHash(config.holdout),
      repeats: config.holdout.repeats,
      targetRule: 'best_admitted'
    }
  }
  if (!Array.isArray(state.holdoutHistory) && !state.holdout) {
    state.holdoutHistory = []
  }
  ensureLoopVerificationState(state)

  const quotaRegistryPath = quotaRegOverride ?? config.sandbox?.quotaRegistryPath ?? defaultQuotaRegistryPath()
  if (config.validation && !state.validationQuota) {
    state.validationQuota = loadOrInitValidationQuota({
      quotaRegistryPath,
      project: config.project ?? null,
      campaign: config.campaign,
      validationCfg: config.validation,
      configuredMaxCalls: config.budget.maxValidationCalls ?? 5
    })
  }
  saveArchiveState(dir, state)

  if (resumed) {
    // Re-verify all materialized snapshots before resuming any search or holdout step.
    for (const c of state.candidates) {
      checkHarnessSnapshot(dir, c, state.round)
    }
    state.status = 'running'
    state.stopReason = null
    state.budgetExhaustedDimension = null
    state.budgetUsed.consecutiveErrors = 0
    appendArchiveEvent(dir, { event: 'campaign_resumed', round: state.round })
  }

  // Build or verify persistent eval freeze manifest (search/validation only so operators may swap holdout on --resume),
  // plus an in-memory session freeze covering holdout to catch mid-run tampering by a proposer.
  let sessionHoldoutFreeze = null
  if (config.mutation?.freezeEvalSpecs) {
    if (!state.evalFreeze) {
      state.evalFreeze = buildEvalFreezeManifest(config, { baseDir, includeHoldout: false })
      saveArchiveState(dir, state)
    } else {
      verifyEvalFreeze(state.evalFreeze)
    }
    if (config.holdout) {
      sessionHoldoutFreeze = buildEvalFreezeManifest({ tasks: [], holdout: config.holdout }, { baseDir, includeHoldout: true })
    }
  }

  // Ensure seed candidate has an immutable harness snapshot and baseline complexity metrics.
  const seedCandidate = state.candidates.find(c => c.id === 'seed')
  if (seedCandidate && !seedCandidate.harness) {
    const includeFiles = config.mutation?.includeFiles ?? []
    const seedSnap = materializeHarnessSnapshot({
      archiveDir: dir,
      baseDir,
      candidateId: 'seed',
      parentId: null,
      variant: config.seedVariant ?? {},
      variantDelta: config.seedVariant ?? {},
      parentCandidate: null,
      includeFiles
    })
    seedCandidate.harness = seedSnap.summary
    seedCandidate.complexity = seedSnap.complexity
    saveArchiveState(dir, state)
  }

  const existingIds = new Set(state.candidates.filter(c => c.status !== 'error').map(c => c.id))
  const holdoutReserve = (config.holdout && config.budget.verification?.mode !== 'additional')
    ? config.holdout.tasks.length
    : 0
  const requiredReplayCalls = maxReplayCallsPerCandidate(config)
  let stopReason = 'completed'
  let budgetExhaustedDimension = null

  const canRunAnother = () => {
    if (state.budgetUsed.candidates >= config.budget.maxCandidates) {
      stopReason = 'budget_exhausted'
      budgetExhaustedDimension = 'maxCandidates'
      return false
    }
    if (state.budgetUsed.replayCalls + requiredReplayCalls + holdoutReserve > config.budget.maxReplayCalls) {
      stopReason = 'budget_exhausted'
      budgetExhaustedDimension = 'maxReplayCalls'
      return false
    }
    if (state.budgetUsed.consecutiveErrors >= config.budget.maxConsecutiveErrors) {
      stopReason = 'consecutive_errors'
      return false
    }
    return true
  }

  // Phase 1: static candidate batch
  for (const spec of config.candidates) {
    if (existingIds.has(spec.name)) continue
    const retryingError = state.candidates.some(c => c.id === spec.name && c.status === 'error')
    if (!retryingError && state.budgetUsed.candidates >= config.budget.maxCandidates) {
      stopReason = 'budget_exhausted'
      budgetExhaustedDimension = 'maxCandidates'
      break
    }
    if (state.budgetUsed.replayCalls + requiredReplayCalls + holdoutReserve > config.budget.maxReplayCalls) {
      stopReason = 'budget_exhausted'
      budgetExhaustedDimension = 'maxReplayCalls'
      break
    }
    if (state.budgetUsed.consecutiveErrors >= config.budget.maxConsecutiveErrors) {
      stopReason = 'consecutive_errors'
      break
    }
    const parentCandidate = state.candidates.find(c => c.id === spec.parentId)
    if (!parentCandidate) {
      throw new Error(`Candidate "${spec.name}" references unknown parentId "${spec.parentId}"`)
    }
    const { evalTampered, harnessTampered } = evaluateCandidate({
      archiveDir: dir,
      baseDir,
      state,
      config,
      candidateSpec: spec,
      parentCandidate,
      round: 0,
      tools,
      sessionHoldoutFreeze
    })
    existingIds.add(spec.name)
    if (evalTampered) {
      stopReason = 'eval_tampered'
      break
    }
    if (harnessTampered) {
      stopReason = 'harness_tampered'
      break
    }
    if (state.budgetUsed.consecutiveErrors >= config.budget.maxConsecutiveErrors) {
      stopReason = 'consecutive_errors'
      break
    }
  }

  // Phase 2: iterative proposer loop
  if (config.proposer && stopReason === 'completed') {
    while (state.budgetUsed.rounds < config.budget.maxRounds) {
      if (!canRunAnother()) break
      const nextRound = state.round + 1
      state.round = nextRound
      state.budgetUsed.rounds += 1
      const parentCandidate = selectParent(state.candidates, config.selectionPolicy, { round: nextRound - 1 })
      const roundDir = join(dir, 'rounds', String(nextRound))
      mkdirSync(roundDir, { recursive: true })

      const proposerInput = {
        schemaVersion: 1,
        producer: 'dsh-agent-rsi/orchestrator',
        campaign: config.campaign,
        ...(config.project !== undefined && { project: config.project }),
        round: nextRound,
        maxProposals: config.proposer.maxProposalsPerRound,
        config: config.proposer.config,
        parent: {
          id: parentCandidate.id,
          variant: parentCandidate.variant,
          metrics: parentCandidate.metrics
        },
        frontierIds: state.frontierIds,
        bestCandidateId: state.bestCandidateId,
        tasks: config.tasks.map(t => ({ id: t.id, sessionId: t.sessionId, targetMode: t.targetMode })),
        history: summarizeCandidatesForProposer(state),
        searchTaskSummaries: buildSearchTaskSummariesForProposer(dir, state, config.tasks)
      }
      writeJsonAtomic(join(roundDir, 'proposer-input.json'), proposerInput)

      let proposerOutput
      try {
        proposerOutput = tools.runProposer(proposerInput, config.proposer, { baseDir })
        checkEvalFreeze(dir, state, nextRound, null, sessionHoldoutFreeze)
        writeJsonAtomic(join(roundDir, 'proposer-output.json'), proposerOutput)
      } catch (err) {
        if (err?.code === 'EVAL_FREEZE_VIOLATION') {
          stopReason = 'eval_tampered'
          break
        }
        state.budgetUsed.consecutiveErrors += 1
        appendArchiveEvent(dir, { event: 'proposer_error', round: nextRound, error: err.message })
        saveArchiveState(dir, state)
        if (state.budgetUsed.consecutiveErrors >= config.budget.maxConsecutiveErrors) {
          stopReason = 'consecutive_errors'
          break
        }
        continue
      }

      if (proposerOutput.stop) {
        stopReason = 'converged'
        appendArchiveEvent(dir, { event: 'proposer_stopped', round: nextRound, reason: proposerOutput.reason })
        break
      }
      if (proposerOutput.proposals.length === 0) {
        stopReason = 'no_proposals'
        appendArchiveEvent(dir, { event: 'proposer_empty', round: nextRound, reason: proposerOutput.reason })
        break
      }

      let halted = false
      for (const proposal of proposerOutput.proposals) {
        const name = validateCandidateName(proposal.name)
        if (existingIds.has(name)) {
          appendArchiveEvent(dir, { event: 'proposal_skipped_duplicate', round: nextRound, candidateId: name })
          continue
        }
        if (!canRunAnother()) {
          halted = true
          break
        }
        const { evalTampered, harnessTampered } = evaluateCandidate({
          archiveDir: dir,
          baseDir,
          state,
          config,
          candidateSpec: {
            name,
            hypothesis: proposal.hypothesis ?? null,
            parentId: parentCandidate.id,
            variant: proposal.variant
          },
          parentCandidate,
          round: nextRound,
          tools,
          sessionHoldoutFreeze
        })
        existingIds.add(name)
        if (evalTampered) {
          stopReason = 'eval_tampered'
          halted = true
          break
        }
        if (harnessTampered) {
          stopReason = 'harness_tampered'
          halted = true
          break
        }
        if (state.budgetUsed.consecutiveErrors >= config.budget.maxConsecutiveErrors) {
          stopReason = 'consecutive_errors'
          halted = true
          break
        }
      }
      if (halted) break
    }
  }

  // Phase 3: post-search independent Holdout verification (Fresh Seed paired; never fed back to proposer)
  if (
    config.holdout &&
    stopReason !== 'eval_tampered' &&
    stopReason !== 'harness_tampered' &&
    state.bestCandidateId &&
    state.bestCandidateId !== 'seed'
  ) {
    const targetCandidate = state.candidates.find(c => c.id === state.bestCandidateId) ?? null
    const expectedHoldoutHash = computeHoldoutHash(config.holdout, { candidate: targetCandidate, seedCandidate })
    const holdoutMatches =
      state.holdout &&
      state.holdout.candidateId === state.bestCandidateId &&
      state.holdout.status !== 'error' &&
      state.holdout.status !== 'unverified' &&
      state.holdout.holdoutHash === expectedHoldoutHash

    if (!holdoutMatches) {
      const holdoutBudgetCheck = canAffordHoldoutBudget(state, config.holdout.tasks.length)
      if (holdoutBudgetCheck.ok) {
        try {
          verifyHoldout(dir, config.holdout, {
            candidateId: state.bestCandidateId,
            quotaRegistryPath,
            tools,
            state,
            sessionHoldoutFreeze
          })
        } catch (err) {
          if (err?.code === 'EVAL_FREEZE_VIOLATION') {
            stopReason = 'eval_tampered'
          } else if (err?.code === 'HARNESS_SNAPSHOT_TAMPERED') {
            stopReason = 'harness_tampered'
          } else {
            const absReportPath = join(dir, 'holdout', state.bestCandidateId, 'verification.json')
            const relReportPath = relative(dir, absReportPath).replaceAll('\\', '/')
            mkdirSync(dirname(absReportPath), { recursive: true })
            state.holdout = {
              schemaVersion: 1,
              producer: 'dsh-agent-rsi/orchestrator',
              candidateId: state.bestCandidateId,
              baselineId: 'seed (fresh)',
              holdoutHash: expectedHoldoutHash,
              holdoutProtocolHash: expectedHoldoutHash,
              holdoutDatasetHash: computeHoldoutDatasetHash(config.holdout),
              status: 'error',
              reason: err.message,
              taskCount: config.holdout.tasks.length,
              repeats: config.holdout.repeats,
              metrics: null,
              baselineMetrics: null,
              aggregateVerdict: null,
              verifiedAt: new Date().toISOString(),
              reportPath: relReportPath
            }
            writeJsonAtomic(absReportPath, state.holdout)
            appendArchiveEvent(dir, { event: 'holdout_error', candidateId: state.bestCandidateId, error: err.message })
          }
        }
      } else {
        // Holdout definition/spec changed or candidate changed, and budget cannot cover re-verification;
        // overwrite any stale prior admitted verdict so consumers never trust outdated holdout results.
        const absReportPath = join(dir, 'holdout', state.bestCandidateId, 'verification.json')
        const relReportPath = relative(dir, absReportPath).replaceAll('\\', '/')
        mkdirSync(dirname(absReportPath), { recursive: true })
        state.holdout = {
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/orchestrator',
          candidateId: state.bestCandidateId,
          baselineId: 'seed (fresh)',
          holdoutHash: expectedHoldoutHash,
          holdoutProtocolHash: expectedHoldoutHash,
          holdoutDatasetHash: computeHoldoutDatasetHash(config.holdout),
          status: 'unverified',
          reason: 'Holdout changed or unverified, and remaining replayCalls budget is insufficient to re-verify.',
          taskCount: config.holdout.tasks.length,
          repeats: config.holdout.repeats,
          metrics: null,
          baselineMetrics: null,
          aggregateVerdict: null,
          verifiedAt: new Date().toISOString(),
          reportPath: relReportPath
        }
        writeJsonAtomic(absReportPath, state.holdout)
        appendArchiveEvent(dir, {
          event: 'holdout_unverified',
          candidateId: state.bestCandidateId,
          holdoutHash: expectedHoldoutHash,
          reason: state.holdout.reason
        })
      }
    }
  }

  state.status = (stopReason === 'consecutive_errors' || stopReason === 'eval_tampered' || stopReason === 'harness_tampered') ? 'error' : 'completed'
  state.stopReason = stopReason
  state.budgetExhaustedDimension = stopReason === 'budget_exhausted' ? budgetExhaustedDimension : null
  state.finishedAt = new Date().toISOString()
  updateFrontierAndBest(state)
  saveArchiveState(dir, state)
  const summaryPath = join(dir, 'summary.md')
  writeTextAtomic(summaryPath, renderArchiveSummaryMd(state, { archiveDir: dir, outPath: summaryPath }))
  appendArchiveEvent(dir, {
    event: 'campaign_finished',
    status: state.status,
    stopReason: state.stopReason,
    ...(state.budgetExhaustedDimension && { budgetExhaustedDimension: state.budgetExhaustedDimension }),
    bestCandidateId: state.bestCandidateId,
    frontierIds: state.frontierIds
  })

  return {
    campaign: state.campaign,
    ...(state.project !== undefined && { project: state.project }),
    archive: dir,
    configHash: state.configHash,
    status: state.status,
    stopReason: state.stopReason,
    ...(state.budgetExhaustedDimension !== undefined && { budgetExhaustedDimension: state.budgetExhaustedDimension }),
    bestCandidateId: state.bestCandidateId,
    frontierIds: state.frontierIds,
    budgetUsed: state.budgetUsed,
    candidateCount: state.candidates.length,
    summaryPath,
    ...(state.holdout !== undefined && { holdout: resolveHoldoutForArchive(dir, state.holdout) }),
    candidates: state.candidates
  }
}
