#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadArchive, renderArchiveSummaryMd, resolveHoldoutForArchive, writeTextAtomic } from './archive.mjs'
import { assessRoleCapabilities, enforceRequiredCapabilities } from './capabilities.mjs'
import { ACTIONS, assertNonEmptyString, isPlainObject, loadCampaignConfig } from './config.mjs'
import { discoverProjectTargets, discoverTargets } from './discover.mjs'
import {
  diffCandidates,
  exportCandidate,
  getLedgerSandboxContext,
  initLedger,
  queryLedger,
  readHostLedgerStatusFields,
  reconcileLedger,
  registerCandidate,
  runEvalStep,
  verifyHoldout
} from './ledger.mjs'
import { runCampaign } from './loop.mjs'
import {
  detectSandboxBackend,
  runAgentInSandbox,
  sendControllerRpc,
  serveControllerStdio,
  startControllerServer
} from './sandbox.mjs'
import { createDefaultTools } from './tools.mjs'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))

const HELP = `dsh-orchestrator (dsh-rsi-orchestrator) ${pkg.version}
  validate --config <FILE>
  discover (--id <SESSION_ID> [--project <NAME>] | --record <RECORD.json> | --project <NAME>) [--store <DIR>] [--strategy auto|before_delegation|task_start|before_failure|last_end] [--replay-bin <BIN>] [--replay-timeout-ms N]
  run --config <FILE> --archive <DIR> [--resume] [--include-internal-errors] [--replay-bin <BIN>] [--eval-bin <BIN>] [--reader-bin <BIN>] [--replay-timeout-ms N] [--eval-timeout-ms N]
  init --config <FILE> --archive <DIR> [--resume] [--workspace-mode persistent|ephemeral|inherit] [--workspace-dir <DIR>] [--inherit-from <DIR>] [--sandbox-mode auto|bwrap|container|unsafe_local] [--require-isolation] [--quota-registry <FILE>] [--reset-project-validation-quota]
  register [--archive <DIR>] --name <ID> [--parent <ID> | --parents <ID1,ID2>] [--hypothesis <TEXT>] [--system <TEXT>] [--prompt <TEXT> | --inject <TEXT>] [--patch <FILE>]
  eval-step [--archive <DIR>] --candidate <ID> [--baseline <ID>] [--split search|validation] [--tasks <T1,T2>] [--repeats N] [--no-merge-prior] [--calibration]
  query [--archive <DIR>] [--view overview|candidates|experiments|runs|tasks_matrix|budget] [--candidates <C1,C2>] [--tasks <T1,T2>] [--context-hash <HASH>] [--comparability canonical_full|subset_paired|insufficient_evidence|incomparable] [--status <STATUS>] [--split search|validation]
  diff-candidates [--archive <DIR>] --candidate-a <ID> --candidate-b <ID> [--context-hash <HASH>] [--experiment-id <EXP_ID>] [--scope both|contemporaneous|historical]
  export --archive <DIR> --out <DIR> [--candidate <ID>]
  serve --archive <DIR> (--stdio | [--socket <PATH>]) [--replay-bin <BIN>] [--eval-bin <BIN>] [--reader-bin <BIN>] [--replay-timeout-ms N] [--eval-timeout-ms N]
  agent-exec --archive <DIR> --command <CMD> [--timeout-ms N] [--sandbox-mode auto|bwrap|container|unsafe_local] [--replay-bin <BIN>] [--eval-bin <BIN>] [--reader-bin <BIN>]
  verify --archive <DIR> --holdout <FILE> [--candidate <ID>] [--out <FILE>] [--retry-attempt <ATTEMPT_ID>] [--quota-registry <FILE>] [--replay-bin <BIN>] [--eval-bin <BIN>] [--replay-timeout-ms N] [--eval-timeout-ms N]
  reconcile --archive <DIR> [--reservation-id <ID>] [--resolution auto|release_unstarted|accept_unknown|replay_receipt] [--note <TEXT>] [--rebuild-projections] [--dry-run]
  status --archive <DIR> [--include-internal-errors]
  report --archive <DIR> [--out <FILE>]
  --json     Read one UTF-8 JSON request from stdin. See PROTOCOL.md.
  --version  Print version.
  --help     Print help.`

const TOOL_BIN_KEYS = ['replayBin', 'evalBin', 'readerBin', 'replayTimeoutMs', 'evalTimeoutMs']

const ALLOWED_KEYS_BY_ACTION = {
  validate: new Set(['action', 'config']),
  discover: new Set(['action', 'id', 'record', 'project', 'store', 'strategy', 'replayBin', 'replayTimeoutMs']),
  run: new Set(['action', 'config', 'archive', 'resume', 'includeInternalErrors', ...TOOL_BIN_KEYS]),
  init: new Set([
    'action', 'config', 'archive', 'resume',
    'workspaceMode', 'workspaceDir', 'inheritFrom',
    'sandboxMode', 'requireIsolation', 'quotaRegistryPath', 'resetValidationQuota'
  ]),
  register: new Set([
    'action', 'archive', 'name', 'parentId', 'parentIds', 'hypothesis', 'workspaceRef',
    'variant', 'system', 'prompt', 'inject', 'patch', ...TOOL_BIN_KEYS
  ]),
  'eval-step': new Set([
    'action', 'archive', 'candidateId', 'candidate', 'baselineId', 'baseline',
    'split', 'tasks', 'repeats', 'mergePriorRuns', 'calibration', ...TOOL_BIN_KEYS
  ]),
  query: new Set([
    'action', 'archive', 'view', 'candidateIds', 'taskIds', 'baseContextHash',
    'comparability', 'status', 'split'
  ]),
  'diff-candidates': new Set(['action', 'archive', 'candidateA', 'candidateB', 'baseContextHash', 'experimentId', 'scope']),
  export: new Set(['action', 'archive', 'candidateId', 'candidate', 'outDir', 'out']),
  serve: new Set(['action', 'archive', 'socket', 'stdio', ...TOOL_BIN_KEYS]),
  'agent-exec': new Set(['action', 'archive', 'command', 'timeoutMs', 'sandboxMode', 'env', ...TOOL_BIN_KEYS]),
  verify: new Set(['action', 'archive', 'holdout', 'candidate', 'out', 'retryAttempt', 'quotaRegistryPath', 'replayBin', 'evalBin', 'replayTimeoutMs', 'evalTimeoutMs']),
  reconcile: new Set(['action', 'archive', 'reservationId', 'resolution', 'note', 'rebuildProjections', 'dryRun']),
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

function parseCsvList(raw, flag) {
  const parts = String(raw).split(',').map(s => s.trim()).filter(Boolean)
  if (parts.length === 0) throw new Error(`Invalid ${flag}: expected non-empty comma-separated list`)
  return parts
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
      case '--out-dir': req.outDir = takeValue(rest, arg); break
      case '--holdout': req.holdout = takeValue(rest, arg); break
      case '--candidate': req.candidate = takeValue(rest, arg); break
      case '--candidate-id': req.candidateId = takeValue(rest, arg); break
      case '--baseline': req.baseline = takeValue(rest, arg); break
      case '--baseline-id': req.baselineId = takeValue(rest, arg); break
      case '--candidate-a': req.candidateA = takeValue(rest, arg); break
      case '--candidate-b': req.candidateB = takeValue(rest, arg); break
      case '--name': req.name = takeValue(rest, arg); break
      case '--parent': req.parentId = takeValue(rest, arg); break
      case '--parents': req.parentIds = parseCsvList(takeValue(rest, arg), arg); break
      case '--hypothesis': req.hypothesis = takeValue(rest, arg); break
      case '--system': req.system = takeValue(rest, arg); break
      case '--prompt': req.prompt = takeValue(rest, arg); break
      case '--inject': req.inject = takeValue(rest, arg); break
      case '--patch': req.patch = takeValue(rest, arg); break
      case '--split': req.split = takeValue(rest, arg); break
      case '--tasks':
        if (action === 'query') req.taskIds = parseCsvList(takeValue(rest, arg), arg)
        else req.tasks = parseCsvList(takeValue(rest, arg), arg)
        break
      case '--candidates': req.candidateIds = parseCsvList(takeValue(rest, arg), arg); break
      case '--repeats': req.repeats = parsePositiveIntFlag(takeValue(rest, arg), arg); break
      case '--no-merge-prior': req.mergePriorRuns = false; break
      case '--calibration': req.calibration = true; break
      case '--view': req.view = takeValue(rest, arg); break
      case '--context-hash': req.baseContextHash = takeValue(rest, arg); break
      case '--experiment-id': req.experimentId = takeValue(rest, arg); break
      case '--scope': req.scope = takeValue(rest, arg); break
      case '--comparability': req.comparability = takeValue(rest, arg); break
      case '--status': req.status = takeValue(rest, arg); break
      case '--workspace-mode': req.workspaceMode = takeValue(rest, arg); break
      case '--workspace-dir': req.workspaceDir = takeValue(rest, arg); break
      case '--inherit-from': req.inheritFrom = takeValue(rest, arg); break
      case '--sandbox-mode': req.sandboxMode = takeValue(rest, arg); break
      case '--require-isolation': req.requireIsolation = true; break
      case '--quota-registry': req.quotaRegistryPath = takeValue(rest, arg); break
      case '--retry-attempt': req.retryAttempt = takeValue(rest, arg); break
      case '--reservation-id': req.reservationId = takeValue(rest, arg); break
      case '--resolution': req.resolution = takeValue(rest, arg); break
      case '--note': req.note = takeValue(rest, arg); break
      case '--rebuild-projections': req.rebuildProjections = true; break
      case '--dry-run': req.dryRun = true; break
      case '--reset-project-validation-quota': req.resetValidationQuota = true; break
      case '--socket': req.socket = takeValue(rest, arg); break
      case '--stdio': req.stdio = true; break
      case '--command': req.command = takeValue(rest, arg); break
      case '--timeout-ms': req.timeoutMs = parsePositiveIntFlag(takeValue(rest, arg), arg); break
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

function validateCommonRequest(rawInput) {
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
  return action
}

function buildToolsAndOpts(rawInput, toolsOverride) {
  const rawToolOpts = {
    replayBin: rawInput.replayBin,
    evalBin: rawInput.evalBin,
    readerBin: rawInput.readerBin,
    replayTimeoutMs: rawInput.replayTimeoutMs,
    evalTimeoutMs: rawInput.evalTimeoutMs
  }
  const activeTools = toolsOverride ?? createDefaultTools(rawToolOpts)
  return { activeTools, rawToolOpts }
}

export function invoke(rawInput, { tools, agentContext = null } = {}) {
  const action = validateCommonRequest(rawInput)
  if (action === 'serve' || action === 'agent-exec') {
    throw new Error(`Action "${action}" is asynchronous; call invokeAsync() instead`)
  }
  const { activeTools, rawToolOpts } = buildToolsAndOpts(rawInput, tools)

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
      ...(loaded.config.autonomous !== undefined && { autonomous: loaded.config.autonomous }),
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
      ...(loaded.config.workspace !== undefined && { workspace: loaded.config.workspace }),
      ...(loaded.config.sandbox !== undefined && { sandbox: loaded.config.sandbox }),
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

  if (action === 'init') {
    if (rawInput.config === undefined) throw new Error('init requires "config"')
    assertNonEmptyString(rawInput.archive, 'archive')
    const loaded = loadCampaignConfig(rawInput.config, { allowAutonomous: true })
    const result = initLedger(loaded, {
      archiveDir: resolve(rawInput.archive),
      resume: Boolean(rawInput.resume),
      workspaceMode: rawInput.workspaceMode,
      workspaceDir: rawInput.workspaceDir ? resolve(rawInput.workspaceDir) : undefined,
      inheritFrom: rawInput.inheritFrom ? resolve(rawInput.inheritFrom) : undefined,
      sandboxMode: rawInput.sandboxMode,
      ...(rawInput.requireIsolation !== undefined && { requireIsolation: rawInput.requireIsolation }),
      quotaRegistryPath: rawInput.quotaRegistryPath ? resolve(rawInput.quotaRegistryPath) : undefined,
      resetValidationQuota: Boolean(rawInput.resetValidationQuota)
    })
    return {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/orchestrator',
      action: 'init',
      ...result
    }
  }

  if (action === 'register') {
    assertNonEmptyString(rawInput.archive, 'archive')
    const inlineVariant = isPlainObject(rawInput.variant) ? { ...rawInput.variant } : {}
    for (const f of ['system', 'prompt', 'inject', 'patch']) {
      if (rawInput[f] !== undefined && inlineVariant[f] === undefined) {
        inlineVariant[f] = rawInput[f]
      }
    }
    return registerCandidate(resolve(rawInput.archive), {
      name: rawInput.name,
      parentId: rawInput.parentId,
      parentIds: rawInput.parentIds,
      hypothesis: rawInput.hypothesis,
      workspaceRef: rawInput.workspaceRef,
      variant: inlineVariant
    }, {
      tools: activeTools,
      isAgentChannel: Boolean(agentContext?.isAgentChannel),
      agentWorkspaceDir: agentContext?.agentWorkspaceDir ?? null
    })
  }

  if (action === 'eval-step') {
    assertNonEmptyString(rawInput.archive, 'archive')
    const candidateId = rawInput.candidateId ?? rawInput.candidate
    const hasBaselineKey = Object.hasOwn(rawInput, 'baselineId') || Object.hasOwn(rawInput, 'baseline')
    const baselineId = Object.hasOwn(rawInput, 'baselineId') ? rawInput.baselineId : rawInput.baseline
    return runEvalStep(resolve(rawInput.archive), {
      candidateId,
      ...(hasBaselineKey && { baselineId }),
      ...(rawInput.split !== undefined && { split: rawInput.split }),
      ...(rawInput.tasks !== undefined && { tasks: rawInput.tasks }),
      ...(rawInput.repeats !== undefined && { repeats: rawInput.repeats }),
      ...(rawInput.mergePriorRuns !== undefined && { mergePriorRuns: rawInput.mergePriorRuns }),
      ...(rawInput.calibration !== undefined && { calibration: rawInput.calibration })
    }, {
      tools: activeTools,
      rawToolOpts
    })
  }

  if (action === 'query') {
    assertNonEmptyString(rawInput.archive, 'archive')
    return queryLedger(resolve(rawInput.archive), {
      view: rawInput.view,
      candidateIds: rawInput.candidateIds,
      taskIds: rawInput.taskIds,
      baseContextHash: rawInput.baseContextHash,
      comparability: rawInput.comparability,
      status: rawInput.status,
      split: rawInput.split
    })
  }

  if (action === 'diff-candidates') {
    assertNonEmptyString(rawInput.archive, 'archive')
    return diffCandidates(resolve(rawInput.archive), {
      candidateA: rawInput.candidateA,
      candidateB: rawInput.candidateB,
      baseContextHash: rawInput.baseContextHash ?? null,
      experimentId: rawInput.experimentId ?? null,
      scope: rawInput.scope ?? 'both'
    })
  }

  if (action === 'export') {
    assertNonEmptyString(rawInput.archive, 'archive')
    const outDir = rawInput.outDir ?? rawInput.out
    assertNonEmptyString(outDir, 'outDir (or --out)')
    return exportCandidate(resolve(rawInput.archive), {
      candidateId: rawInput.candidateId ?? rawInput.candidate ?? null,
      outDir: resolve(outDir)
    })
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
      ...(rawInput.retryAttempt !== undefined && { retryOfAttemptId: rawInput.retryAttempt }),
      ...(rawInput.quotaRegistryPath !== undefined && { quotaRegistryPath: rawInput.quotaRegistryPath }),
      tools: activeTools,
      rawToolOpts
    })
    return {
      ...result,
      action: 'verify'
    }
  }

  if (action === 'status') {
    assertNonEmptyString(rawInput.archive, 'archive')
    const { dir, state } = loadArchive(rawInput.archive)
    const ledgerFields = readHostLedgerStatusFields(dir)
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
      ...(state.budgetExhaustedDimension !== undefined && { budgetExhaustedDimension: state.budgetExhaustedDimension }),
      round: state.round,
      bestCandidateId: state.bestCandidateId,
      frontierIds: state.frontierIds,
      budgetUsed: state.budgetUsed,
      ...(ledgerFields
        ? ledgerFields
        : {
          ...(state.budget !== undefined && { budget: state.budget }),
          ...(state.cost !== undefined && { cost: state.cost }),
          ...(state.validationQuota !== undefined && { validationQuota: state.validationQuota })
        }),
      candidateCount: state.candidates.length,
      ...(state.holdout !== undefined && { holdout: resolveHoldoutForArchive(dir, state.holdout) }),
      candidates: sanitizeCandidatesForCli(state.candidates, Boolean(rawInput.includeInternalErrors))
    }
  }

  if (action === 'report') {
    assertNonEmptyString(rawInput.archive, 'archive')
    const { dir, state } = loadArchive(rawInput.archive)
    const outPath = rawInput.out ? resolve(rawInput.out) : join(dir, 'summary.md')
    const markdown = renderArchiveSummaryMd(state, { archiveDir: dir, outPath })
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

  if (action === 'reconcile') {
    if (agentContext?.isAgentChannel) {
      throw new Error('Permission denied: action "reconcile" is restricted to the privileged host controller')
    }
    assertNonEmptyString(rawInput.archive, 'archive')
    const result = reconcileLedger(rawInput.archive, {
      ...(rawInput.reservationId !== undefined && { reservationId: rawInput.reservationId }),
      ...(rawInput.resolution !== undefined && { resolution: rawInput.resolution }),
      ...(rawInput.note !== undefined && { note: rawInput.note }),
      ...(rawInput.rebuildProjections !== undefined && { rebuildProjections: Boolean(rawInput.rebuildProjections) }),
      ...(rawInput.dryRun !== undefined && { dryRun: Boolean(rawInput.dryRun) })
    })
    return {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/orchestrator',
      action: 'reconcile',
      ...result
    }
  }

  throw new Error(`Unsupported action: ${String(action)}`)
}

export async function invokeAsync(rawInput, { tools } = {}) {
  // Transparent IPC proxy when invoked inside a sandboxed Research Agent session.
  const controllerSocket = process.env.DSH_RSI_CONTROLLER_SOCKET
  if (controllerSocket && !tools && rawInput?.action !== 'serve' && rawInput?.action !== 'agent-exec') {
    const resp = await sendControllerRpc(controllerSocket, rawInput)
    if (resp?.error) {
      const err = new Error(resp.error.message ?? 'Controller RPC error')
      if (resp.error.code) err.code = resp.error.code
      throw err
    }
    return resp
  }

  const action = validateCommonRequest(rawInput)
  if (action !== 'serve' && action !== 'agent-exec') {
    return invoke(rawInput, { tools })
  }

  assertNonEmptyString(rawInput.archive, 'archive')
  const archiveDir = resolve(rawInput.archive)
  const { activeTools } = buildToolsAndOpts(rawInput, tools)
  const handleAgentRequest = (sanitizedReq, agentCtx = {}) => invoke(sanitizedReq, {
    tools: activeTools,
    agentContext: {
      isAgentChannel: true,
      agentWorkspaceDir: agentCtx?.agentWorkspaceDir ?? null
    }
  })

  if (action === 'serve') {
    if (rawInput.stdio) {
      await serveControllerStdio({
        archiveDir,
        handleRequest: handleAgentRequest
      })
      return null
    }
    const server = await startControllerServer({
      archiveDir,
      socketPath: rawInput.socket ? resolve(rawInput.socket) : null,
      handleRequest: handleAgentRequest
    })
    console.log(JSON.stringify({
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/orchestrator',
      action: 'serve',
      status: 'listening',
      archive: archiveDir,
      socketPath: server.socketPath
    }))
    await new Promise(resolveStop => {
      const onSig = () => resolveStop()
      process.once('SIGINT', onSig)
      process.once('SIGTERM', onSig)
    })
    await server.close()
    return null
  }

  if (action === 'agent-exec') {
    if (rawInput.command === undefined) throw new Error('agent-exec requires "command"')
    if (typeof rawInput.command !== 'string' && (!Array.isArray(rawInput.command) || rawInput.command.length === 0)) {
      throw new Error('Invalid command: expected non-empty string or string array')
    }
    const ctx = getLedgerSandboxContext(archiveDir)
    const effectiveSandboxMode = rawInput.sandboxMode ?? ctx.sandboxMode
    if (ctx.requiredCapabilities?.length > 0 && ctx.roleCapabilities) {
      let effectiveCaps = ctx.roleCapabilities
      if (rawInput.sandboxMode !== undefined) {
        const detected = detectSandboxBackend(effectiveSandboxMode, { requireIsolation: Boolean(ctx.requireIsolation) })
        effectiveCaps = assessRoleCapabilities({
          sandboxInfo: detected,
          executionMode: 'checkpoint_fork',
          accountingComplete: ctx.roleCapabilities?.roles?.controller?.accounting_completeness?.status === 'verified',
          vaultProtected: ctx.roleCapabilities?.roles?.controller?.holdout_isolation?.status === 'verified'
        })
      }
      enforceRequiredCapabilities(effectiveCaps, ctx.requiredCapabilities)
    }
    return runAgentInSandbox({
      archiveDir,
      workspaceDir: ctx.workspaceDir,
      ephemeral: ctx.workspaceMode === 'ephemeral',
      sandboxMode: effectiveSandboxMode,
      requireIsolation: Boolean(ctx.requireIsolation),
      maskedFiles: ctx.maskedFiles,
      command: rawInput.command,
      timeoutMs: rawInput.timeoutMs ?? 600000,
      env: isPlainObject(rawInput.env) ? rawInput.env : {},
      handleRequest: handleAgentRequest
    })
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
    const out = await invokeAsync(req)
    if (out !== null) {
      console.log(JSON.stringify(out, null, 2))
    }
    process.exit(0)
  } catch (err) {
    console.log(JSON.stringify({
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/orchestrator',
      error: {
        ...(err?.code && { code: err.code }),
        message: err.message
      }
    }))
    process.exit(1)
  }
}
