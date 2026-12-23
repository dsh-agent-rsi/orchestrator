import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import {
  appendArchiveEvent,
  canaryTaskDir,
  canaryWorktreesDir,
  candidateDir,
  compareParetoPair,
  computeParetoFrontier,
  createArchive,
  extractCandidateMetrics,
  renderArchiveSummaryMd,
  saveArchiveState,
  selectBestCandidate,
  selectParent,
  taskDir,
  taskWorktreesDir,
  writeJsonAtomic,
  writeTextAtomic
} from './archive.mjs'
import { maxReplayCallsPerCandidate, validateCandidateName } from './config.mjs'

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function admitCandidate(candidateMetrics, baselineMetrics, aggregateComparison, admissionCfg = {}) {
  const mode = admissionCfg.mode ?? 'improve_or_maintain'
  const requireAggregatePass = admissionCfg.requireAggregatePass === true
  const aggStatus = aggregateComparison?.verdict?.status ?? null

  if (!candidateMetrics) {
    return { status: 'inconclusive', reason: 'Missing candidate aggregate metrics.' }
  }

  const reasons = []
  let hasInconclusive = false

  if (requireAggregatePass) {
    if (aggStatus === 'error') return { status: 'error', reason: `Aggregate verdict errored: ${aggregateComparison?.verdict?.explain ?? ''}`.trim() }
    if (aggStatus === 'fail') return { status: 'rejected', reason: `Aggregate verdict failed: ${aggregateComparison?.verdict?.explain ?? ''}`.trim() }
    if (aggStatus !== 'pass') {
      hasInconclusive = true
      reasons.push(`aggregate status is ${aggStatus ?? 'missing'}`)
    }
  }

  if (admissionCfg.minPassRate !== undefined) {
    const pr = finiteOrNull(candidateMetrics.passRate)
    if (pr === null) {
      hasInconclusive = true
      reasons.push('passRate is N/A')
    } else if (pr < admissionCfg.minPassRate) {
      return { status: 'rejected', reason: `passRate ${pr.toFixed(3)} < minPassRate ${admissionCfg.minPassRate}` }
    }
  }

  if (admissionCfg.maxTreeSteps !== undefined) {
    const ts = finiteOrNull(candidateMetrics.treeSteps)
    if (ts === null) {
      hasInconclusive = true
      reasons.push('treeSteps is N/A')
    } else if (ts > admissionCfg.maxTreeSteps) {
      return { status: 'rejected', reason: `treeSteps ${ts} > maxTreeSteps ${admissionCfg.maxTreeSteps}` }
    }
  }

  if (admissionCfg.maxTreeOutputTokens !== undefined) {
    const to = finiteOrNull(candidateMetrics.treeOutputTokens)
    if (to === null) {
      hasInconclusive = true
      reasons.push('treeOutputTokens is N/A')
    } else if (to > admissionCfg.maxTreeOutputTokens) {
      return { status: 'rejected', reason: `treeOutputTokens ${to} > maxTreeOutputTokens ${admissionCfg.maxTreeOutputTokens}` }
    }
  }

  if (mode === 'pass') {
    if (aggStatus === 'error') return { status: 'error', reason: 'Aggregate verdict errored.' }
    if (aggStatus === 'fail') return { status: 'rejected', reason: 'Aggregate verdict failed.' }
    if (aggStatus !== 'pass') {
      hasInconclusive = true
      reasons.push(`aggregate status is ${aggStatus ?? 'missing'}`)
    }
  } else if (mode === 'improve_or_maintain') {
    const cpr = finiteOrNull(candidateMetrics.passRate)
    const bpr = finiteOrNull(baselineMetrics?.passRate)
    if (cpr === null || bpr === null) {
      hasInconclusive = true
      reasons.push('missing passRate for baseline comparison')
    } else if (cpr < bpr) {
      return { status: 'rejected', reason: `passRate regressed (${cpr.toFixed(3)} < baseline ${bpr.toFixed(3)})` }
    }
  } else if (mode === 'pareto_non_dominated') {
    const rel = compareParetoPair({ metrics: candidateMetrics }, { metrics: baselineMetrics })
    if (rel === 'dominated') {
      return { status: 'rejected', reason: 'Candidate is Pareto-dominated by baseline.' }
    }
    if (rel === 'incomparable') {
      hasInconclusive = true
      reasons.push('Pareto comparison is incomparable due to missing metrics')
    }
  } else {
    throw new Error(`Unsupported admission mode: ${String(mode)}`)
  }

  if (hasInconclusive) {
    return { status: 'inconclusive', reason: `Inconclusive: ${reasons.join('; ')}.` }
  }
  return { status: 'admitted', reason: `Admitted under ${mode}${aggStatus ? ` (aggregate: ${aggStatus})` : ''}.` }
}

function summarizeCandidatesForProposer(state) {
  return state.candidates.map(c => ({
    id: c.id,
    name: c.name,
    parentId: c.parentId,
    round: c.round,
    status: c.status,
    reason: c.reason,
    hypothesis: c.hypothesis,
    variant: c.variant,
    metrics: c.metrics,
    ...(c.stage !== undefined && { stage: c.stage }),
    ...(c.preflight !== undefined && { preflight: c.preflight }),
    ...(c.canary !== undefined && { canary: c.canary })
  }))
}

function updateFrontierAndBest(state) {
  state.frontierIds = computeParetoFrontier(state.candidates)
  const best = selectBestCandidate(state.candidates)
  state.bestCandidateId = best ? best.id : null
}

function effectiveVariant(parent = {}, delta = {}) {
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

function runTaskEvaluation({
  state,
  config,
  task,
  candidateName,
  baselineVariant,
  candVariant,
  repeats,
  outTaskDir,
  worktreesDir,
  tools
}) {
  // Clear partial checkouts from any interrupted prior attempt of this candidate/task.
  rmSync(worktreesDir, { recursive: true, force: true })
  mkdirSync(dirname(worktreesDir), { recursive: true })
  mkdirSync(outTaskDir, { recursive: true })

  const replayReq = {
    action: 'compare',
    id: task.sessionId,
    ...(config.project !== undefined && { project: config.project }),
    ...(task.at !== undefined ? { at: task.at } : { turn: task.turn }),
    ...(task.store && { store: task.store }),
    out: worktreesDir,
    ...(task.maxSteps !== undefined && { maxSteps: task.maxSteps }),
    ...(task.maxTreeSteps !== undefined && { maxTreeSteps: task.maxTreeSteps }),
    ...(task.account !== undefined && { account: task.account }),
    repeats,
    variants: [
      { name: 'baseline', ...baselineVariant },
      { name: candidateName, ...candVariant }
    ]
  }
  state.budgetUsed.replayCalls += 1
  const replayCompare = tools.runReplayJson(replayReq)
  writeJsonAtomic(join(outTaskDir, 'replay-compare.json'), replayCompare)

  const evalCompare = tools.runEvalJson({
    action: 'compare',
    result: replayCompare,
    spec: task.spec
  })
  writeJsonAtomic(join(outTaskDir, 'eval-compare.json'), evalCompare)
  return { taskId: task.id, replayCompare, evalCompare }
}

function runPreflightStage({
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
  tools
}) {
  const baselineCandidate = config.baselineMode === 'parent'
    ? parentCandidate
    : (state.candidates.find(c => c.id === 'seed') ?? parentCandidate)
  const baselineVariant = baselineCandidate?.variant ?? {}
  const candVariant = effectiveVariant(parentCandidate?.variant, candidateSpec.variant)
  const candDir = candidateDir(archiveDir, candidateSpec.name)
  mkdirSync(candDir, { recursive: true })
  const now = new Date().toISOString()
  const hasTieredGating = Boolean(config.preflight || config.canary)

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

  let currentStage = config.preflight ? 'preflight' : (config.canary ? 'canary' : 'full')
  let finalizedEarly = false

  try {
    // Stage L0: deterministic preflight checks (0 LLM tokens)
    if (config.preflight) {
      currentStage = 'preflight'
      const { summary, firstFail, firstError } = runPreflightStage({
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
      })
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
          state,
          config,
          task,
          candidateName: candidateSpec.name,
          baselineVariant,
          candVariant,
          repeats: config.canary.repeats,
          outTaskDir,
          worktreesDir,
          tools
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
      const canaryAggregateResult = tools.runEvalJson(canaryAggReq)
      writeJsonAtomic(join(candDir, 'canary', 'eval-aggregate.json'), canaryAggregateResult)

      const canaryCandMetrics = extractCandidateMetrics(canaryAggregateResult, candidateSpec.name)
      const canaryBaseMetrics = extractCandidateMetrics(canaryAggregateResult, 'baseline')
      const canaryAggComp = Array.isArray(canaryAggregateResult.comparisons)
        ? canaryAggregateResult.comparisons.find(c => c.name === candidateSpec.name) ?? null
        : null
      // Never fall back to full-L2 seed.metrics when evaluating partial canary results.
      const canaryAdmission = admitCandidate(canaryCandMetrics, canaryBaseMetrics, canaryAggComp, config.canary.admission)
      const promoted = canaryAdmission.status === 'admitted' || canaryAdmission.status === 'inconclusive'

      record.canary = {
        status: canaryAdmission.status,
        promoted,
        reason: canaryAdmission.reason,
        taskIds: config.canary.tasks,
        repeats: config.canary.repeats,
        reusedInFull: reuseInFull && promoted,
        metrics: canaryCandMetrics,
        aggregateVerdict: canaryAggComp?.verdict ?? canaryAggregateResult.verdict ?? null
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

    // Stage L2: full evaluation across all tasks and repeats
    if (!finalizedEarly) {
      currentStage = 'full'
      const evalResults = []
      for (const task of config.tasks) {
        if (reusableCanaryResults.has(task.id)) {
          evalResults.push(reusableCanaryResults.get(task.id))
          continue
        }
        const entry = runTaskEvaluation({
          state,
          config,
          task,
          candidateName: candidateSpec.name,
          baselineVariant,
          candVariant,
          repeats: config.repeats,
          outTaskDir: taskDir(archiveDir, candidateSpec.name, task.id),
          worktreesDir: taskWorktreesDir(archiveDir, candidateSpec.name, task.id),
          tools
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
      const aggregateResult = tools.runEvalJson(aggReq)
      writeJsonAtomic(join(candDir, 'eval-aggregate.json'), aggregateResult)

      const candMetrics = extractCandidateMetrics(aggregateResult, candidateSpec.name)
      const baseMetrics = extractCandidateMetrics(aggregateResult, 'baseline')
      if (baselineCandidate?.id === 'seed' && baselineCandidate.metrics === null && baseMetrics !== null) {
        baselineCandidate.metrics = baseMetrics
      }
      const aggComp = Array.isArray(aggregateResult.comparisons)
        ? aggregateResult.comparisons.find(c => c.name === candidateSpec.name) ?? null
        : null
      const admission = admitCandidate(candMetrics, baseMetrics ?? baselineCandidate?.metrics ?? null, aggComp, config.admission)

      record.status = admission.status
      record.reason = admission.reason
      record.metrics = candMetrics
      record.aggregateVerdict = aggComp?.verdict ?? aggregateResult.verdict ?? null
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
      if (record.status === 'error') {
        state.budgetUsed.consecutiveErrors += 1
      } else {
        state.budgetUsed.consecutiveErrors = 0
      }
    }
  } catch (err) {
    record.status = 'error'
    if (hasTieredGating) record.stage = currentStage
    record.reason = err.message
    state.budgetUsed.consecutiveErrors += 1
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
  return record
}

export function runCampaign(loadedConfig, { archiveDir, resume = false, tools }) {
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

  if (resumed) {
    state.status = 'running'
    state.stopReason = null
    state.budgetUsed.consecutiveErrors = 0
    appendArchiveEvent(dir, { event: 'campaign_resumed', round: state.round })
  }

  const existingIds = new Set(state.candidates.filter(c => c.status !== 'error').map(c => c.id))
  const requiredReplayCalls = maxReplayCallsPerCandidate(config)
  let stopReason = 'completed'

  const canRunAnother = () => {
    if (state.budgetUsed.candidates >= config.budget.maxCandidates) {
      stopReason = 'budget_exhausted'
      return false
    }
    if (state.budgetUsed.replayCalls + requiredReplayCalls > config.budget.maxReplayCalls) {
      stopReason = 'budget_exhausted'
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
      break
    }
    if (state.budgetUsed.replayCalls + requiredReplayCalls > config.budget.maxReplayCalls) {
      stopReason = 'budget_exhausted'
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
    evaluateCandidate({
      archiveDir: dir,
      baseDir,
      state,
      config,
      candidateSpec: spec,
      parentCandidate,
      round: 0,
      tools
    })
    existingIds.add(spec.name)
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
        history: summarizeCandidatesForProposer(state)
      }
      writeJsonAtomic(join(roundDir, 'proposer-input.json'), proposerInput)

      let proposerOutput
      try {
        proposerOutput = tools.runProposer(proposerInput, config.proposer, { baseDir })
        writeJsonAtomic(join(roundDir, 'proposer-output.json'), proposerOutput)
      } catch (err) {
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
        evaluateCandidate({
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
          tools
        })
        existingIds.add(name)
        if (state.budgetUsed.consecutiveErrors >= config.budget.maxConsecutiveErrors) {
          stopReason = 'consecutive_errors'
          halted = true
          break
        }
      }
      if (halted) break
    }
  }

  state.status = stopReason === 'consecutive_errors' ? 'error' : 'completed'
  state.stopReason = stopReason
  state.finishedAt = new Date().toISOString()
  updateFrontierAndBest(state)
  saveArchiveState(dir, state)
  writeTextAtomic(join(dir, 'summary.md'), renderArchiveSummaryMd(state))
  appendArchiveEvent(dir, {
    event: 'campaign_finished',
    status: state.status,
    stopReason: state.stopReason,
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
    bestCandidateId: state.bestCandidateId,
    frontierIds: state.frontierIds,
    budgetUsed: state.budgetUsed,
    candidateCount: state.candidates.length,
    summaryPath: join(dir, 'summary.md'),
    candidates: state.candidates
  }
}
