import { createHash } from 'node:crypto'

export const CAPABILITY_ROLES = Object.freeze([
  'research_agent',
  'controller',
  'candidate_sandbox',
  'evaluator'
])

export const CAPABILITY_DOMAINS = Object.freeze([
  'workspace_isolation',
  'holdout_isolation',
  'session_store_isolation',
  'network_egress_control',
  'credential_isolation',
  'accounting_completeness'
])

export const CAPABILITY_STATUSES = Object.freeze([
  'verified',
  'best_effort',
  'unverified',
  'unsupported'
])

function sha256Hex(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter(k => value[k] !== undefined).sort()
    return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function entry(status, basis, note) {
  return { status, basis, ...(note ? { note } : {}) }
}

function combineStatuses(statuses) {
  const rank = { unsupported: 0, unverified: 1, best_effort: 2, verified: 3 }
  let worst = 'verified'
  for (const s of statuses) {
    if ((rank[s] ?? 1) < (rank[worst] ?? 3)) worst = s
  }
  return worst
}

export function validateRequiredCapabilities(rawList, label = 'sandbox.requiredCapabilities') {
  if (!Array.isArray(rawList)) {
    throw new Error(`Invalid ${label}: expected array of capability strings`)
  }
  const seen = new Set()
  const out = []
  for (let i = 0; i < rawList.length; i++) {
    const raw = rawList[i]
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new Error(`Invalid ${label}[${i}]: expected non-empty string`)
    }
    const spec = raw.trim()
    if (CAPABILITY_DOMAINS.includes(spec)) {
      if (!seen.has(spec)) {
        seen.add(spec)
        out.push(spec)
      }
      continue
    }
    const dot = spec.indexOf('.')
    if (dot > 0) {
      const role = spec.slice(0, dot)
      const domain = spec.slice(dot + 1)
      if (CAPABILITY_ROLES.includes(role) && CAPABILITY_DOMAINS.includes(domain)) {
        if (!seen.has(spec)) {
          seen.add(spec)
          out.push(spec)
        }
        continue
      }
    }
    throw new Error(
      `Invalid ${label}[${i}] "${spec}": expected a capability domain (${CAPABILITY_DOMAINS.join(', ')}) or <role>.<domain>`
    )
  }
  return out
}

export function assessRoleCapabilities({
  sandboxInfo = null,
  config = null,
  executionMode = 'checkpoint_fork',
  accountingComplete = true,
  vaultProtected = true
} = {}) {
  const backend = sandboxInfo?.backend ?? 'unsafe_local'
  const isolationLevel = sandboxInfo?.isolationLevel ?? 'process_untrusted'
  const isBwrap = backend === 'bwrap' || isolationLevel === 'bwrap_namespace'
  const isContainer = backend === 'container' || isolationLevel === 'container'
  const isFreshContainer = executionMode === 'fresh_episode'
  const isUnimplementedContainer = isContainer && !isFreshContainer
  const isStrongSandbox = isBwrap
  const evalSandboxed = isBwrap || isFreshContainer

  const acctStatus = accountingComplete ? 'verified' : 'unverified'
  const acctBasis = accountingComplete ? 'ledger_complete' : 'incomplete_or_reconciled_unknown'
  const acctNote = accountingComplete
    ? 'All observed arm/judge usage and pricing records are accounted for.'
    : 'At least one run, judge, or reconciled reservation lacks complete usage or cost accounting.'

  const roles = {
    research_agent: {
      workspace_isolation: isStrongSandbox
        ? entry('verified', backend, `Agent executes inside ${backend} namespace.`)
        : isUnimplementedContainer
          ? entry('unsupported', backend, 'Container wrapper for research_agent is not yet implemented in orchestrator.')
          : entry('unverified', backend, 'Agent runs with host process permissions (unsafe_local / process_untrusted).'),
      holdout_isolation: isStrongSandbox
        ? entry('verified', backend, `Vault/Holdout paths are masked by ${backend} mounts.`)
        : isUnimplementedContainer
          ? entry('unsupported', backend, 'Container Holdout masking for research_agent is not yet implemented.')
          : entry('unverified', backend, 'No OS sandbox enforces masking of Holdout files from the research agent.'),
      session_store_isolation: isStrongSandbox
        ? entry('verified', backend, `Session store writes are isolated by ${backend}.`)
        : isUnimplementedContainer
          ? entry('unsupported', backend, 'Container session store isolation for research_agent is not yet implemented.')
          : entry('best_effort', backend, 'Session store separation relies on CLI RPC routing rather than OS isolation.'),
      network_egress_control: entry('unverified', backend, `Backend "${backend}" does not provide verified network egress control.`),
      credential_isolation: isStrongSandbox
        ? entry('verified', backend, 'Sanitized env strips host credentials inside sandbox.')
        : isUnimplementedContainer
          ? entry('unsupported', backend, 'Container credential isolation for research_agent is not yet implemented.')
          : entry('best_effort', backend, 'Env sanitization applies to child processes only; host filesystem credentials remain accessible.'),
      accounting_completeness: entry(acctStatus, acctBasis, acctNote)
    },
    controller: {
      workspace_isolation: entry('verified', 'host_controller', 'Privileged host controller owns archive mutations under .ledger.lock.'),
      holdout_isolation: vaultProtected
        ? entry('verified', 'vault_permissions', 'Vault/Holdout files are restricted to host controller (0700/0600) and excluded from public/.')
        : entry('best_effort', 'vault_permissions', 'Holdout isolation relies on logical projection without verified POSIX mode 0700/0600.'),
      session_store_isolation: entry('verified', 'host_controller', 'Controller mediates session store access via immutable snapshot refs.'),
      network_egress_control: entry('unverified', 'host_controller', 'Host controller egress is outside sandbox control.'),
      credential_isolation: entry('verified', 'host_controller', 'Controller isolates provider credentials from public projections.'),
      accounting_completeness: entry(acctStatus, acctBasis, acctNote)
    },
    candidate_sandbox: {
      workspace_isolation: isFreshContainer
        ? entry('verified', 'harbor-docker', 'Candidate executes in a fresh Docker container per episode.')
        : isStrongSandbox
          ? entry('verified', backend, `Candidate branches execute under ${backend} isolation.`)
          : isUnimplementedContainer
            ? entry('unsupported', backend, 'Container candidate execution is not yet implemented for checkpoint_fork.')
            : entry('unverified', backend, 'Candidate code runs without OS container/namespace isolation.'),
      holdout_isolation: isFreshContainer
        ? entry('verified', 'harbor-docker', 'Holdout tests/solutions are not mounted into candidate containers.')
        : isStrongSandbox
          ? entry('verified', backend, `Candidate cannot read masked Holdout files inside ${backend}.`)
          : isUnimplementedContainer
            ? entry('unsupported', backend, 'Container Holdout masking for candidate branches is not yet implemented.')
            : entry('unverified', backend, 'Candidate process runs on host without OS Holdout masking.'),
      session_store_isolation: isStrongSandbox || isFreshContainer
        ? entry('verified', isFreshContainer ? 'harbor-docker' : backend, 'Candidate runs cannot mutate recorded baseline session stores.')
        : isUnimplementedContainer
          ? entry('unsupported', backend, 'Container session store isolation for candidate branches is not yet implemented.')
          : entry('best_effort', backend, 'Read-only store convention relies on harness/replay flags.'),
      network_egress_control: entry('unverified', backend, 'Candidate network egress is not isolated or firewall-verified.'),
      credential_isolation: isFreshContainer
        ? entry('best_effort', 'harbor-docker', 'Dedicated API key injected per episode; host ~/.dsh is refused.')
        : isStrongSandbox
          ? entry('verified', backend, 'Candidate env is sanitized before execution.')
          : isUnimplementedContainer
            ? entry('unsupported', backend, 'Container credential isolation for candidate branches is not yet implemented.')
            : entry('best_effort', backend, 'Host environment credentials are stripped only on sanitized subprocesses.'),
      accounting_completeness: entry(acctStatus, acctBasis, acctNote)
    },
    evaluator: {
      workspace_isolation: evalSandboxed
        ? entry('verified', isFreshContainer ? 'harbor-docker' : backend, 'Evaluator runs in isolated overlay/container.')
        : isUnimplementedContainer
          ? entry('unsupported', backend, 'Container evaluator execution is not yet implemented for checkpoint_fork.')
          : entry('best_effort', 'clean_env', 'Evaluator uses clean_env/overlay without full OS namespace isolation.'),
      holdout_isolation: vaultProtected
        ? entry('verified', 'vault_permissions', 'Holdout evaluator specs stay inside host vault.')
        : entry('best_effort', 'vault_permissions', 'Holdout evaluator specs rely on logical separation.'),
      session_store_isolation: entry('verified', 'evaluator_readonly', 'Evaluators inspect frozen artifacts and do not mutate replay stores.'),
      network_egress_control: entry('unverified', backend, 'Evaluator network egress is not verified.'),
      credential_isolation: evalSandboxed
        ? entry('verified', isFreshContainer ? 'harbor-docker' : backend, 'Evaluator env excludes provider secrets.')
        : isUnimplementedContainer
          ? entry('unsupported', backend, 'Container credential isolation for evaluators is not yet implemented.')
          : entry('best_effort', 'clean_env', 'clean_env removes common secret env vars but does not block filesystem reads.'),
      accounting_completeness: entry(acctStatus, acctBasis, acctNote)
    }
  }

  const domains = {}
  const unverifiedGaps = []
  for (const domain of CAPABILITY_DOMAINS) {
    const worst = combineStatuses(CAPABILITY_ROLES.map(r => roles[r][domain].status))
    domains[domain] = {
      status: worst,
      roles: Object.fromEntries(CAPABILITY_ROLES.map(r => [r, roles[r][domain].status]))
    }
    if (worst !== 'verified') {
      const affectedRoles = CAPABILITY_ROLES.filter(r => roles[r][domain].status !== 'verified')
      unverifiedGaps.push({
        domain,
        status: worst,
        affectedRoles,
        reason: roles[affectedRoles[0]][domain].note ?? `Capability "${domain}" is ${worst}.`
      })
    }
  }

  const digestPayload = {
    backend,
    isolationLevel,
    executionMode,
    requiredCapabilities: config?.sandbox?.requiredCapabilities ?? [],
    roles,
    domains
  }
  return {
    backend,
    isolationLevel,
    executionMode,
    roles,
    domains,
    unverifiedGaps,
    digest: `sha256:${sha256Hex(canonicalJson(digestPayload))}`
  }
}

export function enforceRequiredCapabilities(capabilities, requiredCapabilities) {
  const reqs = Array.isArray(requiredCapabilities) ? requiredCapabilities : []
  if (reqs.length === 0) return { ok: true, missingCapabilities: [] }
  const missingCapabilities = []
  for (const spec of reqs) {
    const dot = spec.indexOf('.')
    if (dot > 0) {
      const role = spec.slice(0, dot)
      const domain = spec.slice(dot + 1)
      const actual = capabilities?.roles?.[role]?.[domain]?.status ?? 'unverified'
      if (actual !== 'verified') {
        missingCapabilities.push({ capability: spec, status: actual })
      }
    } else {
      const actual = capabilities?.domains?.[spec]?.status ?? 'unverified'
      if (actual !== 'verified') {
        missingCapabilities.push({ capability: spec, status: actual })
      }
    }
  }
  if (missingCapabilities.length > 0) {
    const summary = missingCapabilities.map(m => `${m.capability} (${m.status})`).join(', ')
    const err = new Error(`CAPABILITY_REQUIRED: required runtime capabilities are not verified: ${summary}`)
    err.code = 'CAPABILITY_REQUIRED'
    err.missingCapabilities = missingCapabilities
    throw err
  }
  return { ok: true, missingCapabilities: [] }
}

export function buildEvidenceBinding({
  candidateId = null,
  candidateManifestHash = null,
  baselineId = null,
  baselineManifestHash = null,
  baseContextHash = null,
  executionMode = 'checkpoint_fork',
  split = 'search',
  holdoutDatasetHash = null,
  roleCapabilitiesDigest = null,
  accountingComplete = true,
  verificationEligibility = null,
  knownLimitations = []
} = {}) {
  return {
    schemaVersion: 1,
    candidateId,
    candidateManifestHash,
    baselineId,
    baselineManifestHash,
    baseContextHash,
    executionMode,
    split,
    ...(split === 'holdout' && holdoutDatasetHash ? { holdoutDatasetHash } : {}),
    roleCapabilitiesDigest,
    accountingComplete: Boolean(accountingComplete),
    ...(verificationEligibility ? { verificationEligibility } : {}),
    knownLimitations: Array.isArray(knownLimitations) ? [...new Set(knownLimitations)] : []
  }
}

export function sanitizeEvidenceBindingForPublic(binding) {
  if (!binding || typeof binding !== 'object') return null
  const { holdoutDatasetHash: _holdoutDatasetHash, ...rest } = binding
  return rest
}
