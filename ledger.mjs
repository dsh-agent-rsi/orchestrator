import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync
} from 'node:fs'
import { hostname } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import {
  appendArchiveEvent,
  computeParetoFrontier,
  extractCandidateMetrics,
  readJson,
  renderArchiveSummaryMd,
  resolveHoldoutForArchive,
  selectBestCandidate,
  writeJsonAtomic,
  writeTextAtomic
} from './archive.mjs'
import {
  assessRoleCapabilities,
  buildEvidenceBinding,
  enforceRequiredCapabilities,
  sanitizeEvidenceBindingForPublic
} from './capabilities.mjs'
import {
  COMPARABILITY_LEVELS,
  DIFF_SCOPES,
  EXPERIMENT_SPLITS,
  QUERY_VIEWS,
  USAGE_TOKEN_FIELDS,
  WORKSPACE_MODES,
  assertNonEmptyString,
  computeUsageCostUsd,
  evaluateBatchModelConsistency,
  extractObservedModelInfo,
  hashObject,
  isPlainObject,
  loadHoldoutConfig,
  validateCandidateName,
  validateVariant
} from './config.mjs'
import {
  buildEvalFreezeManifest,
  computeHoldoutDatasetHash,
  computeHoldoutHash,
  diffCandidateSnapshots,
  evaluateMutationBudget,
  materializeHarnessSnapshot,
  verifyEvalFreeze,
  verifyHarnessSnapshot
} from './harness.mjs'
import { admitCandidate, effectiveVariant, runPreflightStage, sanitizeEvalVerdictForPublic, verifyHoldout as verifyHoldoutLoop } from './loop.mjs'
import {
  classifyHoldoutEligibility,
  consumeOneValidationCall,
  defaultQuotaRegistryPath,
  finalizeHoldoutDatasetAttempt,
  loadOrInitValidationQuota,
  recordHoldoutDatasetAttemptStart,
  withFileLock
} from './quota.mjs'
import {
  reconcileLedgerState,
  writeAttemptReceipt
} from './reconcile.mjs'
import { createSandboxedReplayInvoke, detectSandboxBackend } from './sandbox.mjs'
import { runEvalJson } from './tools.mjs'

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex')
}

function sha256FileIfExists(filePath) {
  try {
    if (filePath && existsSync(filePath) && statSync(filePath).isFile()) {
      return sha256Hex(readFileSync(filePath))
    }
  } catch {
    // ignore
  }
  return null
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function withLedgerLock(archiveDir, fn) {
  const vaultDir = join(resolve(archiveDir), 'vault')
  return withFileLock(join(vaultDir, '.ledger.lock'), fn)
}

function runGit(cwd, args) {
  const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  const gitFlags = ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=', '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false']
  return spawnSync('git', [...gitFlags, ...args], {
    cwd,
    env: gitEnv,
    encoding: 'utf8',
    windowsHide: true
  })
}

function readGitWorkspaceStatus(wsDir) {
  if (!wsDir || !existsSync(join(wsDir, '.git'))) {
    return { headCommit: null, dirty: false }
  }
  const headRes = runGit(wsDir, ['rev-parse', 'HEAD'])
  const headCommit = headRes.status === 0 ? headRes.stdout.trim() || null : null
  const statusRes = runGit(wsDir, ['status', '--porcelain'])
  const dirty = statusRes.status === 0 ? statusRes.stdout.trim().length > 0 : false
  return { headCommit, dirty }
}

function initResearchWorkspace(archiveDir, { mode, workspaceDir, inheritFrom }) {
  if (!WORKSPACE_MODES.includes(mode)) {
    throw new Error(`Invalid workspace mode "${String(mode)}": expected one of ${WORKSPACE_MODES.join(', ')}`)
  }
  if (mode === 'ephemeral') {
    return {
      mode: 'ephemeral',
      dir: null,
      inheritedFrom: null,
      inheritedCommit: null,
      headCommit: null,
      dirty: false
    }
  }

  const wsDir = workspaceDir ? resolve(workspaceDir) : join(archiveDir, 'research-workspace')
  let inheritedFrom = null
  let inheritedCommit = null

  if (mode === 'inherit') {
    if (!inheritFrom) throw new Error('Workspace mode "inherit" requires inheritFrom directory path')
    const srcDir = resolve(inheritFrom)
    if (!existsSync(srcDir) || !statSync(srcDir).isDirectory()) {
      throw new Error(`Workspace inheritFrom directory not found: ${srcDir}`)
    }
    inheritedFrom = srcDir
    inheritedCommit = readGitWorkspaceStatus(srcDir).headCommit
    mkdirSync(wsDir, { recursive: true })
    for (const entry of readdirSync(srcDir)) {
      if (entry === '.git') continue
      cpSync(join(srcDir, entry), join(wsDir, entry), { recursive: true, force: true })
    }
  } else {
    mkdirSync(wsDir, { recursive: true })
  }

  if (!existsSync(join(wsDir, '.git'))) {
    const initRes = runGit(wsDir, ['init'])
    if (initRes.status !== 0) {
      throw new Error(`Failed to initialize git research-workspace at ${wsDir}: ${(initRes.stderr || '').trim()}`)
    }
    runGit(wsDir, ['config', 'user.name', 'dsh-rsi-workspace'])
    runGit(wsDir, ['config', 'user.email', 'rsi-workspace@local'])
    const gitignorePath = join(wsDir, '.gitignore')
    if (!existsSync(gitignorePath)) {
      writeTextAtomic(gitignorePath, '.tmp/\n*.tmp\n')
    }
    runGit(wsDir, ['add', '-A'])
    const msg = mode === 'inherit'
      ? `chore: inherit research workspace${inheritedCommit ? ` from ${inheritedCommit.slice(0, 12)}` : ''}`
      : 'chore: initialize persistent research workspace'
    const commitRes = runGit(wsDir, ['commit', '--allow-empty', '-m', msg])
    if (commitRes.status !== 0) {
      throw new Error(`Failed to create initial git commit in research-workspace at ${wsDir}: ${(commitRes.stderr || '').trim()}`)
    }
  }

  const { headCommit, dirty } = readGitWorkspaceStatus(wsDir)
  return {
    mode,
    dir: wsDir,
    inheritedFrom,
    inheritedCommit,
    headCommit,
    dirty
  }
}

function emptyUsageTotals() {
  return Object.fromEntries(USAGE_TOKEN_FIELDS.map(f => [f, 0]))
}

function addUsageInto(target, delta) {
  if (!isPlainObject(delta)) return false
  let complete = true
  for (const field of ['inputTokens', 'outputTokens']) {
    const v = finiteOrNull(delta[field])
    if (v === null || v < 0) complete = false
  }
  for (const field of USAGE_TOKEN_FIELDS) {
    if (delta[field] === undefined) continue
    const v = finiteOrNull(delta[field])
    if (v === null || v < 0) {
      target[field] = null
      complete = false
    } else if (target[field] !== null) {
      target[field] += v
    }
  }
  return complete
}

function createInitialCostLedger(config, { autonomous = true } = {}) {
  const defaultUntracked = config.budget.untrackedSources !== undefined
    ? [...config.budget.untrackedSources]
    : (autonomous ? ['external_research_agent_client'] : [])
  const researchUntracked = defaultUntracked.includes('external_research_agent_client')
  return {
    accountingComplete: !researchUntracked && Boolean(config.pricing),
    untrackedSources: defaultUntracked,
    hasPricingTable: Boolean(config.pricing),
    incompleteArms: 0,
    totals: {
      measuredUsd: researchUntracked ? null : 0,
      estimatedUsd: (!researchUntracked && config.pricing) ? 0 : null,
      observedFloorUsd: 0,
      reservedUsd: 0,
      hardCapUsd: config.budget.maxCostUsd ?? null
    },
    buckets: {
      researchAgent: {
        coverage: researchUntracked ? 'untracked' : 'none',
        measuredUsd: null,
        estimatedUsd: researchUntracked ? null : 0,
        modelCalls: researchUntracked ? null : 0,
        usage: researchUntracked ? null : emptyUsageTotals()
      },
      subjectCandidate: {
        coverage: 'none',
        measuredUsd: null,
        estimatedUsd: 0,
        observedFloorUsd: 0,
        replayArms: 0,
        complete: true,
        usage: emptyUsageTotals()
      },
      baseline: {
        coverage: 'none',
        measuredUsd: null,
        estimatedUsd: 0,
        observedFloorUsd: 0,
        replayArms: 0,
        complete: true,
        usage: emptyUsageTotals()
      },
      evaluatorJudge: {
        coverage: 'none',
        measuredUsd: null,
        estimatedUsd: 0,
        observedFloorUsd: 0,
        judgeCalls: 0,
        complete: true,
        usage: emptyUsageTotals()
      }
    }
  }
}

function recomputeCostTotals(cost, reservedUsd = 0) {
  let floor = 0
  let allBucketsComplete = cost.untrackedSources.length === 0 && cost.incompleteArms === 0
  let allMeasured = allBucketsComplete

  for (const bucket of Object.values(cost.buckets)) {
    if (bucket.coverage === 'untracked') {
      allBucketsComplete = false
      allMeasured = false
      continue
    }
    if (bucket.coverage === 'none') continue
    if (bucket.complete === false) {
      allBucketsComplete = false
      allMeasured = false
    }
    const bFloor = finiteOrNull(bucket.observedFloorUsd) ?? finiteOrNull(bucket.estimatedUsd) ?? finiteOrNull(bucket.measuredUsd) ?? 0
    floor += bFloor
    if (bucket.coverage !== 'measured' || finiteOrNull(bucket.measuredUsd) === null) {
      allMeasured = false
    }
    if (finiteOrNull(bucket.estimatedUsd) === null && finiteOrNull(bucket.measuredUsd) === null) {
      allBucketsComplete = false
    }
  }

  cost.accountingComplete = allBucketsComplete
  cost.totals.reservedUsd = Number(reservedUsd.toFixed(8))
  cost.totals.observedFloorUsd = Number(floor.toFixed(8))
  cost.totals.estimatedUsd = allBucketsComplete ? Number(floor.toFixed(8)) : null
  cost.totals.measuredUsd = (allBucketsComplete && allMeasured) ? Number(floor.toFixed(8)) : null
}

function computeAdditionalHoldoutObservedUsd(pricing, pendingArms, evalResults) {
  let usd = 0
  for (const item of pendingArms) {
    if (pricing && item.subagentComplete) {
      const c = computeUsageCostUsd(item.armUsage, item.armModel, pricing)
      if (c.usd !== null) usd += c.usd
    }
  }
  for (const entry of evalResults) {
    const jr = entry.evalCompare?.judgeResources
    if (!jr || !Number.isSafeInteger(jr.judgeCalls) || jr.judgeCalls <= 0) continue
    if (typeof jr.measuredUsd === 'number' && Number.isFinite(jr.measuredUsd)) {
      usd += jr.measuredUsd
    } else if (Array.isArray(jr.entries)) {
      for (const je of jr.entries) {
        if (typeof je.costUsd === 'number' && Number.isFinite(je.costUsd)) {
          usd += je.costUsd
        } else if (pricing) {
          const c = computeUsageCostUsd(je.usage, je.model, pricing)
          if (c.known && c.complete && c.usd !== null) usd += c.usd
        }
      }
    }
  }
  return usd
}

function settleArmCostAndTokens(ledger, item) {
  let armCostUsd = null
  let costComplete = item.subagentComplete
  if (ledger.config.pricing) {
    const c = computeUsageCostUsd(item.armUsage, item.armModel, ledger.config.pricing)
    armCostUsd = item.subagentComplete ? c.usd : null
    costComplete = item.subagentComplete && c.known && c.complete && c.usd !== null
  } else {
    costComplete = false
  }

  if (item.armTokens > (ledger.budget.settled.maxArmTokens ?? 0)) {
    ledger.budget.settled.maxArmTokens = item.armTokens
  }
  if (armCostUsd !== null && armCostUsd > (ledger.budget.settled.maxArmUsd ?? 0)) {
    ledger.budget.settled.maxArmUsd = armCostUsd
  }

  const targetBucket = item.armRole === 'baseline'
    ? ledger.cost.buckets.baseline
    : ledger.cost.buckets.subjectCandidate
  targetBucket.replayArms += 1
  const usageOk = addUsageInto(targetBucket.usage, item.armUsage)
  if (!item.subagentComplete || !usageOk) {
    ledger.budget.tokenAccountingComplete = false
  }
  if (!costComplete || !usageOk) {
    targetBucket.complete = false
    targetBucket.estimatedUsd = null
    targetBucket.coverage = 'untracked'
    ledger.cost.incompleteArms += 1
  } else {
    if (targetBucket.complete) {
      targetBucket.coverage = 'estimated'
    }
    if (targetBucket.estimatedUsd !== null && armCostUsd !== null) {
      targetBucket.estimatedUsd = Number((targetBucket.estimatedUsd + armCostUsd).toFixed(8))
    }
  }
  if (armCostUsd !== null) {
    targetBucket.observedFloorUsd = Number(((targetBucket.observedFloorUsd ?? 0) + armCostUsd).toFixed(8))
  }
  return { armCostUsd, costComplete }
}

function settleJudgeResourcesAndTokens(ledger, evalCompare) {
  const jr = evalCompare?.judgeResources
  if (!jr || !Number.isSafeInteger(jr.judgeCalls) || jr.judgeCalls <= 0) return 0
  let usdDelta = 0
  const jb = ledger.cost.buckets.evaluatorJudge
  jb.judgeCalls += jr.judgeCalls
  const usageOk = addUsageInto(jb.usage, jr.usage)
  if (!usageOk) {
    ledger.budget.tokenAccountingComplete = false
  }
  if (typeof jr.measuredUsd === 'number' && Number.isFinite(jr.measuredUsd)) {
    if (jb.complete) {
      jb.coverage = jb.coverage === 'estimated' ? 'estimated' : 'measured'
    }
    jb.measuredUsd = jb.complete && jb.coverage === 'measured'
      ? Number(((jb.measuredUsd ?? 0) + jr.measuredUsd).toFixed(8))
      : null
    jb.estimatedUsd = jb.complete ? Number(((jb.estimatedUsd ?? 0) + jr.measuredUsd).toFixed(8)) : null
    jb.observedFloorUsd = Number(((jb.observedFloorUsd ?? 0) + jr.measuredUsd).toFixed(8))
    usdDelta += jr.measuredUsd
  } else if (Array.isArray(jr.entries)) {
    if (jb.complete && ledger.config.pricing) {
      jb.coverage = 'estimated'
    }
    jb.measuredUsd = null
    for (const je of jr.entries) {
      if (typeof je.costUsd === 'number' && Number.isFinite(je.costUsd)) {
        if (jb.estimatedUsd !== null) jb.estimatedUsd = Number((jb.estimatedUsd + je.costUsd).toFixed(8))
        jb.observedFloorUsd = Number(((jb.observedFloorUsd ?? 0) + je.costUsd).toFixed(8))
        usdDelta += je.costUsd
        continue
      }
      if (!ledger.config.pricing) {
        jb.complete = false
        jb.coverage = 'untracked'
        jb.estimatedUsd = null
        ledger.cost.incompleteArms += 1
        continue
      }
      const c = computeUsageCostUsd(je.usage, je.model, ledger.config.pricing)
      if (!c.known || !c.complete || c.usd === null) {
        jb.complete = false
        jb.coverage = 'untracked'
        jb.estimatedUsd = null
        ledger.cost.incompleteArms += 1
      } else {
        if (jb.estimatedUsd !== null) jb.estimatedUsd = Number((jb.estimatedUsd + c.usd).toFixed(8))
        jb.observedFloorUsd = Number(((jb.observedFloorUsd ?? 0) + c.usd).toFixed(8))
        usdDelta += c.usd
      }
    }
  } else {
    jb.coverage = 'untracked'
    jb.complete = false
    jb.measuredUsd = null
    jb.estimatedUsd = null
    ledger.cost.incompleteArms += 1
  }
  return usdDelta
}

function computeSearchDatasetVersion(tasks) {
  const rows = tasks
    .map(t => ({
      id: t.id,
      sessionId: t.sessionId,
      at: t.at ?? null,
      turn: t.turn ?? null,
      targetMode: t.targetMode ?? 'root'
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
  return `sha256:${hashObject(rows)}`
}

function computeEvaluatorHashForTasks(tasks, aggregateConfig) {
  const specs = tasks
    .map(t => ({ id: t.id, specSha256: sha256FileIfExists(t.spec) }))
    .sort((a, b) => a.id.localeCompare(b.id))
  const aggPart = typeof aggregateConfig === 'string'
    ? { pathSha256: sha256FileIfExists(aggregateConfig) }
    : (aggregateConfig ?? null)
  return `sha256:${hashObject({ specs, aggPart })}`
}

function buildEvaluationContext({
  split,
  selectedTasks,
  canonicalTaskCount,
  datasetVersion,
  evaluatorHash,
  executionMode = 'checkpoint_fork',
  modelLock,
  baselineId,
  repeats,
  orderPolicy = 'fixed'
}) {
  const taskIds = selectedTasks.map(t => t.id).sort()
  const taskSetHash = `sha256:${hashObject(taskIds)}`
  const isCanonicalFullSplit = split === 'search' && taskIds.length === canonicalTaskCount
  const hashPayload = {
    split,
    datasetVersion,
    taskSetHash,
    evaluatorHash,
    executionMode,
    modelLock,
    baselineId: baselineId ?? null,
    ...(orderPolicy === 'balanced_block' && { orderPolicy })
  }
  const baseContextHash = `sha256:${hashObject(hashPayload)}`
  return {
    split,
    datasetVersion,
    taskSetHash,
    taskIds,
    taskCount: taskIds.length,
    isCanonicalFullSplit,
    evaluatorHash,
    executionMode,
    modelLock,
    baselineId: baselineId ?? null,
    repeats,
    ...(orderPolicy === 'balanced_block' && { orderPolicy }),
    baseContextHash
  }
}

function sanitizeCandidateForPublic(cand) {
  const { internalError: _internalError, ...rest } = cand
  return rest
}

function sanitizeExperimentForPublic(exp) {
  const pubBinding = exp.evidenceBinding ? sanitizeEvidenceBindingForPublic(exp.evidenceBinding) : undefined
  if (exp.split === 'validation') {
    return {
      id: exp.id,
      split: 'validation',
      candidateId: exp.candidateId,
      baselineId: exp.baselineId,
      status: exp.status,
      reason: exp.reason,
      taskCount: exp.taskCount,
      repeats: exp.repeats,
      modelConsistency: exp.modelConsistency ?? null,
      budgetExceeded: Boolean(exp.budgetExceeded),
      ...(exp.sanitizedEvalVerdict && { evalVerdict: exp.sanitizedEvalVerdict }),
      ...(exp.admissionDecision && { admissionDecision: exp.admissionDecision }),
      ...(pubBinding && { evidenceBinding: pubBinding }),
      metrics: exp.sanitizedValidationMetrics ?? null,
      budgetReceipt: exp.budgetReceipt,
      createdAt: exp.createdAt,
      finishedAt: exp.finishedAt
    }
  }
  return pubBinding ? { ...exp, evidenceBinding: pubBinding } : exp
}

function computeBudgetView(ledger) {
  const reservedReplayCalls = ledger.budget.activeReservations.reduce((s, r) => s + (r.replayCalls ?? 0), 0)
  const reservedArms = ledger.budget.activeReservations.reduce((s, r) => s + (r.arms ?? 0), 0)
  const reservedTokens = ledger.budget.activeReservations.reduce((s, r) => s + (r.tokens ?? 0), 0)
  const reservedUsd = ledger.budget.activeReservations.reduce((s, r) => s + (r.usd ?? 0), 0)
  const pendingReconciliationCount = [
    ...(ledger.budget.activeReservations ?? []),
    ...(ledger.verificationBudget?.activeReservations ?? [])
  ].filter((r, i, arr) => r && r.dispatchState === 'pending_reconciliation' && arr.findIndex(x => x?.id === r.id) === i).length
  const caps = ledger.budget.caps
  const settled = ledger.budget.settled
  const spentUsd = ledger.cost.totals.observedFloorUsd ?? 0
  const overageCandidates = Math.max(0, settled.candidates - caps.maxCandidates)
  const overageReplayCalls = Math.max(0, settled.replayCalls - caps.maxReplayCalls)
  const overageTokens = caps.maxTotalTokens !== null
    ? Math.max(0, settled.totalTokens - caps.maxTotalTokens)
    : 0
  const overageUsd = caps.maxCostUsd !== null
    ? Number(Math.max(0, spentUsd - caps.maxCostUsd).toFixed(8))
    : 0
  return {
    caps,
    settled: {
      ...settled,
      costUsd: Number(spentUsd.toFixed(8))
    },
    reserved: {
      activeCount: ledger.budget.activeReservations.length,
      pendingReconciliationCount,
      replayCalls: reservedReplayCalls,
      arms: reservedArms,
      tokens: reservedTokens,
      usd: Number(reservedUsd.toFixed(8))
    },
    remaining: {
      candidates: Math.max(0, caps.maxCandidates - settled.candidates),
      replayCalls: Math.max(0, caps.maxReplayCalls - settled.replayCalls - reservedReplayCalls),
      totalTokens: caps.maxTotalTokens !== null
        ? Math.max(0, caps.maxTotalTokens - settled.totalTokens - reservedTokens)
        : null,
      costUsd: caps.maxCostUsd !== null
        ? Number(Math.max(0, caps.maxCostUsd - spentUsd - reservedUsd).toFixed(8))
        : null,
      validationCalls: ledger.validationQuota ? ledger.validationQuota.remainingCalls : null
    },
    overage: {
      candidates: overageCandidates,
      replayCalls: overageReplayCalls,
      totalTokens: overageTokens,
      costUsd: overageUsd,
      exceeded: overageCandidates > 0 || overageReplayCalls > 0 || overageTokens > 0 || overageUsd > 1e-12
    },
    guarantee: {
      candidates: 'hard_pre_exec',
      replayCalls: 'hard_pre_exec',
      validationCalls: ledger.validationQuota ? 'hard_pre_exec' : 'unbounded',
      totalTokens: caps.maxTotalTokens !== null
        ? (ledger.budget.tokenAccountingComplete === false ? 'best_effort_incomplete_accounting' : 'bounded_per_task_post_arm')
        : 'unbounded',
      costUsd: caps.maxCostUsd !== null
        ? (ledger.cost.accountingComplete ? 'bounded_per_task_post_arm' : 'best_effort_incomplete_accounting')
        : 'unbounded'
    }
  }
}

function isLedgerAccountingComplete(ledger) {
  return ledger.budget?.tokenAccountingComplete !== false && ledger.cost?.accountingComplete !== false
}

function computeLedgerRoleCapabilities(archiveDir, ledger) {
  let vaultProtected = process.platform !== 'win32'
  if (vaultProtected && existsSync(join(archiveDir, 'vault'))) {
    try {
      const mode = statSync(join(archiveDir, 'vault')).mode & 0o777
      vaultProtected = (mode & 0o077) === 0
    } catch {
      vaultProtected = false
    }
  }
  return assessRoleCapabilities({
    sandboxInfo: ledger.sandbox,
    config: ledger.config,
    executionMode: 'checkpoint_fork',
    accountingComplete: isLedgerAccountingComplete(ledger),
    vaultProtected
  })
}

function syncLedgerViews(archiveDir, ledger) {
  const dir = resolve(archiveDir)
  const now = new Date().toISOString()
  ledger.updatedAt = now
  ledger.commitSeq = (Number.isSafeInteger(ledger.commitSeq) && ledger.commitSeq >= 0 ? ledger.commitSeq : 0) + 1
  if (!Array.isArray(ledger.settledAttemptIds)) ledger.settledAttemptIds = []
  if (!Array.isArray(ledger.reconciliationHistory)) ledger.reconciliationHistory = []

  const reservedUsd = ledger.budget.activeReservations.reduce((s, r) => s + (r.usd ?? 0), 0)
  recomputeCostTotals(ledger.cost, reservedUsd)

  ledger.roleCapabilities = computeLedgerRoleCapabilities(dir, ledger)
  ledger.frontierIds = computeParetoFrontier(ledger.candidates)
  const best = selectBestCandidate(ledger.candidates)
  ledger.bestCandidateId = best ? best.id : 'seed'

  const vaultLedgerPath = join(dir, 'vault', 'ledger.json')
  writeJsonAtomic(vaultLedgerPath, ledger)
  if (process.platform !== 'win32' && existsSync(vaultLedgerPath)) {
    try { chmodSync(vaultLedgerPath, 0o600) } catch { /* ignore */ }
  }

  const budgetView = computeBudgetView(ledger)
  const wsStatus = ledger.workspace.dir ? readGitWorkspaceStatus(ledger.workspace.dir) : { headCommit: null, dirty: false }
  ledger.workspace.headCommit = wsStatus.headCommit
  ledger.workspace.dirty = wsStatus.dirty

  const publicValidationQuota = ledger.validationQuota
    ? {
      validationDatasetHash: ledger.validationQuota.validationDatasetHash,
      quotaScope: ledger.validationQuota.quotaScope ?? (ledger.project ? 'project_dataset' : 'campaign_local'),
      crossCampaignProtected: ledger.validationQuota.crossCampaignProtected ?? Boolean(ledger.project),
      maxCalls: ledger.validationQuota.maxCalls,
      usedCalls: ledger.validationQuota.usedCalls,
      remainingCalls: ledger.validationQuota.remainingCalls
    }
    : null

  const publicCandidates = ledger.candidates.map(sanitizeCandidateForPublic)
  const publicState = {
    schemaVersion: 1,
    archiveVersion: 2,
    producer: 'dsh-agent-rsi/orchestrator',
    sourceCommitSeq: ledger.commitSeq,
    campaign: ledger.campaign,
    ...(ledger.project !== undefined && { project: ledger.project }),
    configHash: ledger.configHash,
    status: ledger.status,
    stopReason: ledger.stopReason,
    round: ledger.round,
    startedAt: ledger.startedAt,
    updatedAt: now,
    finishedAt: ledger.finishedAt,
    sandboxBackend: ledger.sandbox.backend,
    isolationLevel: ledger.sandbox.isolationLevel,
    roleCapabilities: ledger.roleCapabilities,
    workspace: {
      mode: ledger.workspace.mode,
      headCommit: ledger.workspace.headCommit,
      dirty: ledger.workspace.dirty,
      ...(ledger.workspace.inheritedFrom && { inheritedCommit: ledger.workspace.inheritedCommit })
    },
    canonicalSearchContextHash: ledger.canonicalSearchContextHash,
    searchTasks: ledger.config.tasks.map(t => ({
      id: t.id,
      sessionId: t.sessionId,
      targetMode: t.targetMode ?? 'root'
    })),
    bestCandidateId: ledger.bestCandidateId,
    frontierIds: ledger.frontierIds,
    budgetUsed: {
      rounds: ledger.round,
      candidates: ledger.budget.settled.candidates,
      replayCalls: ledger.budget.settled.replayCalls,
      consecutiveErrors: ledger.budget.settled.consecutiveErrors
    },
    budget: budgetView,
    cost: ledger.cost,
    validationQuota: publicValidationQuota,
    candidates: publicCandidates,
    experimentIndex: ledger.experiments.map(sanitizeExperimentForPublic)
  }

  writeJsonAtomic(join(dir, 'public', 'state.json'), publicState)

  const hostBudgetView = ledger.verificationBudget
    ? {
      ...budgetView,
      verification: {
        mode: ledger.verificationBudget.mode,
        caps: ledger.verificationBudget.caps,
        settled: ledger.verificationBudget.settled
      }
    }
    : budgetView

  // Host-level state.json keeps evalFreeze, reservedTasks, verificationBudget, and holdout for host verify/status/report.
  const hostState = {
    ...publicState,
    budget: hostBudgetView,
    evalFreeze: ledger.evalFreeze,
    reservedTasks: ledger.reservedTasks,
    ...(ledger.holdout !== undefined && { holdout: ledger.holdout })
  }
  writeJsonAtomic(join(dir, 'state.json'), hostState)
  const summaryPath = join(dir, 'summary.md')
  writeTextAtomic(summaryPath, renderArchiveSummaryMd(hostState, { archiveDir: dir, outPath: summaryPath }))
  return { publicState, hostState }
}

function ensureBudgetOverageFields(budget) {
  if (!budget || typeof budget !== 'object') return budget
  if (!budget.caps || !budget.settled) return budget
  const caps = budget.caps
  const settled = budget.settled
  const prev = budget.overage && typeof budget.overage === 'object' ? budget.overage : {}
  const candidates = caps.maxCandidates != null ? Math.max(0, (settled.candidates ?? 0) - caps.maxCandidates) : (prev.candidates ?? 0)
  const replayCalls = caps.maxReplayCalls != null ? Math.max(0, (settled.replayCalls ?? 0) - caps.maxReplayCalls) : (prev.replayCalls ?? 0)
  const totalTokens = caps.maxTotalTokens != null ? Math.max(0, (settled.totalTokens ?? 0) - caps.maxTotalTokens) : (prev.totalTokens ?? 0)
  const costUsd = caps.maxCostUsd != null
    ? Number(Math.max(0, (settled.costUsd ?? 0) - caps.maxCostUsd).toFixed(8))
    : (prev.costUsd ?? 0)
  return {
    ...budget,
    overage: {
      ...prev,
      candidates,
      replayCalls,
      totalTokens,
      costUsd,
      exceeded: candidates > 0 || replayCalls > 0 || totalTokens > 0 || costUsd > 1e-12
    }
  }
}

export function readHostLedgerStatusFields(archiveDir) {
  const dir = resolve(archiveDir)
  const ledgerPath = join(dir, 'vault', 'ledger.json')
  if (!existsSync(ledgerPath)) return null
  const ledger = readJson(ledgerPath)
  const budgetView = computeBudgetView(ledger)
  const hostBudgetView = ledger.verificationBudget
    ? {
      ...budgetView,
      verification: {
        mode: ledger.verificationBudget.mode,
        caps: ledger.verificationBudget.caps,
        settled: ledger.verificationBudget.settled
      }
    }
    : budgetView
  const publicValidationQuota = ledger.validationQuota
    ? {
      validationDatasetHash: ledger.validationQuota.validationDatasetHash,
      quotaScope: ledger.validationQuota.quotaScope ?? (ledger.project ? 'project_dataset' : 'campaign_local'),
      crossCampaignProtected: ledger.validationQuota.crossCampaignProtected ?? Boolean(ledger.project),
      maxCalls: ledger.validationQuota.maxCalls,
      usedCalls: ledger.validationQuota.usedCalls,
      remainingCalls: ledger.validationQuota.remainingCalls
    }
    : null
  return {
    budget: hostBudgetView,
    ...(ledger.cost !== undefined && { cost: ledger.cost }),
    ...(publicValidationQuota && { validationQuota: publicValidationQuota })
  }
}

function loadVaultLedger(archiveDir) {
  const dir = resolve(archiveDir)
  const ledgerPath = join(dir, 'vault', 'ledger.json')
  if (!existsSync(ledgerPath)) {
    throw new Error(`v2 ledger not found at ${ledgerPath} (initialize archive with "dsh-orchestrator init" first)`)
  }
  return { dir, ledgerPath, ledger: readJson(ledgerPath) }
}

function collectLedgerMaskedFiles(ledger) {
  const files = new Set()
  if (typeof ledger.configPath === 'string' && ledger.configPath) {
    files.add(ledger.configPath)
  }
  if (typeof ledger.holdoutConfigPath === 'string' && ledger.holdoutConfigPath) {
    files.add(ledger.holdoutConfigPath)
  }
  for (const entry of ledger.evalFreeze?.files ?? []) {
    if (entry?.path) files.add(entry.path)
  }
  for (const entry of ledger.holdoutFreeze?.files ?? []) {
    if (entry?.path) files.add(entry.path)
  }
  if (ledger.validationQuota?.quotaRegistryPath) {
    files.add(ledger.validationQuota.quotaRegistryPath)
  }
  for (const vt of ledger.config?.validation?.tasks ?? []) {
    if (vt?.spec) files.add(vt.spec)
  }
  for (const ht of ledger.config?.holdout?.tasks ?? []) {
    if (ht?.spec) files.add(ht.spec)
  }
  for (const aggPath of [
    ledger.config?.aggregateConfig,
    ledger.config?.validation?.aggregateConfig,
    ledger.config?.holdout?.aggregateConfig
  ]) {
    if (typeof aggPath === 'string' && aggPath) files.add(aggPath)
  }
  return [...files]
}

export function getLedgerSandboxContext(archiveDir) {
  const { dir, ledger } = loadVaultLedger(archiveDir)
  const roleCapabilities = ledger.roleCapabilities ?? computeLedgerRoleCapabilities(dir, ledger)
  return {
    archiveDir: dir,
    workspaceDir: ledger.workspace?.dir ?? join(dir, 'research-workspace'),
    workspaceMode: ledger.workspace?.mode ?? 'persistent',
    sandboxMode: ledger.sandbox?.requestedMode ?? 'auto',
    sandboxBackend: ledger.sandbox?.backend ?? 'unsafe_local',
    isolationLevel: ledger.sandbox?.isolationLevel ?? 'process_untrusted',
    requireIsolation: Boolean(ledger.sandbox?.requireIsolation),
    requiredCapabilities: ledger.config?.sandbox?.requiredCapabilities ?? [],
    roleCapabilities,
    maskedFiles: collectLedgerMaskedFiles(ledger)
  }
}

function findReservationInLedger(ledger, reservationId) {
  const fromMain = (ledger.budget?.activeReservations ?? []).find(r => r?.id === reservationId)
  if (fromMain) return fromMain
  return (ledger.verificationBudget?.activeReservations ?? []).find(r => r?.id === reservationId) ?? null
}

function markReservationDispatched(archiveDir, reservationId) {
  return withLedgerLock(archiveDir, () => {
    const { ledger } = loadVaultLedger(archiveDir)
    const found = findReservationInLedger(ledger, reservationId)
    if (!found) {
      const err = new Error(`STALE_RESERVATION_OWNER: reservation "${reservationId}" is no longer active before dispatch.`)
      err.code = 'STALE_RESERVATION_OWNER'
      throw err
    }
    const now = new Date().toISOString()
    for (const arr of [ledger.budget?.activeReservations, ledger.verificationBudget?.activeReservations]) {
      if (!Array.isArray(arr)) continue
      for (const item of arr) {
        if (item?.id === reservationId) {
          item.dispatchState = 'dispatched'
          item.dispatchedAt = now
        }
      }
    }
    ledger.commitSeq = (Number.isSafeInteger(ledger.commitSeq) && ledger.commitSeq >= 0 ? ledger.commitSeq : 0) + 1
    writeJsonAtomic(join(resolve(archiveDir), 'vault', 'ledger.json'), ledger)
  })
}

function recordAttemptReceiptIfOwned(archiveDir, reservationId, attemptId, payload) {
  return withLedgerLock(archiveDir, () => {
    const { ledger } = loadVaultLedger(archiveDir)
    const found = findReservationInLedger(ledger, reservationId)
    if (!found) {
      const err = new Error(`STALE_RESERVATION_OWNER: reservation "${reservationId}" (${attemptId}) is no longer active before recording receipt.`)
      err.code = 'STALE_RESERVATION_OWNER'
      throw err
    }
    writeAttemptReceipt(archiveDir, attemptId, payload)
    const now = new Date().toISOString()
    for (const arr of [ledger.budget?.activeReservations, ledger.verificationBudget?.activeReservations]) {
      if (!Array.isArray(arr)) continue
      for (const item of arr) {
        if (item?.id === reservationId) {
          item.dispatchState = 'receipt_recorded'
          item.receiptAttemptId = attemptId
          item.receiptRecordedAt = now
        }
      }
    }
    ledger.commitSeq = (Number.isSafeInteger(ledger.commitSeq) && ledger.commitSeq >= 0 ? ledger.commitSeq : 0) + 1
    writeJsonAtomic(join(resolve(archiveDir), 'vault', 'ledger.json'), ledger)
    return true
  })
}

function applyAttemptReceiptUnlocked(ledger, res, receipt) {
  if (!Array.isArray(ledger.settledAttemptIds)) ledger.settledAttemptIds = []
  const attemptId = receipt?.attemptId ?? res?.attemptId ?? res?.id
  if (!attemptId || ledger.settledAttemptIds.includes(attemptId)) return false
  const replayCalls = Number.isSafeInteger(receipt.actualReplayCalls) ? receipt.actualReplayCalls : 0
  const arms = Number.isSafeInteger(receipt.actualArms) ? receipt.actualArms : 0
  const tokens = Number.isFinite(receipt.actualTokens) ? receipt.actualTokens : 0
  const observedUsd = Number.isFinite(receipt.observedUsd) ? receipt.observedUsd : 0
  if (receipt.kind === 'holdout') {
    const alreadyRecorded = (ledger.holdoutHistory ?? []).some(h => h.attemptId === attemptId)
    if (!alreadyRecorded) {
      if (ledger.verificationBudget?.settled) {
        ledger.verificationBudget.settled.attempts = (ledger.verificationBudget.settled.attempts ?? 0) + 1
        ledger.verificationBudget.settled.replayCalls = (ledger.verificationBudget.settled.replayCalls ?? 0) + replayCalls
        ledger.verificationBudget.settled.arms = (ledger.verificationBudget.settled.arms ?? 0) + arms
        ledger.verificationBudget.settled.totalTokens = (ledger.verificationBudget.settled.totalTokens ?? 0) + tokens
        ledger.verificationBudget.settled.costUsd = Number(((ledger.verificationBudget.settled.costUsd ?? 0) + observedUsd).toFixed(8))
      }
      if ((receipt.verificationMode ?? res?.mode) === 'within_total') {
        ledger.budget.settled.replayCalls += replayCalls
        ledger.budget.settled.arms += arms
        ledger.budget.settled.totalTokens += tokens
        if (observedUsd > 0 && ledger.cost?.buckets?.subjectCandidate) {
          const b = ledger.cost.buckets.subjectCandidate
          if (b.coverage === 'none') b.coverage = 'estimated'
          b.replayArms = (b.replayArms ?? 0) + arms
          b.estimatedUsd = Number(((b.estimatedUsd ?? 0) + observedUsd).toFixed(8))
          b.observedFloorUsd = Number(((b.observedFloorUsd ?? 0) + observedUsd).toFixed(8))
        }
      }
      if (!Array.isArray(ledger.holdoutHistory)) ledger.holdoutHistory = []
      ledger.holdoutHistory.push({
        attemptId,
        candidateId: receipt.candidateId ?? res?.candidateId ?? null,
        status: receipt.status ?? 'error',
        verificationMode: receipt.verificationMode ?? res?.mode ?? 'within_total',
        verificationEligibility: receipt.verificationEligibility ?? 'unknown',
        reconciledFromReceipt: true,
        verifiedAt: receipt.recordedAt ?? new Date().toISOString()
      })
      if (receipt.quotaRegistryPath && receipt.registryKey && receipt.archiveDir) {
        finalizeHoldoutDatasetAttempt({
          quotaRegistryPath: receipt.quotaRegistryPath,
          registryKey: receipt.registryKey,
          attemptId,
          archiveDir: receipt.archiveDir,
          status: receipt.status ?? 'error',
          verificationEligibility: receipt.verificationEligibility ?? 'unknown'
        })
      }
    }
  } else {
    const expId = receipt.experimentId ?? attemptId
    if (!ledger.experiments.some(e => e.id === expId)) {
      ledger.budget.settled.experiments += 1
      ledger.budget.settled.replayCalls += replayCalls
      ledger.budget.settled.arms += arms
      ledger.budget.settled.totalTokens += tokens
      if (receipt.expStatus === 'error') {
        ledger.budget.settled.consecutiveErrors += 1
      } else if (receipt.expStatus === 'completed') {
        ledger.budget.settled.consecutiveErrors = 0
      }
      if (observedUsd > 0 && ledger.cost?.buckets?.subjectCandidate) {
        const b = ledger.cost.buckets.subjectCandidate
        if (b.coverage === 'none') b.coverage = 'estimated'
        b.replayArms = (b.replayArms ?? 0) + arms
        b.estimatedUsd = Number(((b.estimatedUsd ?? 0) + observedUsd).toFixed(8))
        b.observedFloorUsd = Number(((b.observedFloorUsd ?? 0) + observedUsd).toFixed(8))
      }
      ledger.experiments.push({
        id: expId,
        split: receipt.split ?? res?.split ?? 'search',
        candidateId: receipt.candidateId ?? res?.candidateId ?? null,
        baselineId: receipt.baselineId ?? 'seed',
        status: receipt.expStatus ?? 'error',
        reason: receipt.reason ?? 'Reconciled from persisted attempt receipt.',
        comparability: 'insufficient_evidence',
        canonicalEligible: false,
        budgetExceeded: Boolean(receipt.budgetExceeded),
        reconciledFromReceipt: true,
        taskCount: receipt.completedTaskCount ?? 0,
        repeats: receipt.repeats ?? 1,
        runIds: [],
        budgetReceipt: {
          reservationId: res?.id ?? null,
          settledReplayCalls: replayCalls,
          settledArms: arms,
          settledTokens: tokens,
          observedBatchUsd: Number(observedUsd.toFixed(8))
        },
        createdAt: receipt.startedAt ?? receipt.recordedAt ?? new Date().toISOString(),
        finishedAt: receipt.recordedAt ?? new Date().toISOString()
      })
    }
  }
  ledger.settledAttemptIds.push(attemptId)
  return true
}

function checkStaleReservationOnSettle(ledger, reservationId, attemptId) {
  if (!Array.isArray(ledger.settledAttemptIds)) ledger.settledAttemptIds = []
  if (ledger.settledAttemptIds.includes(attemptId)) {
    return { status: 'already_settled' }
  }
  const active = findReservationInLedger(ledger, reservationId)
  if (!active) {
    const reconciled = (ledger.reconciliationHistory ?? []).some(h => h.reservationId === reservationId || h.attemptId === attemptId)
    if (reconciled) {
      const err = new Error(`STALE_RESERVATION_OWNER: reservation "${reservationId}" (${attemptId}) was already reconciled by host.`)
      err.code = 'STALE_RESERVATION_OWNER'
      throw err
    }
  }
  return { status: 'owned' }
}

export function reconcileLedger(archiveDir, opts = {}) {
  const dir = resolve(archiveDir)
  return withLedgerLock(dir, () => {
    const { ledger } = loadVaultLedger(dir)
    const result = reconcileLedgerState(dir, ledger, {
      reservationId: opts.reservationId ?? null,
      resolution: opts.resolution ?? 'auto',
      note: opts.note ?? null,
      rebuildProjections: Boolean(opts.rebuildProjections),
      dryRun: Boolean(opts.dryRun),
      ownerCheck: opts.ownerCheck,
      settleReceipt: applyAttemptReceiptUnlocked,
      syncViews: syncLedgerViews,
      appendEvent: appendArchiveEvent
    })
    return {
      archive: dir,
      ...result,
      budget: computeBudgetView(ledger)
    }
  })
}

export function initLedger(loadedConfig, opts = {}) {
  const { config, configHash, configPath = null, holdoutConfigPath = null, baseDir } = loadedConfig
  const dir = resolve(opts.archiveDir)
  const ledgerPath = join(dir, 'vault', 'ledger.json')
  const topStatePath = join(dir, 'state.json')

  if (opts.resume && existsSync(ledgerPath)) {
    return withLedgerLock(dir, () => {
      const ledger = readJson(ledgerPath)
      if (ledger.configHash !== configHash) {
        throw new Error(`Archive configHash mismatch on resume: expected ${ledger.configHash}, got ${configHash}`)
      }
      if (ledger.evalFreeze) verifyEvalFreeze(ledger.evalFreeze)
      for (const cand of ledger.candidates) verifyHarnessSnapshot(cand)
      if (!Number.isSafeInteger(ledger.commitSeq) || ledger.commitSeq < 0) ledger.commitSeq = 0
      if (!Array.isArray(ledger.settledAttemptIds)) ledger.settledAttemptIds = []
      if (!Array.isArray(ledger.reconciliationHistory)) ledger.reconciliationHistory = []
      const hasSandboxUpdate =
        opts.sandboxMode !== undefined ||
        opts.requireIsolation !== undefined ||
        config.sandbox?.requireIsolation !== undefined
      const nextRequestedMode = opts.sandboxMode ?? ledger.sandbox?.requestedMode ?? config.sandbox?.mode ?? 'auto'
      const nextRequireIsolation = Boolean(
        opts.requireIsolation ?? config.sandbox?.requireIsolation ?? ledger.sandbox?.requireIsolation ?? false
      )
      if (hasSandboxUpdate || nextRequireIsolation) {
        const detectedSandbox = detectSandboxBackend(nextRequestedMode, { requireIsolation: nextRequireIsolation })
        ledger.sandbox = {
          requestedMode: nextRequestedMode,
          backend: detectedSandbox.backend,
          isolationLevel: detectedSandbox.isolationLevel,
          requireIsolation: nextRequireIsolation
        }
      }
      const nextRoleCaps = computeLedgerRoleCapabilities(dir, ledger)
      const reqCaps = config.sandbox?.requiredCapabilities ?? ledger.config?.sandbox?.requiredCapabilities ?? []
      if (reqCaps.length > 0) {
        enforceRequiredCapabilities(nextRoleCaps, reqCaps)
      }
      const reconciliation = reconcileLedgerState(dir, ledger, {
        resolution: 'auto',
        settleReceipt: applyAttemptReceiptUnlocked,
        syncViews: syncLedgerViews,
        appendEvent: appendArchiveEvent
      })
      const { publicState } = reconciliation.projectionsRebuilt
        ? { publicState: readJson(join(dir, 'public', 'state.json')) }
        : syncLedgerViews(dir, ledger)
      appendArchiveEvent(dir, { event: 'ledger_resumed', campaign: config.campaign, configHash })
      return {
        archive: dir,
        resumed: true,
        ...(reconciliation.actions.length > 0 && { reconciliation }),
        state: publicState,
        workspaceDir: ledger.workspace.dir
      }
    })
  }

  if (existsSync(ledgerPath) || existsSync(topStatePath)) {
    throw new Error(`Archive already exists at ${dir}. Pass --resume or choose a fresh directory.`)
  }

  const requestedSandboxMode = opts.sandboxMode ?? config.sandbox?.mode ?? 'auto'
  const requireIsolation = Boolean(opts.requireIsolation ?? config.sandbox?.requireIsolation ?? false)
  const detectedSandbox = detectSandboxBackend(requestedSandboxMode, { requireIsolation })
  const initialReqCaps = config.sandbox?.requiredCapabilities ?? []
  if (initialReqCaps.length > 0) {
    const preCaps = assessRoleCapabilities({
      sandboxInfo: { backend: detectedSandbox.backend, isolationLevel: detectedSandbox.isolationLevel },
      config,
      executionMode: 'checkpoint_fork',
      accountingComplete: true,
      vaultProtected: process.platform !== 'win32'
    })
    enforceRequiredCapabilities(preCaps, initialReqCaps)
  }

  mkdirSync(join(dir, 'vault', 'experiments'), { recursive: true })
  mkdirSync(join(dir, 'vault', 'runs'), { recursive: true })
  mkdirSync(join(dir, 'public', 'candidates'), { recursive: true })
  mkdirSync(join(dir, 'public', 'experiments'), { recursive: true })
  mkdirSync(join(dir, 'public', 'runs'), { recursive: true })
  mkdirSync(join(dir, 'wt'), { recursive: true })
  if (process.platform !== 'win32') {
    try { chmodSync(join(dir, 'vault'), 0o700) } catch { /* ignore */ }
  }

  const workspaceMode = opts.workspaceMode ?? config.workspace?.mode ?? 'persistent'
  const workspaceInfo = initResearchWorkspace(dir, {
    mode: workspaceMode,
    workspaceDir: opts.workspaceDir ?? config.workspace?.dir,
    inheritFrom: opts.inheritFrom ?? config.workspace?.inheritFrom
  })

  const freezeEnabled = config.mutation?.freezeEvalSpecs !== false
  const evalFreeze = freezeEnabled
    ? buildEvalFreezeManifest(config, { baseDir, includeHoldout: false })
    : null
  const holdoutFreeze = (freezeEnabled && config.holdout)
    ? buildEvalFreezeManifest({ tasks: [], holdout: config.holdout }, { baseDir, includeHoldout: true })
    : null
  if (evalFreeze) {
    writeJsonAtomic(join(dir, 'vault', 'eval-freeze.json'), evalFreeze)
  }

  const quotaRegistryPath = opts.quotaRegistryPath ?? config.sandbox?.quotaRegistryPath ?? defaultQuotaRegistryPath()
  const validationQuota = loadOrInitValidationQuota({
    quotaRegistryPath,
    project: config.project ?? null,
    campaign: config.campaign,
    validationCfg: config.validation ?? null,
    configuredMaxCalls: config.budget.maxValidationCalls ?? 5,
    resetValidationQuota: Boolean(opts.resetValidationQuota)
  })

  const initialMaskedFiles = collectLedgerMaskedFiles({
    configPath,
    holdoutConfigPath,
    evalFreeze,
    holdoutFreeze,
    validationQuota,
    config
  })
  const includeFiles = config.mutation?.includeFiles ?? []
  const seedHarnessDir = join(dir, 'public', 'candidates', 'seed', 'harness')
  const seedSnap = materializeHarnessSnapshot({
    archiveDir: dir,
    harnessRootDir: seedHarnessDir,
    baseDir,
    candidateId: 'seed',
    parentId: null,
    parentIds: [],
    variant: config.seedVariant ?? {},
    variantDelta: config.seedVariant ?? {},
    parentCandidate: null,
    includeFiles,
    forbiddenRoots: [join(dir, 'vault')],
    forbiddenFiles: initialMaskedFiles
  })

  const now = new Date().toISOString()
  const seedCandidate = {
    id: 'seed',
    name: 'seed',
    parentId: null,
    parentIds: [],
    round: 0,
    hypothesis: 'Baseline seed configuration.',
    variant: config.seedVariant ?? {},
    status: 'seed',
    canonicalEligible: true,
    reason: 'initial seed',
    metrics: null,
    contextMetrics: {},
    baselineId: null,
    harness: seedSnap.summary,
    complexity: seedSnap.complexity,
    reports: {},
    createdAt: now
  }
  writeJsonAtomic(join(dir, 'public', 'candidates', 'seed', 'candidate.json'), seedCandidate)

  const datasetVersion = computeSearchDatasetVersion(config.tasks)
  const searchEvaluatorHash = computeEvaluatorHashForTasks(config.tasks, config.aggregateConfig)
  const canonicalModelLock = {
    provider: config.seedVariant?.provider ?? null,
    model: config.seedVariant?.model ?? null
  }
  const canonicalContext = buildEvaluationContext({
    split: 'search',
    selectedTasks: config.tasks,
    canonicalTaskCount: config.tasks.length,
    datasetVersion,
    evaluatorHash: searchEvaluatorHash,
    executionMode: 'checkpoint_fork',
    modelLock: canonicalModelLock,
    baselineId: 'seed',
    repeats: config.repeats,
    orderPolicy: config.orderPolicy
  })

  const reservedTasks = [...config.tasks, ...(config.validation?.tasks ?? [])].map(t => ({
    id: t.id,
    sessionId: t.sessionId,
    ...(t.at !== undefined ? { at: t.at } : { turn: t.turn }),
    ...(t.store && { store: t.store })
  }))

  const ledger = {
    schemaVersion: 1,
    archiveVersion: 2,
    producer: 'dsh-agent-rsi/orchestrator',
    campaign: config.campaign,
    ...(config.project !== undefined && { project: config.project }),
    configHash,
    configPath,
    holdoutConfigPath,
    baseDir,
    config,
    status: 'running',
    stopReason: null,
    round: 0,
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    sandbox: {
      requestedMode: requestedSandboxMode,
      backend: detectedSandbox.backend,
      isolationLevel: detectedSandbox.isolationLevel,
      requireIsolation
    },
    workspace: workspaceInfo,
    datasetVersion,
    searchEvaluatorHash,
    canonicalModelLock,
    canonicalObservedModel: null,
    canonicalObservedProvider: null,
    canonicalTaskSetHash: canonicalContext.taskSetHash,
    canonicalSearchContextHash: canonicalContext.baseContextHash,
    evalFreeze,
    holdoutFreeze,
    reservedTasks,
    validationQuota,
    verificationPlan: config.verificationPlan ?? null,
    preRegisteredHoldout: config.holdout
      ? {
        holdoutDatasetHash: computeHoldoutDatasetHash(config.holdout),
        repeats: config.holdout.repeats,
        targetRule: 'best_admitted',
        registeredAt: now
      }
      : null,
    holdoutHistory: [],
    commitSeq: 0,
    settledAttemptIds: [],
    reconciliationHistory: [],
    counters: {
      nextExperimentSeq: 1,
      nextRunSeq: 1,
      nextHoldoutAttemptSeq: 1
    },
    verificationBudget: {
      mode: config.budget.verification?.mode ?? 'within_total',
      caps: {
        maxHoldoutAttempts: config.budget.verification?.maxHoldoutAttempts ?? null,
        maxReplayCalls: config.budget.verification?.maxReplayCalls ?? null,
        maxTotalTokens: config.budget.verification?.maxTotalTokens ?? null,
        maxCostUsd: config.budget.verification?.maxCostUsd ?? null
      },
      settled: {
        attempts: 0,
        replayCalls: 0,
        arms: 0,
        totalTokens: 0,
        costUsd: 0
      },
      activeReservations: []
    },
    budget: {
      tokenAccountingComplete: true,
      caps: {
        maxCandidates: config.budget.maxCandidates,
        maxReplayCalls: config.budget.maxReplayCalls,
        maxConsecutiveErrors: config.budget.maxConsecutiveErrors,
        maxTotalTokens: config.budget.maxTotalTokens ?? null,
        maxCostUsd: config.budget.maxCostUsd ?? null,
        maxValidationCalls: validationQuota ? validationQuota.maxCalls : 0
      },
      settled: {
        candidates: 0,
        experiments: 0,
        replayCalls: 0,
        arms: 0,
        totalTokens: 0,
        maxArmTokens: 0,
        maxArmUsd: 0,
        consecutiveErrors: 0
      },
      activeReservations: []
    },
    cost: createInitialCostLedger(config, { autonomous: true }),
    bestCandidateId: 'seed',
    frontierIds: ['seed'],
    candidates: [seedCandidate],
    experiments: [],
    runs: []
  }

  const { publicState } = withLedgerLock(dir, () => syncLedgerViews(dir, ledger))
  appendArchiveEvent(dir, {
    event: 'ledger_initialized',
    campaign: config.campaign,
    ...(config.project !== undefined && { project: config.project }),
    configHash,
    workspaceMode: workspaceInfo.mode,
    sandboxBackend: detectedSandbox.backend,
    isolationLevel: detectedSandbox.isolationLevel
  })

  return {
    archive: dir,
    resumed: false,
    state: publicState,
    workspaceDir: workspaceInfo.dir
  }
}

function validateWorkspaceRefInput(rawRef, ledgerWorkspace) {
  let explicit = {}
  if (rawRef !== undefined && rawRef !== null) {
    if (!isPlainObject(rawRef)) throw new Error('Invalid workspaceRef: expected object')
    for (const k of Object.keys(rawRef)) {
      if (k !== 'gitCommit' && k !== 'notesRef' && k !== 'dirty') {
        throw new Error(`Unknown workspaceRef key: ${k}`)
      }
    }
    if (rawRef.gitCommit !== undefined) {
      explicit.gitCommit = assertNonEmptyString(rawRef.gitCommit, 'workspaceRef.gitCommit').trim()
    }
    if (rawRef.notesRef !== undefined) {
      explicit.notesRef = assertNonEmptyString(rawRef.notesRef, 'workspaceRef.notesRef').trim()
    }
    if (rawRef.dirty !== undefined) {
      if (typeof rawRef.dirty !== 'boolean') throw new Error('Invalid workspaceRef.dirty: expected boolean')
      explicit.dirty = rawRef.dirty
    }
  }
  const live = ledgerWorkspace?.dir ? readGitWorkspaceStatus(ledgerWorkspace.dir) : { headCommit: null, dirty: false }
  return {
    mode: ledgerWorkspace?.mode ?? 'ephemeral',
    gitCommit: explicit.gitCommit ?? live.headCommit ?? null,
    headCommit: live.headCommit ?? null,
    dirty: explicit.dirty ?? live.dirty,
    ...(explicit.notesRef !== undefined && { notesRef: explicit.notesRef })
  }
}

export function registerCandidate(archiveDir, request, {
  tools,
  isAgentChannel = false,
  agentWorkspaceDir = null
} = {}) {
  const dir = resolve(archiveDir)
  return withLedgerLock(dir, () => {
    const { ledger } = loadVaultLedger(dir)
    if (ledger.evalFreeze) verifyEvalFreeze(ledger.evalFreeze)

    const name = validateCandidateName(request.name)
    if (ledger.candidates.some(c => c.id === name)) {
      throw new Error(`Candidate "${name}" is already registered in archive`)
    }
    if (ledger.budget.settled.candidates >= ledger.budget.caps.maxCandidates) {
      const err = new Error(`Candidate budget exhausted (${ledger.budget.settled.candidates}/${ledger.budget.caps.maxCandidates})`)
      err.code = 'BUDGET_INSUFFICIENT'
      throw err
    }

    let parentIds
    if (request.parentIds !== undefined) {
      if (!Array.isArray(request.parentIds)) throw new Error('Invalid parentIds: expected array of candidate IDs')
      const seen = new Set()
      parentIds = []
      for (let i = 0; i < request.parentIds.length; i++) {
        const pid = assertNonEmptyString(request.parentIds[i], `parentIds[${i}]`)
        if (!seen.has(pid)) {
          seen.add(pid)
          parentIds.push(pid)
        }
      }
    } else if (request.parentId !== undefined && request.parentId !== null) {
      parentIds = [assertNonEmptyString(request.parentId, 'parentId')]
    } else {
      parentIds = ['seed']
    }

    const parentCandidates = parentIds.map(pid => {
      const found = ledger.candidates.find(c => c.id === pid)
      if (!found) throw new Error(`Unknown parent candidate "${pid}"`)
      verifyHarnessSnapshot(found)
      return found
    })
    const primaryParent = parentCandidates[0] ?? null
    const primaryParentId = primaryParent?.id ?? null

    const hypothesis = request.hypothesis !== undefined && request.hypothesis !== null
      ? assertNonEmptyString(request.hypothesis, 'hypothesis')
      : null

    const effectiveWorkspaceDir = agentWorkspaceDir
      ? resolve(agentWorkspaceDir)
      : (ledger.workspace?.dir ? resolve(ledger.workspace.dir) : null)
    if (isAgentChannel && request.variant?.patch !== undefined && !effectiveWorkspaceDir) {
      const err = new Error('Permission denied: variant.patch on the Research Agent channel requires an active research workspace')
      err.code = 'PERMISSION_DENIED'
      throw err
    }

    const patchBaseDir = effectiveWorkspaceDir ?? ledger.baseDir ?? process.cwd()
    if (isAgentChannel && request.variant?.patch !== undefined) {
      if (typeof request.variant.patch !== 'string' || !request.variant.patch.trim()) {
        throw new Error('Invalid variant.patch: expected non-empty file path string')
      }
    }
    const variantDelta = validateVariant(request.variant ?? {}, { baseDir: patchBaseDir })
    const candVariant = effectiveVariant(primaryParent?.variant ?? {}, variantDelta)
    const workspaceRef = validateWorkspaceRefInput(
      request.workspaceRef,
      effectiveWorkspaceDir ? { ...ledger.workspace, dir: effectiveWorkspaceDir } : ledger.workspace
    )

    const pubCandDir = join(dir, 'public', 'candidates', name)
    const harnessRootDir = join(pubCandDir, 'harness')
    const includeFiles = ledger.config.mutation?.includeFiles ?? []
    const maskedFiles = collectLedgerMaskedFiles(ledger)

    let record
    try {
      mkdirSync(pubCandDir, { recursive: true })
      const snap = materializeHarnessSnapshot({
        archiveDir: dir,
        harnessRootDir,
        baseDir: patchBaseDir,
        candidateId: name,
        parentId: primaryParentId,
        parentIds,
        variant: candVariant,
        variantDelta,
        parentCandidate: primaryParent,
        includeFiles,
        allowedPatchRoot: isAgentChannel ? effectiveWorkspaceDir : null,
        forbiddenRoots: [join(dir, 'vault')],
        forbiddenFiles: maskedFiles
      })

      const seedCandidate = ledger.candidates.find(c => c.id === 'seed') ?? null
      const defaultBaselineId = ledger.config.baselineMode === 'parent'
        ? (primaryParentId ?? 'seed')
        : 'seed'

      const now = new Date().toISOString()
      record = {
        id: name,
        name,
        parentId: primaryParentId,
        parentIds,
        baselineId: defaultBaselineId,
        round: ledger.round,
        hypothesis,
        workspaceRef,
        variant: candVariant,
        variantDelta,
        status: 'registered',
        canonicalEligible: false,
        reason: 'Registered (awaiting eval-step).',
        metrics: null,
        contextMetrics: {},
        harness: snap.summary,
        complexity: snap.complexity,
        reports: {},
        createdAt: now
      }

      // 0-token structural mutation trust-region check against primary parent.
      if (ledger.config.mutation) {
        const parentManifest = primaryParent ? verifyHarnessSnapshot(primaryParent) : { files: [], filesHash: '' }
        const mutation = evaluateMutationBudget({
          mutationCfg: ledger.config.mutation,
          parentVariant: primaryParent?.variant ?? {},
          candVariant,
          parentManifest,
          candManifest: snap.manifest,
          parentHarnessDir: primaryParent?.harness?.dir ?? null,
          candHarnessDir: snap.harnessDir
        })
        record.mutation = mutation
        if (!mutation.passed) {
          record.status = 'rejected'
          record.stage = 'mutation'
          record.reason = `Mutation budget exceeded: ${mutation.violations.join('; ')}`
        }
      }

      // 0-token L0 deterministic preflight check.
      if (record.status === 'registered' && ledger.config.preflight) {
        if (typeof tools?.runPreflightCheck !== 'function') {
          throw new Error('Campaign config specifies preflight checks, but tools.runPreflightCheck is not provided')
        }
        const baselineCand = ledger.candidates.find(c => c.id === defaultBaselineId) ?? seedCandidate
        const baseManifest = baselineCand?.harness ? verifyHarnessSnapshot(baselineCand) : null
        const baselineExecVariant = {
          ...(baselineCand?.variant ?? {}),
          ...(baseManifest?.patchSnapshotRelPath && { patch: join(baselineCand.harness.dir, baseManifest.patchSnapshotRelPath) })
        }
        const { summary, firstFail, firstError } = runPreflightStage({
          archiveDir: dir,
          candDir: pubCandDir,
          baseDir: ledger.baseDir ?? process.cwd(),
          config: ledger.config,
          record,
          parentCandidate: primaryParent,
          baselineCandidate: baselineCand,
          baselineVariant: baselineExecVariant,
          candVariant: snap.execVariant,
          round: ledger.round,
          tools
        })
        if (ledger.evalFreeze) verifyEvalFreeze(ledger.evalFreeze)
        verifyHarnessSnapshot(record)
        record.preflight = summary
        if (summary.status === 'fail') {
          record.status = 'rejected'
          record.stage = 'preflight'
          record.reason = `Preflight failed (${firstFail.name}): ${firstFail.reason}`
        } else if (summary.status === 'error') {
          record.status = 'error'
          record.stage = 'preflight'
          record.reason = `Preflight error (${firstError.name}): ${firstError.reason}`
        }
      }

      writeJsonAtomic(join(pubCandDir, 'candidate.json'), sanitizeCandidateForPublic(record))
    } catch (err) {
      rmSync(pubCandDir, { recursive: true, force: true })
      throw err
    }

    ledger.candidates.push(record)
    ledger.budget.settled.candidates += 1
    const { publicState } = syncLedgerViews(dir, ledger)
    appendArchiveEvent(dir, {
      event: 'candidate_registered',
      candidateId: record.id,
      parentIds: record.parentIds,
      status: record.status,
      ...(record.stage && { stage: record.stage }),
      manifestHash: record.harness.manifestHash
    })

    return {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/orchestrator',
      action: 'register',
      archive: dir,
      candidate: sanitizeCandidateForPublic(record),
      budget: publicState.budget
    }
  })
}

function resolveExecVariantFromSnapshot(candidate) {
  const base = { ...(candidate.variant ?? {}) }
  if (candidate.harness) {
    const manifest = verifyHarnessSnapshot(candidate)
    if (manifest?.patchSnapshotRelPath) {
      base.patch = join(candidate.harness.dir, manifest.patchSnapshotRelPath)
    }
  }
  return base
}

function estimateReservationTokens(ledger, worstArms) {
  if (ledger.budget.caps.maxTotalTokens === null) return 0
  const settledArms = ledger.budget.settled.arms
  const settledTokens = ledger.budget.settled.totalTokens ?? 0
  if (settledArms > 0 && settledTokens > 0) {
    const avgPerArm = settledTokens / settledArms
    const peakPerArm = ledger.budget.settled.maxArmTokens ?? 0
    return Math.ceil(Math.max(avgPerArm * 1.25, peakPerArm) * worstArms)
  }
  return Math.max(0, worstArms)
}

function estimateReservationUsd(ledger, modelId, worstArms) {
  if (ledger.budget.caps.maxCostUsd === null) return 0
  const settledArms = ledger.budget.settled.arms
  const spent = ledger.cost.totals.observedFloorUsd ?? 0
  if (settledArms > 0 && spent > 0) {
    const avgPerArm = spent / settledArms
    const peakPerArm = ledger.budget.settled.maxArmUsd ?? 0
    return Number((Math.max(avgPerArm * 1.25, peakPerArm) * worstArms).toFixed(8))
  }
  if (ledger.config.pricing) {
    // Minimal initial probe floor (500 input + 250 output tokens per arm) before empirical arm cost is known.
    const probe = computeUsageCostUsd(
      { inputTokens: 500, outputTokens: 250 },
      modelId,
      ledger.config.pricing
    )
    if (probe.usd !== null) {
      return Number((probe.usd * worstArms).toFixed(8))
    }
  }
  return 0
}

function computeJudgeDelta(evalCompare, pricing) {
  const jr = evalCompare?.judgeResources
  if (!jr || !Number.isSafeInteger(jr.judgeCalls) || jr.judgeCalls <= 0) {
    return { tokens: 0, usd: 0 }
  }
  const tokens = sumTokensFromUsage(jr.usage)
  let usd = 0
  if (typeof jr.measuredUsd === 'number' && Number.isFinite(jr.measuredUsd)) {
    usd += jr.measuredUsd
  } else if (Array.isArray(jr.entries)) {
    for (const je of jr.entries) {
      if (typeof je.costUsd === 'number' && Number.isFinite(je.costUsd)) {
        usd += je.costUsd
      } else if (pricing) {
        const c = computeUsageCostUsd(je.usage, je.model, pricing)
        if (c.usd !== null) usd += c.usd
      }
    }
  }
  return { tokens, usd }
}

function loadMergedAggregateConfig(rawAggregateConfig, { mergeTaskBatches = false } = {}) {
  if (!mergeTaskBatches) return rawAggregateConfig ?? undefined
  if (!rawAggregateConfig) return { version: 1, merge_task_batches: true }
  if (isPlainObject(rawAggregateConfig)) {
    return { ...rawAggregateConfig, merge_task_batches: true }
  }
  if (typeof rawAggregateConfig === 'string') {
    const text = readFileSync(rawAggregateConfig, 'utf8').replace(/^\uFEFF/, '')
    const parsed = /\.json$/i.test(rawAggregateConfig) ? JSON.parse(text) : parseYaml(text)
    if (!isPlainObject(parsed)) throw new Error(`Invalid aggregateConfig file: ${rawAggregateConfig}`)
    return { ...parsed, merge_task_batches: true }
  }
  return { version: 1, merge_task_batches: true }
}

function extractFailedEvaluatorsForArm(evalArm, evalComp = null) {
  const failed = new Set()
  if (Array.isArray(evalArm?.evaluators)) {
    for (const ev of evalArm.evaluators) {
      if ((ev?.verdict?.status === 'fail' || ev?.verdict?.status === 'error') && ev.id) {
        failed.add(ev.id)
      }
    }
  }
  if (Array.isArray(evalComp?.pairwise)) {
    for (const pw of evalComp.pairwise) {
      if ((pw?.verdict?.status === 'fail' || pw?.verdict?.status === 'error') && pw.id) {
        failed.add(pw.id)
      }
    }
  }
  return [...failed]
}

function sumTokensFromUsage(usage) {
  if (!isPlainObject(usage)) return 0
  let total = 0
  for (const f of USAGE_TOKEN_FIELDS) {
    const v = finiteOrNull(usage[f])
    if (v !== null && v > 0) total += v
  }
  return total
}

function classifyComparability({ ledger, cand = null, evaluationContext, candMetrics, isCalibration, modelCheck = null }) {
  if (isCalibration) {
    if (modelCheck?.status === 'mismatch') return 'incomparable'
    return (candMetrics?.errorCount ?? 0) > 0 ? 'insufficient_evidence' : 'subset_paired'
  }
  const obsModelMismatch = ledger.canonicalObservedModel !== null && ledger.canonicalObservedModel !== undefined && (
    (modelCheck?.observedModels?.candidate ?? []).some(m => m !== ledger.canonicalObservedModel) ||
    (modelCheck?.observedModels?.baseline ?? []).some(m => m !== ledger.canonicalObservedModel)
  )
  const obsProviderMismatch = ledger.canonicalObservedProvider !== null && ledger.canonicalObservedProvider !== undefined && (
    (modelCheck?.observedProviders?.candidate ?? []).some(p => p !== ledger.canonicalObservedProvider) ||
    (modelCheck?.observedProviders?.baseline ?? []).some(p => p !== ledger.canonicalObservedProvider)
  )
  if (
    evaluationContext.datasetVersion !== ledger.datasetVersion ||
    evaluationContext.evaluatorHash !== ledger.searchEvaluatorHash ||
    evaluationContext.executionMode !== 'checkpoint_fork' ||
    (evaluationContext.modelLock.model ?? null) !== (ledger.canonicalModelLock.model ?? null) ||
    (evaluationContext.modelLock.provider ?? null) !== (ledger.canonicalModelLock.provider ?? null) ||
    modelCheck?.status === 'mismatch' ||
    modelCheck?.crossArmModelDrift === true ||
    obsModelMismatch ||
    obsProviderMismatch
  ) {
    return 'incomparable'
  }
  if (!candMetrics || (candMetrics.errorCount ?? 0) > 0) {
    return 'insufficient_evidence'
  }
  const expectedBaselineId = ledger.config?.baselineMode === 'parent'
    ? (cand?.parentId ?? 'seed')
    : 'seed'
  const matchesFullTaskSet = ledger.canonicalTaskSetHash
    ? evaluationContext.taskSetHash === ledger.canonicalTaskSetHash
    : Boolean(evaluationContext.isCanonicalFullSplit)
  if (
    evaluationContext.split === 'search' &&
    matchesFullTaskSet &&
    evaluationContext.baselineId === expectedBaselineId
  ) {
    return 'canonical_full'
  }
  if (evaluationContext.taskCount < 2 && evaluationContext.repeats < 2) {
    return 'insufficient_evidence'
  }
  return 'subset_paired'
}

export function runEvalStep(archiveDir, request, { tools, useSandbox = true, rawToolOpts = {} } = {}) {
  const dir = resolve(archiveDir)
  const split = request.split !== undefined ? request.split : 'search'
  if (!EXPERIMENT_SPLITS.includes(split)) {
    throw new Error(`Invalid split "${String(split)}": expected one of ${EXPERIMENT_SPLITS.join(', ')}`)
  }
  const candidateId = assertNonEmptyString(request.candidateId, 'candidateId')
  const mergePriorRuns = request.mergePriorRuns !== false

  // Phase 1: Atomic validation, quota check, and 2-phase budget reservation under lock.
  const prepared = withLedgerLock(dir, () => {
    const { ledger } = loadVaultLedger(dir)
    if (ledger.evalFreeze) verifyEvalFreeze(ledger.evalFreeze)
    if (ledger.holdoutFreeze) verifyEvalFreeze(ledger.holdoutFreeze)
    const reqCaps = ledger.config?.sandbox?.requiredCapabilities ?? []
    if (reqCaps.length > 0) {
      enforceRequiredCapabilities(computeLedgerRoleCapabilities(dir, ledger), reqCaps)
    }

    const cand = ledger.candidates.find(c => c.id === candidateId)
    if (!cand) throw new Error(`Candidate "${candidateId}" not found in archive`)
    if ((cand.stage === 'mutation' || cand.stage === 'preflight') && (cand.status === 'rejected' || cand.status === 'error')) {
      throw new Error(`Cannot evaluate candidate "${candidateId}": failed ${cand.stage} gate (${cand.reason})`)
    }
    verifyHarnessSnapshot(cand)

    const defaultRepeats = split === 'validation'
      ? (ledger.config.validation?.repeats ?? ledger.config.repeats)
      : ledger.config.repeats
    const repeats = request.repeats !== undefined ? request.repeats : defaultRepeats
    if (!Number.isSafeInteger(repeats) || repeats < 1 || repeats > 20) {
      throw new Error('Invalid repeats: expected integer between 1 and 20')
    }

    const isCalibration =
      split === 'search' &&
      candidateId === 'seed' &&
      (request.calibration === true || request.baselineId === null || request.baselineId === undefined)
    if (isCalibration && repeats < 2) {
      throw new Error('A/A noise calibration on "seed" requires repeats >= 2 (or pass baselineId explicitly)')
    }
    if (!isCalibration && candidateId === 'seed') {
      throw new Error('Evaluating "seed" only supports A/A noise calibration (omit baselineId and set repeats >= 2)')
    }

    let baselineCand = null
    let baselineId = null
    if (!isCalibration) {
      if (split === 'validation') {
        if (!ledger.config.validation) throw new Error('Validation split is not configured in campaign config')
        baselineId = ledger.config.validation.baselineMode === 'parent'
          ? (cand.parentId ?? 'seed')
          : 'seed'
      } else {
        baselineId = request.baselineId !== undefined
          ? assertNonEmptyString(request.baselineId, 'baselineId')
          : (cand.baselineId ?? 'seed')
      }
      if (baselineId === candidateId) {
        throw new Error(`baselineId "${baselineId}" cannot be identical to candidateId`)
      }
      baselineCand = ledger.candidates.find(c => c.id === baselineId)
      if (!baselineCand) throw new Error(`Baseline candidate "${baselineId}" not found in archive`)
      verifyHarnessSnapshot(baselineCand)
    }

    let selectedTasks
    let ignoredCustomTasks = false
    if (split === 'validation') {
      selectedTasks = [...ledger.config.validation.tasks]
      if (request.tasks !== undefined) ignoredCustomTasks = true
    } else if (request.tasks !== undefined) {
      if (!Array.isArray(request.tasks) || request.tasks.length === 0) {
        throw new Error('Invalid tasks: expected non-empty array of search task IDs')
      }
      const byId = new Map(ledger.config.tasks.map(t => [t.id, t]))
      const seen = new Set()
      selectedTasks = request.tasks.map((tid, idx) => {
        assertNonEmptyString(tid, `tasks[${idx}]`)
        if (!byId.has(tid)) throw new Error(`Unknown search task ID "${tid}"`)
        if (seen.has(tid)) throw new Error(`Duplicate task ID "${tid}" in eval-step request`)
        seen.add(tid)
        return byId.get(tid)
      })
    } else {
      selectedTasks = [...ledger.config.tasks]
    }

    if (ledger.sandbox?.requireIsolation && tools?.__isDefaultCliTools && ledger.sandbox.backend !== 'bwrap') {
      const err = new Error(
        `Sandbox isolation is required (sandbox.requireIsolation=true), but resolved backend "${ledger.sandbox.backend}" does not provide enforced OS isolation yet for eval-step`
      )
      err.code = 'ISOLATION_REQUIRED'
      throw err
    }
    if (useSandbox && tools?.__isDefaultCliTools && ledger.sandbox?.backend === 'container') {
      throw new Error('Container sandbox execution requires an explicit container image wrapper; use sandbox.mode="bwrap" or "auto"')
    }

    const armsPerTask = isCalibration ? 1 : 2
    const worstReplayCalls = selectedTasks.length
    const worstArms = selectedTasks.length * repeats * armsPerTask
    const activeModel = cand.variant?.model ?? ledger.config.seedVariant?.model ?? null
    const reserveTokens = estimateReservationTokens(ledger, worstArms)
    const reserveUsd = estimateReservationUsd(ledger, activeModel, worstArms)

    const budgetView = computeBudgetView(ledger)
    if (worstReplayCalls > budgetView.remaining.replayCalls) {
      const err = new Error(
        `Budget insufficient: requires ${worstReplayCalls} replay calls, only ${budgetView.remaining.replayCalls} remaining`
      )
      err.code = 'BUDGET_INSUFFICIENT'
      throw err
    }
    if (budgetView.caps.maxTotalTokens !== null) {
      if (budgetView.remaining.totalTokens <= 0 || reserveTokens > budgetView.remaining.totalTokens) {
        const err = new Error(
          `Token budget insufficient: estimated reservation ${reserveTokens} tokens exceeds remaining ${budgetView.remaining.totalTokens} tokens (cap: ${budgetView.caps.maxTotalTokens})`
        )
        err.code = 'BUDGET_INSUFFICIENT'
        throw err
      }
    }
    if (budgetView.caps.maxCostUsd !== null) {
      if (budgetView.remaining.costUsd <= 0 || reserveUsd > budgetView.remaining.costUsd + 1e-12) {
        const err = new Error(
          `Cost budget insufficient: estimated reservation $${reserveUsd.toFixed(6)} exceeds remaining $${budgetView.remaining.costUsd.toFixed(6)}`
        )
        err.code = 'BUDGET_INSUFFICIENT'
        throw err
      }
    }

    const budgetBaseline = {
      settledTokensBefore: ledger.budget.settled.totalTokens ?? 0,
      otherReservedTokens: budgetView.reserved.tokens ?? 0,
      settledUsdBefore: ledger.cost.totals.observedFloorUsd ?? 0,
      otherReservedUsd: budgetView.reserved.usd ?? 0,
      maxTotalTokens: budgetView.caps.maxTotalTokens,
      maxCostUsd: budgetView.caps.maxCostUsd
    }

    // Consume validation quota BEFORE releasing lock so aborted probes still consume 1 quota call.
    if (split === 'validation') {
      ledger.validationQuota = consumeOneValidationCall(ledger.validationQuota)
    }

    const expSeq = ledger.counters.nextExperimentSeq++
    const experimentId = `exp-${String(expSeq).padStart(4, '0')}`
    const reservationId = `res-${randomUUID()}`
    ledger.budget.activeReservations.push({
      id: reservationId,
      attemptId: experimentId,
      experimentId,
      kind: 'eval_step',
      dispatchState: 'reserved',
      ownerPid: process.pid,
      ownerHost: hostname(),
      candidateId,
      split,
      replayCalls: worstReplayCalls,
      arms: worstArms,
      tokens: reserveTokens,
      usd: reserveUsd,
      createdAt: new Date().toISOString()
    })

    const evaluatorHash = split === 'validation'
      ? computeEvaluatorHashForTasks(selectedTasks, ledger.config.validation.aggregateConfig)
      : ledger.searchEvaluatorHash
    const datasetVer = split === 'validation'
      ? ledger.validationQuota.validationDatasetHash
      : ledger.datasetVersion
    const evaluationContext = buildEvaluationContext({
      split,
      selectedTasks,
      canonicalTaskCount: split === 'validation' ? selectedTasks.length : ledger.config.tasks.length,
      datasetVersion: datasetVer,
      evaluatorHash,
      executionMode: 'checkpoint_fork',
      modelLock: {
        provider: cand.variant?.provider ?? ledger.config.seedVariant?.provider ?? null,
        model: activeModel
      },
      baselineId: isCalibration ? null : baselineId,
      repeats,
      orderPolicy: ledger.config.orderPolicy
    })

    const priorExpIds = (split === 'search' && !isCalibration && mergePriorRuns)
      ? ledger.experiments
        .filter(e =>
          e.split === 'search' &&
          !e.isCalibration &&
          e.candidateId === candidateId &&
          e.evaluationContext?.baseContextHash === evaluationContext.baseContextHash &&
          e.status !== 'error' &&
          e.comparability !== 'incomparable' &&
          e.modelConsistency !== 'mismatch' &&
          e.budgetExceeded !== true
        )
        .map(e => e.id)
      : []

    syncLedgerViews(dir, ledger)

    return {
      experimentId,
      reservationId,
      reserveTokens,
      reserveUsd,
      budgetBaseline,
      worstReplayCalls,
      worstArms,
      isCalibration,
      ignoredCustomTasks,
      cand: structuredClone(cand),
      baselineCand: baselineCand ? structuredClone(baselineCand) : null,
      baselineId,
      canonicalModelLock: structuredClone(ledger.canonicalModelLock),
      selectedTasks,
      repeats,
      evaluationContext,
      priorExpIds,
      config: ledger.config,
      sandbox: ledger.sandbox,
      workspaceDir: ledger.workspace?.dir ?? null,
      maskedFiles: collectLedgerMaskedFiles(ledger)
    }
  })

  const startedAt = new Date().toISOString()
  const candExecVariant = resolveExecVariantFromSnapshot(prepared.cand)
  const baseExecVariant = prepared.baselineCand ? resolveExecVariantFromSnapshot(prepared.baselineCand) : null

  const replayInvoker = (useSandbox && prepared.sandbox.backend === 'bwrap' && tools?.__isDefaultCliTools)
    ? createSandboxedReplayInvoke({
      archiveDir: dir,
      researchWorkspaceDir: prepared.workspaceDir,
      getMaskedFiles: () => prepared.maskedFiles,
      getHarnessDirs: () => [
        prepared.cand?.harness?.dir ?? null,
        prepared.baselineCand?.harness?.dir ?? null
      ].filter(Boolean),
      sandboxBackend: prepared.sandbox.backend,
      baseToolOpts: rawToolOpts
    })
    : tools.runReplayJson

  const evalInvoker = (useSandbox && tools?.__isDefaultCliTools)
    ? req => runEvalJson(req, {
      ...rawToolOpts,
      env: {
        ...(rawToolOpts.env ?? {}),
        DSH_EVAL_COMMAND_SANDBOX: prepared.sandbox.backend === 'bwrap' ? 'bwrap' : 'clean_env'
      }
    })
    : tools.runEvalJson

  let actualReplayCalls = 0
  let actualArms = 0
  let actualTokens = 0
  let runningObservedUsd = 0
  let budgetStop = null
  const batchTaskEntries = []
  const pendingRunRecords = []
  let executionError = null
  let settledInLock = false
  const expVaultDir = join(dir, 'vault', 'experiments', prepared.experimentId)

  let batchAggregate = null
  let precomputedCumulativeAggregate = null
  let finalPriorExpIds = prepared.priorExpIds
  let cumulativeAggregate = null
  const rawAggCfg = split === 'validation'
    ? prepared.config.validation?.aggregateConfig
    : prepared.config.aggregateConfig

  try {
    try {
      mkdirSync(expVaultDir, { recursive: true })

      for (let taskIdx = 0; taskIdx < prepared.selectedTasks.length; taskIdx++) {
        const task = prepared.selectedTasks[taskIdx]
        if (taskIdx > 0) {
          let settledTokensNow = prepared.budgetBaseline.settledTokensBefore
          let otherReservedTokensNow = prepared.budgetBaseline.otherReservedTokens
          let settledUsdNow = prepared.budgetBaseline.settledUsdBefore
          let otherReservedUsdNow = prepared.budgetBaseline.otherReservedUsd
          try {
            const { ledger: liveLedger } = loadVaultLedger(dir)
            const otherActive = (liveLedger.budget?.activeReservations ?? []).filter(r => r.id !== prepared.reservationId)
            settledTokensNow = liveLedger.budget?.settled?.totalTokens ?? settledTokensNow
            otherReservedTokensNow = otherActive.reduce((s, r) => s + (r.tokens ?? 0), 0)
            settledUsdNow = liveLedger.cost?.totals?.observedFloorUsd ?? settledUsdNow
            otherReservedUsdNow = otherActive.reduce((s, r) => s + (r.usd ?? 0), 0)
          } catch {
            // Fall back to Phase 1 snapshot if ledger is temporarily unreadable.
          }
          const projectedTokens = settledTokensNow + otherReservedTokensNow + actualTokens
          const projectedUsd = settledUsdNow + otherReservedUsdNow + runningObservedUsd
          if (
            prepared.budgetBaseline.maxTotalTokens !== null &&
            projectedTokens >= prepared.budgetBaseline.maxTotalTokens
          ) {
            budgetStop = {
              metric: 'totalTokens',
              cap: prepared.budgetBaseline.maxTotalTokens,
              observed: projectedTokens,
              completedTasks: taskIdx,
              requestedTasks: prepared.selectedTasks.length
            }
            break
          }
          if (
            prepared.budgetBaseline.maxCostUsd !== null &&
            projectedUsd >= prepared.budgetBaseline.maxCostUsd - 1e-12
          ) {
            budgetStop = {
              metric: 'costUsd',
              cap: prepared.budgetBaseline.maxCostUsd,
              observed: Number(projectedUsd.toFixed(8)),
              completedTasks: taskIdx,
              requestedTasks: prepared.selectedTasks.length
            }
            break
          }
        }

        const taskHash = sha256Hex(`${prepared.experimentId}:${task.id}`).slice(0, 12)
        const worktreeMountDir = join(dir, 'wt', `${prepared.experimentId}-${taskHash}`)
        const worktreesDir = join(worktreeMountDir, 'compare')
        rmSync(worktreesDir, { recursive: true, force: true })
        mkdirSync(worktreeMountDir, { recursive: true })
        const vaultTaskDir = join(expVaultDir, 'tasks', task.id)
        mkdirSync(vaultTaskDir, { recursive: true })

        const variants = prepared.isCalibration
          ? [{ name: 'seed', ...candExecVariant }]
          : [
            { name: 'baseline', ...baseExecVariant },
            { name: candidateId, ...candExecVariant }
          ]

        const replayReq = {
          action: 'compare',
          id: task.sessionId,
          ...(prepared.config.project !== undefined && { project: prepared.config.project }),
          ...(task.at !== undefined ? { at: task.at } : { turn: task.turn }),
          ...(task.store && { store: task.store }),
          out: worktreesDir,
          ...(task.maxSteps !== undefined && { maxSteps: task.maxSteps }),
          ...(task.maxTreeSteps !== undefined && { maxTreeSteps: task.maxTreeSteps }),
          ...(task.account !== undefined && { account: task.account }),
          ...(prepared.config.orderPolicy !== undefined && { orderPolicy: prepared.config.orderPolicy }),
          ...((prepared.config.orderPolicy === 'balanced_block' || prepared.config.orderSeed !== undefined) && {
            orderSeed: `${prepared.config.orderSeed ?? prepared.experimentId}:${task.id}`
          }),
          repeats: prepared.repeats,
          variants
        }

        if (actualReplayCalls === 0) {
          markReservationDispatched(dir, prepared.reservationId)
        }
        actualReplayCalls += 1
        const replayCompare = replayInvoker(replayReq)
        writeJsonAtomic(join(vaultTaskDir, 'replay-compare.json'), replayCompare)

        const evalCompare = evalInvoker({
          action: 'compare',
          result: replayCompare,
          spec: task.spec
        })
        writeJsonAtomic(join(vaultTaskDir, 'eval-compare.json'), evalCompare)

        const replayArms = Array.isArray(replayCompare.arms) ? replayCompare.arms : []
        const evalArms = Array.isArray(evalCompare.arms) ? evalCompare.arms : []
        const evalComparisons = Array.isArray(evalCompare.comparisons) ? evalCompare.comparisons : []
        actualArms += replayArms.length

        for (let idx = 0; idx < replayArms.length; idx++) {
          const rArm = replayArms[idx]
          const armIdKey = rArm?.resultId ?? rArm?.id ?? null
          const eArm = (armIdKey ? evalArms.find(a => a.resultId === armIdKey) : null) ?? evalArms[idx] ?? null
          const armGroup = rArm.group ?? rArm.name ?? ''
          const isBaselineArm = !prepared.isCalibration && armGroup === 'baseline'
          const armCandidateId = prepared.isCalibration ? 'seed' : (isBaselineArm ? prepared.baselineId : candidateId)
          const armUsage = rArm?.tree?.usage ?? rArm?.usage ?? null
          const armTokens = sumTokensFromUsage(armUsage)
          actualTokens += armTokens
          const obs = extractObservedModelInfo(rArm, eArm)
          const reqSource = isBaselineArm ? prepared.baselineCand?.variant : prepared.cand?.variant
          const requestedProvider = reqSource?.provider ?? prepared.config.seedVariant?.provider ?? null
          const requestedModel = reqSource?.model ?? prepared.config.seedVariant?.model ?? null
          const requestedReasoningEffort = reqSource?.reasoningEffort ?? prepared.config.seedVariant?.reasoningEffort ?? null
          const armModel = obs.model ?? requestedModel
          const subagentComplete = rArm?.subagents?.accountingComplete !== false
          if (prepared.config.pricing && subagentComplete) {
            const c = computeUsageCostUsd(armUsage, armModel, prepared.config.pricing)
            if (c.usd !== null) runningObservedUsd += c.usd
          }
          const armNameKey = eArm?.name ?? rArm?.name ?? null
          const eComp = (!prepared.isCalibration && !isBaselineArm)
            ? (evalComparisons.find(c => c?.name === armNameKey) ??
               evalComparisons.find(c => c?.name === armGroup && (c?.repeat ?? 1) === (rArm?.repeat ?? 1)) ??
               null)
            : null

          const branchSessionId = rArm?.branchSessionId ?? rArm?.id ?? null
          let stagedDiag = null
          let stagedBlobDir = null
          if (split === 'search') {
            if (branchSessionId && typeof tools?.inspectReplayDiagnostic === 'function') {
              const candidateBlobDir = join(expVaultDir, 'staged-blobs', String(pendingRunRecords.length))
              try {
                const inspectStore = rArm?.store ?? task.store ?? null
                stagedDiag = tools.inspectReplayDiagnostic({
                  action: 'inspect',
                  id: branchSessionId,
                  ...(inspectStore && { store: inspectStore }),
                  detail: 'diagnostic',
                  blobDir: candidateBlobDir
                })
                if (existsSync(candidateBlobDir)) stagedBlobDir = candidateBlobDir
              } catch {
                // Non-fatal if branch session store is synthetic in unit tests.
              }
            } else if (Array.isArray(rArm?.events)) {
              stagedDiag = {
                schemaVersion: 1,
                detail: 'summary',
                events: rArm.events
              }
            }
          }

          pendingRunRecords.push({
            task,
            rArm,
            eArm,
            eComp,
            armRole: prepared.isCalibration ? 'calibration' : (isBaselineArm ? 'baseline' : 'candidate'),
            armCandidateId,
            armUsage,
            armTokens,
            armModel,
            requestedProvider,
            requestedModel,
            requestedReasoningEffort,
            observedProvider: obs.provider,
            observedModel: obs.model,
            observedReasoningEffort: obs.reasoningEffort,
            subagentComplete,
            stagedDiag,
            stagedBlobDir
          })
        }

        const judgeDelta = computeJudgeDelta(evalCompare, prepared.config.pricing)
        actualTokens += judgeDelta.tokens
        runningObservedUsd += judgeDelta.usd

        batchTaskEntries.push({ taskId: task.id, replayCompare, evalCompare })
      }

      // Run batch & cumulative dsh-eval aggregate OUTSIDE .ledger.lock so subprocesses never block concurrent RPCs.
      if (batchTaskEntries.length > 0) {
        const batchAggInput = batchTaskEntries.length === 1
          ? batchTaskEntries[0].evalCompare
          : { tasks: batchTaskEntries.map(e => ({ ...e.evalCompare, taskId: e.taskId })) }
        batchAggregate = evalInvoker({
          action: 'aggregate',
          result: batchAggInput,
          ...(rawAggCfg && { config: rawAggCfg })
        })
        writeJsonAtomic(join(expVaultDir, 'batch-aggregate.json'), batchAggregate)

        if (prepared.priorExpIds.length > 0 && !budgetStop) {
          const combinedTasks = []
          for (const priorId of prepared.priorExpIds) {
            for (const task of prepared.selectedTasks) {
              const priorEvalPath = join(dir, 'vault', 'experiments', priorId, 'tasks', task.id, 'eval-compare.json')
              if (existsSync(priorEvalPath)) {
                combinedTasks.push({ ...readJson(priorEvalPath), taskId: task.id })
              }
            }
          }
          for (const e of batchTaskEntries) {
            combinedTasks.push({ ...e.evalCompare, taskId: e.taskId })
          }
          const mergedCfg = loadMergedAggregateConfig(rawAggCfg, { mergeTaskBatches: true })
          precomputedCumulativeAggregate = evalInvoker({
            action: 'aggregate',
            result: { tasks: combinedTasks },
            config: mergedCfg
          })
        } else {
          precomputedCumulativeAggregate = batchAggregate
        }
      }

      // Check if any concurrent sibling experiment for the same (candidateId, baseContextHash) landed while we ran.
      finalPriorExpIds = budgetStop ? [] : prepared.priorExpIds
      cumulativeAggregate = precomputedCumulativeAggregate
      if (!budgetStop && batchTaskEntries.length > 0 && split === 'search' && !prepared.isCalibration && mergePriorRuns) {
        const latestPriorExpIds = withLedgerLock(dir, () => {
          const { ledger } = loadVaultLedger(dir)
          return ledger.experiments
            .filter(e =>
              e.split === 'search' &&
              !e.isCalibration &&
              e.candidateId === candidateId &&
              e.evaluationContext?.baseContextHash === prepared.evaluationContext.baseContextHash &&
              e.status !== 'error' &&
              e.comparability !== 'incomparable' &&
              e.modelConsistency !== 'mismatch' &&
              e.budgetExceeded !== true
            )
            .map(e => e.id)
        })
        if (latestPriorExpIds.join(',') !== prepared.priorExpIds.join(',')) {
          finalPriorExpIds = latestPriorExpIds
          const combinedTasks = []
          for (const priorId of finalPriorExpIds) {
            for (const task of prepared.selectedTasks) {
              const priorEvalPath = join(dir, 'vault', 'experiments', priorId, 'tasks', task.id, 'eval-compare.json')
              if (existsSync(priorEvalPath)) {
                combinedTasks.push({ ...readJson(priorEvalPath), taskId: task.id })
              }
            }
          }
          for (const e of batchTaskEntries) {
            combinedTasks.push({ ...e.evalCompare, taskId: e.taskId })
          }
          const mergedCfg = loadMergedAggregateConfig(rawAggCfg, { mergeTaskBatches: true })
          cumulativeAggregate = evalInvoker({
            action: 'aggregate',
            result: { tasks: combinedTasks },
            config: mergedCfg
          })
        }
        if (finalPriorExpIds.length > 0 && cumulativeAggregate) {
          writeJsonAtomic(join(expVaultDir, 'cumulative-aggregate.json'), cumulativeAggregate)
        }
      }
    } catch (err) {
      executionError = err
    }

    if (actualReplayCalls > 0) {
      recordAttemptReceiptIfOwned(dir, prepared.reservationId, prepared.experimentId, {
        kind: 'eval_step',
        experimentId: prepared.experimentId,
        candidateId,
        baselineId: prepared.baselineId,
        split,
        actualReplayCalls,
        actualArms,
        actualTokens,
        observedUsd: runningObservedUsd,
        completedTaskCount: batchTaskEntries.length,
        repeats: prepared.repeats,
        budgetExceeded: Boolean(budgetStop),
        expStatus: executionError ? 'error' : 'completed',
        reason: executionError?.message ?? null,
        startedAt
      })
    }

    // Phase 2: Fast in-memory atomic settlement under lock (zero subprocess spawns).
    return withLedgerLock(dir, () => {
      const { ledger } = loadVaultLedger(dir)
      const ownerState = checkStaleReservationOnSettle(ledger, prepared.reservationId, prepared.experimentId)
      if (ownerState.status === 'already_settled') {
        settledInLock = true
        const existing = ledger.experiments.find(e => e.id === prepared.experimentId)
        const pubState = readJson(join(dir, 'public', 'state.json'))
        return {
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/orchestrator',
          action: 'eval-step',
          archive: dir,
          idempotentReplay: true,
          experiment: existing ? sanitizeExperimentForPublic(existing) : null,
          bestCandidateId: pubState.bestCandidateId,
          frontierIds: pubState.frontierIds,
          budget: pubState.budget,
          cost: pubState.cost,
          ...(pubState.validationQuota && { validationQuota: pubState.validationQuota })
        }
      }
      ledger.budget.activeReservations = ledger.budget.activeReservations.filter(r => r.id !== prepared.reservationId)

      // Integrity re-verification before committing evidence.
      if (ledger.evalFreeze) verifyEvalFreeze(ledger.evalFreeze)
      if (ledger.holdoutFreeze) verifyEvalFreeze(ledger.holdoutFreeze)
      const liveCand = ledger.candidates.find(c => c.id === candidateId)
      if (liveCand) verifyHarnessSnapshot(liveCand)
      if (prepared.baselineId) {
        const liveBase = ledger.candidates.find(c => c.id === prepared.baselineId)
        if (liveBase) verifyHarnessSnapshot(liveBase)
      }

      ledger.budget.settled.experiments += 1
      ledger.budget.settled.replayCalls += actualReplayCalls
      ledger.budget.settled.arms += actualArms
      ledger.budget.settled.totalTokens += actualTokens

      const effectiveCanonicalLock = {
        provider: ledger.canonicalModelLock?.provider ?? ledger.canonicalObservedProvider ?? null,
        model: ledger.canonicalModelLock?.model ?? ledger.canonicalObservedModel ?? null
      }
      const batchModelCheck = evaluateBatchModelConsistency({
        arms: pendingRunRecords.map(item => ({
          armRole: item.armRole,
          taskId: item.task.id,
          repeat: item.rArm?.repeat ?? 1,
          requestedProvider: item.requestedProvider,
          requestedModel: item.requestedModel,
          requestedReasoningEffort: item.requestedReasoningEffort,
          observedProvider: item.observedProvider,
          observedModel: item.observedModel,
          observedReasoningEffort: item.observedReasoningEffort
        })),
        canonicalModelLock: effectiveCanonicalLock,
        isCalibration: prepared.isCalibration
      })

      let batchObservedUsd = 0
      const createdRunIds = []

      for (let itemIdx = 0; itemIdx < pendingRunRecords.length; itemIdx++) {
        const item = pendingRunRecords[itemIdx]
        const runSeq = ledger.counters.nextRunSeq++
        const runId = `run-${String(runSeq).padStart(6, '0')}`
        createdRunIds.push(runId)

        const { armCostUsd, costComplete } = settleArmCostAndTokens(ledger, item)
        if (armCostUsd !== null) batchObservedUsd += armCostUsd

        const isTreatmentArm = item.armRole === 'candidate'
        const singleStatus = item.eArm?.verdict?.status ?? item.rArm?.status ?? 'error'
        const singleScore = finiteOrNull(item.eArm?.verdict?.score)
        const pairwiseStatus = isTreatmentArm ? (item.eComp?.pairwiseVerdict?.status ?? null) : null
        const effectiveStatus = isTreatmentArm
          ? (item.eComp?.admissionVerdict?.status ?? item.eArm?.admissionVerdict?.status ?? singleStatus)
          : singleStatus
        const effectiveScore = isTreatmentArm
          ? finiteOrNull(item.eComp?.admissionVerdict?.score ?? item.eArm?.admissionVerdict?.score ?? item.eArm?.verdict?.score)
          : singleScore
        const singleFailedEvaluators = extractFailedEvaluatorsForArm(item.eArm, null)
        const pairwiseFailedEvaluators = isTreatmentArm
          ? extractFailedEvaluatorsForArm(null, item.eComp)
          : []
        const failedEvaluators = [...new Set([...singleFailedEvaluators, ...pairwiseFailedEvaluators])]
        const branchSessionId = item.rArm?.branchSessionId ?? item.rArm?.id ?? null

        const runRecord = {
          runId,
          experimentId: prepared.experimentId,
          resultId: item.rArm?.resultId ?? item.eArm?.resultId ?? item.rArm?.id ?? `${prepared.experimentId}:${item.task.id}:${runSeq}`,
          branchSessionId,
          split,
          candidateId: item.armCandidateId,
          armRole: item.armRole,
          taskId: item.task.id,
          repeat: item.rArm?.repeat ?? 1,
          baseContextHash: prepared.evaluationContext.baseContextHash,
          status: effectiveStatus,
          score: effectiveScore,
          singleStatus,
          singleScore,
          admissionStatus: effectiveStatus,
          ...(pairwiseStatus !== null && { pairwiseStatus }),
          ...(isTreatmentArm && prepared.baselineId && { opponentBaselineId: prepared.baselineId }),
          failedEvaluators,
          singleFailedEvaluators,
          ...(isTreatmentArm && { pairwiseFailedEvaluators }),
          requestedProvider: item.requestedProvider,
          requestedModel: item.requestedModel,
          requestedReasoningEffort: item.requestedReasoningEffort,
          observedProvider: item.observedProvider,
          observedModel: item.observedModel,
          observedReasoningEffort: item.observedReasoningEffort,
          modelConsistency: batchModelCheck.armStatuses[itemIdx] ?? 'unobserved',
          steps: finiteOrNull(item.rArm?.steps),
          treeSteps: finiteOrNull(item.rArm?.tree?.steps ?? item.rArm?.steps),
          outputTokens: finiteOrNull(item.rArm?.usage?.outputTokens),
          treeOutputTokens: finiteOrNull(item.rArm?.tree?.usage?.outputTokens ?? item.rArm?.usage?.outputTokens),
          usage: item.rArm?.usage ?? null,
          treeUsage: item.rArm?.tree?.usage ?? null,
          durationMs: finiteOrNull(item.rArm?.durationMs),
          workspaceDiff: item.rArm?.workspaceDiff ?? null,
          costUsd: armCostUsd,
          accountingComplete: costComplete,
          createdAt: new Date().toISOString()
        }

        const vaultRunDir = join(dir, 'vault', 'runs', runId)
        mkdirSync(vaultRunDir, { recursive: true })
        writeJsonAtomic(join(vaultRunDir, 'run.json'), runRecord)
        if (item.eArm) writeJsonAtomic(join(vaultRunDir, 'eval.json'), item.eArm)

        if (split === 'search') {
          const pubRunDir = join(dir, 'public', 'runs', runId)
          mkdirSync(pubRunDir, { recursive: true })
          let traceRef = null
          if (item.stagedDiag) {
            if (item.stagedBlobDir && existsSync(item.stagedBlobDir)) {
              cpSync(item.stagedBlobDir, join(pubRunDir, 'blobs'), { recursive: true, force: true })
              rmSync(item.stagedBlobDir, { recursive: true, force: true })
            }
            const tracePath = join(pubRunDir, 'trace.diagnostic.json')
            writeJsonAtomic(tracePath, item.stagedDiag)
            traceRef = relative(dir, tracePath).replaceAll('\\', '/')
          }

          const runRef = relative(dir, join(pubRunDir, 'run.json')).replaceAll('\\', '/')
          const evalRef = item.eArm ? relative(dir, join(pubRunDir, 'eval.json')).replaceAll('\\', '/') : null
          const publicRun = {
            ...runRecord,
            runRef,
            evalRef,
            traceRef
          }
          writeJsonAtomic(join(pubRunDir, 'run.json'), publicRun)
          if (item.eArm) writeJsonAtomic(join(pubRunDir, 'eval.json'), item.eArm)
          ledger.runs.push(publicRun)
        }
      }
      rmSync(join(expVaultDir, 'staged-blobs'), { recursive: true, force: true })

      // Settle judge resources across task comparisons in this batch.
      for (const entry of batchTaskEntries) {
        batchObservedUsd += settleJudgeResourcesAndTokens(ledger, entry.evalCompare)
      }

      const remainingReservedUsd = ledger.budget.activeReservations.reduce((s, r) => s + (r.usd ?? 0), 0)
      recomputeCostTotals(ledger.cost, remainingReservedUsd)

      const settledUsdAfter = ledger.cost.totals.observedFloorUsd ?? 0
      const overageTokens = ledger.budget.caps.maxTotalTokens !== null
        ? Math.max(0, ledger.budget.settled.totalTokens - ledger.budget.caps.maxTotalTokens)
        : 0
      const overageUsd = ledger.budget.caps.maxCostUsd !== null
        ? Number(Math.max(0, settledUsdAfter - ledger.budget.caps.maxCostUsd).toFixed(8))
        : 0
      const budgetExceeded = Boolean(budgetStop) || overageTokens > 0 || overageUsd > 1e-12
      const modelMismatch = batchModelCheck.status === 'mismatch'

      const budgetReceipt = {
        reservationId: prepared.reservationId,
        reservedReplayCalls: prepared.worstReplayCalls,
        settledReplayCalls: actualReplayCalls,
        reservedArms: prepared.worstArms,
        settledArms: actualArms,
        reservedTokens: prepared.reserveTokens,
        settledTokens: actualTokens,
        reservedUsd: prepared.reserveUsd,
        observedBatchUsd: Number(batchObservedUsd.toFixed(8)),
        requestedTaskCount: prepared.selectedTasks.length,
        completedTaskCount: batchTaskEntries.length,
        haltedEarly: Boolean(budgetStop),
        budgetExceeded,
        overageTokens,
        overageUsd
      }

      if (executionError) {
        ledger.budget.settled.consecutiveErrors += 1
        const errExp = {
          id: prepared.experimentId,
          split,
          isCalibration: prepared.isCalibration,
          candidateId,
          baselineId: prepared.baselineId,
          status: 'error',
          reason: split === 'validation' ? 'Validation infrastructure error.' : executionError.message,
          comparability: 'insufficient_evidence',
          modelConsistency: batchModelCheck.status,
          observedModels: batchModelCheck.observedModels,
          canonicalEligible: false,
          budgetExceeded,
          evaluationContext: prepared.evaluationContext,
          taskCount: batchTaskEntries.length,
          repeats: prepared.repeats,
          runIds: split === 'search' ? createdRunIds : [],
          budgetReceipt,
          createdAt: startedAt,
          finishedAt: new Date().toISOString()
        }
        writeJsonAtomic(join(dir, 'vault', 'experiments', prepared.experimentId, 'experiment.json'), {
          ...errExp,
          internalError: executionError.message
        })
        mkdirSync(join(dir, 'public', 'experiments', prepared.experimentId), { recursive: true })
        writeJsonAtomic(join(dir, 'public', 'experiments', prepared.experimentId, 'experiment.json'), sanitizeExperimentForPublic(errExp))
        ledger.experiments.push(errExp)
        syncLedgerViews(dir, ledger)
        settledInLock = true
        if (split === 'validation') {
          throw new Error('Validation evaluation failed with an operational error')
        }
        throw executionError
      }

      ledger.budget.settled.consecutiveErrors = 0

      const mergedExperimentIds = [...finalPriorExpIds, prepared.experimentId]
      const activeGroupName = prepared.isCalibration ? 'seed' : candidateId
      const candMetrics = cumulativeAggregate ? extractCandidateMetrics(cumulativeAggregate, activeGroupName) : null
      const baseMetrics = (prepared.isCalibration || !cumulativeAggregate) ? null : extractCandidateMetrics(cumulativeAggregate, 'baseline')
      const aggComp = Array.isArray(cumulativeAggregate?.comparisons)
        ? cumulativeAggregate.comparisons.find(c => c.name === activeGroupName) ?? null
        : null

      const describeBudgetReason = () => {
        const parts = []
        if (budgetStop) {
          parts.push(`halted after ${budgetStop.completedTasks}/${budgetStop.requestedTasks} task(s) on ${budgetStop.metric} cap (${budgetStop.observed} >= ${budgetStop.cap})`)
        }
        if (overageTokens > 0) {
          parts.push(`token overage +${overageTokens} (settled ${ledger.budget.settled.totalTokens}/${ledger.budget.caps.maxTotalTokens})`)
        }
        if (overageUsd > 1e-12) {
          parts.push(`USD overage +$${overageUsd.toFixed(6)} (observed $${settledUsdAfter.toFixed(6)}/$${ledger.budget.caps.maxCostUsd.toFixed(6)})`)
        }
        return `Budget cap exceeded: ${parts.join('; ')}.`
      }
      const describeModelViolation = () => {
        const tags = batchModelCheck.violations.map(v => `${v.type}:${v.field}`).join(', ')
        return `Model consistency violation: ${tags || 'mismatch'}.`
      }

      let expStatus = 'completed'
      let expReason = 'Experiment completed.'
      let expEvalVerdict = null
      let expSanitizedEvalVerdict = null
      let expAdmissionDecision = null
      let comparability = 'subset_paired'
      let sanitizedValidationMetrics = null
      let calibrationTasks = null

      if (prepared.isCalibration) {
        comparability = modelMismatch
          ? 'incomparable'
          : (budgetExceeded
            ? 'insufficient_evidence'
            : classifyComparability({
              ledger,
              cand: liveCand,
              evaluationContext: prepared.evaluationContext,
              candMetrics,
              isCalibration: true,
              modelCheck: batchModelCheck
            }))
        const perTask = cumulativeAggregate?.groups?.seed?.perTask ?? []
        calibrationTasks = perTask.map(pt => ({
          taskId: pt.taskId,
          passRate: finiteOrNull(pt.binary?.passRate),
          strictPassRate: finiteOrNull(pt.binary?.strictPassRate),
          flaky: typeof pt.binary?.flaky === 'boolean' ? pt.binary.flaky : null,
          wilson95: pt.binary?.wilson95 ?? null,
          scoreMean: finiteOrNull(pt.scores?.['verdict.score']?.mean),
          scoreSd: finiteOrNull(pt.scores?.['verdict.score']?.sd),
          scoreMad: finiteOrNull(pt.scores?.['verdict.score']?.mad),
          scoreIqr: finiteOrNull(pt.scores?.['verdict.score']?.iqr),
          stepsMean: finiteOrNull(pt.resources?.['tree.steps']?.mean ?? pt.resources?.steps?.mean),
          outputTokensMean: finiteOrNull(pt.resources?.['tree.usage.outputTokens']?.mean ?? pt.resources?.['usage.outputTokens']?.mean),
          failedEvaluators: Array.isArray(pt.failedEvaluators) ? pt.failedEvaluators : []
        }))
        if (modelMismatch || budgetExceeded) {
          expStatus = 'rejected'
          expReason = [modelMismatch ? describeModelViolation() : null, budgetExceeded ? describeBudgetReason() : null]
            .filter(Boolean)
            .join(' ')
        } else {
          expReason = `A/A noise calibration completed across ${batchTaskEntries.length} task(s) x ${prepared.repeats} repeats.`
        }
      } else if (split === 'validation') {
        sanitizedValidationMetrics = candMetrics
          ? {
            passRate: candMetrics.passRate,
            strictPassRate: candMetrics.strictPassRate,
            score: candMetrics.score,
            treeSteps: candMetrics.treeSteps,
            treeOutputTokens: candMetrics.treeOutputTokens,
            regressionRate: candMetrics.regressionRate,
            strictRegressionRate: candMetrics.strictRegressionRate
          }
          : null
        const valModelMismatch = modelMismatch || batchModelCheck.crossArmModelDrift === true
        if (valModelMismatch || budgetExceeded) {
          comparability = valModelMismatch ? 'incomparable' : 'insufficient_evidence'
          expStatus = 'rejected'
          if (valModelMismatch && budgetExceeded) {
            expReason = 'Validation rejected: budget cap exceeded and runtime model consistency mismatch.'
          } else if (valModelMismatch) {
            expReason = 'Validation rejected: runtime model consistency mismatch.'
          } else {
            expReason = 'Validation rejected: budget cap exceeded during evaluation.'
          }
        } else {
          comparability = 'canonical_full'
          const valAdmission = admitCandidate(
            candMetrics,
            baseMetrics,
            aggComp,
            ledger.config.validation.admission,
            { seedMetrics: ledger.config.validation.baselineMode === 'seed' ? baseMetrics : null }
          )
          expEvalVerdict = valAdmission.evalVerdict
          expSanitizedEvalVerdict = sanitizeEvalVerdictForPublic(valAdmission.evalVerdict)
          expAdmissionDecision = valAdmission.admissionDecision
          expStatus = valAdmission.status
          expReason = valAdmission.status === 'admitted'
            ? 'Validation gate passed.'
            : (valAdmission.status === 'error'
              ? 'Validation error: evaluation produced operational error(s).'
              : `Validation ${valAdmission.status}: aggregate gate did not pass.`)
        }
        liveCand.validation = {
          status: expStatus,
          baselineMode: ledger.config.validation.baselineMode,
          taskCount: batchTaskEntries.length,
          repeats: prepared.repeats,
          modelConsistency: valModelMismatch ? 'mismatch' : batchModelCheck.status,
          budgetExceeded,
          ...(expSanitizedEvalVerdict && { evalVerdict: expSanitizedEvalVerdict }),
          ...(expAdmissionDecision && { admissionDecision: expAdmissionDecision }),
          metrics: sanitizedValidationMetrics
        }
        liveCand.stage = 'validation'
        if (expStatus !== 'admitted') {
          liveCand.status = expStatus
          liveCand.canonicalEligible = false
          liveCand.reason = expReason
        }
        writeJsonAtomic(join(dir, 'public', 'candidates', liveCand.id, 'candidate.json'), sanitizeCandidateForPublic(liveCand))
      } else {
        // Search experiment
        const rawComparability = classifyComparability({
          ledger,
          cand: liveCand,
          evaluationContext: prepared.evaluationContext,
          candMetrics,
          isCalibration: false,
          modelCheck: batchModelCheck
        })
        comparability = modelMismatch
          ? 'incomparable'
          : (budgetExceeded ? 'insufficient_evidence' : rawComparability)

        const seedCandidate = ledger.candidates.find(c => c.id === 'seed') ?? null
        if (
          comparability === 'canonical_full' &&
          !budgetExceeded &&
          !modelMismatch &&
          prepared.baselineId === 'seed' &&
          seedCandidate &&
          seedCandidate.metrics === null &&
          baseMetrics !== null &&
          (baseMetrics.errorCount ?? 0) === 0
        ) {
          seedCandidate.metrics = baseMetrics
          writeJsonAtomic(join(dir, 'public', 'candidates', 'seed', 'candidate.json'), sanitizeCandidateForPublic(seedCandidate))
        }

        if (modelMismatch || budgetExceeded) {
          expStatus = 'rejected'
          expReason = [modelMismatch ? describeModelViolation() : null, budgetExceeded ? describeBudgetReason() : null]
            .filter(Boolean)
            .join(' ')
        } else {
          const admission = admitCandidate(
            candMetrics,
            baseMetrics,
            aggComp,
            ledger.config.admission,
            { seedMetrics: comparability === 'canonical_full' ? (seedCandidate?.metrics ?? (prepared.baselineId === 'seed' ? baseMetrics : null)) : null }
          )
          expEvalVerdict = admission.evalVerdict
          expAdmissionDecision = admission.admissionDecision
          expStatus = admission.status
          expReason = admission.reason
        }

        // Lock first verified canonical observed model/provider when unconfigured in seedVariant.
        if (
          comparability === 'canonical_full' &&
          !budgetExceeded &&
          !modelMismatch &&
          batchModelCheck.status === 'matched'
        ) {
          const bModels = batchModelCheck.observedModels.baseline ?? []
          const cModels = batchModelCheck.observedModels.candidate ?? []
          if ((ledger.canonicalObservedModel ?? null) === null && bModels.length === 1 && cModels.length === 1 && bModels[0] === cModels[0]) {
            ledger.canonicalObservedModel = bModels[0]
          }
          const bProvs = batchModelCheck.observedProviders.baseline ?? []
          const cProvs = batchModelCheck.observedProviders.candidate ?? []
          if ((ledger.canonicalObservedProvider ?? null) === null && bProvs.length === 1 && cProvs.length === 1 && bProvs[0] === cProvs[0]) {
            ledger.canonicalObservedProvider = bProvs[0]
          }
        }

        liveCand.contextMetrics = liveCand.contextMetrics ?? {}
        liveCand.contextMetrics[prepared.evaluationContext.baseContextHash] = {
          experimentId: prepared.experimentId,
          mergedExperimentIds,
          comparability,
          modelConsistency: batchModelCheck.status,
          budgetExceeded,
          taskCount: batchTaskEntries.length,
          repeatCount: candMetrics?.repeatCount ?? prepared.repeats,
          status: expStatus,
          reason: expReason,
          ...(expEvalVerdict && { evalVerdict: expEvalVerdict }),
          ...(expAdmissionDecision && { admissionDecision: expAdmissionDecision }),
          metrics: candMetrics
        }

        // STRICT COMPARABILITY & BUDGET GUARD: Only clean canonical_full Search experiments may promote a candidate
        // onto the global leaderboard (bestCandidateId / frontierIds).
        if (comparability === 'canonical_full' && !budgetExceeded && !modelMismatch) {
          const failedPriorValidation = liveCand.validation && liveCand.validation.status !== 'admitted'
          liveCand.metrics = candMetrics
          liveCand.aggregateVerdict = aggComp?.verdict ?? cumulativeAggregate?.verdict ?? null
          if (expEvalVerdict) liveCand.evalVerdict = expEvalVerdict
          if (expAdmissionDecision) liveCand.admissionDecision = expAdmissionDecision
          if (!failedPriorValidation) {
            liveCand.status = expStatus
            liveCand.canonicalEligible = expStatus === 'admitted'
            liveCand.reason = expReason
          }
        }
        writeJsonAtomic(join(dir, 'public', 'candidates', liveCand.id, 'candidate.json'), sanitizeCandidateForPublic(liveCand))
      }

      const canonicalEligible = (
        split === 'search' &&
        !prepared.isCalibration &&
        comparability === 'canonical_full' &&
        expStatus === 'admitted' &&
        !budgetExceeded &&
        !modelMismatch
      )

      const finishedAt = new Date().toISOString()
      const taskScheduling = {}
      for (const entry of batchTaskEntries) {
        if (entry.replayCompare?.scheduling) {
          taskScheduling[entry.taskId] = entry.replayCompare.scheduling
        }
      }
      const hasTaskScheduling = Object.keys(taskScheduling).length > 0
      const roleCapsNow = computeLedgerRoleCapabilities(dir, ledger)
      const baseCandObj = prepared.baselineId ? ledger.candidates.find(c => c.id === prepared.baselineId) : null
      const knownLimitations = [
        ...(roleCapsNow.unverifiedGaps ?? []).map(g => `unverified:${g.domain}`),
        ...(split === 'search' ? ['conditional_checkpoint_fork', 'adaptive_search_split'] : []),
        ...(split === 'validation' ? ['conditional_checkpoint_fork', 'validation_reuse_risk'] : []),
        ...(!isLedgerAccountingComplete(ledger) ? ['incomplete_accounting'] : [])
      ]
      const evidenceBinding = buildEvidenceBinding({
        candidateId,
        candidateManifestHash: liveCand?.harnessSnapshot?.manifestHash ?? null,
        baselineId: prepared.baselineId ?? null,
        baselineManifestHash: baseCandObj?.harnessSnapshot?.manifestHash ?? null,
        baseContextHash: prepared.evaluationContext?.baseContextHash ?? null,
        executionMode: prepared.evaluationContext?.executionMode ?? 'checkpoint_fork',
        split,
        roleCapabilitiesDigest: roleCapsNow.digest,
        accountingComplete: isLedgerAccountingComplete(ledger),
        knownLimitations
      })
      const expRecord = {
        id: prepared.experimentId,
        split,
        isCalibration: prepared.isCalibration,
        ...(prepared.ignoredCustomTasks && { ignoredCustomTasks: true }),
        candidateId,
        baselineId: prepared.baselineId,
        status: expStatus,
        reason: expReason,
        ...(expEvalVerdict && { evalVerdict: expEvalVerdict }),
        ...(expSanitizedEvalVerdict && { sanitizedEvalVerdict: expSanitizedEvalVerdict }),
        ...(expAdmissionDecision && { admissionDecision: expAdmissionDecision }),
        comparability,
        modelConsistency: (split === 'validation' && batchModelCheck.crossArmModelDrift === true)
          ? 'mismatch'
          : batchModelCheck.status,
        observedModels: batchModelCheck.observedModels,
        ...(split !== 'validation' && batchModelCheck.violations.length > 0 && { modelConsistencyViolations: batchModelCheck.violations }),
        canonicalEligible,
        budgetExceeded,
        evaluationContext: prepared.evaluationContext,
        evidenceBinding,
        ...(hasTaskScheduling && { scheduling: taskScheduling }),
        mergedExperimentIds,
        taskCount: batchTaskEntries.length,
        repeats: prepared.repeats,
        metrics: split === 'validation' ? sanitizedValidationMetrics : candMetrics,
        ...(split === 'search' && !prepared.isCalibration && { baselineMetrics: baseMetrics }),
        ...(sanitizedValidationMetrics && { sanitizedValidationMetrics }),
        ...(calibrationTasks && { calibrationTasks }),
        runIds: split === 'search' ? createdRunIds : [],
        budgetReceipt,
        createdAt: startedAt,
        finishedAt
      }

      if (liveCand) {
        liveCand.lastEvidenceBinding = sanitizeEvidenceBindingForPublic(evidenceBinding)
      }

      writeJsonAtomic(join(dir, 'vault', 'experiments', prepared.experimentId, 'experiment.json'), expRecord)
      const pubExpDir = join(dir, 'public', 'experiments', prepared.experimentId)
      mkdirSync(pubExpDir, { recursive: true })
      writeJsonAtomic(join(pubExpDir, 'experiment.json'), sanitizeExperimentForPublic(expRecord))
      if (split === 'search' && cumulativeAggregate) {
        writeJsonAtomic(join(pubExpDir, 'eval-aggregate.json'), cumulativeAggregate)
      }

      ledger.experiments.push(expRecord)
      if (!Array.isArray(ledger.settledAttemptIds)) ledger.settledAttemptIds = []
      if (!ledger.settledAttemptIds.includes(prepared.experimentId)) {
        ledger.settledAttemptIds.push(prepared.experimentId)
      }
      const { publicState } = syncLedgerViews(dir, ledger)
      settledInLock = true
      appendArchiveEvent(dir, {
        event: 'experiment_completed',
        experimentId: prepared.experimentId,
        split,
        candidateId,
        comparability,
        status: expStatus,
        taskCount: prepared.selectedTasks.length,
        repeats: prepared.repeats
      })

      return {
        schemaVersion: 1,
        producer: 'dsh-agent-rsi/orchestrator',
        action: 'eval-step',
        archive: dir,
        experiment: sanitizeExperimentForPublic(expRecord),
        bestCandidateId: publicState.bestCandidateId,
        frontierIds: publicState.frontierIds,
        budget: publicState.budget,
        cost: publicState.cost,
        ...(publicState.validationQuota && { validationQuota: publicState.validationQuota })
      }
    })
  } catch (err) {
    rmSync(join(expVaultDir, 'staged-blobs'), { recursive: true, force: true })
    if (!settledInLock) {
      try {
        withLedgerLock(dir, () => {
          const { ledger } = loadVaultLedger(dir)
          if (err?.code === 'STALE_RESERVATION_OWNER') return
          const ownerState = checkStaleReservationOnSettle(ledger, prepared.reservationId, prepared.experimentId)
          if (ownerState.status === 'already_settled') return
          const beforeLen = ledger.budget.activeReservations.length
          ledger.budget.activeReservations = ledger.budget.activeReservations.filter(r => r.id !== prepared.reservationId)
          if (!ledger.experiments.some(e => e.id === prepared.experimentId)) {
            ledger.budget.settled.experiments += 1
            ledger.budget.settled.replayCalls += actualReplayCalls
            ledger.budget.settled.arms += actualArms
            ledger.budget.settled.totalTokens += actualTokens
            ledger.budget.settled.consecutiveErrors += 1
            let fallbackObservedUsd = 0
            for (const item of pendingRunRecords) {
              const { armCostUsd } = settleArmCostAndTokens(ledger, item)
              if (armCostUsd !== null) fallbackObservedUsd += armCostUsd
            }
            for (const entry of batchTaskEntries) {
              fallbackObservedUsd += settleJudgeResourcesAndTokens(ledger, entry.evalCompare)
            }
            const remUsd = ledger.budget.activeReservations.reduce((s, r) => s + (r.usd ?? 0), 0)
            recomputeCostTotals(ledger.cost, remUsd)
            const settledUsdAfter = ledger.cost.totals.observedFloorUsd ?? 0
            const overageTokens = ledger.budget.caps.maxTotalTokens !== null
              ? Math.max(0, ledger.budget.settled.totalTokens - ledger.budget.caps.maxTotalTokens)
              : 0
            const overageUsd = ledger.budget.caps.maxCostUsd !== null
              ? Number(Math.max(0, settledUsdAfter - ledger.budget.caps.maxCostUsd).toFixed(8))
              : 0
            const budgetExceeded = Boolean(budgetStop) || overageTokens > 0 || overageUsd > 1e-12
            const errExp = {
              id: prepared.experimentId,
              split,
              isCalibration: prepared.isCalibration,
              candidateId,
              baselineId: prepared.baselineId,
              status: 'error',
              reason: split === 'validation' ? 'Validation infrastructure error.' : (err?.message ?? String(err)),
              comparability: 'insufficient_evidence',
              canonicalEligible: false,
              budgetExceeded,
              evaluationContext: prepared.evaluationContext,
              taskCount: batchTaskEntries.length,
              repeats: prepared.repeats,
              runIds: [],
              budgetReceipt: {
                reservationId: prepared.reservationId,
                reservedReplayCalls: prepared.worstReplayCalls,
                settledReplayCalls: actualReplayCalls,
                reservedArms: prepared.worstArms,
                settledArms: actualArms,
                reservedTokens: prepared.reserveTokens,
                settledTokens: actualTokens,
                reservedUsd: prepared.reserveUsd,
                observedBatchUsd: Number(fallbackObservedUsd.toFixed(8)),
                requestedTaskCount: prepared.selectedTasks.length,
                completedTaskCount: batchTaskEntries.length,
                haltedEarly: Boolean(budgetStop),
                budgetExceeded,
                overageTokens,
                overageUsd
              },
              createdAt: startedAt,
              finishedAt: new Date().toISOString()
            }
            mkdirSync(expVaultDir, { recursive: true })
            writeJsonAtomic(join(expVaultDir, 'experiment.json'), {
              ...errExp,
              internalError: err?.message ?? String(err)
            })
            mkdirSync(join(dir, 'public', 'experiments', prepared.experimentId), { recursive: true })
            writeJsonAtomic(join(dir, 'public', 'experiments', prepared.experimentId, 'experiment.json'), sanitizeExperimentForPublic(errExp))
            ledger.experiments.push(errExp)
            if (!Array.isArray(ledger.settledAttemptIds)) ledger.settledAttemptIds = []
            if (!ledger.settledAttemptIds.includes(prepared.experimentId)) {
              ledger.settledAttemptIds.push(prepared.experimentId)
            }
            syncLedgerViews(dir, ledger)
          } else if (ledger.budget.activeReservations.length !== beforeLen) {
            syncLedgerViews(dir, ledger)
          }
        })
      } catch {
        // Preserve original error if vault ledger could not be opened.
      }
    }
    throw err
  }
}

export function queryLedger(archiveDir, request = {}) {
  const dir = resolve(archiveDir)
  const view = request.view ?? 'overview'
  if (!QUERY_VIEWS.includes(view)) {
    throw new Error(`Invalid query view "${String(view)}": expected one of ${QUERY_VIEWS.join(', ')}`)
  }

  // Read strictly from public/state.json when present so queryLedger can NEVER leak vault data.
  const pubStatePath = join(dir, 'public', 'state.json')
  const legacyStatePath = join(dir, 'state.json')
  if (!existsSync(pubStatePath) && !existsSync(legacyStatePath)) {
    throw new Error(`Archive state not found in ${dir}`)
  }
  const state = existsSync(pubStatePath) ? readJson(pubStatePath) : readJson(legacyStatePath)

  const candFilter = Array.isArray(request.candidateIds) && request.candidateIds.length > 0
    ? new Set(request.candidateIds)
    : null
  const taskFilter = Array.isArray(request.taskIds) && request.taskIds.length > 0
    ? new Set(request.taskIds)
    : null
  const ctxFilter = typeof request.baseContextHash === 'string' && request.baseContextHash.trim()
    ? request.baseContextHash.trim()
    : null
  const compFilter = typeof request.comparability === 'string' && request.comparability.trim()
    ? request.comparability.trim()
    : null
  if (compFilter && !COMPARABILITY_LEVELS.includes(compFilter)) {
    throw new Error(`Invalid comparability filter "${compFilter}": expected one of ${COMPARABILITY_LEVELS.join(', ')}`)
  }
  const statusFilter = typeof request.status === 'string' && request.status.trim()
    ? request.status.trim()
    : null
  const splitFilter = typeof request.split === 'string' && request.split.trim()
    ? request.split.trim()
    : null

  if (view === 'overview') {
    const statusCounts = {}
    for (const c of state.candidates ?? []) {
      statusCounts[c.status] = (statusCounts[c.status] ?? 0) + 1
    }
    const comparabilityCounts = {}
    for (const e of state.experimentIndex ?? []) {
      const k = e.comparability ?? (e.split === 'validation' ? 'validation_gate' : 'unknown')
      comparabilityCounts[k] = (comparabilityCounts[k] ?? 0) + 1
    }
    return {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/orchestrator',
      action: 'query',
      view: 'overview',
      archive: dir,
      campaign: state.campaign,
      ...(state.project !== undefined && { project: state.project }),
      archiveVersion: state.archiveVersion ?? 1,
      ...(state.sourceCommitSeq !== undefined && { sourceCommitSeq: state.sourceCommitSeq }),
      isolationLevel: state.isolationLevel ?? 'process_untrusted',
      sandboxBackend: state.sandboxBackend ?? 'unsafe_local',
      ...(state.roleCapabilities && { roleCapabilities: state.roleCapabilities }),
      workspace: state.workspace ?? null,
      canonicalSearchContextHash: state.canonicalSearchContextHash ?? null,
      searchTasks: state.searchTasks ?? [],
      bestCandidateId: state.bestCandidateId,
      frontierIds: state.frontierIds,
      candidateCount: (state.candidates ?? []).length,
      candidateStatusCounts: statusCounts,
      experimentCount: (state.experimentIndex ?? []).length,
      experimentComparabilityCounts: comparabilityCounts,
      budget: ensureBudgetOverageFields(state.budget ?? { settled: state.budgetUsed }),
      cost: state.cost ?? null,
      validationQuota: state.validationQuota ?? null
    }
  }

  if (view === 'budget') {
    return {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/orchestrator',
      action: 'query',
      view: 'budget',
      archive: dir,
      budget: ensureBudgetOverageFields(state.budget ?? { settled: state.budgetUsed }),
      cost: state.cost ?? null,
      validationQuota: state.validationQuota ?? null
    }
  }

  if (view === 'candidates') {
    const list = (state.candidates ?? []).filter(c => {
      if (candFilter && !candFilter.has(c.id)) return false
      if (statusFilter && c.status !== statusFilter) return false
      return true
    })
    return {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/orchestrator',
      action: 'query',
      view: 'candidates',
      archive: dir,
      count: list.length,
      candidates: list
    }
  }

  if (view === 'experiments') {
    const exps = (state.experimentIndex ?? []).filter(e => {
      if (candFilter && !candFilter.has(e.candidateId)) return false
      if (splitFilter && e.split !== splitFilter) return false
      if (ctxFilter && e.evaluationContext?.baseContextHash !== ctxFilter) return false
      if (compFilter && e.comparability !== compFilter) return false
      if (statusFilter && e.status !== statusFilter) return false
      return true
    })
    return {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/orchestrator',
      action: 'query',
      view: 'experiments',
      archive: dir,
      count: exps.length,
      experiments: exps
    }
  }

  // Load public search runs from public/runs/<runId>/run.json
  const expById = new Map((state.experimentIndex ?? []).map(e => [e.id, e]))
  const pubRunsDir = join(dir, 'public', 'runs')
  const allPublicRuns = []
  if (existsSync(pubRunsDir)) {
    const entries = readdirSync(pubRunsDir, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name))
    for (const d of entries) {
      const rp = join(pubRunsDir, d.name, 'run.json')
      if (!existsSync(rp)) continue
      const r = readJson(rp)
      const parentExp = expById.get(r.experimentId)
      allPublicRuns.push({
        ...r,
        comparability: parentExp?.comparability ?? null
      })
    }
  }

  const filteredRuns = allPublicRuns.filter(r => {
    if (candFilter && !candFilter.has(r.candidateId)) return false
    if (taskFilter && !taskFilter.has(r.taskId)) return false
    if (ctxFilter && r.baseContextHash !== ctxFilter) return false
    if (compFilter && r.comparability !== compFilter) return false
    if (statusFilter && r.status !== statusFilter) return false
    return true
  })

  if (view === 'runs') {
    return {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/orchestrator',
      action: 'query',
      view: 'runs',
      archive: dir,
      count: filteredRuns.length,
      runs: filteredRuns
    }
  }

  // tasks_matrix view: aggregate public search runs by (taskId, candidateId)
  const cells = new Map()
  const seenTaskIds = new Set()
  const seenCandIds = new Set()
  for (const r of filteredRuns) {
    seenTaskIds.add(r.taskId)
    seenCandIds.add(r.candidateId)
    const key = `${r.taskId}\0${r.candidateId}`
    let cell = cells.get(key)
    if (!cell) {
      cell = {
        taskId: r.taskId,
        candidateId: r.candidateId,
        totalRuns: 0,
        passRuns: 0,
        failRuns: 0,
        errorRuns: 0,
        inconclusiveRuns: 0,
        singlePassRuns: 0,
        singleFailRuns: 0,
        pairwiseRejectedRuns: 0,
        scoreSum: 0,
        scoreCount: 0,
        failedEvaluators: new Set(),
        experimentIds: new Set(),
        runIds: []
      }
      cells.set(key, cell)
    }
    const admStatus = r.admissionStatus ?? r.status
    const sngStatus = r.singleStatus ?? r.status
    cell.totalRuns += 1
    if (admStatus === 'pass') cell.passRuns += 1
    else if (admStatus === 'fail') cell.failRuns += 1
    else if (admStatus === 'error') cell.errorRuns += 1
    else cell.inconclusiveRuns += 1
    if (sngStatus === 'pass') cell.singlePassRuns += 1
    else if (sngStatus === 'fail') cell.singleFailRuns += 1
    if (sngStatus === 'pass' && admStatus === 'fail') cell.pairwiseRejectedRuns += 1
    if (typeof r.score === 'number' && Number.isFinite(r.score)) {
      cell.scoreSum += r.score
      cell.scoreCount += 1
    }
    for (const fe of r.failedEvaluators ?? []) cell.failedEvaluators.add(fe)
    if (r.experimentId) cell.experimentIds.add(r.experimentId)
    cell.runIds.push(r.runId)
  }

  const matrix = [...cells.values()]
    .map(c => {
      const decisiveRuns = c.passRuns + c.failRuns
      const singleDecisiveRuns = c.singlePassRuns + c.singleFailRuns
      return {
        taskId: c.taskId,
        candidateId: c.candidateId,
        totalRuns: c.totalRuns,
        passRuns: c.passRuns,
        failRuns: c.failRuns,
        errorRuns: c.errorRuns,
        inconclusiveRuns: c.inconclusiveRuns,
        decisiveRuns,
        passRate: c.totalRuns > 0 ? Number((c.passRuns / c.totalRuns).toFixed(6)) : null,
        singlePassRuns: c.singlePassRuns,
        singleFailRuns: c.singleFailRuns,
        singleDecisiveRuns,
        singlePassRate: singleDecisiveRuns > 0 ? Number((c.singlePassRuns / singleDecisiveRuns).toFixed(6)) : null,
        pairwiseRejectedRuns: c.pairwiseRejectedRuns,
        meanScore: c.scoreCount > 0 ? Number((c.scoreSum / c.scoreCount).toFixed(6)) : null,
        failedEvaluators: [...c.failedEvaluators].sort(),
        experimentIds: [...c.experimentIds].sort(),
        runIds: c.runIds
      }
    })
    .sort((a, b) => a.taskId.localeCompare(b.taskId) || a.candidateId.localeCompare(b.candidateId))

  return {
    schemaVersion: 1,
    producer: 'dsh-agent-rsi/orchestrator',
    action: 'query',
    view: 'tasks_matrix',
    archive: dir,
    taskIds: [...seenTaskIds].sort(),
    candidateIds: [...seenCandIds].sort(),
    cells: matrix
  }
}

function summarizeRunRates(runs, statusKey = 'status') {
  let pass = 0
  let fail = 0
  let error = 0
  let inconclusive = 0
  for (const r of runs) {
    const st = statusKey === 'singleStatus' ? (r.singleStatus ?? r.status) : (r.admissionStatus ?? r.status)
    if (st === 'pass') pass += 1
    else if (st === 'fail') fail += 1
    else if (st === 'error') error += 1
    else inconclusive += 1
  }
  const decisive = pass + fail
  const rawPassRate = decisive > 0 ? pass / decisive : null
  return {
    total: runs.length,
    pass,
    fail,
    error,
    inconclusive,
    decisive,
    rawPassRate,
    passRate: rawPassRate !== null ? Number(rawPassRate.toFixed(6)) : null
  }
}

function computeRepeatAlignment(runsA, runsB) {
  const byRepA = new Map()
  const byRepB = new Map()
  for (const r of runsA) {
    const k = `${r.experimentId}\0${r.repeat ?? 'none'}`
    if (!byRepA.has(k)) byRepA.set(k, [])
    byRepA.get(k).push(r)
  }
  for (const r of runsB) {
    const k = `${r.experimentId}\0${r.repeat ?? 'none'}`
    if (!byRepB.has(k)) byRepB.set(k, [])
    byRepB.get(k).push(r)
  }
  const allKeys = new Set([...byRepA.keys(), ...byRepB.keys()])
  let matchedRepeatPairs = 0
  let unmatchedRepeatsA = 0
  let unmatchedRepeatsB = 0
  let excludedErrorOrInconclusivePairs = 0
  const isDecisive = r => {
    const st = r.admissionStatus ?? r.status
    return st === 'pass' || st === 'fail'
  }
  for (const k of allKeys) {
    const aList = byRepA.get(k) ?? []
    const bList = byRepB.get(k) ?? []
    const pairCount = Math.min(aList.length, bList.length)
    matchedRepeatPairs += pairCount
    for (let i = 0; i < pairCount; i++) {
      if (!isDecisive(aList[i]) || !isDecisive(bList[i])) excludedErrorOrInconclusivePairs += 1
    }
    unmatchedRepeatsA += Math.max(0, aList.length - pairCount)
    unmatchedRepeatsB += Math.max(0, bList.length - pairCount)
  }
  return {
    matchedRepeatPairs,
    unmatchedRepeatsA,
    unmatchedRepeatsB,
    excludedErrorOrInconclusivePairs
  }
}

function meanOfFinite(values) {
  const valid = values.filter(v => typeof v === 'number' && Number.isFinite(v))
  if (valid.length === 0) return null
  return Number((valid.reduce((acc, v) => acc + v, 0) / valid.length).toFixed(6))
}

function buildContemporaneousPaired(validRuns, expById, idA, idB, { baseContextHash = null, experimentId = null } = {}) {
  const emptyDenominators = {
    sourceExperiments: 0,
    excludedRuns: 0,
    totalRunsA: 0,
    totalRunsB: 0,
    decisiveRunsA: 0,
    decisiveRunsB: 0,
    matchedRepeatPairs: 0,
    unmatchedRepeatsA: 0,
    unmatchedRepeatsB: 0,
    excludedErrorOrInconclusivePairs: 0
  }
  const byExp = new Map()
  for (const r of validRuns) {
    if (!byExp.has(r.experimentId)) byExp.set(r.experimentId, { a: [], b: [], rolesA: new Set(), rolesB: new Set() })
    const bucket = byExp.get(r.experimentId)
    if (r.candidateId === idA) {
      bucket.a.push(r)
      if (r.armRole) bucket.rolesA.add(r.armRole)
    } else if (r.candidateId === idB) {
      bucket.b.push(r)
      if (r.armRole) bucket.rolesB.add(r.armRole)
    }
  }

  const sharedExpIds = []
  for (const [expId, b] of byExp.entries()) {
    if (b.a.length === 0 || b.b.length === 0) continue
    // Require distinct arm roles when armRole is recorded so self-comparisons or malformed duplicates are excluded.
    const sameRoleOnly = b.rolesA.size === 1 && b.rolesB.size === 1 && [...b.rolesA][0] === [...b.rolesB][0]
    if (sameRoleOnly) continue
    sharedExpIds.push(expId)
  }
  sharedExpIds.sort()

  if (sharedExpIds.length === 0) {
    return {
      comparable: false,
      reason: 'no_shared_experiment',
      unit: 'task',
      sourceExperimentIds: [],
      baseContextHash: baseContextHash ?? null,
      pairedTaskCount: 0,
      improvedTasks: [],
      regressedTasks: [],
      tiedTasks: [],
      excludedTasks: [],
      passRateMeanA: null,
      passRateMeanB: null,
      passRateDeltaMean: null,
      denominators: emptyDenominators,
      perTask: []
    }
  }

  const ctxSet = new Set(sharedExpIds.map(id => expById.get(id)?.evaluationContext?.baseContextHash ?? null).filter(Boolean))
  if (ctxSet.size > 1 && !baseContextHash && !experimentId) {
    return {
      comparable: false,
      reason: 'multiple_distinct_contexts',
      availableContextHashes: [...ctxSet].sort(),
      unit: 'task',
      sourceExperimentIds: sharedExpIds,
      baseContextHash: null,
      pairedTaskCount: 0,
      improvedTasks: [],
      regressedTasks: [],
      tiedTasks: [],
      excludedTasks: [],
      passRateMeanA: null,
      passRateMeanB: null,
      passRateDeltaMean: null,
      denominators: { ...emptyDenominators, sourceExperiments: sharedExpIds.length },
      perTask: []
    }
  }

  const byTask = new Map()
  for (const expId of sharedExpIds) {
    const expBucket = byExp.get(expId)
    for (const r of [...expBucket.a, ...expBucket.b]) {
      let t = byTask.get(r.taskId)
      if (!t) {
        t = { a: [], b: [], expIds: new Set() }
        byTask.set(r.taskId, t)
      }
      t.expIds.add(expId)
      if (r.candidateId === idA) t.a.push(r)
      else if (r.candidateId === idB) t.b.push(r)
    }
  }

  const improvedTasks = []
  const regressedTasks = []
  const tiedTasks = []
  const excludedTasks = []
  const perTask = []
  const totals = {
    sourceExperiments: sharedExpIds.length,
    totalRunsA: 0,
    totalRunsB: 0,
    decisiveRunsA: 0,
    decisiveRunsB: 0,
    matchedRepeatPairs: 0,
    unmatchedRepeatsA: 0,
    unmatchedRepeatsB: 0,
    excludedErrorOrInconclusivePairs: 0
  }

  for (const taskId of [...byTask.keys()].sort()) {
    const bucket = byTask.get(taskId)
    if (bucket.a.length === 0 || bucket.b.length === 0) continue
    const statsA = summarizeRunRates(bucket.a, 'status')
    const statsB = summarizeRunRates(bucket.b, 'status')
    const singleA = summarizeRunRates(bucket.a, 'singleStatus')
    const singleB = summarizeRunRates(bucket.b, 'singleStatus')
    const align = computeRepeatAlignment(bucket.a, bucket.b)
    totals.totalRunsA += statsA.total
    totals.totalRunsB += statsB.total
    totals.decisiveRunsA += statsA.decisive
    totals.decisiveRunsB += statsB.decisive
    totals.matchedRepeatPairs += align.matchedRepeatPairs
    totals.unmatchedRepeatsA += align.unmatchedRepeatsA
    totals.unmatchedRepeatsB += align.unmatchedRepeatsB
    totals.excludedErrorOrInconclusivePairs += align.excludedErrorOrInconclusivePairs

    const delta = (statsA.rawPassRate !== null && statsB.rawPassRate !== null)
      ? Number((statsB.rawPassRate - statsA.rawPassRate).toFixed(6))
      : null
    const singleDelta = (singleA.rawPassRate !== null && singleB.rawPassRate !== null)
      ? Number((singleB.rawPassRate - singleA.rawPassRate).toFixed(6))
      : null

    if (delta === null) excludedTasks.push(taskId)
    else if (delta > 1e-9) improvedTasks.push(taskId)
    else if (delta < -1e-9) regressedTasks.push(taskId)
    else tiedTasks.push(taskId)

    perTask.push({
      taskId,
      experimentIds: [...bucket.expIds].sort(),
      runsA: statsA.total,
      runsB: statsB.total,
      decisiveRunsA: statsA.decisive,
      decisiveRunsB: statsB.decisive,
      errorRunsA: statsA.error,
      errorRunsB: statsB.error,
      passRateA: statsA.passRate,
      passRateB: statsB.passRate,
      passRateDelta: delta,
      singlePassRateA: singleA.passRate,
      singlePassRateB: singleB.passRate,
      singlePassRateDelta: singleDelta,
      pairedRepeats: align.matchedRepeatPairs,
      unmatchedRepeatsA: align.unmatchedRepeatsA,
      unmatchedRepeatsB: align.unmatchedRepeatsB,
      excludedErrorOrInconclusivePairs: align.excludedErrorOrInconclusivePairs,
      runIdsA: bucket.a.map(r => r.runId),
      runIdsB: bucket.b.map(r => r.runId)
    })
  }

  return {
    comparable: perTask.length > 0,
    ...(perTask.length === 0 && { reason: 'no_shared_tasks' }),
    unit: 'task',
    sourceExperimentIds: sharedExpIds,
    baseContextHash: baseContextHash ?? (ctxSet.size === 1 ? [...ctxSet][0] : null),
    pairedTaskCount: perTask.length,
    improvedTasks,
    regressedTasks,
    tiedTasks,
    excludedTasks,
    passRateMeanA: meanOfFinite(perTask.map(t => t.passRateA)),
    passRateMeanB: meanOfFinite(perTask.map(t => t.passRateB)),
    passRateDeltaMean: meanOfFinite(perTask.map(t => t.passRateDelta)),
    denominators: totals,
    perTask
  }
}

function buildHistoricalPooled(validRuns, idA, idB) {
  const byTask = new Map()
  const expSetA = new Set()
  const expSetB = new Set()
  const ctxSetA = new Set()
  const ctxSetB = new Set()
  for (const r of validRuns) {
    let t = byTask.get(r.taskId)
    if (!t) {
      t = { a: [], b: [] }
      byTask.set(r.taskId, t)
    }
    if (r.candidateId === idA) {
      t.a.push(r)
      if (r.experimentId) expSetA.add(r.experimentId)
      if (r.baseContextHash) ctxSetA.add(r.baseContextHash)
    } else if (r.candidateId === idB) {
      t.b.push(r)
      if (r.experimentId) expSetB.add(r.experimentId)
      if (r.baseContextHash) ctxSetB.add(r.baseContextHash)
    }
  }
  const perTask = []
  let sampleImbalance = false
  for (const taskId of [...byTask.keys()].sort()) {
    const bucket = byTask.get(taskId)
    if (bucket.a.length === 0 || bucket.b.length === 0) continue
    const statsA = summarizeRunRates(bucket.a, 'status')
    const statsB = summarizeRunRates(bucket.b, 'status')
    const singleA = summarizeRunRates(bucket.a, 'singleStatus')
    const singleB = summarizeRunRates(bucket.b, 'singleStatus')
    if (statsA.total !== statsB.total) sampleImbalance = true
    const delta = (statsA.rawPassRate !== null && statsB.rawPassRate !== null)
      ? Number((statsB.rawPassRate - statsA.rawPassRate).toFixed(6))
      : null
    const singleDelta = (singleA.rawPassRate !== null && singleB.rawPassRate !== null)
      ? Number((singleB.rawPassRate - singleA.rawPassRate).toFixed(6))
      : null
    perTask.push({
      taskId,
      runsA: statsA.total,
      runsB: statsB.total,
      decisiveRunsA: statsA.decisive,
      decisiveRunsB: statsB.decisive,
      errorRunsA: statsA.error,
      errorRunsB: statsB.error,
      passRateA: statsA.passRate,
      passRateB: statsB.passRate,
      passRateDelta: delta,
      singlePassRateA: singleA.passRate,
      singlePassRateB: singleB.passRate,
      singlePassRateDelta: singleDelta,
      experimentIdsA: [...new Set(bucket.a.map(r => r.experimentId).filter(Boolean))].sort(),
      experimentIdsB: [...new Set(bucket.b.map(r => r.experimentId).filter(Boolean))].sort()
    })
  }
  const allCtx = new Set([...ctxSetA, ...ctxSetB])
  return {
    unit: 'pooled_historical_runs',
    sourceExperimentIdsA: [...expSetA].sort(),
    sourceExperimentIdsB: [...expSetB].sort(),
    contextHashesA: [...ctxSetA].sort(),
    contextHashesB: [...ctxSetB].sort(),
    mixedContexts: allCtx.size > 1,
    sampleImbalance,
    pairedTaskCount: perTask.length,
    passRateMeanA: meanOfFinite(perTask.map(t => t.passRateA)),
    passRateMeanB: meanOfFinite(perTask.map(t => t.passRateB)),
    passRateDeltaMean: meanOfFinite(perTask.map(t => t.passRateDelta)),
    perTask
  }
}

export function diffCandidates(archiveDir, {
  candidateA,
  candidateB,
  baseContextHash = null,
  experimentId = null,
  scope = 'both'
} = {}) {
  const dir = resolve(archiveDir)
  const idA = assertNonEmptyString(candidateA, 'candidateA')
  const idB = assertNonEmptyString(candidateB, 'candidateB')
  if (!DIFF_SCOPES.includes(scope)) {
    throw new Error(`Invalid scope "${String(scope)}": expected one of ${DIFF_SCOPES.join(', ')}`)
  }
  if (experimentId !== null && experimentId !== undefined) {
    assertNonEmptyString(experimentId, 'experimentId')
  }
  const pubStatePath = join(dir, 'public', 'state.json')
  const state = existsSync(pubStatePath) ? readJson(pubStatePath) : readJson(join(dir, 'state.json'))

  const candA = (state.candidates ?? []).find(c => c.id === idA)
  if (!candA) throw new Error(`Candidate "${idA}" not found in archive`)
  const candB = (state.candidates ?? []).find(c => c.id === idB)
  if (!candB) throw new Error(`Candidate "${idB}" not found in archive`)

  const snapshotDiff = diffCandidateSnapshots(candA, candB)
  const expQuery = queryLedger(dir, { view: 'experiments', split: 'search' })
  const expById = new Map((expQuery.experiments ?? []).map(e => [e.id, e]))
  const runsQuery = queryLedger(dir, {
    view: 'runs',
    candidateIds: [idA, idB],
    ...(baseContextHash && { baseContextHash })
  })

  const validRuns = []
  let excludedInvalidExpRuns = 0
  for (const r of runsQuery.runs) {
    if (experimentId && r.experimentId !== experimentId) continue
    const exp = expById.get(r.experimentId)
    if (exp && (exp.modelConsistency === 'mismatch' || exp.budgetExceeded === true || exp.comparability === 'incomparable' || exp.isCalibration === true)) {
      excludedInvalidExpRuns += 1
      continue
    }
    validRuns.push(r)
  }

  const contemporaneousPaired = (scope === 'both' || scope === 'contemporaneous')
    ? buildContemporaneousPaired(validRuns, expById, idA, idB, { baseContextHash, experimentId })
    : undefined
  if (contemporaneousPaired) {
    contemporaneousPaired.denominators.excludedRuns = excludedInvalidExpRuns
  }
  const historicalPooled = (scope === 'both' || scope === 'historical')
    ? buildHistoricalPooled(validRuns, idA, idB)
    : undefined

  // Legacy pooled v0.4 pairedOutcomes retained for schemaVersion 1 compatibility.
  const byTask = new Map()
  for (const r of runsQuery.runs) {
    if (experimentId && r.experimentId !== experimentId) continue
    let entry = byTask.get(r.taskId)
    if (!entry) {
      entry = { [idA]: [], [idB]: [] }
      byTask.set(r.taskId, entry)
    }
    if (entry[r.candidateId]) entry[r.candidateId].push(r)
  }
  const improvedTasks = []
  const regressedTasks = []
  const tiedTasks = []
  const perTask = []
  for (const taskId of [...byTask.keys()].sort()) {
    const bucket = byTask.get(taskId)
    const runsA = bucket[idA]
    const runsB = bucket[idB]
    if (runsA.length === 0 || runsB.length === 0) continue
    const rateA = runsA.filter(r => r.status === 'pass').length / runsA.length
    const rateB = runsB.filter(r => r.status === 'pass').length / runsB.length
    const delta = Number((rateB - rateA).toFixed(6))
    if (delta > 1e-9) improvedTasks.push(taskId)
    else if (delta < -1e-9) regressedTasks.push(taskId)
    else tiedTasks.push(taskId)
    perTask.push({
      taskId,
      runsA: runsA.length,
      runsB: runsB.length,
      passRateA: Number(rateA.toFixed(6)),
      passRateB: Number(rateB.toFixed(6)),
      passRateDelta: delta
    })
  }

  return {
    schemaVersion: 1,
    producer: 'dsh-agent-rsi/orchestrator',
    action: 'diff-candidates',
    archive: dir,
    candidateA: idA,
    candidateB: idB,
    scope,
    ...(experimentId && { experimentId }),
    snapshotDiff,
    ...(contemporaneousPaired !== undefined && { contemporaneousPaired }),
    ...(historicalPooled !== undefined && { historicalPooled }),
    pairedOutcomes: {
      legacySemantics: 'pooled_public_runs_v04',
      preferField: 'contemporaneousPaired',
      pairedTaskCount: perTask.length,
      improvedTasks,
      regressedTasks,
      tiedTasks,
      perTask
    }
  }
}

export function exportCandidate(archiveDir, { candidateId = null, outDir }) {
  const dir = resolve(archiveDir)
  assertNonEmptyString(outDir, 'outDir')
  const targetOut = resolve(outDir)
  const hostState = readJson(join(dir, 'state.json'))
  const targetId = candidateId || hostState.bestCandidateId
  if (!targetId) throw new Error('No target candidate available to export')

  const cand = (hostState.candidates ?? []).find(c => c.id === targetId)
  if (!cand) throw new Error(`Candidate "${targetId}" not found in archive`)
  verifyHarnessSnapshot(cand)

  // Collect full ancestor lineage DAG.
  const byId = new Map((hostState.candidates ?? []).map(c => [c.id, c]))
  const lineage = []
  const visited = new Set()
  const visit = id => {
    if (!id || visited.has(id)) return
    visited.add(id)
    const node = byId.get(id)
    if (!node) return
    const parents = Array.isArray(node.parentIds)
      ? node.parentIds
      : (node.parentId ? [node.parentId] : [])
    for (const pid of parents) visit(pid)
    lineage.push({
      id: node.id,
      parentIds: parents,
      hypothesis: node.hypothesis ?? null,
      manifestHash: node.harness?.manifestHash ?? null,
      workspaceRef: node.workspaceRef ?? null,
      status: node.status
    })
  }
  visit(targetId)

  rmSync(targetOut, { recursive: true, force: true })
  mkdirSync(targetOut, { recursive: true })
  const exportedHarnessDir = join(targetOut, 'harness')
  if (cand.harness?.dir && existsSync(cand.harness.dir)) {
    cpSync(cand.harness.dir, exportedHarnessDir, { recursive: true })
  }

  const holdoutSummary = hostState.holdout && hostState.holdout.candidateId === targetId
    ? {
      status: hostState.holdout.status,
      holdoutHash: hostState.holdout.holdoutHash,
      taskCount: hostState.holdout.taskCount,
      repeats: hostState.holdout.repeats,
      metrics: hostState.holdout.metrics,
      verifiedAt: hostState.holdout.verifiedAt
    }
    : null

  const bundle = {
    schemaVersion: 1,
    producer: 'dsh-agent-rsi/orchestrator',
    exportedAt: new Date().toISOString(),
    campaign: hostState.campaign,
    ...(hostState.project !== undefined && { project: hostState.project }),
    configHash: hostState.configHash,
    isolationLevel: hostState.isolationLevel ?? 'process_untrusted',
    candidateId: cand.id,
    manifestHash: cand.harness?.manifestHash ?? null,
    filesHash: cand.harness?.filesHash ?? null,
    variant: {
      ...cand.variant,
      ...(cand.variant?.patch && { patch: './harness/' + (readJson(join(exportedHarnessDir, 'manifest.json')).patchSnapshotRelPath ?? '') })
    },
    complexity: cand.complexity ?? null,
    canonicalMetrics: cand.metrics ?? null,
    contextMetrics: cand.contextMetrics ?? {},
    validation: cand.validation ?? null,
    holdout: holdoutSummary,
    lineage
  }
  const bundlePath = join(targetOut, 'bundle.json')
  writeJsonAtomic(bundlePath, bundle)

  return {
    schemaVersion: 1,
    producer: 'dsh-agent-rsi/orchestrator',
    action: 'export',
    archive: dir,
    candidateId: cand.id,
    outDir: targetOut,
    bundlePath,
    manifestHash: bundle.manifestHash,
    lineageDepth: lineage.length,
    holdoutVerified: Boolean(holdoutSummary && holdoutSummary.status === 'admitted')
  }
}

export function verifyLedgerHoldout(archiveDir, holdoutInput, {
  candidateId,
  outPath,
  retryOfAttemptId = null,
  quotaRegistryPath: quotaRegOverride = null,
  tools,
  useSandbox = true,
  rawToolOpts = {}
} = {}) {
  const dir = resolve(archiveDir)
  const ensureVerificationState = ledger => {
    let hasLegacyUnknownHistory = false
    let legacyHoldoutSnapshot = null
    if (!Array.isArray(ledger.holdoutHistory)) {
      if (ledger.holdout && typeof ledger.holdout === 'object') {
        hasLegacyUnknownHistory = true
        legacyHoldoutSnapshot = structuredClone(ledger.holdout)
      }
      ledger.holdoutHistory = []
    }
    if (!ledger.counters || typeof ledger.counters !== 'object') {
      ledger.counters = { nextExperimentSeq: 1, nextRunSeq: 1, nextHoldoutAttemptSeq: 1 }
    }
    if (!Number.isSafeInteger(ledger.counters.nextHoldoutAttemptSeq) || ledger.counters.nextHoldoutAttemptSeq < 1) {
      ledger.counters.nextHoldoutAttemptSeq = ledger.holdoutHistory.length + 1
    }
    if (!ledger.verificationBudget || typeof ledger.verificationBudget !== 'object') {
      ledger.verificationBudget = {
        mode: ledger.config?.budget?.verification?.mode ?? 'within_total',
        caps: {
          maxHoldoutAttempts: ledger.config?.budget?.verification?.maxHoldoutAttempts ?? null,
          maxReplayCalls: ledger.config?.budget?.verification?.maxReplayCalls ?? null,
          maxTotalTokens: ledger.config?.budget?.verification?.maxTotalTokens ?? null,
          maxCostUsd: ledger.config?.budget?.verification?.maxCostUsd ?? null
        },
        settled: { attempts: 0, replayCalls: 0, arms: 0, totalTokens: 0, costUsd: 0 },
        activeReservations: []
      }
    }
    if (!Array.isArray(ledger.verificationBudget.activeReservations)) {
      ledger.verificationBudget.activeReservations = []
    }
    return { hasLegacyUnknownHistory, legacyHoldoutSnapshot }
  }

  const buildCandidateEligibility = (ledger, targetCand, targetId) => {
    const searchExps = (ledger.experiments ?? []).filter(e => e.split === 'search' && e.candidateId === targetId && !e.isCalibration)
    const canonicalSearchAdmitted = targetCand.status === 'admitted' && targetCand.canonicalEligible !== false
    const valConfigured = Boolean(ledger.config?.validation)
    const valExps = (ledger.experiments ?? []).filter(e => e.split === 'validation' && e.candidateId === targetId)
    const valAdmitted = Boolean(targetCand.validation?.status === 'admitted' || valExps.some(e => e.status === 'admitted'))
    return {
      searchEvaluated: searchExps.length > 0 || targetCand.metrics !== null,
      canonicalSearchAdmitted,
      validationConfigured: valConfigured,
      validationEvaluated: valExps.length > 0 || Boolean(targetCand.validation),
      validationAdmitted: valAdmitted,
      wasBestCandidateAtVerifyTime: ledger.bestCandidateId === targetId
    }
  }

  const prepared = withLedgerLock(dir, () => {
    const { ledger } = loadVaultLedger(dir)
    const reqCaps = ledger.config?.sandbox?.requiredCapabilities ?? []
    if (reqCaps.length > 0) {
      enforceRequiredCapabilities(computeLedgerRoleCapabilities(dir, ledger), reqCaps)
    }
    const { hasLegacyUnknownHistory, legacyHoldoutSnapshot } = ensureVerificationState(ledger)
    if (ledger.evalFreeze) verifyEvalFreeze(ledger.evalFreeze)
    if (ledger.holdoutFreeze) verifyEvalFreeze(ledger.holdoutFreeze)
    if (ledger.sandbox?.requireIsolation && tools?.__isDefaultCliTools && ledger.sandbox.backend !== 'bwrap') {
      const err = new Error(
        `Sandbox isolation is required (sandbox.requireIsolation=true), but resolved backend "${ledger.sandbox.backend}" does not provide enforced OS isolation yet for verify`
      )
      err.code = 'ISOLATION_REQUIRED'
      throw err
    }
    if (useSandbox && tools?.__isDefaultCliTools && ledger.sandbox?.backend === 'container') {
      throw new Error('Container sandbox execution requires an explicit container image wrapper; use sandbox.mode="bwrap" or "auto"')
    }

    const targetId = candidateId || ledger.bestCandidateId
    if (!targetId || targetId === 'seed') {
      throw new Error('No admitted non-seed candidate available for holdout verification')
    }
    const targetCandidate = ledger.candidates.find(c => c.id === targetId)
    if (!targetCandidate) {
      throw new Error(`Holdout target candidate not found: "${targetId}"`)
    }
    const seedCandidate = ledger.candidates.find(c => c.id === 'seed')
    if (!seedCandidate) {
      throw new Error('Archive is missing seed candidate required for Fresh Seed holdout verification')
    }
    verifyHarnessSnapshot(seedCandidate)
    verifyHarnessSnapshot(targetCandidate)

    const holdout = loadHoldoutConfig(holdoutInput, {
      project: ledger.project,
      campaignTasks: ledger.reservedTasks ?? []
    })
    const freezeEnabled = ledger.config.mutation?.freezeEvalSpecs !== false
    const holdoutBaseDir = typeof holdoutInput === 'string'
      ? dirname(resolve(holdoutInput))
      : (ledger.baseDir ?? process.cwd())
    const sessionHoldoutFreeze = freezeEnabled
      ? buildEvalFreezeManifest({ tasks: [], holdout }, { baseDir: holdoutBaseDir, includeHoldout: true })
      : null
    if (sessionHoldoutFreeze) verifyEvalFreeze(sessionHoldoutFreeze)

    const vBudget = ledger.verificationBudget
    const vMode = vBudget.mode ?? 'within_total'
    const worstReplayCalls = holdout.tasks.length
    const worstArms = holdout.tasks.length * holdout.repeats * 2
    const activeModel = targetCandidate.variant?.model ?? ledger.config.seedVariant?.model ?? null
    const reserveTokens = estimateReservationTokens(ledger, worstArms)
    const reserveUsd = estimateReservationUsd(ledger, activeModel, worstArms)

    if (vBudget.caps.maxHoldoutAttempts !== null) {
      const usedAttempts = (vBudget.settled.attempts ?? 0) + vBudget.activeReservations.length
      if (usedAttempts + 1 > vBudget.caps.maxHoldoutAttempts) {
        const err = new Error(`Holdout attempt budget exhausted: ${usedAttempts}/${vBudget.caps.maxHoldoutAttempts} attempts used`)
        err.code = 'BUDGET_INSUFFICIENT'
        throw err
      }
    }

    const budgetView = computeBudgetView(ledger)
    if (vMode === 'within_total') {
      if (worstReplayCalls > budgetView.remaining.replayCalls) {
        const err = new Error(
          `Budget insufficient for holdout verification (mode=within_total): requires ${worstReplayCalls} replay call(s), only ${budgetView.remaining.replayCalls} remaining (cap: ${budgetView.caps.maxReplayCalls})`
        )
        err.code = 'BUDGET_INSUFFICIENT'
        throw err
      }
      if (budgetView.caps.maxTotalTokens !== null && (budgetView.remaining.totalTokens <= 0 || reserveTokens > budgetView.remaining.totalTokens)) {
        const err = new Error(
          `Token budget insufficient for holdout verification: estimated reservation ${reserveTokens} exceeds remaining ${budgetView.remaining.totalTokens}`
        )
        err.code = 'BUDGET_INSUFFICIENT'
        throw err
      }
      if (budgetView.caps.maxCostUsd !== null && (budgetView.remaining.costUsd <= 0 || reserveUsd > budgetView.remaining.costUsd + 1e-12)) {
        const err = new Error(
          `Cost budget insufficient for holdout verification: estimated reservation $${reserveUsd.toFixed(6)} exceeds remaining $${budgetView.remaining.costUsd.toFixed(6)}`
        )
        err.code = 'BUDGET_INSUFFICIENT'
        throw err
      }
    }
    const vReservedCalls = vBudget.activeReservations.reduce((s, r) => s + (r.replayCalls ?? 0), 0)
    const vReservedTokens = vBudget.activeReservations.reduce((s, r) => s + (r.tokens ?? 0), 0)
    const vReservedUsd = vBudget.activeReservations.reduce((s, r) => s + (r.usd ?? 0), 0)
    if (vBudget.caps.maxReplayCalls !== null) {
      const vRemCalls = Math.max(0, vBudget.caps.maxReplayCalls - (vBudget.settled.replayCalls ?? 0) - vReservedCalls)
      if (worstReplayCalls > vRemCalls) {
        const err = new Error(
          `Verification budget insufficient: requires ${worstReplayCalls} replay call(s), only ${vRemCalls} remaining (verification cap: ${vBudget.caps.maxReplayCalls})`
        )
        err.code = 'BUDGET_INSUFFICIENT'
        throw err
      }
    }
    if (vBudget.caps.maxTotalTokens !== null) {
      const vRemTok = Math.max(0, vBudget.caps.maxTotalTokens - (vBudget.settled.totalTokens ?? 0) - vReservedTokens)
      if (vRemTok <= 0 || reserveTokens > vRemTok) {
        const err = new Error(
          `Verification token budget insufficient: estimated ${reserveTokens} exceeds remaining ${vRemTok}`
        )
        err.code = 'BUDGET_INSUFFICIENT'
        throw err
      }
    }
    if (vBudget.caps.maxCostUsd !== null) {
      const vRemUsd = Math.max(0, vBudget.caps.maxCostUsd - (vBudget.settled.costUsd ?? 0) - vReservedUsd)
      if (vRemUsd <= 0 || reserveUsd > vRemUsd + 1e-12) {
        const err = new Error(
          `Verification cost budget insufficient: estimated $${reserveUsd.toFixed(6)} exceeds remaining $${vRemUsd.toFixed(6)}`
        )
        err.code = 'BUDGET_INSUFFICIENT'
        throw err
      }
    }

    const quotaRegistryPath = quotaRegOverride ?? ledger.validationQuota?.quotaRegistryPath ?? ledger.config?.sandbox?.quotaRegistryPath ?? defaultQuotaRegistryPath()
    const maskedSet = new Set(collectLedgerMaskedFiles(ledger))
    maskedSet.add(resolve(quotaRegistryPath))
    if (typeof holdoutInput === 'string') maskedSet.add(resolve(holdoutInput))
    for (const entry of sessionHoldoutFreeze?.files ?? []) {
      if (entry?.path) maskedSet.add(entry.path)
    }
    for (const ht of holdout.tasks) {
      if (ht?.spec) maskedSet.add(ht.spec)
    }

    const holdoutDatasetHash = computeHoldoutDatasetHash(holdout)
    const holdoutProtocolHash = computeHoldoutHash(holdout, { candidate: targetCandidate, seedCandidate })
    const attemptSeq = ledger.counters.nextHoldoutAttemptSeq++
    const attemptId = `attempt-${String(attemptSeq).padStart(4, '0')}`
    const reservationId = `vres-${randomUUID()}`
    const startedAt = new Date().toISOString()

    const reservation = {
      id: reservationId,
      attemptId,
      kind: 'holdout',
      dispatchState: 'reserved',
      ownerPid: process.pid,
      ownerHost: hostname(),
      candidateId: targetId,
      split: 'holdout',
      mode: vMode,
      replayCalls: worstReplayCalls,
      arms: worstArms,
      tokens: reserveTokens,
      usd: reserveUsd,
      createdAt: startedAt
    }
    if (vMode === 'within_total') {
      ledger.budget.activeReservations.push(reservation)
    }
    vBudget.activeReservations.push(reservation)

    const candidateEligibility = buildCandidateEligibility(ledger, targetCandidate, targetId)
    const priorArchiveAttempts = ledger.holdoutHistory.filter(h => h.holdoutDatasetHash === holdoutDatasetHash).length
    const registryScopeProject = holdout.project ?? ledger.project ?? null
    const registryTouch = recordHoldoutDatasetAttemptStart({
      quotaRegistryPath,
      project: registryScopeProject,
      campaign: ledger.campaign,
      archiveDir: dir,
      holdoutDatasetHash,
      attemptId,
      candidateId: targetId,
      retryOfAttemptId
    })
    const eligibility = classifyHoldoutEligibility({
      verificationPlan: ledger.verificationPlan ?? null,
      preRegisteredHoldout: ledger.preRegisteredHoldout ?? null,
      holdoutDatasetHash,
      holdoutRepeats: holdout.repeats,
      candidateId: targetId,
      candidateEligibility,
      priorArchiveAttempts,
      priorRegistryAttempts: registryTouch.priorRegistryAttempts,
      hasLegacyUnknownHistory,
      hasProjectScope: Boolean(registryScopeProject)
    })

    const vaultAttemptDir = join(dir, 'vault', 'holdout', 'attempts', attemptId)
    const hostAttemptDir = join(dir, 'holdout', 'attempts', attemptId)
    mkdirSync(vaultAttemptDir, { recursive: true })
    mkdirSync(hostAttemptDir, { recursive: true })
    if (process.platform !== 'win32') {
      try { chmodSync(join(dir, 'vault', 'holdout', 'attempts'), 0o700) } catch { /* ignore */ }
      try { chmodSync(vaultAttemptDir, 0o700) } catch { /* ignore */ }
      try { chmodSync(join(dir, 'holdout', 'attempts'), 0o700) } catch { /* ignore */ }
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
      holdoutHash: holdoutProtocolHash,
      verificationEligibility: eligibility.classification,
      verificationEligibilityReasons: eligibility.reasons,
      candidateEligibility,
      priorArchiveAttempts,
      priorRegistryAttempts: registryTouch.priorRegistryAttempts,
      ...(retryOfAttemptId && { retryOfAttemptId }),
      startedAt
    }
    writeJsonAtomic(join(vaultAttemptDir, 'attempt.json'), preExecAttempt)
    writeJsonAtomic(join(hostAttemptDir, 'attempt.json'), preExecAttempt)
    syncLedgerViews(dir, ledger)

    return {
      attemptId,
      attemptSeq,
      reservationId,
      verificationMode: vMode,
      retryOfAttemptId,
      startedAt,
      targetId,
      targetCandidate: structuredClone(targetCandidate),
      seedCandidate: structuredClone(seedCandidate),
      canonicalModelLock: {
        provider: ledger.canonicalModelLock?.provider ?? seedCandidate.variant?.provider ?? ledger.canonicalObservedProvider ?? null,
        model: ledger.canonicalModelLock?.model ?? seedCandidate.variant?.model ?? ledger.canonicalObservedModel ?? null
      },
      holdout,
      holdoutDatasetHash,
      holdoutHash: holdoutProtocolHash,
      holdoutProtocolHash,
      candidateEligibility,
      eligibility,
      registryTouch,
      hasLegacyUnknownHistory,
      legacyHoldoutSnapshot,
      vaultAttemptDir,
      hostAttemptDir,
      sessionHoldoutFreeze,
      evalFreeze: ledger.evalFreeze ?? null,
      holdoutFreeze: ledger.holdoutFreeze ?? null,
      config: ledger.config,
      sandbox: ledger.sandbox,
      workspaceDir: ledger.workspace?.dir ?? null,
      maskedFiles: [...maskedSet]
    }
  })

  const verifyAllFreezesAndSnapshots = () => {
    if (prepared.evalFreeze) verifyEvalFreeze(prepared.evalFreeze)
    if (prepared.holdoutFreeze) verifyEvalFreeze(prepared.holdoutFreeze)
    if (prepared.sessionHoldoutFreeze) verifyEvalFreeze(prepared.sessionHoldoutFreeze)
    verifyHarnessSnapshot(prepared.seedCandidate)
    verifyHarnessSnapshot(prepared.targetCandidate)
  }

  const seedExecVariant = resolveExecVariantFromSnapshot(prepared.seedCandidate)
  const targetExecVariant = resolveExecVariantFromSnapshot(prepared.targetCandidate)

  const replayInvoker = (useSandbox && prepared.sandbox.backend === 'bwrap' && tools?.__isDefaultCliTools)
    ? createSandboxedReplayInvoke({
      archiveDir: dir,
      researchWorkspaceDir: prepared.workspaceDir,
      getMaskedFiles: () => prepared.maskedFiles,
      getHarnessDirs: () => [
        prepared.seedCandidate?.harness?.dir ?? null,
        prepared.targetCandidate?.harness?.dir ?? null
      ].filter(Boolean),
      sandboxBackend: prepared.sandbox.backend,
      baseToolOpts: rawToolOpts
    })
    : tools.runReplayJson

  const evalInvoker = (useSandbox && tools?.__isDefaultCliTools)
    ? req => runEvalJson(req, {
      ...rawToolOpts,
      env: {
        ...(rawToolOpts.env ?? {}),
        DSH_EVAL_COMMAND_SANDBOX: prepared.sandbox.backend === 'bwrap' ? 'bwrap' : 'clean_env'
      }
    })
    : tools.runEvalJson

  const vaultHoldoutDir = join(dir, 'vault', 'holdout', prepared.targetId)
  mkdirSync(vaultHoldoutDir, { recursive: true })
  const activeProject = prepared.holdout.project !== undefined ? prepared.holdout.project : prepared.config.project

  let actualReplayCalls = 0
  let actualArms = 0
  let actualTokens = 0
  const pendingArms = []
  const evalResults = []
  let settled = false

  const releaseAndBuildFirst = (ledger, currentSummary) => {
    ledger.budget.activeReservations = ledger.budget.activeReservations.filter(r => r.id !== prepared.reservationId)
    if (ledger.verificationBudget?.activeReservations) {
      ledger.verificationBudget.activeReservations = ledger.verificationBudget.activeReservations.filter(r => r.id !== prepared.reservationId)
    }
    if (prepared.hasLegacyUnknownHistory) {
      return {
        status: 'unknown',
        unknownLegacyArchive: true,
        legacySnapshotStatus: prepared.legacyHoldoutSnapshot?.status ?? null,
        legacyCandidateId: prepared.legacyHoldoutSnapshot?.candidateId ?? null
      }
    }
    return ledger.holdoutHistory.length > 0 ? ledger.holdoutHistory[0] : currentSummary
  }

  const writeAttemptsIndex = (ledger, firstAttempt) => {
    const indexPath = join(dir, 'holdout', 'attempts', 'index.json')
    writeJsonAtomic(indexPath, {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/orchestrator',
      totalAttempts: ledger.holdoutHistory.length,
      firstAttempt,
      attempts: ledger.holdoutHistory
    })
    if (process.platform !== 'win32' && existsSync(indexPath)) {
      try { chmodSync(indexPath, 0o600) } catch { /* ignore */ }
    }
  }

  try {
    for (const task of prepared.holdout.tasks) {
      verifyAllFreezesAndSnapshots()
      const taskHash = sha256Hex(`holdout:${prepared.attemptId}:${prepared.targetId}:${task.id}:${Date.now()}`).slice(0, 12)
      const worktreeMountDir = join(dir, 'wt', `holdout-${taskHash}`)
      const worktreesDir = join(worktreeMountDir, 'compare')
      rmSync(worktreesDir, { recursive: true, force: true })
      mkdirSync(worktreeMountDir, { recursive: true })
      const vaultTaskDir = join(prepared.vaultAttemptDir, 'tasks', task.id)
      const compatTaskDir = join(vaultHoldoutDir, 'tasks', task.id)
      mkdirSync(vaultTaskDir, { recursive: true })
      mkdirSync(compatTaskDir, { recursive: true })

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
        ...(prepared.config.orderPolicy !== undefined && { orderPolicy: prepared.config.orderPolicy }),
        ...((prepared.config.orderPolicy === 'balanced_block' || prepared.config.orderSeed !== undefined) && {
          orderSeed: `${prepared.config.orderSeed ?? prepared.attemptId}:${task.id}`
        }),
        repeats: prepared.holdout.repeats,
        variants: [
          { name: 'baseline', ...seedExecVariant },
          { name: prepared.targetId, ...targetExecVariant }
        ]
      }

      if (actualReplayCalls === 0) {
        markReservationDispatched(dir, prepared.reservationId)
      }
      actualReplayCalls += 1
      let replayCompare
      try {
        replayCompare = replayInvoker(replayReq)
      } catch (err) {
        verifyAllFreezesAndSnapshots()
        throw err
      }
      writeJsonAtomic(join(vaultTaskDir, 'replay-compare.json'), replayCompare)
      writeJsonAtomic(join(compatTaskDir, 'replay-compare.json'), replayCompare)

      verifyAllFreezesAndSnapshots()
      const evalCompare = evalInvoker({
        action: 'compare',
        result: replayCompare,
        spec: task.spec
      })
      writeJsonAtomic(join(vaultTaskDir, 'eval-compare.json'), evalCompare)
      writeJsonAtomic(join(compatTaskDir, 'eval-compare.json'), evalCompare)

      const replayArms = Array.isArray(replayCompare.arms) ? replayCompare.arms : []
      const evalArms = Array.isArray(evalCompare.arms) ? evalCompare.arms : []
      actualArms += replayArms.length

      for (let idx = 0; idx < replayArms.length; idx++) {
        const rArm = replayArms[idx]
        const armIdKey = rArm?.resultId ?? rArm?.id ?? null
        const eArm = (armIdKey ? evalArms.find(a => a.resultId === armIdKey) : null) ?? evalArms[idx] ?? null
        const isBaselineArm = (rArm.group ?? rArm.name ?? '') === 'baseline'
        const armUsage = rArm?.tree?.usage ?? rArm?.usage ?? null
        const armTokens = sumTokensFromUsage(armUsage)
        actualTokens += armTokens
        const obs = extractObservedModelInfo(rArm, eArm)
        const reqSource = isBaselineArm ? prepared.seedCandidate.variant : prepared.targetCandidate.variant
        pendingArms.push({
          armRole: isBaselineArm ? 'baseline' : 'candidate',
          taskId: task.id,
          repeat: rArm?.repeat ?? 1,
          armUsage,
          armTokens,
          armModel: obs.model ?? reqSource?.model ?? null,
          requestedProvider: reqSource?.provider ?? null,
          requestedModel: reqSource?.model ?? null,
          requestedReasoningEffort: reqSource?.reasoningEffort ?? null,
          observedProvider: obs.provider,
          observedModel: obs.model,
          observedReasoningEffort: obs.reasoningEffort,
          subagentComplete: rArm?.subagents?.accountingComplete !== false
        })
      }

      const judgeDelta = computeJudgeDelta(evalCompare, prepared.config.pricing)
      actualTokens += judgeDelta.tokens
      evalResults.push({ taskId: task.id, replayCompare, evalCompare })
    }

    verifyAllFreezesAndSnapshots()
    const aggInput = evalResults.length === 1
      ? evalResults[0].evalCompare
      : { tasks: evalResults.map(e => ({ ...e.evalCompare, taskId: e.taskId })) }
    const aggregateResult = evalInvoker({
      action: 'aggregate',
      result: aggInput,
      ...(prepared.holdout.aggregateConfig && { config: prepared.holdout.aggregateConfig })
    })
    writeJsonAtomic(join(prepared.vaultAttemptDir, 'eval-aggregate.json'), aggregateResult)
    writeJsonAtomic(join(vaultHoldoutDir, 'eval-aggregate.json'), aggregateResult)

    const modelCheck = evaluateBatchModelConsistency({
      arms: pendingArms,
      canonicalModelLock: prepared.canonicalModelLock,
      isCalibration: false
    })
    const modelMismatch = modelCheck.status === 'mismatch' || modelCheck.crossArmModelDrift === true

    const candMetrics = extractCandidateMetrics(aggregateResult, prepared.targetId)
    const freshSeedMetrics = extractCandidateMetrics(aggregateResult, 'baseline')
    const aggComp = Array.isArray(aggregateResult.comparisons)
      ? aggregateResult.comparisons.find(c => c.name === prepared.targetId) ?? null
      : null
    const admission = admitCandidate(
      candMetrics,
      freshSeedMetrics,
      aggComp,
      prepared.holdout.admission,
      { seedMetrics: freshSeedMetrics }
    )

    const finalStatus = modelMismatch ? 'rejected' : admission.status
    const finalReason = modelMismatch
      ? `Holdout rejected: model consistency mismatch (${modelCheck.violations.length > 0 ? modelCheck.violations.map(v => `${v.type}:${v.field}`).join(', ') : 'cross_arm_model_drift'}).`
      : admission.reason

    const preSettlementUsd = computeAdditionalHoldoutObservedUsd(prepared.config.pricing, pendingArms, evalResults)
    if (actualReplayCalls > 0) {
      recordAttemptReceiptIfOwned(dir, prepared.reservationId, prepared.attemptId, {
        kind: 'holdout',
        attemptId: prepared.attemptId,
        candidateId: prepared.targetId,
        verificationMode: prepared.verificationMode,
        verificationEligibility: prepared.eligibility.classification,
        status: finalStatus,
        actualReplayCalls,
        actualArms,
        actualTokens,
        observedUsd: preSettlementUsd,
        startedAt: prepared.startedAt,
        quotaRegistryPath: prepared.registryTouch.quotaRegistryPath,
        registryKey: prepared.registryTouch.registryKey,
        archiveDir: dir
      })
    }

    return withLedgerLock(dir, () => {
      const { ledger } = loadVaultLedger(dir)
      ensureVerificationState(ledger)
      const ownerState = checkStaleReservationOnSettle(ledger, prepared.reservationId, prepared.attemptId)
      if (ownerState.status === 'already_settled') {
        settled = true
        const existingPath = join(dir, 'holdout', prepared.targetId, 'verification.json')
        return existsSync(existingPath) ? resolveHoldoutForArchive(dir, readJson(existingPath)) : null
      }
      verifyAllFreezesAndSnapshots()

      let batchObservedUsd = 0
      if (prepared.verificationMode === 'within_total') {
        for (const item of pendingArms) {
          const { armCostUsd } = settleArmCostAndTokens(ledger, item)
          if (armCostUsd !== null) batchObservedUsd += armCostUsd
        }
        for (const entry of evalResults) {
          batchObservedUsd += settleJudgeResourcesAndTokens(ledger, entry.evalCompare)
        }
        ledger.budget.settled.replayCalls += actualReplayCalls
        ledger.budget.settled.arms += actualArms
        ledger.budget.settled.totalTokens += actualTokens
      } else {
        batchObservedUsd = preSettlementUsd
      }
      ledger.verificationBudget.settled.attempts += 1
      ledger.verificationBudget.settled.replayCalls += actualReplayCalls
      ledger.verificationBudget.settled.arms += actualArms
      ledger.verificationBudget.settled.totalTokens += actualTokens
      ledger.verificationBudget.settled.costUsd = Number(((ledger.verificationBudget.settled.costUsd ?? 0) + batchObservedUsd).toFixed(8))

      const roleCapsNow = computeLedgerRoleCapabilities(dir, ledger)
      const knownLimitations = [
        ...(roleCapsNow.unverifiedGaps ?? []).map(g => `unverified:${g.domain}`),
        'conditional_checkpoint_fork',
        ...(prepared.eligibility.classification !== 'pre_registered_planned_check' ? ['exploratory_or_repeat_holdout'] : []),
        ...(!isLedgerAccountingComplete(ledger) ? ['incomplete_accounting'] : [])
      ]
      const evidenceBinding = buildEvidenceBinding({
        candidateId: prepared.targetId,
        candidateManifestHash: prepared.targetCandidate?.harnessSnapshot?.manifestHash ?? null,
        baselineId: 'seed (fresh)',
        baselineManifestHash: prepared.seedCandidate?.harnessSnapshot?.manifestHash ?? null,
        baseContextHash: prepared.holdoutProtocolHash,
        executionMode: 'checkpoint_fork',
        split: 'holdout',
        holdoutDatasetHash: prepared.holdoutDatasetHash,
        roleCapabilitiesDigest: roleCapsNow.digest,
        accountingComplete: isLedgerAccountingComplete(ledger),
        verificationEligibility: prepared.eligibility.classification,
        knownLimitations
      })

      const verifiedAt = new Date().toISOString()
      const attemptSummary = {
        attemptId: prepared.attemptId,
        attemptNumber: prepared.attemptSeq,
        candidateId: prepared.targetId,
        status: finalStatus,
        verificationMode: prepared.verificationMode,
        verificationEligibility: prepared.eligibility.classification,
        verificationEligibilityReasons: prepared.eligibility.reasons,
        holdoutDatasetHash: prepared.holdoutDatasetHash,
        holdoutProtocolHash: prepared.holdoutProtocolHash,
        ...(prepared.retryOfAttemptId && { retryOfAttemptId: prepared.retryOfAttemptId }),
        verifiedAt,
        attemptReportPath: `holdout/attempts/${prepared.attemptId}/verification.json`
      }
      const firstAttempt = releaseAndBuildFirst(ledger, attemptSummary)
      ledger.holdoutHistory.push(attemptSummary)
      const totalArchiveAttempts = ledger.holdoutHistory.length
      const historyIndexPath = 'holdout/attempts/index.json'

      const hostHoldoutDir = join(dir, 'holdout', prepared.targetId)
      mkdirSync(hostHoldoutDir, { recursive: true })
      const absReportPath = join(hostHoldoutDir, 'verification.json')
      const relReportPath = relative(dir, absReportPath).replaceAll('\\', '/')
      const result = {
        schemaVersion: 1,
        producer: 'dsh-agent-rsi/orchestrator',
        candidateId: prepared.targetId,
        baselineId: 'seed (fresh)',
        attemptId: prepared.attemptId,
        attemptNumber: prepared.attemptSeq,
        totalArchiveHoldoutAttempts: totalArchiveAttempts,
        datasetAttemptsInRegistry: prepared.registryTouch.totalRegistryAttempts,
        holdoutDatasetHash: prepared.holdoutDatasetHash,
        holdoutProtocolHash: prepared.holdoutProtocolHash,
        holdoutHash: prepared.holdoutProtocolHash,
        verificationMode: prepared.verificationMode,
        verificationEligibility: prepared.eligibility.classification,
        verificationEligibilityReasons: prepared.eligibility.reasons,
        candidateEligibility: prepared.candidateEligibility,
        evidenceBinding,
        firstAttempt,
        latestAttempt: attemptSummary,
        historyIndexPath,
        ...(prepared.retryOfAttemptId && { retryOfAttemptId: prepared.retryOfAttemptId }),
        status: finalStatus,
        reason: finalReason,
        taskCount: prepared.holdout.tasks.length,
        repeats: prepared.holdout.repeats,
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
        sandboxBackend: ledger.sandbox?.backend ?? 'unsafe_local',
        isolationLevel: ledger.sandbox?.isolationLevel ?? 'process_untrusted',
        budgetReceipt: {
          mode: prepared.verificationMode,
          settledReplayCalls: actualReplayCalls,
          settledArms: actualArms,
          settledTokens: actualTokens,
          observedBatchUsd: Number(batchObservedUsd.toFixed(8))
        },
        verifiedAt,
        reportPath: relReportPath
      }
      const resolvedResult = resolveHoldoutForArchive(dir, result)

      writeJsonAtomic(join(prepared.vaultAttemptDir, 'verification.json'), result)
      writeJsonAtomic(join(prepared.hostAttemptDir, 'verification.json'), result)
      writeJsonAtomic(join(prepared.vaultAttemptDir, 'attempt.json'), { ...attemptSummary, completed: true })
      writeJsonAtomic(join(prepared.hostAttemptDir, 'attempt.json'), { ...attemptSummary, completed: true })
      writeJsonAtomic(join(vaultHoldoutDir, 'verification.json'), result)
      writeJsonAtomic(absReportPath, result)
      if (outPath) writeJsonAtomic(outPath, resolvedResult)
      writeAttemptsIndex(ledger, firstAttempt)

      if (!Array.isArray(ledger.settledAttemptIds)) ledger.settledAttemptIds = []
      if (!ledger.settledAttemptIds.includes(prepared.attemptId)) {
        ledger.settledAttemptIds.push(prepared.attemptId)
      }
      ledger.holdout = result
      syncLedgerViews(dir, ledger)
      finalizeHoldoutDatasetAttempt({
        quotaRegistryPath: prepared.registryTouch.quotaRegistryPath,
        registryKey: prepared.registryTouch.registryKey,
        attemptId: prepared.attemptId,
        archiveDir: dir,
        status: result.status,
        verificationEligibility: result.verificationEligibility
      })
      appendArchiveEvent(dir, {
        event: 'holdout_verified',
        attemptId: prepared.attemptId,
        attemptNumber: prepared.attemptSeq,
        candidateId: prepared.targetId,
        baselineId: 'seed (fresh)',
        holdoutDatasetHash: prepared.holdoutDatasetHash,
        holdoutHash: prepared.holdoutProtocolHash,
        verificationEligibility: result.verificationEligibility,
        status: result.status,
        taskCount: result.taskCount,
        repeats: result.repeats,
        reason: result.reason
      })
      settled = true
      return resolvedResult
    })
  } catch (err) {
    if (!settled) {
      try {
        withLedgerLock(dir, () => {
          const { ledger } = loadVaultLedger(dir)
          ensureVerificationState(ledger)
          if (err?.code === 'STALE_RESERVATION_OWNER') return
          const ownerState = checkStaleReservationOnSettle(ledger, prepared.reservationId, prepared.attemptId)
          if (ownerState.status === 'already_settled') return
          let batchObservedUsd = 0
          if (prepared.verificationMode === 'within_total') {
            for (const item of pendingArms) {
              const { armCostUsd } = settleArmCostAndTokens(ledger, item)
              if (armCostUsd !== null) batchObservedUsd += armCostUsd
            }
            for (const entry of evalResults) {
              batchObservedUsd += settleJudgeResourcesAndTokens(ledger, entry.evalCompare)
            }
            ledger.budget.settled.replayCalls += actualReplayCalls
            ledger.budget.settled.arms += actualArms
            ledger.budget.settled.totalTokens += actualTokens
          } else {
            batchObservedUsd = computeAdditionalHoldoutObservedUsd(ledger.config.pricing, pendingArms, evalResults)
          }
          ledger.verificationBudget.settled.attempts += 1
          ledger.verificationBudget.settled.replayCalls += actualReplayCalls
          ledger.verificationBudget.settled.arms += actualArms
          ledger.verificationBudget.settled.totalTokens += actualTokens
          ledger.verificationBudget.settled.costUsd = Number(((ledger.verificationBudget.settled.costUsd ?? 0) + batchObservedUsd).toFixed(8))

          const errSummary = {
            attemptId: prepared.attemptId,
            attemptNumber: prepared.attemptSeq,
            candidateId: prepared.targetId,
            status: 'error',
            error: err?.message ?? String(err),
            verificationMode: prepared.verificationMode,
            verificationEligibility: prepared.eligibility.classification,
            holdoutDatasetHash: prepared.holdoutDatasetHash,
            holdoutProtocolHash: prepared.holdoutProtocolHash,
            ...(prepared.retryOfAttemptId && { retryOfAttemptId: prepared.retryOfAttemptId }),
            verifiedAt: new Date().toISOString()
          }
          const firstAttempt = releaseAndBuildFirst(ledger, errSummary)
          ledger.holdoutHistory.push(errSummary)
          if (!Array.isArray(ledger.settledAttemptIds)) ledger.settledAttemptIds = []
          if (!ledger.settledAttemptIds.includes(prepared.attemptId)) {
            ledger.settledAttemptIds.push(prepared.attemptId)
          }
          writeJsonAtomic(join(prepared.vaultAttemptDir, 'attempt.json'), errSummary)
          writeJsonAtomic(join(prepared.hostAttemptDir, 'attempt.json'), errSummary)
          writeAttemptsIndex(ledger, firstAttempt)
          syncLedgerViews(dir, ledger)
          finalizeHoldoutDatasetAttempt({
            quotaRegistryPath: prepared.registryTouch.quotaRegistryPath,
            registryKey: prepared.registryTouch.registryKey,
            attemptId: prepared.attemptId,
            archiveDir: dir,
            status: 'error',
            verificationEligibility: prepared.eligibility.classification
          })
          appendArchiveEvent(dir, {
            event: 'holdout_error',
            attemptId: prepared.attemptId,
            candidateId: prepared.targetId,
            holdoutDatasetHash: prepared.holdoutDatasetHash,
            error: err?.message ?? String(err)
          })
        })
      } catch {
        // Preserve original error
      }
    }
    throw err
  }
}

export function verifyHoldout(archiveDir, holdoutInput, opts = {}) {
  const dir = resolve(archiveDir)
  if (existsSync(join(dir, 'vault', 'ledger.json'))) {
    return verifyLedgerHoldout(dir, holdoutInput, opts)
  }
  return verifyHoldoutLoop(dir, holdoutInput, opts)
}

