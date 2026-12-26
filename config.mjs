import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { validateRequiredCapabilities } from './capabilities.mjs'

export const ACTIONS = Object.freeze([
  'validate',
  'discover',
  'run',
  'status',
  'report',
  'verify',
  'init',
  'register',
  'eval-step',
  'query',
  'diff-candidates',
  'export',
  'serve',
  'agent-exec',
  'reconcile'
])
export const AGENT_ALLOWED_ACTIONS = Object.freeze(['register', 'eval-step', 'query', 'diff-candidates'])
export const TARGET_MODES = Object.freeze(['root', 'subagent'])
export const SELECTION_POLICIES = Object.freeze(['best', 'pareto', 'latest_admitted', 'explore_ucb'])
export const BASELINE_MODES = Object.freeze(['seed', 'parent'])
export const ADMISSION_MODES = Object.freeze(['pass', 'improve_or_maintain', 'pareto_non_dominated'])
export const CANDIDATE_STATUSES = Object.freeze(['seed', 'registered', 'admitted', 'rejected', 'inconclusive', 'error'])
export const CANDIDATE_STAGES = Object.freeze(['mutation', 'preflight', 'canary', 'full', 'validation'])
export const PREFLIGHT_WHEN = Object.freeze(['always', 'has_patch'])
export const PREFLIGHT_FORMATS = Object.freeze(['exit_code', 'json'])
export const STOP_REASONS = Object.freeze(['completed', 'budget_exhausted', 'converged', 'consecutive_errors', 'no_proposals', 'eval_tampered', 'harness_tampered'])
export const BUDGET_EXHAUSTED_DIMENSIONS = Object.freeze(['maxCandidates', 'maxReplayCalls'])
export const REPORT_FORMATS = Object.freeze(['html', 'md'])
export const WORKSPACE_MODES = Object.freeze(['persistent', 'ephemeral', 'inherit'])
export const SANDBOX_MODES = Object.freeze(['auto', 'bwrap', 'container', 'unsafe_local'])
export const ISOLATION_LEVELS = Object.freeze(['bwrap_namespace', 'container', 'process_untrusted'])
export const EXPERIMENT_SPLITS = Object.freeze(['search', 'validation'])
export const EXECUTION_MODES = Object.freeze(['checkpoint_fork', 'fresh_episode'])
export const ORDER_POLICIES = Object.freeze(['fixed', 'balanced_block'])
export const COMPARABILITY_LEVELS = Object.freeze(['canonical_full', 'subset_paired', 'insufficient_evidence', 'incomparable'])
export const QUERY_VIEWS = Object.freeze(['overview', 'candidates', 'experiments', 'runs', 'tasks_matrix', 'budget'])
export const DIFF_SCOPES = Object.freeze(['both', 'contemporaneous', 'historical'])
export const COST_COVERAGES = Object.freeze(['measured', 'estimated', 'untracked', 'none'])
export const MODEL_CONSISTENCY_STATUSES = Object.freeze(['matched', 'mismatch', 'unobserved'])
export const BUDGET_GUARANTEE_LEVELS = Object.freeze([
  'hard_pre_exec',
  'bounded_per_task_post_arm',
  'best_effort_incomplete_accounting',
  'unbounded'
])
export const USAGE_TOKEN_FIELDS = Object.freeze([
  'inputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'outputTokens',
  'reasoningTokens'
])
export const VARIANT_FIELDS = Object.freeze([
  'inject',
  'prompt',
  'system',
  'patch',
  'provider',
  'model',
  'reasoningEffort',
  'maxSteps',
  'maxTreeSteps',
  'account'
])

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const PROJECT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/
const WINDOWS_RESERVED_STEMS = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9'
])
const TOP_KEYS = new Set([
  'version',
  'campaign',
  'project',
  'autonomous',
  'tasks',
  'repeats',
  'seedVariant',
  'candidates',
  'proposer',
  'selectionPolicy',
  'baselineMode',
  'admission',
  'aggregateConfig',
  'mutation',
  'preflight',
  'canary',
  'validation',
  'holdout',
  'reports',
  'budget',
  'pricing',
  'workspace',
  'sandbox',
  'verificationPlan',
  'orderPolicy',
  'orderSeed'
])
const TASK_KEYS = new Set(['id', 'sessionId', 'at', 'turn', 'store', 'spec', 'maxSteps', 'maxTreeSteps', 'account', 'targetMode'])
const CANDIDATE_KEYS = new Set(['name', 'hypothesis', 'parentId', 'parentIds', 'variant'])
const PROPOSER_KEYS = new Set(['command', 'timeoutMs', 'env', 'config', 'maxProposalsPerRound'])
const ADMISSION_KEYS = new Set([
  'mode',
  'minPassRate',
  'minStrictPassRate',
  'maxTreeSteps',
  'maxTreeOutputTokens',
  'requireAggregatePass',
  'maxRegressionRate',
  'maxStrictRegressionRate',
  'maxRegressions',
  'maxEvalErrors',
  'maxInconclusiveRate',
  'requireCompletePairs',
  'allowZeroPass',
  'maxSeedPassRateDrop',
  'maxSeedTreeStepsRatio',
  'maxSeedTreeOutputTokensRatio'
])
const MUTATION_KEYS = new Set([
  'allowFields',
  'frozenFields',
  'maxChangedFiles',
  'maxChangedLines',
  'maxChangedChars',
  'maxTotalChars',
  'maxTotalLines',
  'maxSystemChars',
  'includeFiles',
  'extraFrozenFiles',
  'freezeEvalSpecs'
])
const PREFLIGHT_KEYS = new Set(['checks', 'failFast'])
const PREFLIGHT_CHECK_KEYS = new Set(['name', 'command', 'cwd', 'timeoutMs', 'env', 'when', 'format'])
const CANARY_KEYS = new Set(['tasks', 'repeats', 'admission', 'aggregateConfig'])
const VALIDATION_KEYS = new Set(['tasks', 'repeats', 'baselineMode', 'admission', 'aggregateConfig', 'requireProjectScope'])
const HOLDOUT_KEYS = new Set(['version', 'project', 'tasks', 'repeats', 'admission', 'aggregateConfig'])
const REPORTS_KEYS = new Set(['enabled', 'formats'])
const BUDGET_KEYS = new Set([
  'maxRounds',
  'maxCandidates',
  'maxReplayCalls',
  'maxConsecutiveErrors',
  'maxCostUsd',
  'maxTotalTokens',
  'maxValidationCalls',
  'verification',
  'untrackedSources'
])
const VERIFICATION_BUDGET_KEYS = new Set(['mode', 'maxHoldoutAttempts', 'maxReplayCalls', 'maxTotalTokens', 'maxCostUsd'])
export const VERIFICATION_BUDGET_MODES = Object.freeze(['within_total', 'additional'])
const VERIFICATION_PLAN_KEYS = new Set([
  'targetRule',
  'candidateId',
  'holdoutDatasetHash',
  'repeats',
  'maxPlannedChecks',
  'requireSearchAdmitted',
  'requireValidationAdmitted'
])
export const VERIFICATION_TARGET_RULES = Object.freeze(['best_admitted', 'explicit_candidate'])
const WORKSPACE_KEYS = new Set(['mode', 'dir', 'inheritFrom'])
const SANDBOX_KEYS = new Set(['mode', 'requireIsolation', 'quotaRegistryPath', 'containerImage', 'requiredCapabilities'])
const VARIANT_KEY_SET = new Set(VARIANT_FIELDS)

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function checkAllowedKeys(obj, allowed, label) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new Error(`Unknown ${label} key: ${key}`)
  }
}

export function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
    throw new Error(`Invalid ${label}: expected non-empty string`)
  return value
}

export function validateProjectName(value) {
  if (
    typeof value !== 'string' ||
    !PROJECT_ID_RE.test(value) ||
    value.endsWith('.') ||
    WINDOWS_RESERVED_STEMS.has(value.split('.')[0])
  ) {
    throw new Error(
      `Invalid project "${String(value)}": must match ${PROJECT_ID_RE}, not end with ".", and not use a Windows reserved device name`
    )
  }
  return value
}

function assertPositiveInt(value, label, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new Error(`Invalid ${label}: expected integer between ${min} and ${max}`)
  return value
}

function assertNonNegativeInt(value, label, { max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max)
    throw new Error(`Invalid ${label}: expected integer between 0 and ${max}`)
  return value
}

function assertEnum(value, allowed, label) {
  if (typeof value !== 'string' || !allowed.includes(value))
    throw new Error(`Invalid ${label}: expected one of ${allowed.join(', ')}`)
  return value
}

export function validateCandidateName(name) {
  assertNonEmptyString(name, 'candidate name')
  if (!ID_RE.test(name))
    throw new Error(`Invalid candidate name "${name}": must match ${ID_RE}`)
  if (name === 'baseline' || name === 'seed')
    throw new Error(`Candidate name cannot be "${name}"`)
  return name
}

function resolveMaybeRelative(filePath, baseDir) {
  assertNonEmptyString(filePath, 'path')
  return isAbsolute(filePath) || !baseDir ? resolve(filePath) : resolve(baseDir, filePath)
}

export function validateVariant(variant, { baseDir = null } = {}) {
  if (variant === undefined || variant === null) return {}
  if (!isPlainObject(variant)) throw new Error('Invalid variant: expected object')
  checkAllowedKeys(variant, VARIANT_KEY_SET, 'variant')
  const clean = {}
  for (const [key, value] of Object.entries(variant)) {
    if (value === undefined) continue
    if (key === 'maxSteps' || key === 'maxTreeSteps') {
      clean[key] = assertPositiveInt(value, `variant.${key}`)
    } else if (key === 'account') {
      if (typeof value !== 'boolean') throw new Error('Invalid variant.account: expected boolean')
      clean[key] = value
    } else if (key === 'patch') {
      clean.patch = resolveMaybeRelative(value, baseDir)
    } else {
      clean[key] = assertNonEmptyString(value, `variant.${key}`)
    }
  }
  if (clean.prompt !== undefined && clean.inject !== undefined)
    throw new Error('Variant cannot specify both "prompt" and "inject"')
  return clean
}

function validateCommand(command, label) {
  if (typeof command === 'string') return assertNonEmptyString(command, label)
  if (Array.isArray(command) && command.length > 0 && command.every(s => typeof s === 'string' && s.length > 0 && !s.includes('\0')))
    return [...command]
  throw new Error(`Invalid ${label}: expected non-empty string or string array`)
}

function validateEnvMap(env, label) {
  if (env === undefined) return undefined
  if (!isPlainObject(env)) throw new Error(`Invalid ${label}: expected object`)
  const out = {}
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== 'string') throw new Error(`Invalid ${label}.${k}: expected string`)
    out[k] = v
  }
  return out
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (isPlainObject(value)) {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalize(value[key])
    }
    return out
  }
  return value
}

export function hashObject(value) {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex')
}

function parseConfigInput(input) {
  if (typeof input === 'string') {
    const filePath = resolve(input)
    const rawText = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    let parsed
    if (/\.json$/i.test(filePath)) {
      try { parsed = JSON.parse(rawText) } catch (err) { throw new Error(`Failed to parse campaign JSON ${filePath}: ${err.message}`) }
    } else {
      try { parsed = parseYaml(rawText) } catch (err) { throw new Error(`Failed to parse campaign YAML ${filePath}: ${err.message}`) }
    }
    return { raw: parsed, configPath: filePath, baseDir: dirname(filePath) }
  }
  if (isPlainObject(input)) {
    return { raw: input, configPath: null, baseDir: process.cwd() }
  }
  throw new Error('Campaign config must be a file path or JSON object')
}

function finiteNonNegOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

export function validatePricingTable(raw, label = 'pricing') {
  if (!isPlainObject(raw)) throw new Error(`Invalid ${label}: expected object mapping model IDs to per-1M rates`)
  const table = {}
  for (const [rawModel, entry] of Object.entries(raw)) {
    const model = rawModel.trim()
    if (!model) throw new Error(`Invalid ${label}: model key cannot be empty`)
    if (!isPlainObject(entry)) throw new Error(`Invalid ${label}.${model}: expected rate object`)
    const allowed = new Set(['input_miss', 'input_hit', 'cache_write', 'output', 'reasoning', 'inputMiss', 'inputHit', 'cacheWrite'])
    for (const k of Object.keys(entry)) {
      if (!allowed.has(k)) throw new Error(`Unknown ${label}.${model} key: ${k}`)
    }
    const inputMiss = finiteNonNegOrNull(entry.input_miss ?? entry.inputMiss)
    const output = finiteNonNegOrNull(entry.output)
    if (inputMiss === null || output === null) {
      throw new Error(`Invalid ${label}.${model}: requires finite non-negative input_miss (or inputMiss) and output rates per 1M tokens`)
    }
    const inputHit = finiteNonNegOrNull(entry.input_hit ?? entry.inputHit) ?? inputMiss
    const cacheWrite = finiteNonNegOrNull(entry.cache_write ?? entry.cacheWrite) ?? inputMiss
    const reasoning = finiteNonNegOrNull(entry.reasoning) ?? output
    table[model.toLowerCase()] = {
      inputMiss,
      inputHit,
      cacheWrite,
      output,
      reasoning
    }
  }
  return table
}

export function computeUsageCostUsd(usage, model, pricingTable) {
  if (!isPlainObject(usage) || !isPlainObject(pricingTable)) {
    return { known: false, usd: null, complete: false }
  }
  const key = typeof model === 'string' && model.trim()
    ? model.trim().toLowerCase()
    : (pricingTable['*'] ? '*' : '')
  const rates = pricingTable[key] ?? pricingTable['*'] ?? null
  if (!rates) {
    return { known: false, usd: null, complete: false }
  }
  const inputMiss = finiteNonNegOrNull(usage.inputTokens)
  const output = finiteNonNegOrNull(usage.outputTokens)
  if (inputMiss === null || output === null) {
    return { known: true, usd: null, complete: false }
  }
  const cacheRead = finiteNonNegOrNull(usage.cacheReadTokens) ?? 0
  const cacheWrite = finiteNonNegOrNull(usage.cacheWriteTokens) ?? 0
  const reasoning = finiteNonNegOrNull(usage.reasoningTokens) ?? 0
  const allFieldsPresent = USAGE_TOKEN_FIELDS.every(f => usage[f] === undefined || finiteNonNegOrNull(usage[f]) !== null)
  const usd =
    (inputMiss / 1_000_000) * rates.inputMiss +
    (cacheRead / 1_000_000) * rates.inputHit +
    (cacheWrite / 1_000_000) * rates.cacheWrite +
    (output / 1_000_000) * rates.output +
    (reasoning / 1_000_000) * rates.reasoning
  return {
    known: true,
    usd: Number(usd.toFixed(8)),
    complete: allFieldsPresent
  }
}

function validateWorkspaceConfig(rawWorkspace, { baseDir }) {
  if (!isPlainObject(rawWorkspace)) throw new Error('Invalid workspace: expected object')
  checkAllowedKeys(rawWorkspace, WORKSPACE_KEYS, 'workspace')
  const mode = rawWorkspace.mode !== undefined
    ? assertEnum(rawWorkspace.mode, WORKSPACE_MODES, 'workspace.mode')
    : 'persistent'
  const dir = rawWorkspace.dir !== undefined ? resolveMaybeRelative(rawWorkspace.dir, baseDir) : undefined
  const inheritFrom = rawWorkspace.inheritFrom !== undefined ? resolveMaybeRelative(rawWorkspace.inheritFrom, baseDir) : undefined
  if (mode === 'inherit' && !inheritFrom) {
    throw new Error('Invalid workspace: workspace.inheritFrom is required when workspace.mode is "inherit"')
  }
  return {
    mode,
    ...(dir !== undefined && { dir }),
    ...(inheritFrom !== undefined && { inheritFrom })
  }
}

function validateSandboxConfig(rawSandbox, { baseDir }) {
  if (!isPlainObject(rawSandbox)) throw new Error('Invalid sandbox: expected object')
  checkAllowedKeys(rawSandbox, SANDBOX_KEYS, 'sandbox')
  const mode = rawSandbox.mode !== undefined
    ? assertEnum(rawSandbox.mode, SANDBOX_MODES, 'sandbox.mode')
    : 'auto'
  if (rawSandbox.requireIsolation !== undefined && typeof rawSandbox.requireIsolation !== 'boolean') {
    throw new Error('Invalid sandbox.requireIsolation: expected boolean')
  }
  const quotaRegistryPath = rawSandbox.quotaRegistryPath !== undefined
    ? resolveMaybeRelative(rawSandbox.quotaRegistryPath, baseDir)
    : undefined
  const containerImage = rawSandbox.containerImage !== undefined
    ? assertNonEmptyString(rawSandbox.containerImage, 'sandbox.containerImage')
    : undefined
  const requiredCapabilities = rawSandbox.requiredCapabilities !== undefined
    ? validateRequiredCapabilities(rawSandbox.requiredCapabilities, 'sandbox.requiredCapabilities')
    : undefined
  return {
    mode,
    ...(rawSandbox.requireIsolation !== undefined && { requireIsolation: rawSandbox.requireIsolation }),
    ...(quotaRegistryPath !== undefined && { quotaRegistryPath }),
    ...(containerImage !== undefined && { containerImage }),
    ...(requiredCapabilities !== undefined && { requiredCapabilities })
  }
}

export function validateCampaignConfig(raw, { baseDir = process.cwd(), configPath = null, allowAutonomous = false } = {}) {
  if (!isPlainObject(raw)) throw new Error('Campaign config must be a YAML/JSON object')
  checkAllowedKeys(raw, TOP_KEYS, 'campaign config')
  if (raw.version !== 1) throw new Error('Campaign config version must be 1')

  const campaign = assertNonEmptyString(raw.campaign, 'campaign')
  if (!ID_RE.test(campaign))
    throw new Error(`Invalid campaign "${campaign}": must match ${ID_RE}`)

  if (raw.autonomous !== undefined && typeof raw.autonomous !== 'boolean') {
    throw new Error('Invalid autonomous: expected boolean')
  }
  const autonomous = raw.autonomous === true

  const tasks = validateTasks(raw.tasks, { baseDir, label: 'tasks' })

  const repeats = raw.repeats !== undefined ? assertPositiveInt(raw.repeats, 'repeats', { min: 1, max: 20 }) : 1
  const seedVariant = validateVariant(raw.seedVariant, { baseDir })

  let candidates = []
  if (raw.candidates !== undefined) {
    if (!Array.isArray(raw.candidates)) throw new Error('Invalid candidates: expected array')
    const seenNames = new Set()
    candidates = raw.candidates.map((entry, idx) => {
      const label = `candidates[${idx}]`
      if (!isPlainObject(entry)) throw new Error(`Invalid ${label}: expected object`)
      checkAllowedKeys(entry, CANDIDATE_KEYS, label)
      const name = validateCandidateName(entry.name)
      if (seenNames.has(name)) throw new Error(`Duplicate candidate name: ${name}`)
      const hypothesis = entry.hypothesis !== undefined ? assertNonEmptyString(entry.hypothesis, `${label}.hypothesis`) : null
      let parentIds
      let parentId
      if (entry.parentIds !== undefined) {
        if (!Array.isArray(entry.parentIds)) throw new Error(`Invalid ${label}.parentIds: expected array`)
        const dedup = []
        const seenParents = new Set()
        for (let pi = 0; pi < entry.parentIds.length; pi++) {
          const pid = assertNonEmptyString(entry.parentIds[pi], `${label}.parentIds[${pi}]`)
          if (pid !== 'seed' && !seenNames.has(pid)) {
            throw new Error(`Invalid ${label}.parentIds[${pi}] "${pid}": must be "seed" or an earlier candidate name`)
          }
          if (!seenParents.has(pid)) {
            seenParents.add(pid)
            dedup.push(pid)
          }
        }
        parentIds = dedup
        if (entry.parentId !== undefined) {
          parentId = assertNonEmptyString(entry.parentId, `${label}.parentId`)
          if (parentIds.length > 0 && parentIds[0] !== parentId) {
            throw new Error(`Invalid ${label}: parentId "${parentId}" must match parentIds[0] "${parentIds[0]}"`)
          }
        } else {
          parentId = parentIds[0] ?? 'seed'
        }
      } else {
        parentId = entry.parentId !== undefined ? assertNonEmptyString(entry.parentId, `${label}.parentId`) : 'seed'
        if (parentId !== 'seed' && !seenNames.has(parentId)) {
          throw new Error(`Invalid ${label}.parentId "${parentId}": must be "seed" or an earlier candidate name`)
        }
      }
      seenNames.add(name)
      const variant = validateVariant(entry.variant, { baseDir })
      return {
        name,
        hypothesis,
        parentId,
        ...(parentIds !== undefined && { parentIds }),
        variant
      }
    })
  }

  let proposer = null
  if (raw.proposer !== undefined && raw.proposer !== null) {
    if (!isPlainObject(raw.proposer)) throw new Error('Invalid proposer: expected object')
    checkAllowedKeys(raw.proposer, PROPOSER_KEYS, 'proposer')
    const command = validateCommand(raw.proposer.command, 'proposer.command')
    const timeoutMs = raw.proposer.timeoutMs !== undefined
      ? assertPositiveInt(raw.proposer.timeoutMs, 'proposer.timeoutMs', { min: 1, max: 3600000 })
      : 120000
    const env = validateEnvMap(raw.proposer.env, 'proposer.env')
    if (raw.proposer.config !== undefined && !isPlainObject(raw.proposer.config))
      throw new Error('Invalid proposer.config: expected object')
    const maxProposalsPerRound = raw.proposer.maxProposalsPerRound !== undefined
      ? assertPositiveInt(raw.proposer.maxProposalsPerRound, 'proposer.maxProposalsPerRound', { min: 1, max: 20 })
      : 2
    proposer = {
      command,
      timeoutMs,
      ...(env && { env }),
      config: raw.proposer.config ?? {},
      maxProposalsPerRound
    }
  }

  if (candidates.length === 0 && !proposer && !autonomous && !allowAutonomous)
    throw new Error('Campaign config must specify at least one candidate or a proposer')

  const selectionPolicy = raw.selectionPolicy !== undefined
    ? assertEnum(raw.selectionPolicy, SELECTION_POLICIES, 'selectionPolicy')
    : 'pareto'
  const baselineMode = raw.baselineMode !== undefined
    ? assertEnum(raw.baselineMode, BASELINE_MODES, 'baselineMode')
    : 'seed'
  const orderPolicy = raw.orderPolicy !== undefined
    ? assertEnum(raw.orderPolicy, ORDER_POLICIES, 'orderPolicy')
    : undefined
  const orderSeed = raw.orderSeed !== undefined
    ? assertNonEmptyString(raw.orderSeed, 'orderSeed')
    : undefined

  const admission = validateAdmission(raw.admission, 'admission')
  const aggregateConfig = validateAggregateConfigField(raw.aggregateConfig, baseDir, 'aggregateConfig')
  const mutation = raw.mutation !== undefined && raw.mutation !== null
    ? validateMutation(raw.mutation, { baseDir })
    : undefined
  const preflight = raw.preflight !== undefined && raw.preflight !== null
    ? validatePreflight(raw.preflight, { baseDir })
    : undefined
  const canary = raw.canary !== undefined && raw.canary !== null
    ? validateCanary(raw.canary, { tasks, repeats, baseDir })
    : undefined
  const project = raw.project !== undefined ? validateProjectName(raw.project) : undefined
  const validation = raw.validation !== undefined && raw.validation !== null
    ? validateValidation(raw.validation, { tasks, repeats, baseDir, project })
    : undefined
  const holdoutConfigPath = typeof raw.holdout === 'string'
    ? resolveMaybeRelative(raw.holdout, baseDir)
    : null
  const holdout = raw.holdout !== undefined && raw.holdout !== null
    ? validateHoldout(raw.holdout, { baseDir, campaignTasks: tasks, validationTasks: validation?.tasks ?? [], project })
    : undefined
  const pricing = raw.pricing !== undefined && raw.pricing !== null
    ? validatePricingTable(raw.pricing, 'pricing')
    : undefined
  const workspace = raw.workspace !== undefined && raw.workspace !== null
    ? validateWorkspaceConfig(raw.workspace, { baseDir })
    : undefined
  const sandbox = raw.sandbox !== undefined && raw.sandbox !== null
    ? validateSandboxConfig(raw.sandbox, { baseDir })
    : undefined

  let reports = { enabled: true, formats: ['html', 'md'] }
  if (raw.reports !== undefined) {
    if (!isPlainObject(raw.reports)) throw new Error('Invalid reports: expected object')
    checkAllowedKeys(raw.reports, REPORTS_KEYS, 'reports')
    const enabled = raw.reports.enabled ?? true
    if (typeof enabled !== 'boolean') throw new Error('Invalid reports.enabled: expected boolean')
    const formats = raw.reports.formats ?? ['html', 'md']
    if (!Array.isArray(formats) || formats.length === 0)
      throw new Error('Invalid reports.formats: expected non-empty array')
    const uniqueFormats = [...new Set(formats.map((f, i) => assertEnum(f, REPORT_FORMATS, `reports.formats[${i}]`)))]
    reports = { enabled, formats: uniqueFormats }
  }

  const rawBudget = raw.budget ?? {}
  if (!isPlainObject(rawBudget)) throw new Error('Invalid budget: expected object')
  checkAllowedKeys(rawBudget, BUDGET_KEYS, 'budget')
  let maxCostUsd
  if (rawBudget.maxCostUsd !== undefined) {
    if (typeof rawBudget.maxCostUsd !== 'number' || !Number.isFinite(rawBudget.maxCostUsd) || rawBudget.maxCostUsd <= 0) {
      throw new Error('Invalid budget.maxCostUsd: expected positive finite number')
    }
    maxCostUsd = rawBudget.maxCostUsd
  }
  const maxTotalTokens = rawBudget.maxTotalTokens !== undefined
    ? assertPositiveInt(rawBudget.maxTotalTokens, 'budget.maxTotalTokens')
    : undefined
  const maxValidationCalls = rawBudget.maxValidationCalls !== undefined
    ? assertNonNegativeInt(rawBudget.maxValidationCalls, 'budget.maxValidationCalls', { max: 1000 })
    : undefined
  let verification
  if (rawBudget.verification !== undefined && rawBudget.verification !== null) {
    if (!isPlainObject(rawBudget.verification)) throw new Error('Invalid budget.verification: expected object')
    checkAllowedKeys(rawBudget.verification, VERIFICATION_BUDGET_KEYS, 'budget.verification')
    const vMode = rawBudget.verification.mode !== undefined
      ? assertEnum(rawBudget.verification.mode, VERIFICATION_BUDGET_MODES, 'budget.verification.mode')
      : 'within_total'
    const vMaxReplayCalls = rawBudget.verification.maxReplayCalls !== undefined
      ? assertPositiveInt(rawBudget.verification.maxReplayCalls, 'budget.verification.maxReplayCalls')
      : undefined
    if (vMode === 'additional' && vMaxReplayCalls === undefined) {
      throw new Error('Invalid budget.verification: mode "additional" requires explicit maxReplayCalls')
    }
    const vMaxHoldoutAttempts = rawBudget.verification.maxHoldoutAttempts !== undefined
      ? assertPositiveInt(rawBudget.verification.maxHoldoutAttempts, 'budget.verification.maxHoldoutAttempts')
      : undefined
    const vMaxTotalTokens = rawBudget.verification.maxTotalTokens !== undefined
      ? assertPositiveInt(rawBudget.verification.maxTotalTokens, 'budget.verification.maxTotalTokens')
      : undefined
    let vMaxCostUsd
    if (rawBudget.verification.maxCostUsd !== undefined) {
      if (typeof rawBudget.verification.maxCostUsd !== 'number' || !Number.isFinite(rawBudget.verification.maxCostUsd) || rawBudget.verification.maxCostUsd <= 0) {
        throw new Error('Invalid budget.verification.maxCostUsd: expected positive finite number')
      }
      vMaxCostUsd = rawBudget.verification.maxCostUsd
    }
    verification = {
      mode: vMode,
      ...(vMaxHoldoutAttempts !== undefined && { maxHoldoutAttempts: vMaxHoldoutAttempts }),
      ...(vMaxReplayCalls !== undefined && { maxReplayCalls: vMaxReplayCalls }),
      ...(vMaxTotalTokens !== undefined && { maxTotalTokens: vMaxTotalTokens }),
      ...(vMaxCostUsd !== undefined && { maxCostUsd: vMaxCostUsd })
    }
  }
  let verificationPlan
  if (raw.verificationPlan !== undefined && raw.verificationPlan !== null) {
    if (!isPlainObject(raw.verificationPlan)) throw new Error('Invalid verificationPlan: expected object')
    checkAllowedKeys(raw.verificationPlan, VERIFICATION_PLAN_KEYS, 'verificationPlan')
    const targetRule = raw.verificationPlan.targetRule !== undefined
      ? assertEnum(raw.verificationPlan.targetRule, VERIFICATION_TARGET_RULES, 'verificationPlan.targetRule')
      : 'best_admitted'
    const vpCandidateId = raw.verificationPlan.candidateId !== undefined
      ? assertNonEmptyString(raw.verificationPlan.candidateId, 'verificationPlan.candidateId')
      : undefined
    if (targetRule === 'explicit_candidate' && !vpCandidateId) {
      throw new Error('Invalid verificationPlan: targetRule "explicit_candidate" requires candidateId')
    }
    const vpHoldoutDatasetHash = raw.verificationPlan.holdoutDatasetHash !== undefined
      ? assertNonEmptyString(raw.verificationPlan.holdoutDatasetHash, 'verificationPlan.holdoutDatasetHash')
      : undefined
    const vpRepeats = raw.verificationPlan.repeats !== undefined
      ? assertPositiveInt(raw.verificationPlan.repeats, 'verificationPlan.repeats', { min: 1, max: 20 })
      : undefined
    const vpMaxPlannedChecks = raw.verificationPlan.maxPlannedChecks !== undefined
      ? assertPositiveInt(raw.verificationPlan.maxPlannedChecks, 'verificationPlan.maxPlannedChecks', { min: 1, max: 100 })
      : 1
    for (const bf of ['requireSearchAdmitted', 'requireValidationAdmitted']) {
      if (raw.verificationPlan[bf] !== undefined && typeof raw.verificationPlan[bf] !== 'boolean') {
        throw new Error(`Invalid verificationPlan.${bf}: expected boolean`)
      }
    }
    verificationPlan = {
      targetRule,
      ...(vpCandidateId !== undefined && { candidateId: vpCandidateId }),
      ...(vpHoldoutDatasetHash !== undefined && { holdoutDatasetHash: vpHoldoutDatasetHash }),
      ...(vpRepeats !== undefined && { repeats: vpRepeats }),
      maxPlannedChecks: vpMaxPlannedChecks,
      ...(raw.verificationPlan.requireSearchAdmitted !== undefined && { requireSearchAdmitted: raw.verificationPlan.requireSearchAdmitted }),
      ...(raw.verificationPlan.requireValidationAdmitted !== undefined && { requireValidationAdmitted: raw.verificationPlan.requireValidationAdmitted })
    }
  }
  let untrackedSources
  if (rawBudget.untrackedSources !== undefined) {
    if (!Array.isArray(rawBudget.untrackedSources)) {
      throw new Error('Invalid budget.untrackedSources: expected array of strings')
    }
    untrackedSources = [...new Set(rawBudget.untrackedSources.map((s, i) => assertNonEmptyString(s, `budget.untrackedSources[${i}]`).trim()))]
  }
  const budget = {
    maxRounds: rawBudget.maxRounds !== undefined ? assertNonNegativeInt(rawBudget.maxRounds, 'budget.maxRounds') : (proposer ? 3 : 0),
    maxCandidates: rawBudget.maxCandidates !== undefined ? assertPositiveInt(rawBudget.maxCandidates, 'budget.maxCandidates') : 20,
    maxReplayCalls: rawBudget.maxReplayCalls !== undefined ? assertPositiveInt(rawBudget.maxReplayCalls, 'budget.maxReplayCalls') : 100,
    maxConsecutiveErrors: rawBudget.maxConsecutiveErrors !== undefined ? assertPositiveInt(rawBudget.maxConsecutiveErrors, 'budget.maxConsecutiveErrors') : 3,
    ...(maxCostUsd !== undefined && { maxCostUsd }),
    ...(maxTotalTokens !== undefined && { maxTotalTokens }),
    ...(maxValidationCalls !== undefined && { maxValidationCalls }),
    ...(verification !== undefined && { verification }),
    ...(untrackedSources !== undefined && { untrackedSources })
  }

  const config = {
    version: 1,
    campaign,
    ...(project !== undefined && { project }),
    ...(raw.autonomous !== undefined && { autonomous }),
    tasks,
    repeats,
    seedVariant,
    candidates,
    proposer,
    selectionPolicy,
    baselineMode,
    admission,
    aggregateConfig,
    ...(mutation !== undefined && { mutation }),
    ...(preflight !== undefined && { preflight }),
    ...(canary !== undefined && { canary }),
    ...(validation !== undefined && { validation }),
    ...(holdout !== undefined && { holdout }),
    ...(pricing !== undefined && { pricing }),
    ...(workspace !== undefined && { workspace }),
    ...(sandbox !== undefined && { sandbox }),
    ...(verificationPlan !== undefined && { verificationPlan }),
    ...(orderPolicy !== undefined && { orderPolicy }),
    ...(orderSeed !== undefined && { orderSeed }),
    reports,
    budget
  }
  // Exclude operational runtime/budget/holdout settings from configHash so budgets, pricing,
  // sandbox mode, or post-search holdout verification can be supplied/updated on --resume
  // without invalidating the search archive.
  const {
    budget: _budget,
    holdout: _holdout,
    autonomous: _autonomous,
    pricing: _pricing,
    workspace: _workspace,
    sandbox: _sandbox,
    verificationPlan: _verificationPlan,
    orderPolicy: _orderPolicy,
    orderSeed: _orderSeed,
    ...hashableConfig
  } = config
  return {
    config,
    configHash: hashObject(hashableConfig),
    configPath,
    ...(holdoutConfigPath && { holdoutConfigPath }),
    baseDir
  }
}

function validateTasks(rawTasks, { baseDir, label = 'tasks' }) {
  if (!Array.isArray(rawTasks) || rawTasks.length === 0)
    throw new Error(`Campaign config requires a non-empty ${label} array`)
  const seenTaskIds = new Set()
  return rawTasks.map((entry, idx) => {
    const itemLabel = `${label}[${idx}]`
    if (!isPlainObject(entry)) throw new Error(`Invalid ${itemLabel}: expected object`)
    checkAllowedKeys(entry, TASK_KEYS, itemLabel)
    const id = assertNonEmptyString(entry.id, `${itemLabel}.id`)
    if (!ID_RE.test(id)) throw new Error(`Invalid ${itemLabel}.id "${id}": must match ${ID_RE}`)
    if (seenTaskIds.has(id)) throw new Error(`Duplicate task id: ${id}`)
    seenTaskIds.add(id)
    const sessionId = assertNonEmptyString(entry.sessionId, `${itemLabel}.sessionId`)
    const hasAt = entry.at !== undefined
    const hasTurn = entry.turn !== undefined
    if (hasAt === hasTurn) throw new Error(`${itemLabel} must specify exactly one of "at" or "turn"`)
    const at = hasAt ? assertNonNegativeInt(entry.at, `${itemLabel}.at`) : undefined
    const turn = hasTurn ? assertPositiveInt(entry.turn, `${itemLabel}.turn`) : undefined
    const spec = resolveMaybeRelative(entry.spec, baseDir)
    const store = entry.store !== undefined ? resolveMaybeRelative(entry.store, baseDir) : undefined
    const maxSteps = entry.maxSteps !== undefined ? assertPositiveInt(entry.maxSteps, `${itemLabel}.maxSteps`) : undefined
    const maxTreeSteps = entry.maxTreeSteps !== undefined ? assertPositiveInt(entry.maxTreeSteps, `${itemLabel}.maxTreeSteps`) : undefined
    if (entry.account !== undefined && typeof entry.account !== 'boolean')
      throw new Error(`Invalid ${itemLabel}.account: expected boolean`)
    const targetMode = entry.targetMode !== undefined ? assertEnum(entry.targetMode, TARGET_MODES, `${itemLabel}.targetMode`) : 'root'
    return {
      id,
      sessionId,
      ...(at !== undefined && { at }),
      ...(turn !== undefined && { turn }),
      ...(store !== undefined && { store }),
      spec,
      ...(maxSteps !== undefined && { maxSteps }),
      ...(maxTreeSteps !== undefined && { maxTreeSteps }),
      ...(entry.account !== undefined && { account: entry.account }),
      targetMode
    }
  })
}

function validateAdmission(rawAdmission, label = 'admission') {
  const admission = { mode: 'improve_or_maintain', requireAggregatePass: false }
  if (rawAdmission === undefined) return admission
  if (!isPlainObject(rawAdmission)) throw new Error(`Invalid ${label}: expected object`)
  checkAllowedKeys(rawAdmission, ADMISSION_KEYS, label)
  admission.mode = rawAdmission.mode !== undefined
    ? assertEnum(rawAdmission.mode, ADMISSION_MODES, `${label}.mode`)
    : 'improve_or_maintain'
  admission.requireAggregatePass = rawAdmission.requireAggregatePass ?? false
  if (typeof admission.requireAggregatePass !== 'boolean')
    throw new Error(`Invalid ${label}.requireAggregatePass: expected boolean`)
  for (const field of ['minPassRate', 'minStrictPassRate', 'maxRegressionRate', 'maxStrictRegressionRate', 'maxInconclusiveRate', 'maxSeedPassRateDrop']) {
    if (rawAdmission[field] !== undefined) {
      const v = rawAdmission[field]
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1)
        throw new Error(`Invalid ${label}.${field}: expected finite number between 0 and 1`)
      admission[field] = v
    }
  }
  for (const field of ['maxTreeSteps', 'maxSeedTreeStepsRatio', 'maxSeedTreeOutputTokensRatio']) {
    if (rawAdmission[field] !== undefined) {
      const v = rawAdmission[field]
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0)
        throw new Error(`Invalid ${label}.${field}: expected positive finite number`)
      admission[field] = v
    }
  }
  if (rawAdmission.maxTreeOutputTokens !== undefined) {
    if (typeof rawAdmission.maxTreeOutputTokens !== 'number' || !Number.isFinite(rawAdmission.maxTreeOutputTokens) || rawAdmission.maxTreeOutputTokens < 0)
      throw new Error(`Invalid ${label}.maxTreeOutputTokens: expected non-negative finite number`)
    admission.maxTreeOutputTokens = rawAdmission.maxTreeOutputTokens
  }
  for (const field of ['maxRegressions', 'maxEvalErrors']) {
    if (rawAdmission[field] !== undefined) {
      admission[field] = assertNonNegativeInt(rawAdmission[field], `${label}.${field}`)
    }
  }
  for (const field of ['requireCompletePairs', 'allowZeroPass']) {
    if (rawAdmission[field] !== undefined) {
      if (typeof rawAdmission[field] !== 'boolean')
        throw new Error(`Invalid ${label}.${field}: expected boolean`)
      admission[field] = rawAdmission[field]
    }
  }
  return admission
}

function validateMutation(rawMutation, { baseDir }) {
  if (!isPlainObject(rawMutation)) throw new Error('Invalid mutation: expected object')
  checkAllowedKeys(rawMutation, MUTATION_KEYS, 'mutation')
  if (rawMutation.allowFields !== undefined && rawMutation.frozenFields !== undefined) {
    throw new Error('Invalid mutation: cannot specify both allowFields and frozenFields')
  }
  const out = { freezeEvalSpecs: rawMutation.freezeEvalSpecs ?? true }
  if (typeof out.freezeEvalSpecs !== 'boolean') {
    throw new Error('Invalid mutation.freezeEvalSpecs: expected boolean')
  }
  if (rawMutation.allowFields !== undefined) {
    if (!Array.isArray(rawMutation.allowFields) || rawMutation.allowFields.length === 0)
      throw new Error('Invalid mutation.allowFields: expected non-empty array')
    out.allowFields = [...new Set(rawMutation.allowFields.map((f, i) => assertEnum(f, VARIANT_FIELDS, `mutation.allowFields[${i}]`)))]
  }
  if (rawMutation.frozenFields !== undefined) {
    if (!Array.isArray(rawMutation.frozenFields) || rawMutation.frozenFields.length === 0)
      throw new Error('Invalid mutation.frozenFields: expected non-empty array')
    out.frozenFields = [...new Set(rawMutation.frozenFields.map((f, i) => assertEnum(f, VARIANT_FIELDS, `mutation.frozenFields[${i}]`)))]
  }
  for (const field of ['maxChangedFiles', 'maxChangedLines', 'maxChangedChars', 'maxTotalChars', 'maxTotalLines', 'maxSystemChars']) {
    if (rawMutation[field] !== undefined) {
      out[field] = assertNonNegativeInt(rawMutation[field], `mutation.${field}`)
    }
  }
  for (const field of ['includeFiles', 'extraFrozenFiles']) {
    if (rawMutation[field] !== undefined) {
      if (!Array.isArray(rawMutation[field])) throw new Error(`Invalid mutation.${field}: expected array of paths`)
      out[field] = rawMutation[field].map((p, i) => resolveMaybeRelative(p, baseDir))
    }
  }
  return out
}

function taskSessionKey(task, project) {
  const storeKey = task.store
    ? (process.platform === 'win32' ? resolve(task.store).toLowerCase() : resolve(task.store))
    : ''
  return JSON.stringify([project ?? '', storeKey, task.sessionId])
}

function taskPointKind(task) {
  return task.at !== undefined ? 'at' : 'turn'
}

function recordPointKind(map, key, kind) {
  let set = map.get(key)
  if (!set) {
    set = new Set()
    map.set(key, set)
  }
  set.add(kind)
}

function taskIdentityKey(task, project) {
  const point = task.at !== undefined ? `at:${task.at}` : `turn:${task.turn}`
  return JSON.stringify([taskSessionKey(task, project), point])
}

function validateValidation(rawValidation, { tasks, repeats, baseDir, project }) {
  if (!isPlainObject(rawValidation)) throw new Error('Invalid validation: expected object')
  checkAllowedKeys(rawValidation, VALIDATION_KEYS, 'validation')
  const valTasks = validateTasks(rawValidation.tasks, { baseDir, label: 'validation.tasks' })
  const mainIds = new Set(tasks.map(t => t.id))
  const mainIdentities = new Set(tasks.map(t => taskIdentityKey(t, project)))
  const mainPointKinds = new Map()
  for (const t of tasks) recordPointKind(mainPointKinds, taskSessionKey(t, project), taskPointKind(t))
  for (const t of valTasks) {
    if (mainIds.has(t.id)) {
      throw new Error(`Invalid validation.tasks: task id "${t.id}" overlaps with campaign tasks`)
    }
    if (mainIdentities.has(taskIdentityKey(t, project))) {
      throw new Error(`Invalid validation.tasks: task "${t.id}" duplicates a campaign task identity (project/store/sessionId/at|turn)`)
    }
    const existingKinds = mainPointKinds.get(taskSessionKey(t, project))
    if (existingKinds && [...existingKinds].some(k => k !== taskPointKind(t))) {
      throw new Error(`Invalid validation.tasks: task "${t.id}" mixes "at" and "turn" checkpoints on the same session as a campaign task (sessionId="${t.sessionId}"); use matching checkpoint styles or distinct sessions`)
    }
  }
  const valRepeats = rawValidation.repeats !== undefined
    ? assertPositiveInt(rawValidation.repeats, 'validation.repeats', { min: 1, max: 20 })
    : repeats
  const baselineMode = rawValidation.baselineMode !== undefined
    ? assertEnum(rawValidation.baselineMode, BASELINE_MODES, 'validation.baselineMode')
    : 'seed'
  const admission = validateAdmission(rawValidation.admission, 'validation.admission')
  if (baselineMode !== 'seed') {
    for (const k of ['maxSeedPassRateDrop', 'maxSeedTreeStepsRatio', 'maxSeedTreeOutputTokensRatio']) {
      if (admission[k] !== undefined) {
        throw new Error(`Invalid validation.admission.${k}: requires validation.baselineMode "seed"`)
      }
    }
  }
  const aggregateConfig = validateAggregateConfigField(rawValidation.aggregateConfig, baseDir, 'validation.aggregateConfig')
  if (rawValidation.requireProjectScope !== undefined && typeof rawValidation.requireProjectScope !== 'boolean') {
    throw new Error('Invalid validation.requireProjectScope: expected boolean')
  }
  if (rawValidation.requireProjectScope === true && (typeof project !== 'string' || !project.trim())) {
    throw new Error('Invalid validation.requireProjectScope: requires an explicit top-level "project" ID for cross-campaign quota protection')
  }
  return {
    tasks: valTasks,
    repeats: valRepeats,
    baselineMode,
    admission,
    aggregateConfig,
    ...(rawValidation.requireProjectScope !== undefined && { requireProjectScope: rawValidation.requireProjectScope })
  }
}

export function validateHoldout(rawHoldout, { baseDir = process.cwd(), campaignTasks = [], validationTasks = [], project } = {}) {
  let obj = rawHoldout
  let effectiveBase = baseDir
  if (typeof rawHoldout === 'string') {
    const parsed = parseConfigInput(resolveMaybeRelative(rawHoldout, baseDir))
    obj = parsed.raw
    effectiveBase = parsed.baseDir
  }
  if (!isPlainObject(obj)) throw new Error('Invalid holdout: expected file path or object')
  checkAllowedKeys(obj, HOLDOUT_KEYS, 'holdout')
  if (obj.version !== undefined && obj.version !== 1) {
    throw new Error('Holdout config version must be 1')
  }
  const holdoutProject = obj.project !== undefined ? validateProjectName(obj.project) : project
  const holdoutTasks = validateTasks(obj.tasks, { baseDir: effectiveBase, label: 'holdout.tasks' })
  const reservedTasks = [...campaignTasks, ...validationTasks]
  const reservedIds = new Set(reservedTasks.map(t => t.id))
  const reservedIdentities = new Set(reservedTasks.map(t => taskIdentityKey(t, project)))
  const reservedPointKinds = new Map()
  for (const t of reservedTasks) recordPointKind(reservedPointKinds, taskSessionKey(t, project), taskPointKind(t))
  for (const t of holdoutTasks) {
    if (reservedIds.has(t.id)) {
      throw new Error(`Invalid holdout.tasks: task id "${t.id}" overlaps with campaign/validation tasks`)
    }
    if (reservedIdentities.has(taskIdentityKey(t, holdoutProject))) {
      throw new Error(`Invalid holdout.tasks: task "${t.id}" duplicates a campaign/validation task identity (project/store/sessionId/at|turn)`)
    }
    const existingKinds = reservedPointKinds.get(taskSessionKey(t, holdoutProject))
    if (existingKinds && [...existingKinds].some(k => k !== taskPointKind(t))) {
      throw new Error(`Invalid holdout.tasks: task "${t.id}" mixes "at" and "turn" checkpoints on the same session as a campaign/validation task (sessionId="${t.sessionId}"); use matching checkpoint styles or distinct sessions`)
    }
  }
  const holdoutRepeats = obj.repeats !== undefined
    ? assertPositiveInt(obj.repeats, 'holdout.repeats', { min: 1, max: 20 })
    : 1
  const admission = validateAdmission(obj.admission, 'holdout.admission')
  const aggregateConfig = validateAggregateConfigField(obj.aggregateConfig, effectiveBase, 'holdout.aggregateConfig')
  return {
    ...(holdoutProject !== undefined && { project: holdoutProject }),
    tasks: holdoutTasks,
    repeats: holdoutRepeats,
    admission,
    aggregateConfig
  }
}

export function loadHoldoutConfig(input, opts = {}) {
  return validateHoldout(input, opts)
}

function validateAggregateConfigField(rawAgg, baseDir, label = 'aggregateConfig') {
  if (rawAgg === undefined || rawAgg === null) return null
  if (typeof rawAgg === 'string') return resolveMaybeRelative(rawAgg, baseDir)
  if (isPlainObject(rawAgg)) return rawAgg
  throw new Error(`Invalid ${label}: expected path string or object`)
}

function validatePreflight(rawPreflight, { baseDir }) {
  if (!isPlainObject(rawPreflight)) throw new Error('Invalid preflight: expected object')
  checkAllowedKeys(rawPreflight, PREFLIGHT_KEYS, 'preflight')
  const failFast = rawPreflight.failFast ?? true
  if (typeof failFast !== 'boolean') throw new Error('Invalid preflight.failFast: expected boolean')
  if (!Array.isArray(rawPreflight.checks) || rawPreflight.checks.length === 0)
    throw new Error('Invalid preflight.checks: expected non-empty array')
  if (rawPreflight.checks.length > 32)
    throw new Error('Invalid preflight.checks: cannot exceed 32 checks')

  const seenNames = new Set()
  const checks = rawPreflight.checks.map((entry, idx) => {
    const label = `preflight.checks[${idx}]`
    if (!isPlainObject(entry)) throw new Error(`Invalid ${label}: expected object`)
    checkAllowedKeys(entry, PREFLIGHT_CHECK_KEYS, label)
    const name = assertNonEmptyString(entry.name, `${label}.name`)
    if (!ID_RE.test(name)) throw new Error(`Invalid ${label}.name "${name}": must match ${ID_RE}`)
    if (seenNames.has(name)) throw new Error(`Duplicate preflight check name: ${name}`)
    seenNames.add(name)

    const cwd = entry.cwd !== undefined ? resolveMaybeRelative(entry.cwd, baseDir) : resolve(baseDir)
    const rawCmd = validateCommand(entry.command, `${label}.command`)
    const command = Array.isArray(rawCmd) && /[\\/]/.test(rawCmd[0]) && !isAbsolute(rawCmd[0])
      ? [resolve(cwd, rawCmd[0]), ...rawCmd.slice(1)]
      : rawCmd
    const timeoutMs = entry.timeoutMs !== undefined
      ? assertPositiveInt(entry.timeoutMs, `${label}.timeoutMs`, { min: 1, max: 3600000 })
      : 60000
    const env = validateEnvMap(entry.env, `${label}.env`)
    const when = entry.when !== undefined
      ? assertEnum(entry.when, PREFLIGHT_WHEN, `${label}.when`)
      : 'always'
    const format = entry.format !== undefined
      ? assertEnum(entry.format, PREFLIGHT_FORMATS, `${label}.format`)
      : 'exit_code'
    return {
      name,
      command,
      cwd,
      timeoutMs,
      ...(env && { env }),
      when,
      format
    }
  })

  return { failFast, checks }
}

function validateCanary(rawCanary, { tasks, repeats, baseDir }) {
  if (!isPlainObject(rawCanary)) throw new Error('Invalid canary: expected object')
  checkAllowedKeys(rawCanary, CANARY_KEYS, 'canary')
  const taskIdSet = new Set(tasks.map(t => t.id))

  let canaryTasks
  if (rawCanary.tasks !== undefined) {
    if (!Array.isArray(rawCanary.tasks) || rawCanary.tasks.length === 0)
      throw new Error('Invalid canary.tasks: expected non-empty array of task IDs')
    const seen = new Set()
    canaryTasks = rawCanary.tasks.map((id, idx) => {
      assertNonEmptyString(id, `canary.tasks[${idx}]`)
      if (!taskIdSet.has(id)) throw new Error(`Invalid canary.tasks[${idx}]: unknown task id "${id}"`)
      if (seen.has(id)) throw new Error(`Duplicate canary task id: ${id}`)
      seen.add(id)
      return id
    })
  } else {
    canaryTasks = tasks.map(t => t.id)
  }

  const canaryRepeats = rawCanary.repeats !== undefined
    ? assertPositiveInt(rawCanary.repeats, 'canary.repeats', { min: 1, max: 20 })
    : 1
  if (canaryRepeats > repeats) {
    throw new Error(`Invalid canary.repeats (${canaryRepeats}): cannot exceed campaign repeats (${repeats})`)
  }
  if (canaryTasks.length === tasks.length && canaryRepeats === repeats) {
    throw new Error('Invalid canary: must select fewer tasks than campaign tasks or fewer repeats than campaign repeats')
  }

  const admission = validateAdmission(rawCanary.admission, 'canary.admission')
  for (const k of ['maxSeedPassRateDrop', 'maxSeedTreeStepsRatio', 'maxSeedTreeOutputTokensRatio']) {
    if (admission[k] !== undefined) {
      throw new Error(`Invalid canary.admission.${k}: seed drift guards are not supported in partial canary screening`)
    }
  }
  const aggregateConfig = validateAggregateConfigField(rawCanary.aggregateConfig, baseDir, 'canary.aggregateConfig')

  return {
    tasks: canaryTasks,
    repeats: canaryRepeats,
    admission,
    aggregateConfig
  }
}

export function maxReplayCallsPerCandidate(config) {
  const fullCalls = config.tasks.length
  const canaryExtra = config.canary && config.canary.repeats < config.repeats
    ? config.canary.tasks.length
    : 0
  const validationCalls = config.validation ? config.validation.tasks.length : 0
  return fullCalls + canaryExtra + validationCalls
}

export function loadCampaignConfig(input, opts = {}) {
  const { raw, configPath, baseDir } = parseConfigInput(input)
  return validateCampaignConfig(raw, { ...opts, configPath, baseDir })
}

function normalizeModelToken(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

export function extractObservedModelInfo(replayArm, evalArm = null) {
  const provider = isPlainObject(replayArm?.model) ? normalizeModelToken(replayArm.model.provider) : null
  const model = (isPlainObject(replayArm?.model) ? normalizeModelToken(replayArm.model.model) : null)
    ?? normalizeModelToken(replayArm?.model)
    ?? normalizeModelToken(evalArm?.resultModel)
  const reasoningEffort = isPlainObject(replayArm?.model) ? normalizeModelToken(replayArm.model.reasoningEffort) : null
  return { provider, model, reasoningEffort }
}

export function evaluateArmModelConsistency({
  requestedProvider = null,
  requestedModel = null,
  requestedReasoningEffort = null,
  observedProvider = null,
  observedModel = null,
  observedReasoningEffort = null
} = {}) {
  const reqProv = normalizeModelToken(requestedProvider)
  const reqModel = normalizeModelToken(requestedModel)
  const reqEff = normalizeModelToken(requestedReasoningEffort)
  const obsProv = normalizeModelToken(observedProvider)
  const obsModel = normalizeModelToken(observedModel)
  const obsEff = normalizeModelToken(observedReasoningEffort)

  if (!obsProv && !obsModel && !obsEff) {
    return { status: 'unobserved', violations: [] }
  }

  const violations = []
  if (reqModel !== null && obsModel !== null && reqModel !== obsModel) {
    violations.push({ field: 'model', requested: reqModel, observed: obsModel })
  }
  if (reqProv !== null && obsProv !== null && reqProv !== obsProv) {
    violations.push({ field: 'provider', requested: reqProv, observed: obsProv })
  }
  if (reqEff !== null && obsEff !== null && reqEff !== obsEff) {
    violations.push({ field: 'reasoningEffort', requested: reqEff, observed: obsEff })
  }

  if (violations.length > 0) {
    return { status: 'mismatch', violations }
  }
  if (reqModel !== null && obsModel === null) {
    return { status: 'unobserved', violations: [] }
  }
  return { status: 'matched', violations: [] }
}

export function evaluateBatchModelConsistency({ arms = [], canonicalModelLock = null, isCalibration = false } = {}) {
  const canonModel = normalizeModelToken(canonicalModelLock?.model)
  const canonProv = normalizeModelToken(canonicalModelLock?.provider)
  const armStatuses = new Array(arms.length)
  const violations = []
  let anyObserved = false
  let crossArmModelDrift = false

  const observedModelsByRole = isCalibration
    ? { calibration: new Set() }
    : { baseline: new Set(), candidate: new Set() }
  const observedProvidersByRole = isCalibration
    ? { calibration: new Set() }
    : { baseline: new Set(), candidate: new Set() }

  const normArms = arms.map((arm, idx) => {
    const reqProv = normalizeModelToken(arm?.requestedProvider)
    const reqModel = normalizeModelToken(arm?.requestedModel)
    const reqEff = normalizeModelToken(arm?.requestedReasoningEffort)
    const obsProv = normalizeModelToken(arm?.observedProvider)
    const obsModel = normalizeModelToken(arm?.observedModel)
    const obsEff = normalizeModelToken(arm?.observedReasoningEffort)
    if (obsProv || obsModel || obsEff) anyObserved = true

    const roleKey = isCalibration ? 'calibration' : (arm?.armRole === 'baseline' ? 'baseline' : 'candidate')
    if (obsModel) observedModelsByRole[roleKey].add(obsModel)
    if (obsProv) observedProvidersByRole[roleKey].add(obsProv)

    const res = evaluateArmModelConsistency({
      requestedProvider: reqProv,
      requestedModel: reqModel,
      requestedReasoningEffort: reqEff,
      observedProvider: obsProv,
      observedModel: obsModel,
      observedReasoningEffort: obsEff
    })
    armStatuses[idx] = res.status
    for (const v of res.violations) {
      violations.push({
        type: 'arm_mismatch',
        armRole: arm?.armRole ?? roleKey,
        taskId: arm?.taskId ?? null,
        repeat: arm?.repeat ?? 1,
        ...v
      })
    }

    if (canonModel !== null && (reqModel === null || reqModel === canonModel) && obsModel !== null && obsModel !== canonModel) {
      armStatuses[idx] = 'mismatch'
      violations.push({
        type: 'canonical_lock_mismatch',
        armRole: arm?.armRole ?? roleKey,
        taskId: arm?.taskId ?? null,
        repeat: arm?.repeat ?? 1,
        field: 'model',
        requested: canonModel,
        observed: obsModel
      })
    }
    if (canonProv !== null && (reqProv === null || reqProv === canonProv) && obsProv !== null && obsProv !== canonProv) {
      armStatuses[idx] = 'mismatch'
      violations.push({
        type: 'canonical_lock_mismatch',
        armRole: arm?.armRole ?? roleKey,
        taskId: arm?.taskId ?? null,
        repeat: arm?.repeat ?? 1,
        field: 'provider',
        requested: canonProv,
        observed: obsProv
      })
    }

    return {
      idx,
      armRole: arm?.armRole ?? roleKey,
      taskId: arm?.taskId ?? null,
      repeat: arm?.repeat ?? 1,
      reqProv,
      reqModel,
      obsProv,
      obsModel
    }
  })

  for (const [roleKey, set] of Object.entries(observedModelsByRole)) {
    if (set.size > 1) {
      violations.push({
        type: 'intra_group_drift',
        armRole: roleKey,
        field: 'model',
        observed: [...set].sort()
      })
      for (const a of normArms) {
        if ((isCalibration ? 'calibration' : (a.armRole === 'baseline' ? 'baseline' : 'candidate')) === roleKey && a.obsModel) {
          armStatuses[a.idx] = 'mismatch'
        }
      }
    }
  }
  for (const [roleKey, set] of Object.entries(observedProvidersByRole)) {
    if (set.size > 1) {
      violations.push({
        type: 'intra_group_drift',
        armRole: roleKey,
        field: 'provider',
        observed: [...set].sort()
      })
      for (const a of normArms) {
        if ((isCalibration ? 'calibration' : (a.armRole === 'baseline' ? 'baseline' : 'candidate')) === roleKey && a.obsProv) {
          armStatuses[a.idx] = 'mismatch'
        }
      }
    }
  }

  if (!isCalibration) {
    const baseByPair = new Map()
    const baseByTask = new Map()
    for (const a of normArms) {
      if (a.armRole !== 'baseline') continue
      baseByPair.set(`${a.taskId ?? ''}::${a.repeat}`, a)
      if (!baseByTask.has(a.taskId ?? '')) baseByTask.set(a.taskId ?? '', a)
    }
    let checkedPairDrift = false
    for (const a of normArms) {
      if (a.armRole === 'baseline') continue
      const b = baseByPair.get(`${a.taskId ?? ''}::${a.repeat}`) ?? baseByTask.get(a.taskId ?? '') ?? null
      if (!b) continue
      if (b.obsModel && a.obsModel && b.obsModel !== a.obsModel) {
        crossArmModelDrift = true
        if (a.reqModel === b.reqModel) {
          checkedPairDrift = true
          armStatuses[a.idx] = 'mismatch'
          violations.push({
            type: 'undeclared_cross_arm_drift',
            taskId: a.taskId,
            repeat: a.repeat,
            field: 'model',
            baselineObserved: b.obsModel,
            candidateObserved: a.obsModel,
            baselineRequested: b.reqModel,
            candidateRequested: a.reqModel
          })
        }
      }
      if (b.obsProv && a.obsProv && b.obsProv !== a.obsProv) {
        crossArmModelDrift = true
        if (a.reqProv === b.reqProv) {
          checkedPairDrift = true
          armStatuses[a.idx] = 'mismatch'
          violations.push({
            type: 'undeclared_cross_arm_drift',
            taskId: a.taskId,
            repeat: a.repeat,
            field: 'provider',
            baselineObserved: b.obsProv,
            candidateObserved: a.obsProv,
            baselineRequested: b.reqProv,
            candidateRequested: a.reqProv
          })
        }
      }
    }
    const baseModels = [...observedModelsByRole.baseline].sort()
    const candModels = [...observedModelsByRole.candidate].sort()
    if (!checkedPairDrift && baseModels.length === 1 && candModels.length === 1 && baseModels[0] !== candModels[0]) {
      crossArmModelDrift = true
    }
    const baseProvs = [...observedProvidersByRole.baseline].sort()
    const candProvs = [...observedProvidersByRole.candidate].sort()
    if (!checkedPairDrift && baseProvs.length === 1 && candProvs.length === 1 && baseProvs[0] !== candProvs[0]) {
      crossArmModelDrift = true
    }
  }

  const observedModels = Object.fromEntries(
    Object.entries(observedModelsByRole).map(([k, s]) => [k, [...s].sort()])
  )
  const observedProviders = Object.fromEntries(
    Object.entries(observedProvidersByRole).map(([k, s]) => [k, [...s].sort()])
  )

  return {
    status: violations.length > 0 ? 'mismatch' : (anyObserved ? 'matched' : 'unobserved'),
    crossArmModelDrift,
    observedModels,
    observedProviders,
    violations,
    armStatuses
  }
}

