import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import {
  appendArchiveEvent,
  computeParetoFrontier,
  extractCandidateMetrics,
  readJson,
  renderArchiveSummaryMd,
  selectBestCandidate,
  writeJsonAtomic,
  writeTextAtomic
} from './archive.mjs'
import {
  COMPARABILITY_LEVELS,
  EXPERIMENT_SPLITS,
  QUERY_VIEWS,
  USAGE_TOKEN_FIELDS,
  WORKSPACE_MODES,
  assertNonEmptyString,
  computeUsageCostUsd,
  hashObject,
  isPlainObject,
  validateCandidateName,
  validateVariant
} from './config.mjs'
import {
  buildEvalFreezeManifest,
  diffCandidateSnapshots,
  evaluateMutationBudget,
  materializeHarnessSnapshot,
  verifyEvalFreeze,
  verifyHarnessSnapshot
} from './harness.mjs'
import { admitCandidate, effectiveVariant, runPreflightStage } from './loop.mjs'
import { createSandboxedReplayInvoke, detectSandboxBackend } from './sandbox.mjs'
import { runEvalJson } from './tools.mjs'

const LOCK_TIMEOUT_MS = 30000
const LOCK_STALE_MS = 10 * 60 * 1000
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms)
}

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

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code !== 'ESRCH'
  }
}

function withFileLock(lockPath, fn) {
  mkdirSync(dirname(lockPath), { recursive: true })
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let fd = null

  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx', 0o600)
      const payload = JSON.stringify({ pid: process.pid, ts: Date.now() })
      writeSync(fd, payload)
      closeSync(fd)
      fd = -1
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
      try {
        const info = JSON.parse(readFileSync(lockPath, 'utf8'))
        const stale = (Date.now() - (info?.ts ?? 0) > LOCK_STALE_MS) || (info?.pid && !isPidAlive(info.pid))
        if (stale) {
          try { unlinkSync(lockPath) } catch { /* race ok */ }
          continue
        }
      } catch {
        // Partially written or 0-byte corrupted lock: clean up if older than 5s so crashed writers never deadlock.
        try {
          const st = statSync(lockPath)
          if (Date.now() - st.mtimeMs > 5000) {
            try { unlinkSync(lockPath) } catch { /* race ok */ }
            continue
          }
        } catch {
          continue
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for lock: ${lockPath}`)
      }
      sleepSync(20)
    }
  }

  try {
    return fn()
  } finally {
    try { unlinkSync(lockPath) } catch { /* ignore */ }
  }
}

function withLedgerLock(archiveDir, fn) {
  const vaultDir = join(resolve(archiveDir), 'vault')
  return withFileLock(join(vaultDir, '.ledger.lock'), fn)
}

function defaultQuotaRegistryPath() {
  if (process.env.DSH_RSI_QUOTA_REGISTRY) return resolve(process.env.DSH_RSI_QUOTA_REGISTRY)
  const dshHome = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh')
  return join(dshHome, 'rsi-quota-registry.json')
}

function computeValidationDatasetHash(validationCfg) {
  if (!validationCfg || !Array.isArray(validationCfg.tasks)) return null
  const normalized = validationCfg.tasks
    .map(t => ({
      id: t.id,
      sessionId: t.sessionId,
      at: t.at ?? null,
      turn: t.turn ?? null,
      targetMode: t.targetMode ?? 'root',
      specSha256: sha256FileIfExists(t.spec)
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
  return `sha256:${hashObject(normalized)}`
}

function loadOrInitValidationQuota({
  quotaRegistryPath,
  projectKey,
  validationCfg,
  configuredMaxCalls = 5,
  resetValidationQuota = false
}) {
  if (!validationCfg) return null
  const validationDatasetHash = computeValidationDatasetHash(validationCfg)
  const quotaKey = sha256Hex(`${projectKey}:${validationDatasetHash}`)
  const absRegPath = resolve(quotaRegistryPath)
  mkdirSync(dirname(absRegPath), { recursive: true })

  return withFileLock(`${absRegPath}.lock`, () => {
    let registry = { schemaVersion: 1, quotas: {} }
    if (existsSync(absRegPath)) {
      try {
        const parsed = readJson(absRegPath)
        if (isPlainObject(parsed) && isPlainObject(parsed.quotas)) registry = parsed
      } catch {
        throw new Error(`Corrupted validation quota registry at ${absRegPath}`)
      }
    }

    const now = new Date().toISOString()
    const existing = registry.quotas[quotaKey]
    let maxCalls = configuredMaxCalls
    let usedCalls = 0
    if (isPlainObject(existing) && !resetValidationQuota) {
      usedCalls = Number.isSafeInteger(existing.usedCalls) && existing.usedCalls >= 0 ? existing.usedCalls : 0
      const prevMax = Number.isSafeInteger(existing.maxCalls) && existing.maxCalls >= 0 ? existing.maxCalls : configuredMaxCalls
      // Never allow recreating a campaign for the same dataset to silently inflate or reset quota.
      maxCalls = Math.min(prevMax, configuredMaxCalls)
    }

    registry.quotas[quotaKey] = {
      quotaKey,
      projectKey,
      validationDatasetHash,
      maxCalls,
      usedCalls,
      updatedAt: now
    }
    writeJsonAtomic(absRegPath, registry)
    if (process.platform !== 'win32' && existsSync(absRegPath)) {
      try { chmodSync(absRegPath, 0o600) } catch { /* ignore */ }
    }

    return {
      quotaKey,
      projectKey,
      validationDatasetHash,
      quotaRegistryPath: absRegPath,
      maxCalls,
      usedCalls,
      remainingCalls: Math.max(0, maxCalls - usedCalls)
    }
  })
}

function consumeOneValidationCall(quotaInfo) {
  if (!quotaInfo) throw new Error('Validation split is not configured for this campaign')
  const absRegPath = resolve(quotaInfo.quotaRegistryPath)
  return withFileLock(`${absRegPath}.lock`, () => {
    let registry = { schemaVersion: 1, quotas: {} }
    if (existsSync(absRegPath)) {
      registry = readJson(absRegPath)
    }
    const entry = registry.quotas?.[quotaInfo.quotaKey] ?? {
      quotaKey: quotaInfo.quotaKey,
      projectKey: quotaInfo.projectKey,
      validationDatasetHash: quotaInfo.validationDatasetHash,
      maxCalls: quotaInfo.maxCalls,
      usedCalls: quotaInfo.usedCalls
    }
    const used = Math.max(entry.usedCalls ?? 0, quotaInfo.usedCalls ?? 0)
    const max = Math.min(entry.maxCalls ?? quotaInfo.maxCalls, quotaInfo.maxCalls)
    if (used + 1 > max) {
      const err = new Error(
        `Validation quota exhausted for (${quotaInfo.projectKey}, ${quotaInfo.validationDatasetHash}): used ${used}/${max} calls`
      )
      err.code = 'VALIDATION_QUOTA_EXCEEDED'
      throw err
    }
    const nextUsed = used + 1
    const now = new Date().toISOString()
    registry.quotas[quotaInfo.quotaKey] = {
      ...entry,
      maxCalls: max,
      usedCalls: nextUsed,
      updatedAt: now
    }
    writeJsonAtomic(absRegPath, registry)
    if (process.platform !== 'win32' && existsSync(absRegPath)) {
      try { chmodSync(absRegPath, 0o600) } catch { /* ignore */ }
    }
    return {
      ...quotaInfo,
      maxCalls: max,
      usedCalls: nextUsed,
      remainingCalls: Math.max(0, max - nextUsed)
    }
  })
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
  repeats
}) {
  const taskIds = selectedTasks.map(t => t.id).sort()
  const taskSetHash = `sha256:${hashObject(taskIds)}`
  const isCanonicalFullSplit = split === 'search' && taskIds.length === canonicalTaskCount
  const baseContextHash = `sha256:${hashObject({
    split,
    datasetVersion,
    taskSetHash,
    evaluatorHash,
    executionMode,
    modelLock,
    baselineId: baselineId ?? null
  })}`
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
    baseContextHash
  }
}

function sanitizeCandidateForPublic(cand) {
  const { internalError: _internalError, ...rest } = cand
  return rest
}

function sanitizeExperimentForPublic(exp) {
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
      metrics: exp.sanitizedValidationMetrics ?? null,
      budgetReceipt: exp.budgetReceipt,
      createdAt: exp.createdAt,
      finishedAt: exp.finishedAt
    }
  }
  return exp
}

function computeBudgetView(ledger) {
  const reservedReplayCalls = ledger.budget.activeReservations.reduce((s, r) => s + (r.replayCalls ?? 0), 0)
  const reservedArms = ledger.budget.activeReservations.reduce((s, r) => s + (r.arms ?? 0), 0)
  const reservedUsd = ledger.budget.activeReservations.reduce((s, r) => s + (r.usd ?? 0), 0)
  const caps = ledger.budget.caps
  const settled = ledger.budget.settled
  const spentUsd = ledger.cost.totals.observedFloorUsd ?? 0
  return {
    caps,
    settled,
    reserved: {
      activeCount: ledger.budget.activeReservations.length,
      replayCalls: reservedReplayCalls,
      arms: reservedArms,
      usd: Number(reservedUsd.toFixed(8))
    },
    remaining: {
      candidates: Math.max(0, caps.maxCandidates - settled.candidates),
      replayCalls: Math.max(0, caps.maxReplayCalls - settled.replayCalls - reservedReplayCalls),
      totalTokens: caps.maxTotalTokens !== null
        ? Math.max(0, caps.maxTotalTokens - settled.totalTokens)
        : null,
      costUsd: caps.maxCostUsd !== null
        ? Number(Math.max(0, caps.maxCostUsd - spentUsd - reservedUsd).toFixed(8))
        : null,
      validationCalls: ledger.validationQuota ? ledger.validationQuota.remainingCalls : null
    }
  }
}

function syncLedgerViews(archiveDir, ledger) {
  const dir = resolve(archiveDir)
  const now = new Date().toISOString()
  ledger.updatedAt = now

  const reservedUsd = ledger.budget.activeReservations.reduce((s, r) => s + (r.usd ?? 0), 0)
  recomputeCostTotals(ledger.cost, reservedUsd)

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

  // Host-level state.json keeps evalFreeze, reservedTasks, and holdout for host verify/status/report.
  const hostState = {
    ...publicState,
    evalFreeze: ledger.evalFreeze,
    reservedTasks: ledger.reservedTasks,
    ...(ledger.holdout !== undefined && { holdout: ledger.holdout })
  }
  writeJsonAtomic(join(dir, 'state.json'), hostState)
  writeTextAtomic(join(dir, 'summary.md'), renderArchiveSummaryMd(hostState))
  return { publicState, hostState }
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
  return {
    archiveDir: dir,
    workspaceDir: ledger.workspace?.dir ?? join(dir, 'research-workspace'),
    workspaceMode: ledger.workspace?.mode ?? 'persistent',
    sandboxMode: ledger.sandbox?.requestedMode ?? 'auto',
    sandboxBackend: ledger.sandbox?.backend ?? 'unsafe_local',
    isolationLevel: ledger.sandbox?.isolationLevel ?? 'process_untrusted',
    maskedFiles: collectLedgerMaskedFiles(ledger)
  }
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
      const { publicState } = syncLedgerViews(dir, ledger)
      appendArchiveEvent(dir, { event: 'ledger_resumed', campaign: config.campaign, configHash })
      return {
        archive: dir,
        resumed: true,
        state: publicState,
        workspaceDir: ledger.workspace.dir
      }
    })
  }

  if (existsSync(ledgerPath) || existsSync(topStatePath)) {
    throw new Error(`Archive already exists at ${dir}. Pass --resume or choose a fresh directory.`)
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

  const requestedSandboxMode = opts.sandboxMode ?? config.sandbox?.mode ?? 'auto'
  const detectedSandbox = detectSandboxBackend(requestedSandboxMode)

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

  const projectKey = config.project ?? config.campaign
  const quotaRegistryPath = opts.quotaRegistryPath ?? config.sandbox?.quotaRegistryPath ?? defaultQuotaRegistryPath()
  const validationQuota = loadOrInitValidationQuota({
    quotaRegistryPath,
    projectKey,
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
    repeats: config.repeats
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
      isolationLevel: detectedSandbox.isolationLevel
    },
    workspace: workspaceInfo,
    datasetVersion,
    searchEvaluatorHash,
    canonicalModelLock,
    canonicalTaskSetHash: canonicalContext.taskSetHash,
    canonicalSearchContextHash: canonicalContext.baseContextHash,
    evalFreeze,
    holdoutFreeze,
    reservedTasks,
    validationQuota,
    counters: {
      nextExperimentSeq: 1,
      nextRunSeq: 1
    },
    budget: {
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

function estimateReservationUsd(ledger, modelId, worstArms) {
  if (ledger.budget.caps.maxCostUsd === null) return 0
  const settledArms = ledger.budget.settled.arms
  const spent = ledger.cost.totals.observedFloorUsd ?? 0
  if (settledArms > 0 && spent > 0) {
    const avgPerArm = spent / settledArms
    return Number((avgPerArm * 1.25 * worstArms).toFixed(8))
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

function classifyComparability({ ledger, cand = null, evaluationContext, candMetrics, isCalibration }) {
  if (isCalibration) {
    return (candMetrics?.errorCount ?? 0) > 0 ? 'insufficient_evidence' : 'subset_paired'
  }
  if (
    evaluationContext.datasetVersion !== ledger.datasetVersion ||
    evaluationContext.evaluatorHash !== ledger.searchEvaluatorHash ||
    evaluationContext.executionMode !== 'checkpoint_fork' ||
    (ledger.canonicalModelLock.model !== null && evaluationContext.modelLock.model !== ledger.canonicalModelLock.model) ||
    (ledger.canonicalModelLock.provider !== null && evaluationContext.modelLock.provider !== ledger.canonicalModelLock.provider)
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

    const armsPerTask = isCalibration ? 1 : 2
    const worstReplayCalls = selectedTasks.length
    const worstArms = selectedTasks.length * repeats * armsPerTask
    const activeModel = cand.variant?.model ?? ledger.config.seedVariant?.model ?? null
    const reserveUsd = estimateReservationUsd(ledger, activeModel, worstArms)

    const budgetView = computeBudgetView(ledger)
    if (worstReplayCalls > budgetView.remaining.replayCalls) {
      const err = new Error(
        `Budget insufficient: requires ${worstReplayCalls} replay calls, only ${budgetView.remaining.replayCalls} remaining`
      )
      err.code = 'BUDGET_INSUFFICIENT'
      throw err
    }
    if (budgetView.caps.maxTotalTokens !== null && budgetView.remaining.totalTokens <= 0) {
      const err = new Error(`Token budget exhausted (cap: ${budgetView.caps.maxTotalTokens})`)
      err.code = 'BUDGET_INSUFFICIENT'
      throw err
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

    // Consume validation quota BEFORE releasing lock so aborted probes still consume 1 quota call.
    if (split === 'validation') {
      ledger.validationQuota = consumeOneValidationCall(ledger.validationQuota)
    }

    const expSeq = ledger.counters.nextExperimentSeq++
    const experimentId = `exp-${String(expSeq).padStart(4, '0')}`
    const reservationId = `res-${randomUUID()}`
    ledger.budget.activeReservations.push({
      id: reservationId,
      experimentId,
      candidateId,
      split,
      replayCalls: worstReplayCalls,
      arms: worstArms,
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
      repeats
    })

    const priorExpIds = (split === 'search' && !isCalibration && mergePriorRuns)
      ? ledger.experiments
        .filter(e =>
          e.split === 'search' &&
          !e.isCalibration &&
          e.candidateId === candidateId &&
          e.evaluationContext?.baseContextHash === evaluationContext.baseContextHash &&
          e.status !== 'error'
        )
        .map(e => e.id)
      : []

    syncLedgerViews(dir, ledger)

    return {
      experimentId,
      reservationId,
      reserveUsd,
      worstReplayCalls,
      worstArms,
      isCalibration,
      ignoredCustomTasks,
      cand: structuredClone(cand),
      baselineCand: baselineCand ? structuredClone(baselineCand) : null,
      baselineId,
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
  const batchTaskEntries = []
  const pendingRunRecords = []
  let executionError = null
  let settledInLock = false
  const expVaultDir = join(dir, 'vault', 'experiments', prepared.experimentId)

  try {
    try {
      mkdirSync(expVaultDir, { recursive: true })

      for (const task of prepared.selectedTasks) {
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
          repeats: prepared.repeats,
          variants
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
          actualTokens += sumTokensFromUsage(armUsage)
          const replayArmModel = typeof rArm?.model?.model === 'string'
            ? rArm.model.model
            : (typeof rArm?.model === 'string' ? rArm.model : (eArm?.resultModel ?? null))
          const armModel = replayArmModel ?? (isBaselineArm
            ? (prepared.baselineCand?.variant?.model ?? prepared.config.seedVariant?.model ?? null)
            : (prepared.cand.variant?.model ?? prepared.config.seedVariant?.model ?? null))
          const subagentComplete = rArm?.subagents?.accountingComplete !== false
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
            armModel,
            subagentComplete,
            stagedDiag,
            stagedBlobDir
          })
        }

        batchTaskEntries.push({ taskId: task.id, replayCompare, evalCompare })
      }
    } catch (err) {
      executionError = err
    }

    // Run batch & cumulative dsh-eval aggregate OUTSIDE .ledger.lock so subprocesses never block concurrent RPCs.
    let batchAggregate = null
    let precomputedCumulativeAggregate = null
    const rawAggCfg = split === 'validation'
      ? prepared.config.validation?.aggregateConfig
      : prepared.config.aggregateConfig

    if (!executionError) {
      const batchAggInput = batchTaskEntries.length === 1
        ? batchTaskEntries[0].evalCompare
        : { tasks: batchTaskEntries.map(e => ({ ...e.evalCompare, taskId: e.taskId })) }
      batchAggregate = evalInvoker({
        action: 'aggregate',
        result: batchAggInput,
        ...(rawAggCfg && { config: rawAggCfg })
      })
      writeJsonAtomic(join(expVaultDir, 'batch-aggregate.json'), batchAggregate)

      if (prepared.priorExpIds.length > 0) {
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
    let finalPriorExpIds = prepared.priorExpIds
    let cumulativeAggregate = precomputedCumulativeAggregate
    if (!executionError && split === 'search' && !prepared.isCalibration && mergePriorRuns) {
      const latestPriorExpIds = withLedgerLock(dir, () => {
        const { ledger } = loadVaultLedger(dir)
        return ledger.experiments
          .filter(e =>
            e.split === 'search' &&
            !e.isCalibration &&
            e.candidateId === candidateId &&
            e.evaluationContext?.baseContextHash === prepared.evaluationContext.baseContextHash &&
            e.status !== 'error'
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

    // Phase 2: Fast in-memory atomic settlement under lock (zero subprocess spawns).
    return withLedgerLock(dir, () => {
      const { ledger } = loadVaultLedger(dir)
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

      let batchObservedUsd = 0
      const createdRunIds = []

      for (const item of pendingRunRecords) {
        const runSeq = ledger.counters.nextRunSeq++
        const runId = `run-${String(runSeq).padStart(6, '0')}`
        createdRunIds.push(runId)

        let armCostUsd = null
        let costComplete = item.subagentComplete
        if (ledger.config.pricing) {
          const c = computeUsageCostUsd(item.armUsage, item.armModel, ledger.config.pricing)
          armCostUsd = item.subagentComplete ? c.usd : null
          costComplete = item.subagentComplete && c.known && c.complete && c.usd !== null
          if (armCostUsd !== null) batchObservedUsd += armCostUsd
        } else {
          costComplete = false
        }

        const targetBucket = item.armRole === 'baseline'
          ? ledger.cost.buckets.baseline
          : ledger.cost.buckets.subjectCandidate
        targetBucket.replayArms += 1
        const usageOk = addUsageInto(targetBucket.usage, item.armUsage)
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

        const isTreatmentArm = item.armRole === 'candidate'
        const effectiveStatus = isTreatmentArm
          ? (item.eComp?.admissionVerdict?.status ?? item.eArm?.admissionVerdict?.status ?? item.eArm?.verdict?.status ?? item.rArm?.status ?? 'error')
          : (item.eArm?.verdict?.status ?? item.rArm?.status ?? 'error')
        const effectiveScore = isTreatmentArm
          ? finiteOrNull(item.eComp?.admissionVerdict?.score ?? item.eArm?.admissionVerdict?.score ?? item.eArm?.verdict?.score)
          : finiteOrNull(item.eArm?.verdict?.score)
        const failedEvaluators = extractFailedEvaluatorsForArm(item.eArm, isTreatmentArm ? item.eComp : null)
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
          failedEvaluators,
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
        const jr = entry.evalCompare?.judgeResources
        if (!jr || !Number.isSafeInteger(jr.judgeCalls) || jr.judgeCalls <= 0) continue
        const jb = ledger.cost.buckets.evaluatorJudge
        jb.judgeCalls += jr.judgeCalls
        addUsageInto(jb.usage, jr.usage)
        if (typeof jr.measuredUsd === 'number' && Number.isFinite(jr.measuredUsd)) {
          if (jb.complete) {
            jb.coverage = jb.coverage === 'estimated' ? 'estimated' : 'measured'
          }
          jb.measuredUsd = jb.complete && jb.coverage === 'measured'
            ? Number(((jb.measuredUsd ?? 0) + jr.measuredUsd).toFixed(8))
            : null
          jb.estimatedUsd = jb.complete ? Number(((jb.estimatedUsd ?? 0) + jr.measuredUsd).toFixed(8)) : null
          jb.observedFloorUsd = Number(((jb.observedFloorUsd ?? 0) + jr.measuredUsd).toFixed(8))
          batchObservedUsd += jr.measuredUsd
        } else if (Array.isArray(jr.entries)) {
          if (jb.complete && ledger.config.pricing) {
            jb.coverage = 'estimated'
          }
          jb.measuredUsd = null
          for (const je of jr.entries) {
            if (typeof je.costUsd === 'number' && Number.isFinite(je.costUsd)) {
              if (jb.estimatedUsd !== null) jb.estimatedUsd = Number((jb.estimatedUsd + je.costUsd).toFixed(8))
              jb.observedFloorUsd = Number(((jb.observedFloorUsd ?? 0) + je.costUsd).toFixed(8))
              batchObservedUsd += je.costUsd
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
              batchObservedUsd += c.usd
            }
          }
        } else {
          jb.coverage = 'untracked'
          jb.complete = false
          jb.measuredUsd = null
          jb.estimatedUsd = null
          ledger.cost.incompleteArms += 1
        }
      }

      const budgetReceipt = {
        reservationId: prepared.reservationId,
        reservedReplayCalls: prepared.worstReplayCalls,
        settledReplayCalls: actualReplayCalls,
        reservedArms: prepared.worstArms,
        settledArms: actualArms,
        settledTokens: actualTokens,
        reservedUsd: prepared.reserveUsd,
        observedBatchUsd: Number(batchObservedUsd.toFixed(8))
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
          evaluationContext: prepared.evaluationContext,
          taskCount: prepared.selectedTasks.length,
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
      const candMetrics = extractCandidateMetrics(cumulativeAggregate, activeGroupName)
      const baseMetrics = prepared.isCalibration ? null : extractCandidateMetrics(cumulativeAggregate, 'baseline')
      const aggComp = Array.isArray(cumulativeAggregate.comparisons)
        ? cumulativeAggregate.comparisons.find(c => c.name === activeGroupName) ?? null
        : null

      let expStatus = 'completed'
      let expReason = 'Experiment completed.'
      let comparability = 'subset_paired'
      let sanitizedValidationMetrics = null
      let calibrationTasks = null

      if (prepared.isCalibration) {
        comparability = classifyComparability({
          ledger,
          cand: liveCand,
          evaluationContext: prepared.evaluationContext,
          candMetrics,
          isCalibration: true
        })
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
        expReason = `A/A noise calibration completed across ${prepared.selectedTasks.length} task(s) x ${prepared.repeats} repeats.`
      } else if (split === 'validation') {
        comparability = 'canonical_full'
        const valAdmission = admitCandidate(
          candMetrics,
          baseMetrics,
          aggComp,
          ledger.config.validation.admission,
          { seedMetrics: ledger.config.validation.baselineMode === 'seed' ? baseMetrics : null }
        )
        expStatus = valAdmission.status
        expReason = valAdmission.status === 'admitted'
          ? 'Validation gate passed.'
          : (valAdmission.status === 'error'
            ? 'Validation error: evaluation produced operational error(s).'
            : `Validation ${valAdmission.status}: aggregate gate did not pass.`)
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
        liveCand.validation = {
          status: valAdmission.status,
          baselineMode: ledger.config.validation.baselineMode,
          taskCount: prepared.selectedTasks.length,
          repeats: prepared.repeats,
          metrics: sanitizedValidationMetrics
        }
        liveCand.stage = 'validation'
        if (valAdmission.status !== 'admitted') {
          liveCand.status = valAdmission.status
          liveCand.canonicalEligible = false
          liveCand.reason = expReason
        }
        writeJsonAtomic(join(dir, 'public', 'candidates', liveCand.id, 'candidate.json'), sanitizeCandidateForPublic(liveCand))
      } else {
        // Search experiment
        comparability = classifyComparability({
          ledger,
          cand: liveCand,
          evaluationContext: prepared.evaluationContext,
          candMetrics,
          isCalibration: false
        })
        const seedCandidate = ledger.candidates.find(c => c.id === 'seed') ?? null
        if (
          comparability === 'canonical_full' &&
          prepared.baselineId === 'seed' &&
          seedCandidate &&
          seedCandidate.metrics === null &&
          baseMetrics !== null &&
          (baseMetrics.errorCount ?? 0) === 0
        ) {
          seedCandidate.metrics = baseMetrics
          writeJsonAtomic(join(dir, 'public', 'candidates', 'seed', 'candidate.json'), sanitizeCandidateForPublic(seedCandidate))
        }

        const admission = admitCandidate(
          candMetrics,
          baseMetrics,
          aggComp,
          ledger.config.admission,
          { seedMetrics: comparability === 'canonical_full' ? (seedCandidate?.metrics ?? (prepared.baselineId === 'seed' ? baseMetrics : null)) : null }
        )
        expStatus = admission.status
        expReason = admission.reason

        liveCand.contextMetrics = liveCand.contextMetrics ?? {}
        liveCand.contextMetrics[prepared.evaluationContext.baseContextHash] = {
          experimentId: prepared.experimentId,
          mergedExperimentIds,
          comparability,
          taskCount: prepared.evaluationContext.taskCount,
          repeatCount: candMetrics?.repeatCount ?? prepared.repeats,
          status: admission.status,
          reason: admission.reason,
          metrics: candMetrics
        }

        // STRICT COMPARABILITY GUARD: Only canonical_full Search experiments may promote a candidate
        // onto the global leaderboard (bestCandidateId / frontierIds).
        if (comparability === 'canonical_full') {
          const failedPriorValidation = liveCand.validation && liveCand.validation.status !== 'admitted'
          liveCand.metrics = candMetrics
          liveCand.aggregateVerdict = aggComp?.verdict ?? cumulativeAggregate.verdict ?? null
          if (!failedPriorValidation) {
            liveCand.status = admission.status
            liveCand.canonicalEligible = admission.status === 'admitted'
            liveCand.reason = admission.reason
          }
        }
        writeJsonAtomic(join(dir, 'public', 'candidates', liveCand.id, 'candidate.json'), sanitizeCandidateForPublic(liveCand))
      }

      const finishedAt = new Date().toISOString()
      const expRecord = {
        id: prepared.experimentId,
        split,
        isCalibration: prepared.isCalibration,
        ...(prepared.ignoredCustomTasks && { ignoredCustomTasks: true }),
        candidateId,
        baselineId: prepared.baselineId,
        status: expStatus,
        reason: expReason,
        comparability,
        evaluationContext: prepared.evaluationContext,
        mergedExperimentIds,
        taskCount: prepared.selectedTasks.length,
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

      writeJsonAtomic(join(dir, 'vault', 'experiments', prepared.experimentId, 'experiment.json'), expRecord)
      const pubExpDir = join(dir, 'public', 'experiments', prepared.experimentId)
      mkdirSync(pubExpDir, { recursive: true })
      writeJsonAtomic(join(pubExpDir, 'experiment.json'), sanitizeExperimentForPublic(expRecord))
      if (split === 'search') {
        writeJsonAtomic(join(pubExpDir, 'eval-aggregate.json'), cumulativeAggregate)
      }

      ledger.experiments.push(expRecord)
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
          const beforeLen = ledger.budget.activeReservations.length
          ledger.budget.activeReservations = ledger.budget.activeReservations.filter(r => r.id !== prepared.reservationId)
          if (!ledger.experiments.some(e => e.id === prepared.experimentId)) {
            ledger.budget.settled.experiments += 1
            ledger.budget.settled.replayCalls += actualReplayCalls
            ledger.budget.settled.arms += actualArms
            ledger.budget.settled.totalTokens += actualTokens
            ledger.budget.settled.consecutiveErrors += 1
            const errExp = {
              id: prepared.experimentId,
              split,
              isCalibration: prepared.isCalibration,
              candidateId,
              baselineId: prepared.baselineId,
              status: 'error',
              reason: split === 'validation' ? 'Validation infrastructure error.' : (err?.message ?? String(err)),
              comparability: 'insufficient_evidence',
              evaluationContext: prepared.evaluationContext,
              taskCount: prepared.selectedTasks.length,
              repeats: prepared.repeats,
              runIds: [],
              budgetReceipt: {
                reservationId: prepared.reservationId,
                reservedReplayCalls: prepared.worstReplayCalls,
                settledReplayCalls: actualReplayCalls,
                reservedArms: prepared.worstArms,
                settledArms: actualArms,
                settledTokens: actualTokens,
                reservedUsd: prepared.reserveUsd,
                observedBatchUsd: 0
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
      isolationLevel: state.isolationLevel ?? 'process_untrusted',
      sandboxBackend: state.sandboxBackend ?? 'unsafe_local',
      workspace: state.workspace ?? null,
      canonicalSearchContextHash: state.canonicalSearchContextHash ?? null,
      searchTasks: state.searchTasks ?? [],
      bestCandidateId: state.bestCandidateId,
      frontierIds: state.frontierIds,
      candidateCount: (state.candidates ?? []).length,
      candidateStatusCounts: statusCounts,
      experimentCount: (state.experimentIndex ?? []).length,
      experimentComparabilityCounts: comparabilityCounts,
      budget: state.budget ?? { settled: state.budgetUsed },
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
      budget: state.budget ?? { settled: state.budgetUsed },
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
        scoreSum: 0,
        scoreCount: 0,
        failedEvaluators: new Set(),
        runIds: []
      }
      cells.set(key, cell)
    }
    cell.totalRuns += 1
    if (r.status === 'pass') cell.passRuns += 1
    else if (r.status === 'fail') cell.failRuns += 1
    else if (r.status === 'error') cell.errorRuns += 1
    if (typeof r.score === 'number' && Number.isFinite(r.score)) {
      cell.scoreSum += r.score
      cell.scoreCount += 1
    }
    for (const fe of r.failedEvaluators ?? []) cell.failedEvaluators.add(fe)
    cell.runIds.push(r.runId)
  }

  const matrix = [...cells.values()]
    .map(c => ({
      taskId: c.taskId,
      candidateId: c.candidateId,
      totalRuns: c.totalRuns,
      passRuns: c.passRuns,
      failRuns: c.failRuns,
      errorRuns: c.errorRuns,
      passRate: c.totalRuns > 0 ? Number((c.passRuns / c.totalRuns).toFixed(6)) : null,
      meanScore: c.scoreCount > 0 ? Number((c.scoreSum / c.scoreCount).toFixed(6)) : null,
      failedEvaluators: [...c.failedEvaluators].sort(),
      runIds: c.runIds
    }))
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

export function diffCandidates(archiveDir, { candidateA, candidateB, baseContextHash = null } = {}) {
  const dir = resolve(archiveDir)
  const idA = assertNonEmptyString(candidateA, 'candidateA')
  const idB = assertNonEmptyString(candidateB, 'candidateB')
  const pubStatePath = join(dir, 'public', 'state.json')
  const state = existsSync(pubStatePath) ? readJson(pubStatePath) : readJson(join(dir, 'state.json'))

  const candA = (state.candidates ?? []).find(c => c.id === idA)
  if (!candA) throw new Error(`Candidate "${idA}" not found in archive`)
  const candB = (state.candidates ?? []).find(c => c.id === idB)
  if (!candB) throw new Error(`Candidate "${idB}" not found in archive`)

  const snapshotDiff = diffCandidateSnapshots(candA, candB)
  const runsQuery = queryLedger(dir, {
    view: 'runs',
    candidateIds: [idA, idB],
    ...(baseContextHash && { baseContextHash })
  })

  // Group runs by taskId across shared contexts (note: when comparing vs "seed", seed runs may have been
  // recorded as baseline arms under another experiment's baseContextHash, so we pair by taskId within matching
  // dataset/split search runs or exact baseContextHash when requested).
  const byTask = new Map()
  for (const r of runsQuery.runs) {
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
    snapshotDiff,
    pairedOutcomes: {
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
