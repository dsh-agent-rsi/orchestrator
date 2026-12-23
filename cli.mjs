#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadArchive, renderArchiveSummaryMd, writeTextAtomic } from './archive.mjs'
import { ACTIONS, assertNonEmptyString, loadCampaignConfig } from './config.mjs'
import { discoverProjectTargets, discoverTargets } from './discover.mjs'
import { verifyHoldout, runCampaign } from './loop.mjs'
import { createDefaultTools } from './tools.mjs'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))

const HELP = `dsh-orchestrator (dsh-rsi-orchestrator) ${pkg.version}
  validate --config <FILE>
  discover (--id <SESSION_ID> [--project <NAME>] | --record <RECORD.json> | --project <NAME>) [--store <DIR>] [--strategy auto|before_delegation|task_start|before_failure|last_end] [--replay-bin <BIN>] [--replay-timeout-ms N]
  run --config <FILE> --archive <DIR> [--resume] [--include-internal-errors] [--replay-bin <BIN>] [--eval-bin <BIN>] [--reader-bin <BIN>] [--replay-timeout-ms N] [--eval-timeout-ms N]
  verify --archive <DIR> --holdout <FILE> [--candidate <ID>] [--out <FILE>] [--replay-bin <BIN>] [--eval-bin <BIN>] [--replay-timeout-ms N] [--eval-timeout-ms N]
  status --archive <DIR> [--include-internal-errors]
  report --archive <DIR> [--out <FILE>]
  --json     Read one UTF-8 JSON request from stdin. See PROTOCOL.md.
  --version  Print version.
  --help     Print help.`

const ALLOWED_KEYS_BY_ACTION = {
  validate: new Set(['action', 'config']),
  discover: new Set(['action', 'id', 'record', 'project', 'store', 'strategy', 'replayBin', 'replayTimeoutMs']),
  run: new Set(['action', 'config', 'archive', 'resume', 'includeInternalErrors', 'replayBin', 'evalBin', 'readerBin', 'replayTimeoutMs', 'evalTimeoutMs']),
  verify: new Set(['action', 'archive', 'holdout', 'candidate', 'out', 'replayBin', 'evalBin', 'replayTimeoutMs', 'evalTimeoutMs']),
  status: new Set(['action', 'archive', 'includeInternalErrors']),
  report: new Set(['action', 'archive', 'out'])
}

function sanitizeCandidatesForCli(candidates, includeInternalErrors = false) {
  if (includeInternalErrors || !Array.isArray(candidates)) return candidates
  return candidates.map(c => {
    if (!c || typeof c !== 'object' || !('internalError' in c)) return c
    const { internalError: _internalError, ...rest } = c
    return rest
  })
}

function parsePositiveIntFlag(raw, flag) {
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`Invalid ${flag}: expected positive integer`)
  return n
}

function takeValue(args, flag) {
  const value = args.shift()
  if (value === undefined) throw new Error(`Missing value for ${flag}`)
  return value
}

export function parseArgs(args) {
  if (args.length === 1 && args[0] === '--json') {
    const raw = readFileSync(0, 'utf8').replace(/^\uFEFF/, '')
    try { return JSON.parse(raw) } catch { throw new Error('Expected one UTF-8 JSON object on stdin') }
  }
  const rest = [...args]
  const action = rest.shift()
  if (!action || action === '--help' || action === '-h') return { action: 'help' }
  if (action === '--version' || action === '-v') return { action: 'version' }
  if (!ACTIONS.includes(action)) throw new Error(`Unknown action: ${action}`)

  const req = { action }
  while (rest.length > 0) {
    const arg = rest.shift()
    switch (arg) {
      case '--config': req.config = takeValue(rest, arg); break
      case '--archive': req.archive = takeValue(rest, arg); break
      case '--id': req.id = takeValue(rest, arg); break
      case '--store': req.store = takeValue(rest, arg); break
      case '--record': req.record = takeValue(rest, arg); break
      case '--project': req.project = takeValue(rest, arg); break
      case '--strategy': req.strategy = takeValue(rest, arg); break
      case '--out': req.out = takeValue(rest, arg); break
      case '--holdout': req.holdout = takeValue(rest, arg); break
      case '--candidate': req.candidate = takeValue(rest, arg); break
      case '--replay-bin': req.replayBin = takeValue(rest, arg); break
      case '--eval-bin': req.evalBin = takeValue(rest, arg); break
      case '--reader-bin': req.readerBin = takeValue(rest, arg); break
      case '--replay-timeout-ms': req.replayTimeoutMs = parsePositiveIntFlag(takeValue(rest, arg), arg); break
      case '--eval-timeout-ms': req.evalTimeoutMs = parsePositiveIntFlag(takeValue(rest, arg), arg); break
      case '--resume': req.resume = true; break
      case '--include-internal-errors':
      case '--debug': req.includeInternalErrors = true; break
      default: throw new Error(`Unknown option: ${arg}`)
    }
  }
  return req
}

export function invoke(rawInput, { tools } = {}) {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw new Error('Request must be a JSON object')
  }
  const { action } = rawInput
  if (!ACTIONS.includes(action)) throw new Error(`Unsupported action: ${String(action)}`)
  const allowed = ALLOWED_KEYS_BY_ACTION[action]
  for (const key of Object.keys(rawInput)) {
    if (!allowed.has(key)) throw new Error(`Unknown field "${key}" for action "${action}"`)
  }
  if (rawInput.replayTimeoutMs !== undefined && (!Number.isSafeInteger(rawInput.replayTimeoutMs) || rawInput.replayTimeoutMs < 1)) {
    throw new Error('Invalid replayTimeoutMs: expected positive integer')
  }
  if (rawInput.evalTimeoutMs !== undefined && (!Number.isSafeInteger(rawInput.evalTimeoutMs) || rawInput.evalTimeoutMs < 1)) {
    throw new Error('Invalid evalTimeoutMs: expected positive integer')
  }
  if (rawInput.includeInternalErrors !== undefined && typeof rawInput.includeInternalErrors !== 'boolean') {
    throw new Error('Invalid includeInternalErrors: expected boolean')
  }

  const activeTools = tools ?? createDefaultTools({
    replayBin: rawInput.replayBin,
    evalBin: rawInput.evalBin,
    readerBin: rawInput.readerBin,
    replayTimeoutMs: rawInput.replayTimeoutMs,
    evalTimeoutMs: rawInput.evalTimeoutMs
  })

  if (action === 'validate') {
    if (rawInput.config === undefined) throw new Error('validate requires "config"')
    const loaded = loadCampaignConfig(rawInput.config)
    return {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/orchestrator',
      action: 'validate',
      valid: true,
      campaign: loaded.config.campaign,
      ...(loaded.config.project !== undefined && { project: loaded.config.project }),
      configHash: loaded.configHash,
      configPath: loaded.configPath,
      taskCount: loaded.config.tasks.length,
      candidateCount: loaded.config.candidates.length,
      hasProposer: Boolean(loaded.config.proposer),
      ...(loaded.config.mutation !== undefined && { hasMutationBudget: true }),
      ...(loaded.config.preflight !== undefined && { preflightCheckCount: loaded.config.preflight.checks.length }),
      ...(loaded.config.canary !== undefined && {
        canary: {
          taskCount: loaded.config.canary.tasks.length,
          repeats: loaded.config.canary.repeats
        }
      }),
      ...(loaded.config.validation !== undefined && {
        validation: {
          taskCount: loaded.config.validation.tasks.length,
          repeats: loaded.config.validation.repeats,
          baselineMode: loaded.config.validation.baselineMode
        }
      }),
      ...(loaded.config.holdout !== undefined && {
        holdout: {
          taskCount: loaded.config.holdout.tasks.length,
          repeats: loaded.config.holdout.repeats
        }
      }),
      selectionPolicy: loaded.config.selectionPolicy,
      baselineMode: loaded.config.baselineMode,
      budget: loaded.config.budget
    }
  }

  if (action === 'discover') {
    if (!rawInput.id && !rawInput.record && !rawInput.project) {
      throw new Error('discover requires "id", "record", or "project"')
    }
    if (rawInput.project && rawInput.record) {
      throw new Error('discover cannot combine "project" with "record"')
    }
    if (rawInput.project && !rawInput.id) {
      if (rawInput.store) {
        throw new Error('discover with "project" alone does not accept "store"')
      }
      const result = discoverProjectTargets({
        project: rawInput.project,
        ...(rawInput.strategy !== undefined && { strategy: rawInput.strategy })
      }, activeTools)
      return {
        schemaVersion: 1,
        producer: 'dsh-agent-rsi/orchestrator',
        action: 'discover',
        ...result
      }
    }
    const result = discoverTargets({
      id: rawInput.id,
      store: rawInput.store,
      recordFile: rawInput.record ? resolve(rawInput.record) : undefined,
      ...(rawInput.project !== undefined && { project: rawInput.project }),
      ...(rawInput.strategy !== undefined && { strategy: rawInput.strategy })
    }, activeTools)
    return {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/orchestrator',
      action: 'discover',
      ...result
    }
  }

  if (action === 'run') {
    if (rawInput.config === undefined) throw new Error('run requires "config"')
    assertNonEmptyString(rawInput.archive, 'archive')
    const loaded = loadCampaignConfig(rawInput.config)
    const result = runCampaign(loaded, {
      archiveDir: resolve(rawInput.archive),
      resume: Boolean(rawInput.resume),
      tools: activeTools
    })
    return {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/orchestrator',
      action: 'run',
      ...result,
      candidates: sanitizeCandidatesForCli(result.candidates, Boolean(rawInput.includeInternalErrors))
    }
  }

  if (action === 'verify') {
    assertNonEmptyString(rawInput.archive, 'archive')
    if (rawInput.holdout === undefined) throw new Error('verify requires "holdout"')
    const result = verifyHoldout(resolve(rawInput.archive), rawInput.holdout, {
      candidateId: rawInput.candidate,
      outPath: rawInput.out ? resolve(rawInput.out) : undefined,
      tools: activeTools
    })
    return {
      ...result,
      action: 'verify'
    }
  }

  if (action === 'status') {
    assertNonEmptyString(rawInput.archive, 'archive')
    const { dir, state } = loadArchive(rawInput.archive)
    return {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/orchestrator',
      action: 'status',
      archive: dir,
      campaign: state.campaign,
      ...(state.project !== undefined && { project: state.project }),
      configHash: state.configHash,
      status: state.status,
      stopReason: state.stopReason,
      round: state.round,
      bestCandidateId: state.bestCandidateId,
      frontierIds: state.frontierIds,
      budgetUsed: state.budgetUsed,
      candidateCount: state.candidates.length,
      ...(state.holdout !== undefined && { holdout: state.holdout }),
      candidates: sanitizeCandidatesForCli(state.candidates, Boolean(rawInput.includeInternalErrors))
    }
  }

  if (action === 'report') {
    assertNonEmptyString(rawInput.archive, 'archive')
    const { dir, state } = loadArchive(rawInput.archive)
    const markdown = renderArchiveSummaryMd(state)
    const outPath = rawInput.out ? resolve(rawInput.out) : join(dir, 'summary.md')
    writeTextAtomic(outPath, markdown)
    return {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/orchestrator',
      action: 'report',
      archive: dir,
      out: outPath,
      campaign: state.campaign,
      ...(state.project !== undefined && { project: state.project }),
      bestCandidateId: state.bestCandidateId,
      frontierIds: state.frontierIds
    }
  }

  throw new Error(`Unsupported action: ${String(action)}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const req = parseArgs(process.argv.slice(2))
    if (req.action === 'help') {
      console.log(HELP)
      process.exit(0)
    }
    if (req.action === 'version') {
      console.log(pkg.version)
      process.exit(0)
    }
    const out = invoke(req)
    console.log(JSON.stringify(out, null, 2))
    process.exit(0)
  } catch (err) {
    console.log(JSON.stringify({
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/orchestrator',
      error: { message: err.message }
    }))
    process.exit(1)
  }
}
