import { readJson } from './archive.mjs'
import { assertNonEmptyString } from './config.mjs'

export const DISCOVER_STRATEGIES = Object.freeze([
  'auto',
  'before_delegation',
  'task_start',
  'before_failure',
  'last_end'
])

function isReplayableRootCheckpoint(e) {
  return Boolean(
    e && e.hasSnapshot === true && (
      e.type === 'step/end' ||
      (e.type === 'step/start' && (e.turn ?? 1) === 1 && e.step === 1)
    )
  )
}

function minSeq(values) {
  let min = null
  for (const v of values) {
    if (!Number.isSafeInteger(v) || v < 0) continue
    if (min === null || v < min) min = v
  }
  return min
}

function latestCheckpointBefore(events, cutoffSeq) {
  if (cutoffSeq === null) return null
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (Number.isSafeInteger(ev?.seq) && ev.seq < cutoffSeq && isReplayableRootCheckpoint(ev)) {
      return ev
    }
  }
  return null
}

export function discoverTargets({ id, store, recordFile, strategy = 'auto' } = {}, tools) {
  if (!DISCOVER_STRATEGIES.includes(strategy)) {
    throw new Error(`Invalid strategy "${String(strategy)}": expected one of ${DISCOVER_STRATEGIES.join(', ')}`)
  }

  let sessionId = id
  let resolvedStore = store
  let recordCheckpoints = []
  let missingCheckpoints = []

  if (recordFile) {
    const rec = readJson(recordFile)
    if (!sessionId && typeof rec?.id === 'string') sessionId = rec.id
    if (!resolvedStore && typeof rec?.store === 'string') resolvedStore = rec.store
    if (Array.isArray(rec?.subagentCheckpoints)) {
      recordCheckpoints = rec.subagentCheckpoints.filter(c => c && typeof c === 'object')
    }
    if (Array.isArray(rec?.missingCheckpoints)) {
      missingCheckpoints = rec.missingCheckpoints.filter(c => c && typeof c === 'object')
    }
  }

  assertNonEmptyString(sessionId, 'session id')
  const inspectReq = {
    action: 'inspect',
    id: sessionId,
    tree: true,
    ...(resolvedStore && { store: resolvedStore })
  }
  const inspected = tools.runReplayJson(inspectReq)
  const effectiveStore = resolvedStore ?? inspected.store ?? null

  const cpById = new Map()
  for (const cp of recordCheckpoints) {
    if (typeof cp.id !== 'string') continue
    if (!cpById.has(cp.id)) cpById.set(cp.id, cp)
  }

  const events = Array.isArray(inspected.events) ? inspected.events : []
  const graph = inspected.graph ?? null
  const subagentsMeta = inspected.subagents ?? null
  const items = Array.isArray(subagentsMeta?.items) ? subagentsMeta.items : []
  const warnings = []

  const rootStart = events.find(e => e?.type === 'step/start' && (e?.turn ?? 1) === 1 && e?.step === 1 && e?.hasSnapshot === true) ?? null
  const rootLastEnd = [...events].reverse().find(e => e?.type === 'step/end' && e?.hasSnapshot === true) ?? null

  const delegationSeqs = []
  for (const ev of events) {
    if (ev?.type === 'subagent/catalog' || (ev?.type === 'tool/call' && (ev.tool === 'subagent' || ev.tool === 'subagent_fork'))) {
      delegationSeqs.push(ev.seq)
    }
  }
  if (Array.isArray(graph?.edges)) {
    for (const edge of graph.edges) {
      if (edge?.from === sessionId && Number.isSafeInteger(edge.parentSeq)) {
        delegationSeqs.push(edge.parentSeq)
      }
    }
  }
  const beforeDelegation = latestCheckpointBefore(events, minSeq(delegationSeqs))

  const failureSeqs = []
  for (const ev of events) {
    if ((ev?.type === 'tool/result' && ev.failed === true) || (ev?.type === 'turn/end' && ev.reason && ev.reason !== 'completed')) {
      failureSeqs.push(ev.seq)
    }
  }
  const beforeFailure = latestCheckpointBefore(events, minSeq(failureSeqs))

  const formatCandidate = ev => (ev ? {
    seq: ev.seq,
    type: ev.type,
    turn: ev.turn ?? null,
    step: ev.step ?? null,
    target: { sessionId, at: ev.seq, ...(effectiveStore && { store: effectiveStore }), targetMode: 'root' }
  } : null)

  const candidates = {
    task_start: formatCandidate(rootStart),
    before_delegation: formatCandidate(beforeDelegation),
    before_failure: formatCandidate(beforeFailure),
    last_end: formatCandidate(rootLastEnd)
  }

  let selectedStrategy = null
  let selectedCandidate = null
  if (strategy === 'auto') {
    if (candidates.before_delegation) {
      selectedStrategy = 'before_delegation'
      selectedCandidate = candidates.before_delegation
    } else if (candidates.task_start) {
      selectedStrategy = 'task_start'
      selectedCandidate = candidates.task_start
    } else if (candidates.last_end) {
      selectedStrategy = 'last_end'
      selectedCandidate = candidates.last_end
      warnings.push('No task_start or before_delegation snapshot found; falling back to last_end checkpoint.')
    }
  } else if (candidates[strategy]) {
    selectedStrategy = strategy
    selectedCandidate = candidates[strategy]
  } else {
    warnings.push(`No ${strategy} checkpoint found in session.`)
  }

  if (selectedStrategy === 'last_end' && rootLastEnd) {
    const hasCompletedTurnEnd = events.some(e => e?.seq > rootLastEnd.seq && e?.type === 'turn/end' && e?.reason === 'completed')
    const hasLaterStepStart = events.some(e => e?.seq > rootLastEnd.seq && e?.type === 'step/start')
    if (hasCompletedTurnEnd && !hasLaterStepStart) {
      warnings.push('Selected last_end checkpoint is at final completion and may inherit prior tool/subagent results instead of re-executing them.')
    }
  }

  if (subagentsMeta?.accountingComplete === false) {
    warnings.push('Subagent accounting is incomplete (missing logs, retries, or uncounted external children).')
  }
  if (subagentsMeta?.concurrentWriters === true) {
    warnings.push('Concurrent non-ancestor subagent writes detected; workspace attribution may overlap.')
  }
  for (const miss of missingCheckpoints) {
    warnings.push(`Missing checkpoint${miss.id ? ` for ${miss.id}` : ''} at seq ${miss.seq}: ${miss.error}`)
  }

  const subagents = items.map(item => {
    const checkpoint = cpById.get(item.id) ?? null
    const isExternal = item.mode === 'external' || item.hasLog === false
    const replayable = Boolean(!isExternal && checkpoint && Number.isInteger(checkpoint.seq))
    if (isExternal) {
      warnings.push(`Subagent ${item.id} is external or missing a local log; excluded from replay targets.`)
    } else if (!checkpoint && recordFile) {
      warnings.push(`Subagent ${item.id} has no captured step/start (step 1) checkpoint in recordFile.`)
    }
    return {
      id: item.id,
      parentId: item.parentId ?? sessionId,
      depth: item.depth ?? 1,
      name: item.name ?? null,
      provider: item.provider ?? null,
      mode: item.mode ?? null,
      status: item.status ?? 'unknown',
      hasLog: Boolean(item.hasLog),
      concurrentWriters: Boolean(item.concurrentWriters),
      startTree: item.startTree ?? null,
      endTree: item.endTree ?? null,
      checkpoint: checkpoint
        ? { seq: checkpoint.seq, turn: checkpoint.turn ?? 1, step: checkpoint.step ?? 1, commit: checkpoint.commit ?? null }
        : null,
      replayable,
      recommendedTarget: replayable
        ? { sessionId: item.id, at: checkpoint.seq, ...(effectiveStore && { store: effectiveStore }), targetMode: 'subagent' }
        : null
    }
  })

  return {
    root: {
      id: sessionId,
      store: effectiveStore,
      count: inspected.count ?? events.length,
      startCheckpoint: rootStart ? { seq: rootStart.seq, turn: rootStart.turn ?? 1, step: rootStart.step ?? 1 } : null,
      lastEndCheckpoint: rootLastEnd ? { seq: rootLastEnd.seq, turn: rootLastEnd.turn ?? null, step: rootLastEnd.step ?? null } : null,
      strategy,
      selectedStrategy,
      candidates,
      recommendedTarget: selectedCandidate ? selectedCandidate.target : null
    },
    subagents,
    summary: {
      subagentCount: subagents.length,
      replayableSubagents: subagents.filter(s => s.replayable).length,
      accountingComplete: subagentsMeta?.accountingComplete ?? null,
      concurrentWriters: Boolean(subagentsMeta?.concurrentWriters)
    },
    warnings,
    graph
  }
}
