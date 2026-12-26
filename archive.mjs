import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true })
  return dir
}

export function writeTextAtomic(filePath, content) {
  ensureDir(dirname(filePath))
  const tmp = `${filePath}.${randomUUID()}.tmp`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, filePath)
}

export function writeJsonAtomic(filePath, value) {
  writeTextAtomic(filePath, JSON.stringify(value, null, 2) + '\n')
}

export function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''))
}

export function appendArchiveEvent(archiveDir, event) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...event }) + '\n'
  ensureDir(archiveDir)
  appendFileSync(join(archiveDir, 'events.jsonl'), line, 'utf8')
}

export function saveArchiveState(archiveDir, state) {
  state.updatedAt = new Date().toISOString()
  writeJsonAtomic(join(archiveDir, 'state.json'), state)
}

export function loadArchive(archiveDir) {
  const dir = resolve(archiveDir)
  const statePath = join(dir, 'state.json')
  if (existsSync(statePath)) return { dir, state: readJson(statePath) }
  const publicStatePath = join(dir, 'public', 'state.json')
  if (existsSync(publicStatePath)) return { dir, state: readJson(publicStatePath) }
  throw new Error(`Archive state not found: ${statePath}`)
}

export function createArchive(archiveDir, { campaign, configHash, seedVariant, project, resume = false }) {
  const dir = resolve(archiveDir)
  const statePath = join(dir, 'state.json')
  if (resume && existsSync(statePath)) {
    const state = readJson(statePath)
    if (state.configHash !== configHash) {
      throw new Error(`Archive configHash mismatch on resume: expected ${state.configHash}, got ${configHash}`)
    }
    return { dir, state, resumed: true }
  }
  if (!resume && existsSync(statePath)) {
    throw new Error(`Archive already exists at ${dir}. Pass --resume or choose a fresh directory.`)
  }
  ensureDir(dir)
  ensureDir(join(dir, 'candidates'))
  ensureDir(join(dir, 'rounds'))
  const now = new Date().toISOString()
  const state = {
    schemaVersion: 1,
    producer: 'dsh-agent-rsi/orchestrator',
    campaign,
    ...(project !== undefined && { project }),
    configHash,
    status: 'running',
    stopReason: null,
    budgetExhaustedDimension: null,
    round: 0,
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    budgetUsed: {
      rounds: 0,
      candidates: 0,
      replayCalls: 0,
      consecutiveErrors: 0
    },
    bestCandidateId: 'seed',
    frontierIds: ['seed'],
    candidates: [
      {
        id: 'seed',
        name: 'seed',
        parentId: null,
        round: 0,
        hypothesis: 'Baseline seed configuration.',
        variant: seedVariant ?? {},
        status: 'seed',
        reason: 'initial seed',
        metrics: null,
        baselineId: null,
        reports: {},
        createdAt: now
      }
    ]
  }
  saveArchiveState(dir, state)
  appendArchiveEvent(dir, { event: 'campaign_started', campaign, ...(project !== undefined && { project }), configHash })
  return { dir, state, resumed: false }
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function treeMetric(res, treeKey, rootKey) {
  const s = res[treeKey]
  if (s === undefined) return finiteOrNull(res[rootKey]?.mean)
  if ((s?.missing ?? 0) > 0) return null
  return finiteOrNull(s?.mean)
}

export function extractCandidateMetrics(aggregateResult, groupName) {
  const group = aggregateResult?.groups?.[groupName]
  if (!group || typeof group !== 'object') return null
  const b = group.binary ?? {}
  const res = group.resources ?? {}
  const cmp = Array.isArray(aggregateResult?.comparisons)
    ? aggregateResult.comparisons.find(c => c.name === groupName) ?? null
    : null
  const reg = cmp?.regression ?? null
  const mcn = cmp?.mcnemar ?? null
  const totalRuns = finiteOrNull(b.total)
  const errorCount = finiteOrNull(b.error) ?? 0
  const inconclusiveCount = finiteOrNull(b.inconclusive) ?? 0
  const skippedCount = finiteOrNull(b.skipped) ?? 0
  const inconclusiveRate = totalRuns !== null && totalRuns > 0
    ? (inconclusiveCount + skippedCount) / totalRuns
    : null
  let regressionRate = null
  let strictRegressionRate = null
  let regressedCount = null
  let nonPassFromPassCount = null
  let fixedCount = null
  let completePairs = null
  if (reg && typeof reg === 'object') {
    regressionRate = finiteOrNull(reg.regressionRate)
    strictRegressionRate = finiteOrNull(reg.strictRegressionRate)
    regressedCount = finiteOrNull(reg.regressedCount)
    nonPassFromPassCount = finiteOrNull(reg.nonPassFromPassCount)
    fixedCount = finiteOrNull(reg.fixedCount)
    completePairs = typeof reg.completePairs === 'boolean' ? reg.completePairs : null
  } else if (mcn && typeof mcn === 'object') {
    const bp = finiteOrNull(mcn.bothPass)
    const c = finiteOrNull(mcn.c)
    const bFix = finiteOrNull(mcn.b)
    if (bp !== null && c !== null) {
      regressedCount = c
      nonPassFromPassCount = c
      regressionRate = (bp + c) > 0 ? c / (bp + c) : null
    }
    if (bFix !== null) fixedCount = bFix
  }
  const sb = group.singleBinary ?? null
  const tb = group.taskBinary ?? null
  const tm = group.taskMean ?? null
  return {
    taskCount: finiteOrNull(group.taskCount),
    repeatCount: finiteOrNull(group.repeatCount),
    totalRuns,
    passRuns: finiteOrNull(b.pass),
    failRuns: finiteOrNull(b.fail),
    errorCount,
    inconclusiveCount,
    skippedCount,
    inconclusiveRate,
    passRate: finiteOrNull(b.passRate),
    strictPassRate: finiteOrNull(b.strictPassRate),
    singlePassRate: finiteOrNull(sb?.passRate),
    flaky: typeof b.flaky === 'boolean' ? b.flaky : null,
    wilson95Low: finiteOrNull(b.wilson95?.low),
    wilson95High: finiteOrNull(b.wilson95?.high),
    taskPassRate: finiteOrNull(tb?.passRate),
    taskStrictPassRate: finiteOrNull(tb?.strictPassRate),
    taskWilson95Low: finiteOrNull(tb?.wilson95?.low),
    taskWilson95High: finiteOrNull(tb?.wilson95?.high),
    equalWeightedTaskPassRate: finiteOrNull(tm?.equalWeightedPassRate),
    equalWeightedTaskPassRateSe: finiteOrNull(tm?.passRateDispersion?.se),
    regressionRate,
    strictRegressionRate,
    regressedCount,
    nonPassFromPassCount,
    fixedCount,
    completePairs,
    score: finiteOrNull(group.scores?.['verdict.score']?.mean),
    steps: finiteOrNull(res['steps']?.mean),
    outputTokens: finiteOrNull(res['usage.outputTokens']?.mean),
    treeSteps: treeMetric(res, 'tree.steps', 'steps'),
    treeOutputTokens: treeMetric(res, 'tree.usage.outputTokens', 'usage.outputTokens'),
    subagentCount: finiteOrNull(res['subagents.count']?.mean)
  }
}

const DELTA_FIELDS = ['passRate', 'strictPassRate', 'score', 'treeSteps', 'treeOutputTokens']

export function computePairedDelta(candidateMetrics, baselineMetrics) {
  if (!candidateMetrics || typeof candidateMetrics !== 'object' || !baselineMetrics || typeof baselineMetrics !== 'object') {
    return null
  }
  const delta = {}
  for (const field of DELTA_FIELDS) {
    const cVal = finiteOrNull(candidateMetrics[field])
    const bVal = finiteOrNull(baselineMetrics[field])
    if (cVal === null || bVal === null) {
      delta[field] = null
    } else {
      const rounded = Number((cVal - bVal).toFixed(6))
      delta[field] = Object.is(rounded, -0) ? 0 : rounded
    }
  }
  return delta
}

function meanOrNull(values) {
  if (values.length === 0) return null
  const sum = values.reduce((acc, v) => acc + v, 0)
  return Number((sum / values.length).toFixed(6))
}

export function summarizeSeedBaselines(candidates) {
  const valid = (Array.isArray(candidates) ? candidates : []).filter(c =>
    c &&
    c.id !== 'seed' &&
    c.baselineId === 'seed' &&
    c.pairedBaselineMetrics &&
    typeof c.pairedBaselineMetrics === 'object' &&
    (finiteOrNull(c.pairedBaselineMetrics.errorCount) ?? 0) === 0
  )
  if (valid.length === 0) return null
  const passRates = valid.map(c => finiteOrNull(c.pairedBaselineMetrics.passRate)).filter(v => v !== null)
  const treeSteps = valid.map(c => finiteOrNull(c.pairedBaselineMetrics.treeSteps)).filter(v => v !== null)
  const treeOutputTokens = valid.map(c => finiteOrNull(c.pairedBaselineMetrics.treeOutputTokens)).filter(v => v !== null)
  return {
    count: valid.length,
    passRateMean: meanOrNull(passRates),
    passRateMin: passRates.length > 0 ? Math.min(...passRates) : null,
    passRateMax: passRates.length > 0 ? Math.max(...passRates) : null,
    treeStepsMean: meanOrNull(treeSteps),
    treeOutputTokensMean: meanOrNull(treeOutputTokens)
  }
}

const PARETO_DIMS = [
  { key: 'passRate', dir: 1 },
  { key: 'score', dir: 1 },
  { key: 'treeSteps', dir: -1 },
  { key: 'treeOutputTokens', dir: -1 }
]

export function compareParetoPair(a, b) {
  const am = a?.metrics
  const bm = b?.metrics
  if (!am || !bm) return 'incomparable'
  let aBetter = false
  let bBetter = false
  let hasUnknown = false
  let comparedDims = 0
  for (const dim of PARETO_DIMS) {
    const av = finiteOrNull(am[dim.key])
    const bv = finiteOrNull(bm[dim.key])
    if (av === null && bv === null) continue
    if (av === null || bv === null) {
      hasUnknown = true
      continue
    }
    comparedDims++
    const diff = (av - bv) * dim.dir
    if (diff > 0) aBetter = true
    else if (diff < 0) bBetter = true
  }
  if (aBetter && bBetter) return 'tradeoff'
  if (hasUnknown || comparedDims === 0) return 'incomparable'
  if (aBetter && !bBetter) return 'dominates'
  if (bBetter && !aBetter) return 'dominated'
  return 'equal'
}

function isCanonicalEligible(cand) {
  return (cand.status === 'seed' || cand.status === 'admitted') && cand.canonicalEligible !== false
}

export function computeParetoFrontier(candidates) {
  const eligible = candidates.filter(isCanonicalEligible)
  if (eligible.length === 0) return []
  const withMetrics = eligible.filter(c => c.metrics !== null)
  if (withMetrics.length === 0) return eligible.filter(c => c.status === 'seed').map(c => c.id)
  const frontier = []
  for (const cand of withMetrics) {
    const dominated = withMetrics.some(other => other.id !== cand.id && compareParetoPair(other, cand) === 'dominates')
    if (!dominated) frontier.push(cand.id)
  }
  return frontier
}

function rankScore(cand) {
  const m = cand.metrics
  if (!m) return [-1, -Infinity, -Infinity, -Infinity]
  return [
    finiteOrNull(m.passRate) ?? -1,
    finiteOrNull(m.score) ?? -Infinity,
    m.treeSteps !== null ? -m.treeSteps : -Infinity,
    m.treeOutputTokens !== null ? -m.treeOutputTokens : -Infinity
  ]
}

function compareByRankDesc(a, b) {
  const ra = rankScore(a)
  const rb = rankScore(b)
  for (let i = 0; i < ra.length; i++) {
    if (ra[i] !== rb[i]) return rb[i] - ra[i]
  }
  const ac = finiteOrNull(a.complexity?.totalChars)
  const bc = finiteOrNull(b.complexity?.totalChars)
  if (ac !== null && bc !== null && ac !== bc) return ac - bc
  const al = finiteOrNull(a.complexity?.totalLines)
  const bl = finiteOrNull(b.complexity?.totalLines)
  if (al !== null && bl !== null && al !== bl) return al - bl
  return a.id.localeCompare(b.id)
}

export function selectBestCandidate(candidates) {
  const eligible = candidates.filter(isCanonicalEligible)
  if (eligible.length === 0) return null
  const withMetrics = eligible.filter(c => c.metrics !== null)
  const pool = withMetrics.length > 0 ? withMetrics : eligible
  return [...pool].sort(compareByRankDesc)[0]
}

export function selectParent(candidates, policy, { round = 0 } = {}) {
  const eligible = candidates.filter(isCanonicalEligible)
  if (eligible.length === 0) throw new Error('No eligible parent candidates available')
  if (eligible.length === 1) return eligible[0]

  if (policy === 'best') {
    return selectBestCandidate(eligible)
  }
  if (policy === 'latest_admitted') {
    const admitted = eligible.filter(c => c.status === 'admitted')
    return admitted.length > 0 ? admitted.at(-1) : eligible[0]
  }
  if (policy === 'pareto') {
    const frontierIds = new Set(computeParetoFrontier(eligible))
    const frontier = eligible.filter(c => frontierIds.has(c.id)).sort((a, b) => a.id.localeCompare(b.id))
    const pool = frontier.length > 0 ? frontier : eligible
    return pool[round % pool.length]
  }
  if (policy === 'explore_ucb') {
    const childCounts = new Map(eligible.map(c => [c.id, 0]))
    for (const c of candidates) {
      const parents = Array.isArray(c.parentIds)
        ? c.parentIds
        : (c.parentId ? [c.parentId] : [])
      for (const pid of parents) {
        if (childCounts.has(pid)) childCounts.set(pid, childCounts.get(pid) + 1)
      }
    }
    const totalVisits = Math.max(1, [...childCounts.values()].reduce((s, n) => s + n, 0))
    const scored = eligible.map(c => {
      const visits = childCounts.get(c.id) ?? 0
      const exploit = finiteOrNull(c.metrics?.passRate) ?? finiteOrNull(c.metrics?.score) ?? 0.5
      const explore = Math.sqrt(2 * Math.log(totalVisits + 1) / (visits + 1))
      return { cand: c, ucb: exploit + explore }
    })
    scored.sort((a, b) => b.ucb - a.ucb || a.cand.id.localeCompare(b.cand.id))
    return scored[0].cand
  }
  throw new Error(`Unsupported selectionPolicy: ${String(policy)}`)
}

export function candidateDir(archiveDir, candidateId) {
  return join(archiveDir, 'candidates', candidateId)
}

export function taskDir(archiveDir, candidateId, taskId) {
  return join(candidateDir(archiveDir, candidateId), 'tasks', taskId)
}

export function canaryTaskDir(archiveDir, candidateId, taskId) {
  return join(candidateDir(archiveDir, candidateId), 'canary', 'tasks', taskId)
}

export function validationTaskDir(archiveDir, candidateId, taskId) {
  return join(candidateDir(archiveDir, candidateId), 'validation', 'tasks', taskId)
}

export function holdoutTaskDir(archiveDir, candidateId, taskId) {
  return join(archiveDir, 'holdout', candidateId, 'tasks', taskId)
}

export function taskWorktreesDir(archiveDir, candidateId, taskId) {
  const hash = createHash('sha256').update(JSON.stringify([candidateId, taskId])).digest('hex').slice(0, 12)
  return join(archiveDir, 'wt', hash)
}

export function canaryWorktreesDir(archiveDir, candidateId, taskId) {
  const hash = createHash('sha256').update(JSON.stringify([candidateId, 'canary', taskId])).digest('hex').slice(0, 12)
  return join(archiveDir, 'wt', hash)
}

export function stageWorktreesDir(archiveDir, stage, candidateId, taskId) {
  const hash = createHash('sha256').update(JSON.stringify([candidateId, stage, taskId])).digest('hex').slice(0, 12)
  return join(archiveDir, 'wt', hash)
}

function fmtCell(value) {
  if (value === null || value === undefined) return 'N/A'
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : value.toFixed(3).replace(/\.?0+$/, '')
  return String(value).replaceAll('|', '\\|').replace(/\r?\n|\r/g, ' ')
}

function fmtRate(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : 'N/A'
}

function fmtSignedPp(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'N/A'
  const pp = value * 100
  const sign = pp > 0 ? '+' : ''
  return `${sign}${pp.toFixed(1)}pp`
}

function isAnyPlatformAbsolute(p) {
  return typeof p === 'string' && (isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\') || p.startsWith('/'))
}

function isInsideDir(parentDir, childPath) {
  const rel = relative(resolve(parentDir), resolve(childPath))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function isSafePathSegment(seg) {
  return typeof seg === 'string' && seg.length > 0 && seg !== '.' && seg !== '..' && !seg.includes('/') && !seg.includes('\\')
}

function resolveHoldoutReportPath(archiveDir, holdout) {
  const dir = resolve(archiveDir)
  const canonicalAbs = isSafePathSegment(holdout?.candidateId)
    ? join(dir, 'holdout', holdout.candidateId, 'verification.json')
    : null
  const raw = typeof holdout?.reportPath === 'string' ? holdout.reportPath.trim() : ''

  if (!raw) {
    return canonicalAbs && existsSync(canonicalAbs) ? canonicalAbs : (holdout?.reportPath ?? null)
  }

  if (!isAnyPlatformAbsolute(raw)) {
    const candidateAbs = resolve(dir, raw.replaceAll('\\', '/'))
    if (isInsideDir(dir, candidateAbs)) {
      if (existsSync(candidateAbs) || !(canonicalAbs && existsSync(canonicalAbs))) {
        return candidateAbs
      }
      return canonicalAbs
    }
    return canonicalAbs ?? raw
  }

  if (isAbsolute(raw) && !(process.platform === 'win32' && raw.startsWith('/') && !raw.startsWith('//'))) {
    const resolvedRaw = resolve(raw)
    if (isInsideDir(dir, resolvedRaw) && existsSync(resolvedRaw)) {
      return resolvedRaw
    }
  }

  if (canonicalAbs && existsSync(canonicalAbs)) {
    return canonicalAbs
  }

  const normalized = raw.replaceAll('\\', '/')
  const marker = '/holdout/'
  const idx = normalized.lastIndexOf(marker)
  if (idx >= 0) {
    const suffix = normalized.slice(idx + 1)
    const rebased = resolve(dir, suffix)
    if (isInsideDir(dir, rebased) && existsSync(rebased)) {
      return rebased
    }
  }

  if (canonicalAbs && !(isAbsolute(raw) && isInsideDir(dir, resolve(raw)))) {
    return canonicalAbs
  }

  return raw
}

export function resolveHoldoutForArchive(archiveDir, holdout) {
  if (!holdout || typeof holdout !== 'object') return holdout
  return {
    ...holdout,
    reportPath: resolveHoldoutReportPath(archiveDir, holdout)
  }
}

function encodeMdLinkDest(dest) {
  return String(dest).replaceAll(' ', '%20').replaceAll('(', '%28').replaceAll(')', '%29')
}

function resolveArchiveReportTarget(rawPath, archiveDir) {
  const dir = resolve(archiveDir)
  const str = String(rawPath).trim()
  if (!isAnyPlatformAbsolute(str)) {
    const candidateAbs = resolve(dir, str.replaceAll('\\', '/'))
    if (isInsideDir(dir, candidateAbs)) return candidateAbs
  } else if (isAbsolute(str) && !(process.platform === 'win32' && str.startsWith('/') && !str.startsWith('//'))) {
    const resolvedRaw = resolve(str)
    if (isInsideDir(dir, resolvedRaw) && existsSync(resolvedRaw)) return resolvedRaw
  }
  const normalized = str.replaceAll('\\', '/')
  const idx = normalized.lastIndexOf('/candidates/')
  if (idx >= 0) {
    const rebased = resolve(dir, normalized.slice(idx + 1))
    if (isInsideDir(dir, rebased)) return rebased
  }
  return null
}

function formatReportLink(rawPath, archiveDir, outPath) {
  if (archiveDir && outPath) {
    const targetAbs = resolveArchiveReportTarget(rawPath, archiveDir)
    if (targetAbs) {
      const rel = relative(dirname(resolve(outPath)), targetAbs).replaceAll('\\', '/')
      return encodeMdLinkDest(rel)
    }
  }
  return encodeMdLinkDest(String(rawPath).replaceAll('\\', '/'))
}

export function renderArchiveSummaryMd(state, { archiveDir = null, outPath = null } = {}) {
  const frontierSet = new Set(state.frontierIds ?? [])
  const hasStages = state.candidates.some(c => c.stage !== undefined)
  const hasPairedDeltas = state.candidates.some(c => c.pairedDelta || c.pairedBaselineMetrics)
  const headerCols = [
    'Candidate',
    'Parent',
    'Round',
    'Status',
    ...(hasStages ? ['Stage'] : []),
    'Frontier',
    'Pass Rate',
    ...(hasPairedDeltas ? ['Paired Δ (vs Round Base)'] : []),
    'Score',
    'Tree Steps',
    'Tree Output Tok',
    'Subagents',
    'Reason'
  ]
  const lines = [
    `# RSI Campaign: ${state.campaign}`,
    '',
    '| Field | Value |',
    '| --- | --- |',
    ...(state.project ? [`| project | ${fmtCell(state.project)} |`] : []),
    `| status | ${fmtCell(state.status)} |`,
    `| stopReason | ${fmtCell(state.stopReason ?? '—')} |`,
    ...(state.stopReason === 'budget_exhausted' && state.budgetExhaustedDimension
      ? [`| budgetExhaustedDimension | ${fmtCell(state.budgetExhaustedDimension)} |`]
      : []),
    `| configHash | \`${fmtCell(state.configHash)}\` |`,
    `| bestCandidateId | ${fmtCell(state.bestCandidateId ?? '—')} |`,
    `| frontier | ${fmtCell((state.frontierIds ?? []).join(', ') || '—')} |`,
    `| budgetUsed | rounds=${state.budgetUsed?.rounds ?? 0}, candidates=${state.budgetUsed?.candidates ?? 0}, replayCalls=${state.budgetUsed?.replayCalls ?? 0} |`,
    '',
    '## Leaderboard',
    '',
    `| ${headerCols.join(' | ')} |`,
    `| ${headerCols.map(() => '---').join(' | ')} |`
  ]
  for (const c of state.candidates) {
    const m = c.metrics
    const pairedCell = hasPairedDeltas
      ? (() => {
          if (c.id === 'seed' || (!c.pairedDelta && !c.pairedBaselineMetrics)) return '—'
          const deltaStr = fmtSignedPp(c.pairedDelta?.passRate)
          const baseStr = fmtRate(c.pairedBaselineMetrics?.passRate)
          return `${deltaStr} (vs ${baseStr})`
        })()
      : null
    const row = [
      fmtCell(c.id),
      fmtCell(c.parentId ?? '—'),
      fmtCell(c.round),
      fmtCell(c.status),
      ...(hasStages ? [fmtCell(c.stage ?? '—')] : []),
      frontierSet.has(c.id) ? 'yes' : 'no',
      fmtRate(m?.passRate),
      ...(hasPairedDeltas ? [pairedCell] : []),
      fmtCell(m?.score),
      fmtCell(m?.treeSteps),
      fmtCell(m?.treeOutputTokens),
      fmtCell(m?.subagentCount),
      fmtCell(c.reason ?? '—')
    ]
    lines.push(`| ${row.join(' | ')} |`)
  }
  const seedBaselineSummary = summarizeSeedBaselines(state.candidates)
  if (seedBaselineSummary) {
    const seedCand = state.candidates.find(c => c.id === 'seed')
    const canonicalPass = fmtRate(seedCand?.metrics?.passRate)
    const rangeStr = seedBaselineSummary.passRateMin !== null && seedBaselineSummary.passRateMax !== null
      ? `${fmtRate(seedBaselineSummary.passRateMin)}–${fmtRate(seedBaselineSummary.passRateMax)}`
      : 'N/A'
    lines.push(
      '',
      `> Baseline note: leaderboard \`seed\` row shows the canonical first-valid baseline (${canonicalPass}); across ${seedBaselineSummary.count} paired seed round(s), pass rate averaged ${fmtRate(seedBaselineSummary.passRateMean)} (range ${rangeStr}), mean tree steps ${fmtCell(seedBaselineSummary.treeStepsMean)}, mean tree output tokens ${fmtCell(seedBaselineSummary.treeOutputTokensMean)}.`
    )
  }
  const bypassedCands = state.candidates.filter(c => c.admissionDecision?.nonBlockingEvalFailure)
  if (bypassedCands.length > 0) {
    const details = bypassedCands
      .map(c => `\`${fmtCell(c.id)}\` ([${(c.admissionDecision.bypassedEvalGates ?? []).join(', ')}])`)
      .join(', ')
    lines.push(
      '',
      `> Admission note: \`requireAggregatePass\` is \`false\` — required Eval gate(s) did not block admission for ${details}.`
    )
  }
  if (state.holdout && typeof state.holdout === 'object') {
    const h = state.holdout
    const hm = h.metrics ?? {}
    const attemptLabel = h.attemptNumber !== undefined
      ? `#${h.attemptNumber}${h.totalArchiveHoldoutAttempts ? `/${h.totalArchiveHoldoutAttempts}` : ''}`
      : '—'
    const eligLabel = h.verificationEligibility ?? 'unknown'
    lines.push(
      '',
      '## Holdout Verification',
      '',
      '| Candidate | Status | Attempt | Eligibility | Baseline | Pass Rate | Strict Rate | Regression | Reason |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      `| ${fmtCell(h.candidateId)} | ${fmtCell(h.status)} | ${fmtCell(attemptLabel)} | ${fmtCell(eligLabel)} | ${fmtCell(h.baselineId ?? 'seed (fresh)')} | ${fmtRate(hm.passRate)} | ${fmtRate(hm.strictPassRate)} | ${fmtRate(hm.regressionRate)} | ${fmtCell(h.reason ?? '—')} |`
    )
    if (h.firstAttempt?.unknownLegacyArchive) {
      lines.push(
        '',
        `> Holdout history note: archive predates attempt tracking; prior first-attempt outcome is **unknown** (legacy snapshot status: \`${fmtCell(h.firstAttempt.legacySnapshotStatus ?? 'unknown')}\`).`
      )
    } else if ((h.totalArchiveHoldoutAttempts ?? 0) > 1 && h.firstAttempt) {
      lines.push(
        '',
        `> Holdout history note: first recorded attempt was \`${fmtCell(h.firstAttempt.attemptId)}\` (\`${fmtCell(h.firstAttempt.candidateId)}\` → \`${fmtCell(h.firstAttempt.status)}\`); see \`${fmtCell(h.historyIndexPath ?? 'holdout/attempts/index.json')}\` for all ${h.totalArchiveHoldoutAttempts} attempt(s).`
      )
    }
    if (h.admissionDecision?.nonBlockingEvalFailure) {
      lines.push(
        '',
        `> Admission note: \`requireAggregatePass\` is \`false\` — required Eval gate(s) [${(h.admissionDecision.bypassedEvalGates ?? []).join(', ')}] did not block admission.`
      )
    }
  }
  if (state.roleCapabilities && typeof state.roleCapabilities === 'object') {
    const rc = state.roleCapabilities
    lines.push('', '## Runtime Capabilities & Isolation Gaps', '')
    lines.push('| Role | Workspace | Holdout | Session Store | Network Egress | Credentials | Accounting |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- |')
    for (const [role, doms] of Object.entries(rc.roles ?? {})) {
      lines.push(
        `| ${fmtCell(role)} | ${fmtCell(doms.workspace_isolation?.status ?? 'unverified')} | ${fmtCell(doms.holdout_isolation?.status ?? 'unverified')} | ${fmtCell(doms.session_store_isolation?.status ?? 'unverified')} | ${fmtCell(doms.network_egress_control?.status ?? 'unverified')} | ${fmtCell(doms.credential_isolation?.status ?? 'unverified')} | ${fmtCell(doms.accounting_completeness?.status ?? 'unverified')} |`
      )
    }
    if (Array.isArray(rc.unverifiedGaps) && rc.unverifiedGaps.length > 0) {
      lines.push('', '**Unverified / Best-Effort Gaps:**', '')
      for (const g of rc.unverifiedGaps) {
        lines.push(`- \`${fmtCell(g.domain)}\` (\`${fmtCell(g.status)}\`, roles: ${(g.affectedRoles ?? []).map(r => `\`${fmtCell(r)}\``).join(', ')}): ${fmtCell(g.reason)}`)
      }
    }
    if (rc.digest) {
      lines.push('', `Capabilities digest: \`${fmtCell(rc.digest)}\``)
    }
  }
  const withReports = state.candidates.filter(c => c.reports && Object.keys(c.reports).length > 0)
  if (withReports.length > 0) {
    lines.push('', '## Reports', '')
    for (const c of withReports) {
      const links = Object.entries(c.reports).map(([k, p]) => `[${k}](${formatReportLink(p, archiveDir, outPath)})`).join(' · ')
      lines.push(`- **${c.id}**: ${links}`)
    }
  }
  lines.push('')
  return lines.join('\n')
}
