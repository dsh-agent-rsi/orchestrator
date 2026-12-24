import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import readline from 'node:readline'
import { StringDecoder } from 'node:string_decoder'
import { AGENT_ALLOWED_ACTIONS, SANDBOX_MODES, isPlainObject } from './config.mjs'
import { resolveToolBins, spawnBin } from './tools.mjs'

const MAX_RPC_LINE_BYTES = 16 * 1024 * 1024
const MAX_BUFFER = 64 * 1024 * 1024

const FORBIDDEN_AGENT_RPC_FIELDS = new Set([
  'replayBin',
  'evalBin',
  'readerBin',
  'out',
  'quotaRegistryPath',
  'resetValidationQuota'
])

const HOST_SECRET_KEY_RE = /^(?:NPM_TOKEN|GITHUB_TOKEN|GH_TOKEN|CLOUDSDK_.*|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_OAUTH_ACCESS_TOKEN|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|AZURE_CLIENT_SECRET|DSH_RSI_VAULT_.*|DSH_RSI_QUOTA_.*)$/i
const MODEL_CRED_KEY_RE = /(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|BEARER|SECRET|PASSWORD|PRIVATE_KEY)$/i

let cachedBwrapAvailable = null
let cachedContainerBin = undefined

export function probeBwrapAvailable() {
  if (process.platform !== 'linux') return false
  if (cachedBwrapAvailable !== null) return cachedBwrapAvailable
  const res = spawnSync('bwrap', ['--ro-bind', '/', '/', '/bin/true'], {
    stdio: 'ignore',
    timeout: 5000
  })
  cachedBwrapAvailable = !res.error && res.status === 0
  return cachedBwrapAvailable
}

export function probeContainerRuntime() {
  if (cachedContainerBin !== undefined) return cachedContainerBin
  for (const bin of ['podman', 'docker']) {
    const res = spawnSync(bin, ['info'], { stdio: 'ignore', timeout: 5000, windowsHide: true })
    if (!res.error && res.status === 0) {
      cachedContainerBin = bin
      return bin
    }
  }
  cachedContainerBin = null
  return null
}

export function detectSandboxBackend(requestedMode = 'auto', { requireIsolation = false } = {}) {
  if (!SANDBOX_MODES.includes(requestedMode)) {
    throw new Error(`Invalid sandbox mode "${String(requestedMode)}": expected one of ${SANDBOX_MODES.join(', ')}`)
  }
  let result
  if (requestedMode === 'unsafe_local') {
    result = { backend: 'unsafe_local', isolationLevel: 'process_untrusted' }
  } else if (requestedMode === 'bwrap') {
    if (!probeBwrapAvailable()) {
      throw new Error('Sandbox mode "bwrap" requested, but bubblewrap (bwrap) user/mount namespaces are unavailable on this host')
    }
    result = { backend: 'bwrap', isolationLevel: 'bwrap_namespace' }
  } else if (requestedMode === 'container') {
    const containerBin = probeContainerRuntime()
    if (!containerBin) {
      throw new Error('Sandbox mode "container" requested, but neither podman nor docker is available on this host')
    }
    result = { backend: 'container', isolationLevel: 'container', containerBin }
  } else if (probeBwrapAvailable()) {
    result = { backend: 'bwrap', isolationLevel: 'bwrap_namespace' }
  } else {
    result = { backend: 'unsafe_local', isolationLevel: 'process_untrusted' }
  }
  if (requireIsolation === true && result.backend !== 'bwrap') {
    const err = new Error(
      `Sandbox isolation is required (sandbox.requireIsolation=true), but resolved backend "${result.backend}" does not provide enforced OS isolation yet. Use a Linux host with bubblewrap (bwrap) or explicitly set sandbox.requireIsolation=false for local debugging.`
    )
    err.code = 'ISOLATION_REQUIRED'
    throw err
  }
  return result
}

export function buildSanitizedEnv(baseEnv = process.env, { role, scratchTmpDir, extraEnv = {} } = {}) {
  const clean = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== 'string') continue
    if (HOST_SECRET_KEY_RE.test(key)) continue
    if (role === 'research_agent' && MODEL_CRED_KEY_RE.test(key) && !(key in extraEnv)) {
      // Do not implicitly leak host tokens into the Research Agent unless explicitly passed in extraEnv.
      continue
    }
    clean[key] = value
  }
  if (role === 'candidate_sandbox') {
    delete clean.DSH_RSI_CONTROLLER_SOCKET
    clean.DSH_RSI_ROLE = 'candidate_sandbox'
  } else if (role === 'research_agent') {
    clean.DSH_RSI_ROLE = 'research_agent'
  }
  if (scratchTmpDir) {
    clean.TMPDIR = scratchTmpDir
    clean.TMP = scratchTmpDir
    clean.TEMP = scratchTmpDir
  }
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined || v === null) delete clean[k]
    else clean[k] = String(v)
  }
  return clean
}

function isExistingDir(p) {
  try {
    return Boolean(p) && existsSync(p) && statSync(p).isDirectory()
  } catch {
    return false
  }
}

function isExistingFile(p) {
  try {
    return Boolean(p) && existsSync(p) && statSync(p).isFile()
  } catch {
    return false
  }
}

function expandCanonicalFilePaths(paths) {
  const out = new Set()
  for (const raw of paths) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    const abs = resolve(raw)
    if (isExistingFile(abs)) {
      out.add(abs)
      try {
        const real = realpathSync(abs)
        if (isExistingFile(real)) out.add(real)
      } catch {
        // ignore broken symlink edge cases
      }
    }
  }
  return [...out].sort()
}

function expandCanonicalDirPaths(paths) {
  const out = new Set()
  for (const raw of paths) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    const abs = resolve(raw)
    if (isExistingDir(abs)) {
      out.add(abs)
      try {
        const real = realpathSync(abs)
        if (isExistingDir(real)) out.add(real)
      } catch {
        // ignore
      }
    }
  }
  return [...out].sort()
}

export function buildBwrapArgs({
  tmpfsDirs = [],
  roBinds = [],
  writableDirs = [],
  maskedFiles = [],
  maskSourcePath,
  unshareNet = false,
  cwd = process.cwd()
}) {
  const args = [
    '--die-with-parent',
    '--unshare-pid',
    ...(unshareNet ? ['--unshare-net'] : []),
    '--ro-bind', '/', '/',
    '--proc', '/proc',
    '--dev', '/dev'
  ]

  // 1. Always mask host credential directories and requested sensitive trees.
  const home = homedir()
  const defaultSensitiveDirs = [
    '/opt/antigravity/tokens',
    join(home, '.ssh'),
    join(home, '.aws'),
    join(home, '.gnupg'),
    join(home, '.kube'),
    join(home, '.config', 'gcloud'),
    join(home, '.config', 'gh')
  ]
  for (const dir of expandCanonicalDirPaths([...defaultSensitiveDirs, ...tmpfsDirs])) {
    args.push('--tmpfs', dir)
  }

  // 2. Re-expose authorized read-only subtrees (e.g. archive/public or frozen candidate harness/).
  for (const entry of roBinds) {
    const src = typeof entry === 'string' ? resolve(entry) : resolve(entry.src)
    const dst = typeof entry === 'string' ? resolve(entry) : resolve(entry.dst)
    if (existsSync(src)) {
      args.push('--ro-bind', src, dst)
    }
  }

  // 3. Expose authorized writable directories (research-workspace, socket dir, or single run worktree parent).
  const seenWritable = new Set()
  for (const rawDir of writableDirs) {
    if (!rawDir) continue
    const abs = resolve(rawDir)
    mkdirSync(abs, { recursive: true })
    if (seenWritable.has(abs)) continue
    seenWritable.add(abs)
    args.push('--bind', abs, abs)
  }

  // 4. Mask frozen spec, overlay, evaluator dependency, campaign/holdout config, answer, quota, and host credential files LAST
  // with a 0-byte 0000 file so nothing can ever unmask them even if they reside inside a shared parent directory.
  if (maskSourcePath) {
    const defaultSensitiveFiles = [
      join(home, '.npmrc'),
      join(home, '.netrc'),
      join(home, '.git-credentials')
    ]
    for (const filePath of expandCanonicalFilePaths([...defaultSensitiveFiles, ...maskedFiles])) {
      args.push('--ro-bind', maskSourcePath, filePath)
    }
  }

  if (cwd) {
    args.push('--chdir', resolve(cwd))
  }
  return args
}

function createScratchSandboxArea(prefix = 'dsh-rsi-sbx-') {
  const scratchRoot = mkdtempSync(join(tmpdir(), prefix))
  const scratchTmp = join(scratchRoot, 'tmp')
  mkdirSync(scratchTmp, { recursive: true })
  const maskFile = join(scratchRoot, '.mask')
  writeFileSync(maskFile, '', 'utf8')
  if (process.platform !== 'win32') {
    chmodSync(maskFile, 0o000)
  }
  return { scratchRoot, scratchTmp, maskFile }
}

export function createSandboxedReplayInvoke({
  archiveDir,
  researchWorkspaceDir = null,
  getMaskedFiles,
  getHarnessDirs,
  sandboxBackend = 'unsafe_local',
  baseToolOpts = {}
}) {
  const bins = resolveToolBins(baseToolOpts)
  const timeoutMs = baseToolOpts.replayTimeoutMs ?? baseToolOpts.timeoutMs ?? 600000

  return request => {
    // Only model-executing actions (`compare`, `run`) run untrusted candidate variants/patches.
    if (sandboxBackend !== 'bwrap' || (request?.action !== 'compare' && request?.action !== 'run')) {
      const { scratchRoot, scratchTmp } = createScratchSandboxArea('dsh-rsi-rpl-')
      try {
        const cleanEnv = buildSanitizedEnv(process.env, {
          role: 'candidate_sandbox',
          scratchTmpDir: scratchTmp,
          extraEnv: baseToolOpts.env ?? {}
        })
        const res = spawnBin(bins.replay, ['--json'], {
          encoding: 'utf8',
          maxBuffer: MAX_BUFFER,
          timeout: timeoutMs,
          windowsHide: true,
          input: JSON.stringify(request),
          env: cleanEnv
        })
        return parseReplayProcessOutput(res, bins.replay, timeoutMs)
      } finally {
        rmSync(scratchRoot, { recursive: true, force: true })
      }
    }

    const { scratchRoot, scratchTmp, maskFile } = createScratchSandboxArea('dsh-rsi-bwrap-rpl-')
    try {
      const dshHome = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh')
      mkdirSync(dshHome, { recursive: true })
      const worktreeOut = request.out ? resolve(request.out) : null
      const worktreeMount = worktreeOut ? dirname(worktreeOut) : null
      if (worktreeMount) {
        const resolvedArchive = resolve(archiveDir)
        if (
          worktreeMount === resolvedArchive ||
          worktreeMount === join(resolvedArchive, 'vault') ||
          worktreeMount === join(resolvedArchive, 'public')
        ) {
          throw new Error(`Invalid replay worktree out path "${worktreeOut}": parent directory cannot be archive root, vault, or public`)
        }
        mkdirSync(worktreeMount, { recursive: true })
      }

      const harnessDirs = typeof getHarnessDirs === 'function' ? (getHarnessDirs(request) ?? []) : []
      const maskedFiles = typeof getMaskedFiles === 'function' ? (getMaskedFiles() ?? []) : []
      const tmpfsDirs = [
        archiveDir,
        ...(researchWorkspaceDir ? [researchWorkspaceDir] : [])
      ]
      const bwrapArgs = buildBwrapArgs({
        tmpfsDirs,
        roBinds: harnessDirs.filter(Boolean),
        writableDirs: [scratchTmp, dshHome, ...(worktreeMount ? [worktreeMount] : [])],
        maskedFiles,
        maskSourcePath: maskFile,
        unshareNet: false,
        cwd: scratchTmp
      })
      const isJs = /\.(?:[cm]?js)$/i.test(bins.replay) && existsSync(bins.replay)
      const innerCmd = isJs ? [process.execPath, resolve(bins.replay), '--json'] : [bins.replay, '--json']
      const cleanEnv = buildSanitizedEnv(process.env, {
        role: 'candidate_sandbox',
        scratchTmpDir: scratchTmp,
        extraEnv: baseToolOpts.env ?? {}
      })
      const res = spawnSync('bwrap', [...bwrapArgs, ...innerCmd], {
        encoding: 'utf8',
        maxBuffer: MAX_BUFFER,
        timeout: timeoutMs,
        input: JSON.stringify(request),
        env: cleanEnv
      })
      return parseReplayProcessOutput(res, 'bwrap/dsh-replay', timeoutMs)
    } finally {
      rmSync(scratchRoot, { recursive: true, force: true })
    }
  }
}

function parseReplayProcessOutput(res, label, timeoutMs) {
  if (res.error) {
    if (res.error.code === 'ETIMEDOUT') throw new Error(`Command "${label}" timed out after ${timeoutMs}ms`)
    throw new Error(`Failed to execute "${label}": ${res.error.message}`)
  }
  const raw = (res.stdout || '').trim()
  let parsed = null
  if (raw) {
    try { parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) } catch { parsed = null }
  }
  if (res.status !== 0) {
    const errMsg = parsed?.error?.message || (res.stderr || '').trim() || raw.slice(0, 500) || `exit status ${res.status}`
    const err = new Error(`dsh-replay failed (exit ${res.status}): ${errMsg}`)
    err.exitCode = res.status
    err.payload = parsed
    throw err
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`dsh-replay returned invalid JSON stdout: ${raw.slice(0, 500)}`)
  }
  if (parsed.error?.message) {
    throw new Error(`dsh-replay returned error: ${parsed.error.message}`)
  }
  return parsed
}

export function filterAgentRpcRequest(rawReq, archiveDir) {
  if (!isPlainObject(rawReq)) {
    const err = new Error('RPC request must be a JSON object')
    err.code = 'INVALID_REQUEST'
    throw err
  }
  const action = rawReq.action
  if (typeof action !== 'string' || !AGENT_ALLOWED_ACTIONS.includes(action)) {
    const err = new Error(
      `Permission denied: action "${String(action)}" is restricted to the privileged host controller (allowed agent actions: ${AGENT_ALLOWED_ACTIONS.join(', ')})`
    )
    err.code = 'PERMISSION_DENIED'
    throw err
  }
  for (const forbidden of FORBIDDEN_AGENT_RPC_FIELDS) {
    if (rawReq[forbidden] !== undefined) {
      const err = new Error(`Permission denied: field "${forbidden}" cannot be set on the Research Agent channel`)
      err.code = 'PERMISSION_DENIED'
      throw err
    }
  }
  const resolvedArchive = resolve(archiveDir)
  if (rawReq.archive !== undefined && resolve(String(rawReq.archive)) !== resolvedArchive) {
    const err = new Error('Permission denied: Research Agent cannot target a different archive directory')
    err.code = 'PERMISSION_DENIED'
    throw err
  }
  return {
    ...rawReq,
    archive: resolvedArchive
  }
}

export function createDefaultSocketEndpoint(socketRootDir = null) {
  if (process.platform === 'win32') {
    return {
      socketPath: `\\\\.\\pipe\\dsh-rsi-${randomUUID()}`,
      socketDir: null
    }
  }
  const dir = socketRootDir ?? mkdtempSync(join(tmpdir(), 'rsi-'))
  return {
    socketPath: join(dir, 'c.sock'),
    socketDir: dir
  }
}

export async function startControllerServer({ archiveDir, socketPath = null, handleRequest }) {
  if (typeof handleRequest !== 'function') {
    throw new Error('startControllerServer requires a handleRequest function')
  }
  const resolvedArchive = resolve(archiveDir)
  const ownedEndpoint = socketPath ? null : createDefaultSocketEndpoint()
  const activeSocketPath = socketPath ?? ownedEndpoint.socketPath
  let rpcCallCount = 0

  // Serialize RPC requests so concurrent agent calls execute deterministically without race conditions.
  let queue = Promise.resolve()
  const dispatchLine = line => {
    const run = async () => {
      rpcCallCount += 1
      let parsed
      try {
        parsed = JSON.parse(line.replace(/^\uFEFF/, ''))
      } catch {
        return {
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/orchestrator',
          error: { code: 'INVALID_JSON', message: 'Expected valid UTF-8 JSON line' }
        }
      }
      try {
        const sanitized = filterAgentRpcRequest(parsed, resolvedArchive)
        return await handleRequest(sanitized, { isAgentChannel: true })
      } catch (err) {
        return {
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/orchestrator',
          error: {
            code: err?.code ?? 'CONTROLLER_ERROR',
            message: err?.message ?? String(err)
          }
        }
      }
    }
    const next = queue.then(run, run)
    queue = next.catch(() => {})
    return next
  }

  const sockets = new Set()
  const server = net.createServer(conn => {
    sockets.add(conn)
    conn.on('close', () => sockets.delete(conn))
    const decoder = new StringDecoder('utf8')
    let buf = ''
    conn.on('data', chunk => {
      buf += decoder.write(chunk)
      if (Buffer.byteLength(buf, 'utf8') > MAX_RPC_LINE_BYTES) {
        conn.end(JSON.stringify({
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/orchestrator',
          error: { code: 'PAYLOAD_TOO_LARGE', message: `RPC request exceeded ${MAX_RPC_LINE_BYTES} bytes` }
        }) + '\n')
        buf = ''
        return
      }
      let nlIdx
      while ((nlIdx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nlIdx).trim()
        buf = buf.slice(nlIdx + 1)
        if (!line) continue
        dispatchLine(line).then(resp => {
          if (!conn.destroyed) {
            conn.write(JSON.stringify(resp) + '\n')
          }
        })
      }
    })
    conn.on('error', () => {})
  })

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(activeSocketPath, () => {
      server.removeListener('error', rejectListen)
      if (process.platform !== 'win32' && existsSync(activeSocketPath)) {
        try { chmodSync(activeSocketPath, 0o600) } catch { /* ignore */ }
      }
      resolveListen()
    })
  })

  const close = async () => {
    for (const s of sockets) {
      try { s.destroy() } catch { /* ignore */ }
    }
    await new Promise(res => server.close(() => res()))
    if (ownedEndpoint?.socketDir) {
      rmSync(ownedEndpoint.socketDir, { recursive: true, force: true })
    }
  }

  return {
    socketPath: activeSocketPath,
    socketDir: ownedEndpoint?.socketDir ?? null,
    getRpcCallCount: () => rpcCallCount,
    close
  }
}

export async function serveControllerStdio({ archiveDir, handleRequest, input = process.stdin, output = process.stdout }) {
  const resolvedArchive = resolve(archiveDir)
  const rl = readline.createInterface({ input, crlfDelay: Infinity })
  for await (const rawLine of rl) {
    const line = rawLine.trim()
    if (!line) continue
    let resp
    try {
      const parsed = JSON.parse(line.replace(/^\uFEFF/, ''))
      const sanitized = filterAgentRpcRequest(parsed, resolvedArchive)
      resp = await handleRequest(sanitized, { isAgentChannel: true })
    } catch (err) {
      resp = {
        schemaVersion: 1,
        producer: 'dsh-agent-rsi/orchestrator',
        error: {
          code: err?.code ?? 'CONTROLLER_ERROR',
          message: err?.message ?? String(err)
        }
      }
    }
    output.write(JSON.stringify(resp) + '\n')
  }
}

export function sendControllerRpc(socketPath, request, { timeoutMs = 600000 } = {}) {
  return new Promise((resolveRpc, rejectRpc) => {
    let settled = false
    const decoder = new StringDecoder('utf8')
    let buf = ''
    const conn = net.createConnection(socketPath)
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      conn.destroy()
      rejectRpc(new Error(`Controller RPC timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    conn.on('connect', () => {
      conn.write(JSON.stringify(request) + '\n')
    })
    conn.on('data', chunk => {
      buf += decoder.write(chunk)
      const nlIdx = buf.indexOf('\n')
      if (nlIdx !== -1 && !settled) {
        settled = true
        clearTimeout(timer)
        const line = buf.slice(0, nlIdx).trim()
        conn.end()
        try {
          resolveRpc(JSON.parse(line))
        } catch (err) {
          rejectRpc(new Error(`Invalid JSON from controller socket: ${err.message}`))
        }
      }
    })
    conn.on('error', err => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rejectRpc(new Error(`Controller RPC connection error: ${err.message}`))
    })
    conn.on('end', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      buf += decoder.end()
      const trimmed = buf.trim()
      if (!trimmed) {
        rejectRpc(new Error('Controller socket closed without sending a response'))
        return
      }
      try {
        resolveRpc(JSON.parse(trimmed))
      } catch (err) {
        rejectRpc(new Error(`Invalid JSON from controller socket: ${err.message}`))
      }
    })
  })
}

export async function runAgentInSandbox({
  archiveDir,
  workspaceDir,
  ephemeral = false,
  sandboxMode = 'auto',
  requireIsolation = false,
  maskedFiles = [],
  command,
  timeoutMs = 600000,
  env = {},
  handleRequest
}) {
  const resolvedArchive = resolve(archiveDir)
  const publicDir = join(resolvedArchive, 'public')
  const detected = detectSandboxBackend(sandboxMode, { requireIsolation })
  const { scratchRoot, scratchTmp, maskFile } = createScratchSandboxArea('dsh-rsi-agent-')
  const ephemeralWsDir = ephemeral ? mkdtempSync(join(tmpdir(), 'dsh-rsi-eph-ws-')) : null
  const activeWorkspace = ephemeralWsDir ?? resolve(workspaceDir)
  mkdirSync(activeWorkspace, { recursive: true })

  let controller = null
  const started = Date.now()
  try {
    controller = await startControllerServer({
      archiveDir: resolvedArchive,
      handleRequest: req => handleRequest(req, {
        isAgentChannel: true,
        agentWorkspaceDir: activeWorkspace
      })
    })
    const agentEnv = buildSanitizedEnv(process.env, {
      role: 'research_agent',
      scratchTmpDir: scratchTmp,
      extraEnv: {
        ...env,
        DSH_RSI_CONTROLLER_SOCKET: controller.socketPath,
        DSH_RSI_ARCHIVE_PUBLIC: publicDir,
        DSH_RSI_WORKSPACE: activeWorkspace
      }
    })

    let spawnCmd
    let spawnArgs
    let spawnShell = false

    if (detected.backend === 'bwrap') {
      const dshHome = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh')
      const bwrapArgs = buildBwrapArgs({
        tmpfsDirs: [
          resolvedArchive,
          ...(existsSync(dshHome) ? [dshHome] : [])
        ],
        roBinds: [publicDir],
        writableDirs: [
          scratchTmp,
          activeWorkspace,
          ...(controller.socketDir ? [controller.socketDir] : [])
        ],
        maskedFiles,
        maskSourcePath: maskFile,
        unshareNet: false,
        cwd: activeWorkspace
      })
      spawnCmd = 'bwrap'
      if (Array.isArray(command)) {
        const bin = /[\\/]/.test(command[0]) && !isAbsolute(command[0])
          ? resolve(activeWorkspace, command[0])
          : command[0]
        spawnArgs = [...bwrapArgs, bin, ...command.slice(1)]
      } else {
        spawnArgs = [...bwrapArgs, '/bin/sh', '-c', command]
      }
    } else if (detected.backend === 'container') {
      throw new Error('Container sandbox execution requires an explicit container image wrapper; use sandbox.mode="bwrap" or "auto"')
    } else {
      if (Array.isArray(command)) {
        spawnCmd = /[\\/]/.test(command[0]) && !isAbsolute(command[0])
          ? resolve(activeWorkspace, command[0])
          : command[0]
        spawnArgs = command.slice(1)
      } else {
        spawnCmd = command
        spawnArgs = []
        spawnShell = true
      }
    }

    const procResult = await new Promise((resolveProc, rejectProc) => {
      const child = spawn(spawnCmd, spawnArgs, {
        cwd: activeWorkspace,
        env: agentEnv,
        shell: spawnShell,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      let stdout = ''
      let stderr = ''
      let timedOut = false

      const timer = setTimeout(() => {
        timedOut = true
        try { child.kill('SIGKILL') } catch { /* ignore */ }
      }, timeoutMs)

      child.stdout.on('data', chunk => {
        if (stdout.length < 1024 * 1024) stdout += chunk.toString('utf8')
      })
      child.stderr.on('data', chunk => {
        if (stderr.length < 1024 * 1024) stderr += chunk.toString('utf8')
      })
      child.on('error', err => {
        clearTimeout(timer)
        rejectProc(err)
      })
      child.on('close', (code, signal) => {
        clearTimeout(timer)
        resolveProc({ exitCode: code, signal, timedOut, stdout, stderr })
      })
    })

    return {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/orchestrator',
      action: 'agent-exec',
      archive: resolvedArchive,
      workspace: ephemeral ? null : activeWorkspace,
      workspaceMode: ephemeral ? 'ephemeral' : 'persistent',
      sandboxBackend: detected.backend,
      isolationLevel: detected.isolationLevel,
      rpcCallCount: controller.getRpcCallCount(),
      timedOut: procResult.timedOut,
      exitCode: procResult.exitCode,
      signal: procResult.signal,
      durationMs: Math.max(0, Date.now() - started),
      stdout: procResult.stdout,
      stderr: procResult.stderr
    }
  } finally {
    if (controller) await controller.close()
    rmSync(scratchRoot, { recursive: true, force: true })
    if (ephemeralWsDir) {
      rmSync(ephemeralWsDir, { recursive: true, force: true })
    }
  }
}
