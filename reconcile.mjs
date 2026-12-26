import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const RESERVATION_DISPATCH_STATES = Object.freeze([
  'reserved',
  'dispatched',
  'receipt_recorded',
  'settled',
  'released_unstarted',
  'pending_reconciliation',
  'reconciled_unknown_usage'
])

export const RECONCILE_RESOLUTIONS = Object.freeze([
  'auto',
  'release_unstarted',
  'accept_unknown',
  'replay_receipt'
])

const SAFE_ATTEMPT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,160}$/

function writeJsonAtomicPrivate(targetPath, data) {
  mkdirSync(dirname(targetPath), { recursive: true })
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  renameSync(tmpPath, targetPath)
  if (process.platform !== 'win32') {
    try { chmodSync(targetPath, 0o600) } catch { /* ignore */ }
  }
}

export function attemptReceiptPath(archiveDir, attemptId) {
  if (typeof attemptId !== 'string' || !SAFE_ATTEMPT_ID_RE.test(attemptId) || attemptId.includes('..')) {
    throw new Error(`Invalid attemptId for receipt path: ${String(attemptId)}`)
  }
  const safeName = attemptId.replaceAll(':', '_')
  return join(resolve(archiveDir), 'vault', 'receipts', `${safeName}.json`)
}

export function writeAttemptReceipt(archiveDir, attemptId, payload) {
  const path = attemptReceiptPath(archiveDir, attemptId)
  writeJsonAtomicPrivate(path, {
    schemaVersion: 1,
    attemptId,
    recordedAt: new Date().toISOString(),
    ...payload
  })
  return path
}

export function readAttemptReceipt(archiveDir, attemptId) {
  const path = attemptReceiptPath(archiveDir, attemptId)
  if (!existsSync(path)) return null
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function isReservationOwnerAlive(res, { currentHost = hostname(), killFn = process.kill.bind(process) } = {}) {
  if (!res || typeof res !== 'object') return false
  if (typeof res.ownerHost === 'string' && res.ownerHost && res.ownerHost !== currentHost) {
    // Cannot prove a reservation owned by another host is dead; hold conservatively.
    return true
  }
  const pid = res.ownerPid
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    killFn(pid, 0)
    return true
  } catch (err) {
    if (err?.code === 'EPERM') return true
    if (err?.code === 'ESRCH') return false
    return true
  }
}

function removeReservationById(ledger, reservationId) {
  if (Array.isArray(ledger.budget?.activeReservations)) {
    ledger.budget.activeReservations = ledger.budget.activeReservations.filter(r => r.id !== reservationId)
  }
  if (Array.isArray(ledger.verificationBudget?.activeReservations)) {
    ledger.verificationBudget.activeReservations = ledger.verificationBudget.activeReservations.filter(r => r.id !== reservationId)
  }
}

function isProjectionStale(archiveDir, expectedCommitSeq) {
  const dir = resolve(archiveDir)
  for (const rel of [['public', 'state.json'], ['state.json']]) {
    const p = join(dir, ...rel)
    if (!existsSync(p)) return true
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8'))
      if (parsed?.sourceCommitSeq !== expectedCommitSeq) return true
    } catch {
      return true
    }
  }
  if (expectedCommitSeq > 0 && !existsSync(join(dir, 'summary.md'))) {
    return true
  }
  return false
}

export function collectActiveReservations(ledger) {
  const byId = new Map()
  for (const r of ledger.budget?.activeReservations ?? []) {
    if (r?.id) byId.set(r.id, r)
  }
  for (const r of ledger.verificationBudget?.activeReservations ?? []) {
    if (r?.id && !byId.has(r.id)) byId.set(r.id, r)
  }
  return [...byId.values()]
}

export function reconcileLedgerState(archiveDir, ledger, {
  reservationId = null,
  resolution = 'auto',
  note = null,
  rebuildProjections = false,
  dryRun = false,
  settleReceipt = null,
  syncViews = null,
  appendEvent = null,
  ownerCheck = isReservationOwnerAlive
} = {}) {
  if (!RECONCILE_RESOLUTIONS.includes(resolution)) {
    throw new Error(`Invalid reconcile resolution "${String(resolution)}": expected one of ${RECONCILE_RESOLUTIONS.join(', ')}`)
  }
  const dir = resolve(archiveDir)
  if (!Number.isSafeInteger(ledger.commitSeq) || ledger.commitSeq < 0) ledger.commitSeq = 0
  if (!Array.isArray(ledger.settledAttemptIds)) ledger.settledAttemptIds = []
  if (!Array.isArray(ledger.reconciliationHistory)) ledger.reconciliationHistory = []

  const allActive = collectActiveReservations(ledger)
  const targets = reservationId
    ? allActive.filter(r => r.id === reservationId || r.attemptId === reservationId)
    : allActive

  if (reservationId && targets.length === 0) {
    throw new Error(`Active reservation "${reservationId}" not found in ledger.`)
  }

  const now = new Date().toISOString()
  const actions = []
  let ledgerMutated = false

  for (const res of targets) {
    const attemptId = res.attemptId ?? res.id
    const dispatchState = res.dispatchState ?? (res.dispatchedAt ? 'dispatched' : 'reserved')

    if (ownerCheck(res)) {
      actions.push({ reservationId: res.id, attemptId, action: 'skipped_live_owner', dispatchState, ownerPid: res.ownerPid ?? null })
      if (reservationId && resolution !== 'auto') {
        throw new Error(`Reservation "${res.id}" is still owned by live process ${res.ownerPid ?? 'remote'}.`)
      }
      continue
    }

    const alreadySettled = ledger.settledAttemptIds.includes(attemptId)
    if (alreadySettled) {
      actions.push({ reservationId: res.id, attemptId, action: 'deduped_already_settled', fromState: dispatchState, toState: 'settled' })
      if (!dryRun) {
        removeReservationById(ledger, res.id)
        const entry = {
          at: now,
          reservationId: res.id,
          attemptId,
          fromState: dispatchState,
          toState: 'settled',
          resolution: 'dedup_settled',
          note: note ?? 'Attempt already settled; removed dangling reservation.'
        }
        ledger.reconciliationHistory.push(entry)
        ledgerMutated = true
        if (appendEvent) appendEvent(dir, { event: 'reservation_deduped_settled', ...entry })
      }
      continue
    }

    const receipt = readAttemptReceipt(archiveDir, attemptId)
    if (receipt && (resolution === 'auto' || resolution === 'replay_receipt')) {
      actions.push({ reservationId: res.id, attemptId, action: 'replayed_receipt', fromState: dispatchState, toState: 'settled' })
      if (!dryRun) {
        if (typeof settleReceipt === 'function') {
          settleReceipt(ledger, res, receipt)
        }
        removeReservationById(ledger, res.id)
        if (!ledger.settledAttemptIds.includes(attemptId)) {
          ledger.settledAttemptIds.push(attemptId)
        }
        const entry = {
          at: now,
          reservationId: res.id,
          attemptId,
          fromState: dispatchState,
          toState: 'settled',
          resolution: 'replay_receipt',
          note: note ?? 'Replayed persisted attempt receipt idempotently.'
        }
        ledger.reconciliationHistory.push(entry)
        ledgerMutated = true
        if (appendEvent) appendEvent(dir, { event: 'reservation_replayed_receipt', ...entry })
      }
      continue
    }

    if (resolution === 'replay_receipt' && !receipt) {
      throw new Error(`No attempt receipt found for "${attemptId}".`)
    }

    if (resolution === 'release_unstarted') {
      if (dispatchState !== 'reserved' && dispatchState !== 'released_unstarted') {
        throw new Error(
          `Cannot release dispatched reservation "${res.id}" (state=${dispatchState}) as unstarted; use resolution "accept_unknown" or "replay_receipt".`
        )
      }
      actions.push({ reservationId: res.id, attemptId, action: 'released_unstarted', fromState: dispatchState, toState: 'released_unstarted' })
      if (!dryRun) {
        removeReservationById(ledger, res.id)
        const entry = {
          at: now,
          reservationId: res.id,
          attemptId,
          fromState: dispatchState,
          toState: 'released_unstarted',
          resolution: 'release_unstarted',
          note: note ?? 'Released unstarted reservation; validation quota untouched.',
          released: {
            replayCalls: res.replayCalls ?? 0,
            arms: res.arms ?? 0,
            tokens: res.tokens ?? 0,
            usd: res.usd ?? 0
          }
        }
        ledger.reconciliationHistory.push(entry)
        ledgerMutated = true
        if (appendEvent) appendEvent(dir, { event: 'reservation_released_unstarted', ...entry })
      }
      continue
    }

    if (resolution === 'auto' && dispatchState === 'reserved') {
      actions.push({ reservationId: res.id, attemptId, action: 'released_unstarted', fromState: dispatchState, toState: 'released_unstarted' })
      if (!dryRun) {
        removeReservationById(ledger, res.id)
        const entry = {
          at: now,
          reservationId: res.id,
          attemptId,
          fromState: dispatchState,
          toState: 'released_unstarted',
          resolution: 'auto_release_unstarted',
          note: note ?? 'Auto-released dead unstarted reservation on resume.',
          released: {
            replayCalls: res.replayCalls ?? 0,
            arms: res.arms ?? 0,
            tokens: res.tokens ?? 0,
            usd: res.usd ?? 0
          }
        }
        ledger.reconciliationHistory.push(entry)
        ledgerMutated = true
        if (appendEvent) appendEvent(dir, { event: 'reservation_released_unstarted', ...entry })
      }
      continue
    }

    if (resolution === 'auto') {
      const transitioned = dispatchState !== 'pending_reconciliation'
      actions.push({
        reservationId: res.id,
        attemptId,
        action: transitioned ? 'marked_pending_reconciliation' : 'kept_pending_reconciliation',
        fromState: dispatchState,
        toState: 'pending_reconciliation'
      })
      if (!dryRun && transitioned) {
        for (const arr of [ledger.budget?.activeReservations, ledger.verificationBudget?.activeReservations]) {
          if (!Array.isArray(arr)) continue
          for (const item of arr) {
            if (item?.id === res.id) {
              item.dispatchState = 'pending_reconciliation'
              item.pendingReconciliationAt = now
            }
          }
        }
        const entry = {
          at: now,
          reservationId: res.id,
          attemptId,
          fromState: dispatchState,
          toState: 'pending_reconciliation',
          resolution: 'auto_hold_unknown',
          note: note ?? 'Dead dispatched reservation held conservatively pending host reconciliation.'
        }
        ledger.reconciliationHistory.push(entry)
        ledgerMutated = true
        if (appendEvent) appendEvent(dir, { event: 'reservation_pending_reconciliation', ...entry })
      }
      continue
    }

    if (resolution === 'accept_unknown') {
      actions.push({
        reservationId: res.id,
        attemptId,
        action: 'reconciled_unknown_usage',
        fromState: dispatchState,
        toState: 'reconciled_unknown_usage'
      })
      if (!dryRun) {
        removeReservationById(ledger, res.id)
        const isAdditionalHoldout = res.kind === 'holdout' && res.mode === 'additional'
        if (isAdditionalHoldout) {
          if (ledger.verificationBudget) ledger.verificationBudget.accountingComplete = false
        } else {
          if (ledger.budget) ledger.budget.tokenAccountingComplete = false
          if (ledger.cost) {
            ledger.cost.accountingComplete = false
            if (!Array.isArray(ledger.cost.untrackedSources)) ledger.cost.untrackedSources = []
            if (!ledger.cost.untrackedSources.includes('reconciled_unknown_usage')) {
              ledger.cost.untrackedSources.push('reconciled_unknown_usage')
            }
          }
          if (res.kind === 'holdout' && ledger.verificationBudget) {
            ledger.verificationBudget.accountingComplete = false
          }
        }
        const entry = {
          at: now,
          reservationId: res.id,
          attemptId,
          fromState: dispatchState,
          toState: 'reconciled_unknown_usage',
          resolution: 'accept_unknown',
          note: note ?? 'Host accepted unknown usage; accounting marked incomplete.',
          released: {
            replayCalls: res.replayCalls ?? 0,
            arms: res.arms ?? 0,
            tokens: res.tokens ?? 0,
            usd: res.usd ?? 0
          }
        }
        ledger.reconciliationHistory.push(entry)
        ledgerMutated = true
        if (appendEvent) appendEvent(dir, { event: 'reservation_reconciled_unknown_usage', ...entry })
      }
    }
  }

  const staleBeforeSync = isProjectionStale(dir, ledger.commitSeq)
  const shouldSync = !dryRun && (ledgerMutated || rebuildProjections || staleBeforeSync)
  if (shouldSync && typeof syncViews === 'function') {
    syncViews(dir, ledger)
    if (appendEvent && (rebuildProjections || staleBeforeSync)) {
      appendEvent(dir, {
        event: 'projections_rebuilt',
        commitSeq: ledger.commitSeq,
        reason: rebuildProjections ? 'explicit' : 'stale_or_missing'
      })
    }
  }

  return {
    dryRun,
    resolution,
    ledgerMutated,
    projectionsRebuilt: shouldSync,
    staleDetected: staleBeforeSync,
    commitSeq: ledger.commitSeq,
    pendingReconciliationCount: collectActiveReservations(ledger).filter(r => r.dispatchState === 'pending_reconciliation').length,
    actions
  }
}
