import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { readJson, writeJsonAtomic } from './archive.mjs'
import { hashObject, isPlainObject } from './config.mjs'

const LOCK_TIMEOUT_MS = 30000
const LOCK_STALE_MS = 10 * 60 * 1000
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4))

export const QUOTA_SCOPES = Object.freeze(['project_dataset', 'campaign_local'])
export const VERIFICATION_ELIGIBILITIES = Object.freeze([
  'pre_registered_confirmatory',
  'pre_registered_planned_check',
  'unregistered_first_check',
  'exploratory_unscreened',
  'exploratory_reuse',
  'unknown_prior_history'
])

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

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code !== 'ESRCH'
  }
}

export function withFileLock(lockPath, fn) {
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

export function defaultQuotaRegistryPath() {
  if (process.env.DSH_RSI_QUOTA_REGISTRY) return resolve(process.env.DSH_RSI_QUOTA_REGISTRY)
  const dshHome = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh')
  return join(dshHome, 'rsi-quota-registry.json')
}

export function computeValidationDatasetHash(validationCfg) {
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

function readRegistryUnlocked(absRegPath) {
  if (!existsSync(absRegPath)) {
    return { schemaVersion: 1, quotas: {}, holdoutDatasets: {} }
  }
  try {
    const parsed = readJson(absRegPath)
    if (!isPlainObject(parsed) || !isPlainObject(parsed.quotas)) {
      throw new Error('Invalid registry structure')
    }
    return {
      ...parsed,
      holdoutDatasets: isPlainObject(parsed.holdoutDatasets) ? parsed.holdoutDatasets : {}
    }
  } catch {
    throw new Error(`Corrupted validation quota registry at ${absRegPath}`)
  }
}

function writeRegistryUnlocked(absRegPath, registry) {
  writeJsonAtomic(absRegPath, registry)
  if (process.platform !== 'win32' && existsSync(absRegPath)) {
    try { chmodSync(absRegPath, 0o600) } catch { /* ignore */ }
  }
}

function resolveQuotaIdentity({ project = null, campaign, validationDatasetHash }) {
  const hasProject = typeof project === 'string' && project.trim().length > 0
  if (hasProject) {
    const projectKey = project.trim()
    return {
      quotaScope: 'project_dataset',
      crossCampaignProtected: true,
      projectKey,
      quotaKey: sha256Hex(`project:${projectKey}:${validationDatasetHash}`),
      legacyQuotaKey: sha256Hex(`${projectKey}:${validationDatasetHash}`)
    }
  }
  const campaignKey = typeof campaign === 'string' && campaign.trim() ? campaign.trim() : 'default'
  return {
    quotaScope: 'campaign_local',
    crossCampaignProtected: false,
    projectKey: campaignKey,
    quotaKey: sha256Hex(`campaign:${campaignKey}:${validationDatasetHash}`),
    legacyQuotaKey: sha256Hex(`${campaignKey}:${validationDatasetHash}`)
  }
}

export function loadOrInitValidationQuota({
  quotaRegistryPath,
  project = null,
  projectKey: legacyProjectKey = null,
  campaign = null,
  validationCfg,
  configuredMaxCalls = 5,
  resetValidationQuota = false
}) {
  if (!validationCfg) return null
  const validationDatasetHash = computeValidationDatasetHash(validationCfg)
  const effectiveProject = project ?? null
  const effectiveCampaign = campaign ?? legacyProjectKey ?? 'default'
  const id = resolveQuotaIdentity({
    project: effectiveProject,
    campaign: effectiveCampaign,
    validationDatasetHash
  })
  // Preserve legacy call sites that pass only projectKey when project was omitted.
  const absRegPath = resolve(quotaRegistryPath)
  mkdirSync(dirname(absRegPath), { recursive: true })

  return withFileLock(`${absRegPath}.lock`, () => {
    const registry = readRegistryUnlocked(absRegPath)
    const now = new Date().toISOString()
    const existing = registry.quotas[id.quotaKey]
    const legacyExisting = id.legacyQuotaKey !== id.quotaKey ? registry.quotas[id.legacyQuotaKey] : null
    const mergedSources = [existing, legacyExisting].filter(isPlainObject)

    let maxCalls = configuredMaxCalls
    let usedCalls = 0
    if (mergedSources.length > 0 && !resetValidationQuota) {
      for (const src of mergedSources) {
        if (Number.isSafeInteger(src.usedCalls) && src.usedCalls >= 0) {
          usedCalls = Math.max(usedCalls, src.usedCalls)
        }
        if (Number.isSafeInteger(src.maxCalls) && src.maxCalls >= 0) {
          // Never allow recreating a campaign for the same scoped dataset to silently inflate or reset quota.
          maxCalls = Math.min(maxCalls, src.maxCalls)
        }
      }
    }

    if (resetValidationQuota && id.legacyQuotaKey !== id.quotaKey) {
      delete registry.quotas[id.legacyQuotaKey]
    }

    registry.quotas[id.quotaKey] = {
      quotaKey: id.quotaKey,
      quotaScope: id.quotaScope,
      crossCampaignProtected: id.crossCampaignProtected,
      projectKey: id.projectKey,
      validationDatasetHash,
      maxCalls,
      usedCalls,
      updatedAt: now
    }
    writeRegistryUnlocked(absRegPath, registry)

    return {
      quotaKey: id.quotaKey,
      legacyQuotaKey: id.legacyQuotaKey,
      quotaScope: id.quotaScope,
      crossCampaignProtected: id.crossCampaignProtected,
      projectKey: id.projectKey,
      validationDatasetHash,
      quotaRegistryPath: absRegPath,
      maxCalls,
      usedCalls,
      remainingCalls: Math.max(0, maxCalls - usedCalls)
    }
  })
}

export function consumeOneValidationCall(quotaInfo) {
  if (!quotaInfo) throw new Error('Validation split is not configured for this campaign')
  const absRegPath = resolve(quotaInfo.quotaRegistryPath)
  mkdirSync(dirname(absRegPath), { recursive: true })
  return withFileLock(`${absRegPath}.lock`, () => {
    const registry = readRegistryUnlocked(absRegPath)
    const entry = registry.quotas?.[quotaInfo.quotaKey] ?? null
    const legacyEntry = quotaInfo.legacyQuotaKey && quotaInfo.legacyQuotaKey !== quotaInfo.quotaKey
      ? registry.quotas?.[quotaInfo.legacyQuotaKey] ?? null
      : null
    let used = quotaInfo.usedCalls ?? 0
    let max = quotaInfo.maxCalls
    for (const src of [entry, legacyEntry]) {
      if (!isPlainObject(src)) continue
      if (Number.isSafeInteger(src.usedCalls) && src.usedCalls >= 0) used = Math.max(used, src.usedCalls)
      if (Number.isSafeInteger(src.maxCalls) && src.maxCalls >= 0) max = Math.min(max, src.maxCalls)
    }
    if (used + 1 > max) {
      const scopeLabel = quotaInfo.quotaScope ?? 'project_dataset'
      const err = new Error(
        `Validation quota exhausted (${scopeLabel}) for (${quotaInfo.projectKey}, ${quotaInfo.validationDatasetHash}): used ${used}/${max} calls`
      )
      err.code = 'VALIDATION_QUOTA_EXCEEDED'
      err.usedCalls = used
      err.maxCalls = max
      throw err
    }
    const nextUsed = used + 1
    const now = new Date().toISOString()
    registry.quotas[quotaInfo.quotaKey] = {
      ...(isPlainObject(entry) ? entry : {}),
      quotaKey: quotaInfo.quotaKey,
      quotaScope: quotaInfo.quotaScope ?? 'project_dataset',
      crossCampaignProtected: quotaInfo.crossCampaignProtected ?? true,
      projectKey: quotaInfo.projectKey,
      validationDatasetHash: quotaInfo.validationDatasetHash,
      maxCalls: max,
      usedCalls: nextUsed,
      updatedAt: now
    }
    writeRegistryUnlocked(absRegPath, registry)
    return {
      ...quotaInfo,
      maxCalls: max,
      usedCalls: nextUsed,
      remainingCalls: Math.max(0, max - nextUsed)
    }
  })
}

export function recordHoldoutDatasetAttemptStart({
  quotaRegistryPath,
  project = null,
  campaign = null,
  archiveDir,
  holdoutDatasetHash,
  attemptId,
  candidateId,
  retryOfAttemptId = null
}) {
  const absRegPath = resolve(quotaRegistryPath)
  mkdirSync(dirname(absRegPath), { recursive: true })
  const hasProject = typeof project === 'string' && project.trim().length > 0
  const registryScopeKey = hasProject
    ? `project:${project.trim()}:${holdoutDatasetHash}`
    : `dataset:${holdoutDatasetHash}`
  return withFileLock(`${absRegPath}.lock`, () => {
    const registry = readRegistryUnlocked(absRegPath)
    const prev = isPlainObject(registry.holdoutDatasets[registryScopeKey])
      ? registry.holdoutDatasets[registryScopeKey]
      : {
        holdoutDatasetHash,
        scope: hasProject ? 'project_dataset' : 'dataset_local',
        project: hasProject ? project.trim() : null,
        totalAttempts: 0,
        completedAttempts: 0,
        abortedAttempts: 0,
        attempts: []
      }
    const priorRegistryAttempts = prev.totalAttempts ?? 0
    const nextTotal = priorRegistryAttempts + 1
    const now = new Date().toISOString()
    const nextEntry = {
      ...prev,
      totalAttempts: nextTotal,
      updatedAt: now,
      attempts: [
        ...(Array.isArray(prev.attempts) ? prev.attempts.slice(-199) : []),
        {
          attemptId,
          candidateId,
          campaign: campaign ?? null,
          archiveDir: resolve(archiveDir),
          status: 'in_progress',
          ...(retryOfAttemptId && { retryOfAttemptId }),
          startedAt: now
        }
      ]
    }
    registry.holdoutDatasets[registryScopeKey] = nextEntry
    writeRegistryUnlocked(absRegPath, registry)
    return {
      registryKey: registryScopeKey,
      registryScope: nextEntry.scope,
      quotaRegistryPath: absRegPath,
      priorRegistryAttempts,
      totalRegistryAttempts: nextTotal
    }
  })
}

export function finalizeHoldoutDatasetAttempt({
  quotaRegistryPath,
  registryKey,
  attemptId,
  archiveDir,
  status,
  verificationEligibility = null
}) {
  const absRegPath = resolve(quotaRegistryPath)
  if (!existsSync(absRegPath)) return
  withFileLock(`${absRegPath}.lock`, () => {
    const registry = readRegistryUnlocked(absRegPath)
    const entry = registry.holdoutDatasets[registryKey]
    if (!isPlainObject(entry)) return
    const now = new Date().toISOString()
    const resolvedArchive = resolve(archiveDir)
    const attempts = Array.isArray(entry.attempts)
      ? entry.attempts.map(a =>
        (a.attemptId === attemptId && a.archiveDir === resolvedArchive)
          ? { ...a, status, ...(verificationEligibility && { verificationEligibility }), finishedAt: now }
          : a
      )
      : []
    const isError = status === 'error'
    registry.holdoutDatasets[registryKey] = {
      ...entry,
      completedAttempts: (entry.completedAttempts ?? 0) + (isError ? 0 : 1),
      abortedAttempts: (entry.abortedAttempts ?? 0) + (isError ? 1 : 0),
      updatedAt: now,
      attempts
    }
    writeRegistryUnlocked(absRegPath, registry)
  })
}

export function classifyHoldoutEligibility({
  verificationPlan = null,
  preRegisteredHoldout = null,
  holdoutDatasetHash,
  holdoutRepeats,
  candidateId,
  candidateEligibility,
  priorArchiveAttempts = 0,
  priorRegistryAttempts = 0,
  hasLegacyUnknownHistory = false,
  hasProjectScope = false
}) {
  const reasons = []
  if (hasLegacyUnknownHistory) {
    reasons.push('legacy_archive_missing_attempt_history')
    return { classification: 'unknown_prior_history', reasons }
  }
  if (!candidateEligibility.searchEvaluated) {
    reasons.push('candidate_not_evaluated_on_search')
    return { classification: 'exploratory_unscreened', reasons }
  }
  const plan = verificationPlan ?? preRegisteredHoldout ?? null
  const isPriorReuse = priorArchiveAttempts > 0 || priorRegistryAttempts > 0
  if (isPriorReuse) {
    const planMax = verificationPlan?.maxPlannedChecks ?? null
    const withinPlannedBudget = Boolean(
      verificationPlan &&
      planMax !== null &&
      verificationPlan.holdoutDatasetHash === holdoutDatasetHash &&
      (priorArchiveAttempts + 1) <= planMax &&
      (priorRegistryAttempts + 1) <= planMax &&
      hasProjectScope
    )
    if (!withinPlannedBudget) {
      if (priorArchiveAttempts > 0) reasons.push(`prior_archive_attempts:${priorArchiveAttempts}`)
      if (priorRegistryAttempts > 0) reasons.push(`prior_registry_dataset_attempts:${priorRegistryAttempts}`)
      return { classification: 'exploratory_reuse', reasons }
    }
  } else {
    if (!plan) {
      reasons.push('no_pre_registered_verification_plan')
      return { classification: 'unregistered_first_check', reasons }
    }
    if (!hasProjectScope) {
      reasons.push('missing_project_scope_prior_cross_campaign_access_unknown')
      return { classification: 'unknown_prior_history', reasons }
    }
  }

  if (plan.holdoutDatasetHash && plan.holdoutDatasetHash !== holdoutDatasetHash) {
    reasons.push('holdout_dataset_differs_from_pre_registered_plan')
    return { classification: 'exploratory_reuse', reasons }
  }
  if (plan.repeats !== undefined && plan.repeats !== holdoutRepeats) {
    reasons.push('repeats_differ_from_pre_registered_plan')
    return { classification: isPriorReuse ? 'exploratory_reuse' : 'unregistered_first_check', reasons }
  }
  if (plan.targetRule === 'explicit_candidate' && plan.candidateId && plan.candidateId !== candidateId) {
    reasons.push('candidate_differs_from_pre_registered_target')
    return { classification: 'exploratory_reuse', reasons }
  }
  if (plan.targetRule === 'best_admitted' && candidateEligibility.wasBestCandidateAtVerifyTime === false) {
    reasons.push('candidate_was_not_best_admitted_at_verify_time')
    return { classification: 'exploratory_reuse', reasons }
  }
  if (plan.requireSearchAdmitted === true && !candidateEligibility.canonicalSearchAdmitted) {
    reasons.push('candidate_not_canonical_search_admitted')
    return { classification: 'exploratory_unscreened', reasons }
  }
  if (plan.requireValidationAdmitted === true && candidateEligibility.validationConfigured && !candidateEligibility.validationAdmitted) {
    reasons.push('candidate_not_validation_admitted')
    return { classification: 'exploratory_unscreened', reasons }
  }
  if (isPriorReuse) {
    reasons.push(`planned_check_${priorRegistryAttempts + 1}_of_${verificationPlan.maxPlannedChecks}`)
    return { classification: 'pre_registered_planned_check', reasons }
  }
  return { classification: 'pre_registered_confirmatory', reasons: ['matches_pre_registered_plan_and_zero_prior_registry_checks'] }
}
