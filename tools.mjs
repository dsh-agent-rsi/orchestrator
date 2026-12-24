import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isPlainObject, validateCandidateName, validateVariant } from './config.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const MAX_BUFFER = 64 * 1024 * 1024

export function parseWin32Shim(cmdPath, content) {
  const match = content.match(
    /^(?!\s*(?:@?rem\b|::)).*?(?:"(?:%_prog%|(?:(?:%dp0%|%~dp0|%basedir%)[\\/])?node(?:\.exe)?)"|\bnode(?:\.exe)?)\s+"(?:%dp0%|%~dp0|%basedir%)[\\/]([^"]+\.(?:[cm]?js))"(?:[ \t]+%\*)?[ \t]*\r?$/im
  )
  if (!match) return null
  const rel = match[1].replaceAll('\\', '/')
  return resolve(dirname(cmdPath), rel)
}

export function buildWin32CmdInvocation(cmdPath, args, { env } = {}) {
  const quote = value => {
    const s = String(value)
    if (/["\r\n\0]/.test(s)) throw new Error('Invalid Windows command argument')
    return '"' + s.replace(/\\+(?=$|%)/g, '$&$&').replaceAll('%', '"^%"') + '"'
  }
  const cmdLine = [cmdPath, ...args].map(quote).join(' ')
  return {
    command: env?.ComSpec || process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${cmdLine}"`],
    windowsVerbatimArguments: true
  }
}

function resolveWin32Candidates(bin, env) {
  if (isAbsolute(bin) || /[\\/]/.test(bin)) {
    const full = resolve(bin)
    if (/\.(?:exe|cmd|bat)$/i.test(full)) return existsSync(full) ? [full] : []
    const withExts = ['.exe', '.cmd', '.bat'].map(ext => full + ext).filter(existsSync)
    if (withExts.length) return withExts
    return existsSync(full) ? [full] : []
  }
  const res = spawnSync('where.exe', [bin], {
    encoding: 'utf8',
    windowsHide: true,
    ...(env && { env })
  })
  if (res.status !== 0 || !res.stdout) return []
  return res.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
}

export function resolveWin32Command(bin, args, { platform = process.platform, env } = {}) {
  if (platform !== 'win32') return null
  const candidates = resolveWin32Candidates(bin, env)
  const found = candidates.find(p => /\.exe$/i.test(p))
    || candidates.find(p => /\.(?:cmd|bat)$/i.test(p))
    || candidates[0]
  if (!found) return null
  if (/\.exe$/i.test(found)) return { command: found, args, windowsVerbatimArguments: false }
  if (/\.(?:cmd|bat)$/i.test(found)) {
    const target = parseWin32Shim(found, readFileSync(found, 'utf8'))
    if (target && existsSync(target)) {
      return { command: process.execPath, args: [target, ...args], windowsVerbatimArguments: false }
    }
    return buildWin32CmdInvocation(found, args, { env })
  }
  return { command: found, args, windowsVerbatimArguments: false }
}

export function spawnBin(bin, args, spawnOpts) {
  if (/\.(?:[cm]?js)$/i.test(bin) && existsSync(bin)) {
    return spawnSync(process.execPath, [bin, ...args], spawnOpts)
  }
  if (process.platform === 'win32') {
    const resolved = resolveWin32Command(bin, args, { env: spawnOpts?.env })
    if (resolved) {
      return spawnSync(resolved.command, resolved.args, {
        ...spawnOpts,
        ...(resolved.windowsVerbatimArguments && { windowsVerbatimArguments: true })
      })
    }
  }
  return spawnSync(bin, args, spawnOpts)
}

function resolveBin(name, { explicit, envVar, siblingRel }) {
  if (explicit) return explicit
  if (process.env[envVar]) return process.env[envVar]
  const sibling = join(here, '..', siblingRel)
  if (existsSync(sibling)) return sibling
  return name
}

function invokeBin(bin, args, { input, timeoutMs = 600000, env } = {}) {
  const res = spawnBin(bin, args, {
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    timeout: timeoutMs,
    windowsHide: true,
    ...(input !== undefined && { input }),
    ...(env && { env: { ...process.env, ...env } })
  })
  if (res.error) {
    if (res.error.code === 'ETIMEDOUT')
      throw new Error(`Command "${bin}" timed out after ${timeoutMs}ms`)
    if (res.error.code === 'ENOENT')
      throw new Error(`Executable not found: "${bin}"`)
    throw new Error(`Failed to execute "${bin}": ${res.error.message}`)
  }
  return res
}

function parseJsonResponse(toolLabel, res) {
  const raw = (res.stdout || '').trim()
  let parsed = null
  if (raw) {
    try { parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) } catch { parsed = null }
  }
  if (res.status !== 0) {
    const errMsg = parsed?.error?.message || (res.stderr || '').trim() || raw.slice(0, 500) || `exit status ${res.status}`
    const err = new Error(`${toolLabel} failed (exit ${res.status}): ${errMsg}`)
    err.exitCode = res.status
    err.payload = parsed
    throw err
  }
  if (!parsed || typeof parsed !== 'object')
    throw new Error(`${toolLabel} returned invalid JSON stdout: ${raw.slice(0, 500)}`)
  if (parsed.error?.message)
    throw new Error(`${toolLabel} returned error: ${parsed.error.message}`)
  return parsed
}

export function resolveToolBins(opts = {}) {
  return {
    replay: resolveBin('dsh-replay', {
      explicit: opts.replayBin,
      envVar: 'DSH_REPLAY_BIN',
      siblingRel: join('replay', 'cli.mjs')
    }),
    eval: resolveBin('dsh-eval', {
      explicit: opts.evalBin,
      envVar: 'DSH_EVAL_BIN',
      siblingRel: join('eval', 'cli.mjs')
    }),
    reader: resolveBin('dsh-reader', {
      explicit: opts.readerBin,
      envVar: 'DSH_READER_BIN',
      siblingRel: join('reader', 'bin', 'cli.mjs')
    })
  }
}

export function runReplayJson(request, opts = {}) {
  const bins = resolveToolBins(opts)
  const res = invokeBin(bins.replay, ['--json'], {
    input: JSON.stringify(request),
    timeoutMs: opts.replayTimeoutMs ?? opts.timeoutMs ?? 600000,
    env: opts.env
  })
  return parseJsonResponse('dsh-replay', res)
}

export function runEvalJson(request, opts = {}) {
  const bins = resolveToolBins(opts)
  const res = invokeBin(bins.eval, ['--json'], {
    input: JSON.stringify(request),
    timeoutMs: opts.evalTimeoutMs ?? opts.timeoutMs ?? 600000,
    env: opts.env
  })
  return parseJsonResponse('dsh-eval', res)
}

export function runReader(artifact, { format = 'html', title, out } = {}, opts = {}) {
  const bins = resolveToolBins(opts)
  const args = ['--format', format, '--force']
  if (title) args.push('--title', title)
  if (out) args.push('--out', out)
  const res = invokeBin(bins.reader, args, {
    input: JSON.stringify(artifact),
    timeoutMs: opts.timeoutMs ?? 120000,
    env: opts.env
  })
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim() || `exit status ${res.status}`
    throw new Error(`dsh-reader failed (exit ${res.status}): ${detail}`)
  }
  return out ? out : res.stdout
}

function validateProposerOutput(raw, { maxProposals, baseDir }) {
  if (!isPlainObject(raw)) throw new Error('Proposer output must be a JSON object')
  if (raw.stop !== undefined && typeof raw.stop !== 'boolean')
    throw new Error('Proposer output "stop" must be a boolean')
  if (raw.reason !== undefined && typeof raw.reason !== 'string')
    throw new Error('Proposer output "reason" must be a string')
  if (!Array.isArray(raw.proposals))
    throw new Error('Proposer output must contain a "proposals" array')
  if (raw.proposals.length > maxProposals)
    throw new Error(`Proposer returned ${raw.proposals.length} proposals, exceeding maxProposalsPerRound (${maxProposals})`)

  const seen = new Set()
  const proposals = raw.proposals.map((p, idx) => {
    if (!isPlainObject(p)) throw new Error(`Invalid proposal at index ${idx}: expected object`)
    const name = validateCandidateName(p.name)
    if (seen.has(name)) throw new Error(`Duplicate proposal name in round: ${name}`)
    seen.add(name)
    if (p.hypothesis !== undefined && p.hypothesis !== null && typeof p.hypothesis !== 'string')
      throw new Error(`Invalid proposal hypothesis at index ${idx}: expected string`)
    const hypothesis = typeof p.hypothesis === 'string' && p.hypothesis.trim() ? p.hypothesis : null
    const variant = validateVariant(p.variant, { baseDir })
    return { name, hypothesis, variant }
  })
  return {
    proposals,
    stop: raw.stop ?? false,
    reason: raw.reason ?? null
  }
}

export function runProposer(payload, proposerCfg, opts = {}) {
  const { command, timeoutMs = 120000, env, maxProposalsPerRound = 2 } = proposerCfg
  const input = JSON.stringify(payload)
  const spawnOpts = {
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    timeout: timeoutMs,
    windowsHide: true,
    input,
    ...(env || opts.env ? { env: { ...process.env, ...(opts.env ?? {}), ...(env ?? {}) } } : {})
  }
  const res = Array.isArray(command)
    ? spawnBin(command[0], command.slice(1), spawnOpts)
    : spawnSync(command, { ...spawnOpts, shell: true })

  if (res.error) {
    if (res.error.code === 'ETIMEDOUT')
      throw new Error(`Proposer timed out after ${timeoutMs}ms`)
    throw new Error(`Failed to execute proposer: ${res.error.message}`)
  }
  const parsed = parseJsonResponse('proposer', res)
  return validateProposerOutput(parsed, { maxProposals: maxProposalsPerRound, baseDir: opts.baseDir ?? process.cwd() })
}

const PREFLIGHT_OUTPUT_LIMIT = 8192
const PREFLIGHT_REASON_LIMIT = 500
const PREFLIGHT_METRICS_MAX_KEYS = 32
const PREFLIGHT_METRIC_STR_LIMIT = 256
const PREFLIGHT_JSON_STATUSES = new Set(['pass', 'fail', 'error'])
const WIN32_CMD_NOT_FOUND_RE = /'[^'\r\n]+' (?:is not recognized as an internal or external command|不是内部或外部命令|不是內部或外部命令|は、内部コマンドまたは外部コマンド)/i

export function isShellExecErrorStatus(status, stderr = '', platform = process.platform) {
  if (platform === 'win32') {
    if (status === 9009) return true
    return status === 1 && WIN32_CMD_NOT_FOUND_RE.test(String(stderr))
  }
  return status === 126 || status === 127
}

function truncateOutput(text, limit = PREFLIGHT_OUTPUT_LIMIT) {
  const s = String(text ?? '')
  if (s.length <= limit) return s
  return `${s.slice(0, limit)}\n... [truncated ${s.length - limit} chars]`
}

function truncateReason(text, limit = PREFLIGHT_REASON_LIMIT) {
  const s = String(text ?? '').trim()
  if (s.length <= limit) return s
  return `${s.slice(0, limit)}...`
}

function summarizeCheckFailure(res, fallback) {
  const detail = (res.stderr || '').trim() || (res.stdout || '').trim()
  if (!detail) return fallback
  return truncateReason(detail)
}

function sanitizePreflightMetrics(raw) {
  if (!isPlainObject(raw)) return undefined
  const out = {}
  let count = 0
  for (const [k, v] of Object.entries(raw)) {
    if (count >= PREFLIGHT_METRICS_MAX_KEYS) break
    if (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
      out[k] = v
      count += 1
    } else if (typeof v === 'string') {
      out[k] = v.length > PREFLIGHT_METRIC_STR_LIMIT ? `${v.slice(0, PREFLIGHT_METRIC_STR_LIMIT)}...` : v
      count += 1
    }
  }
  return count > 0 ? out : undefined
}

export function runPreflightCheck(context, checkCfg, opts = {}) {
  const {
    name,
    command,
    cwd: checkCwd,
    timeoutMs = 60000,
    env: checkEnv,
    format = 'exit_code'
  } = checkCfg
  const cwd = checkCwd ?? context?.paths?.baseDir ?? opts.baseDir ?? process.cwd()
  const platform = opts.platform ?? process.platform

  const childEnv = {
    ...process.env,
    ...(opts.env ?? {}),
    DSH_RSI_CAMPAIGN: String(context?.campaign ?? ''),
    DSH_RSI_CANDIDATE_ID: String(context?.candidate?.id ?? ''),
    DSH_RSI_CHECK_NAME: String(name ?? ''),
    DSH_RSI_CANDIDATE_DIR: String(context?.paths?.candidateDir ?? ''),
    DSH_RSI_BASE_DIR: String(context?.paths?.baseDir ?? cwd),
    DSH_RSI_ARCHIVE_DIR: String(context?.paths?.archiveDir ?? '')
  }
  if (opts.inputFile) {
    childEnv.DSH_RSI_PREFLIGHT_INPUT = String(opts.inputFile)
  } else {
    delete childEnv.DSH_RSI_PREFLIGHT_INPUT
  }
  if (context?.project !== undefined) {
    childEnv.DSH_RSI_PROJECT = String(context.project)
  } else {
    delete childEnv.DSH_RSI_PROJECT
  }
  if (context?.candidate?.variant?.patch !== undefined) {
    childEnv.DSH_RSI_VARIANT_PATCH = String(context.candidate.variant.patch)
  } else {
    delete childEnv.DSH_RSI_VARIANT_PATCH
  }
  if (checkEnv) Object.assign(childEnv, checkEnv)

  const spawnOpts = {
    cwd,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    timeout: timeoutMs,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childEnv
  }

  const started = Date.now()
  const isShell = !Array.isArray(command)
  let res
  if (isShell) {
    res = spawnSync(command, { ...spawnOpts, shell: true })
  } else {
    const bin = /[\\/]/.test(command[0]) && !isAbsolute(command[0])
      ? resolve(cwd, command[0])
      : command[0]
    res = spawnBin(bin, command.slice(1), spawnOpts)
  }
  const durationMs = Math.max(0, Date.now() - started)
  const stdout = truncateOutput(res.stdout)
  const stderr = truncateOutput(res.stderr)

  if (res.error) {
    if (res.error.code === 'ETIMEDOUT') {
      return {
        name,
        status: 'fail',
        exitCode: res.status ?? null,
        signal: res.signal ?? null,
        durationMs,
        reason: `Preflight check "${name}" timed out after ${timeoutMs}ms`,
        stdout,
        stderr
      }
    }
    const label = isShell ? command : command[0]
    const reason = res.error.code === 'ENOENT'
      ? `Preflight executable not found: "${label}" (cwd: ${cwd})`
      : `Failed to execute preflight check "${name}": ${res.error.message}`
    return {
      name,
      status: 'error',
      exitCode: null,
      signal: null,
      durationMs,
      reason,
      stdout,
      stderr
    }
  }

  if (res.status === null) {
    return {
      name,
      status: 'error',
      exitCode: null,
      signal: res.signal ?? null,
      durationMs,
      reason: `Preflight check "${name}" terminated by signal ${res.signal ?? 'unknown'}`,
      stdout,
      stderr
    }
  }

  if (isShell) {
    if (isShellExecErrorStatus(res.status, res.stderr, platform)) {
      return {
        name,
        status: 'error',
        exitCode: res.status,
        signal: null,
        durationMs,
        reason: summarizeCheckFailure(res, `Preflight shell command failed with exit ${res.status}`),
        stdout,
        stderr
      }
    }
  }

  if (format === 'json') {
    const raw = (res.stdout || '').trim().replace(/^\uFEFF/, '')
    let parsed = null
    if (raw) {
      try { parsed = JSON.parse(raw) } catch { parsed = null }
    }
    if (!isPlainObject(parsed)) {
      return {
        name,
        status: 'error',
        exitCode: res.status,
        signal: null,
        durationMs,
        reason: `Preflight check "${name}" returned invalid JSON stdout (exit ${res.status}): ${summarizeCheckFailure(res, 'empty output')}`,
        stdout,
        stderr
      }
    }
    if (typeof parsed.status !== 'string' || !PREFLIGHT_JSON_STATUSES.has(parsed.status)) {
      return {
        name,
        status: 'error',
        exitCode: res.status,
        signal: null,
        durationMs,
        reason: `Preflight check "${name}" returned invalid status "${String(parsed.status)}"`,
        stdout,
        stderr
      }
    }
    if (parsed.status === 'pass' && res.status !== 0) {
      return {
        name,
        status: 'error',
        exitCode: res.status,
        signal: null,
        durationMs,
        reason: `Preflight check "${name}" exited ${res.status} despite status="pass"`,
        stdout,
        stderr
      }
    }
    const reason = typeof parsed.reason === 'string' && parsed.reason.trim()
      ? truncateReason(parsed.reason)
      : (parsed.status === 'pass' ? 'passed' : summarizeCheckFailure(res, `status=${parsed.status} (exit ${res.status})`))
    const metrics = sanitizePreflightMetrics(parsed.metrics)
    return {
      name,
      status: parsed.status,
      exitCode: res.status,
      signal: null,
      durationMs,
      reason,
      ...(metrics && { metrics }),
      stdout,
      stderr
    }
  }

  if (res.status === 0) {
    return {
      name,
      status: 'pass',
      exitCode: 0,
      signal: null,
      durationMs,
      reason: 'passed',
      stdout,
      stderr
    }
  }
  return {
    name,
    status: 'fail',
    exitCode: res.status,
    signal: null,
    durationMs,
    reason: summarizeCheckFailure(res, `Preflight check "${name}" failed (exit ${res.status})`),
    stdout,
    stderr
  }
}

export function createDefaultTools(opts = {}) {
  const tools = {
    runReplayJson: req => runReplayJson(req, opts),
    inspectReplayDiagnostic: req => runReplayJson(req, opts),
    runEvalJson: req => runEvalJson(req, opts),
    runReader: (artifact, readerOpts) => runReader(artifact, readerOpts, opts),
    runProposer: (payload, proposerCfg, propOpts) => runProposer(payload, proposerCfg, { ...opts, ...propOpts }),
    runPreflightCheck: (context, checkCfg, checkOpts) => runPreflightCheck(context, checkCfg, { ...opts, ...checkOpts })
  }
  Object.defineProperty(tools, '__isDefaultCliTools', { value: true, enumerable: false })
  return tools
}
