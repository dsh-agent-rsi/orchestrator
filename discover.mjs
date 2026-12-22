import { readJson } from './archive.mjs'
import { assertNonEmptyString } from './config.mjs'

export function discoverTargets({ id, store, recordFile } = {}, tools) {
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
  const rootStart = events.find(e => e?.type === 'step/start' && e?.step === 1 && e?.hasSnapshot === true) ?? null
  const rootLastEnd = [...events].reverse().find(e => e?.type === 'step/end' && e?.hasSnapshot === true) ?? null

  const graph = inspected.graph ?? null
  const subagentsMeta = inspected.subagents ?? null
  const items = Array.isArray(subagentsMeta?.items) ? subagentsMeta.items : []
  const warnings = []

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
      recommendedTarget: rootLastEnd
        ? { sessionId, at: rootLastEnd.seq, ...(effectiveStore && { store: effectiveStore }), targetMode: 'root' }
        : (rootStart ? { sessionId, at: rootStart.seq, ...(effectiveStore && { store: effectiveStore }), targetMode: 'root' } : null)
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
