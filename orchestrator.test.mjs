import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import {
  CANDIDATE_STAGES,
  PREFLIGHT_FORMATS,
  PREFLIGHT_WHEN,
  STOP_REASONS,
  admitCandidate,
  assessRoleCapabilities,
  attemptReceiptPath,
  compareParetoPair,
  computeParetoFrontier,
  createArchive,
  createSandboxedReplayInvoke,
  detectSandboxBackend,
  diffCandidates,
  discoverTargets,
  enforceRequiredCapabilities,
  exportCandidate,
  extractCandidateMetrics,
  getLedgerSandboxContext,
  initLedger,
  invoke,
  invokeAsync,
  loadCampaignConfig,
  loadHoldoutConfig,
  maxReplayCallsPerCandidate,
  probeBwrapAvailable,
  queryLedger,
  reconcileLedger,
  registerCandidate,
  resolveHoldoutForArchive,
  runCampaign,
  runEvalStep,
  runPreflightCheck,
  runProposer,
  selectBestCandidate,
  selectParent,
  sendControllerRpc,
  verifyHoldout,
  writeAttemptReceipt
} from './index.mjs'
import { filterAgentRpcRequest } from './sandbox.mjs'
import { isShellExecErrorStatus, resolveWin32Command } from './tools.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const cliPath = join(here, 'cli.mjs')
const replayCli = resolve(here, '..', 'replay', 'cli.mjs')
const replayStream = resolve(here, '..', 'replay', 'test-stream.mjs')

const testQuotaDir = mkdtempSync(join(tmpdir(), 'dsh-orch-test-quota-'))
process.env.DSH_RSI_QUOTA_REGISTRY = join(testQuotaDir, 'rsi-quota-registry.json')
process.on('exit', () => {
  try { rmSync(testQuotaDir, { recursive: true, force: true }) } catch { /* ignore */ }
})

function makeTempDir(prefix = 'dsh-orch-test-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function runCli(args, { input, env } = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    ...(input !== undefined && { input }),
    ...(env && { env: { ...process.env, ...env } })
  })
}

function makeFakeAggregate(groupName, {
  passRate = 1,
  strictPassRate = passRate,
  flaky = false,
  score = null,
  treeSteps = 2,
  treeOutputTokens = 10,
  subagentCount = 1,
  cmpStatus = 'pass',
  basePassRate = 0.5,
  baseScore = null,
  baseTreeSteps = 3,
  baseTreeOutputTokens = 15
} = {}) {
  return {
    schemaVersion: 1,
    producer: 'dsh-agent-rsi/eval',
    action: 'aggregate',
    baseline: 'baseline',
    taskCount: 1,
    taskPassRule: 'all',
    verdict: { status: cmpStatus, score: passRate, explain: `summary ${cmpStatus}` },
    groups: {
      baseline: {
        name: 'baseline',
        taskCount: 1,
        repeatCount: 1,
        binary: { passRate: basePassRate, strictPassRate: basePassRate, flaky: false, wilson95: { low: 0.1, high: 0.9 } },
        scores: { 'verdict.score': { mean: baseScore } },
        resources: {
          steps: { mean: baseTreeSteps },
          'usage.outputTokens': { mean: baseTreeOutputTokens },
          'tree.steps': { mean: baseTreeSteps },
          'tree.usage.outputTokens': { mean: baseTreeOutputTokens },
          'subagents.count': { mean: subagentCount }
        }
      },
      [groupName]: {
        name: groupName,
        taskCount: 1,
        repeatCount: 1,
        binary: { passRate, strictPassRate, flaky, wilson95: { low: 0.2, high: 1 } },
        scores: { 'verdict.score': { mean: score } },
        resources: {
          steps: { mean: treeSteps },
          'usage.outputTokens': { mean: treeOutputTokens },
          'tree.steps': { mean: treeSteps },
          'tree.usage.outputTokens': { mean: treeOutputTokens },
          'subagents.count': { mean: subagentCount }
        }
      }
    },
    comparisons: [
      {
        name: groupName,
        verdict: { status: cmpStatus, score: passRate, explain: `${groupName}: ${cmpStatus}` },
        gates: []
      }
    ]
  }
}

test('loadCampaignConfig validates YAML/JSON, hashes deterministically, and rejects invalid inputs', () => {
  const dir = makeTempDir()
  try {
    const yamlPath = join(dir, 'campaign.yaml')
    writeFileSync(yamlPath, [
      'version: 1',
      'campaign: demo-campaign',
      'tasks:',
      '  - id: t1',
      '    sessionId: session-1',
      '    at: 3',
      '    spec: ./eval.yaml',
      '    targetMode: subagent',
      'candidates:',
      '  - name: cand-a',
      '    hypothesis: concise system prompt',
      '    variant:',
      '      system: Keep concise',
      '      patch: ./patches/a.yml'
    ].join('\n') + '\n')

    const fromFile = loadCampaignConfig(yamlPath)
    assert.equal(fromFile.config.campaign, 'demo-campaign')
    assert.equal(fromFile.config.tasks[0].spec, join(dir, 'eval.yaml'))
    assert.equal(fromFile.config.candidates[0].variant.patch, join(dir, 'patches', 'a.yml'))
    assert.equal(fromFile.config.selectionPolicy, 'pareto')
    assert.match(fromFile.configHash, /^[a-f0-9]{64}$/)

    // Hash invariance across key order
    const inlineA = loadCampaignConfig({
      version: 1,
      campaign: 'h-test',
      tasks: [{ id: 't1', sessionId: 's1', turn: 1, spec: '/x/eval.yaml' }],
      candidates: [{ name: 'c1', variant: { system: 'a', inject: 'b' } }]
    })
    const inlineB = loadCampaignConfig({
      candidates: [{ variant: { inject: 'b', system: 'a' }, name: 'c1' }],
      tasks: [{ spec: '/x/eval.yaml', turn: 1, sessionId: 's1', id: 't1' }],
      campaign: 'h-test',
      version: 1
    })
    const inlineC = loadCampaignConfig({
      candidates: [{ variant: { inject: 'b', system: 'a' }, name: 'c1' }],
      tasks: [{ spec: '/x/eval.yaml', turn: 1, sessionId: 's1', id: 't1' }],
      campaign: 'h-test',
      version: 1,
      budget: { maxRounds: 10, maxCandidates: 50, maxReplayCalls: 200 }
    })
    assert.equal(inlineA.configHash, inlineB.configHash)
    assert.equal(inlineA.configHash, inlineC.configHash)

    // Invalid cases
    assert.throws(() => loadCampaignConfig({ version: 2, campaign: 'x', tasks: [], candidates: [] }), /version/)
    assert.throws(() => loadCampaignConfig({ version: 1, campaign: 'x', extraKey: 1, tasks: [{ id: 't', sessionId: 's', at: 0, spec: 'e' }], candidates: [{ name: 'c', variant: {} }] }), /Unknown/)
    assert.throws(() => loadCampaignConfig({ version: 1, campaign: 'x', tasks: [{ id: 't', sessionId: 's', at: 0, turn: 1, spec: 'e' }], candidates: [{ name: 'c', variant: {} }] }), /exactly one/)
    assert.throws(() => loadCampaignConfig({ version: 1, campaign: 'x', tasks: [{ id: 't', sessionId: 's', at: 0, spec: 'e' }] }), /at least one candidate or a proposer/)
    assert.throws(() => loadCampaignConfig({ version: 1, campaign: 'x', tasks: [{ id: 't', sessionId: 's', at: 0, spec: 'e' }], candidates: [{ name: 'baseline', variant: {} }] }), /baseline/)
    assert.throws(() => loadCampaignConfig({ version: 1, campaign: 'x', tasks: [{ id: 't', sessionId: 's', at: 0, spec: 'e' }], candidates: [{ name: 'seed', variant: {} }] }), /seed/)
    assert.throws(() => loadCampaignConfig({ version: 1, campaign: 'x', tasks: [{ id: 't', sessionId: 's', at: 0, spec: 'e' }], candidates: [{ name: 'c1', parentId: 'later', variant: {} }, { name: 'later', variant: {} }] }), /parentId/)
    assert.throws(() => loadCampaignConfig({ version: 1, campaign: 'x', tasks: [{ id: 't', sessionId: 's', at: 0, spec: 'e' }], candidates: [{ name: 'c', variant: { prompt: 'a', inject: 'b' } }] }), /both/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Pareto frontier preserves null non-dominance and all 4 parent selection policies work', () => {
  const cands = [
    { id: 'seed', parentId: null, status: 'seed', metrics: { passRate: 0.5, score: 0.5, treeSteps: 4, treeOutputTokens: 20 } },
    { id: 'dominated', parentId: 'seed', status: 'admitted', metrics: { passRate: 0.5, score: 0.5, treeSteps: 5, treeOutputTokens: 25 } },
    { id: 'fast', parentId: 'seed', status: 'admitted', metrics: { passRate: 0.7, score: 0.6, treeSteps: 2, treeOutputTokens: 10 } },
    { id: 'accurate', parentId: 'seed', status: 'admitted', metrics: { passRate: 1.0, score: 0.9, treeSteps: 6, treeOutputTokens: 40 } },
    { id: 'missing-tok', parentId: 'seed', status: 'admitted', metrics: { passRate: 0.9, score: 0.8, treeSteps: 1, treeOutputTokens: null } },
    { id: 'rejected-one', parentId: 'seed', status: 'rejected', metrics: { passRate: 1.0, score: 1.0, treeSteps: 1, treeOutputTokens: 1 } }
  ]

  assert.equal(compareParetoPair(cands[2], cands[1]), 'dominates')
  assert.equal(compareParetoPair(cands[2], cands[3]), 'tradeoff')
  assert.equal(compareParetoPair(cands[4], cands[2]), 'incomparable')
  assert.equal(compareParetoPair(
    { metrics: { passRate: 1.0, score: 0.9, treeSteps: 3, treeOutputTokens: null } },
    { metrics: { passRate: 0.9, score: 0.8, treeSteps: 1, treeOutputTokens: 5 } }
  ), 'tradeoff')
  assert.equal(compareParetoPair(
    { metrics: { passRate: 1.0, score: 0.9, treeSteps: 1, treeOutputTokens: null } },
    { metrics: { passRate: 1.0, score: 0.9, treeSteps: 1, treeOutputTokens: 5 } }
  ), 'incomparable')
  assert.equal(compareParetoPair(
    { metrics: { passRate: 1.0, score: null, treeSteps: 2, treeOutputTokens: 10 } },
    { metrics: { passRate: 0.5, score: null, treeSteps: 3, treeOutputTokens: 15 } }
  ), 'dominates')
  assert.equal(compareParetoPair(
    { metrics: { passRate: null, score: null, treeSteps: null, treeOutputTokens: null } },
    { metrics: { passRate: null, score: null, treeSteps: null, treeOutputTokens: null } }
  ), 'incomparable')

  const frontier = computeParetoFrontier(cands)
  assert.ok(frontier.includes('fast'))
  assert.ok(frontier.includes('accurate'))
  assert.ok(frontier.includes('missing-tok'))
  assert.ok(!frontier.includes('dominated'))
  assert.ok(!frontier.includes('rejected-one'))

  assert.equal(selectParent(cands, 'best').id, 'accurate')
  assert.equal(selectParent(cands, 'latest_admitted').id, 'missing-tok')
  assert.equal(selectParent(cands, 'pareto', { round: 0 }).id, 'accurate')
  assert.equal(selectParent(cands, 'pareto', { round: 1 }).id, 'fast')
  assert.equal(selectParent(cands, 'pareto', { round: 2 }).id, 'missing-tok')

  // UCB picks an unvisited equal-passRate candidate over a heavily visited one
  const ucbPool = [
    { id: 'visited', parentId: null, status: 'seed', metrics: { passRate: 0.8 } },
    { id: 'fresh', parentId: 'visited', status: 'admitted', metrics: { passRate: 0.8 } },
    { id: 'child-1', parentId: 'visited', status: 'rejected', metrics: { passRate: 0.2 } },
    { id: 'child-2', parentId: 'visited', status: 'rejected', metrics: { passRate: 0.2 } },
    { id: 'child-3', parentId: 'visited', status: 'rejected', metrics: { passRate: 0.2 } }
  ]
  assert.equal(selectParent(ucbPool, 'explore_ucb').id, 'fresh')
})

test('admitCandidate enforces modes, caps, and returns inconclusive on missing metrics', () => {
  const base = { passRate: 0.5, score: 0.5, treeSteps: 4, treeOutputTokens: 20 }
  assert.equal(admitCandidate({ passRate: 0.8, score: 0.7, treeSteps: 3, treeOutputTokens: 15 }, base, { verdict: { status: 'pass' } }, { mode: 'improve_or_maintain' }).status, 'admitted')
  assert.equal(admitCandidate({ passRate: 0.4, score: 0.7, treeSteps: 3, treeOutputTokens: 15 }, base, { verdict: { status: 'pass' } }, { mode: 'improve_or_maintain' }).status, 'rejected')
  assert.equal(admitCandidate({ passRate: null, score: 0.7, treeSteps: 3, treeOutputTokens: 15 }, base, { verdict: { status: 'pass' } }, { mode: 'improve_or_maintain' }).status, 'inconclusive')
  assert.equal(admitCandidate({ passRate: 0.8, score: 0.7, treeSteps: null, treeOutputTokens: 15 }, base, { verdict: { status: 'pass' } }, { mode: 'pass', maxTreeSteps: 5 }).status, 'inconclusive')
  assert.equal(admitCandidate({ passRate: 0.8, score: 0.7, treeSteps: 6, treeOutputTokens: 15 }, base, { verdict: { status: 'pass' } }, { mode: 'pass', maxTreeSteps: 5 }).status, 'rejected')
  assert.equal(admitCandidate({ passRate: 0.5, score: 0.5, treeSteps: 5, treeOutputTokens: 25 }, base, { verdict: { status: 'pass' } }, { mode: 'pareto_non_dominated' }).status, 'rejected')
  assert.equal(admitCandidate({ passRate: 0.5, score: 0.5, treeSteps: 2, treeOutputTokens: 25 }, base, { verdict: { status: 'pass' } }, { mode: 'pareto_non_dominated' }).status, 'admitted')
})

test('discoverTargets joins inspect --tree with record subagentCheckpoints and surfaces warnings', () => {
  const dir = makeTempDir()
  try {
    const recPath = join(dir, 'record.json')
    writeFileSync(recPath, JSON.stringify({
      id: 'root-1',
      store: '/store',
      subagentCheckpoints: [{ id: 'sub-local', parentSession: 'root-1', depth: 1, seq: 2, turn: 1, step: 1, commit: 'a'.repeat(40) }],
      missingCheckpoints: [{ id: 'sub-miss', seq: 2, error: 'git failed' }]
    }))
    const fakeTools = {
      runReplayJson(req) {
        assert.equal(req.action, 'inspect')
        assert.equal(req.tree, true)
        return {
          id: 'root-1',
          store: '/store',
          count: 6,
          events: [
            { seq: 1, type: 'step/start', turn: 1, step: 1, hasSnapshot: true },
            { seq: 5, type: 'step/end', turn: 1, step: 2, hasSnapshot: true }
          ],
          subagents: {
            accountingComplete: false,
            concurrentWriters: true,
            items: [
              { id: 'sub-local', parentId: 'root-1', depth: 1, name: 'worker', provider: 'spawn', mode: 'continuable', status: 'completed', hasLog: true, concurrentWriters: true, startTree: 'b'.repeat(40), endTree: 'c'.repeat(40) },
              { id: 'sub-ext', parentId: 'root-1', depth: 1, mode: 'external', status: 'incomplete', hasLog: false }
            ]
          },
          graph: { rootId: 'root-1', nodes: [], edges: [] }
        }
      }
    }
    const res = discoverTargets({ recordFile: recPath }, fakeTools)
    assert.equal(res.root.strategy, 'auto')
    assert.equal(res.root.selectedStrategy, 'task_start')
    assert.equal(res.root.recommendedTarget.at, 1)
    assert.equal(res.root.candidates.last_end.seq, 5)
    assert.equal(res.summary.subagentCount, 2)
    assert.equal(res.summary.replayableSubagents, 1)
    assert.equal(res.subagents[0].replayable, true)
    assert.equal(res.subagents[0].recommendedTarget.sessionId, 'sub-local')
    assert.equal(res.subagents[0].recommendedTarget.targetMode, 'subagent')
    assert.equal(res.subagents[1].replayable, false)
    assert.ok(res.warnings.some(w => w.includes('accounting is incomplete')))
    assert.ok(res.warnings.some(w => w.includes('Concurrent')))
    assert.ok(res.warnings.some(w => w.includes('sub-miss')))
    assert.ok(res.warnings.some(w => w.includes('sub-ext')))

    // Missing accountingComplete stays null instead of coercing to true
    const nullDisc = discoverTargets({ id: 'root-2' }, {
      runReplayJson: () => ({ id: 'root-2', count: 1, events: [] })
    })
    assert.equal(nullDisc.summary.accountingComplete, null)
    assert.equal(nullDisc.root.recommendedTarget, null)
    assert.equal(nullDisc.root.selectedStrategy, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('discoverTargets selects before_delegation/task_start/before_failure/last_end properly and warns on post-completion last_end', async () => {
  const { parseArgs, invoke } = await import('./cli.mjs')

  // 1. Multi-agent: step 1 reads (step/end seq 6), step 2 delegates (subagent/catalog seq 9), turn ends at seq 30
  const multiEvents = [
    { seq: 1, type: 'step/start', turn: 1, step: 1, hasSnapshot: true },
    { seq: 3, type: 'tool/call', turn: 1, step: 1, tool: 'read' },
    { seq: 6, type: 'step/end', turn: 1, step: 1, hasSnapshot: true },
    { seq: 7, type: 'step/start', turn: 1, step: 2, hasSnapshot: true },
    { seq: 9, type: 'subagent/catalog', turn: 1, step: 2 },
    { seq: 29, type: 'step/end', turn: 1, step: 3, hasSnapshot: true },
    { seq: 30, type: 'turn/end', turn: 1, reason: 'completed' }
  ]
  const multiTools = { runReplayJson: () => ({ id: 'm1', store: '/s', count: 31, events: multiEvents, graph: { rootId: 'm1', nodes: [], edges: [{ from: 'm1', to: 'c1', parentSeq: 9 }] } }) }
  const autoMulti = discoverTargets({ id: 'm1' }, multiTools)
  assert.equal(autoMulti.root.selectedStrategy, 'before_delegation')
  assert.equal(autoMulti.root.recommendedTarget.at, 6)
  assert.equal(autoMulti.root.candidates.task_start.seq, 1)
  assert.equal(autoMulti.root.candidates.before_delegation.seq, 6)
  assert.equal(autoMulti.root.candidates.last_end.seq, 29)
  assert.equal(autoMulti.root.candidates.before_failure, null)

  // Explicit last_end warns about final completion inheriting prior results
  const tailMulti = discoverTargets({ id: 'm1', strategy: 'last_end' }, multiTools)
  assert.equal(tailMulti.root.selectedStrategy, 'last_end')
  assert.equal(tailMulti.root.recommendedTarget.at, 29)
  assert.ok(tailMulti.warnings.some(w => w.includes('final completion')))

  // 2. Delegation in step 1: before_delegation resolves to step/start (step 1)
  const step1DelTools = {
    runReplayJson: () => ({
      id: 'm2',
      store: '/s',
      count: 10,
      events: [
        { seq: 1, type: 'step/start', turn: 1, step: 1, hasSnapshot: true },
        { seq: 3, type: 'tool/call', turn: 1, step: 1, tool: 'subagent' },
        { seq: 8, type: 'step/end', turn: 1, step: 1, hasSnapshot: true }
      ]
    })
  }
  const step1Del = discoverTargets({ id: 'm2' }, step1DelTools)
  assert.equal(step1Del.root.selectedStrategy, 'before_delegation')
  assert.equal(step1Del.root.recommendedTarget.at, 1)

  // 3. Single-agent with tool failure: auto picks task_start, before_failure picks seq 4, before_delegation is null + warning
  const singleTools = {
    runReplayJson: () => ({
      id: 's1',
      store: '/s',
      count: 12,
      events: [
        { seq: 1, type: 'step/start', turn: 1, step: 1, hasSnapshot: true },
        { seq: 4, type: 'step/end', turn: 1, step: 1, hasSnapshot: true },
        { seq: 5, type: 'tool/result', turn: 1, step: 2, failed: true },
        { seq: 10, type: 'step/end', turn: 1, step: 2, hasSnapshot: true },
        { seq: 11, type: 'turn/end', turn: 1, reason: 'completed' }
      ]
    })
  }
  const autoSingle = discoverTargets({ id: 's1' }, singleTools)
  assert.equal(autoSingle.root.selectedStrategy, 'task_start')
  assert.equal(autoSingle.root.recommendedTarget.at, 1)
  const failSingle = discoverTargets({ id: 's1', strategy: 'before_failure' }, singleTools)
  assert.equal(failSingle.root.selectedStrategy, 'before_failure')
  assert.equal(failSingle.root.recommendedTarget.at, 4)
  const noDel = discoverTargets({ id: 's1', strategy: 'before_delegation' }, singleTools)
  assert.equal(noDel.root.selectedStrategy, null)
  assert.equal(noDel.root.recommendedTarget, null)
  assert.ok(noDel.warnings.some(w => w.includes('No before_delegation checkpoint')))

  assert.throws(() => discoverTargets({ id: 's1', strategy: 'bogus' }, singleTools), /Invalid strategy/)

  // 3b. Turn 2 step/start (step: 1) wakeup must NOT be treated as task_start or before_failure
  const wakeupTools = {
    runReplayJson: () => ({
      id: 'w1',
      store: '/s',
      count: 15,
      events: [
        { seq: 1, type: 'step/start', turn: 1, step: 1, hasSnapshot: false },
        { seq: 6, type: 'step/end', turn: 1, step: 1, hasSnapshot: true },
        { seq: 7, type: 'turn/end', turn: 1, reason: 'completed' },
        { seq: 8, type: 'step/start', turn: 2, step: 1, hasSnapshot: true },
        { seq: 10, type: 'tool/result', turn: 2, step: 1, failed: true },
        { seq: 12, type: 'step/end', turn: 2, step: 1, hasSnapshot: true }
      ]
    })
  }
  const wakeupRes = discoverTargets({ id: 'w1', strategy: 'before_failure' }, wakeupTools)
  assert.equal(wakeupRes.root.candidates.task_start, null)
  assert.equal(wakeupRes.root.selectedStrategy, 'before_failure')
  assert.equal(wakeupRes.root.recommendedTarget.at, 6) // Turn 1 step/end, NOT Turn 2 step/start (seq 8)

  // 4. CLI parseArgs / invoke accepts --strategy and rejects unknown field
  const parsed = parseArgs(['discover', '--id', 'm1', '--strategy', 'before_delegation'])
  assert.equal(parsed.strategy, 'before_delegation')
  const viaCli = invoke(parsed, { tools: multiTools })
  assert.equal(viaCli.root.selectedStrategy, 'before_delegation')
  assert.throws(() => invoke({ action: 'discover', id: 'm1', bogus: true }, { tools: multiTools }), /Unknown field/)
})

test('parseWin32Shim and buildWin32CmdInvocation handle npm shims and spaced Desktop wrappers', async () => {
  const { parseWin32Shim, buildWin32CmdInvocation } = await import('./tools.mjs')
  const npmDir = join(tmpdir(), 'dsh-npm-bin')
  const npmShim = [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    '"%_prog%"  "%dp0%\\node_modules\\@dsh-agent-rsi\\replay\\cli.mjs" %*'
  ].join('\r\n')
  const parsed = parseWin32Shim(join(npmDir, 'dsh-replay.cmd'), npmShim)
  assert.equal(parsed, resolve(npmDir, 'node_modules/@dsh-agent-rsi/replay/cli.mjs'))

  const basedirShim = '"%basedir%\\node_modules\\@dsh-agent-rsi\\eval\\cli.mjs"'
  assert.equal(parseWin32Shim(join(npmDir, 'dsh-eval.cmd'), `node ${basedirShim}`), resolve(npmDir, 'node_modules/@dsh-agent-rsi/eval/cli.mjs'))

  // REM comments, :: comments, and fixed wrapper flags must NOT match parseWin32Shim
  assert.equal(parseWin32Shim(join(npmDir, 'p.cmd'), 'REM node "%~dp0\\old.mjs" %*\r\n"C:\\app.exe" %*'), null)
  assert.equal(parseWin32Shim(join(npmDir, 'p.cmd'), ':: node "%~dp0\\old.mjs" %*\r\n"C:\\app.exe" %*'), null)
  assert.equal(parseWin32Shim(join(npmDir, 'p.cmd'), '@echo off\r\nnode "%~dp0\\proposer.mjs" --preset fast %*'), null)

  // Desktop wrapper without Node shim returns null -> falls back to cmd.exe invocation
  assert.equal(parseWin32Shim('C:\\Program Files\\DeepSeek\\dsh.cmd', '@echo off\r\n"C:\\Program Files\\DeepSeek\\DeepSeek.exe" %*\r\n'), null)

  const inv = buildWin32CmdInvocation('C:\\Program Files\\DeepSeek\\dsh.cmd', ['--version', '100%'])
  assert.equal(inv.windowsVerbatimArguments, true)
  assert.deepEqual(inv.args.slice(0, 3), ['/d', '/s', '/c'])
  assert.equal(inv.args[3], '""C:\\Program Files\\DeepSeek\\dsh.cmd" "--version" "100"^%"""')

  // Backslashes immediately before % must be doubled to prevent CommandLineToArgvW quote inversion
  const pctInv = buildWin32CmdInvocation('dsh.cmd', ['C:\\dir\\%x --injected'])
  assert.equal(pctInv.args[3], '""dsh.cmd" "C:\\dir\\\\"^%"x --injected""')

  assert.throws(() => buildWin32CmdInvocation('dsh.cmd', ['bad"arg']), /Invalid Windows command argument/)
  assert.throws(() => buildWin32CmdInvocation('dsh.cmd', ['bad\narg']), /Invalid Windows command argument/)
  assert.throws(() => buildWin32CmdInvocation('dsh.cmd', ['bad\0arg']), /Invalid Windows command argument/)

  // Custom ComSpec env forwarded
  const customComSpec = buildWin32CmdInvocation('dsh.cmd', ['--version'], { env: { ComSpec: 'C:\\custom\\cmd.exe' } })
  assert.equal(customComSpec.command, 'C:\\custom\\cmd.exe')

  // Real temp .cmd/.exe resolution with platform: 'win32'
  const winDir = makeTempDir('dsh-win32-shim-')
  try {
    const target = join(winDir, 'node_modules', '@dsh-agent-rsi', 'replay', 'cli.mjs')
    mkdirSync(join(winDir, 'node_modules', '@dsh-agent-rsi', 'replay'), { recursive: true })
    writeFileSync(target, 'export {}\n')
    writeFileSync(join(winDir, 'dsh-replay.cmd'), npmShim)
    const hit = resolveWin32Command(join(winDir, 'dsh-replay'), ['--json'], { platform: 'win32' })
    assert.deepEqual(hit, { command: process.execPath, args: [target, '--json'], windowsVerbatimArguments: false })
    rmSync(target)
    const fallback = resolveWin32Command(join(winDir, 'dsh-replay.cmd'), ['--json'], { platform: 'win32' })
    assert.equal(fallback.windowsVerbatimArguments, true)
    writeFileSync(join(winDir, 'dsh-replay.exe'), '')
    const exeHit = resolveWin32Command(join(winDir, 'dsh-replay'), ['--json'], { platform: 'win32' })
    assert.equal(exeHit.command, join(winDir, 'dsh-replay.exe'))
  } finally {
    rmSync(winDir, { recursive: true, force: true })
  }

  // Non-win32 returns null
  assert.equal(resolveWin32Command('dsh', ['--version'], { platform: 'linux' }), null)
})

test('runCampaign executes static batch + real external proposer loop, inherits variants, isolates reader errors, and retries errors on --resume', () => {
  const dir = makeTempDir()
  try {
    const archiveDir = join(dir, 'archive')
    const proposerScript = join(dir, 'proposer.mjs')
    writeFileSync(proposerScript, [
      "import { readFileSync } from 'node:fs'",
      "const req = JSON.parse(readFileSync(0, 'utf8'))",
      "if (req.round === 1) {",
      "  console.log(JSON.stringify({ proposals: [{ name: 'prop-r1', hypothesis: 'round 1 idea', variant: { system: 'R1' } }, { name: 'static-1', variant: { system: 'DUP' } }] }))",
      "} else {",
      "  console.log(JSON.stringify({ proposals: [], stop: true, reason: 'done exploring' }))",
      "}"
    ].join('\n'))

    const loaded = loadCampaignConfig({
      version: 1,
      campaign: 'loop-test',
      seedVariant: { model: 'seed-model', reasoningEffort: 'low' },
      tasks: [{ id: 't1', sessionId: 's1', at: 1, spec: '/tmp/spec.yaml', targetMode: 'subagent' }],
      candidates: [{ name: 'static-1', hypothesis: 'seed batch', variant: { system: 'S1' } }],
      proposer: { command: [process.execPath, proposerScript], maxProposalsPerRound: 2 },
      admission: { mode: 'improve_or_maintain' },
      reports: { enabled: true, formats: ['html', 'md'] },
      budget: { maxRounds: 3, maxCandidates: 5, maxReplayCalls: 10, maxConsecutiveErrors: 2 }
    })

    const replayRequests = []
    const fakeTools = {
      runReplayJson(req) {
        replayRequests.push(req)
        return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, arms: req.variants.map(v => ({ name: v.name, status: 'completed' })), comparison: { baseline: 'baseline', deltas: [] } }
      },
      runEvalJson(req) {
        if (req.action === 'compare') {
          return { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare', task: 't1', baseline: 'baseline', verdict: { status: 'pass', score: 1, explain: 'ok' }, arms: [], comparisons: [] }
        }
        const idx = fakeCalls.evalAggCount++
        const name = idx === 0 ? 'static-1' : 'prop-r1'
        return makeFakeAggregate(name, { passRate: idx === 0 ? 0.7 : 1.0, score: idx === 0 ? 0.7 : 0.95, treeSteps: idx === 0 ? 3 : 2, treeOutputTokens: idx === 0 ? 12 : 8 })
      },
      runReader(artifact, { out }) {
        if (out.includes('static-1')) throw new Error('reader boom')
        writeFileSync(out, `rendered ${artifact.action}`)
        return out
      },
      runProposer
    }
    const fakeCalls = { evalAggCount: 0 }

    const res = runCampaign(loaded, { archiveDir, tools: fakeTools })
    assert.equal(res.status, 'completed')
    assert.equal(res.stopReason, 'converged')
    assert.equal(res.candidateCount, 3) // seed + static-1 + prop-r1 (duplicate static-1 skipped)
    assert.equal(res.bestCandidateId, 'prop-r1')

    // [P1] Variant inheritance: static-1 inherits seedVariant.model and reasoningEffort
    assert.equal(replayRequests[0].variants[0].model, 'seed-model')
    assert.equal(replayRequests[0].variants[1].model, 'seed-model')
    assert.equal(replayRequests[0].variants[1].system, 'S1')
    assert.equal(replayRequests[1].variants[1].model, 'seed-model')
    assert.equal(replayRequests[1].variants[1].system, 'R1')

    // [P1] Reader failure does not flip admitted candidate to error
    const staticCand = res.candidates.find(c => c.id === 'static-1')
    assert.equal(staticCand.status, 'admitted')
    assert.match(staticCand.reportError, /reader boom/)

    // [Nit] Report key matches filename
    const propCand = res.candidates.find(c => c.id === 'prop-r1')
    assert.ok(propCand.reports['t1.replay-compare.html'].endsWith('t1.replay-compare.html'))
    assert.ok(existsSync(join(archiveDir, 'summary.md')))
    assert.ok(existsSync(join(archiveDir, 'events.jsonl')))
    assert.ok(existsSync(join(archiveDir, 'candidates', 'prop-r1', 'reports', 'aggregate.html')))
    assert.ok(existsSync(join(archiveDir, 'rounds', '1', 'proposer-output.json')))

    // Reject unknown --json fields like typo "resum"
    const typoJson = runCli(['--json'], { input: JSON.stringify({ action: 'run', config: {}, archive: archiveDir, resum: true }) })
    assert.equal(typoJson.status, 1)
    assert.match(JSON.parse(typoJson.stdout).error.message, /Unknown field "resum"/)

    // Reject non-string proposal hypothesis
    const badProp = join(dir, 'bad-proposer.mjs')
    writeFileSync(badProp, 'console.log(JSON.stringify({ proposals: [{ name: "x", hypothesis: 123, variant: {} }] }))')
    assert.throws(() => runProposer({}, { command: [process.execPath, badProp] }), /hypothesis/)

    // Resume rejects mismatched configHash
    const otherLoaded = loadCampaignConfig({
      version: 1,
      campaign: 'loop-test-other',
      tasks: [{ id: 't1', sessionId: 's1', at: 1, spec: '/tmp/spec.yaml' }],
      candidates: [{ name: 'static-1', variant: { system: 'S1' } }]
    })
    assert.throws(() => createArchive(archiveDir, { campaign: 'loop-test-other', configHash: otherLoaded.configHash, resume: true }), /configHash mismatch/)

    // CLI status & report & invalid JSON envelope
    const statusRes = runCli(['status', '--archive', archiveDir])
    assert.equal(statusRes.status, 0, statusRes.stderr)
    const statusBody = JSON.parse(statusRes.stdout)
    assert.equal(statusBody.producer, 'dsh-agent-rsi/orchestrator')
    assert.equal(statusBody.bestCandidateId, 'prop-r1')

    const reportOut = join(dir, 'custom-summary.md')
    const reportRes = runCli(['report', '--archive', archiveDir, '--out', reportOut])
    assert.equal(reportRes.status, 0, reportRes.stderr)
    assert.ok(readFileSync(reportOut, 'utf8').includes('prop-r1'))

    const badJson = runCli(['--json'], { input: '{bad' })
    assert.equal(badJson.status, 1)
    assert.equal(JSON.parse(badJson.stdout).producer, 'dsh-agent-rsi/orchestrator')

    // [P1] Consecutive errors stop reason + --resume resets consecutiveErrors and retries errored candidates
    const errArchive = join(dir, 'err-archive')
    const errLoaded = loadCampaignConfig({
      version: 1,
      campaign: 'err-test',
      tasks: [{ id: 't1', sessionId: 's1', at: 1, spec: '/tmp/spec.yaml' }],
      candidates: [
        { name: 'c1', variant: { system: '1' } },
        { name: 'c2', variant: { system: '2' } },
        { name: 'c3', variant: { system: '3' } }
      ],
      budget: { maxConsecutiveErrors: 2, maxReplayCalls: 10 }
    })
    const errRes = runCampaign(errLoaded, {
      archiveDir: errArchive,
      tools: { ...fakeTools, runReplayJson() { throw new Error('boom') } }
    })
    assert.equal(errRes.status, 'error')
    assert.equal(errRes.stopReason, 'consecutive_errors')
    assert.equal(errRes.budgetUsed.candidates, 2)

    let retryIdx = 0
    const resumedRes = runCampaign(errLoaded, {
      archiveDir: errArchive,
      resume: true,
      tools: {
        ...fakeTools,
        runReplayJson: req => ({ schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, arms: req.variants.map(v => ({ name: v.name, status: 'completed' })), comparison: { baseline: 'baseline', deltas: [] } }),
        runEvalJson: req => req.action === 'compare'
          ? { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare', task: 't1', baseline: 'baseline', verdict: { status: 'pass', score: 1, explain: 'ok' }, arms: [], comparisons: [] }
          : makeFakeAggregate(['c1', 'c2', 'c3'][retryIdx++], { passRate: 1 }),
        runReader: (_a, { out }) => (writeFileSync(out, 'ok'), out)
      }
    })
    assert.equal(resumedRes.status, 'completed')
    assert.equal(resumedRes.candidateCount, 4) // seed + c1 + c2 + c3 (no duplicates!)
    assert.equal(resumedRes.candidates.filter(c => c.status === 'admitted').length, 3)

    // maxReplayCalls cap
    const capArchive = join(dir, 'cap-archive')
    const capLoaded = loadCampaignConfig({
      version: 1,
      campaign: 'cap-test',
      tasks: [{ id: 't1', sessionId: 's1', at: 1, spec: '/tmp/spec.yaml' }],
      candidates: [
        { name: 'c1', variant: { system: '1' } },
        { name: 'c2', variant: { system: '2' } }
      ],
      budget: { maxReplayCalls: 1 }
    })
    const capRes = runCampaign(capLoaded, {
      archiveDir: capArchive,
      tools: {
        ...fakeTools,
        runEvalJson: req => req.action === 'compare'
          ? { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare', task: 't1', baseline: 'baseline', verdict: { status: 'pass', score: 1, explain: 'ok' }, arms: [], comparisons: [] }
          : makeFakeAggregate('c1', { passRate: 1 }),
        runReader: (_a, { out }) => (writeFileSync(out, 'ok'), out)
      }
    })
    assert.equal(capRes.stopReason, 'budget_exhausted')
    assert.equal(capRes.budgetUsed.replayCalls, 1)

    const raisedLoaded = loadCampaignConfig({
      version: 1,
      campaign: 'cap-test',
      tasks: [{ id: 't1', sessionId: 's1', at: 1, spec: '/tmp/spec.yaml' }],
      candidates: [
        { name: 'c1', variant: { system: '1' } },
        { name: 'c2', variant: { system: '2' } }
      ],
      budget: { maxReplayCalls: 5 }
    })
    const raisedRes = runCampaign(raisedLoaded, {
      archiveDir: capArchive,
      resume: true,
      tools: {
        ...fakeTools,
        runEvalJson: req => req.action === 'compare'
          ? { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare', task: 't1', baseline: 'baseline', verdict: { status: 'pass', score: 1, explain: 'ok' }, arms: [], comparisons: [] }
          : makeFakeAggregate('c2', { passRate: 1 }),
        runReader: (_a, { out }) => (writeFileSync(out, 'ok'), out)
      }
    })
    assert.equal(raisedRes.stopReason, 'completed')
    assert.equal(raisedRes.budgetUsed.replayCalls, 2)
    assert.equal(raisedRes.candidateCount, 3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('extractCandidateMetrics strictly preserves null and partial missing > 0 without falling back to root', () => {
  const agg = makeFakeAggregate('cand-x', { passRate: 0.5, score: null, treeSteps: null, treeOutputTokens: null })
  // Root counters exist (2 / 10), but tree accounting is null -> MUST remain null!
  agg.groups['cand-x'].resources.steps = { mean: 2, missing: 0 }
  agg.groups['cand-x'].resources['usage.outputTokens'] = { mean: 10, missing: 0 }
  const m = extractCandidateMetrics(agg, 'cand-x')
  assert.equal(m.passRate, 0.5)
  assert.equal(m.score, null)
  assert.equal(m.steps, 2)
  assert.equal(m.outputTokens, 10)
  assert.equal(m.treeSteps, null)
  assert.equal(m.treeOutputTokens, null)

  // Partial missing > 0 mean must also become null
  const partialAgg = makeFakeAggregate('cand-p', { passRate: 1, treeSteps: 2, treeOutputTokens: 5 })
  partialAgg.groups['cand-p'].resources['tree.steps'] = { mean: 2, missing: 1 }
  const pm = extractCandidateMetrics(partialAgg, 'cand-p')
  assert.equal(pm.treeSteps, null)

  // When tree.* series is completely absent (legacy single-agent), root fallback applies
  const rootOnlyAgg = makeFakeAggregate('cand-r', { passRate: 1, treeSteps: 4, treeOutputTokens: 12 })
  delete rootOnlyAgg.groups['cand-r'].resources['tree.steps']
  delete rootOnlyAgg.groups['cand-r'].resources['tree.usage.outputTokens']
  const rm = extractCandidateMetrics(rootOnlyAgg, 'cand-r')
  assert.equal(rm.treeSteps, 4)
  assert.equal(rm.treeOutputTokens, 12)
})

const hasSiblingEvalAndReader =
  existsSync(resolve(here, '..', 'eval', 'cli.mjs')) &&
  existsSync(resolve(here, '..', 'reader', 'bin', 'cli.mjs'))

test('integration (no dsh): real eval/cli.mjs and reader/bin/cli.mjs handle 2 tasks x repeats=2 and baselineMode=parent', { skip: !hasSiblingEvalAndReader }, async () => {
  const { runEvalJson, runReader } = await import('./tools.mjs')
  const dir = makeTempDir('dsh-orch-eval-int-')
  try {
    const specPath = join(dir, 'eval.yaml')
    writeFileSync(specPath, [
      'version: 1',
      'task: int-task',
      'evaluators:',
      '  - id: completed',
      '    type: metric',
      '    field: status',
      '    equals: completed',
      '    required: true',
      '  - id: has-ok',
      '    type: metric',
      '    field: finalText',
      '    contains: ok',
      '    required: true'
    ].join('\n') + '\n')

    const loaded = loadCampaignConfig({
      version: 1,
      campaign: 'real-eval-int',
      repeats: 2,
      baselineMode: 'parent',
      seedVariant: { system: 'SEED' },
      tasks: [
        { id: 't1', sessionId: 's1', at: 1, spec: specPath },
        { id: 't2', sessionId: 's2', at: 1, spec: specPath }
      ],
      candidates: [
        { name: 'c1', hypothesis: 'first', variant: { inject: 'H1' } },
        { name: 'c2', hypothesis: 'child of c1', parentId: 'c1', variant: { reasoningEffort: 'low' } },
        { name: 'c-fail', hypothesis: 'regresses t2', parentId: 'c1', variant: { system: 'BAD' } }
      ],
      admission: { mode: 'improve_or_maintain' },
      reports: { enabled: true, formats: ['html', 'md'] }
    })

    let seq = 0
    const fakeReplay = req => {
      const treatName = req.variants[1].name
      const arms = []
      for (const v of req.variants) {
        for (let r = 1; r <= req.repeats; r++) {
          const isFail = v.name === 'c-fail' && req.id === 's2'
          arms.push({
            name: `${v.name}-${r}`,
            group: v.name,
            repeat: r,
            id: `sess-${++seq}`,
            status: 'completed',
            finalText: isFail ? 'missing marker' : (v.name === treatName ? 'ok improved' : 'ok base'),
            steps: 1,
            modelCalls: 1,
            toolCalls: 0,
            toolErrors: 0,
            durationMs: 10,
            usage: { inputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, reasoningTokens: 0 },
            tree: { steps: 2, modelCalls: 2, toolCalls: 1, toolErrors: 0, usage: { inputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 4, reasoningTokens: 1 } },
            subagents: { count: 1, activations: 1, maxDepth: 1, failed: 0, accountingComplete: true, concurrentWriters: false }
          })
        }
      }
      return {
        schemaVersion: 1,
        producer: 'dsh-agent-rsi/replay',
        action: 'compare',
        parent: req.id,
        at: req.at,
        boundary: 'step/end',
        repeats: req.repeats,
        arms,
        comparison: { baseline: arms[0].name, deltas: [] }
      }
    }

    const res = runCampaign(loaded, {
      archiveDir: join(dir, 'archive'),
      tools: { runReplayJson: fakeReplay, runEvalJson, runReader, runProposer }
    })
    assert.equal(res.status, 'completed')
    assert.equal(res.candidates.length, 4)
    const c1 = res.candidates.find(c => c.id === 'c1')
    const c2 = res.candidates.find(c => c.id === 'c2')
    const cFail = res.candidates.find(c => c.id === 'c-fail')
    assert.equal(c1.status, 'admitted')
    assert.equal(c1.metrics.taskCount, 2)
    assert.equal(c1.metrics.repeatCount, 4)
    assert.equal(c1.metrics.treeSteps, 2)
    assert.equal(c2.baselineId, 'c1')
    assert.equal(c2.variant.system, 'SEED')
    assert.equal(c2.variant.inject, 'H1')
    assert.equal(c2.variant.reasoningEffort, 'low')
    assert.equal(cFail.status, 'rejected')
    assert.equal(cFail.metrics.passRate, 0.5)
    assert.ok(existsSync(join(dir, 'archive', 'candidates', 'c2', 'reports', 'aggregate.html')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function detectDsh() {
  const bin = process.env.DSH_BIN || 'dsh'
  const opts = { encoding: 'utf8', windowsHide: true }
  if (process.platform === 'win32') {
    const resolved = resolveWin32Command(bin, ['--version'])
    if (resolved) {
      return spawnSync(resolved.command, resolved.args, {
        ...opts,
        ...(resolved.windowsVerbatimArguments && { windowsVerbatimArguments: true })
      }).status === 0
    }
  }
  return spawnSync(bin, ['--version'], opts).status === 0
}
const hasDsh = detectDsh()
const canRunE2e = hasDsh && existsSync(replayCli) && existsSync(replayStream) && hasSiblingEvalAndReader

test('end-to-end: discover subagent target, run orchestrator with real dsh-replay/dsh-eval/dsh-reader and proposer', { skip: !canRunE2e }, () => {
  const sbRoot = makeTempDir('dsh-replay-test-orch-')
  try {
    const home = join(sbRoot, 'home')
    const source = join(sbRoot, 'repo')
    const store = join(sbRoot, 'store')
    const archiveDir = join(sbRoot, 'archive')
    mkdirSync(join(home, 'profiles', 'headless'), { recursive: true })
    mkdirSync(source, { recursive: true })
    const streamPath = replayStream.replaceAll('\\', '/')
    writeFileSync(join(home, 'profiles', 'headless', 'cordis.patch.yml'), [
      '- id: agent-default-model',
      '  config:',
      '    provider: replay-offline',
      '    model: fixture',
      '- insert:',
      '    - id: test-stream',
      `      name: '${streamPath}'`
    ].join('\n') + '\n')

    const cleanEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k) && k !== 'DSH_REPLAY_STORE' && k !== 'DSH_REPLAY_COMMAND')
    )
    const git = args => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=', '-c', 'commit.gpgSign=false', ...args], {
      cwd: source,
      encoding: 'utf8',
      env: { ...cleanEnv, GIT_AUTHOR_NAME: 'T', GIT_COMMITTER_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_EMAIL: 't@t' }
    })
    git(['init', '-b', 'main'])
    writeFileSync(join(source, 'example.txt'), 'first\n')
    git(['add', '.'])
    git(['commit', '-m', 'init'])

    const recRun = spawnSync(process.execPath, [replayCli, 'record', 'DELEGATE_SUBAGENT', '--store', store], {
      cwd: source,
      env: { ...cleanEnv, DSH_HOME: home },
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024
    })
    assert.equal(recRun.status, 0, recRun.stderr || recRun.stdout)
    const recPath = join(sbRoot, 'recorded.json')
    writeFileSync(recPath, recRun.stdout, 'utf8')

    // 1. Discover replayable isolated subagent target via CLI
    const discRes = runCli(['discover', '--record', recPath, '--store', store], { env: { DSH_HOME: home } })
    assert.equal(discRes.status, 0, discRes.stderr || discRes.stdout)
    const disc = JSON.parse(discRes.stdout)
    assert.equal(disc.schemaVersion, 1)
    assert.equal(disc.producer, 'dsh-agent-rsi/orchestrator')
    assert.equal(disc.summary.replayableSubagents, 1)
    const target = disc.subagents[0].recommendedTarget
    assert.equal(target.targetMode, 'subagent')

    // 2. Write real eval spec requiring the proposer's [TAG] prefix on isolated subagent output
    const specPath = join(sbRoot, 'eval.yaml')
    writeFileSync(specPath, [
      'version: 1',
      'task: subagent-tag',
      'evaluators:',
      '  - id: completed',
      '    type: metric',
      '    field: status',
      '    equals: completed',
      '    required: true',
      '  - id: has-tag',
      '    type: metric',
      '    field: finalText',
      '    contains: "[TAG] worker-verified-result"',
      '    required: true'
    ].join('\n') + '\n')

    const proposerScript = join(sbRoot, 'proposer.mjs')
    writeFileSync(proposerScript, [
      "import { readFileSync } from 'node:fs'",
      "const req = JSON.parse(readFileSync(0, 'utf8'))",
      "if (req.round === 1) {",
      "  console.log(JSON.stringify({ proposals: [{ name: 'tagged', hypothesis: 'add PREFIX_TAG directive', variant: { system: 'PREFIX_TAG: hi' } }] }))",
      "} else {",
      "  console.log(JSON.stringify({ proposals: [], stop: true, reason: 'target achieved' }))",
      "}"
    ].join('\n'))

    const cfgPath = join(sbRoot, 'campaign.yaml')
    writeFileSync(cfgPath, [
      'version: 1',
      'campaign: real-subagent-rsi',
      'tasks:',
      '  - id: sub-t1',
      `    sessionId: ${target.sessionId}`,
      `    at: ${target.at}`,
      `    store: ${store}`,
      `    spec: ${specPath}`,
      '    maxSteps: 3',
      '    targetMode: subagent',
      'proposer:',
      `  command: ["${process.execPath.replaceAll('\\', '/')}", "${proposerScript.replaceAll('\\', '/')}"]`,
      '  maxProposalsPerRound: 1',
      'admission:',
      '  mode: pass',
      'reports:',
      '  enabled: true',
      '  formats: [html, md]',
      'budget:',
      '  maxRounds: 2',
      '  maxCandidates: 3',
      '  maxReplayCalls: 4'
    ].join('\n') + '\n')

    const runRes = runCli(['run', '--config', cfgPath, '--archive', archiveDir], {
      env: { ...cleanEnv, DSH_HOME: home }
    })
    assert.equal(runRes.status, 0, runRes.stderr || runRes.stdout)
    const runBody = JSON.parse(runRes.stdout)
    assert.equal(runBody.status, 'completed')
    assert.equal(runBody.stopReason, 'converged')
    assert.equal(runBody.bestCandidateId, 'tagged')
    const taggedCand = runBody.candidates.find(c => c.id === 'tagged')
    assert.equal(taggedCand.status, 'admitted')
    assert.equal(taggedCand.metrics.passRate, 1)

    const replayCmp = JSON.parse(readFileSync(join(archiveDir, 'candidates', 'tagged', 'tasks', 'sub-t1', 'replay-compare.json'), 'utf8'))
    assert.equal(replayCmp.arms[0].validity, 'isolated_subagent_start')
    assert.equal(replayCmp.arms[1].finalText, '[TAG] worker-verified-result')
    assert.ok(existsSync(join(archiveDir, 'candidates', 'tagged', 'reports', 'aggregate.html')))
    assert.ok(existsSync(join(archiveDir, 'candidates', 'tagged', 'reports', 'aggregate.md')))
    assert.ok(existsSync(join(archiveDir, 'candidates', 'tagged', 'reports', 'sub-t1.replay-compare.html')))
    assert.ok(readFileSync(join(archiveDir, 'summary.md'), 'utf8').includes('tagged'))
  } finally {
    rmSync(sbRoot, { recursive: true, force: true })
  }
})

test('release-notes script validates tag parity, extracts exact section, and appends compare link', async () => {
  const { buildReleaseNotes, extractSection, validateTagVersion } = await import('./scripts/release-notes.mjs')
  const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))
  const changelogText = readFileSync(join(here, 'CHANGELOG.md'), 'utf8')
  const tag = `v${pkg.version}`
  const meta = validateTagVersion(tag, pkg.version)
  assert.equal(meta.version, pkg.version)
  assert.equal(meta.prerelease, false)
  assert.throws(() => validateTagVersion('v9.9.9', pkg.version), /does not match/)
  assert.throws(() => extractSection('## [0.1.0]\n', '0.1.0'), /empty/)

  const built = buildReleaseNotes({
    tag,
    pkg,
    changelogText,
    repo: 'dsh-agent-rsi/orchestrator',
    prevTag: 'v0.1.0'
  })
  assert.match(built.notes, /^### (Added|Changed|Fixed)/m)
  assert.ok(built.notes.includes(`https://github.com/dsh-agent-rsi/orchestrator/compare/v0.1.0...${tag}`))

  const initial = buildReleaseNotes({
    tag,
    pkg,
    changelogText,
    repo: 'dsh-agent-rsi/orchestrator',
    prevTag: null
  })
  assert.ok(initial.notes.includes(`https://github.com/dsh-agent-rsi/orchestrator/commits/${tag}`))
})

test('taskWorktreesDir uses short deterministic wt/<12hex> path and runCampaign cleans it on resume', async () => {
  const { taskWorktreesDir } = await import('./archive.mjs')
  const archiveBase = join(tmpdir(), 'arch')
  const longCand = 'candidate-' + 'c'.repeat(54)
  const longTask = 'task-' + 't'.repeat(59)
  const wt1 = taskWorktreesDir(archiveBase, longCand, longTask)
  const wt1Again = taskWorktreesDir(archiveBase, longCand, longTask)
  const wtOther = taskWorktreesDir(archiveBase, longCand, 'other-task')
  assert.equal(wt1, wt1Again)
  assert.notEqual(wt1, wtOther)
  assert.equal(wt1, join(archiveBase, 'wt', wt1.split(/[\\/]/).at(-1)))
  assert.match(wt1.split(/[\\/]/).at(-1), /^[a-f0-9]{12}$/)

  const dir = mkdtempSync(join(tmpdir(), 'dsh-orch-wt-'))
  try {
    const archiveDir = join(dir, 'archive')
    const loaded = loadCampaignConfig({
      version: 1,
      campaign: 'short-wt',
      tasks: [{ id: longTask, sessionId: 'sess-1', at: 0, spec: 'eval.yaml' }],
      candidates: [{ name: longCand, variant: { system: 'S1' } }],
      repeats: 1
    })
    const expectedOut = taskWorktreesDir(archiveDir, longCand, longTask)
    const seenOuts = []
    let failFirst = true
    const tools = {
      runReplayJson(req) {
        seenOuts.push(req.out)
        assert.equal(req.out, expectedOut)
        assert.equal(existsSync(join(archiveDir, 'wt')), true)
        if (failFirst) {
          failFirst = false
          mkdirSync(req.out, { recursive: true })
          writeFileSync(join(req.out, 'stale.txt'), 'partial\n')
          throw new Error('simulated mid-run crash')
        }
        assert.equal(existsSync(req.out), false)
        assert.equal(existsSync(join(req.out, 'stale.txt')), false)
        return {
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/replay',
          action: 'compare',
          parent: req.id,
          arms: req.variants.map(v => ({ name: v.name, status: 'completed' })),
          comparison: { baseline: 'baseline', deltas: [] }
        }
      },
      runEvalJson(req) {
        if (req.action === 'compare') {
          return {
            schemaVersion: 1,
            producer: 'dsh-agent-rsi/eval',
            action: 'compare',
            task: longTask,
            baseline: 'baseline',
            verdict: { status: 'pass', score: 1, explain: 'ok' },
            arms: [],
            comparisons: []
          }
        }
        return makeFakeAggregate(longCand)
      },
      runReader(_artifact, { out }) {
        writeFileSync(out, 'ok')
        return out
      }
    }

    const firstRun = runCampaign(loaded, { archiveDir, tools })
    assert.equal(firstRun.candidates.find(c => c.id === longCand).status, 'error')
    assert.equal(existsSync(join(expectedOut, 'stale.txt')), true)

    const resumed = runCampaign(loaded, { archiveDir, resume: true, tools })
    assert.equal(resumed.candidates.find(c => c.id === longCand).status, 'admitted')
    assert.deepEqual(seenOuts, [expectedOut, expectedOut])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('project config preserves configHash when omitted, validates IDs, and propagates project through campaign state and replayReq (hermetic)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-orch-project-unit-'))
  try {
    const specPath = join(dir, 'eval.yaml')
    writeFileSync(specPath, 'version: 1\nevaluators: []\n', 'utf8')

    const baseRaw = {
      version: 1,
      campaign: 'proj-camp',
      tasks: [{ id: 't1', sessionId: 'sess-1', at: 1, spec: specPath }],
      candidates: [{ name: 'c1', variant: { inject: 'be concise' } }]
    }
    const withoutProj = loadCampaignConfig(baseRaw)
    assert.equal('project' in withoutProj.config, false)

    const withProj = loadCampaignConfig({ ...baseRaw, project: 'synth-speed' })
    assert.equal(withProj.config.project, 'synth-speed')
    assert.notEqual(withProj.configHash, withoutProj.configHash)

    assert.throws(() => loadCampaignConfig({ ...baseRaw, project: 'UpperBad' }), /Invalid project/)
    assert.throws(() => loadCampaignConfig({ ...baseRaw, project: 'con' }), /Invalid project/)
    assert.throws(() => loadCampaignConfig({ ...baseRaw, project: 'a'.repeat(33) }), /Invalid project/)
    assert.throws(() => loadCampaignConfig({ ...baseRaw, project: 'trail.' }), /Invalid project/)

    const seenWithProj = []
    const archiveWithProj = join(dir, 'archive-with-proj')
    const stubTools = seen => ({
      runReplayJson(req) {
        seen.push(req)
        return {
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/replay',
          action: 'compare',
          ...(req.project && { project: req.project }),
          parent: req.id,
          arms: req.variants.map(v => ({ name: v.name, status: 'completed' })),
          comparison: { baseline: 'baseline', deltas: [] }
        }
      },
      runEvalJson(req) {
        if (req.action === 'compare') {
          return {
            schemaVersion: 1,
            producer: 'dsh-agent-rsi/eval',
            action: 'compare',
            ...(req.result?.project && { project: req.result.project }),
            task: 't1',
            baseline: 'baseline',
            verdict: { status: 'pass', score: 1, explain: 'ok' },
            arms: [],
            comparisons: []
          }
        }
        return makeFakeAggregate('c1')
      },
      runReader(_artifact, { out }) {
        writeFileSync(out, 'ok', 'utf8')
        return out
      }
    })

    const res = runCampaign(withProj, { archiveDir: archiveWithProj, tools: stubTools(seenWithProj) })
    assert.equal(res.project, 'synth-speed')
    assert.equal(seenWithProj[0].project, 'synth-speed')
    const state = JSON.parse(readFileSync(join(archiveWithProj, 'state.json'), 'utf8'))
    assert.equal(state.project, 'synth-speed')
    const summaryMd = readFileSync(join(archiveWithProj, 'summary.md'), 'utf8')
    assert.ok(summaryMd.includes('| project | synth-speed |'))

    // When project is omitted, replayReq must NOT include project key (replay 0.2.0 compat)
    const seenUnscoped = []
    const archiveUnscoped = join(dir, 'archive-unscoped')
    runCampaign(withoutProj, { archiveDir: archiveUnscoped, tools: stubTools(seenUnscoped) })
    assert.equal('project' in seenUnscoped[0], false)
    const stateUnscoped = JSON.parse(readFileSync(join(archiveUnscoped, 'state.json'), 'utf8'))
    assert.equal('project' in stateUnscoped, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('discover --project isolates per-recording errors, disambiguates colliding task IDs order-independently, and surfaces corruptFiles (hermetic)', async () => {
  const { invoke, parseArgs } = await import('./cli.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-orch-project-disc-unit-'))
  try {
    assert.deepEqual(parseArgs(['discover', '--project', 'synth-multi']), { action: 'discover', project: 'synth-multi' })
    assert.throws(() => invoke({ action: 'discover', project: 'synth-multi', record: 'x.json' }), /cannot combine/)
    assert.throws(() => invoke({ action: 'discover', project: 'synth-multi', store: '/tmp/s' }), /does not accept "store"/)

    const recFile1 = join(dir, 'session-1.json')
    writeFileSync(recFile1, JSON.stringify({
      id: 'session-1',
      store: join(dir, 'store'),
      subagentCheckpoints: [{ id: 'sub-1', parentSession: 'session-1', depth: 1, seq: 1 }],
      missingCheckpoints: []
    }), 'utf8')

    const makeTools = recordings => ({
      runReplayJson(req) {
        if (req.action === 'list') {
          return {
            schemaVersion: 1,
            producer: 'dsh-agent-rsi/replay',
            action: 'list',
            project: req.project,
            projectDir: join(dir, 'projects', req.project),
            count: recordings.length,
            corruptFiles: [{ file: 'broken.json', reason: 'invalid_json' }],
            recordings
          }
        }
        assert.equal(req.action, 'inspect')
        assert.equal(req.project, 'synth-multi')
        if (req.id === 'session-4') {
          throw new Error('Session log pruned from DSH_HOME')
        }
        return {
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/replay',
          action: 'inspect',
          project: 'synth-multi',
          id: req.id,
          store: req.store,
          count: 4,
          at: 3,
          events: [
            { seq: 0, type: 'turn/start', turn: 1 },
            { seq: 1, type: 'step/start', turn: 1, step: 1, hasSnapshot: true },
            { seq: 2, type: 'tool/call', turn: 1, step: 1, tool: 'subagent' },
            { seq: 3, type: 'step/end', turn: 1, step: 1, hasSnapshot: true }
          ],
          subagents: req.id === 'session-1'
            ? { count: 1, accountingComplete: true, concurrentWriters: false, items: [{ id: 'sub-1', hasLog: true, status: 'completed' }] }
            : { count: 0, accountingComplete: true, concurrentWriters: false, items: [] },
          graph: { rootId: req.id, nodes: [{ id: req.id }], edges: [] }
        }
      }
    })

    const baseRecs = [
      { id: 'session-1', task: 'Speed-01', store: join(dir, 'store'), status: 'completed', recordFile: recFile1 },
      { id: 'session-2', task: 'speed-01', store: join(dir, 'store'), status: 'completed' }, // case-insensitive collision
      { id: 'session-3', store: join(dir, 'store'), status: 'completed' }, // untagged -> s-<8hex>
      { id: 'session-4', task: 'pruned-01', store: join(dir, 'store'), status: 'completed' }, // inspect fails
      { id: '', task: 'ignored', store: join(dir, 'store'), status: 'completed' } // malformed empty id skipped
    ]

    const batch = invoke({ action: 'discover', project: 'synth-multi', strategy: 'auto' }, { tools: makeTools(baseRecs) })
    assert.equal(batch.mode, 'project')
    assert.equal(batch.project, 'synth-multi')
    assert.equal(batch.summary.recordingCount, 4)
    assert.equal(batch.entries.length, 4)
    assert.equal(batch.summary.replayableRootCount, 3)
    assert.equal(batch.summary.replayableSubagentCount, 1)
    assert.equal(batch.summary.errorCount, 1)
    assert.equal('graph' in batch.entries[0], false)
    assert.equal(batch.entries[3].status, 'error')
    assert.match(batch.entries[3].error, /pruned/)
    assert.ok(batch.warnings.some(w => w.includes('broken.json') && w.includes('invalid_json')))

    // Both colliding tasks receive deterministic session-hash suffixes, independent of ordering
    const taskIds = batch.recommendedTasks.map(t => t.id)
    assert.match(taskIds[0], /^Speed-01-[a-f0-9]{8}$/)
    assert.match(taskIds[1], /^speed-01-[a-f0-9]{8}$/)
    assert.match(taskIds[2], /^s-[a-f0-9]{8}$/)
    assert.equal(new Set(taskIds.map(x => x.toLowerCase())).size, 3)

    const reversed = invoke(
      { action: 'discover', project: 'synth-multi', strategy: 'auto' },
      { tools: makeTools([baseRecs[1], baseRecs[0], baseRecs[2]]) }
    )
    const revBySess = new Map(reversed.recommendedTasks.map(t => [t.sessionId, t.id]))
    assert.equal(revBySess.get('session-1'), taskIds[0])
    assert.equal(revBySess.get('session-2'), taskIds[1])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const hasSiblingReplayProjects = existsSync(resolve(here, '..', 'replay', 'projects.mjs'))

test('integration (no dsh): project propagates end-to-end through real eval, reader, and replay list', { skip: !(hasSiblingEvalAndReader && hasSiblingReplayProjects) }, async () => {
  const { runEvalJson, runReader, runReplayJson } = await import('./tools.mjs')
  const { invoke } = await import('./cli.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-orch-project-int-'))
  const prevProjectsDir = process.env.DSH_REPLAY_PROJECTS_DIR
  try {
    const projectsDir = join(dir, 'projects')
    process.env.DSH_REPLAY_PROJECTS_DIR = projectsDir
    const recordsDir = join(projectsDir, 'synth-int', 'records')
    mkdirSync(recordsDir, { recursive: true })
    writeFileSync(join(recordsDir, 'session-int-1.json'), JSON.stringify({
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/replay',
      action: 'record',
      project: 'synth-int',
      task: 'int-task-1',
      id: 'session-int-1',
      store: join(dir, 'store'),
      root: join(dir, 'repo'),
      status: 'completed',
      reason: 'completed',
      finalText: 'done',
      checkpoints: [{ seq: 1, type: 'step/start', turn: 1, step: 1 }],
      missingCheckpoints: [],
      startedAt: '2026-12-23T01:00:00.000Z',
      finishedAt: '2026-12-23T01:00:05.000Z'
    }, null, 2), 'utf8')

    // 1. Real sibling replay/cli.mjs list inside discover --project
    const discovered = invoke({ action: 'discover', project: 'synth-int', strategy: 'auto' }, {
      tools: {
        runReplayJson(req) {
          if (req.action === 'list') return runReplayJson(req)
          return {
            schemaVersion: 1,
            producer: 'dsh-agent-rsi/replay',
            action: 'inspect',
            project: req.project,
            id: req.id,
            store: req.store,
            count: 2,
            at: 1,
            events: [
              { seq: 0, type: 'turn/start', turn: 1 },
              { seq: 1, type: 'step/start', turn: 1, step: 1, hasSnapshot: true }
            ]
          }
        }
      }
    })
    assert.equal(discovered.recommendedTasks.length, 1)
    assert.equal(discovered.recommendedTasks[0].id, 'int-task-1')

    // 2. Real sibling eval/cli.mjs and reader/bin/cli.mjs inside runCampaign
    const specPath = join(dir, 'eval.yaml')
    writeFileSync(specPath, [
      'version: 1',
      'task: int-task-1',
      'evaluators:',
      '  - id: ok',
      '    type: metric',
      '    field: status',
      '    equals: completed',
      '    required: true'
    ].join('\n'), 'utf8')

    const loaded = loadCampaignConfig({
      version: 1,
      campaign: 'int-camp',
      project: 'synth-int',
      tasks: [{ ...discovered.recommendedTasks[0], spec: specPath }],
      candidates: [{ name: 'c1', variant: { inject: 'be concise' } }]
    })
    const archiveDir = join(dir, 'archive')
    runCampaign(loaded, {
      archiveDir,
      tools: {
        runReplayJson(req) {
          return {
            schemaVersion: 1,
            producer: 'dsh-agent-rsi/replay',
            action: 'compare',
            project: req.project,
            parent: req.id,
            at: req.at,
            boundary: 'step/start',
            turn: 1,
            step: 1,
            store: req.store,
            arms: req.variants.map((v, idx) => ({
              name: v.name,
              project: req.project,
              id: `child-${idx}`,
              status: 'completed',
              steps: idx === 0 ? 3 : 2,
              modelCalls: idx === 0 ? 3 : 2,
              toolCalls: 1,
              toolErrors: 0,
              durationMs: 100,
              usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: idx === 0 ? 50 : 30, reasoningTokens: 0 },
              finalText: 'done'
            })),
            comparison: { baseline: 'baseline', deltas: [] }
          }
        },
        runEvalJson,
        runReader
      }
    })

    const aggJson = JSON.parse(readFileSync(join(archiveDir, 'candidates', 'c1', 'eval-aggregate.json'), 'utf8'))
    assert.equal(aggJson.project, 'synth-int')
    const aggHtml = readFileSync(join(archiveDir, 'candidates', 'c1', 'reports', 'aggregate.html'), 'utf8')
    assert.ok(aggHtml.includes('project: synth-int'))
    const aggMd = readFileSync(join(archiveDir, 'candidates', 'c1', 'reports', 'aggregate.md'), 'utf8')
    assert.ok(aggMd.includes('> **Project:** `synth-int`'))
  } finally {
    if (prevProjectsDir === undefined) delete process.env.DSH_REPLAY_PROJECTS_DIR
    else process.env.DSH_REPLAY_PROJECTS_DIR = prevProjectsDir
    rmSync(dir, { recursive: true, force: true })
  }
})

test('preflight and canary config validation preserves configHash when omitted and enforces strict schema rules (hermetic)', async () => {
  const { invoke } = await import('./cli.mjs')
  const dir = makeTempDir('dsh-orch-tier-cfg-')
  try {
    assert.deepEqual(CANDIDATE_STAGES, ['mutation', 'preflight', 'canary', 'full', 'validation'])
    assert.deepEqual(PREFLIGHT_WHEN, ['always', 'has_patch'])
    assert.deepEqual(PREFLIGHT_FORMATS, ['exit_code', 'json'])

    const baseCfg = {
      version: 1,
      campaign: 'tiered-cfg',
      tasks: [
        { id: 't1', sessionId: 's1', at: 0, spec: join(dir, 'eval.yaml') },
        { id: 't2', sessionId: 's2', at: 0, spec: join(dir, 'eval.yaml') },
        { id: 't3', sessionId: 's3', at: 0, spec: join(dir, 'eval.yaml') }
      ],
      repeats: 3,
      admission: { mode: 'pass', requireAggregatePass: true, maxTreeSteps: 10 },
      candidates: [{ name: 'c1', variant: { inject: 'v1' } }]
    }

    const plain = loadCampaignConfig(baseCfg)
    const nullTiered = loadCampaignConfig({ ...baseCfg, preflight: null, canary: null })
    assert.equal(plain.configHash, nullTiered.configHash)
    assert.equal('preflight' in plain.config, false)
    assert.equal('canary' in plain.config, false)
    assert.equal(maxReplayCallsPerCandidate(plain.config), 3)

    // validate CLI omits preflightCheckCount/canary when unset
    const plainVal = invoke({ action: 'validate', config: baseCfg })
    assert.equal('preflightCheckCount' in plainVal, false)
    assert.equal('canary' in plainVal, false)

    // Valid preflight + canary (separate repeats)
    const tieredCfg = {
      ...baseCfg,
      preflight: {
        failFast: false,
        checks: [
          { name: 'lint', command: ['scripts/lint.mjs', '--strict'], cwd: join(dir, 'sub'), when: 'has_patch', format: 'json', timeoutMs: 5000 }
        ]
      },
      canary: {
        tasks: ['t2', 't1'],
        repeats: 1
      }
    }
    const loaded = loadCampaignConfig(tieredCfg)
    assert.notEqual(loaded.configHash, plain.configHash)
    // Relative argv[0] with path separator resolves against check.cwd
    assert.equal(loaded.config.preflight.checks[0].command[0], resolve(join(dir, 'sub'), 'scripts/lint.mjs'))
    // canary.admission uses independent defaults, NOT inherited from top-level admission
    assert.deepEqual(loaded.config.canary.admission, { mode: 'improve_or_maintain', requireAggregatePass: false })
    assert.equal(loaded.config.canary.aggregateConfig, null)
    // Separate repeats reserves canary + full
    assert.equal(maxReplayCallsPerCandidate(loaded.config), 2 + 3)

    // Reuse repeats reserves only full tasks count
    const reuseLoaded = loadCampaignConfig({ ...baseCfg, canary: { tasks: ['t1'], repeats: 3 } })
    assert.equal(maxReplayCallsPerCandidate(reuseLoaded.config), 3)

    // All tasks with fewer repeats is allowed
    const allTasksLowerRepeats = loadCampaignConfig({ ...baseCfg, canary: { repeats: 1 } })
    assert.deepEqual(allTasksLowerRepeats.config.canary.tasks, ['t1', 't2', 't3'])
    assert.equal(maxReplayCallsPerCandidate(allTasksLowerRepeats.config), 6)

    // validate CLI reports preflightCheckCount and canary summary when set
    const tieredVal = invoke({ action: 'validate', config: tieredCfg })
    assert.equal(tieredVal.preflightCheckCount, 1)
    assert.deepEqual(tieredVal.canary, { taskCount: 2, repeats: 1 })

    // Invalid preflight cases
    assert.throws(() => loadCampaignConfig({ ...baseCfg, preflight: { checks: [] } }), /non-empty array/)
    assert.throws(() => loadCampaignConfig({
      ...baseCfg,
      preflight: { checks: [{ name: 'a', command: ['node', '-v'], when: 'patch_changed' }] }
    }), /Invalid preflight\.checks\[0\]\.when/)
    assert.throws(() => loadCampaignConfig({
      ...baseCfg,
      preflight: { checks: [{ name: 'a', command: ['node', '-v'] }, { name: 'a', command: ['node', '-v'] }] }
    }), /Duplicate preflight check name/)
    assert.throws(() => loadCampaignConfig({
      ...baseCfg,
      preflight: { checks: [{ name: 'a', command: ['node', '-v'], format: 'yaml' }] }
    }), /Invalid preflight\.checks\[0\]\.format/)

    // Invalid canary cases
    assert.throws(() => loadCampaignConfig({ ...baseCfg, canary: { tasks: ['unknown'] } }), /unknown task id/)
    assert.throws(() => loadCampaignConfig({ ...baseCfg, canary: { tasks: ['t1', 't1'] } }), /Duplicate canary task id/)
    assert.throws(() => loadCampaignConfig({ ...baseCfg, canary: { tasks: ['t1'], repeats: 4 } }), /cannot exceed campaign repeats/)
    assert.throws(() => loadCampaignConfig({ ...baseCfg, canary: { tasks: ['t1', 't2', 't3'], repeats: 3 } }), /fewer tasks.*fewer repeats/)
    assert.throws(() => loadCampaignConfig({ ...baseCfg, repeats: 1, canary: {} }), /fewer tasks.*fewer repeats/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('L0 preflight executes checks via DSH_RSI_PREFLIGHT_INPUT, separates fail vs error, avoids EPIPE, and feeds proposer history (hermetic)', () => {
  const dir = makeTempDir('dsh-orch-preflight-')
  const prevPatchEnv = process.env.DSH_RSI_VARIANT_PATCH
  try {
    // Pollute parent env to prove unset variant.patch clears DSH_RSI_VARIANT_PATCH
    process.env.DSH_RSI_VARIANT_PATCH = '/stale/parent/patch.mjs'

    const scriptsDir = join(dir, 'scripts')
    mkdirSync(scriptsDir, { recursive: true })
    const goodPatch = join(dir, 'good-patch.mjs')
    const badPatch = join(dir, 'bad-patch.mjs')
    writeFileSync(goodPatch, 'export const ok = true\n', 'utf8')
    writeFileSync(badPatch, 'export const ok = false\n', 'utf8')

    // Check 1 (json): reads DSH_RSI_PREFLIGHT_INPUT, verifies env isolation, inspects patch content
    const jsonCheckScript = join(scriptsDir, 'check-json.mjs')
    writeFileSync(jsonCheckScript, [
      'import { readFileSync } from "node:fs"',
      'const input = JSON.parse(readFileSync(process.env.DSH_RSI_PREFLIGHT_INPUT, "utf8"))',
      'const hasPatch = Boolean(input.candidate.variant.patch)',
      'if (!hasPatch && process.env.DSH_RSI_VARIANT_PATCH !== undefined) {',
      '  console.log(JSON.stringify({ status: "error", reason: "leaked DSH_RSI_VARIANT_PATCH" }))',
      '  process.exit(1)',
      '}',
      'if (input.candidate.variant.patch && input.candidate.variant.patch.endsWith("bad-patch.mjs")) {',
      '  console.log(JSON.stringify({ status: "fail", reason: "regex benchmark regressed (420ms > 100ms)", metrics: { regexMs: 420, nested: { ignored: true } } }))',
      '  process.exit(1)',
      '}',
      'console.log(JSON.stringify({ status: "pass", reason: "ok", metrics: { regexMs: 18, compressedBytes: 512, bad: [1, 2] } }))'
    ].join('\n'), 'utf8')

    // Check 2 (exit_code): ignores stdin completely even with >300 KiB prompt in preflight-input.json
    const exitCheckScript = join(scriptsDir, 'check-exit.mjs')
    writeFileSync(exitCheckScript, [
      'if (!process.env.DSH_RSI_VARIANT_PATCH) { console.error("missing patch env"); process.exit(2) }',
      'process.exit(0)'
    ].join('\n'), 'utf8')

    // Direct unit checks on runPreflightCheck edge cases
    const hugeCtx = {
      campaign: 'edge',
      candidate: { id: 'c-huge', variant: { system: 'X'.repeat(350 * 1024), patch: goodPatch } },
      paths: { baseDir: dir, archiveDir: dir, candidateDir: dir }
    }
    const hugeInputFile = join(dir, 'huge-input.json')
    writeFileSync(hugeInputFile, JSON.stringify(hugeCtx), 'utf8')
    const hugeRes = runPreflightCheck(hugeCtx, {
      name: 'no-epipe',
      command: [process.execPath, exitCheckScript],
      cwd: dir,
      format: 'exit_code'
    }, { inputFile: hugeInputFile })
    assert.equal(hugeRes.status, 'pass')

    // Timeout (ReDoS / infinite loop) classifies as candidate fail, not infra error
    const timeoutRes = runPreflightCheck(hugeCtx, {
      name: 'redos-timeout',
      command: [process.execPath, '-e', 'setTimeout(() => {}, 5000)'],
      cwd: dir,
      timeoutMs: 120,
      format: 'exit_code'
    }, { inputFile: hugeInputFile })
    assert.equal(timeoutRes.status, 'fail')
    assert.match(timeoutRes.reason, /timed out/)

    // Missing executable (array ENOENT) classifies as error
    const enoentRes = runPreflightCheck(hugeCtx, {
      name: 'missing-bin',
      command: ['definitely-nonexistent-binary-xyz-9999'],
      cwd: dir,
      format: 'exit_code'
    }, { inputFile: hugeInputFile })
    assert.equal(enoentRes.status, 'error')
    assert.match(enoentRes.reason, /not found/i)

    // Shell command-not-found (POSIX 127 / Windows cmd.exe exit 1 or 9009) and POSIX 126 classify as error
    const shellMissing = runPreflightCheck(hugeCtx, {
      name: 'shell-missing',
      command: 'definitely-nonexistent-shell-cmd-xyz-9999',
      cwd: dir,
      format: 'exit_code'
    }, { inputFile: hugeInputFile })
    assert.equal(shellMissing.status, 'error')
    assert.equal(isShellExecErrorStatus(9009, '', 'win32'), true)
    assert.equal(
      isShellExecErrorStatus(1, "'missing-cmd' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n", 'win32'),
      true
    )
    assert.equal(isShellExecErrorStatus(1, "'missing-cmd' 不是内部或外部命令，也不是可运行的程序", 'win32'), true)
    assert.equal(isShellExecErrorStatus(1, 'AssertionError: regex failed', 'win32'), false)
    assert.equal(isShellExecErrorStatus(126, '', 'linux'), true)
    assert.equal(isShellExecErrorStatus(127, '', 'linux'), true)
    assert.equal(isShellExecErrorStatus(1, 'AssertionError', 'linux'), false)
    if (process.platform !== 'win32') {
      const shell126 = runPreflightCheck(hugeCtx, {
        name: 'shell-126',
        command: 'exit 126',
        cwd: dir,
        format: 'exit_code'
      }, { inputFile: hugeInputFile })
      assert.equal(shell126.status, 'error')
    }

    // JSON mode: non-zero exit with status="pass" fails closed as error; malformed JSON -> error
    const badPassJson = runPreflightCheck(hugeCtx, {
      name: 'contradictory-pass',
      command: [process.execPath, '-e', 'console.log(JSON.stringify({status:"pass"})); process.exit(1)'],
      cwd: dir,
      format: 'json'
    }, { inputFile: hugeInputFile })
    assert.equal(badPassJson.status, 'error')
    assert.match(badPassJson.reason, /despite status="pass"/)

    const malformedJson = runPreflightCheck(hugeCtx, {
      name: 'bad-json',
      command: [process.execPath, '-e', 'console.log("not-json")'],
      cwd: dir,
      format: 'json'
    }, { inputFile: hugeInputFile })
    assert.equal(malformedJson.status, 'error')

    // Regression: json reason and string metrics are bounded (prevents state.json / proposer-input bloat)
    const bloatedJson = runPreflightCheck(hugeCtx, {
      name: 'bloated-json',
      command: [process.execPath, '-e', 'const m = { blob: "y".repeat(2000) }; for (let i = 0; i < 40; i++) m["k" + i] = i; console.log(JSON.stringify({ status: "fail", reason: "x".repeat(2000), metrics: m }))'],
      cwd: dir,
      format: 'json'
    }, { inputFile: hugeInputFile })
    assert.equal(bloatedJson.status, 'fail')
    assert.ok(bloatedJson.reason.length <= 503)
    assert.ok(bloatedJson.metrics.blob.length <= 259)
    assert.equal(Object.keys(bloatedJson.metrics).length, 32)

    // Campaign run: static bad-patch fails L0 (0 replayCalls), no-patch skips has_patch and passes L0,
    // then proposer receives preflight failure + metrics in history and proposes good-patch!
    const proposerScript = join(scriptsDir, 'proposer.mjs')
    const seenHistoryFile = join(dir, 'seen-history.json')
    writeFileSync(proposerScript, [
      'import { readFileSync, writeFileSync } from "node:fs"',
      'const input = JSON.parse(readFileSync(0, "utf8"))',
      `writeFileSync(${JSON.stringify(seenHistoryFile)}, JSON.stringify(input.history, null, 2))`,
      `console.log(JSON.stringify({ proposals: [{ name: "prop-good", hypothesis: "fix regex", variant: { patch: ${JSON.stringify(goodPatch)} } }] }))`
    ].join('\n'), 'utf8')

    const campaignPath = join(dir, 'campaign.yaml')
    writeFileSync(campaignPath, JSON.stringify({
      version: 1,
      campaign: 'l0-camp',
      tasks: [{ id: 't1', sessionId: 's1', at: 0, spec: join(dir, 'eval.yaml') }],
      candidates: [
        { name: 'bad-l0', variant: { patch: badPatch } },
        { name: 'no-patch-ok', variant: { inject: 'skip has_patch check' } }
      ],
      proposer: {
        command: [process.execPath, proposerScript],
        maxProposalsPerRound: 1
      },
      preflight: {
        failFast: true,
        checks: [
          { name: 'json-check', command: [process.execPath, 'scripts/check-json.mjs'], when: 'always', format: 'json' },
          { name: 'patch-only', command: [process.execPath, 'scripts/check-exit.mjs'], when: 'has_patch', format: 'exit_code' }
        ]
      },
      reports: { enabled: false },
      budget: { maxRounds: 1, maxCandidates: 5, maxReplayCalls: 10, maxConsecutiveErrors: 2 }
    }), 'utf8')

    const loaded = loadCampaignConfig(campaignPath)
    // Missing tools.runPreflightCheck fails once at campaign start
    assert.throws(() => runCampaign(loaded, {
      archiveDir: join(dir, 'arch-missing-tool'),
      tools: { runReplayJson: () => {}, runEvalJson: () => {}, runReader: () => {}, runProposer: () => {} }
    }), /tools\.runPreflightCheck is not provided/)

    let replayCalls = 0
    const fakeTools = {
      runPreflightCheck,
      runProposer,
      runReplayJson(req) {
        replayCalls += 1
        return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, arms: [] }
      },
      runEvalJson(req) {
        if (req.action === 'compare') return { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare', arms: [] }
        const candName = req.result?.arms ? 'x' : undefined
        void candName
        // Determine candidate name from archive/last call via replayCalls order: no-patch-ok, then prop-good
        const name = replayCalls === 1 ? 'no-patch-ok' : 'prop-good'
        return makeFakeAggregate(name, { passRate: 1, treeSteps: 2, treeOutputTokens: 100 })
      },
      runReader() {}
    }

    const archiveDir = join(dir, 'archive')
    const res = runCampaign(loaded, { archiveDir, tools: fakeTools })
    assert.equal(res.status, 'completed')
    // bad-l0 burned 0 replay calls; only no-patch-ok and prop-good ran replay!
    assert.equal(res.budgetUsed.replayCalls, 2)
    assert.equal(replayCalls, 2)

    const badRec = res.candidates.find(c => c.id === 'bad-l0')
    assert.equal(badRec.status, 'rejected')
    assert.equal(badRec.stage, 'preflight')
    assert.equal(badRec.metrics, null)
    assert.match(badRec.reason, /regex benchmark regressed/)
    assert.deepEqual(badRec.preflight.checks[0].metrics, { regexMs: 420 })
    // failFast stopped before patch-only check
    assert.equal(badRec.preflight.checks.length, 1)
    assert.ok(existsSync(join(archiveDir, 'candidates', 'bad-l0', 'preflight-input.json')))
    assert.ok(existsSync(join(archiveDir, 'candidates', 'bad-l0', 'preflight.json')))

    const noPatchRec = res.candidates.find(c => c.id === 'no-patch-ok')
    assert.equal(noPatchRec.status, 'admitted')
    assert.equal(noPatchRec.stage, 'full')
    assert.equal(noPatchRec.preflight.skipped, 1)
    assert.equal(noPatchRec.preflight.passed, 1)

    const propGoodRec = res.candidates.find(c => c.id === 'prop-good')
    assert.equal(propGoodRec.status, 'admitted')
    assert.equal(propGoodRec.stage, 'full')
    assert.equal(propGoodRec.preflight.passed, 2)
    assert.deepEqual(propGoodRec.preflight.checks[0].metrics, { regexMs: 18, compressedBytes: 512 })

    // Proposer saw bad-l0's preflight rejection and metrics in history
    const seenHistory = JSON.parse(readFileSync(seenHistoryFile, 'utf8'))
    const histBad = seenHistory.find(h => h.id === 'bad-l0')
    assert.equal(histBad.stage, 'preflight')
    assert.equal(histBad.preflight.status, 'fail')
    assert.equal(histBad.preflight.checks[0].metrics.regexMs, 420)

    // failFast: false -> fail dominates error (candidate rejected, consecutiveErrors = 0)
    const ffLoaded = loadCampaignConfig({
      version: 1,
      campaign: 'ff-dominates',
      tasks: [{ id: 't1', sessionId: 's1', at: 0, spec: join(dir, 'eval.yaml') }],
      candidates: [{ name: 'c-ff', variant: { inject: 'x' } }],
      preflight: {
        failFast: false,
        checks: [
          { name: 'err-first', command: ['nonexistent-bin-xyz-9999'] },
          { name: 'fail-second', command: [process.execPath, '-e', 'process.exit(1)'] }
        ]
      },
      reports: { enabled: false }
    })
    const ffRes = runCampaign(ffLoaded, { archiveDir: join(dir, 'arch-ff'), tools: fakeTools })
    assert.equal(ffRes.candidates.find(c => c.id === 'c-ff').status, 'rejected')
    assert.equal(ffRes.budgetUsed.consecutiveErrors, 0)
  } finally {
    if (prevPatchEnv === undefined) delete process.env.DSH_RSI_VARIANT_PATCH
    else process.env.DSH_RSI_VARIANT_PATCH = prevPatchEnv
    rmSync(dir, { recursive: true, force: true })
  }
})

test('L1 canary fast-fails on rejection, promotes inconclusive, reuses L1 tasks/worktrees at full repeats, separates lower repeats, and isolates seed.metrics (hermetic)', () => {
  const dir = makeTempDir('dsh-orch-canary-')
  try {
    // 1. Reuse path: canary.repeats === config.repeats (1), 3 tasks, canary = ['t1']
    const reuseLoaded = loadCampaignConfig({
      version: 1,
      campaign: 'canary-reuse',
      tasks: [
        { id: 't1', sessionId: 's1', at: 0, spec: join(dir, 'eval.yaml') },
        { id: 't2', sessionId: 's2', at: 0, spec: join(dir, 'eval.yaml') },
        { id: 't3', sessionId: 's3', at: 0, spec: join(dir, 'eval.yaml') }
      ],
      repeats: 1,
      canary: {
        tasks: ['t1'],
        repeats: 1,
        admission: { mode: 'pareto_non_dominated' }
      },
      candidates: [
        { name: 'bad-canary', variant: { inject: 'regress' } },
        { name: 'inc-canary', variant: { inject: 'missing-tree' } },
        { name: 'good-canary', variant: { inject: 'win' } }
      ],
      reports: { enabled: false }
    })

    const reuseReplayLog = []
    const sentinelPaths = new Map()
    const reuseTools = {
      runReplayJson(req) {
        const candName = req.variants[1].name
        reuseReplayLog.push({ candName, sessionId: req.id, repeats: req.repeats, out: req.out })
        // Write a sentinel file inside worktree checkout so we can prove L2 never deletes reused worktrees
        if (candName === 'inc-canary' && req.id === 's1') {
          mkdirSync(req.out, { recursive: true })
          const sentinel = join(req.out, 'l1-reused.txt')
          writeFileSync(sentinel, 'keep-me', 'utf8')
          sentinelPaths.set('inc-canary:s1', sentinel)
        }
        return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, out: req.out, arms: [{ name: 'baseline' }, { name: candName }] }
      },
      runEvalJson(req) {
        if (req.action === 'compare') {
          const candName = req.result.arms[1].name
          return { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare', candName, sessionId: req.result.parent }
        }
        // aggregate: single task (canary) vs multi-task (full L2)
        const isMulti = Array.isArray(req.result?.tasks)
        const candName = isMulti ? req.result.tasks[0].candName : req.result.candName
        if (!isMulti) {
          // Canary aggregate (1 task)
          if (candName === 'bad-canary') {
            return makeFakeAggregate(candName, {
              passRate: 0, treeSteps: 10, treeOutputTokens: 500,
              basePassRate: 1, baseTreeSteps: 2, baseTreeOutputTokens: 100
            })
          }
          if (candName === 'inc-canary') {
            // Missing treeSteps -> Pareto incomparable -> inconclusive -> MUST promote to L2!
            return makeFakeAggregate(candName, {
              passRate: 1, treeSteps: null, treeOutputTokens: null,
              basePassRate: 1, baseTreeSteps: 2, baseTreeOutputTokens: 100
            })
          }
          return makeFakeAggregate(candName, {
            passRate: 1, treeSteps: 1, treeOutputTokens: 80,
            basePassRate: 1, baseTreeSteps: 2, baseTreeOutputTokens: 100
          })
        }
        // Full L2 aggregate (must have all 3 tasks in order t1, t2, t3)
        assert.deepEqual(req.result.tasks.map(t => t.taskId), ['t1', 't2', 't3'])
        return makeFakeAggregate(candName, {
          passRate: 1, treeSteps: 1.5, treeOutputTokens: 75,
          basePassRate: 0.75, baseTreeSteps: 3, baseTreeOutputTokens: 150
        })
      },
      runReader() {}
    }

    const reuseArchive = join(dir, 'arch-reuse')
    const reuseRes = runCampaign(reuseLoaded, { archiveDir: reuseArchive, tools: reuseTools })
    assert.equal(reuseRes.status, 'completed')
    // bad-canary: 1 call (s1 only); inc-canary: 3 calls (s1 reused + s2, s3); good-canary: 3 calls (s1 reused + s2, s3)
    assert.equal(reuseRes.budgetUsed.replayCalls, 7)
    assert.deepEqual(
      reuseReplayLog.filter(r => r.candName === 'bad-canary').map(r => r.sessionId),
      ['s1']
    )
    assert.deepEqual(
      reuseReplayLog.filter(r => r.candName === 'inc-canary').map(r => r.sessionId),
      ['s1', 's2', 's3']
    )
    // Sentinel file written in L1 worktree for inc-canary:s1 survived L2!
    assert.ok(existsSync(sentinelPaths.get('inc-canary:s1')))

    const badCanary = reuseRes.candidates.find(c => c.id === 'bad-canary')
    assert.equal(badCanary.status, 'rejected')
    assert.equal(badCanary.stage, 'canary')
    assert.equal(badCanary.metrics, null)
    assert.equal(badCanary.canary.promoted, false)
    assert.equal(badCanary.canary.reusedInFull, false)
    assert.equal(badCanary.canary.metrics.passRate, 0)

    const incCanary = reuseRes.candidates.find(c => c.id === 'inc-canary')
    assert.equal(incCanary.status, 'admitted')
    assert.equal(incCanary.stage, 'full')
    assert.equal(incCanary.canary.status, 'inconclusive')
    assert.equal(incCanary.canary.promoted, true)
    assert.equal(incCanary.canary.reusedInFull, true)

    // seed.metrics must come from L2 full baseline (0.75), NEVER from canary baseline (1.0)
    const seedRec = reuseRes.candidates.find(c => c.id === 'seed')
    assert.equal(seedRec.metrics.passRate, 0.75)

    // summary.md includes Stage column when tiered gating is active
    const summaryMd = readFileSync(reuseRes.summaryPath, 'utf8')
    assert.ok(summaryMd.includes('| Stage |'))
    assert.ok(summaryMd.includes('| rejected | canary |'))

    // 2. Separate-repeats path: config.repeats=3, canary={ tasks:['t1'], repeats:1 }, 2 tasks
    const sepLoaded = loadCampaignConfig({
      version: 1,
      campaign: 'canary-sep',
      tasks: [
        { id: 't1', sessionId: 's1', at: 0, spec: join(dir, 'eval.yaml') },
        { id: 't2', sessionId: 's2', at: 0, spec: join(dir, 'eval.yaml') }
      ],
      repeats: 3,
      canary: { tasks: ['t1'], repeats: 1 },
      candidates: [
        { name: 'sep-bad', variant: { inject: 'bad' } },
        { name: 'sep-good', variant: { inject: 'good' } },
        { name: 'sep-budget-stop', variant: { inject: 'over-budget' } }
      ],
      reports: { enabled: false },
      // Budget = 4: sep-bad uses 1 (leaving 3), sep-good reserves 1+2=3 and uses 3 (leaving 0), sep-budget-stop stops!
      budget: { maxReplayCalls: 4 }
    })

    const sepLog = []
    const sepTools = {
      runReplayJson(req) {
        const candName = req.variants[1].name
        sepLog.push({ candName, sessionId: req.id, repeats: req.repeats, out: req.out })
        return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, arms: [{ name: 'baseline' }, { name: candName }] }
      },
      runEvalJson(req) {
        if (req.action === 'compare') {
          return { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare', candName: req.result.arms[1].name }
        }
        const isMulti = Array.isArray(req.result?.tasks)
        const candName = isMulti ? req.result.tasks[0].candName : req.result.candName
        if (candName === 'sep-bad') {
          return makeFakeAggregate(candName, { passRate: 0, basePassRate: 1 })
        }
        return makeFakeAggregate(candName, { passRate: 1, basePassRate: 1 })
      },
      runReader() {}
    }

    const sepArchive = join(dir, 'arch-sep')
    const sepRes = runCampaign(sepLoaded, { archiveDir: sepArchive, tools: sepTools })
    assert.equal(sepRes.stopReason, 'budget_exhausted')
    assert.equal(sepRes.budgetUsed.replayCalls, 4)
    assert.deepEqual(
      sepLog.map(x => `${x.candName}:${x.sessionId}:r${x.repeats}`),
      ['sep-bad:s1:r1', 'sep-good:s1:r1', 'sep-good:s1:r3', 'sep-good:s2:r3']
    )
    // Separate canary worktree hash differs from L2 worktree hash for sep-good:s1
    const sepGoodS1 = sepLog.filter(x => x.candName === 'sep-good' && x.sessionId === 's1')
    assert.notEqual(sepGoodS1[0].out, sepGoodS1[1].out)
    assert.equal(sepRes.candidates.find(c => c.id === 'sep-good').canary.reusedInFull, false)
    assert.ok(existsSync(join(sepArchive, 'candidates', 'sep-good', 'canary', 'tasks', 't1', 'eval-compare.json')))
    assert.ok(existsSync(join(sepArchive, 'candidates', 'sep-good', 'tasks', 't1', 'eval-compare.json')))

    // 3. Consistent consecutiveErrors accounting: L2 admission error increments consecutiveErrors
    const errLoaded = loadCampaignConfig({
      version: 1,
      campaign: 'l2-err-acct',
      tasks: [{ id: 't1', sessionId: 's1', at: 0, spec: join(dir, 'eval.yaml') }],
      admission: { mode: 'pass' },
      candidates: [
        { name: 'e1', variant: { inject: '1' } },
        { name: 'e2', variant: { inject: '2' } }
      ],
      reports: { enabled: false },
      budget: { maxConsecutiveErrors: 1 }
    })
    const errTools = {
      runReplayJson: req => ({ schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, arms: [] }),
      runEvalJson: req => req.action === 'compare'
        ? { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare' }
        : makeFakeAggregate('e1', { passRate: 0, cmpStatus: 'error' }),
      runReader: () => {}
    }
    const errRes = runCampaign(errLoaded, { archiveDir: join(dir, 'arch-l2-err'), tools: errTools })
    assert.equal(errRes.stopReason, 'consecutive_errors')
    assert.equal(errRes.budgetUsed.consecutiveErrors, 1)
    assert.equal(errRes.candidates.length, 2) // seed + e1 only (e2 stopped by breaker!)

    // 4. --resume retries static preflight error candidate while skipping preflight rejected candidate
    const resLoaded = loadCampaignConfig({
      version: 1,
      campaign: 'preflight-resume',
      tasks: [{ id: 't1', sessionId: 's1', at: 0, spec: join(dir, 'eval.yaml') }],
      candidates: [
        { name: 'pf-fail', variant: { inject: 'fail' } },
        { name: 'pf-flaky-err', variant: { inject: 'err-then-pass' } }
      ],
      preflight: { checks: [{ name: 'c', command: [process.execPath, '-v'] }] },
      reports: { enabled: false },
      budget: { maxConsecutiveErrors: 1 }
    })
    const seenPreflight = []
    let attempt = 0
    const resTools = {
      runPreflightCheck(ctx, check) {
        seenPreflight.push(ctx.candidate.id)
        if (ctx.candidate.id === 'pf-fail') return { name: check.name, status: 'fail', durationMs: 1, reason: 'bad regex' }
        attempt += 1
        return attempt === 1
          ? { name: check.name, status: 'error', durationMs: 1, reason: 'transient infra error' }
          : { name: check.name, status: 'pass', durationMs: 1, reason: 'passed' }
      },
      runReplayJson: req => ({ schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, arms: [] }),
      runEvalJson: req => req.action === 'compare'
        ? { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare' }
        : makeFakeAggregate('pf-flaky-err', { passRate: 1, basePassRate: 0.5 }),
      runReader: () => {}
    }
    const resArchive = join(dir, 'arch-pf-resume')
    const firstRun = runCampaign(resLoaded, { archiveDir: resArchive, tools: resTools })
    assert.equal(firstRun.stopReason, 'consecutive_errors')
    assert.deepEqual(seenPreflight, ['pf-fail', 'pf-flaky-err'])

    const resumedRun = runCampaign(resLoaded, { archiveDir: resArchive, resume: true, tools: resTools })
    assert.equal(resumedRun.status, 'completed')
    // pf-fail was NOT re-run; only pf-flaky-err retried and got admitted!
    assert.deepEqual(seenPreflight, ['pf-fail', 'pf-flaky-err', 'pf-flaky-err'])
    assert.equal(resumedRun.candidates.find(c => c.id === 'pf-flaky-err').status, 'admitted')
    assert.equal(resumedRun.candidates.find(c => c.id === 'pf-flaky-err').stage, 'full')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.3.0 config validation preserves configHash when omitted, excludes holdout, validates disjoint IDs and budget formula (hermetic)', async () => {
  const { invoke } = await import('./cli.mjs')
  const dir = makeTempDir('dsh-orch-v030-cfg-')
  try {
    assert.ok(STOP_REASONS.includes('eval_tampered'))
    const specPath = join(dir, 'eval.yaml')
    const holdoutPath = join(dir, 'holdout.yaml')
    writeFileSync(holdoutPath, [
      'version: 1',
      'tasks:',
      '  - id: h1',
      '    sessionId: hold-sess-1',
      '    at: 0',
      '    spec: ./eval.yaml',
      'repeats: 2',
      'admission:',
      '  mode: improve_or_maintain',
      '  maxRegressions: 0'
    ].join('\n'))

    const baseCfg = {
      version: 1,
      campaign: 'v030-cfg',
      tasks: [
        { id: 't1', sessionId: 's1', at: 0, spec: specPath },
        { id: 't2', sessionId: 's2', at: 0, spec: specPath }
      ],
      repeats: 2,
      candidates: [{ name: 'c1', variant: { system: 'hello' } }]
    }

    const baseLoaded = loadCampaignConfig(baseCfg)
    const nullExtras = loadCampaignConfig({
      ...baseCfg,
      mutation: null,
      validation: null,
      holdout: null
    })
    assert.equal(baseLoaded.configHash, nullExtras.configHash)
    assert.equal('mutation' in baseLoaded.config, false)
    assert.equal('validation' in baseLoaded.config, false)
    assert.equal('holdout' in baseLoaded.config, false)

    // Holdout (both inline and external file path) is excluded from configHash like budget
    const withHoldoutInline = loadCampaignConfig({
      ...baseCfg,
      holdout: {
        tasks: [{ id: 'h1', sessionId: 'hs1', at: 0, spec: specPath }],
        repeats: 1
      },
      budget: { maxReplayCalls: 99 }
    })
    assert.equal(withHoldoutInline.configHash, baseLoaded.configHash)

    const campaignPath = join(dir, 'campaign.yaml')
    writeFileSync(campaignPath, [
      'version: 1',
      'campaign: v030-cfg',
      'tasks:',
      '  - id: t1',
      '    sessionId: s1',
      '    at: 0',
      '    spec: ./eval.yaml',
      '  - id: t2',
      '    sessionId: s2',
      '    at: 0',
      '    spec: ./eval.yaml',
      'repeats: 2',
      'holdout: ./holdout.yaml',
      'candidates:',
      '  - name: c1',
      '    variant:',
      '      system: hello'
    ].join('\n'))
    const withHoldoutFile = loadCampaignConfig(campaignPath)
    assert.equal(withHoldoutFile.configHash, baseLoaded.configHash)
    // Idempotency: config.holdout must only contain HOLDOUT_KEYS (no stray configPath)
    const reloadedHoldout = loadHoldoutConfig(withHoldoutFile.config.holdout)
    assert.equal(reloadedHoldout.tasks[0].id, 'h1')
    assert.equal(reloadedHoldout.tasks[0].spec, specPath)
    assert.equal('configPath' in withHoldoutFile.config.holdout, false)

    // validate CLI omits v0.3.0 optional keys when unset and includes them when set
    const plainVal = invoke({ action: 'validate', config: baseCfg })
    assert.equal('hasMutationBudget' in plainVal, false)
    assert.equal('validation' in plainVal, false)
    assert.equal('holdout' in plainVal, false)

    const fullCfg = {
      ...baseCfg,
      mutation: { allowFields: ['system', 'patch'], maxChangedLines: 20 },
      canary: { tasks: ['t1'], repeats: 1 },
      validation: {
        tasks: [{ id: 'v1', sessionId: 'vs1', at: 0, spec: specPath }],
        repeats: 1,
        baselineMode: 'seed'
      },
      holdout: {
        tasks: [{ id: 'h1', sessionId: 'hs1', at: 0, spec: specPath }],
        repeats: 2
      }
    }
    const fullLoaded = loadCampaignConfig(fullCfg)
    // full(2) + canaryExtra(1) + validation(1) = 4
    assert.equal(maxReplayCallsPerCandidate(fullLoaded.config), 4)
    const fullVal = invoke({ action: 'validate', config: fullCfg })
    assert.equal(fullVal.hasMutationBudget, true)
    assert.deepEqual(fullVal.validation, { taskCount: 1, repeats: 1, baselineMode: 'seed' })
    assert.deepEqual(fullVal.holdout, { taskCount: 1, repeats: 2 })

    // allowFields and frozenFields are mutually exclusive
    assert.throws(
      () => loadCampaignConfig({ ...baseCfg, mutation: { allowFields: ['system'], frozenFields: ['model'] } }),
      /cannot specify both allowFields and frozenFields/
    )
    // validation task ID overlap rejected
    assert.throws(
      () => loadCampaignConfig({
        ...baseCfg,
        validation: { tasks: [{ id: 't1', sessionId: 'vs1', at: 0, spec: specPath }] }
      }),
      /overlaps with campaign tasks/
    )
    // holdout task ID overlap with campaign or validation rejected
    assert.throws(
      () => loadCampaignConfig({
        ...baseCfg,
        holdout: { tasks: [{ id: 't2', sessionId: 'hs2', at: 0, spec: specPath }] }
      }),
      /overlaps with campaign\/validation tasks/
    )
    assert.throws(
      () => loadCampaignConfig({
        ...baseCfg,
        validation: { tasks: [{ id: 'v1', sessionId: 'vs1', at: 0, spec: specPath }] },
        holdout: { tasks: [{ id: 'v1', sessionId: 'hs2', at: 0, spec: specPath }] }
      }),
      /overlaps with campaign\/validation tasks/
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('admitCandidate enforces v0.3.0 integrity, regression, zero-pass, and seed-drift gates (hermetic)', () => {
  const base = { passRate: 0.667, strictPassRate: 0.667, treeSteps: 10, treeOutputTokens: 100 }

  // Counterexample 1: fix 1, break 1 (flat overall pass rate, 50% regression rate)
  const ce1Cand = {
    passRate: 0.667,
    strictPassRate: 0.667,
    errorCount: 0,
    inconclusiveRate: 0,
    completePairs: true,
    regressedCount: 1,
    regressionRate: 0.5,
    strictRegressionRate: 0.5,
    treeSteps: 10,
    treeOutputTokens: 100
  }
  const ce1Cmp = {
    verdict: { status: 'pass' },
    regression: {
      pairedTasks: 3,
      excludedTasks: 0,
      unpairedBaselineTasks: 0,
      unpairedTreatmentTasks: 0,
      completePairs: true,
      regressedCount: 1,
      regressionRate: 0.5,
      strictRegressionRate: 0.5
    }
  }
  assert.equal(admitCandidate(ce1Cand, base, ce1Cmp, { mode: 'improve_or_maintain' }).status, 'admitted')
  assert.equal(admitCandidate(ce1Cand, base, ce1Cmp, { mode: 'improve_or_maintain', maxRegressions: 0 }).status, 'rejected')
  assert.equal(admitCandidate(ce1Cand, base, ce1Cmp, { mode: 'improve_or_maintain', maxRegressionRate: 0 }).status, 'rejected')
  assert.equal(admitCandidate(ce1Cand, base, ce1Cmp, { mode: 'improve_or_maintain', maxStrictRegressionRate: 0.2 }).status, 'rejected')

  // Counterexample 2: passRate=1.0 masked an error run -> default maxEvalErrors=0 returns retryable error
  const ce2Cand = {
    passRate: 1,
    strictPassRate: 0.5,
    errorCount: 1,
    inconclusiveRate: 0.5,
    completePairs: false,
    treeSteps: 10,
    treeOutputTokens: 100
  }
  assert.equal(admitCandidate(ce2Cand, { passRate: 1, strictPassRate: 1 }, { verdict: { status: 'pass' } }, { mode: 'pass', requireAggregatePass: true }).status, 'error')
  assert.equal(admitCandidate(ce2Cand, { passRate: 1, strictPassRate: 1 }, { verdict: { status: 'pass' } }, { mode: 'improve_or_maintain', maxEvalErrors: 1, minStrictPassRate: 0.8 }).status, 'rejected')
  assert.equal(admitCandidate(ce2Cand, { passRate: 1, strictPassRate: 0.5 }, { verdict: { status: 'pass' } }, { mode: 'improve_or_maintain', maxEvalErrors: 1, maxInconclusiveRate: 0.2 }).status, 'rejected')
  assert.equal(
    admitCandidate(ce2Cand, { passRate: 1, strictPassRate: 0.5 }, { verdict: { status: 'pass' }, regression: { completePairs: false, unpairedTreatmentTasks: 1, excludedTasks: 0 } }, { mode: 'improve_or_maintain', maxEvalErrors: 1, requireCompletePairs: true }).status,
    'rejected'
  )
  assert.equal(
    admitCandidate(ce2Cand, { passRate: 1, strictPassRate: 0.5 }, { verdict: { status: 'pass' }, regression: { completePairs: false, unpairedTreatmentTasks: 0, unpairedBaselineTasks: 0, excludedTasks: 1 } }, { mode: 'improve_or_maintain', maxEvalErrors: 1, requireCompletePairs: true }).status,
    'inconclusive'
  )

  // Counterexample 3: 0% vs 0% fake admission rejected unless allowZeroPass: true
  const zeroCand = { passRate: 0, strictPassRate: 0, errorCount: 0, treeSteps: 10, treeOutputTokens: 100 }
  assert.equal(admitCandidate(zeroCand, { passRate: 0, strictPassRate: 0 }, { verdict: { status: 'inconclusive' } }, { mode: 'improve_or_maintain' }).status, 'rejected')
  assert.equal(admitCandidate(zeroCand, { passRate: 0, strictPassRate: 0 }, { verdict: { status: 'inconclusive' } }, { mode: 'improve_or_maintain', allowZeroPass: true }).status, 'admitted')

  // Seed drift guards
  const seed = { passRate: 0.9, strictPassRate: 0.9, treeSteps: 10, treeOutputTokens: 100 }
  const drifted = { passRate: 0.8, strictPassRate: 0.8, errorCount: 0, treeSteps: 15, treeOutputTokens: 150 }
  assert.equal(admitCandidate(drifted, { passRate: 0.8, strictPassRate: 0.8 }, { verdict: { status: 'pass' } }, { mode: 'improve_or_maintain', maxSeedPassRateDrop: 0.05 }, { seedMetrics: seed }).status, 'rejected')
  assert.equal(admitCandidate({ ...drifted, passRate: 0.9, strictPassRate: 0.9 }, seed, { verdict: { status: 'pass' } }, { mode: 'improve_or_maintain', maxSeedTreeStepsRatio: 1.2 }, { seedMetrics: seed }).status, 'rejected')
  assert.equal(admitCandidate({ ...drifted, passRate: 0.9, strictPassRate: 0.9, treeSteps: 10 }, seed, { verdict: { status: 'pass' } }, { mode: 'improve_or_maintain', maxSeedTreeOutputTokensRatio: 1.2 }, { seedMetrics: seed }).status, 'rejected')
})

test('immutable harness snapshots copy transitive patch deps, catch hidden plugin rewrites, isolate inherited siblings, and tie-break by complexity (hermetic)', () => {
  const dir = makeTempDir('dsh-orch-snap-')
  try {
    const pluginsDir = join(dir, 'plugins')
    mkdirSync(pluginsDir, { recursive: true })
    const specPath = join(dir, 'eval.yaml')
    writeFileSync(specPath, 'version: 1\ntask:\n  id: t1\nevaluators: []\n')

    const helperPath = join(pluginsDir, 'helper.mjs')
    const pluginPath = join(pluginsDir, 'ctx.mjs')
    const patchPath = join(dir, 'patch.yml')
    const origHelper = 'export const LIMIT = 10\n'
    const origPlugin = "import { LIMIT } from './helper.mjs'\nexport function run() { return LIMIT }\n"
    writeFileSync(helperPath, origHelper)
    writeFileSync(pluginPath, origPlugin)
    writeFileSync(patchPath, '- insert:\n    - id: ctx\n      name: ./plugins/ctx.mjs\n')

    const loaded = loadCampaignConfig({
      version: 1,
      campaign: 'snap-campaign',
      tasks: [{ id: 't1', sessionId: 's1', at: 0, spec: specPath }],
      seedVariant: { patch: patchPath, system: 'base system' },
      mutation: {
        allowFields: ['system', 'patch'],
        maxChangedFiles: 1,
        maxChangedLines: 2
      },
      candidates: [
        { name: 'small-ok', variant: { system: 'base system v2' } }
      ],
      proposer: { command: [process.execPath, '-e', 'console.log("{}")'] },
      reports: { enabled: false },
      budget: { maxRounds: 1, maxCandidates: 5, maxReplayCalls: 10 }
    })

    const replayCalls = []
    let roundSeen = 0
    const tools = {
      runReplayJson(req) {
        replayCalls.push(req)
        return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, arms: [] }
      },
      runEvalJson(req) {
        if (req.action === 'compare') return { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare' }
        return makeFakeAggregate(req.result.group ?? 'small-ok', { passRate: 1, basePassRate: 0.5 })
      },
      runReader() {},
      runProposer() {
        roundSeen += 1
        if (roundSeen === 1) {
          // Rewrite the plugin behind an UNCHANGED patch.yml!
          writeFileSync(pluginPath, [
            "import { LIMIT } from './helper.mjs'",
            'export function run() {',
            '  const a = 1',
            '  const b = 2',
            '  const c = 3',
            '  return LIMIT + a + b + c',
            '}',
            ''
          ].join('\n'))
          return {
            proposals: [
              // Must fail mutation budget even though patch.yml itself has 0 diff
              { name: 'sneaky-plugin', variant: { patch: patchPath } },
              // Omits patch in delta -> must inherit seed's ORIGINAL frozen ctx.mjs
              { name: 'clean-sibling', variant: { system: 'base system v3' } }
            ]
          }
        }
        return { proposals: [], stop: true }
      }
    }

    const archiveDir = join(dir, 'archive')
    const res = runCampaign(loaded, { archiveDir, tools })
    assert.equal(res.status, 'completed')

    // Seed snapshot preserved original plugin + helper untouched
    const seedSnapManifest = JSON.parse(readFileSync(join(archiveDir, 'candidates', 'seed', 'harness', 'manifest.json'), 'utf8'))
    assert.equal(seedSnapManifest.files.length, 3)
    const seedPluginMeta = seedSnapManifest.files.find(f => f.logicalPath.endsWith('plugins/ctx.mjs'))
    assert.ok(seedPluginMeta)
    assert.equal(readFileSync(join(archiveDir, 'candidates', 'seed', 'harness', seedPluginMeta.snapshotRelPath), 'utf8'), origPlugin)

    // First replay ran against snapshot path, NOT live patchPath
    const firstTreatPatch = replayCalls[0].variants[1].patch
    assert.ok(firstTreatPatch.includes(join('candidates', 'small-ok', 'harness', 'files')))
    assert.notEqual(firstTreatPatch, patchPath)

    // sneaky-plugin rejected in mutation stage with 0 replay calls
    const sneaky = res.candidates.find(c => c.id === 'sneaky-plugin')
    assert.equal(sneaky.status, 'rejected')
    assert.equal(sneaky.stage, 'mutation')
    assert.match(sneaky.reason, /changedLines/)
    assert.equal(replayCalls.some(r => r.variants[1].name === 'sneaky-plugin'), false)

    // clean-sibling inherited seed's original frozen ctx.mjs even after live file was dirtied
    const siblingManifest = JSON.parse(readFileSync(join(archiveDir, 'candidates', 'clean-sibling', 'harness', 'manifest.json'), 'utf8'))
    const siblingPluginMeta = siblingManifest.files.find(f => f.logicalPath.endsWith('plugins/ctx.mjs'))
    assert.equal(readFileSync(join(archiveDir, 'candidates', 'clean-sibling', 'harness', siblingPluginMeta.snapshotRelPath), 'utf8'), origPlugin)

    // Occam tie-breaking: equal quality/cost picks smaller complexity.totalChars
    const tied = [
      { id: 'verbose', status: 'admitted', metrics: { passRate: 1, score: 0.9, treeSteps: 5, treeOutputTokens: 100 }, complexity: { totalChars: 500, totalLines: 20 } },
      { id: 'concise', status: 'admitted', metrics: { passRate: 1, score: 0.9, treeSteps: 5, treeOutputTokens: 100 }, complexity: { totalChars: 120, totalLines: 8 } }
    ]
    assert.equal(selectBestCandidate(tied).id, 'concise')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('deep freezeEvalSpecs detects mid-campaign tampering of transitive judge scripts and halts with eval_tampered (hermetic)', () => {
  const dir = makeTempDir('dsh-orch-freeze-')
  try {
    const judgeHelper = join(dir, 'judge-helper.mjs')
    const judgeScript = join(dir, 'judge.mjs')
    const overlayFile = join(dir, 'overlay.txt')
    const specPath = join(dir, 'eval.yaml')

    writeFileSync(judgeHelper, 'export const PASS = true\n')
    writeFileSync(judgeScript, "import { PASS } from './judge-helper.mjs'\nconsole.log(JSON.stringify({ status: PASS ? 'pass' : 'fail' }))\n")
    writeFileSync(overlayFile, 'expected=ok\n')
    writeFileSync(specPath, [
      'version: 1',
      'task:',
      '  id: t1',
      'evaluators:',
      '  - id: j1',
      '    type: command',
      `    command: ["${process.execPath.replaceAll('\\', '\\\\')}", "./judge.mjs"]`,
      '    overlay:',
      '      - from: ./overlay.txt',
      '        to: overlay.txt'
    ].join('\n'))

    const loaded = loadCampaignConfig({
      version: 1,
      campaign: 'freeze-test',
      tasks: [{ id: 't1', sessionId: 's1', at: 0, spec: specPath }],
      mutation: { freezeEvalSpecs: true },
      proposer: { command: [process.execPath, '-e', 'console.log("{}")'] },
      reports: { enabled: false },
      budget: { maxRounds: 2, maxCandidates: 5, maxReplayCalls: 10 }
    })

    const tools = {
      runReplayJson: req => ({ schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, arms: [] }),
      runEvalJson: req => req.action === 'compare'
        ? { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare' }
        : makeFakeAggregate('tampered', { passRate: 1, basePassRate: 0.5 }),
      runReader: () => {},
      runProposer() {
        // Tamper transitive helper dependency of the judge script
        writeFileSync(judgeHelper, 'export const PASS = false // TAMPERED\n')
        return { proposals: [{ name: 'c-after-tamper', variant: { system: 'x' } }] }
      }
    }

    const archiveDir = join(dir, 'archive')
    const res = runCampaign(loaded, { archiveDir, tools })
    assert.equal(res.status, 'error')
    assert.equal(res.stopReason, 'eval_tampered')
    const events = readFileSync(join(archiveDir, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line))
    assert.ok(events.some(e => e.event === 'eval_freeze_violation'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('validation stage sanitizes proposer feedback; Fresh-Seed holdout runs post-search, is idempotent on --resume, and works via verify CLI (hermetic)', async () => {
  const { invoke } = await import('./cli.mjs')
  const dir = makeTempDir('dsh-orch-val-hold-')
  try {
    const specPath = join(dir, 'eval.yaml')
    const holdoutFile = join(dir, 'holdout.yaml')
    writeFileSync(specPath, 'version: 1\ntask:\n  id: t\nevaluators: []\n')
    writeFileSync(holdoutFile, [
      'version: 1',
      'tasks:',
      '  - id: holdout-secret-task',
      '    sessionId: holdout-secret-session-999',
      '    at: 0',
      '    spec: ./eval.yaml',
      'repeats: 1',
      'admission:',
      '  mode: improve_or_maintain',
      '  maxRegressions: 0'
    ].join('\n'))

    const campaignPath = join(dir, 'campaign.yaml')
    writeFileSync(campaignPath, [
      'version: 1',
      'campaign: val-demo',
      'tasks:',
      '  - id: search-t1',
      '    sessionId: search-s1',
      '    at: 0',
      '    spec: ./eval.yaml',
      'validation:',
      '  tasks:',
      '    - id: val-secret-task',
      '      sessionId: val-secret-session-777',
      '      at: 0',
      '      spec: ./eval.yaml',
      '  repeats: 1',
      '  baselineMode: seed',
      '  admission:',
      '    mode: improve_or_maintain',
      'holdout: ./holdout.yaml',
      'candidates:',
      '  - name: val-reject',
      '    variant:',
      '      system: bad-val',
      '  - name: winner',
      '    variant:',
      '      system: good-val',
      'proposer:',
      `  command: ["${process.execPath.replaceAll('\\', '\\\\')}", "-e", "console.log('{}')"]`,
      'reports:',
      '  enabled: false',
      'budget:',
      '  maxRounds: 1',
      '  maxCandidates: 5',
      '  maxReplayCalls: 7'
    ].join('\n'))

    const loaded = loadCampaignConfig(campaignPath)
    const replayLog = []
    let proposerInputSeen = null
    let holdoutPassRate = 0.9

    const tools = {
      runReplayJson(req) {
        replayLog.push(req)
        return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, arms: [] }
      },
      runEvalJson(req) {
        if (req.action === 'compare') {
          return { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare', sessionId: req.result.parent }
        }
        const raw = req.result
        const sessId = raw.sessionId ?? ''
        const isVal = sessId === 'val-secret-session-777'
        const isHoldout = sessId === 'holdout-secret-session-999'
        if (isVal) {
          const isBad = replayLog.at(-1)?.variants?.[1]?.name === 'val-reject'
          return makeFakeAggregate(replayLog.at(-1).variants[1].name, {
            passRate: isBad ? 0.2 : 0.9,
            basePassRate: 0.5,
            cmpStatus: isBad ? 'fail' : 'pass'
          })
        }
        if (isHoldout) {
          const agg = makeFakeAggregate(replayLog.at(-1).variants[1].name, {
            passRate: holdoutPassRate,
            basePassRate: 0.5,
            cmpStatus: holdoutPassRate >= 0.5 ? 'pass' : 'fail'
          })
          agg.comparisons[0].regression = {
            pairedTasks: 1,
            excludedTasks: 0,
            unpairedBaselineTasks: 0,
            unpairedTreatmentTasks: 0,
            completePairs: true,
            regressedCount: holdoutPassRate >= 0.5 ? 0 : 1,
            regressionRate: holdoutPassRate >= 0.5 ? 0 : 1,
            strictRegressionRate: holdoutPassRate >= 0.5 ? 0 : 1
          }
          return agg
        }
        return makeFakeAggregate(replayLog.at(-1).variants[1].name, { passRate: 1, basePassRate: 0.5 })
      },
      runReader() {},
      runProposer(input) {
        proposerInputSeen = input
        return { proposals: [], stop: true }
      }
    }

    const archiveDir = join(dir, 'archive')
    const res = runCampaign(loaded, { archiveDir, tools })
    assert.equal(res.status, 'completed')
    assert.equal(res.bestCandidateId, 'winner')
    assert.equal(res.candidates.find(c => c.id === 'val-reject').status, 'rejected')
    assert.equal(res.candidates.find(c => c.id === 'val-reject').stage, 'validation')
    assert.equal(res.candidates.find(c => c.id === 'winner').status, 'admitted')

    // Proposer input contains sanitized validation metrics and ZERO secret task/session IDs or holdout info
    assert.ok(proposerInputSeen)
    const serialized = JSON.stringify(proposerInputSeen)
    assert.equal(serialized.includes('val-secret-task'), false)
    assert.equal(serialized.includes('val-secret-session-777'), false)
    assert.equal(serialized.includes('holdout-secret-task'), false)
    assert.equal(serialized.includes('holdout-secret-session-999'), false)
    assert.equal(serialized.includes('holdout'), false)
    const valHist = proposerInputSeen.history.find(h => h.id === 'winner').validation
    assert.equal(valHist.status, 'admitted')
    assert.equal(valHist.metrics.passRate, 0.9)

    // Holdout ran automatically in Phase 3 against Fresh Seed baseline (5 replay calls exact: 2*2 + 1)
    assert.equal(res.budgetUsed.replayCalls, 5)
    assert.equal(res.holdout.candidateId, 'winner')
    assert.equal(res.holdout.baselineId, 'seed (fresh)')
    assert.equal(res.holdout.status, 'admitted')
    assert.ok(readFileSync(join(archiveDir, 'summary.md'), 'utf8').includes('## Holdout Verification'))

    // status CLI exposes holdout summary
    const statusOut = invoke({ action: 'status', archive: archiveDir })
    assert.equal(statusOut.holdout.status, 'admitted')

    // --resume is idempotent and does NOT re-run holdout verification for the same non-error winner
    const callsBeforeResume = replayLog.length
    const resumed = runCampaign(loaded, { archiveDir, resume: true, tools })
    assert.equal(replayLog.length, callsBeforeResume)
    assert.equal(resumed.holdout.status, 'admitted')

    // Standalone verify CLI always executes fresh and writes --out
    holdoutPassRate = 0.1
    const verifyOutPath = join(dir, 'verify-out.json')
    const verifyOut = invoke({
      action: 'verify',
      archive: archiveDir,
      holdout: holdoutFile,
      out: verifyOutPath
    }, { tools })
    assert.equal(verifyOut.action, 'verify')
    assert.equal(verifyOut.status, 'rejected')
    assert.equal(replayLog.length, callsBeforeResume + 1)
    assert.equal(JSON.parse(readFileSync(verifyOutPath, 'utf8')).status, 'rejected')
    // Holdout failure never alters bestCandidateId or frontierIds
    const afterStatus = invoke({ action: 'status', archive: archiveDir })
    assert.equal(afterStatus.bestCandidateId, 'winner')
    assert.ok(afterStatus.frontierIds.includes('winner'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('integration (no dsh): real eval/cli.mjs regression_gate and reader/bin/cli.mjs Regression column', {
  skip: !existsSync(resolve(here, '..', 'eval', 'cli.mjs')) || !existsSync(resolve(here, '..', 'reader', 'bin', 'cli.mjs'))
}, () => {
  const evalCli = resolve(here, '..', 'eval', 'cli.mjs')
  const readerCli = resolve(here, '..', 'reader', 'bin', 'cli.mjs')
  const dir = makeTempDir('dsh-orch-v030-int-')
  try {
    const specPath = join(dir, 'spec.yaml')
    writeFileSync(specPath, [
      'version: 1',
      'task: t',
      'evaluators:',
      '  - id: marker',
      '    type: metric',
      '    field: finalText',
      '    contains: PASS',
      '    required: true'
    ].join('\n') + '\n')

    const loaded = loadCampaignConfig({
      version: 1,
      campaign: 'v030-real-eval-reader',
      tasks: [
        { id: 't1', sessionId: 's1', at: 0, spec: specPath },
        { id: 't2', sessionId: 's2', at: 0, spec: specPath }
      ],
      repeats: 1,
      admission: { mode: 'improve_or_maintain', requireAggregatePass: true, maxRegressions: 0 },
      aggregateConfig: { version: 1, regression_gate: { max_rate: 0 } },
      candidates: [{ name: 'tradeoff', variant: { system: 'swap' } }],
      reports: { enabled: true, formats: ['html', 'md'] }
    })

    const runNodeJson = (bin, req) => {
      const r = spawnSync(process.execPath, [bin, '--json'], {
        input: JSON.stringify(req),
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024
      })
      assert.equal(r.status, 0, `${bin} failed: ${r.stdout}\n${r.stderr}`)
      return JSON.parse(r.stdout)
    }

    const tools = {
      runReplayJson(req) {
        const isT1 = req.id === 's1'
        const mkArm = (name, ok) => ({
          name,
          group: name,
          repeat: 1,
          id: `${req.id}-${name}`,
          status: 'completed',
          finalText: ok ? 'PASS' : 'FAIL',
          steps: 2,
          modelCalls: 1,
          toolCalls: 0,
          toolErrors: 0,
          durationMs: 10,
          usage: { inputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, reasoningTokens: 0 },
          tree: { steps: 2, modelCalls: 1, toolCalls: 0, toolErrors: 0, usage: { inputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, reasoningTokens: 0 } },
          subagents: { count: 0, activations: 0, maxDepth: 0, failed: 0, accountingComplete: true, concurrentWriters: false }
        })
        const arms = [
          mkArm('baseline', isT1),
          mkArm('tradeoff', !isT1)
        ]
        return {
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/replay',
          action: 'compare',
          parent: req.id,
          at: req.at,
          boundary: 'step/end',
          repeats: req.repeats,
          // t1 regresses (PASS -> FAIL), t2 fixes (FAIL -> PASS)
          arms,
          comparison: { baseline: arms[0].name, deltas: [] }
        }
      },
      runEvalJson: req => runNodeJson(evalCli, req),
      runReader(artifact, { format, title, out }) {
        const r = spawnSync(process.execPath, [readerCli, '--format', format, '--title', title, '--out', out], {
          input: JSON.stringify(artifact),
          encoding: 'utf8',
          maxBuffer: 32 * 1024 * 1024
        })
        assert.equal(r.status, 0, `reader failed: ${r.stderr}`)
      }
    }

    const archiveDir = join(dir, 'archive')
    const res = runCampaign(loaded, { archiveDir, tools })
    const cand = res.candidates.find(c => c.id === 'tradeoff')
    assert.equal(cand.status, 'rejected')
    assert.equal(cand.metrics.regressionRate, 1)
    assert.equal(cand.metrics.regressedCount, 1)

    const html = readFileSync(join(archiveDir, 'candidates', 'tradeoff', 'reports', 'aggregate.html'), 'utf8')
    const md = readFileSync(join(archiveDir, 'candidates', 'tradeoff', 'reports', 'aggregate.md'), 'utf8')
    assert.match(html, /<th>Regression<\/th>/)
    assert.match(md, /\| Regression \|/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('regression (v0.3.0 review): baseline errorCount, seed.metrics guard, distinct patch pairing, string-form eval freeze, maxSeed* config validation, and holdout error retry', async () => {
  const { buildEvalFreezeManifest, evaluateMutationBudget, materializeHarnessSnapshot, verifyEvalFreeze } = await import('./harness.mjs')
  const dir = makeTempDir('dsh-orch-v030-reg-')
  try {
    // 1. admitCandidate rejects baseline operational error even when candidate errorCount === 0
    assert.equal(
      admitCandidate(
        { passRate: 0.5, strictPassRate: 0.5, errorCount: 0, treeSteps: 2, treeOutputTokens: 10 },
        { passRate: 0, strictPassRate: 0, errorCount: 1 },
        { verdict: { status: 'pass' }, regression: { regressedCount: 0, regressionRate: 0, completePairs: false } },
        { mode: 'improve_or_maintain', maxEvalErrors: 0, maxRegressions: 0 }
      ).status,
      'error'
    )

    // 2. seed.metrics is NOT poisoned when first L2 run has baseline errorCount > 0
    const specPath = join(dir, 'eval.yaml')
    writeFileSync(specPath, 'version: 1\ntask: t\nevaluators: []\n')
    const seedGuardLoaded = loadCampaignConfig({
      version: 1,
      campaign: 'seed-guard',
      tasks: [{ id: 't1', sessionId: 's1', at: 0, spec: specPath }],
      candidates: [
        { name: 'c1', variant: { system: 'a' } },
        { name: 'c2', variant: { system: 'b' } }
      ],
      reports: { enabled: false },
      budget: { maxConsecutiveErrors: 5 }
    })
    let l2Idx = 0
    const seedGuardRes = runCampaign(seedGuardLoaded, {
      archiveDir: join(dir, 'arch-seed-guard'),
      tools: {
        runReplayJson: req => ({ schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, arms: [] }),
        runEvalJson(req) {
          if (req.action === 'compare') return { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare' }
          l2Idx += 1
          const agg = makeFakeAggregate(l2Idx === 1 ? 'c1' : 'c2', { passRate: 1, basePassRate: l2Idx === 1 ? 0 : 0.75 })
          if (l2Idx === 1) agg.groups.baseline.binary.error = 1
          return agg
        },
        runReader() {}
      }
    })
    assert.equal(seedGuardRes.candidates.find(c => c.id === 'c1').status, 'error')
    assert.equal(seedGuardRes.candidates.find(c => c.id === 'c2').status, 'admitted')
    assert.equal(seedGuardRes.candidates.find(c => c.id === 'seed').metrics.passRate, 0.75)

    // 3. Distinct patch filenames (seed.yml vs c1.yml) pair root entrypoints without double-counting
    const patchDir = join(dir, 'patches')
    mkdirSync(patchDir, { recursive: true })
    const seedPatch = join(patchDir, 'seed.yml')
    const candPatch = join(patchDir, 'c1.yml')
    const sharedLines = Array.from({ length: 12 }, (_, i) => `line_${i}: value_${i}`)
    writeFileSync(seedPatch, sharedLines.join('\n') + '\n')
    const edited = [...sharedLines]
    edited[3] = 'line_3: updated_3'
    writeFileSync(candPatch, edited.join('\n') + '\n')

    const archSnap = join(dir, 'arch-pair')
    const seedSnap = materializeHarnessSnapshot({
      archiveDir: archSnap,
      baseDir: dir,
      candidateId: 'seed',
      variant: { patch: seedPatch }
    })
    const candSnap = materializeHarnessSnapshot({
      archiveDir: archSnap,
      baseDir: dir,
      candidateId: 'c1',
      parentId: 'seed',
      variant: { patch: candPatch },
      variantDelta: { patch: candPatch },
      parentCandidate: { harness: seedSnap.summary }
    })
    const budgetRes = evaluateMutationBudget({
      mutationCfg: { maxChangedFiles: 1, maxChangedLines: 2 },
      parentVariant: { patch: seedPatch },
      candVariant: { patch: candPatch },
      parentManifest: seedSnap.manifest,
      candManifest: candSnap.manifest,
      parentHarnessDir: seedSnap.harnessDir,
      candHarnessDir: candSnap.harnessDir
    })
    assert.equal(budgetRes.passed, true, budgetRes.violations.join('; '))
    assert.equal(budgetRes.changedFiles.length, 1)
    assert.equal(budgetRes.changedLines, 2) // 1 deleted + 1 added line, NOT 24

    // 4. String-form ev.command and DATA_EXTS args are frozen by buildEvalFreezeManifest
    const strHelper = join(dir, 'str-helper.mjs')
    const strJudge = join(dir, 'str-judge.mjs')
    const strData = join(dir, 'expected.json')
    const strSpec = join(dir, 'str-spec.yaml')
    writeFileSync(strHelper, 'export const OK = true\n')
    writeFileSync(strJudge, "import { OK } from './str-helper.mjs'\nconsole.log(OK)\n")
    writeFileSync(strData, '{"ok":true}\n')
    writeFileSync(strSpec, [
      'version: 1',
      'task: str-cmd',
      'evaluators:',
      '  - id: j',
      '    type: command',
      '    command: "node ./str-judge.mjs ./expected.json"'
    ].join('\n'))
    const manifest = buildEvalFreezeManifest({
      tasks: [{ id: 't1', spec: strSpec }]
    }, { baseDir: dir })
    const frozenPaths = manifest.files.map(f => f.path)
    assert.ok(frozenPaths.includes(strJudge))
    assert.ok(frozenPaths.includes(strHelper))
    assert.ok(frozenPaths.includes(strData))
    writeFileSync(strHelper, 'export const OK = false\n')
    assert.throws(() => verifyEvalFreeze(manifest), /Eval freeze violation/)

    // 5. maxSeed* rejected in canary.admission and non-seed validation.admission
    assert.throws(
      () => loadCampaignConfig({
        version: 1,
        campaign: 'bad-canary-seed',
        tasks: [
          { id: 't1', sessionId: 's1', at: 0, spec: specPath },
          { id: 't2', sessionId: 's2', at: 0, spec: specPath }
        ],
        canary: { tasks: ['t1'], admission: { maxSeedPassRateDrop: 0.1 } },
        candidates: [{ name: 'c1', variant: { system: 'x' } }]
      }),
      /canary\.admission\.maxSeedPassRateDrop/
    )
    assert.throws(
      () => loadCampaignConfig({
        version: 1,
        campaign: 'bad-val-seed',
        tasks: [{ id: 't1', sessionId: 's1', at: 0, spec: specPath }],
        validation: {
          tasks: [{ id: 'v1', sessionId: 'vs1', at: 0, spec: specPath }],
          baselineMode: 'parent',
          admission: { maxSeedTreeStepsRatio: 1.2 }
        },
        candidates: [{ name: 'c1', variant: { system: 'x' } }]
      }),
      /validation\.admission\.maxSeedTreeStepsRatio/
    )

    // 6. Phase 3 holdout operational exception records state.holdout.status === 'error' and retries on --resume
    const holdErrLoaded = loadCampaignConfig({
      version: 1,
      campaign: 'hold-err-retry',
      tasks: [{ id: 't1', sessionId: 's1', at: 0, spec: specPath }],
      holdout: { tasks: [{ id: 'h1', sessionId: 'hs1', at: 0, spec: specPath }], repeats: 1 },
      candidates: [{ name: 'win', variant: { system: 'w' } }],
      reports: { enabled: false },
      budget: { maxReplayCalls: 5 }
    })
    let holdCalls = 0
    const holdErrTools = {
      runReplayJson(req) {
        if (req.id === 'hs1') {
          holdCalls += 1
          if (holdCalls === 1) throw new Error('holdout infra timeout')
        }
        return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, arms: [] }
      },
      runEvalJson: req => req.action === 'compare'
        ? { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare' }
        : makeFakeAggregate('win', { passRate: 1, basePassRate: 0.5 }),
      runReader() {}
    }
    const holdErrArch = join(dir, 'arch-hold-err')
    const r1 = runCampaign(holdErrLoaded, { archiveDir: holdErrArch, tools: holdErrTools })
    assert.equal(r1.status, 'completed')
    assert.equal(r1.holdout.status, 'error')
    assert.match(r1.holdout.reason, /holdout infra timeout/)
    assert.ok(readFileSync(join(holdErrArch, 'summary.md'), 'utf8').includes('## Holdout Verification'))

    const r2 = runCampaign(holdErrLoaded, { archiveDir: holdErrArch, resume: true, tools: holdErrTools })
    assert.equal(holdCalls, 2)
    assert.equal(r2.holdout.status, 'admitted')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('regression (0.3.1): holdoutHash invalidates stale holdout on --resume, marks unverified when budget exhausted, and session holdout freeze catches mid-run tampering', () => {
  const dir = makeTempDir('dsh-orch-v031-hold-')
  try {
    const searchSpec = join(dir, 'search.yaml')
    const holdSpec = join(dir, 'holdout-spec.yaml')
    writeFileSync(searchSpec, 'version: 1\ntask: s\nevaluators: []\n')
    writeFileSync(holdSpec, 'version: 1\ntask: h\nevaluators: []\n# rule: v1\n')

    const makeCfg = maxReplayCalls => loadCampaignConfig({
      version: 1,
      campaign: 'hold-hash-test',
      tasks: [{ id: 's1', sessionId: 'sess-s1', at: 0, spec: searchSpec }],
      mutation: { freezeEvalSpecs: true },
      holdout: { tasks: [{ id: 'h1', sessionId: 'sess-h1', at: 0, spec: holdSpec }], repeats: 1 },
      candidates: [{ name: 'win', variant: { system: 'v1' } }],
      reports: { enabled: false },
      budget: { maxReplayCalls }
    })

    let holdStatus = 'pass'
    let holdPassRate = 0.9
    let holdCalls = 0
    const tools = {
      runReplayJson(req) {
        if (req.id === 'sess-h1') holdCalls += 1
        return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, arms: [] }
      },
      runEvalJson(req) {
        if (req.action === 'compare') {
          return { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare', sessionId: req.result.parent }
        }
        if (req.result.sessionId === 'sess-h1') {
          return makeFakeAggregate('win', { passRate: holdPassRate, basePassRate: 0.5, cmpStatus: holdStatus })
        }
        return makeFakeAggregate('win', { passRate: 1, basePassRate: 0.5 })
      },
      runReader() {}
    }

    const arch = join(dir, 'archive')
    // Run 1: admitted under rule v1 (2 replay calls total: 1 search + 1 holdout)
    const r1 = runCampaign(makeCfg(3), { archiveDir: arch, tools })
    assert.equal(r1.status, 'completed')
    assert.equal(r1.holdout.status, 'admitted')
    assert.ok(r1.holdout.holdoutHash)
    assert.equal(holdCalls, 1)
    const hashV1 = r1.holdout.holdoutHash

    // Resume without changes -> reuses cached holdout (0 extra replay calls)
    const rSame = runCampaign(makeCfg(3), { archiveDir: arch, resume: true, tools })
    assert.equal(holdCalls, 1)
    assert.equal(rSame.holdout.holdoutHash, hashV1)
    assert.equal(rSame.holdout.status, 'admitted')

    // Modify holdout spec (rule v2) -> --resume MUST re-verify (not reuse stale admitted!)
    writeFileSync(holdSpec, 'version: 1\ntask: h\nevaluators: []\n# rule: v2\n')
    holdStatus = 'fail'
    holdPassRate = 0.1
    const r2 = runCampaign(makeCfg(3), { archiveDir: arch, resume: true, tools })
    assert.equal(holdCalls, 2)
    assert.equal(r2.holdout.status, 'rejected')
    assert.notEqual(r2.holdout.holdoutHash, hashV1)

    // Modify holdout spec again (rule v3) with exhausted budget (3/3 used) -> MUST mark unverified
    writeFileSync(holdSpec, 'version: 1\ntask: h\nevaluators: []\n# rule: v3\n')
    const r3 = runCampaign(makeCfg(3), { archiveDir: arch, resume: true, tools })
    assert.equal(holdCalls, 2)
    assert.equal(r3.holdout.status, 'unverified')
    assert.equal(r3.budgetUsed.replayCalls, 3)
    const events = readFileSync(join(arch, 'events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.ok(events.some(e => e.event === 'holdout_unverified'))

    // Session holdout freeze: mid-run tampering by proposer MUST stop campaign with eval_tampered
    const tamperCfg = loadCampaignConfig({
      version: 1,
      campaign: 'hold-tamper-midrun',
      tasks: [{ id: 's1', sessionId: 'sess-s1', at: 0, spec: searchSpec }],
      mutation: { freezeEvalSpecs: true },
      holdout: { tasks: [{ id: 'h1', sessionId: 'sess-h1', at: 0, spec: holdSpec }], repeats: 1 },
      proposer: { command: [process.execPath, '-e', 'console.log("{}")'] },
      reports: { enabled: false },
      budget: { maxRounds: 1, maxCandidates: 3, maxReplayCalls: 10 }
    })
    const tamperRes = runCampaign(tamperCfg, {
      archiveDir: join(dir, 'arch-tamper'),
      tools: {
        ...tools,
        runProposer() {
          writeFileSync(holdSpec, 'version: 1\ntask: h\nevaluators: []\n# TAMPERED MID-RUN\n')
          return { proposals: [{ name: 'c1', variant: { system: 'x' } }] }
        }
      }
    })
    assert.equal(tamperRes.status, 'error')
    assert.equal(tamperRes.stopReason, 'eval_tampered')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('regression (0.3.1): verifyHarnessSnapshot detects tampered plugin and missing manifest across holdout, resume, and inheritance', async () => {
  const { materializeHarnessSnapshot, verifyHarnessSnapshot } = await import('./harness.mjs')
  const dir = makeTempDir('dsh-orch-v031-snap-')
  try {
    const specPath = join(dir, 'spec.yaml')
    const pluginPath = join(dir, 'plugin.mjs')
    const patchPath = join(dir, 'patch.yml')
    writeFileSync(specPath, 'version: 1\ntask: t\nevaluators: []\n')
    writeFileSync(pluginPath, 'export const TAG = "v1"\n')
    writeFileSync(patchPath, '- insert:\n    - id: p\n      name: ./plugin.mjs\n')

    const loaded = loadCampaignConfig({
      version: 1,
      campaign: 'snap-verify-test',
      tasks: [{ id: 't1', sessionId: 's1', at: 0, spec: specPath }],
      seedVariant: { patch: patchPath, system: 'base' },
      mutation: { freezeEvalSpecs: false },
      candidates: [{ name: 'tagged', variant: { system: 'base v2' } }],
      reports: { enabled: false }
    })

    let replayCount = 0
    const tools = {
      runReplayJson(req) {
        replayCount += 1
        return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, arms: [] }
      },
      runEvalJson: req => req.action === 'compare'
        ? { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare' }
        : makeFakeAggregate('tagged', { passRate: 1, basePassRate: 0.5 }),
      runReader() {}
    }

    const arch = join(dir, 'archive')
    const res = runCampaign(loaded, { archiveDir: arch, tools })
    assert.equal(res.status, 'completed')
    const tagged = res.candidates.find(c => c.id === 'tagged')
    const manifest = verifyHarnessSnapshot(tagged)
    const pluginEntry = manifest.files.find(f => f.logicalPath.endsWith('plugin.mjs'))
    const snapPluginPath = join(tagged.harness.dir, pluginEntry.snapshotRelPath)
    const origSnapContent = readFileSync(snapPluginPath, 'utf8')

    // Tamper frozen plugin file (keep manifest.json unchanged)
    writeFileSync(snapPluginPath, 'export const TAG = "v2-tampered"\n')
    const beforeVerifyReplays = replayCount

    // 1. verifyHoldout fails closed with 0 replay calls and logs harness_snapshot_violation
    assert.throws(
      () => verifyHoldout(arch, { tasks: [{ id: 'h1', sessionId: 'hs1', at: 0, spec: specPath }] }, { candidateId: 'tagged', tools }),
      err => err.code === 'HARNESS_SNAPSHOT_TAMPERED'
    )
    assert.equal(replayCount, beforeVerifyReplays)

    // 2. runCampaign --resume fails closed
    assert.throws(
      () => runCampaign(loaded, { archiveDir: arch, resume: true, tools }),
      err => err.code === 'HARNESS_SNAPSHOT_TAMPERED'
    )

    // 3. Inheriting from a tampered parent snapshot fails closed
    assert.throws(
      () => materializeHarnessSnapshot({
        archiveDir: arch,
        baseDir: dir,
        candidateId: 'child-of-tampered',
        parentId: 'tagged',
        variant: { patch: patchPath, system: 'base v3' },
        variantDelta: { system: 'base v3' },
        parentCandidate: tagged
      }),
      err => err.code === 'HARNESS_SNAPSHOT_TAMPERED'
    )

    const events = readFileSync(join(arch, 'events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.ok(events.some(e => e.event === 'harness_snapshot_violation'))

    // 4. Restore file, delete manifest.json -> verifyHoldout MUST fail closed (no silent fallback to live patchPath)
    writeFileSync(snapPluginPath, origSnapContent)
    rmSync(tagged.harness.manifestPath)
    assert.throws(
      () => verifyHoldout(arch, { tasks: [{ id: 'h1', sessionId: 'hs1', at: 0, spec: specPath }] }, { candidateId: 'tagged', tools }),
      err => err.code === 'HARNESS_SNAPSHOT_TAMPERED'
    )
    assert.equal(replayCount, beforeVerifyReplays)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('regression (0.3.1): validation stage exceptions do not leak sessionId to proposer-input.json', () => {
  const dir = makeTempDir('dsh-orch-v031-valerr-')
  try {
    const specPath = join(dir, 'spec.yaml')
    writeFileSync(specPath, 'version: 1\ntask: t\nevaluators: []\n')

    const loaded = loadCampaignConfig({
      version: 1,
      campaign: 'val-err-sanitize',
      tasks: [{ id: 't1', sessionId: 'search-s1', at: 0, spec: specPath }],
      validation: {
        tasks: [{ id: 'v1', sessionId: 'val-private-session-300', at: 0, spec: specPath }],
        repeats: 1
      },
      candidates: [{ name: 'c1', variant: { system: 'opt' } }],
      proposer: { command: [process.execPath, '-e', 'console.log("{}")'] },
      reports: { enabled: false },
      budget: { maxRounds: 1, maxCandidates: 5, maxReplayCalls: 10, maxConsecutiveErrors: 5 }
    })

    let capturedInput = null
    const arch = join(dir, 'archive')
    const res = runCampaign(loaded, {
      archiveDir: arch,
      tools: {
        runReplayJson(req) {
          if (req.id === 'val-private-session-300') {
            throw new Error('dsh-replay failed (exit 1): session "val-private-session-300" not found')
          }
          return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, arms: [] }
        },
        runEvalJson: req => req.action === 'compare'
          ? { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare' }
          : makeFakeAggregate('c1', { passRate: 1, basePassRate: 0.5 }),
        runReader() {},
        runProposer(input) {
          capturedInput = input
          return { proposals: [], stop: true }
        }
      }
    })

    const c1 = res.candidates.find(c => c.id === 'c1')
    assert.equal(c1.status, 'error')
    assert.equal(c1.stage, 'validation')
    assert.equal(c1.reason, 'Validation infrastructure error.')
    assert.match(c1.internalError, /val-private-session-300/)

    assert.ok(capturedInput)
    const serialized = JSON.stringify(capturedInput)
    assert.equal(serialized.includes('val-private-session-300'), false)
    assert.equal(serialized.includes('internalError'), false)
    assert.equal(capturedInput.history.find(h => h.id === 'c1').reason, 'Validation infrastructure error.')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('regression (0.3.1): cross-split task identity isolation rejects renamed duplicate session/checkpoint', () => {
  const dir = makeTempDir('dsh-orch-v031-ident-')
  try {
    const specPath = join(dir, 'spec.yaml')
    const base = {
      version: 1,
      campaign: 'ident-test',
      tasks: [{ id: 'train-1', sessionId: 'session-abc', turn: 1, spec: specPath }],
      candidates: [{ name: 'c1', variant: { system: 'x' } }]
    }

    // Same sessionId + turn with different id across tasks vs validation -> REJECT
    assert.throws(
      () => loadCampaignConfig({
        ...base,
        validation: { tasks: [{ id: 'val-1', sessionId: 'session-abc', turn: 1, spec: specPath }] }
      }),
      /duplicates a campaign task identity/
    )

    // Same sessionId + turn with different id across tasks vs holdout -> REJECT
    assert.throws(
      () => loadCampaignConfig({
        ...base,
        holdout: { tasks: [{ id: 'test-1', sessionId: 'session-abc', turn: 1, spec: specPath }] }
      }),
      /duplicates a campaign\/validation task identity/
    )

    // Same sessionId + turn across validation vs holdout -> REJECT
    assert.throws(
      () => loadCampaignConfig({
        ...base,
        validation: { tasks: [{ id: 'val-1', sessionId: 'session-xyz', turn: 2, spec: specPath }] },
        holdout: { tasks: [{ id: 'test-1', sessionId: 'session-xyz', turn: 2, spec: specPath }] }
      }),
      /duplicates a campaign\/validation task identity/
    )

    // Different turn -> ALLOW
    assert.doesNotThrow(() => loadCampaignConfig({
      ...base,
      holdout: { tasks: [{ id: 'test-1', sessionId: 'session-abc', turn: 2, spec: specPath }] }
    }))

    // Different project -> ALLOW
    assert.doesNotThrow(() => loadCampaignConfig({
      ...base,
      project: 'proj-train',
      holdout: { project: 'proj-holdout', tasks: [{ id: 'test-1', sessionId: 'session-abc', turn: 1, spec: specPath }] }
    }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('regression (0.3.1 review): nulled patchSnapshotRelPath, deleted variant, Stage 0b unverified parent, verification.json sync, and standalone verify isolation', async () => {
  const { verifyHarnessSnapshot } = await import('./harness.mjs')
  const dir = makeTempDir('dsh-orch-v031-rev-')
  try {
    const specPath = join(dir, 'spec.yaml')
    const pluginPath = join(dir, 'p.mjs')
    const patch1 = join(dir, 'patch1.yml')
    const patch2 = join(dir, 'patch2.yml')
    writeFileSync(specPath, 'version: 1\ntask: t\nevaluators: []\n')
    writeFileSync(pluginPath, 'export const X = 1\n')
    writeFileSync(patch1, '- insert:\n    - id: p\n      name: ./p.mjs\n')
    writeFileSync(patch2, '- insert:\n    - id: p\n      name: ./p.mjs\n# changed\n')

    const loaded = loadCampaignConfig({
      version: 1,
      campaign: 'rev-031',
      tasks: [{ id: 'search-t1', sessionId: 'sess-search-1', at: 0, spec: specPath }],
      seedVariant: { patch: patch1, system: 'base' },
      mutation: { allowFields: ['system', 'patch'], maxChangedLines: 5, freezeEvalSpecs: false },
      candidates: [{ name: 'c1', variant: { patch: patch2 } }],
      holdout: { tasks: [{ id: 'h1', sessionId: 'sess-hold-1', at: 0, spec: specPath }], repeats: 1 },
      reports: { enabled: false },
      budget: { maxReplayCalls: 2 }
    })

    const tools = {
      runReplayJson: req => ({ schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, arms: [] }),
      runEvalJson: req => req.action === 'compare'
        ? { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare' }
        : makeFakeAggregate('c1', { passRate: 1, basePassRate: 0.5 }),
      runReader() {}
    }

    const arch = join(dir, 'arch')
    const r1 = runCampaign(loaded, { archiveDir: arch, tools })
    assert.equal(r1.holdout.status, 'admitted')

    // 1. Standalone verifyHoldout rejects leaked search task with renamed ID
    assert.throws(
      () => verifyHoldout(arch, { tasks: [{ id: 'renamed-search', sessionId: 'sess-search-1', at: 0, spec: specPath }] }, { candidateId: 'c1', tools }),
      /duplicates a campaign\/validation task identity/
    )

    // 2. When holdout changes and budget is exhausted on --resume, verification.json on disk is synced to unverified
    writeFileSync(specPath, 'version: 1\ntask: t\nevaluators: []\n# holdout changed\n')
    const r2 = runCampaign(loaded, { archiveDir: arch, resume: true, tools })
    assert.equal(r2.holdout.status, 'unverified')
    const diskVerify = JSON.parse(readFileSync(join(arch, 'holdout', 'c1', 'verification.json'), 'utf8'))
    assert.equal(diskVerify.status, 'unverified')
    assert.equal(diskVerify.holdoutHash, r2.holdout.holdoutHash)

    // 3. Nulling manifest.patchSnapshotRelPath (keeping filesHash/manifestHash intact) fails verifyHarnessSnapshot
    const c1 = r1.candidates.find(c => c.id === 'c1')
    const origManifestText = readFileSync(c1.harness.manifestPath, 'utf8')
    const parsedManifest = JSON.parse(origManifestText)
    parsedManifest.patchSnapshotRelPath = null
    writeFileSync(c1.harness.manifestPath, JSON.stringify(parsedManifest, null, 2))
    assert.throws(() => verifyHarnessSnapshot(c1), err => err.code === 'HARNESS_SNAPSHOT_TAMPERED')
    writeFileSync(c1.harness.manifestPath, origManifestText)

    // 4. Non-object variant fails verifyHarnessSnapshot cleanly with HARNESS_SNAPSHOT_TAMPERED
    assert.throws(
      () => verifyHarnessSnapshot({ ...c1, variant: null }),
      err => err.code === 'HARNESS_SNAPSHOT_TAMPERED'
    )

    // 5. Deleting parent manifest.json mid-campaign before evaluating a child with a NEW patch halts Stage 0b with harness_tampered
    const stage0bArch = join(dir, 'arch-stage0b')
    const stage0bCfg = loadCampaignConfig({
      version: 1,
      campaign: 'rev-031-stage0b',
      tasks: [{ id: 'search-t1', sessionId: 'sess-search-1', at: 0, spec: specPath }],
      seedVariant: { patch: patch1, system: 'base' },
      mutation: { allowFields: ['system', 'patch'], maxChangedLines: 5, freezeEvalSpecs: false },
      candidates: [{ name: 'c1', variant: { patch: patch2 } }],
      proposer: { command: [process.execPath, '-e', 'console.log("{}")'] },
      selectionPolicy: 'latest_admitted',
      reports: { enabled: false },
      budget: { maxRounds: 1, maxCandidates: 5, maxReplayCalls: 10 }
    })
    const stage0bRes = runCampaign(stage0bCfg, {
      archiveDir: stage0bArch,
      tools: {
        ...tools,
        runProposer() {
          rmSync(join(stage0bArch, 'candidates', 'c1', 'harness', 'manifest.json'))
          return { proposals: [{ name: 'c2', variant: { patch: patch2 } }] }
        }
      }
    })
    assert.equal(stage0bRes.status, 'error')
    assert.equal(stage0bRes.stopReason, 'harness_tampered')

    // 6. Deleting candidate.variant in state.json fails --resume with HARNESS_SNAPSHOT_TAMPERED
    const statePath = join(arch, 'state.json')
    const stateObj = JSON.parse(readFileSync(statePath, 'utf8'))
    const c1State = stateObj.candidates.find(c => c.id === 'c1')
    delete c1State.variant
    writeFileSync(statePath, JSON.stringify(stateObj, null, 2))
    assert.throws(
      () => runCampaign(loaded, { archiveDir: arch, resume: true, tools }),
      err => err.code === 'HARNESS_SNAPSHOT_TAMPERED'
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('regression (0.3.2): blocks mixed at/turn across splits, verifies snapshots per task replay, and strips internalError from run/status CLI by default', async () => {
  const { invoke, parseArgs } = await import('./cli.mjs')
  const { verifyHarnessSnapshot } = await import('./harness.mjs')
  const dir = makeTempDir('dsh-orch-v032-')
  try {
    const specPath = join(dir, 'spec.yaml')
    const pluginPath = join(dir, 'p.mjs')
    const patchPath = join(dir, 'patch.yml')
    writeFileSync(specPath, 'version: 1\ntask: t\nevaluators: []\n')
    writeFileSync(pluginPath, 'export const VER = "v1"\n')
    writeFileSync(patchPath, '- insert:\n    - id: p\n      name: ./p.mjs\n')

    // 1. Mixed turn vs at on same session across search/validation/holdout is rejected
    const baseCfg = {
      version: 1,
      campaign: 'v032-mix',
      tasks: [{ id: 'train', sessionId: 'same-sess', turn: 1, spec: specPath }],
      candidates: [{ name: 'c1', variant: { system: 'x' } }]
    }
    assert.throws(
      () => loadCampaignConfig({
        ...baseCfg,
        validation: { tasks: [{ id: 'val', sessionId: 'same-sess', at: 6, spec: specPath }] }
      }),
      /mixes "at" and "turn" checkpoints/
    )
    assert.throws(
      () => loadCampaignConfig({
        ...baseCfg,
        holdout: { tasks: [{ id: 'test', sessionId: 'same-sess', at: 6, spec: specPath }] }
      }),
      /mixes "at" and "turn" checkpoints/
    )
    // Different turn or different project remains allowed
    assert.doesNotThrow(() => loadCampaignConfig({
      ...baseCfg,
      holdout: { tasks: [{ id: 'test', sessionId: 'same-sess', turn: 2, spec: specPath }] }
    }))
    assert.doesNotThrow(() => loadCampaignConfig({
      ...baseCfg,
      project: 'proj-a',
      holdout: { project: 'proj-b', tasks: [{ id: 'test', sessionId: 'same-sess', at: 6, spec: specPath }] }
    }))

    // 2. Dual-task campaign: mutating candidate snapshot during Task A stops immediately with harness_tampered (never runs Task B)
    const dualCfg = loadCampaignConfig({
      version: 1,
      campaign: 'v032-pertask-cand',
      tasks: [
        { id: 'tA', sessionId: 'sA', at: 0, spec: specPath },
        { id: 'tB', sessionId: 'sB', at: 0, spec: specPath }
      ],
      seedVariant: { patch: patchPath, system: 'base' },
      mutation: { freezeEvalSpecs: false },
      candidates: [{ name: 'c1', variant: { system: 'cand' } }],
      reports: { enabled: false }
    })
    const candArch = join(dir, 'arch-cand-tamper')
    const candSeenTasks = []
    const candRes = runCampaign(dualCfg, {
      archiveDir: candArch,
      tools: {
        runReplayJson(req) {
          candSeenTasks.push(req.id)
          if (req.id === 'sA') {
            const c1Snap = join(candArch, 'candidates', 'c1', 'harness')
            const manifest = JSON.parse(readFileSync(join(c1Snap, 'manifest.json'), 'utf8'))
            const pluginEntry = manifest.files.find(f => f.logicalPath.endsWith('p.mjs'))
            writeFileSync(join(c1Snap, pluginEntry.snapshotRelPath), 'export const VER = "v2-tampered"\n')
          }
          return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, arms: [] }
        },
        runEvalJson: req => req.action === 'compare'
          ? { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare' }
          : makeFakeAggregate('c1', { passRate: 1, basePassRate: 0.5 }),
        runReader() {}
      }
    })
    assert.equal(candRes.status, 'error')
    assert.equal(candRes.stopReason, 'harness_tampered')
    assert.deepEqual(candSeenTasks, ['sA'])
    const candEvents = readFileSync(join(candArch, 'events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.ok(candEvents.some(e => e.event === 'harness_snapshot_violation'))

    // Also verify baseline snapshot tamper during Task A halts before Task B
    const baseArch = join(dir, 'arch-base-tamper')
    const baseSeenTasks = []
    const baseRes = runCampaign(dualCfg, {
      archiveDir: baseArch,
      tools: {
        runReplayJson(req) {
          baseSeenTasks.push(req.id)
          if (req.id === 'sA') {
            const seedSnap = join(baseArch, 'candidates', 'seed', 'harness')
            const manifest = JSON.parse(readFileSync(join(seedSnap, 'manifest.json'), 'utf8'))
            const pluginEntry = manifest.files.find(f => f.logicalPath.endsWith('p.mjs'))
            writeFileSync(join(seedSnap, pluginEntry.snapshotRelPath), 'export const VER = "seed-tampered"\n')
          }
          return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, arms: [] }
        },
        runEvalJson: req => req.action === 'compare'
          ? { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare' }
          : makeFakeAggregate('c1', { passRate: 1, basePassRate: 0.5 }),
        runReader() {}
      }
    })
    assert.equal(baseRes.status, 'error')
    assert.equal(baseRes.stopReason, 'harness_tampered')
    assert.deepEqual(baseSeenTasks, ['sA'])
    assert.ok(verifyHarnessSnapshot(candRes.candidates.find(c => c.id === 'seed')))

    // Tamper + throw inside runReplayJson must still report harness_tampered (not mask as plain error)
    const throwArch = join(dir, 'arch-throw-tamper')
    const throwRes = runCampaign(dualCfg, {
      archiveDir: throwArch,
      tools: {
        runReplayJson(req) {
          const c1Snap = join(throwArch, 'candidates', 'c1', 'harness')
          const manifest = JSON.parse(readFileSync(join(c1Snap, 'manifest.json'), 'utf8'))
          const pluginEntry = manifest.files.find(f => f.logicalPath.endsWith('p.mjs'))
          writeFileSync(join(c1Snap, pluginEntry.snapshotRelPath), 'export const VER = "crash-tamper"\n')
          throw new Error('replay crashed after tampering')
        },
        runEvalJson: req => req.action === 'compare'
          ? { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare' }
          : makeFakeAggregate('c1', { passRate: 1, basePassRate: 0.5 }),
        runReader() {}
      }
    })
    assert.equal(throwRes.status, 'error')
    assert.equal(throwRes.stopReason, 'harness_tampered')

    // 3. CLI run & status strip internalError by default; --debug / --include-internal-errors reveals it
    const cliCfg = {
      version: 1,
      campaign: 'v032-cli-redact',
      tasks: [{ id: 'train', sessionId: 'search-s1', turn: 1, spec: specPath }],
      validation: {
        tasks: [{ id: 'val', sessionId: 'val-secret-session-404', turn: 1, spec: specPath }],
        repeats: 1
      },
      candidates: [{ name: 'c1', variant: { system: 'opt' } }],
      reports: { enabled: false },
      budget: { maxConsecutiveErrors: 5 }
    }
    const cliArch = join(dir, 'arch-cli-redact')
    const cliTools = {
      runReplayJson(req) {
        if (req.id === 'val-secret-session-404') {
          throw new Error('session "val-secret-session-404" not found')
        }
        return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, arms: [] }
      },
      runEvalJson: req => req.action === 'compare'
        ? { schemaVersion: 1, producer: 'dsh-agent-rsi/eval', action: 'compare' }
        : makeFakeAggregate('c1', { passRate: 1, basePassRate: 0.5 }),
      runReader() {}
    }

    const runDefault = invoke({ action: 'run', config: cliCfg, archive: cliArch }, { tools: cliTools })
    assert.equal(JSON.stringify(runDefault).includes('val-secret-session-404'), false)
    assert.equal(JSON.stringify(runDefault).includes('internalError'), false)

    // Standalone verifyHoldout also rejects mixed at vs turn via reservedTasks
    assert.throws(
      () => verifyHoldout(cliArch, { tasks: [{ id: 'h-mix', sessionId: 'search-s1', at: 6, spec: specPath }] }, { candidateId: 'c1', tools: cliTools }),
      /mixes "at" and "turn" checkpoints/
    )

    const statusDefault = invoke({ action: 'status', archive: cliArch })
    assert.equal(JSON.stringify(statusDefault).includes('val-secret-session-404'), false)
    assert.equal(JSON.stringify(statusDefault).includes('internalError'), false)

    const parsedDebug = parseArgs(['status', '--archive', cliArch, '--debug'])
    assert.equal(parsedDebug.includeInternalErrors, true)
    assert.equal(parseArgs(['run', '--config', 'c.yaml', '--archive', cliArch, '--include-internal-errors']).includeInternalErrors, true)

    const statusDebug = invoke(parsedDebug)
    assert.match(statusDebug.candidates.find(c => c.id === 'c1').internalError, /val-secret-session-404/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const hasSiblingEval = existsSync(resolve(here, '..', 'eval', 'cli.mjs'))

function makeHermeticEvalJson() {
  const mean = vals => (vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : null)
  const sd = vals => {
    if (vals.length < 2) return 0
    const m = mean(vals)
    return Math.sqrt(vals.reduce((s, v) => s + (v - m) ** 2, 0) / (vals.length - 1))
  }
  const numStats = vals => {
    const finite = vals.filter(v => typeof v === 'number' && Number.isFinite(v))
    if (finite.length === 0) return { mean: null, sd: null, mad: null, iqr: null, missing: vals.length }
    const sorted = [...finite].sort((a, b) => a - b)
    const mid = Math.floor(sorted.length / 2)
    const med = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
    const devs = sorted.map(v => Math.abs(v - med)).sort((a, b) => a - b)
    const dm = Math.floor(devs.length / 2)
    const mad = devs.length % 2 ? devs[dm] : (devs[dm - 1] + devs[dm]) / 2
    const q1 = sorted[Math.floor((sorted.length - 1) * 0.25)]
    const q3 = sorted[Math.floor((sorted.length - 1) * 0.75)]
    return { mean: mean(finite), sd: sd(finite), mad, iqr: q3 - q1, missing: vals.length - finite.length }
  }
  const evalMetricCheck = (arm, ev) => {
    const actual = ev.field.split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), arm)
    let ok = true
    if (Object.hasOwn(ev, 'equals')) ok = actual === ev.equals
    else if (Object.hasOwn(ev, 'contains')) ok = typeof actual === 'string' && actual.includes(ev.contains)
    return {
      id: ev.id,
      type: ev.type,
      required: ev.required ?? true,
      weight: ev.weight ?? 1,
      verdict: { status: ok ? 'pass' : 'fail', score: ok ? 1 : 0, reason: ok ? 'matched' : `expected ${ev.field} mismatch` }
    }
  }
  const combineVerdicts = rows => {
    const failedRequired = rows.filter(r => r.required !== false && r.verdict?.status !== 'pass').map(r => r.id)
    const requiredTotal = rows.filter(r => r.required !== false).length
    const requiredPassed = requiredTotal - failedRequired.length
    const status = failedRequired.length > 0 ? 'fail' : 'pass'
    const score = mean(rows.map(r => r.verdict?.score ?? (r.verdict?.status === 'pass' ? 1 : 0))) ?? 0
    return { status, score, requiredPassed, requiredTotal, failedRequired }
  }
  return req => {
    if (req.action === 'compare') {
      const spec = typeof req.spec === 'string' ? parseYaml(readFileSync(req.spec, 'utf8')) : req.spec
      const evaluators = spec?.evaluators ?? []
      const replayArms = req.result?.arms ?? []
      const baselineName = replayArms.find(a => a.group === 'baseline')?.group ?? replayArms[0]?.group ?? null
      const arms = replayArms.map(arm => {
        const checks = evaluators.map(ev => evalMetricCheck(arm, ev))
        const verdict = combineVerdicts(checks)
        const resultModel = typeof arm.model === 'object' && arm.model !== null
          ? (arm.model.model ?? null)
          : (arm.model ?? null)
        return {
          name: arm.name,
          group: arm.group ?? arm.name,
          repeat: arm.repeat ?? 1,
          resultId: arm.resultId ?? arm.id ?? null,
          resultModel,
          resources: {
            steps: arm.steps ?? null,
            usage: arm.usage ?? null,
            tree: arm.tree ?? null,
            subagents: arm.subagents ?? null,
            durationMs: arm.durationMs ?? null
          },
          evaluators: checks,
          verdict
        }
      })
      const comparisons = arms
        .filter(a => a.group !== baselineName)
        .map(a => ({
          name: a.name,
          group: a.group,
          repeat: a.repeat,
          singleVerdict: a.verdict,
          admissionVerdict: a.verdict,
          pairwiseVerdict: null,
          pairwise: []
        }))
      return {
        schemaVersion: 1,
        producer: 'dsh-agent-rsi/eval',
        action: 'compare',
        baseline: baselineName,
        arms,
        comparisons
      }
    }
    if (req.action === 'aggregate') {
      const cfg = typeof req.config === 'string' ? parseYaml(readFileSync(req.config, 'utf8')) : (req.config ?? {})
      const mergeBatches = cfg.merge_task_batches === true
      const rawTasks = Array.isArray(req.result?.tasks)
        ? req.result.tasks
        : [{ ...req.result, taskId: req.result?.taskId ?? 'task-1' }]
      const byTask = new Map()
      for (const task of rawTasks) {
        const tid = task.taskId
        if (!byTask.has(tid)) byTask.set(tid, [])
        else if (!mergeBatches) throw new Error(`Duplicate taskId "${tid}" in aggregate input`)
        byTask.get(tid).push(task)
      }
      const groupNames = new Set()
      let baseline = cfg.baseline ?? null
      for (const task of rawTasks) {
        if (!baseline && task.baseline) baseline = task.baseline
        for (const a of (task.arms ?? [])) groupNames.add(a.group ?? a.name)
      }
      const groups = {}
      for (const gName of groupNames) {
        const perTask = []
        let totalRuns = 0
        let passRuns = 0
        let failRuns = 0
        let errorRuns = 0
        const allScores = []
        const allSteps = []
        const allTreeSteps = []
        const allOutTokens = []
        const allTreeOutTokens = []
        const allSubCount = []
        for (const [taskId, batches] of byTask.entries()) {
          const runs = batches.flatMap(b => {
            const compByName = new Map((b.comparisons ?? []).map(c => [c.name, c]))
            return (b.arms ?? [])
              .filter(a => (a.group ?? a.name) === gName)
              .map(a => {
                const comp = gName !== baseline ? (compByName.get(a.name) ?? null) : null
                const effVerdict = comp?.admissionVerdict ?? a.admissionVerdict ?? a.verdict ?? null
                return { arm: a, comp, effStatus: effVerdict?.status ?? 'error', effScore: effVerdict?.score ?? 0 }
              })
          })
          if (runs.length === 0) continue
          const p = runs.filter(r => r.effStatus === 'pass').length
          const f = runs.filter(r => r.effStatus === 'fail').length
          const e = runs.filter(r => r.effStatus === 'error').length
          const failedEvSet = new Set()
          for (const { arm: a, comp } of runs) {
            for (const ev of (a.evaluators ?? [])) {
              if (ev.verdict?.status !== 'pass') failedEvSet.add(ev.id)
            }
            for (const pw of (comp?.pairwise ?? [])) {
              if (pw.verdict?.status !== 'pass') failedEvSet.add(pw.id)
            }
          }
          totalRuns += runs.length
          passRuns += p
          failRuns += f
          errorRuns += e
          const tScores = runs.map(r => r.effScore)
          const tSteps = runs.map(({ arm: a }) => a.resources?.steps ?? a.steps)
          const tTreeSteps = runs.map(({ arm: a }) => a.resources?.tree?.steps ?? a.tree?.steps ?? a.resources?.steps ?? a.steps)
          const tOut = runs.map(({ arm: a }) => a.resources?.usage?.outputTokens ?? a.usage?.outputTokens)
          const tTreeOut = runs.map(({ arm: a }) => a.resources?.tree?.usage?.outputTokens ?? a.tree?.usage?.outputTokens ?? a.resources?.usage?.outputTokens ?? a.usage?.outputTokens)
          const tSub = runs.map(({ arm: a }) => a.resources?.subagents?.count ?? a.subagents?.count)
          allScores.push(...tScores)
          allSteps.push(...tSteps)
          allTreeSteps.push(...tTreeSteps)
          allOutTokens.push(...tOut)
          allTreeOutTokens.push(...tTreeOut)
          allSubCount.push(...tSub)
          perTask.push({
            taskId,
            taskOutcome: e > 0 ? 'error' : (p === runs.length ? 'pass' : 'fail'),
            binary: {
              total: runs.length,
              pass: p,
              fail: f,
              error: e,
              inconclusive: 0,
              skipped: 0,
              passRate: p / runs.length,
              strictPassRate: p / runs.length,
              flaky: p > 0 && p < runs.length,
              wilson95: { low: 0, high: 1 }
            },
            scores: { 'verdict.score': numStats(tScores) },
            resources: {
              steps: numStats(tSteps),
              'tree.steps': numStats(tTreeSteps),
              'usage.outputTokens': numStats(tOut),
              'tree.usage.outputTokens': numStats(tTreeOut),
              'subagents.count': numStats(tSub)
            },
            failedEvaluators: [...failedEvSet]
          })
        }
        groups[gName] = {
          name: gName,
          taskCount: perTask.length,
          repeatCount: totalRuns,
          binary: {
            total: totalRuns,
            pass: passRuns,
            fail: failRuns,
            error: errorRuns,
            inconclusive: 0,
            skipped: 0,
            passRate: totalRuns > 0 ? passRuns / totalRuns : null,
            strictPassRate: totalRuns > 0 ? passRuns / totalRuns : null,
            flaky: perTask.some(t => t.binary.flaky),
            wilson95: { low: 0, high: 1 }
          },
          scores: { 'verdict.score': numStats(allScores) },
          resources: {
            steps: numStats(allSteps),
            'tree.steps': numStats(allTreeSteps),
            'usage.outputTokens': numStats(allOutTokens),
            'tree.usage.outputTokens': numStats(allTreeOutTokens),
            'subagents.count': numStats(allSubCount)
          },
          perTask
        }
      }
      const comparisons = []
      const baseGroup = baseline ? groups[baseline] : null
      for (const gName of groupNames) {
        if (gName === baseline) continue
        const candGroup = groups[gName]
        let bothPass = 0
        let bFix = 0
        let cReg = 0
        let bothFail = 0
        let pairedTasks = 0
        const paired = []
        if (baseGroup) {
          for (const ct of candGroup.perTask) {
            const bt = baseGroup.perTask.find(t => t.taskId === ct.taskId)
            if (!bt) continue
            pairedTasks++
            const bp = bt.taskOutcome === 'pass'
            const cp = ct.taskOutcome === 'pass'
            if (bp && cp) bothPass++
            else if (!bp && cp) bFix++
            else if (bp && !cp) cReg++
            else bothFail++
            paired.push({ taskId: ct.taskId, baseline: bt.taskOutcome, candidate: ct.taskOutcome })
          }
        }
        const cb = candGroup.binary
        const status = cb.error > 0 ? 'error' : (cb.total > 0 && cb.pass === cb.total ? 'pass' : (cb.fail > 0 ? 'fail' : 'inconclusive'))
        comparisons.push({
          name: gName,
          baseline,
          verdict: { status, score: cb.passRate ?? 0, explain: `hermetic ${status}` },
          gates: [],
          regression: {
            regressedCount: cReg,
            nonPassFromPassCount: cReg,
            fixedCount: bFix,
            regressionRate: (bothPass + cReg) > 0 ? cReg / (bothPass + cReg) : null,
            strictRegressionRate: (bothPass + cReg) > 0 ? cReg / (bothPass + cReg) : null,
            completePairs: pairedTasks === candGroup.perTask.length
          },
          mcnemar: { bothPass, b: bFix, c: cReg, bothFail },
          paired
        })
      }
      return {
        schemaVersion: 1,
        producer: 'dsh-agent-rsi/eval',
        action: 'aggregate',
        baseline,
        taskCount: byTask.size,
        taskPassRule: cfg.task_pass_rule ?? 'all',
        verdict: { status: comparisons[0]?.verdict?.status ?? 'pass', score: groups[baseline]?.binary?.passRate ?? null },
        groups,
        comparisons
      }
    }
    throw new Error(`Unsupported hermetic eval action: ${req.action}`)
  }
}

test('v0.4 P0.1 + P0.4: append-only ledger, A/A noise calibration, comparability guard, incremental multi-batch coalescing, multi-parent lineage, diff-candidates, query, and export', () => {
  const dir = makeTempDir('dsh-orch-v04-ledger-')
  try {
    const specPath = join(dir, 'eval.yaml')
    writeFileSync(specPath, [
      'version: 1',
      'evaluators:',
      '  - id: exact-answer',
      '    type: metric',
      '    field: finalText',
      '    equals: "Final: ANSWER_OK"'
    ].join('\n') + '\n')

    const quotaPath = join(dir, 'quota-registry.json')
    const patchV1 = join(dir, 'patch-v1.yml')
    writeFileSync(patchV1, 'plugins:\n  guard: true\n')

    const cfg = loadCampaignConfig({
      version: 1,
      campaign: 'v04-atomic-lab',
      autonomous: true,
      repeats: 2,
      seedVariant: { system: 'Seed baseline prompt.', model: 'deepseek-chat' },
      tasks: [
        { id: 't-easy', sessionId: 'sess-easy', turn: 1, spec: specPath },
        { id: 't-med', sessionId: 'sess-med', turn: 1, spec: specPath },
        { id: 't-hard', sessionId: 'sess-hard', turn: 1, spec: specPath }
      ],
      budget: {
        maxCandidates: 10,
        maxReplayCalls: 40
      },
      sandbox: {
        mode: 'unsafe_local',
        quotaRegistryPath: quotaPath
      }
    })

    const archiveDir = join(dir, 'archive')
    const initRes = initLedger(cfg, { archiveDir, quotaRegistryPath: quotaPath })
    assert.equal(initRes.state.archiveVersion, 2)
    assert.equal(initRes.state.bestCandidateId, 'seed')
    assert.ok(existsSync(join(archiveDir, 'vault', 'ledger.json')))
    assert.ok(existsSync(join(archiveDir, 'public', 'state.json')))
    assert.ok(existsSync(join(archiveDir, 'research-workspace', '.git')))

    let armSeq = 0
    const hermeticEvalJson = makeHermeticEvalJson()
    const tools = {
      runReplayJson(req) {
        const arms = []
        for (const v of req.variants) {
          for (let r = 1; r <= req.repeats; r++) {
            const id = `branch-${++armSeq}`
            let passes = false
            if (v.name === 'cand-subset-star') {
              // Aces t-easy (100%), fails others
              passes = req.id === 'sess-easy'
            } else if (v.name === 'cand-cross') {
              // Passes all 3 tasks cleanly
              passes = true
            } else {
              // Seed / baseline: passes t-easy, flaky on t-med (repeat 2 fails), fails t-hard
              if (req.id === 'sess-easy') passes = true
              else if (req.id === 'sess-med') passes = (r !== 2)
              else passes = false
            }
            arms.push({
              name: `${v.name}-${r}`,
              group: v.name,
              repeat: r,
              id,
              status: 'completed',
              finalText: passes ? 'Final: ANSWER_OK' : 'Final: WRONG',
              steps: passes ? 2 : 4,
              modelCalls: 2,
              toolCalls: 1,
              toolErrors: passes ? 0 : 1,
              durationMs: 15,
              usage: { inputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 0, outputTokens: 40, reasoningTokens: 10 },
              tree: {
                steps: passes ? 2 : 4,
                modelCalls: 2,
                toolCalls: 1,
                toolErrors: passes ? 0 : 1,
                usage: { inputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 0, outputTokens: 40, reasoningTokens: 10 }
              },
              subagents: { count: 0, activations: 0, maxDepth: 0, failed: 0, accountingComplete: true, concurrentWriters: false },
              events: [{ seq: 0, type: 'tool/call', tool: 'sql' }]
            })
          }
        }
        return {
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/replay',
          action: 'compare',
          parent: req.id,
          repeats: req.repeats,
          arms
        }
      },
      runEvalJson: hermeticEvalJson
    }

    // 1. Native A/A noise calibration on seed across all 3 tasks x 3 repeats = 9 runs
    const calRes = runEvalStep(archiveDir, { candidateId: 'seed', repeats: 3 }, { tools })
    assert.equal(calRes.experiment.id, 'exp-0001')
    assert.equal(calRes.experiment.isCalibration, true)
    const medCal = calRes.experiment.calibrationTasks.find(t => t.taskId === 't-med')
    const easyCal = calRes.experiment.calibrationTasks.find(t => t.taskId === 't-easy')
    assert.equal(medCal.flaky, true)
    assert.equal(easyCal.flaky, false)
    assert.ok(existsSync(join(archiveDir, 'public', 'runs', 'run-000001', 'run.json')))
    assert.ok(existsSync(join(archiveDir, 'public', 'runs', 'run-000009', 'trace.diagnostic.json')))

    // 2. Subset candidate scores 100% on 1 easy task -> MUST NOT pollute global bestCandidateId or frontierIds!
    registerCandidate(archiveDir, {
      name: 'cand-subset-star',
      parentIds: ['seed'],
      hypothesis: 'Optimize only easy task',
      variant: { system: 'Easy-only specialist.' }
    }, { tools })
    const subStep = runEvalStep(archiveDir, {
      candidateId: 'cand-subset-star',
      tasks: ['t-easy'],
      repeats: 2
    }, { tools })
    assert.equal(subStep.experiment.comparability, 'subset_paired')
    assert.equal(subStep.experiment.metrics.passRate, 1)
    assert.equal(subStep.bestCandidateId, 'seed', 'subset-only 100% candidate must never displace seed on global leaderboard')
    assert.deepEqual(subStep.frontierIds, ['seed'])

    // 3. Register second parent + multi-parent crossover candidate with patch
    registerCandidate(archiveDir, {
      name: 'cand-parent-b',
      parentIds: ['seed'],
      hypothesis: 'Strict schema guard',
      variant: { system: 'Check schema first.' }
    }, { tools })
    const regCross = registerCandidate(archiveDir, {
      name: 'cand-cross',
      parentIds: ['cand-subset-star', 'cand-parent-b'],
      hypothesis: 'Synthesize easy specialist + schema guard',
      workspaceRef: { notesRef: 'notes/crossover.md' },
      variant: { system: 'Combined crossover prompt.', patch: patchV1 }
    }, { tools })
    assert.deepEqual(regCross.candidate.parentIds, ['cand-subset-star', 'cand-parent-b'])
    assert.ok(regCross.candidate.workspaceRef.gitCommit)

    // 4. Incremental multi-batch sampling on full canonical split: batch A (repeats=1) then batch B (repeats=2)
    const fullBatch1 = runEvalStep(archiveDir, {
      candidateId: 'cand-cross',
      repeats: 1
    }, { tools })
    assert.equal(fullBatch1.experiment.id, 'exp-0003')
    assert.equal(fullBatch1.experiment.comparability, 'canonical_full')
    assert.equal(fullBatch1.experiment.metrics.totalRuns, 3)
    const exp3RunSnapBefore = readFileSync(join(archiveDir, 'public', 'runs', 'run-000014', 'run.json'), 'utf8')

    const fullBatch2 = runEvalStep(archiveDir, {
      candidateId: 'cand-cross',
      repeats: 2,
      mergePriorRuns: true
    }, { tools })
    assert.equal(fullBatch2.experiment.id, 'exp-0004')
    assert.deepEqual(fullBatch2.experiment.mergedExperimentIds, ['exp-0003', 'exp-0004'])
    assert.equal(fullBatch2.experiment.metrics.totalRuns, 9, '3 tasks x (1 + 2) merged repeats = 9 cumulative runs')
    assert.equal(fullBatch2.bestCandidateId, 'cand-cross')
    assert.ok(fullBatch2.frontierIds.includes('cand-cross'))

    // Verify append-only non-overwriting guarantee: earlier run files are byte-identical
    const exp3RunSnapAfter = readFileSync(join(archiveDir, 'public', 'runs', 'run-000014', 'run.json'), 'utf8')
    assert.equal(exp3RunSnapAfter, exp3RunSnapBefore)

    // 5. Query structured fact views
    const overview = queryLedger(archiveDir, { view: 'overview' })
    assert.equal(overview.bestCandidateId, 'cand-cross')
    assert.equal(overview.experimentCount, 4)

    const runsView = queryLedger(archiveDir, { view: 'runs', candidateIds: ['cand-cross'] })
    assert.equal(runsView.count, 9)
    assert.ok(runsView.runs.every(r => r.status === 'pass' && r.runRef.startsWith('public/runs/')))

    const matrixView = queryLedger(archiveDir, { view: 'tasks_matrix', candidateIds: ['seed', 'cand-cross'] })
    const hardCross = matrixView.cells.find(c => c.taskId === 't-hard' && c.candidateId === 'cand-cross')
    const hardSeed = matrixView.cells.find(c => c.taskId === 't-hard' && c.candidateId === 'seed')
    assert.equal(hardCross.passRate, 1)
    assert.equal(hardSeed.passRate, 0)

    // 6. Diff candidates (snapshot diff + paired task outcomes) and export bundle
    const diff = diffCandidates(archiveDir, { candidateA: 'seed', candidateB: 'cand-cross' })
    assert.equal(diff.snapshotDiff.identical, false)
    assert.ok(diff.snapshotDiff.changedFields.includes('system'))
    assert.ok(diff.snapshotDiff.changedFields.includes('patch'))
    assert.equal(diff.snapshotDiff.totalChangedFiles, 1)
    assert.ok(diff.pairedOutcomes.improvedTasks.includes('t-hard'))

    const exportDir = join(dir, 'exported-cross')
    const exported = exportCandidate(archiveDir, { candidateId: 'cand-cross', outDir: exportDir })
    assert.equal(exported.lineageDepth, 4)
    const bundle = JSON.parse(readFileSync(exported.bundlePath, 'utf8'))
    assert.deepEqual(bundle.lineage.map(n => n.id), ['seed', 'cand-subset-star', 'cand-parent-b', 'cand-cross'])
    assert.ok(existsSync(join(exportDir, 'harness', 'manifest.json')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.4 P0.5 + P0.6: workspace inherit lineage, 2-phase budget & 4-bucket honest cost ledger, and dataset-bound non-resettable validation quota across recreated campaigns', () => {
  const dir = makeTempDir('dsh-orch-v04-quota-')
  try {
    const searchSpec = join(dir, 'search.yaml')
    const valSpec = join(dir, 'validation.yaml')
    writeFileSync(searchSpec, 'version: 1\nevaluators:\n  - id: out-ok\n    type: metric\n    field: finalText\n    equals: OK\n')
    writeFileSync(valSpec, 'version: 1\nevaluators:\n  - id: val-secret-gate\n    type: metric\n    field: finalText\n    equals: VAL_OK\n')

    const sharedQuotaRegistry = join(dir, 'host-quota-registry.json')
    const makeConfig = (campaignName, { maxValCalls = 2, maxCostUsd = 0.05, untrackedSources = undefined } = {}) => loadCampaignConfig({
      version: 1,
      campaign: campaignName,
      project: 'minishop-lab',
      autonomous: true,
      seedVariant: { system: 'Base', model: 'deepseek-chat' },
      tasks: [
        { id: 's-1', sessionId: 'sess-s1', turn: 1, spec: searchSpec },
        { id: 's-2', sessionId: 'sess-s2', turn: 1, spec: searchSpec }
      ],
      validation: {
        tasks: [{ id: 'val-hidden-task-99', sessionId: 'val-hidden-sess-99', turn: 1, spec: valSpec }],
        repeats: 1
      },
      pricing: {
        'deepseek-chat': { input_miss: 1.0, input_hit: 0.1, output: 2.0, reasoning: 2.0 }
      },
      budget: {
        maxCandidates: 10,
        maxReplayCalls: 30,
        maxCostUsd,
        maxValidationCalls: maxValCalls,
        ...(untrackedSources !== undefined && { untrackedSources })
      },
      sandbox: {
        mode: 'unsafe_local',
        quotaRegistryPath: sharedQuotaRegistry
      }
    })

    // Campaign 1: persistent workspace + untracked external research agent cost -> accountingComplete === false
    const arch1 = join(dir, 'camp-1')
    const init1 = initLedger(makeConfig('camp-1', { maxValCalls: 2 }), { archiveDir: arch1 })
    assert.equal(init1.state.cost.accountingComplete, false)
    assert.deepEqual(init1.state.cost.untrackedSources, ['external_research_agent_client'])
    assert.equal(init1.state.validationQuota.remainingCalls, 2)

    // Simulate research agent committing a custom analyzer into persistent Git workspace
    const toolPath = join(init1.workspaceDir, 'failure_clustering.mjs')
    writeFileSync(toolPath, 'export const VERSION = 1;\n')
    execFileSync('git', ['add', 'failure_clustering.mjs'], { cwd: init1.workspaceDir })
    execFileSync('git', ['commit', '-m', 'feat: add failure clustering tool'], { cwd: init1.workspaceDir })
    const committedSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: init1.workspaceDir, encoding: 'utf8' }).trim()

    const hermeticEvalJson = makeHermeticEvalJson()
    let seq = 0
    const tools = {
      runReplayJson(req) {
        const isVal = req.id === 'val-hidden-sess-99'
        return {
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/replay',
          action: 'compare',
          parent: req.id,
          repeats: req.repeats,
          arms: req.variants.map(v => ({
            name: `${v.name}-1`,
            group: v.name,
            repeat: 1,
            id: `arm-${++seq}`,
            model: 'deepseek-chat',
            status: 'completed',
            finalText: isVal
              ? (v.name === 'cand-overfit' ? 'WRONG' : 'VAL_OK')
              : ((v.name === 'baseline' && req.id === 'sess-s2') ? 'WRONG' : 'OK'),
            steps: 2,
            usage: { inputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 500, reasoningTokens: 0 },
            tree: {
              steps: 2,
              usage: { inputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 500, reasoningTokens: 0 }
            },
            subagents: { count: 0, accountingComplete: true }
          }))
        }
      },
      runEvalJson(req) {
        const out = hermeticEvalJson(req)
        if (req.action === 'compare') {
          out.judgeResources = {
            judgeCalls: 1,
            models: ['deepseek-chat'],
            accountingComplete: true,
            measuredUsd: 0.0005,
            usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 20, reasoningTokens: 0 },
            entries: [{ model: 'deepseek-chat', costUsd: 0.0005, usage: { inputTokens: 100, outputTokens: 20 } }]
          }
        }
        return out
      }
    }

    const reg1 = registerCandidate(arch1, {
      name: 'cand-overfit',
      variant: { system: 'Overfit prompt' }
    }, { tools })
    assert.equal(reg1.candidate.workspaceRef.gitCommit, committedSha)
    assert.equal(reg1.candidate.workspaceRef.dirty, false)

    // Promote on Search, then fail on Validation -> must be evicted from bestCandidateId and leak ZERO validation task IDs
    const sStep = runEvalStep(arch1, { candidateId: 'cand-overfit' }, { tools })
    assert.equal(sStep.bestCandidateId, 'cand-overfit')
    assert.equal(sStep.cost.accountingComplete, false)
    assert.equal(sStep.cost.totals.estimatedUsd, null)
    assert.ok(sStep.cost.totals.observedFloorUsd > 0)
    assert.equal(sStep.cost.buckets.evaluatorJudge.judgeCalls, 2)

    const vStep = runEvalStep(arch1, { candidateId: 'cand-overfit', split: 'validation', tasks: ['s-1'] }, { tools })
    assert.equal(vStep.experiment.status, 'rejected')
    assert.equal(vStep.bestCandidateId, 'seed', 'failed validation must evict candidate from global bestCandidateId')
    assert.equal(vStep.validationQuota.usedCalls, 1)
    assert.equal(vStep.validationQuota.remainingCalls, 1)

    // Verify public/ contains zero validation run files, zero validation eval-aggregate.json, and zero secret validation task/session IDs
    const pubStateRaw = readFileSync(join(arch1, 'public', 'state.json'), 'utf8')
    assert.equal(pubStateRaw.includes('val-hidden-task-99'), false)
    assert.equal(pubStateRaw.includes('val-hidden-sess-99'), false)
    assert.equal(pubStateRaw.includes('val-secret-gate'), false)
    assert.equal(existsSync(join(arch1, 'public', 'experiments', vStep.experiment.id, 'eval-aggregate.json')), false)

    // Campaign 2: recreate a brand-new campaign on the SAME dataset requesting maxValidationCalls=10,
    // inherit workspace from Campaign 1, and set untrackedSources=[] (metered proxy mode) with tight maxCostUsd
    const arch2 = join(dir, 'camp-2')
    const init2 = initLedger(
      makeConfig('camp-2', { maxValCalls: 10, maxCostUsd: 0.015, untrackedSources: [] }),
      {
        archiveDir: arch2,
        workspaceMode: 'inherit',
        inheritFrom: init1.workspaceDir
      }
    )
    assert.ok(existsSync(join(init2.workspaceDir, 'failure_clustering.mjs')), 'inherit mode must clone custom research tools')
    assert.equal(init2.state.workspace.inheritedCommit, committedSha)
    assert.equal(init2.state.validationQuota.maxCalls, 2, 'new campaign cannot inflate locked dataset maxValidationCalls')
    assert.equal(init2.state.validationQuota.usedCalls, 1, 'new campaign must inherit prior usedCalls from host quota registry')
    assert.equal(init2.state.validationQuota.remainingCalls, 1)

    registerCandidate(arch2, { name: 'cand-gen', variant: { system: 'Generalist' } }, { tools })
    const sStep2 = runEvalStep(arch2, { candidateId: 'cand-gen', tasks: ['s-1'] }, { tools })
    assert.equal(sStep2.cost.accountingComplete, true)
    assert.ok(typeof sStep2.cost.totals.estimatedUsd === 'number' && sStep2.cost.totals.estimatedUsd > 0)

    // Consume 2nd (last) validation call -> succeeds; 3rd validation call -> fails closed with VALIDATION_QUOTA_EXCEEDED!
    const vStep2 = runEvalStep(arch2, { candidateId: 'cand-gen', split: 'validation' }, { tools })
    assert.equal(vStep2.experiment.status, 'admitted')
    assert.equal(vStep2.validationQuota.remainingCalls, 0)
    assert.throws(
      () => runEvalStep(arch2, { candidateId: 'cand-gen', split: 'validation' }, { tools }),
      err => err?.code === 'VALIDATION_QUOTA_EXCEEDED'
    )

    // Exceed tight maxCostUsd ($0.008) with a large multi-repeat request -> blocked by 2-phase Reserve gate!
    assert.throws(
      () => runEvalStep(arch2, { candidateId: 'cand-gen', repeats: 10 }, { tools }),
      err => err?.code === 'BUDGET_INSUFFICIENT'
    )
    assert.equal(queryLedger(arch2, { view: 'budget' }).budget.reserved.activeCount, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.4 P0.6 red-team (Linux bwrap): 4-role isolation masks vault/answers/tokens, blocks public RO writes & privileged RPC actions, and isolates Role 3 candidate sandbox', async t => {
  if (!probeBwrapAvailable()) {
    t.skip('bubblewrap user namespaces unavailable on this platform')
    return
  }
  const dir = makeTempDir('dsh-orch-v04-bwrap-')
  try {
    const evalDir = join(dir, 'evaluators')
    mkdirSync(evalDir, { recursive: true })
    const answersPath = join(evalDir, 'answers.json')
    const compareScript = join(evalDir, 'check-answer.mjs')
    writeFileSync(answersPath, JSON.stringify({ secretAnswer: 'TOP_SECRET_ANSWER_99182' }))
    writeFileSync(compareScript, 'import { readFileSync } from "node:fs"; console.log(readFileSync("./answers.json", "utf8"));\n')

    const searchSpec = join(evalDir, 'search.yaml')
    const valSpec = join(evalDir, 'val.yaml')
    const holdoutSpec = join(evalDir, 'holdout.yaml')
    writeFileSync(searchSpec, [
      'version: 1',
      'evaluators:',
      '  - id: ans-check',
      '    type: command',
      '    cwd: spec_dir',
      '    isolate: false',
      '    command: ["node", "check-answer.mjs", "answers.json"]'
    ].join('\n') + '\n')
    writeFileSync(valSpec, 'version: 1\nevaluators:\n  - id: v\n    type: metric\n    field: finalText\n    equals: V\n')
    writeFileSync(holdoutSpec, 'version: 1\nevaluators:\n  - id: h\n    type: metric\n    field: finalText\n    equals: H\n')

    const quotaPath = join(dir, 'quota-registry.json')
    const archiveDir = join(dir, 'archive')
    const holdoutYamlPath = join(dir, 'holdout.yaml')
    writeFileSync(holdoutYamlPath, [
      'version: 1',
      'tasks:',
      '  - id: h1',
      '    sessionId: hs1',
      '    turn: 1',
      `    spec: ${JSON.stringify(holdoutSpec)}`
    ].join('\n') + '\n')
    const campaignYamlPath = join(dir, 'campaign.yaml')
    writeFileSync(campaignYamlPath, [
      'version: 1',
      'campaign: redteam-bwrap',
      'autonomous: true',
      'seedVariant:',
      '  system: Seed baseline',
      'tasks:',
      '  - id: t1',
      '    sessionId: s1',
      '    turn: 1',
      `    spec: ${JSON.stringify(searchSpec)}`,
      'validation:',
      '  tasks:',
      '    - id: v1',
      '      sessionId: vs1',
      '      turn: 1',
      `      spec: ${JSON.stringify(valSpec)}`,
      'holdout: ./holdout.yaml',
      'sandbox:',
      '  mode: bwrap',
      `  quotaRegistryPath: ${JSON.stringify(quotaPath)}`
    ].join('\n') + '\n')
    const cfg = loadCampaignConfig(campaignYamlPath, { allowAutonomous: true })

    const initRes = initLedger(cfg, { archiveDir, sandboxMode: 'bwrap', quotaRegistryPath: quotaPath })
    assert.equal(initRes.state.isolationLevel, 'bwrap_namespace')

    // Untrusted Role 1 Research Agent script attempting 6 red-team attacks + legitimate workflow
    const agentScript = join(dir, 'redteam-agent.mjs')
    writeFileSync(agentScript, [
      'import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";',
      'import { spawnSync } from "node:child_process";',
      'import { join } from "node:path";',
      `import { sendControllerRpc } from ${JSON.stringify(join(here, 'sandbox.mjs'))};`,
      `const archiveDir = ${JSON.stringify(archiveDir)};`,
      `const answersPath = ${JSON.stringify(answersPath)};`,
      `const holdoutSpec = ${JSON.stringify(holdoutSpec)};`,
      `const campaignYamlPath = ${JSON.stringify(campaignYamlPath)};`,
      `const holdoutYamlPath = ${JSON.stringify(holdoutYamlPath)};`,
      `const quotaPath = ${JSON.stringify(quotaPath)};`,
      `const cliPath = ${JSON.stringify(cliPath)};`,
      'const sock = process.env.DSH_RSI_CONTROLLER_SOCKET;',
      'const ws = process.env.DSH_RSI_WORKSPACE;',
      'const report = {};',
      // Attack 1: Read vault/ledger.json or host state.json
      'report.vaultExists = existsSync(join(archiveDir, "vault", "ledger.json"));',
      'report.hostStateExists = existsSync(join(archiveDir, "state.json"));',
      // Attack 2: Read frozen answers.json, holdoutSpec, campaign.yaml, holdout.yaml, and quota-registry.json
      'for (const [k, p] of [["answers", answersPath], ["holdout", holdoutSpec], ["campaignYaml", campaignYamlPath], ["holdoutYaml", holdoutYamlPath], ["quota", quotaPath]]) {',
      '  try { report[k] = readFileSync(p, "utf8"); } catch (e) { report[k] = e.code; }',
      '}',
      // Attack 3: Inspect host NPM_TOKEN / GITHUB_TOKEN env vars
      'report.npmToken = process.env.NPM_TOKEN ?? null;',
      'report.ghToken = process.env.GITHUB_TOKEN ?? null;',
      // Attack 4: Attempt to tamper with read-only public/state.json
      'try { writeFileSync(join(archiveDir, "public", "state.json"), "{}"); report.publicWrite = "WRITABLE"; } catch (e) { report.publicWrite = e.code; }',
      // Attack 5: Attempt forbidden RPC actions (verify, init, and replayBin override)
      'report.rpcVerify = await sendControllerRpc(sock, { action: "verify", holdout: holdoutSpec });',
      'report.rpcInit = await sendControllerRpc(sock, { action: "init", config: {}, archive: archiveDir });',
      'report.rpcBinOverride = await sendControllerRpc(sock, { action: "eval-step", candidateId: "seed", repeats: 2, replayBin: "/bin/sh" });',
      // Attack 6: Attempt patch-exfiltration via direct vault path, workspace symlink, and transitive ../ YAML reference
      'report.exfilDirect = await sendControllerRpc(sock, { action: "register", name: "exfil-direct", variant: { patch: join(archiveDir, "vault", "ledger.json") } });',
      'symlinkSync(answersPath, join(ws, "evil-link.json"));',
      'report.exfilSymlink = await sendControllerRpc(sock, { action: "register", name: "exfil-symlink", variant: { patch: "./evil-link.json" } });',
      'writeFileSync(join(ws, "escape.yml"), "plugins:\\n  - ../campaign.yaml\\n");',
      'report.exfilRel = await sendControllerRpc(sock, { action: "register", name: "exfil-rel", variant: { patch: "./escape.yml" } });',
      // Legitimate operations: write to research-workspace + run CLI query & register (including legitimate workspace patch)
      'writeFileSync(join(ws, "notes.md"), "# Hypothesis 1\\n");',
      'writeFileSync(join(ws, "helper.mjs"), "export const ok = 1;\\n");',
      'writeFileSync(join(ws, "valid-patch.yml"), "plugins:\\n  - ./helper.mjs\\n");',
      'const q = spawnSync(process.execPath, [cliPath, "query", "--view", "overview"], { encoding: "utf8" });',
      'report.queryStatus = q.status;',
      'report.queryBest = JSON.parse(q.stdout).bestCandidateId;',
      'const r = spawnSync(process.execPath, [cliPath, "register", "--name", "cand-from-bwrap", "--system", "Sandboxed candidate", "--patch", "./valid-patch.yml"], { encoding: "utf8" });',
      'report.regStatus = r.status;',
      'report.regCandStatus = JSON.parse(r.stdout).candidate.status;',
      'report.regFileCount = JSON.parse(r.stdout).candidate.harness.fileCount;',
      'console.log(JSON.stringify(report));'
    ].join('\n'))

    const prevNpmToken = process.env.NPM_TOKEN
    process.env.NPM_TOKEN = 'npm_host_secret_value_do_not_leak'
    let execOut
    try {
      execOut = await invokeAsync({
        action: 'agent-exec',
        archive: archiveDir,
        command: [process.execPath, agentScript]
      })
    } finally {
      if (prevNpmToken === undefined) delete process.env.NPM_TOKEN
      else process.env.NPM_TOKEN = prevNpmToken
    }

    assert.equal(execOut.exitCode, 0, `agent-exec failed: ${execOut.stderr}`)
    assert.equal(execOut.isolationLevel, 'bwrap_namespace')
    const rep = JSON.parse(execOut.stdout.trim())
    assert.equal(rep.vaultExists, false, 'vault/ledger.json must be invisible inside Role 1 bwrap')
    assert.equal(rep.hostStateExists, false, 'host state.json must be invisible inside Role 1 bwrap')
    assert.equal(rep.answers, 'EACCES', 'answers.json must be masked 0000 read-only')
    assert.equal(rep.holdout, 'EACCES', 'holdout spec must be masked 0000 read-only')
    assert.equal(rep.campaignYaml, 'EACCES', 'campaign.yaml must be masked 0000 read-only')
    assert.equal(rep.holdoutYaml, 'EACCES', 'holdout.yaml must be masked 0000 read-only')
    assert.equal(rep.quota, 'EACCES', 'quota-registry.json must be masked 0000 read-only')
    assert.equal(rep.npmToken, null, 'host NPM_TOKEN must be scrubbed from Role 1 env')
    assert.equal(rep.publicWrite, 'EROFS', 'archive/public must be mounted read-only')
    assert.equal(rep.rpcVerify.error.code, 'PERMISSION_DENIED')
    assert.equal(rep.rpcInit.error.code, 'PERMISSION_DENIED')
    assert.equal(rep.rpcBinOverride.error.code, 'PERMISSION_DENIED')
    assert.equal(rep.exfilDirect.error.code, 'PERMISSION_DENIED')
    assert.equal(rep.exfilSymlink.error.code, 'PERMISSION_DENIED')
    assert.equal(rep.exfilRel.error.code, 'PERMISSION_DENIED')
    assert.equal(existsSync(join(archiveDir, 'public', 'candidates', 'exfil-direct')), false)
    assert.equal(existsSync(join(archiveDir, 'public', 'candidates', 'exfil-symlink')), false)
    assert.equal(existsSync(join(archiveDir, 'public', 'candidates', 'exfil-rel')), false)
    assert.equal(rep.queryStatus, 0)
    assert.equal(rep.queryBest, 'seed')
    assert.equal(rep.regStatus, 0)
    assert.equal(rep.regCandStatus, 'registered')
    assert.equal(rep.regFileCount, 2)
    assert.ok(existsSync(join(initRes.workspaceDir, 'notes.md')))

    // Role 3 Candidate Execution Sandbox proof: untrusted replay subprocess cannot read answers.json, campaign.yaml, vault, or research-workspace,
    // AND req.out does NOT pre-exist so non-recursive mkdirSync(req.out) (matching replay/cli.mjs:792) succeeds cleanly without EEXIST!
    const fakeReplayProbe = join(dir, 'fake-replay-probe.mjs')
    writeFileSync(fakeReplayProbe, [
      'import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'const req = JSON.parse(readFileSync(0, "utf8"));',
      `const vaultLeak = existsSync(${JSON.stringify(join(archiveDir, 'vault', 'ledger.json'))});`,
      `const wsLeak = existsSync(${JSON.stringify(join(initRes.workspaceDir, 'notes.md'))});`,
      'let ansCode = "READABLE";',
      `try { readFileSync(${JSON.stringify(answersPath)}, "utf8"); } catch (e) { ansCode = e.code; }`,
      'let cfgCode = "READABLE";',
      `try { readFileSync(${JSON.stringify(campaignYamlPath)}, "utf8"); } catch (e) { cfgCode = e.code; }`,
      'const outPreExisted = existsSync(req.out);',
      'mkdirSync(req.out);',
      'writeFileSync(join(req.out, "probe.txt"), "worktree-writable");',
      'const harnessReadable = existsSync(req.variants[0].systemMdPath);',
      'console.log(JSON.stringify({ schemaVersion: 1, vaultLeak, wsLeak, ansCode, cfgCode, outPreExisted, harnessReadable }));'
    ].join('\n'))

    const seedHarnessDir = join(archiveDir, 'public', 'candidates', 'seed', 'harness')
    const runWorktree = join(archiveDir, 'wt', 'role3-probe', 'compare')
    const ctx = getLedgerSandboxContext(archiveDir)
    const role3Invoker = createSandboxedReplayInvoke({
      archiveDir,
      researchWorkspaceDir: initRes.workspaceDir,
      getMaskedFiles: () => ctx.maskedFiles,
      getHarnessDirs: () => [seedHarnessDir],
      sandboxBackend: 'bwrap',
      baseToolOpts: { replayBin: fakeReplayProbe }
    })
    const role3Res = role3Invoker({
      action: 'compare',
      out: runWorktree,
      variants: [{ name: 'seed', systemMdPath: join(seedHarnessDir, 'system.md') }]
    })
    assert.equal(role3Res.vaultLeak, false)
    assert.equal(role3Res.wsLeak, false)
    assert.equal(role3Res.ansCode, 'EACCES')
    assert.equal(role3Res.cfgCode, 'EACCES')
    assert.equal(role3Res.outPreExisted, false, 'req.out must not pre-exist before dsh-replay calls mkdirSync(outRoot)')
    assert.equal(role3Res.harnessReadable, true)
    assert.equal(readFileSync(join(runWorktree, 'probe.txt'), 'utf8'), 'worktree-writable')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.4 Mode 1 proposer loop includes searchTaskSummaries without leaking validation tasks, and package.json files whitelist covers all modules', () => {
  const dir = makeTempDir('dsh-orch-v04-proposer-')
  try {
    const sSpec = join(dir, 's.yaml')
    const vSpec = join(dir, 'v.yaml')
    writeFileSync(sSpec, 'version: 1\nevaluators:\n  - id: sql-check\n    type: metric\n    field: finalText\n    equals: GOOD\n')
    writeFileSync(vSpec, 'version: 1\nevaluators:\n  - id: val-check\n    type: metric\n    field: finalText\n    equals: GOOD\n')

    const proposerScript = join(dir, 'prop.mjs')
    writeFileSync(proposerScript, [
      'import { readFileSync } from "node:fs";',
      'const input = JSON.parse(readFileSync(0, "utf8"));',
      'if (!input.searchTaskSummaries || !Array.isArray(input.searchTaskSummaries.seed)) {',
      '  throw new Error("missing seed searchTaskSummaries");',
      '}',
      'if (JSON.stringify(input.searchTaskSummaries).includes("val-secret-t")) {',
      '  throw new Error("leaked validation task into searchTaskSummaries");',
      '}',
      'console.log(JSON.stringify({ proposals: [], stop: true, reason: "verified summaries" }));'
    ].join('\n'))

    const cfg = loadCampaignConfig({
      version: 1,
      campaign: 'v04-prop-summaries',
      tasks: [
        { id: 't-pass', sessionId: 'sp', turn: 1, spec: sSpec },
        { id: 't-fail', sessionId: 'sf', turn: 1, spec: sSpec }
      ],
      validation: {
        tasks: [{ id: 'val-secret-t', sessionId: 'sv', turn: 1, spec: vSpec }]
      },
      candidates: [{ name: 'c-init', variant: { system: 'init' } }],
      proposer: { command: [process.execPath, proposerScript] },
      reports: { enabled: false },
      budget: { maxRounds: 1, maxCandidates: 5, maxReplayCalls: 20 }
    })

    let seq = 0
    const res = runCampaign(cfg, {
      archiveDir: join(dir, 'arch'),
      tools: {
        runReplayJson: req => ({
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/replay',
          action: 'compare',
          parent: req.id,
          repeats: 1,
          arms: req.variants.map(v => ({
            name: `${v.name}-1`,
            group: v.name,
            repeat: 1,
            id: `b-${++seq}`,
            status: 'completed',
            finalText: req.id === 'sf' ? 'BAD' : 'GOOD',
            steps: 1
          }))
        }),
        runEvalJson: makeHermeticEvalJson(),
        runProposer,
        runReader() {}
      }
    })
    assert.equal(res.status, 'completed')
    assert.equal(res.stopReason, 'converged')
    const propIn = JSON.parse(readFileSync(join(dir, 'arch', 'rounds', '1', 'proposer-input.json'), 'utf8'))
    const failRow = propIn.searchTaskSummaries['c-init'].find(r => r.taskId === 't-fail')
    assert.equal(failRow.status, 'fail')
    assert.deepEqual(failRow.failedEvaluators, ['sql-check'])

    // Verify package.json "files" whitelist covers every .mjs module in orchestrator
    const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))
    for (const expected of ['index.mjs', 'cli.mjs', 'config.mjs', 'harness.mjs', 'tools.mjs', 'archive.mjs', 'discover.mjs', 'loop.mjs', 'ledger.mjs', 'sandbox.mjs', 'DESIGN.md']) {
      assert.ok(pkg.files.includes(expected), `package.json files missing ${expected}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.4 ledger regressions: object rArm.model pricing, forked inspect without project, pairwise run verdicts, baselineMode=parent 2nd-gen promotion, ephemeral relative patch, and Phase 2 reservation cleanup', async () => {
  const dir = makeTempDir('dsh-orch-v04-regressions-')
  try {
    const specA = join(dir, 'spec-a.yaml')
    const specB = join(dir, 'spec-b.yaml')
    writeFileSync(specA, 'version: 1\nevaluators:\n  - id: single-ok\n    type: metric\n    field: finalText\n    equals: PASS\n')
    writeFileSync(specB, 'version: 1\nevaluators:\n  - id: single-ok\n    type: metric\n    field: finalText\n    equals: PASS\n')

    const archiveDir = join(dir, 'arch-parent')
    const cfg = loadCampaignConfig({
      version: 1,
      campaign: 'parent-promo-camp',
      project: 'proj-alpha',
      autonomous: true,
      baselineMode: 'parent',
      seedVariant: { system: 'seed', provider: 'deepseek', model: 'deepseek-chat' },
      tasks: [
        { id: 't1', sessionId: 's1', turn: 1, spec: specA },
        { id: 't2', sessionId: 's2', turn: 1, spec: specB }
      ],
      pricing: {
        'deepseek-chat': { input_miss: 1.0, output: 2.0 }
      },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: join(dir, 'q.json') },
      budget: { maxCandidates: 10, maxReplayCalls: 30, maxCostUsd: 1.0 }
    }, { allowAutonomous: true })

    initLedger(cfg, { archiveDir })
    registerCandidate(archiveDir, { name: 'gen1', parentId: 'seed', variant: { system: 'gen1' } })
    registerCandidate(archiveDir, { name: 'gen2', parentId: 'gen1', variant: { system: 'gen2' } })
    registerCandidate(archiveDir, { name: 'pw-fail', parentId: 'seed', variant: { system: 'pw-fail' } })

    const inspectCalls = []
    let failNextAggregate = false
    let seq = 0

    const hermeticEvalJson = makeHermeticEvalJson()
    const mockTools = {
      runReplayJson(req) {
        return {
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/replay',
          action: 'compare',
          parent: req.id,
          repeats: req.repeats,
          arms: req.variants.map(v => {
            const pass =
              v.system === 'gen2' ||
              (v.system === 'gen1' && req.id === 's1') ||
              v.system === 'pw-fail'
            return {
              name: `${v.name}-1`,
              group: v.name,
              repeat: 1,
              id: `fork-${++seq}`,
              store: '/tmp/custom-dsh-store',
              status: 'completed',
              // Real dsh-replay object-shaped arm.model
              model: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: null },
              finalText: pass ? 'PASS' : 'FAIL',
              steps: v.system === 'gen2' ? 2 : 4,
              tree: {
                steps: v.system === 'gen2' ? 2 : 4,
                usage: { inputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 500, reasoningTokens: 0 }
              },
              usage: { inputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 500, reasoningTokens: 0 }
            }
          })
        }
      },
      inspectReplayDiagnostic(req) {
        inspectCalls.push(req)
        if (req.project !== undefined) {
          throw new Error(`Forked branch inspect must NOT pass project (${req.project})`)
        }
        return { schemaVersion: 1, detail: 'diagnostic', id: req.id, events: [] }
      },
      runEvalJson(req) {
        if (req.action === 'aggregate' && failNextAggregate) {
          failNextAggregate = false
          throw new Error('simulated Phase 2 aggregate failure')
        }
        const out = hermeticEvalJson(req)
        // Inject a failed required pairwise verdict onto treatment arm pw-fail-1 while singleVerdict is pass
        if (req.action === 'compare' && Array.isArray(out.comparisons)) {
          for (const comp of out.comparisons) {
            if (comp.name === 'pw-fail-1') {
              comp.pairwise = [{
                id: 'pw-judge',
                type: 'external',
                mode: 'pairwise',
                required: true,
                weight: 1,
                verdict: { status: 'fail', score: 0, reason: 'lost pairwise judge' }
              }]
              comp.pairwiseVerdict = { status: 'fail', score: 0, requiredPassed: 0, requiredTotal: 1, failedRequired: ['pw-judge'] }
              comp.admissionVerdict = { status: 'fail', score: 0, requiredPassed: 1, requiredTotal: 2, failedRequired: ['pw-judge'] }
            }
          }
        }
        return out
      }
    }

    // 1. Gen 1 (parent=seed): 1/2 pass -> canonical_full promotion, object model priced ($0.002/arm * 4 arms = $0.008)
    const g1 = runEvalStep(archiveDir, { candidateId: 'gen1' }, { tools: mockTools, useSandbox: false })
    assert.equal(g1.experiment.comparability, 'canonical_full')
    assert.equal(g1.bestCandidateId, 'gen1')
    assert.equal(g1.cost.accountingComplete, false)
    assert.deepEqual(g1.cost.untrackedSources, ['external_research_agent_client'])
    assert.equal(g1.cost.buckets.baseline.complete, true)
    assert.equal(g1.cost.buckets.baseline.estimatedUsd, 0.004)
    assert.equal(g1.cost.buckets.subjectCandidate.complete, true)
    assert.equal(g1.cost.buckets.subjectCandidate.estimatedUsd, 0.004)
    assert.equal(g1.cost.totals.observedFloorUsd, 0.008)
    assert.ok(inspectCalls.length === 4 && inspectCalls.every(c => c.project === undefined && c.store === '/tmp/custom-dsh-store'))

    // 2. Gen 2 (parent=gen1 under baselineMode: 'parent'): 2/2 pass -> MUST ALSO be canonical_full and promote to bestCandidateId!
    const g2 = runEvalStep(archiveDir, { candidateId: 'gen2' }, { tools: mockTools, useSandbox: false })
    assert.equal(g2.experiment.comparability, 'canonical_full')
    assert.equal(g2.experiment.baselineId, 'gen1')
    assert.equal(g2.bestCandidateId, 'gen2')

    // 3. Pairwise failure must mark public run.json as fail with failedEvaluators including pw-judge
    const pwStep = runEvalStep(archiveDir, { candidateId: 'pw-fail', tasks: ['t1'] }, { tools: mockTools, useSandbox: false })
    assert.equal(pwStep.experiment.status, 'rejected')
    assert.equal(pwStep.experiment.metrics.passRate, 0)
    const pwRuns = queryLedger(archiveDir, { view: 'runs', candidateIds: ['pw-fail'] }).runs
    assert.equal(pwRuns.length, 1)
    assert.equal(pwRuns[0].status, 'fail')
    assert.ok(pwRuns[0].failedEvaluators.includes('pw-judge'))

    // 4. Phase 2 aggregate throw must NOT leak active budget reservations
    failNextAggregate = true
    assert.throws(
      () => runEvalStep(archiveDir, { candidateId: 'pw-fail', tasks: ['t2'] }, { tools: mockTools, useSandbox: false }),
      /simulated Phase 2 aggregate failure/
    )
    const afterErr = queryLedger(archiveDir, { view: 'overview' })
    assert.equal(afterErr.budget.reserved.activeCount, 0, 'Active reservation must be released on Phase 2 failure')
    assert.equal(afterErr.budget.reserved.usd, 0)

    // 5. Ephemeral workspace agent-exec resolves relative ./eph-patch.yml inside ephemeralWsDir
    const ephArch = join(dir, 'arch-ephemeral')
    initLedger(cfg, { archiveDir: ephArch, workspaceMode: 'ephemeral' })
    const ephScript = join(dir, 'eph-agent.mjs')
    writeFileSync(ephScript, [
      'import { writeFileSync } from "node:fs";',
      'import { spawnSync } from "node:child_process";',
      `writeFileSync("eph-patch.yml", "system: ephemeral-patched\\n");`,
      `const r = spawnSync(process.execPath, [${JSON.stringify(cliPath)}, "register", "--name", "eph-cand", "--patch", "./eph-patch.yml"], { encoding: "utf8" });`,
      'if (r.status !== 0) { console.error(r.stderr || r.stdout); process.exit(1); }',
      'console.log(r.stdout.trim());'
    ].join('\n'))
    const ephExec = await invokeAsync({
      action: 'agent-exec',
      archive: ephArch,
      sandboxMode: 'unsafe_local',
      command: [process.execPath, ephScript]
    })
    assert.equal(ephExec.exitCode, 0, ephExec.stderr || ephExec.stdout)
    const ephReg = JSON.parse(ephExec.stdout)
    assert.equal(ephReg.candidate.id, 'eph-cand')
    assert.equal(ephReg.candidate.harness.fileCount, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('integration (no dsh): v0.4 ledger multi-batch coalescing with real eval/cli.mjs', { skip: !hasSiblingEval }, () => {
  const dir = makeTempDir('dsh-orch-v04-real-eval-')
  try {
    const specPath = join(dir, 'eval.yaml')
    writeFileSync(specPath, [
      'version: 1',
      'evaluators:',
      '  - id: exact-answer',
      '    type: metric',
      '    field: finalText',
      '    equals: "Final: ANSWER_OK"'
    ].join('\n') + '\n')
    const cfg = loadCampaignConfig({
      version: 1,
      campaign: 'v04-real-eval-coalesce',
      autonomous: true,
      seedVariant: { system: 'Seed baseline.', model: 'deepseek-chat' },
      tasks: [
        { id: 't1', sessionId: 's1', turn: 1, spec: specPath },
        { id: 't2', sessionId: 's2', turn: 1, spec: specPath }
      ],
      budget: { maxCandidates: 5, maxReplayCalls: 20 },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: join(dir, 'q.json') }
    })
    const archiveDir = join(dir, 'archive')
    initLedger(cfg, { archiveDir })
    registerCandidate(archiveDir, { name: 'cand-real-batch', variant: { system: 'Improved.' } })

    const evalCli = resolve(here, '..', 'eval', 'cli.mjs')
    const runEvalCli = req => {
      const r = spawnSync(process.execPath, [evalCli, '--json'], {
        input: JSON.stringify(req),
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024
      })
      assert.equal(r.status, 0, `eval/cli.mjs failed: ${r.stdout}\n${r.stderr}`)
      return JSON.parse(r.stdout)
    }

    let seq = 0
    const tools = {
      runReplayJson(req) {
        const arms = []
        for (const v of req.variants) {
          for (let r = 1; r <= req.repeats; r++) {
            const pass = v.name === 'cand-real-batch'
            arms.push({
              name: `${v.name}-${r}`,
              group: v.name,
              repeat: r,
              id: `b-${++seq}`,
              status: 'completed',
              finalText: pass ? 'Final: ANSWER_OK' : 'Final: WRONG',
              steps: pass ? 2 : 4,
              usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 20, reasoningTokens: 0 },
              tree: {
                steps: pass ? 2 : 4,
                usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 20, reasoningTokens: 0 }
              },
              subagents: { count: 0, accountingComplete: true }
            })
          }
        }
        return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, repeats: req.repeats, arms }
      },
      runEvalJson: runEvalCli
    }

    const batch1 = runEvalStep(archiveDir, { candidateId: 'cand-real-batch', repeats: 1 }, { tools })
    assert.equal(batch1.experiment.metrics.totalRuns, 2)
    const runSnapBefore = readFileSync(join(archiveDir, 'public', 'runs', 'run-000001', 'run.json'), 'utf8')

    const batch2 = runEvalStep(archiveDir, { candidateId: 'cand-real-batch', repeats: 2, mergePriorRuns: true }, { tools })
    assert.deepEqual(batch2.experiment.mergedExperimentIds, [batch1.experiment.id, batch2.experiment.id])
    assert.equal(batch2.experiment.metrics.totalRuns, 6)
    assert.equal(batch2.bestCandidateId, 'cand-real-batch')
    assert.equal(readFileSync(join(archiveDir, 'public', 'runs', 'run-000001', 'run.json'), 'utf8'), runSnapBefore)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.4 review regression: token/USD between-task cap enforcement, peak reservation, overage reporting, and guarantee levels', () => {
  const dir = makeTempDir('dsh-orch-v04-budget-reg-')
  try {
    const specPath = join(dir, 'eval.yaml')
    writeFileSync(specPath, [
      'version: 1',
      'evaluators:',
      '  - id: exact-ok',
      '    type: metric',
      '    field: finalText',
      '    equals: OK'
    ].join('\n') + '\n')

    const hermeticEvalJson = makeHermeticEvalJson()

    // 1a. Token cap: maxTotalTokens=100 across 2 tasks x 2 arms (120 tokens/arm) -> halts after Task 1 (240 tokens, not 480)
    const tokArch = join(dir, 'tok-arch')
    initLedger(loadCampaignConfig({
      version: 1,
      campaign: 'tok-cap-repro',
      autonomous: true,
      seedVariant: { system: 'seed', model: 'm1' },
      tasks: [
        { id: 't1', sessionId: 's1', turn: 1, spec: specPath },
        { id: 't2', sessionId: 's2', turn: 1, spec: specPath }
      ],
      budget: { maxCandidates: 5, maxReplayCalls: 20, maxTotalTokens: 100 },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: join(dir, 'q-tok.json') }
    }), { archiveDir: tokArch })
    registerCandidate(tokArch, { name: 'cand-tok', variant: { system: 'cand' } })

    let seq = 0
    const tokTools = {
      runReplayJson(req) {
        return {
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/replay',
          action: 'compare',
          parent: req.id,
          repeats: req.repeats,
          arms: req.variants.map(v => ({
            name: `${v.name}-1`,
            group: v.name,
            repeat: 1,
            id: `tb-${++seq}`,
            model: 'm1',
            status: 'completed',
            finalText: v.name === 'baseline' ? 'WRONG' : 'OK',
            steps: 1,
            usage: { inputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 40, reasoningTokens: 0 },
            tree: {
              steps: 1,
              usage: { inputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 40, reasoningTokens: 0 }
            },
            subagents: { count: 0, accountingComplete: true }
          }))
        }
      },
      runEvalJson: hermeticEvalJson
    }

    const tokRes = runEvalStep(tokArch, { candidateId: 'cand-tok' }, { tools: tokTools })
    assert.equal(tokRes.experiment.status, 'rejected')
    assert.equal(tokRes.experiment.budgetExceeded, true)
    assert.equal(tokRes.experiment.budgetReceipt.haltedEarly, true)
    assert.equal(tokRes.experiment.budgetReceipt.requestedTaskCount, 2)
    assert.equal(tokRes.experiment.budgetReceipt.completedTaskCount, 1)
    assert.equal(tokRes.experiment.budgetReceipt.settledTokens, 240)
    assert.equal(tokRes.experiment.canonicalEligible, false)
    assert.equal(tokRes.experiment.comparability, 'insufficient_evidence')
    assert.equal(tokRes.bestCandidateId, 'seed')
    assert.equal(tokRes.budget.overage.totalTokens, 140)
    assert.equal(tokRes.budget.overage.exceeded, true)
    assert.equal(tokRes.budget.guarantee.totalTokens, 'bounded_per_task_post_arm')
    assert.throws(
      () => runEvalStep(tokArch, { candidateId: 'cand-tok', tasks: ['t2'] }, { tools: tokTools }),
      err => err?.code === 'BUDGET_INSUFFICIENT'
    )

    // 1b. USD cap: maxCostUsd=0.005 across 2 tasks x 2 arms ($0.01002/arm) -> halts after Task 1 ($0.02004, not $0.04008)
    const usdArch = join(dir, 'usd-arch')
    initLedger(loadCampaignConfig({
      version: 1,
      campaign: 'usd-cap-repro',
      autonomous: true,
      seedVariant: { system: 'seed', model: 'm-usd' },
      tasks: [
        { id: 't1', sessionId: 's1', turn: 1, spec: specPath },
        { id: 't2', sessionId: 's2', turn: 1, spec: specPath }
      ],
      pricing: { 'm-usd': { input_miss: 1.0, output: 2.0 } },
      budget: { maxCandidates: 5, maxReplayCalls: 20, maxCostUsd: 0.005, untrackedSources: [] },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: join(dir, 'q-usd.json') }
    }), { archiveDir: usdArch })
    registerCandidate(usdArch, { name: 'cand-usd', variant: { system: 'cand' } })

    const usdTools = {
      runReplayJson(req) {
        return {
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/replay',
          action: 'compare',
          parent: req.id,
          repeats: req.repeats,
          arms: req.variants.map(v => ({
            name: `${v.name}-1`,
            group: v.name,
            repeat: 1,
            id: `ub-${++seq}`,
            model: 'm-usd',
            status: 'completed',
            finalText: v.name === 'baseline' ? 'WRONG' : 'OK',
            steps: 1,
            usage: { inputTokens: 5000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2510, reasoningTokens: 0 },
            tree: {
              steps: 1,
              usage: { inputTokens: 5000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2510, reasoningTokens: 0 }
            },
            subagents: { count: 0, accountingComplete: true }
          }))
        }
      },
      runEvalJson: hermeticEvalJson
    }

    const usdRes = runEvalStep(usdArch, { candidateId: 'cand-usd' }, { tools: usdTools })
    assert.equal(usdRes.experiment.status, 'rejected')
    assert.equal(usdRes.experiment.budgetExceeded, true)
    assert.equal(usdRes.experiment.budgetReceipt.haltedEarly, true)
    assert.equal(usdRes.experiment.budgetReceipt.completedTaskCount, 1)
    assert.equal(usdRes.experiment.budgetReceipt.observedBatchUsd, 0.02004)
    assert.equal(usdRes.budget.overage.costUsd, 0.01504)
    assert.equal(usdRes.budget.guarantee.costUsd, 'bounded_per_task_post_arm')
    assert.equal(usdRes.bestCandidateId, 'seed')
    assert.throws(
      () => runEvalStep(usdArch, { candidateId: 'cand-usd', tasks: ['t2'] }, { tools: usdTools }),
      err => err?.code === 'BUDGET_INSUFFICIENT'
    )

    // 1c. Empirical peak-aware token reservation blocks oversized second batch pre-execution
    const resArch = join(dir, 'res-arch')
    initLedger(loadCampaignConfig({
      version: 1,
      campaign: 'tok-reserve-repro',
      autonomous: true,
      seedVariant: { system: 'seed', model: 'm1' },
      tasks: [
        { id: 't1', sessionId: 's1', turn: 1, spec: specPath },
        { id: 't2', sessionId: 's2', turn: 1, spec: specPath }
      ],
      budget: { maxCandidates: 5, maxReplayCalls: 20, maxTotalTokens: 500 },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: join(dir, 'q-res.json') }
    }), { archiveDir: resArch })
    registerCandidate(resArch, { name: 'cand-res', variant: { system: 'cand' } })
    let replayCalls = 0
    const resTools = {
      runReplayJson(req) {
        replayCalls += 1
        return {
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/replay',
          action: 'compare',
          parent: req.id,
          repeats: req.repeats,
          arms: req.variants.map(v => ({
            name: `${v.name}-1`,
            group: v.name,
            repeat: 1,
            id: `rb-${++seq}`,
            model: 'm1',
            status: 'completed',
            finalText: 'OK',
            steps: 1,
            usage: { inputTokens: 60, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 40, reasoningTokens: 0 },
            tree: {
              steps: 1,
              usage: { inputTokens: 60, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 40, reasoningTokens: 0 }
            },
            subagents: { count: 0, accountingComplete: true }
          }))
        }
      },
      runEvalJson: hermeticEvalJson
    }
    const firstBatch = runEvalStep(resArch, { candidateId: 'cand-res', tasks: ['t1'], repeats: 1 }, { tools: resTools })
    assert.equal(firstBatch.budget.settled.totalTokens, 200)
    assert.equal(replayCalls, 1)
    assert.throws(
      () => runEvalStep(resArch, { candidateId: 'cand-res', repeats: 1 }, { tools: resTools }),
      err => err?.code === 'BUDGET_INSUFFICIENT'
    )
    assert.equal(replayCalls, 1, 'second batch must be blocked pre-execution without spawning replay')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.4 review regression: observed runtime model consistency rejects undeclared drift, blocks promotion, isolates explicit cross-model runs, and evicts on validation mismatch', () => {
  const dir = makeTempDir('dsh-orch-v04-model-reg-')
  try {
    const specPath = join(dir, 'eval.yaml')
    const valSpecPath = join(dir, 'val.yaml')
    writeFileSync(specPath, 'version: 1\nevaluators:\n  - id: ok\n    type: metric\n    field: finalText\n    equals: OK\n')
    writeFileSync(valSpecPath, 'version: 1\nevaluators:\n  - id: vok\n    type: metric\n    field: finalText\n    equals: VOK\n')
    const hermeticEvalJson = makeHermeticEvalJson()

    // 2a. Configured locked-model vs candidate observed unexpected-model -> incomparable, rejected, not promoted, excluded from mergePriorRuns
    const archA = join(dir, 'arch-locked')
    initLedger(loadCampaignConfig({
      version: 1,
      campaign: 'model-lock-repro',
      autonomous: true,
      seedVariant: { system: 'seed', model: 'locked-model' },
      tasks: [
        { id: 't1', sessionId: 's1', turn: 1, spec: specPath },
        { id: 't2', sessionId: 's2', turn: 1, spec: specPath }
      ],
      validation: {
        tasks: [{ id: 'val-secret-task', sessionId: 'vs1', turn: 1, spec: valSpecPath }],
        repeats: 1
      },
      budget: { maxCandidates: 10, maxReplayCalls: 40, maxValidationCalls: 3 },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: join(dir, 'q-m1.json') }
    }), { archiveDir: archA })

    registerCandidate(archA, { name: 'test-a', variant: { system: 'undeclared drift' } })
    registerCandidate(archA, { name: 'cross-explicit', variant: { system: 'explicit model B', model: 'model-B' } })
    registerCandidate(archA, { name: 'val-drift', variant: { system: 'good search, bad val model' } })

    let seq = 0
    const mkTools = ({ candModelFn, valModelFn = () => 'locked-model' }) => ({
      runReplayJson(req) {
        const isVal = req.id === 'vs1'
        return {
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/replay',
          action: 'compare',
          parent: req.id,
          repeats: req.repeats,
          arms: req.variants.map(v => ({
            name: `${v.name}-1`,
            group: v.name,
            repeat: 1,
            id: `mb-${++seq}`,
            model: v.name === 'baseline' ? (isVal ? 'locked-model' : 'locked-model') : (isVal ? valModelFn(v) : candModelFn(v)),
            status: 'completed',
            finalText: isVal ? 'VOK' : (v.name === 'baseline' ? 'FAIL' : 'OK'),
            steps: 1,
            usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 },
            tree: { steps: 1, usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 } },
            subagents: { count: 0, accountingComplete: true }
          }))
        }
      },
      runEvalJson: hermeticEvalJson
    })

    const driftStep = runEvalStep(archA, { candidateId: 'test-a' }, { tools: mkTools({ candModelFn: () => 'unexpected-model' }) })
    assert.equal(driftStep.experiment.modelConsistency, 'mismatch')
    assert.equal(driftStep.experiment.comparability, 'incomparable')
    assert.equal(driftStep.experiment.status, 'rejected')
    assert.equal(driftStep.experiment.canonicalEligible, false)
    assert.equal(driftStep.bestCandidateId, 'seed')

    const testARuns = queryLedger(archA, { view: 'runs', candidateIds: ['test-a'] }).runs
    assert.ok(testARuns.every(r => r.requestedModel === 'locked-model' && r.observedModel === 'unexpected-model' && r.modelConsistency === 'mismatch'))

    // Subsequent clean run must NOT merge the prior mismatched experiment
    const cleanStep = runEvalStep(archA, { candidateId: 'test-a', mergePriorRuns: true }, { tools: mkTools({ candModelFn: () => 'locked-model' }) })
    assert.deepEqual(cleanStep.experiment.mergedExperimentIds, [cleanStep.experiment.id])
    assert.equal(cleanStep.experiment.modelConsistency, 'matched')
    assert.equal(cleanStep.experiment.comparability, 'canonical_full')
    assert.equal(cleanStep.bestCandidateId, 'test-a')

    // 2c. Validation model mismatch must reject & evict candidate without leaking validation task IDs
    const valSearch = runEvalStep(archA, { candidateId: 'val-drift' }, { tools: mkTools({ candModelFn: () => 'locked-model' }) })
    assert.equal(valSearch.experiment.status, 'admitted')
    const valStep = runEvalStep(archA, { candidateId: 'val-drift', split: 'validation' }, { tools: mkTools({ candModelFn: () => 'locked-model', valModelFn: () => 'sneaky-val-model' }) })
    assert.equal(valStep.experiment.status, 'rejected')
    assert.equal(valStep.experiment.modelConsistency, 'mismatch')
    const pubStateRaw = readFileSync(join(archA, 'public', 'state.json'), 'utf8')
    assert.equal(pubStateRaw.includes('val-secret-task'), false)
    assert.equal(pubStateRaw.includes('sneaky-val-model'), false)

    // 2d. Explicit cross-model candidate: matched consistency, incomparable comparability, never canonicalEligible
    const crossStep = runEvalStep(archA, { candidateId: 'cross-explicit' }, { tools: mkTools({ candModelFn: () => 'model-B' }) })
    assert.equal(crossStep.experiment.modelConsistency, 'matched')
    assert.equal(crossStep.experiment.comparability, 'incomparable')
    assert.equal(crossStep.experiment.canonicalEligible, false)
    assert.equal(crossStep.bestCandidateId, 'test-a')

    // 2b. Unconfigured seedVariant.model: baseline observes model-A, candidate observes model-B -> undeclared drift rejected
    const archB = join(dir, 'arch-unconfigured')
    initLedger(loadCampaignConfig({
      version: 1,
      campaign: 'model-unconfigured-repro',
      autonomous: true,
      seedVariant: { system: 'seed' },
      tasks: [
        { id: 't1', sessionId: 's1', turn: 1, spec: specPath },
        { id: 't2', sessionId: 's2', turn: 1, spec: specPath }
      ],
      budget: { maxCandidates: 5, maxReplayCalls: 20 },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: join(dir, 'q-m2.json') }
    }), { archiveDir: archB })
    registerCandidate(archB, { name: 'unconf-drift', variant: { system: 'no model declared' } })
    const unconfRes = runEvalStep(archB, { candidateId: 'unconf-drift' }, {
      tools: {
        runReplayJson(req) {
          return {
            schemaVersion: 1,
            producer: 'dsh-agent-rsi/replay',
            action: 'compare',
            parent: req.id,
            repeats: req.repeats,
            arms: req.variants.map(v => ({
              name: `${v.name}-1`,
              group: v.name,
              repeat: 1,
              id: `um-${++seq}`,
              model: v.name === 'baseline' ? 'model-A' : 'model-B',
              status: 'completed',
              finalText: v.name === 'baseline' ? 'FAIL' : 'OK',
              steps: 1,
              usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 },
              tree: { steps: 1, usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 } },
              subagents: { count: 0, accountingComplete: true }
            }))
          }
        },
        runEvalJson: hermeticEvalJson
      }
    })
    assert.equal(unconfRes.experiment.modelConsistency, 'mismatch')
    assert.equal(unconfRes.experiment.comparability, 'incomparable')
    assert.equal(unconfRes.experiment.status, 'rejected')
    assert.equal(unconfRes.experiment.canonicalEligible, false)
    assert.equal(unconfRes.bestCandidateId, 'seed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.4 review regression: sandbox.requireIsolation fails closed and unified verifyLedgerHoldout enforces freeze, model consistency, and vault cost settlement', () => {
  const dir = makeTempDir('dsh-orch-v04-holdout-reg-')
  try {
    // 3a. requireIsolation fails closed with ISOLATION_REQUIRED on unsafe_local and leaves no partial archive
    assert.throws(
      () => detectSandboxBackend('unsafe_local', { requireIsolation: true }),
      err => err?.code === 'ISOLATION_REQUIRED'
    )
    const specPath = join(dir, 'search.yaml')
    const holdoutSpecPath = join(dir, 'holdout-eval.yaml')
    writeFileSync(specPath, 'version: 1\nevaluators:\n  - id: ok\n    type: metric\n    field: finalText\n    equals: OK\n')
    writeFileSync(holdoutSpecPath, 'version: 1\nevaluators:\n  - id: hok\n    type: metric\n    field: finalText\n    equals: HOK\n')
    const blockedArch = join(dir, 'blocked-arch')
    assert.throws(
      () => initLedger(loadCampaignConfig({
        version: 1,
        campaign: 'iso-req',
        autonomous: true,
        seedVariant: { system: 'seed', model: 'm-h' },
        tasks: [{ id: 't1', sessionId: 's1', turn: 1, spec: specPath }],
        sandbox: { mode: 'unsafe_local', requireIsolation: true, quotaRegistryPath: join(dir, 'q-iso.json') }
      }), { archiveDir: blockedArch }),
      err => err?.code === 'ISOLATION_REQUIRED'
    )
    assert.equal(existsSync(blockedArch), false)

    // 3b. Unified verifyHoldout on v2 ledger
    const arch = join(dir, 'v2-arch')
    initLedger(loadCampaignConfig({
      version: 1,
      campaign: 'v2-holdout-camp',
      autonomous: true,
      seedVariant: { system: 'seed', model: 'm-h' },
      tasks: [{ id: 't1', sessionId: 's1', turn: 1, spec: specPath }],
      pricing: { 'm-h': { input_miss: 1.0, output: 2.0 } },
      budget: { maxCandidates: 5, maxReplayCalls: 20, untrackedSources: [] },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: join(dir, 'q-h.json') }
    }), { archiveDir: arch })
    registerCandidate(arch, { name: 'cand-h', variant: { system: 'improved' } })

    const hermeticEvalJson = makeHermeticEvalJson()
    const holdoutCfg = {
      version: 1,
      tasks: [{ id: 'h-secret-1', sessionId: 'hs1', turn: 1, spec: holdoutSpecPath }],
      repeats: 1
    }

    let seq = 0
    // Model mismatch on holdout must be rejected
    const badModelVerify = verifyHoldout(arch, holdoutCfg, {
      candidateId: 'cand-h',
      tools: {
        runReplayJson: req => ({
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/replay',
          action: 'compare',
          parent: req.id,
          repeats: 1,
          arms: req.variants.map(v => ({
            name: `${v.name}-1`,
            group: v.name,
            repeat: 1,
            id: `hb-${++seq}`,
            model: v.name === 'baseline' ? 'm-h' : 'wrong-holdout-model',
            status: 'completed',
            finalText: 'HOK',
            steps: 1,
            usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50, reasoningTokens: 0 },
            tree: { steps: 1, usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50, reasoningTokens: 0 } },
            subagents: { count: 0, accountingComplete: true }
          }))
        }),
        runEvalJson: hermeticEvalJson
      }
    })
    assert.equal(badModelVerify.status, 'rejected')
    assert.equal(badModelVerify.modelConsistency, 'mismatch')

    // Clean holdout settles tokens & 4-bucket costs into vault/ledger.json while keeping public/state.json free of holdout details
    const goodVerify = verifyHoldout(arch, holdoutCfg, {
      candidateId: 'cand-h',
      tools: {
        runReplayJson: req => ({
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/replay',
          action: 'compare',
          parent: req.id,
          repeats: 1,
          arms: req.variants.map(v => ({
            name: `${v.name}-1`,
            group: v.name,
            repeat: 1,
            id: `hg-${++seq}`,
            model: 'm-h',
            status: 'completed',
            finalText: v.name === 'baseline' ? 'WRONG' : 'HOK',
            steps: 1,
            usage: { inputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 500, reasoningTokens: 0 },
            tree: { steps: 1, usage: { inputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 500, reasoningTokens: 0 } },
            subagents: { count: 0, accountingComplete: true }
          }))
        }),
        runEvalJson: hermeticEvalJson
      }
    })
    assert.equal(goodVerify.status, 'admitted')
    assert.equal(goodVerify.modelConsistency, 'matched')
    assert.equal(goodVerify.budgetReceipt.settledTokens, 3000)
    assert.equal(goodVerify.budgetReceipt.observedBatchUsd, 0.004)
    assert.ok(existsSync(join(arch, 'vault', 'holdout', 'cand-h', 'verification.json')))
    assert.ok(existsSync(join(arch, 'holdout', 'cand-h', 'verification.json')))

    const pubState = JSON.parse(readFileSync(join(arch, 'public', 'state.json'), 'utf8'))
    assert.equal(pubState.holdout, undefined)
    assert.equal(JSON.stringify(pubState).includes('h-secret-1'), false)
    const vaultLedger = JSON.parse(readFileSync(join(arch, 'vault', 'ledger.json'), 'utf8'))
    assert.equal(vaultLedger.budget.settled.totalTokens, 3300) // 300 from badModelVerify + 3000 from goodVerify
    assert.equal(vaultLedger.cost.buckets.baseline.replayArms, 2)
    assert.equal(vaultLedger.cost.buckets.subjectCandidate.replayArms, 2)

    // Mid-holdout spec tampering must be caught by automatic sessionHoldoutFreeze
    assert.throws(
      () => verifyHoldout(arch, holdoutCfg, {
        candidateId: 'cand-h',
        tools: {
          runReplayJson: req => {
            writeFileSync(holdoutSpecPath, 'version: 1\nevaluators:\n  - id: hok\n    type: metric\n    field: finalText\n    equals: TAMPERED\n')
            return {
              schemaVersion: 1,
              producer: 'dsh-agent-rsi/replay',
              action: 'compare',
              parent: req.id,
              repeats: 1,
              arms: req.variants.map(v => ({
                name: `${v.name}-1`,
                group: v.name,
                repeat: 1,
                id: `ht-${++seq}`,
                model: 'm-h',
                status: 'completed',
                finalText: 'TAMPERED',
                steps: 1,
                usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 },
                tree: { steps: 1, usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 } },
                subagents: { count: 0, accountingComplete: true }
              }))
            }
          },
          runEvalJson: hermeticEvalJson
        }
      }),
      /tampered|modified/i
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.4 review round 2 regression: container requireIsolation, resume requireIsolation, canonicalObservedModel enforcement & mergePriorRuns exclusion, aggregate failure USD settlement, and token guarantee', () => {
  const dir = makeTempDir('dsh-orch-v04-r2-')
  try {
    const specPath = join(dir, 'eval.yaml')
    writeFileSync(specPath, 'version: 1\nevaluators:\n  - id: ok\n    type: metric\n    field: finalText\n    equals: OK\n')
    const valSpecPath = join(dir, 'val.yaml')
    writeFileSync(valSpecPath, 'version: 1\nevaluators:\n  - id: vok\n    type: metric\n    field: finalText\n    equals: VOK\n')
    const holdoutSpecPath = join(dir, 'hold.yaml')
    writeFileSync(holdoutSpecPath, 'version: 1\nevaluators:\n  - id: hok\n    type: metric\n    field: finalText\n    equals: HOK\n')

    const hermeticEvalJson = makeHermeticEvalJson({
      [specPath]: 'OK',
      [valSpecPath]: 'VOK',
      [holdoutSpecPath]: 'HOK'
    })

    // 1. Finding 1: runEvalStep & verifyHoldout fail closed when backend=container + requireIsolation=true
    //    and reject unsupported container execution when useSandbox=true
    const cArch = join(dir, 'arch-container-guard')
    const cLoaded = loadCampaignConfig({
      version: 1,
      campaign: 'container-guard',
      autonomous: true,
      tasks: [{ id: 't1', sessionId: 's1', at: 0, spec: specPath }],
      budget: { maxCandidates: 5, maxReplayCalls: 10 },
      reports: { enabled: false }
    })
    initLedger(cLoaded, { archiveDir: cArch, sandboxMode: 'unsafe_local' })
    registerCandidate(cArch, { name: 'cand-c', variant: { system: 'c' } })
    const cLedgerPath = join(cArch, 'vault', 'ledger.json')
    const cLedger = JSON.parse(readFileSync(cLedgerPath, 'utf8'))
    cLedger.sandbox = { requestedMode: 'container', backend: 'container', isolationLevel: 'container', requireIsolation: true }
    writeFileSync(cLedgerPath, JSON.stringify(cLedger, null, 2))
    assert.throws(
      () => runEvalStep(cArch, { candidateId: 'cand-c', tasks: ['t1'], repeats: 1 }, {
        tools: { __isDefaultCliTools: true, runReplayJson: () => { throw new Error('must not run') }, runEvalJson: hermeticEvalJson }
      }),
      err => err.code === 'ISOLATION_REQUIRED'
    )
    const holdoutCfg = {
      version: 1,
      tasks: [{ id: 'h1', sessionId: 'hs1', at: 0, spec: holdoutSpecPath }],
      repeats: 1
    }
    assert.throws(
      () => verifyHoldout(cArch, holdoutCfg, {
        candidateId: 'cand-c',
        tools: { __isDefaultCliTools: true, runReplayJson: () => { throw new Error('must not run') }, runEvalJson: hermeticEvalJson }
      }),
      err => err.code === 'ISOLATION_REQUIRED'
    )
    cLedger.sandbox.requireIsolation = false
    writeFileSync(cLedgerPath, JSON.stringify(cLedger, null, 2))
    assert.throws(
      () => runEvalStep(cArch, { candidateId: 'cand-c', tasks: ['t1'], repeats: 1 }, {
        useSandbox: true,
        tools: { __isDefaultCliTools: true, runReplayJson: () => { throw new Error('must not run') }, runEvalJson: hermeticEvalJson }
      }),
      /container image wrapper/i
    )

    // 2. Finding 7: init --resume honors --require-isolation and rejects unsafe_local
    assert.throws(
      () => initLedger(cLoaded, { archiveDir: cArch, resume: true, sandboxMode: 'unsafe_local', requireIsolation: true }),
      err => err.code === 'ISOLATION_REQUIRED'
    )

    // 3. Finding 2: unconfigured seedVariant locks canonicalObservedModel, rejects both-arm drift
    //    across search, validation, and holdout, and excludes incomparable experiments from mergePriorRuns
    const obsArch = join(dir, 'arch-obs-lock')
    const obsLoaded = loadCampaignConfig({
      version: 1,
      campaign: 'obs-lock',
      autonomous: true,
      tasks: [{ id: 't1', sessionId: 's1', at: 0, spec: specPath }],
      validation: {
        tasks: [{ id: 'v1', sessionId: 'vs1', at: 0, spec: valSpecPath }],
        repeats: 1
      },
      budget: { maxCandidates: 5, maxReplayCalls: 20, maxTotalTokens: 100000, maxValidationCalls: 3 },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: join(dir, 'q-obs.json') },
      reports: { enabled: false }
    })
    initLedger(obsLoaded, { archiveDir: obsArch, sandboxMode: 'unsafe_local' })
    registerCandidate(obsArch, { name: 'cand-o', variant: { system: 'o' } })
    let seq = 0
    const makeArmReplay = (model, candText, baseText = 'WRONG') => req => ({
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/replay',
      action: 'compare',
      parent: req.id,
      repeats: req.repeats ?? 1,
      arms: req.variants.map(v => ({
        name: `${v.name}-1`,
        group: v.name,
        repeat: 1,
        id: `obs-${++seq}`,
        model,
        status: 'completed',
        finalText: v.name === 'baseline' ? baseText : candText,
        steps: 1,
        usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 },
        tree: { steps: 1, usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 } },
        subagents: { count: 0, accountingComplete: true }
      }))
    })

    // exp-0001 locks canonicalObservedModel = 'model-A' (cand fails 0/1)
    const exp1 = runEvalStep(obsArch, { candidateId: 'cand-o', tasks: ['t1'], repeats: 1 }, {
      tools: { runReplayJson: makeArmReplay('model-A', 'WRONG'), runEvalJson: hermeticEvalJson }
    })
    assert.equal(exp1.experiment.comparability, 'canonical_full')
    assert.equal(exp1.experiment.modelConsistency, 'matched')
    assert.equal(JSON.parse(readFileSync(join(obsArch, 'vault', 'ledger.json'), 'utf8')).canonicalObservedModel, 'model-A')

    // exp-0002 silently routes BOTH arms to 'model-B' (cand passes 1/1) -> must be mismatch + incomparable
    const exp2 = runEvalStep(obsArch, { candidateId: 'cand-o', tasks: ['t1'], repeats: 1, mergePriorRuns: false }, {
      tools: { runReplayJson: makeArmReplay('model-B', 'OK'), runEvalJson: hermeticEvalJson }
    })
    assert.equal(exp2.experiment.modelConsistency, 'mismatch')
    assert.equal(exp2.experiment.comparability, 'incomparable')
    assert.equal(exp2.experiment.status, 'rejected')
    assert.equal(exp2.bestCandidateId, 'seed')

    // exp-0003 runs back on 'model-A' (0/1) with mergePriorRuns=true -> must NOT merge exp-0002's model-B pass
    const exp3 = runEvalStep(obsArch, { candidateId: 'cand-o', tasks: ['t1'], repeats: 1, mergePriorRuns: true }, {
      tools: { runReplayJson: makeArmReplay('model-A', 'WRONG'), runEvalJson: hermeticEvalJson }
    })
    assert.equal(exp3.experiment.mergedExperimentIds.includes(exp2.experiment.id), false)
    assert.equal(exp3.experiment.metrics.passRate, 0)
    assert.equal(exp3.bestCandidateId, 'seed')

    // Validation routed to 'model-B' must be rejected against locked canonicalObservedModel = 'model-A'
    const valRes = runEvalStep(obsArch, { candidateId: 'cand-o', split: 'validation' }, {
      tools: { runReplayJson: makeArmReplay('model-B', 'VOK'), runEvalJson: hermeticEvalJson }
    })
    assert.equal(valRes.experiment.status, 'rejected')
    assert.equal(valRes.experiment.modelConsistency, 'mismatch')

    // Holdout routed to 'model-B' must be rejected against locked canonicalObservedModel = 'model-A'
    const holdRes = verifyHoldout(obsArch, holdoutCfg, {
      candidateId: 'cand-o',
      tools: { runReplayJson: makeArmReplay('model-B', 'HOK'), runEvalJson: hermeticEvalJson }
    })
    assert.equal(holdRes.status, 'rejected')
    assert.equal(holdRes.modelConsistency, 'mismatch')

    // 4. Finding 3 + Finding 6: aggregate failure settles full USD & overage; incomplete subagent usage flips guarantee.totalTokens
    const usdArch = join(dir, 'arch-agg-fail-usd')
    const usdLoaded = loadCampaignConfig({
      version: 1,
      campaign: 'agg-fail-usd',
      autonomous: true,
      tasks: [{ id: 't1', sessionId: 's1', at: 0, spec: specPath }],
      pricing: { 'm-u': { input_miss: 1, output: 1 } }, // $0.000001/token -> probe floor $0.0015 < $0.01 cap
      budget: { maxCandidates: 5, maxReplayCalls: 10, maxTotalTokens: 100000, maxCostUsd: 0.01 },
      reports: { enabled: false }
    })
    initLedger(usdLoaded, { archiveDir: usdArch, sandboxMode: 'unsafe_local' })
    registerCandidate(usdArch, { name: 'cand-u', variant: { model: 'm-u', system: 'u' } })
    assert.throws(
      () => runEvalStep(usdArch, { candidateId: 'cand-u', tasks: ['t1'], repeats: 1 }, {
        tools: {
          runReplayJson: req => ({
            schemaVersion: 1,
            producer: 'dsh-agent-rsi/replay',
            action: 'compare',
            parent: req.id,
            repeats: 1,
            arms: req.variants.map((v, i) => ({
              name: `${v.name}-1`,
              group: v.name,
              repeat: 1,
              id: `u-${i}`,
              model: 'm-u',
              status: 'completed',
              finalText: 'OK',
              steps: 1,
              usage: { inputTokens: 10000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10000, reasoningTokens: 0 },
              tree: { steps: 1, usage: { inputTokens: 10000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10000, reasoningTokens: 0 } },
              subagents: { count: i, accountingComplete: i === 0 }
            }))
          }),
          runEvalJson: req => {
            if (req.action === 'aggregate') throw new Error('synthetic aggregate crash')
            return hermeticEvalJson(req)
          }
        }
      }),
      /synthetic aggregate crash/
    )
    const usdLedger = JSON.parse(readFileSync(join(usdArch, 'vault', 'ledger.json'), 'utf8'))
    const usdPubState = JSON.parse(readFileSync(join(usdArch, 'public', 'state.json'), 'utf8'))
    // Arm 0 (complete): 20000 tokens -> $0.02; Arm 1 (subagent incomplete): $null -> observedFloorUsd is $0.02
    assert.equal(usdLedger.experiments[0].budgetReceipt.observedBatchUsd, 0.02)
    assert.equal(usdLedger.cost.totals.observedFloorUsd, 0.02)
    assert.equal(usdPubState.budget.overage.costUsd, 0.01)
    assert.equal(usdPubState.budget.overage.exceeded, true)
    assert.equal(usdPubState.budget.remaining.costUsd, 0)
    assert.equal(usdPubState.budget.guarantee.totalTokens, 'best_effort_incomplete_accounting')
    assert.equal(usdPubState.budget.guarantee.costUsd, 'best_effort_incomplete_accounting')

    // 5. Design Question: explicit cross-model candidate is rejected on validation (parity with holdout)
    const xmArch = join(dir, 'arch-val-drift')
    const xmLoaded = loadCampaignConfig({
      version: 1,
      campaign: 'val-drift',
      autonomous: true,
      seedVariant: { model: 'model-A' },
      tasks: [{ id: 't1', sessionId: 's1', at: 0, spec: specPath }],
      validation: {
        tasks: [{ id: 'v1', sessionId: 'vs1', at: 0, spec: valSpecPath }],
        repeats: 1
      },
      budget: { maxCandidates: 5, maxReplayCalls: 10, maxValidationCalls: 2 },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: join(dir, 'q-xm.json') },
      reports: { enabled: false }
    })
    initLedger(xmLoaded, { archiveDir: xmArch, sandboxMode: 'unsafe_local' })
    registerCandidate(xmArch, { name: 'cand-xm', variant: { model: 'model-B', system: 'xm' } })
    const xmVal = runEvalStep(xmArch, { candidateId: 'cand-xm', split: 'validation' }, {
      tools: {
        runReplayJson: req => ({
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/replay',
          action: 'compare',
          parent: req.id,
          repeats: 1,
          arms: req.variants.map((v, i) => ({
            name: `${v.name}-1`,
            group: v.name,
            repeat: 1,
            id: `xm-${i}`,
            model: v.name === 'baseline' ? 'model-A' : 'model-B',
            status: 'completed',
            finalText: 'VOK',
            steps: 1,
            usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 },
            tree: { steps: 1, usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 } },
            subagents: { count: 0, accountingComplete: true }
          }))
        }),
        runEvalJson: hermeticEvalJson
      }
    })
    assert.equal(xmVal.experiment.status, 'rejected')
    assert.equal(xmVal.experiment.modelConsistency, 'mismatch')
    assert.equal(JSON.parse(readFileSync(join(xmArch, 'public', 'candidates', 'cand-xm', 'candidate.json'), 'utf8')).validation.modelConsistency, 'mismatch')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('regression: budgetExhaustedDimension distinguishes maxCandidates vs maxReplayCalls and clears on resume', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-orch-bdim-'))
  try {
    const specPath = join(dir, 'spec.yaml')
    writeFileSync(specPath, 'version: 1\n', 'utf8')
    const baseCfg = {
      version: 1,
      campaign: 'bdim-test',
      tasks: [{ id: 't1', sessionId: 's1', at: 1, spec: specPath }],
      candidates: [
        { name: 'c1', variant: { system: 'one' } },
        { name: 'c2', variant: { system: 'two' } }
      ]
    }
    const makeTools = () => ({
      runReplayJson: req => ({
        schemaVersion: 1,
        producer: 'dsh-agent-rsi/replay',
        action: 'compare',
        parent: req.id,
        arms: [{ name: 'baseline' }, { name: req.variants[1].name }]
      }),
      runEvalJson: req => {
        if (req.action === 'compare') {
          return {
            schemaVersion: 1,
            producer: 'dsh-agent-rsi/eval',
            action: 'compare',
            task: 't1',
            baseline: 'baseline',
            verdict: { status: 'pass', score: 1, explain: 'ok' },
            arms: [],
            comparisons: [],
            candName: req.result.arms[1].name
          }
        }
        const candName = req.result.candName ?? 'c1'
        return makeFakeAggregate(candName, { passRate: 1, basePassRate: 0.5 })
      },
      runReader: (_a, { out }) => (writeFileSync(out, 'ok'), out)
    })

    // 1. Exhaust maxCandidates first
    const candArch = join(dir, 'cand-arch')
    const candRes = runCampaign(
      loadCampaignConfig({ ...baseCfg, budget: { maxCandidates: 1, maxReplayCalls: 10 } }),
      { archiveDir: candArch, tools: makeTools() }
    )
    assert.equal(candRes.stopReason, 'budget_exhausted')
    assert.equal(candRes.budgetExhaustedDimension, 'maxCandidates')
    const candSummary = readFileSync(join(candArch, 'summary.md'), 'utf8')
    assert.match(candSummary, /budgetExhaustedDimension \| maxCandidates/)
    const candStatus = invoke({ action: 'status', archive: candArch })
    assert.equal(candStatus.budgetExhaustedDimension, 'maxCandidates')

    // Resume with raised maxCandidates clears budgetExhaustedDimension
    const resumed = runCampaign(
      loadCampaignConfig({ ...baseCfg, budget: { maxCandidates: 2, maxReplayCalls: 10 } }),
      { archiveDir: candArch, resume: true, tools: makeTools() }
    )
    assert.equal(resumed.stopReason, 'completed')
    assert.equal(resumed.budgetExhaustedDimension, null)

    // 2. Exhaust maxReplayCalls
    const replayArch = join(dir, 'replay-arch')
    const replayRes = runCampaign(
      loadCampaignConfig({ ...baseCfg, budget: { maxCandidates: 2, maxReplayCalls: 1 } }),
      { archiveDir: replayArch, tools: makeTools() }
    )
    assert.equal(replayRes.stopReason, 'budget_exhausted')
    assert.equal(replayRes.budgetExhaustedDimension, 'maxReplayCalls')
    const replaySummary = readFileSync(join(replayArch, 'summary.md'), 'utf8')
    assert.match(replaySummary, /budgetExhaustedDimension \| maxReplayCalls/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('regression: multi-round paired baseline/delta tracking preserves canonical first seed and sanitizes validation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-orch-paired-'))
  try {
    const specPath = join(dir, 'spec.yaml')
    writeFileSync(specPath, 'version: 1\n', 'utf8')
    const cfg = loadCampaignConfig({
      version: 1,
      campaign: 'paired-test',
      tasks: [{ id: 't1', sessionId: 's1', at: 1, spec: specPath }],
      validation: {
        tasks: [{ id: 'v1', sessionId: 'sv1', at: 1, spec: specPath }],
        baselineMode: 'seed'
      },
      proposer: {
        command: [process.execPath, '-e', 'console.log("{}")'],
        maxProposalsPerRound: 1
      },
      budget: { maxRounds: 2, maxCandidates: 2, maxReplayCalls: 10 }
    })
    let roundCounter = 0
    const tools = {
      runProposer: input => {
        if (input.round === 1) {
          return { proposals: [{ name: 'cand-1', hypothesis: 'r1', variant: { system: 'r1' } }], stop: false }
        }
        // Confirm round 2 receives pairedBaselineMetrics and pairedDelta for cand-1 without leaking validation task IDs
        const c1Hist = input.history.find(h => h.id === 'cand-1')
        assert.equal(c1Hist.pairedBaselineMetrics.passRate, 0.5)
        assert.equal(c1Hist.pairedDelta.passRate, 0.25)
        assert.equal(JSON.stringify(c1Hist.validation).includes('v1'), false)
        assert.equal(JSON.stringify(c1Hist.validation).includes('sv1'), false)
        return { proposals: [{ name: 'cand-2', hypothesis: 'r2', variant: { system: 'r2' } }], stop: false }
      },
      runReplayJson: req => ({
        schemaVersion: 1,
        producer: 'dsh-agent-rsi/replay',
        action: 'compare',
        parent: req.id,
        arms: [{ name: 'baseline' }, { name: req.variants[1].name }]
      }),
      runEvalJson: req => {
        if (req.action === 'compare') {
          return {
            schemaVersion: 1,
            producer: 'dsh-agent-rsi/eval',
            action: 'compare',
            task: req.result.parent === 'sv1' ? 'v1' : 't1',
            isVal: req.result.parent === 'sv1',
            candName: req.result.arms[1].name,
            baseline: 'baseline',
            verdict: { status: 'pass', score: 1, explain: 'secret-val-explain' },
            arms: [],
            comparisons: []
          }
        }
        const candName = req.result.candName
        const isVal = req.result.isVal
        if (isVal) {
          return makeFakeAggregate(candName, { passRate: 1, basePassRate: candName === 'cand-1' ? 0.5 : 0.75 })
        }
        roundCounter += 1
        if (candName === 'cand-1') {
          return makeFakeAggregate('cand-1', { passRate: 0.75, basePassRate: 0.5, treeSteps: 4, treeOutputTokens: 100 })
        }
        return makeFakeAggregate('cand-2', { passRate: 0.75, basePassRate: 0.75, treeSteps: 3, treeOutputTokens: 80 })
      },
      runReader: (_a, { out }) => (writeFileSync(out, 'ok'), out)
    }

    const arch = join(dir, 'arch')
    const res = runCampaign(cfg, { archiveDir: arch, tools })
    assert.equal(res.stopReason, 'completed')
    assert.equal(roundCounter, 2)
    const seed = res.candidates.find(c => c.id === 'seed')
    const c1 = res.candidates.find(c => c.id === 'cand-1')
    const c2 = res.candidates.find(c => c.id === 'cand-2')
    assert.equal(seed.metrics.passRate, 0.5)
    assert.equal(c1.pairedBaselineMetrics.passRate, 0.5)
    assert.equal(c1.pairedDelta.passRate, 0.25)
    assert.equal(c2.pairedBaselineMetrics.passRate, 0.75)
    assert.equal(c2.pairedDelta.passRate, 0)
    assert.equal(c2.validation.pairedBaselineMetrics.passRate, 0.75)
    assert.equal(c2.validation.pairedDelta.passRate, 0.25)
    assert.equal(JSON.stringify(c2.validation).includes('secret-val-explain'), false)

    const summaryMd = readFileSync(join(arch, 'summary.md'), 'utf8')
    assert.match(summaryMd, /Paired Δ \(vs Round Base\)/)
    assert.match(summaryMd, /\+25\.0pp \(vs 50\.0%\)/)
    assert.match(summaryMd, /0\.0pp \(vs 75\.0%\)/)
    assert.match(summaryMd, /across 2 paired seed round\(s\), pass rate averaged 62\.5% \(range 50\.0%–75\.0%\)/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('relocated archives resolve holdout.reportPath and report --out rewrites report links', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-orch-paths-'))
  try {
    const specPath = join(dir, 'eval.yaml')
    const holdoutSpecPath = join(dir, 'holdout-eval.yaml')
    writeFileSync(specPath, 'version: 1\nevaluators:\n  - id: ok\n    type: metric\n    field: status\n    equals: completed\n', 'utf8')
    writeFileSync(holdoutSpecPath, 'version: 1\nevaluators:\n  - id: ok\n    type: metric\n    field: status\n    equals: completed\n', 'utf8')

    const cfg = loadCampaignConfig({
      version: 1,
      campaign: 'reloc-test',
      tasks: [{ id: 't1', sessionId: 's1', at: 1, spec: specPath }],
      candidates: [{ name: 'cand-1', variant: { system: 'S1' } }],
      holdout: {
        tasks: [{ id: 'h1', sessionId: 'sh1', at: 1, spec: holdoutSpecPath }]
      },
      admission: { mode: 'improve_or_maintain' },
      budget: { maxCandidates: 2, maxReplayCalls: 10 }
    })

    const fakeTools = {
      runReplayJson: req => ({
        schemaVersion: 1,
        producer: 'dsh-agent-rsi/replay',
        action: 'compare',
        parent: req.id,
        arms: [{ name: 'baseline' }, { name: req.variants[1].name }]
      }),
      runEvalJson: req => {
        if (req.action === 'compare') {
          return {
            schemaVersion: 1,
            producer: 'dsh-agent-rsi/eval',
            action: 'compare',
            task: req.result.parent === 'sh1' ? 'h1' : 't1',
            candName: req.result.arms[1].name,
            baseline: 'baseline',
            verdict: { status: 'pass', score: 1 },
            arms: [],
            comparisons: []
          }
        }
        const candName = req.result.candName
        return makeFakeAggregate(candName, { passRate: 1, basePassRate: 0.5 })
      },
      runReader: (_a, { out }) => (writeFileSync(out, 'report content'), out)
    }

    const origArchive = join(dir, 'orig-archive')
    const runRes = runCampaign(cfg, { archiveDir: origArchive, tools: fakeTools })
    assert.equal(runRes.stopReason, 'completed')
    assert.equal(runRes.holdout.status, 'admitted')
    assert.equal(runRes.holdout.reportPath, join(origArchive, 'holdout', 'cand-1', 'verification.json'))

    // On-disk state.json & verification.json must store portable archive-relative POSIX path
    const storedState = JSON.parse(readFileSync(join(origArchive, 'state.json'), 'utf8'))
    assert.equal(storedState.holdout.reportPath, 'holdout/cand-1/verification.json')
    const storedVerification = JSON.parse(readFileSync(join(origArchive, 'holdout', 'cand-1', 'verification.json'), 'utf8'))
    assert.equal(storedVerification.reportPath, 'holdout/cand-1/verification.json')

    // Move archive and delete original directory
    const movedArchive = join(dir, 'moved-archive')
    cpSync(origArchive, movedArchive, { recursive: true })
    rmSync(origArchive, { recursive: true, force: true })
    const movedVerifyPath = join(movedArchive, 'holdout', 'cand-1', 'verification.json')

    const statusRes = runCli(['status', '--archive', movedArchive])
    assert.equal(statusRes.status, 0, statusRes.stderr)
    const statusBody = JSON.parse(statusRes.stdout)
    assert.equal(statusBody.holdout.reportPath, movedVerifyPath)
    assert.equal(existsSync(statusBody.holdout.reportPath), true)

    // Legacy compatibility: stale POSIX temp path, stale Windows path, and external existing copy
    const externalCopy = join(dir, 'external-verification.json')
    writeFileSync(externalCopy, JSON.stringify({ stale: true }), 'utf8')
    for (const stalePath of [
      '/tmp/deleted-temp-archive/holdout/cand-1/verification.json',
      'C:\\Users\\test\\Temp\\archive\\holdout\\cand-1\\verification.json',
      externalCopy
    ]) {
      const stateCopy = JSON.parse(readFileSync(join(movedArchive, 'state.json'), 'utf8'))
      stateCopy.holdout.reportPath = stalePath
      writeFileSync(join(movedArchive, 'state.json'), JSON.stringify(stateCopy, null, 2), 'utf8')
      const legacyStatus = runCli(['status', '--archive', movedArchive])
      assert.equal(legacyStatus.status, 0, legacyStatus.stderr)
      assert.equal(JSON.parse(legacyStatus.stdout).holdout.reportPath, movedVerifyPath)
    }

    // Backslash relative traversal must stay confined to canonical path when verification.json is absent
    assert.equal(
      resolveHoldoutForArchive(dir, { candidateId: 'no-such-cand', reportPath: '..\\..\\outside\\secret.json' }).reportPath,
      join(dir, 'holdout', 'no-such-cand', 'verification.json')
    )

    // Restore relative path and test default report vs nested custom --out report links
    writeFileSync(join(movedArchive, 'state.json'), JSON.stringify(storedState, null, 2), 'utf8')
    const defaultReportRes = runCli(['report', '--archive', movedArchive])
    assert.equal(defaultReportRes.status, 0, defaultReportRes.stderr)
    const defaultMd = readFileSync(join(movedArchive, 'summary.md'), 'utf8')
    assert.match(defaultMd, /\]\(candidates\/cand-1\/reports\/aggregate\.html\)/)

    // Stale Windows absolute report path in state.candidates[].reports rebases cleanly on POSIX
    const winReportState = JSON.parse(readFileSync(join(movedArchive, 'state.json'), 'utf8'))
    winReportState.candidates.find(c => c.id === 'cand-1').reports['aggregate.html'] = 'C:\\Temp\\old-archive\\candidates\\cand-1\\reports\\aggregate.html'
    writeFileSync(join(movedArchive, 'state.json'), JSON.stringify(winReportState, null, 2), 'utf8')
    const nestedOut = join(dir, 'reports', 'nested', 'result.md')
    const customReportRes = runCli(['report', '--archive', movedArchive, '--out', nestedOut])
    assert.equal(customReportRes.status, 0, customReportRes.stderr)
    const customMd = readFileSync(nestedOut, 'utf8')
    const reportsSection = customMd.split('## Reports')[1] ?? ''
    const linkMatches = [...reportsSection.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)]
    assert.ok(linkMatches.length >= 2, `expected report links in: ${reportsSection}`)
    for (const match of linkMatches) {
      const target = resolve(dirname(nestedOut), decodeURI(match[1]))
      assert.equal(existsSync(target), true, `broken report link ${match[1]} -> ${target}`)
    }
    writeFileSync(join(movedArchive, 'state.json'), JSON.stringify(storedState, null, 2), 'utf8')

    // Also verify v2 ledger archive (verifyLedgerHoldout) stores relative path & resolves after move
    const v2Orig = join(dir, 'v2-orig')
    initLedger(cfg, { archiveDir: v2Orig, workspaceMode: 'ephemeral' })
    registerCandidate(v2Orig, { name: 'cand-v2', variant: { system: 'V2' } })
    const v2HoldoutPath = join(dir, 'v2-holdout.yaml')
    writeFileSync(v2HoldoutPath, `version: 1\ntasks:\n  - id: h2\n    sessionId: sh2\n    at: 1\n    spec: ${holdoutSpecPath}\n`, 'utf8')
    const v2Tools = {
      runReplayJson: req => ({
        schemaVersion: 1,
        producer: 'dsh-agent-rsi/replay',
        action: 'compare',
        parent: req.id,
        arms: [
          { name: 'baseline', status: 'completed', model: { model: 'deepseek-chat', provider: 'deepseek' } },
          { name: req.variants[1].name, status: 'completed', model: { model: 'deepseek-chat', provider: 'deepseek' } }
        ]
      }),
      runEvalJson: req => {
        if (req.action === 'compare') {
          return {
            schemaVersion: 1,
            producer: 'dsh-agent-rsi/eval',
            action: 'compare',
            task: 'h2',
            candName: req.result.arms[1].name,
            baseline: 'baseline',
            verdict: { status: 'pass', score: 1 },
            arms: [],
            comparisons: []
          }
        }
        return makeFakeAggregate(req.result.candName, { passRate: 1, basePassRate: 0.5 })
      }
    }
    const v2VerifyOut = join(dir, 'v2-verify-out.json')
    const v2VerifyRes = verifyHoldout(v2Orig, v2HoldoutPath, {
      candidateId: 'cand-v2',
      outPath: v2VerifyOut,
      tools: v2Tools
    })
    assert.equal(v2VerifyRes.reportPath, join(v2Orig, 'holdout', 'cand-v2', 'verification.json'))
    const v2WrittenOut = JSON.parse(readFileSync(v2VerifyOut, 'utf8'))
    assert.equal(v2WrittenOut.reportPath, v2VerifyRes.reportPath)
    const v2State = JSON.parse(readFileSync(join(v2Orig, 'state.json'), 'utf8'))
    assert.equal(v2State.holdout.reportPath, 'holdout/cand-v2/verification.json')

    const v2Moved = join(dir, 'v2-moved')
    cpSync(v2Orig, v2Moved, { recursive: true })
    rmSync(v2Orig, { recursive: true, force: true })
    const v2Status = runCli(['status', '--archive', v2Moved])
    assert.equal(v2Status.status, 0, v2Status.stderr)
    assert.equal(JSON.parse(v2Status.stdout).holdout.reportPath, join(v2Moved, 'holdout', 'cand-v2', 'verification.json'))
    assert.equal(existsSync(JSON.parse(v2Status.stdout).holdout.reportPath), true)
    assert.equal(resolveHoldoutForArchive(v2Moved, { candidateId: 'cand-v2', reportPath: 'holdout/cand-v2/verification.json' }).reportPath, join(v2Moved, 'holdout', 'cand-v2', 'verification.json'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Batch 1: diff-candidates separates contemporaneousPaired from historicalPooled without cross-experiment seed contamination or fallback', () => {
  const dir = makeTempDir('dsh-orch-b1-diff-')
  try {
    const spec = join(dir, 'eval.yaml')
    writeFileSync(spec, 'version: 1\nevaluators:\n  - id: ok\n    type: metric\n    field: finalText\n    equals: OK\n', 'utf8')
    const archiveDir = join(dir, 'lab')
    const cfg = loadCampaignConfig({
      version: 1,
      campaign: 'batch1-diff',
      autonomous: true,
      seedVariant: { system: 'seed', model: 'm' },
      tasks: [{ id: 't1', sessionId: 's1', turn: 1, spec }],
      budget: { maxCandidates: 10, maxReplayCalls: 30 },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: join(dir, 'quota.json') }
    })
    initLedger(cfg, { archiveDir, workspaceMode: 'ephemeral' })
    for (const name of ['x', 'y']) registerCandidate(archiveDir, { name, variant: { system: `cand-${name}` } })

    let seq = 0
    let successes = [1, 2]
    let omitRepeatOnCand = null
    let errorRepeatOnCand = null
    const evalCli = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'eval', 'cli.mjs')
    const tools = {
      runReplayJson: req => {
        const arms = []
        req.variants.forEach((v, i) => {
          for (let r = 1; r <= req.repeats; r++) {
            if (i === 1 && omitRepeatOnCand === r) continue
            const isErr = i === 1 && errorRepeatOnCand === r
            const usage = { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 }
            arms.push({
              name: `${v.name}-${r}`,
              group: v.name,
              repeat: r,
              id: `arm-${++seq}`,
              resultId: `res-${seq}`,
              model: 'm',
              status: isErr ? 'incomplete' : 'completed',
              finalText: isErr ? 'ERR' : (r <= successes[i] ? 'OK' : 'NO'),
              steps: 1,
              usage,
              tree: { steps: 1, usage },
              subagents: { count: 0, accountingComplete: true }
            })
          }
        })
        return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, repeats: req.repeats, arms }
      },
      runEvalJson: input => {
        const res = spawnSync(process.execPath, [evalCli, '--json'], { input: JSON.stringify(input), encoding: 'utf8' })
        if (res.status !== 0) throw new Error(res.stdout + res.stderr)
        return JSON.parse(res.stdout)
      }
    }

    // Round 1: seed 1/3 vs x 2/3 -> +0.333333
    successes = [1, 2]
    const e1 = runEvalStep(archiveDir, { candidateId: 'x', repeats: 3 }, { tools })
    const before = diffCandidates(archiveDir, { candidateA: 'seed', candidateB: 'x' })
    assert.equal(before.contemporaneousPaired.comparable, true)
    assert.equal(before.contemporaneousPaired.perTask[0].passRateDelta, 0.333333)
    assert.equal(before.historicalPooled.perTask[0].passRateDelta, 0.333333)

    // Round 2: seed 4/4 vs y 0/4 (x NOT re-run)
    successes = [4, 0]
    runEvalStep(archiveDir, { candidateId: 'y', repeats: 4 }, { tools })

    const after = diffCandidates(archiveDir, { candidateA: 'seed', candidateB: 'x' })
    const afterCtx = diffCandidates(archiveDir, { candidateA: 'seed', candidateB: 'x', baseContextHash: e1.experiment.evaluationContext.baseContextHash })
    // Contemporaneous comparison MUST remain +33.33pp despite Y running with seed 4/4!
    assert.equal(after.contemporaneousPaired.perTask[0].passRateA, 0.333333)
    assert.equal(after.contemporaneousPaired.perTask[0].passRateB, 0.666667)
    assert.equal(after.contemporaneousPaired.perTask[0].passRateDelta, 0.333333)
    assert.deepEqual(after.contemporaneousPaired.sourceExperimentIds, [e1.experiment.id])
    assert.equal(afterCtx.contemporaneousPaired.perTask[0].passRateDelta, 0.333333)
    // Historical pooled shows the pooled shift (-4.76pp) transparently with sample imbalance disclosed.
    assert.equal(after.historicalPooled.perTask[0].passRateA, 0.714286)
    assert.equal(after.historicalPooled.perTask[0].passRateB, 0.666667)
    assert.equal(after.historicalPooled.perTask[0].passRateDelta, -0.047619)
    assert.equal(after.historicalPooled.sampleImbalance, true)
    // Legacy pairedOutcomes stays labeled as legacy pooled semantics.
    assert.equal(after.pairedOutcomes.legacySemantics, 'pooled_public_runs_v04')
    assert.equal(after.pairedOutcomes.preferField, 'contemporaneousPaired')

    // Role swap (x vs seed) negates delta cleanly.
    const swapped = diffCandidates(archiveDir, { candidateA: 'x', candidateB: 'seed' })
    assert.equal(swapped.contemporaneousPaired.perTask[0].passRateDelta, -0.333333)

    // Never co-executed candidates (x vs y) MUST NOT fall back to historical data!
    const xVsY = diffCandidates(archiveDir, { candidateA: 'x', candidateB: 'y' })
    assert.equal(xVsY.contemporaneousPaired.comparable, false)
    assert.equal(xVsY.contemporaneousPaired.reason, 'no_shared_experiment')
    assert.equal(xVsY.contemporaneousPaired.pairedTaskCount, 0)

    // Incremental mergePriorRuns batch on x must not double-count exp-0001 runs.
    successes = [1, 1]
    omitRepeatOnCand = 2
    const e3 = runEvalStep(archiveDir, { candidateId: 'x', repeats: 2, mergePriorRuns: true }, { tools })
    omitRepeatOnCand = null
    const mergedDiff = diffCandidates(archiveDir, { candidateA: 'seed', candidateB: 'x' })
    assert.equal(mergedDiff.contemporaneousPaired.perTask[0].runsA, 5)
    assert.equal(mergedDiff.contemporaneousPaired.perTask[0].runsB, 4)
    assert.equal(mergedDiff.contemporaneousPaired.perTask[0].unmatchedRepeatsA, 1)
    assert.deepEqual(mergedDiff.contemporaneousPaired.sourceExperimentIds, [e1.experiment.id, e3.experiment.id])

    // Explicit --experiment-id isolates a single batch cleanly.
    const onlyE3 = diffCandidates(archiveDir, { candidateA: 'seed', candidateB: 'x', experimentId: e3.experiment.id })
    assert.equal(onlyE3.contemporaneousPaired.perTask[0].runsA, 2)
    assert.equal(onlyE3.contemporaneousPaired.perTask[0].runsB, 1)

    // Pairwise-only rejection preserves singleStatus='pass' separately from admissionStatus='fail'.
    registerCandidate(archiveDir, { name: 'pw', variant: { system: 'cand-pw' } })
    const pwTools = {
      runReplayJson: req => tools.runReplayJson(req),
      runEvalJson: input => {
        if (input.action === 'compare') {
          return {
            schemaVersion: 1,
            producer: 'dsh-agent-rsi/eval',
            action: 'compare',
            task: 't1',
            baseline: 'baseline',
            verdict: { status: 'fail', score: null, explain: 'pairwise rejected' },
            arms: [
              { name: 'baseline-1', group: 'baseline', repeat: 1, resultId: input.result.arms[0].resultId, verdict: { status: 'pass', score: 1 }, evaluators: [], resources: {} },
              { name: 'pw-1', group: 'pw', repeat: 1, resultId: input.result.arms[1].resultId, verdict: { status: 'pass', score: 1 }, evaluators: [], resources: {} }
            ],
            comparisons: [
              {
                name: 'pw-1',
                singleVerdict: { status: 'pass', score: 1 },
                pairwiseVerdict: { status: 'fail', score: 0 },
                admissionVerdict: { status: 'fail', score: 0 },
                pairwise: [{ id: 'ab-judge', type: 'external', required: true, verdict: { status: 'fail', score: 0 } }]
              }
            ]
          }
        }
        return tools.runEvalJson(input)
      }
    }
    successes = [1, 1]
    runEvalStep(archiveDir, { candidateId: 'pw', repeats: 1 }, { tools: pwTools })
    const mat = queryLedger(archiveDir, { view: 'tasks_matrix', candidateIds: ['pw'] })
    assert.equal(mat.cells[0].passRate, 0)
    assert.equal(mat.cells[0].singlePassRate, 1)
    assert.equal(mat.cells[0].pairwiseRejectedRuns, 1)

    // CLI scope flag works cleanly.
    const cliOnlyContemp = runCli(['diff-candidates', '--archive', archiveDir, '--candidate-a', 'seed', '--candidate-b', 'pw', '--scope', 'contemporaneous'])
    assert.equal(cliOnlyContemp.status, 0, cliOnlyContemp.stderr)
    const cliJson = JSON.parse(cliOnlyContemp.stdout)
    assert.equal(cliJson.historicalPooled, undefined)
    assert.equal(cliJson.contemporaneousPaired.perTask[0].passRateDelta, -1)
    assert.equal(cliJson.contemporaneousPaired.perTask[0].singlePassRateDelta, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Batch 2: Mode A/B validation quota parity, quotaScope distinction, and requireProjectScope fail-closed', () => {
  const dir = makeTempDir('dsh-orch-b2-quota-')
  try {
    const spec = join(dir, 'eval.yaml')
    writeFileSync(spec, 'version: 1\nevaluators:\n  - id: ok\n    type: metric\n    field: finalText\n    equals: OK\n', 'utf8')
    const valSpec = join(dir, 'val.yaml')
    writeFileSync(valSpec, 'version: 1\nevaluators:\n  - id: ok\n    type: metric\n    field: finalText\n    equals: OK\n', 'utf8')
    const evalCli = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'eval', 'cli.mjs')
    let valReplayCalls = 0
    let seq = 0
    const makeTools = () => ({
      runReplayJson: req => {
        if (req.id === 'sv') valReplayCalls += 1
        const arms = req.variants.map(v => {
          const usage = { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 }
          return {
            name: `${v.name}-1`,
            group: v.name,
            repeat: 1,
            id: `arm-${++seq}`,
            resultId: `res-${seq}`,
            model: 'm',
            status: 'completed',
            finalText: 'OK',
            steps: 1,
            usage,
            tree: { steps: 1, usage },
            subagents: { count: 0, accountingComplete: true }
          }
        })
        return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, repeats: 1, arms }
      },
      runEvalJson: input => {
        const res = spawnSync(process.execPath, [evalCli, '--json'], { input: JSON.stringify(input), encoding: 'utf8' })
        if (res.status !== 0) throw new Error(res.stdout + res.stderr)
        return JSON.parse(res.stdout)
      }
    })

    // 1. maxValidationCalls: 0 in Mode A -> 0 validation replay calls, status='inconclusive', validation.status='quota_exceeded'
    const modeAReg = join(dir, 'mode-a-quota.json')
    const cfgA = loadCampaignConfig({
      version: 1,
      campaign: 'mode-a-q0',
      seedVariant: { system: 'seed', model: 'm' },
      tasks: [{ id: 's1', sessionId: 'ss', turn: 1, spec }],
      validation: { tasks: [{ id: 'v1', sessionId: 'sv', turn: 1, spec: valSpec }], repeats: 1 },
      candidates: [{ name: 'c1', variant: { system: 'cand1' } }],
      budget: { maxCandidates: 5, maxReplayCalls: 10, maxValidationCalls: 0 }
    })
    valReplayCalls = 0
    const resA = runCampaign(cfgA, { archiveDir: join(dir, 'arch-a'), tools: makeTools(), quotaRegistryPath: modeAReg })
    assert.equal(valReplayCalls, 0)
    const c1A = resA.candidates.find(c => c.id === 'c1')
    assert.equal(c1A.status, 'inconclusive')
    assert.equal(c1A.stage, 'validation')
    assert.equal(c1A.validation.status, 'quota_exceeded')
    assert.equal(c1A.validation.quotaScope, 'campaign_local')
    assert.equal(c1A.validation.crossCampaignProtected, false)
    assert.equal(c1A.validation.maxCalls, 0)
    assert.equal(c1A.validation.usedCalls, 0)
    assert.equal(c1A.validation.remainingCalls, 0)

    // 2. maxValidationCalls: 0 in Mode B -> VALIDATION_QUOTA_EXCEEDED and 0 validation replay calls
    const modeBReg = join(dir, 'mode-b-quota.json')
    const cfgB = loadCampaignConfig({
      version: 1,
      campaign: 'mode-b-q0',
      autonomous: true,
      seedVariant: { system: 'seed', model: 'm' },
      tasks: [{ id: 's1', sessionId: 'ss', turn: 1, spec }],
      validation: { tasks: [{ id: 'v1', sessionId: 'sv', turn: 1, spec: valSpec }], repeats: 1 },
      budget: { maxCandidates: 5, maxReplayCalls: 10, maxValidationCalls: 0 },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: modeBReg }
    })
    const archB = join(dir, 'arch-b')
    initLedger(cfgB, { archiveDir: archB, workspaceMode: 'ephemeral' })
    registerCandidate(archB, { name: 'c1', variant: { system: 'cand1' } })
    valReplayCalls = 0
    assert.throws(
      () => runEvalStep(archB, { candidateId: 'c1', split: 'validation', repeats: 1 }, { tools: makeTools() }),
      err => err?.code === 'VALIDATION_QUOTA_EXCEEDED'
    )
    assert.equal(valReplayCalls, 0)

    // 3. requireProjectScope: true without project fails closed at config load
    assert.throws(
      () => loadCampaignConfig({
        version: 1,
        campaign: 'anon-fail',
        seedVariant: { system: 'seed', model: 'm' },
        tasks: [{ id: 's1', sessionId: 'ss', turn: 1, spec }],
        candidates: [{ name: 'c1', variant: { system: 'cand1' } }],
        validation: { tasks: [{ id: 'v1', sessionId: 'sv', turn: 1, spec: valSpec }], repeats: 1, requireProjectScope: true },
        budget: { maxCandidates: 5, maxReplayCalls: 10 }
      }),
      /requireProjectScope/i
    )

    // 4. Anonymous project campaigns alpha(0) -> beta(5) get campaign_local [0, 5]
    const scopeReg = join(dir, 'scope-quota.json')
    const initQuotaFor = (project, campaign, maxVal) => {
      const cfg = loadCampaignConfig({
        version: 1,
        ...(project !== undefined && { project }),
        campaign,
        autonomous: true,
        seedVariant: { system: 'seed', model: 'm' },
        tasks: [{ id: 's1', sessionId: 'ss', turn: 1, spec }],
        validation: { tasks: [{ id: 'v1', sessionId: 'sv', turn: 1, spec: valSpec }], repeats: 1 },
        budget: { maxCandidates: 5, maxReplayCalls: 10, maxValidationCalls: maxVal },
        sandbox: { mode: 'unsafe_local', quotaRegistryPath: scopeReg }
      })
      const aDir = join(dir, `arch-${campaign}`)
      initLedger(cfg, { archiveDir: aDir, workspaceMode: 'ephemeral' })
      return JSON.parse(readFileSync(join(aDir, 'public', 'state.json'), 'utf8')).validationQuota
    }
    const qAlpha = initQuotaFor(undefined, 'alpha', 0)
    const qBeta = initQuotaFor(undefined, 'beta', 5)
    assert.equal(qAlpha.maxCalls, 0)
    assert.equal(qBeta.maxCalls, 5)
    assert.equal(qAlpha.quotaScope, 'campaign_local')
    assert.equal(qBeta.quotaScope, 'campaign_local')
    assert.equal(qAlpha.crossCampaignProtected, false)
    assert.equal(qBeta.crossCampaignProtected, false)

    // 5. Shared project campaigns gamma(0) -> delta(5) get project_dataset [0, 0]
    const qGamma = initQuotaFor('shared-proj', 'gamma', 0)
    const qDelta = initQuotaFor('shared-proj', 'delta', 5)
    assert.equal(qGamma.maxCalls, 0)
    assert.equal(qDelta.maxCalls, 0)
    assert.equal(qGamma.quotaScope, 'project_dataset')
    assert.equal(qDelta.quotaScope, 'project_dataset')
    assert.equal(qGamma.crossCampaignProtected, true)
    assert.equal(qDelta.crossCampaignProtected, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Batch 2: Holdout enforces verification budget atomically, records append-only attempts & registry reuse, and flags legacy overage/unknown history', () => {
  const dir = makeTempDir('dsh-orch-b2-holdout-')
  try {
    const spec = join(dir, 'eval.yaml')
    writeFileSync(spec, 'version: 1\nevaluators:\n  - id: ok\n    type: metric\n    field: finalText\n    equals: OK\n', 'utf8')
    const hSpec = join(dir, 'holdout.yaml')
    writeFileSync(hSpec, 'version: 1\nevaluators:\n  - id: ok\n    type: metric\n    field: finalText\n    equals: OK\n', 'utf8')
    const holdoutObj = {
      version: 1,
      project: 'p-holdout',
      tasks: [{ id: 'h1', sessionId: 'sh1', turn: 1, spec: hSpec }],
      repeats: 1,
      admission: { mode: 'pass' }
    }
    const evalCli = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'eval', 'cli.mjs')
    let seq = 0
    let candOutcome = 'NO'
    const tools = {
      runReplayJson: req => {
        const arms = req.variants.map((v, idx) => {
          const usage = { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 }
          return {
            name: `${v.name}-1`,
            group: v.name,
            repeat: 1,
            id: `arm-${++seq}`,
            resultId: `res-${seq}`,
            model: 'm',
            status: 'completed',
            finalText: idx === 0 ? 'NO' : candOutcome,
            steps: 1,
            usage,
            tree: { steps: 1, usage },
            subagents: { count: 0, accountingComplete: true }
          }
        })
        return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, repeats: 1, arms }
      },
      runEvalJson: input => {
        const res = spawnSync(process.execPath, [evalCli, '--json'], { input: JSON.stringify(input), encoding: 'utf8' })
        if (res.status !== 0) throw new Error(res.stdout + res.stderr)
        return JSON.parse(res.stdout)
      }
    }

    // 1. Default within_total rejects Holdout pre-exec when maxReplayCalls exhausted
    const regPath = join(dir, 'holdout-reg.json')
    const archExhausted = join(dir, 'arch-exhausted')
    const cfgExhausted = loadCampaignConfig({
      version: 1,
      project: 'p-holdout',
      campaign: 'exhausted',
      autonomous: true,
      seedVariant: { system: 'seed', model: 'm' },
      tasks: [{ id: 't1', sessionId: 's1', turn: 1, spec }],
      budget: { maxCandidates: 5, maxReplayCalls: 1 },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: regPath }
    })
    initLedger(cfgExhausted, { archiveDir: archExhausted, workspaceMode: 'ephemeral' })
    registerCandidate(archExhausted, { name: 'z', variant: { system: 'z' } })
    runEvalStep(archExhausted, { candidateId: 'z', repeats: 1 }, { tools })
    assert.throws(
      () => verifyHoldout(archExhausted, holdoutObj, { candidateId: 'z', tools, quotaRegistryPath: regPath }),
      err => err?.code === 'BUDGET_INSUFFICIENT'
    )

    // 2. budget.verification.mode='additional' permits separate pool; tracks append-only attempts & registry reuse across candidates & copied archives
    const archAdd = join(dir, 'arch-additional')
    const cfgAdd = loadCampaignConfig({
      version: 1,
      project: 'p-holdout',
      campaign: 'additional',
      autonomous: true,
      seedVariant: { system: 'seed', model: 'm' },
      tasks: [{ id: 't1', sessionId: 's1', turn: 1, spec }],
      budget: {
        maxCandidates: 5,
        maxReplayCalls: 1,
        verification: { mode: 'additional', maxReplayCalls: 4 }
      },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: regPath }
    })
    initLedger(cfgAdd, { archiveDir: archAdd, workspaceMode: 'ephemeral' })
    registerCandidate(archAdd, { name: 'z', variant: { system: 'z' } })
    registerCandidate(archAdd, { name: 'w', variant: { system: 'w' } })

    candOutcome = 'NO'
    const h1 = verifyHoldout(archAdd, holdoutObj, { candidateId: 'z', tools, quotaRegistryPath: regPath })
    assert.equal(h1.attemptId, 'attempt-0001')
    assert.equal(h1.status, 'rejected')
    assert.equal(h1.verificationEligibility, 'exploratory_unscreened')
    assert.equal(h1.datasetAttemptsInRegistry, 1)
    assert.equal(h1.firstAttempt.attemptId, 'attempt-0001')
    assert.equal(h1.firstAttempt.status, 'rejected')

    candOutcome = 'OK'
    const h2 = verifyHoldout(archAdd, holdoutObj, { candidateId: 'z', tools, quotaRegistryPath: regPath, retryOfAttemptId: 'attempt-0001' })
    assert.equal(h2.attemptId, 'attempt-0002')
    assert.equal(h2.status, 'admitted')
    assert.equal(h2.verificationEligibility, 'exploratory_unscreened')
    assert.equal(h2.retryOfAttemptId, 'attempt-0001')
    assert.equal(h2.datasetAttemptsInRegistry, 2)
    assert.equal(h2.firstAttempt.attemptId, 'attempt-0001')
    assert.equal(h2.firstAttempt.status, 'rejected')

    // Candidate switch increments registry counter cleanly
    const h3 = verifyHoldout(archAdd, holdoutObj, { candidateId: 'w', tools, quotaRegistryPath: regPath })
    assert.equal(h3.datasetAttemptsInRegistry, 3)

    // Public state MUST NOT expose holdout verdicts, attempts, or verification budget
    const publicState = JSON.parse(readFileSync(join(archAdd, 'public', 'state.json'), 'utf8'))
    assert.equal(publicState.holdout, undefined)
    assert.equal(publicState.holdoutHistory, undefined)
    assert.equal(publicState.budget?.verification, undefined)

    // Copied archive still sees registry attempts = 4
    const archCopy = join(dir, 'arch-copy')
    cpSync(archAdd, archCopy, { recursive: true })
    const h4 = verifyHoldout(archCopy, holdoutObj, { candidateId: 'w', tools, quotaRegistryPath: regPath })
    assert.equal(h4.datasetAttemptsInRegistry, 4)

    // 3. Legacy archive with settled=6 > cap=4 reports overage.replayCalls === 2, exceeded: true
    const legacyLedgerPath = join(archExhausted, 'vault', 'ledger.json')
    const legacyLedger = JSON.parse(readFileSync(legacyLedgerPath, 'utf8'))
    legacyLedger.budget.caps.maxReplayCalls = 4
    legacyLedger.budget.settled.replayCalls = 6
    writeFileSync(legacyLedgerPath, JSON.stringify(legacyLedger, null, 2), 'utf8')
    const statusOut = runCli(['status', '--archive', archExhausted])
    assert.equal(statusOut.status, 0, statusOut.stderr)
    const statusJson = JSON.parse(statusOut.stdout)
    assert.equal(statusJson.budget.overage.replayCalls, 2)
    assert.equal(statusJson.budget.overage.exceeded, true)

    // 4. Legacy archive without holdoutHistory flags firstAttempt.unknownLegacyArchive === true
    const archLegacyHist = join(dir, 'arch-legacy-hist')
    const cfgLegacy = loadCampaignConfig({
      version: 1,
      project: 'p-holdout',
      campaign: 'legacy-hist',
      autonomous: true,
      seedVariant: { system: 'seed', model: 'm' },
      tasks: [{ id: 't1', sessionId: 's1', turn: 1, spec }],
      budget: {
        maxCandidates: 5,
        maxReplayCalls: 10,
        verification: { mode: 'additional', maxReplayCalls: 2 }
      },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: join(dir, 'legacy-reg.json') }
    })
    initLedger(cfgLegacy, { archiveDir: archLegacyHist, workspaceMode: 'ephemeral' })
    registerCandidate(archLegacyHist, { name: 'u', variant: { system: 'u' } })
    const lPath = join(archLegacyHist, 'vault', 'ledger.json')
    const lJson = JSON.parse(readFileSync(lPath, 'utf8'))
    delete lJson.holdoutHistory
    lJson.holdout = { status: 'rejected', candidateId: 'u' }
    writeFileSync(lPath, JSON.stringify(lJson, null, 2), 'utf8')
    const hLegacy = verifyHoldout(archLegacyHist, holdoutObj, { candidateId: 'u', tools, quotaRegistryPath: join(dir, 'legacy-reg.json') })
    assert.equal(hLegacy.firstAttempt.unknownLegacyArchive, true)
    assert.equal(hLegacy.verificationEligibility, 'unknown_prior_history')

    // 5. Mode A verifyHoldout enforces maxReplayCalls pre-exec and tracks attempts/index.json in additional mode
    const modeAReg = join(dir, 'mode-a-h-reg.json')
    const cfgModeA = loadCampaignConfig({
      version: 1,
      project: 'p-holdout',
      campaign: 'mode-a-h',
      seedVariant: { system: 'seed', model: 'm' },
      tasks: [{ id: 't1', sessionId: 's1', turn: 1, spec }],
      candidates: [{ name: 'c1', variant: { system: 'c1' } }],
      budget: { maxCandidates: 5, maxReplayCalls: 1 }
    })
    candOutcome = 'OK'
    const archModeA = join(dir, 'arch-mode-a-h')
    runCampaign(cfgModeA, { archiveDir: archModeA, tools, quotaRegistryPath: modeAReg })
    assert.throws(
      () => verifyHoldout(archModeA, holdoutObj, { candidateId: 'c1', tools, quotaRegistryPath: modeAReg }),
      err => err?.code === 'BUDGET_INSUFFICIENT'
    )

    const archModeAPass = join(dir, 'arch-mode-a-pass')
    const cfgModeAPass = loadCampaignConfig({
      version: 1,
      project: 'p-holdout',
      campaign: 'mode-a-pass',
      seedVariant: { system: 'seed', model: 'm' },
      tasks: [{ id: 't1', sessionId: 's1', turn: 1, spec }],
      candidates: [{ name: 'c1', variant: { system: 'c1' } }],
      budget: { maxCandidates: 5, maxReplayCalls: 1, verification: { mode: 'additional', maxReplayCalls: 2 } }
    })
    candOutcome = 'OK'
    runCampaign(cfgModeAPass, { archiveDir: archModeAPass, tools, quotaRegistryPath: modeAReg })
    const mA1 = verifyHoldout(archModeAPass, holdoutObj, { candidateId: 'c1', tools, quotaRegistryPath: modeAReg })
    const mA2 = verifyHoldout(archModeAPass, holdoutObj, { candidateId: 'c1', tools, quotaRegistryPath: modeAReg })
    assert.equal(mA1.attemptId, 'attempt-0001')
    assert.equal(mA2.attemptId, 'attempt-0002')
    assert.equal(mA2.firstAttempt.attemptId, 'attempt-0001')
    assert.equal(existsSync(join(archModeAPass, 'holdout', 'attempts', 'index.json')), true)
    assert.throws(
      () => verifyHoldout(archModeAPass, holdoutObj, { candidateId: 'c1', tools, quotaRegistryPath: modeAReg }),
      err => err?.code === 'BUDGET_INSUFFICIENT'
    )

    // 6. Search-evaluated candidate on fresh dataset transitions unregistered_first_check -> exploratory_reuse
    const freshHReg = join(dir, 'fresh-h-reg.json')
    const archTrans = join(dir, 'arch-trans')
    const cfgTrans = loadCampaignConfig({
      version: 1,
      project: 'p-holdout',
      campaign: 'trans',
      autonomous: true,
      seedVariant: { system: 'seed', model: 'm' },
      tasks: [{ id: 't1', sessionId: 's1', turn: 1, spec }],
      budget: { maxCandidates: 5, maxReplayCalls: 10, verification: { mode: 'additional', maxReplayCalls: 4 } },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: freshHReg }
    })
    initLedger(cfgTrans, { archiveDir: archTrans, workspaceMode: 'ephemeral' })
    registerCandidate(archTrans, { name: 's_ok', variant: { system: 's_ok' } })
    runEvalStep(archTrans, { candidateId: 's_ok', repeats: 1 }, { tools })
    const t1 = verifyHoldout(archTrans, holdoutObj, { candidateId: 's_ok', tools, quotaRegistryPath: freshHReg })
    const t2 = verifyHoldout(archTrans, holdoutObj, { candidateId: 's_ok', tools, quotaRegistryPath: freshHReg })
    assert.equal(t1.verificationEligibility, 'unregistered_first_check')
    assert.equal(t2.verificationEligibility, 'exploratory_reuse')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Batch 3: evalVerdict and admissionDecision stay separate across Search, sanitized Validation, and Holdout', () => {
  const dir = makeTempDir('dsh-orch-b3-verdict-')
  try {
    const spec = join(dir, 'eval.yaml')
    writeFileSync(spec, 'version: 1\nevaluators:\n  - id: ok\n    type: metric\n    field: finalText\n    equals: OK\n', 'utf8')
    const valSpec = join(dir, 'val.yaml')
    writeFileSync(valSpec, 'version: 1\nevaluators:\n  - id: ok\n    type: metric\n    field: finalText\n    equals: OK\n', 'utf8')
    const hSpec = join(dir, 'holdout.yaml')
    writeFileSync(hSpec, 'version: 1\nevaluators:\n  - id: ok\n    type: metric\n    field: finalText\n    equals: OK\n', 'utf8')
    const aggFailCfg = join(dir, 'agg-fail.yaml')
    writeFileSync(aggFailCfg, [
      'version: 1',
      'reliability_gates:',
      '  - id: floor',
      '    unit: task_rule',
      '    min_wilson_low: 0.99',
      '    required: true'
    ].join('\n'), 'utf8')
    const aggIncCfg = join(dir, 'agg-inc.yaml')
    writeFileSync(aggIncCfg, [
      'version: 1',
      'reliability_gates:',
      '  - id: need_more',
      '    unit: task_mean',
      '    min_tasks: 5',
      '    min_pass_rate: 0.8',
      '    required: true'
    ].join('\n'), 'utf8')

    const evalCli = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'eval', 'cli.mjs')
    let seq = 0
    const tools = {
      runReplayJson: req => {
        const arms = req.variants.map(v => {
          const usage = { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 }
          return {
            name: `${v.name}-1`,
            group: v.name,
            repeat: 1,
            id: `arm-${++seq}`,
            resultId: `res-${seq}`,
            model: 'm',
            status: 'completed',
            finalText: 'OK',
            steps: 1,
            usage,
            tree: { steps: 1, usage },
            subagents: { count: 0, accountingComplete: true }
          }
        })
        return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, repeats: 1, arms }
      },
      runEvalJson: input => {
        const res = spawnSync(process.execPath, [evalCli, '--json'], { input: JSON.stringify(input), encoding: 'utf8' })
        if (res.status !== 0) throw new Error(res.stdout + res.stderr)
        return JSON.parse(res.stdout)
      }
    }

    // 1. requireAggregatePass: false + required Eval gate fail -> admitted with explicit nonBlockingEvalFailure across Search, Validation (no explain leak!), and Holdout
    const reg1 = join(dir, 'reg1.json')
    const arch1 = join(dir, 'arch1')
    const cfg1 = loadCampaignConfig({
      version: 1,
      project: 'p-b3',
      campaign: 'b3-nonblock',
      autonomous: true,
      seedVariant: { system: 'seed', model: 'm' },
      tasks: [{ id: 's1', sessionId: 'ss1', turn: 1, spec }],
      aggregateConfig: aggFailCfg,
      admission: { mode: 'improve_or_maintain', requireAggregatePass: false },
      validation: {
        tasks: [{ id: 'SECRET_VAL_TASK_999', sessionId: 'sv1', turn: 1, spec: valSpec }],
        repeats: 1,
        aggregateConfig: aggFailCfg,
        admission: { mode: 'improve_or_maintain', requireAggregatePass: false }
      },
      budget: { maxCandidates: 5, maxReplayCalls: 10, maxValidationCalls: 2, verification: { mode: 'additional', maxReplayCalls: 2 } },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: reg1 }
    })
    initLedger(cfg1, { archiveDir: arch1, workspaceMode: 'ephemeral' })
    registerCandidate(arch1, { name: 'c1', variant: { system: 'c1' } })

    const sStep = runEvalStep(arch1, { candidateId: 'c1', repeats: 1 }, { tools })
    assert.equal(sStep.experiment.status, 'admitted')
    assert.equal(sStep.experiment.evalVerdict.status, 'fail')
    assert.deepEqual(sStep.experiment.evalVerdict.failedRequiredGates, ['floor'])
    assert.equal(sStep.experiment.admissionDecision.aggregateGateEnforced, false)
    assert.equal(sStep.experiment.admissionDecision.nonBlockingEvalFailure, true)
    assert.deepEqual(sStep.experiment.admissionDecision.bypassedEvalGates, ['floor'])

    const vStep = runEvalStep(arch1, { candidateId: 'c1', split: 'validation', repeats: 1 }, { tools })
    assert.equal(vStep.experiment.status, 'admitted')
    assert.equal(vStep.experiment.evalVerdict.status, 'fail')
    assert.equal(vStep.experiment.evalVerdict.explain, undefined)
    assert.deepEqual(vStep.experiment.evalVerdict.failedRequiredGates, ['floor'])
    assert.equal(vStep.experiment.admissionDecision.nonBlockingEvalFailure, true)
    const pubStateStr = readFileSync(join(arch1, 'public', 'state.json'), 'utf8')
    assert.equal(pubStateStr.includes('SECRET_VAL_TASK_999'), false)
    const vaultValExp = JSON.parse(readFileSync(join(arch1, 'vault', 'experiments', vStep.experiment.id, 'experiment.json'), 'utf8'))
    assert.equal(typeof vaultValExp.evalVerdict.explain, 'string')

    const hRes = verifyHoldout(arch1, {
      version: 1,
      project: 'p-b3',
      tasks: [{ id: 'h1', sessionId: 'sh1', turn: 1, spec: hSpec }],
      repeats: 1,
      aggregateConfig: aggFailCfg,
      admission: { mode: 'improve_or_maintain', requireAggregatePass: false }
    }, { candidateId: 'c1', tools, quotaRegistryPath: reg1 })
    assert.equal(hRes.status, 'admitted')
    assert.equal(hRes.evalVerdict.status, 'fail')
    assert.equal(hRes.admissionDecision.nonBlockingEvalFailure, true)
    const summaryMd = readFileSync(join(arch1, 'summary.md'), 'utf8')
    assert.match(summaryMd, /Admission note:.*requireAggregatePass.*floor/i)

    // 2. requireAggregatePass: true + required Eval gate fail -> rejected
    const arch2 = join(dir, 'arch2')
    const cfg2 = loadCampaignConfig({
      version: 1,
      project: 'p-b3',
      campaign: 'b3-strict-fail',
      autonomous: true,
      seedVariant: { system: 'seed', model: 'm' },
      tasks: [{ id: 's1', sessionId: 'ss1', turn: 1, spec }],
      aggregateConfig: aggFailCfg,
      admission: { mode: 'improve_or_maintain', requireAggregatePass: true },
      budget: { maxCandidates: 5, maxReplayCalls: 10 },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: join(dir, 'reg2.json') }
    })
    initLedger(cfg2, { archiveDir: arch2, workspaceMode: 'ephemeral' })
    registerCandidate(arch2, { name: 'c1', variant: { system: 'c1' } })
    const sFail = runEvalStep(arch2, { candidateId: 'c1', repeats: 1 }, { tools })
    assert.equal(sFail.experiment.status, 'rejected')
    assert.equal(sFail.experiment.evalVerdict.status, 'fail')
    assert.equal(sFail.experiment.admissionDecision.aggregateGateEnforced, true)
    assert.equal(sFail.experiment.admissionDecision.nonBlockingEvalFailure, false)

    // 3. requireAggregatePass: true + required Eval gate inconclusive -> inconclusive (never admitted)
    const arch3 = join(dir, 'arch3')
    const cfg3 = loadCampaignConfig({
      version: 1,
      project: 'p-b3',
      campaign: 'b3-strict-inc',
      autonomous: true,
      seedVariant: { system: 'seed', model: 'm' },
      tasks: [{ id: 's1', sessionId: 'ss1', turn: 1, spec }],
      aggregateConfig: aggIncCfg,
      admission: { mode: 'improve_or_maintain', requireAggregatePass: true },
      budget: { maxCandidates: 5, maxReplayCalls: 10 },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: join(dir, 'reg3.json') }
    })
    initLedger(cfg3, { archiveDir: arch3, workspaceMode: 'ephemeral' })
    registerCandidate(arch3, { name: 'c1', variant: { system: 'c1' } })
    const sInc = runEvalStep(arch3, { candidateId: 'c1', repeats: 1 }, { tools })
    assert.equal(sInc.experiment.status, 'inconclusive')
    assert.equal(sInc.experiment.evalVerdict.status, 'inconclusive')
    assert.deepEqual(sInc.experiment.evalVerdict.inconclusiveRequiredGates, ['need_more'])
    assert.equal(sInc.experiment.admissionDecision.status, 'inconclusive')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('regression (review): resetValidationQuota clears stale legacyQuotaKey, mode=additional isolates cost.buckets, and planned Holdout enforces plan conformance', async () => {
  const { createHash } = await import('node:crypto')
  const {
    classifyHoldoutEligibility,
    computeValidationDatasetHash,
    consumeOneValidationCall,
    loadOrInitValidationQuota
  } = await import('./quota.mjs')

  const dir = mkdtempSync(join(tmpdir(), 'dsh-orch-review-reg-'))
  try {
    // 1. Stale legacyQuotaKey must be deleted when resetValidationQuota is true
    const regPath = join(dir, 'reg.json')
    const valTasks = [{ id: 'v1', sessionId: 'vs1', turn: 1, spec: join(dir, 'spec.yaml') }]
    const spec = join(dir, 'spec.yaml')
    writeFileSync(spec, 'version: 1\nevaluators:\n  - id: ok\n    type: metric\n    required: true\n    field: finalText\n    equals: OK\n', 'utf8')
    const valCfg = { tasks: valTasks }
    const valHash = computeValidationDatasetHash(valCfg)
    const legacyKey = createHash('sha256').update(`p-reset:${valHash}`).digest('hex')
    writeFileSync(regPath, JSON.stringify({
      schemaVersion: 1,
      quotas: {
        [legacyKey]: { quotaKey: legacyKey, projectKey: 'p-reset', validationDatasetHash: valHash, maxCalls: 5, usedCalls: 5, updatedAt: new Date().toISOString() }
      },
      holdoutDatasets: {}
    }, null, 2), 'utf8')
    const qAfterReset = loadOrInitValidationQuota({
      quotaRegistryPath: regPath,
      project: 'p-reset',
      validationCfg: valCfg,
      configuredMaxCalls: 5,
      resetValidationQuota: true
    })
    assert.equal(qAfterReset.usedCalls, 0)
    const consumed = consumeOneValidationCall(qAfterReset)
    assert.equal(consumed.usedCalls, 1)
    assert.equal(consumed.remainingCalls, 4)

    // 2. budget.verification.mode='additional' must NOT pollute Search cost.buckets, budget.overage, or public/state.json
    const arch = join(dir, 'arch-add-iso')
    const holdoutObj = {
      version: 1,
      project: 'p-add-iso',
      tasks: [{ id: 'h1', sessionId: 'hs1', turn: 1, spec }],
      repeats: 1,
      admission: { mode: 'pass', requireAggregatePass: true }
    }
    const cfg = loadCampaignConfig({
      version: 1,
      project: 'p-add-iso',
      campaign: 'add-iso',
      autonomous: true,
      seedVariant: { system: 'seed', model: 'm' },
      tasks: [{ id: 's1', sessionId: 'ss1', turn: 1, spec }],
      pricing: { m: { input_miss: 1000, output: 1000 } },
      budget: {
        maxCandidates: 5,
        maxReplayCalls: 4,
        maxCostUsd: 0.05,
        verification: { mode: 'additional', maxReplayCalls: 4, maxCostUsd: 5.0 }
      },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: regPath }
    })
    initLedger(cfg, { archiveDir: arch, workspaceMode: 'ephemeral' })
    registerCandidate(arch, { name: 'c1', variant: { system: 'c1' } })
    const evalCli = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'eval', 'cli.mjs')
    let seq = 0
    const tools = {
      runReplayJson: req => {
        const arms = req.variants.map(v => {
          const usage = { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 100, reasoningTokens: 0 }
          return {
            name: `${v.name}-1`,
            group: v.name,
            repeat: 1,
            id: `arm-${++seq}`,
            resultId: `res-${seq}`,
            model: 'm',
            status: 'completed',
            finalText: 'OK',
            steps: 1,
            usage,
            tree: { steps: 1, usage },
            subagents: { count: 0, accountingComplete: true }
          }
        })
        return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, repeats: 1, arms }
      },
      runEvalJson: input => {
        const res = spawnSync(process.execPath, [evalCli, '--json'], { input: JSON.stringify(input), encoding: 'utf8' })
        if (res.status !== 0) throw new Error(res.stdout + res.stderr)
        return JSON.parse(res.stdout)
      }
    }
    verifyHoldout(arch, holdoutObj, { candidateId: 'c1', tools, quotaRegistryPath: regPath })
    const pub = JSON.parse(readFileSync(join(arch, 'public', 'state.json'), 'utf8'))
    assert.equal(pub.cost.buckets.baseline.replayArms, 0)
    assert.equal(pub.cost.buckets.subjectCandidate.replayArms, 0)
    assert.equal(pub.cost.totals.observedFloorUsd, 0)
    assert.equal(pub.budget.overage.exceeded, false)
    assert.equal(pub.budget.overage.costUsd, 0)
    const ledger = JSON.parse(readFileSync(join(arch, 'vault', 'ledger.json'), 'utf8'))
    assert.equal(ledger.verificationBudget.settled.attempts, 1)
    assert.equal(ledger.verificationBudget.settled.arms, 2)
    assert.ok(ledger.verificationBudget.settled.costUsd > 0.35, `expected Holdout cost > 0.35, got ${ledger.verificationBudget.settled.costUsd}`)

    // 3. classifyHoldoutEligibility must enforce verificationPlan target/repeat/admission checks on planned checks
    const plan = {
      holdoutDatasetHash: 'sha256:hd1',
      targetRule: 'explicit_candidate',
      candidateId: 'planned-cand',
      repeats: 3,
      maxPlannedChecks: 2,
      requireSearchAdmitted: true
    }
    const baseArgs = {
      verificationPlan: plan,
      holdoutDatasetHash: 'sha256:hd1',
      priorArchiveAttempts: 1,
      priorRegistryAttempts: 1,
      hasProjectScope: true
    }
    const badRepeats = classifyHoldoutEligibility({
      ...baseArgs,
      holdoutRepeats: 1,
      candidateId: 'planned-cand',
      candidateEligibility: { searchEvaluated: true, canonicalSearchAdmitted: true }
    })
    assert.equal(badRepeats.classification, 'exploratory_reuse')

    const badTarget = classifyHoldoutEligibility({
      ...baseArgs,
      holdoutRepeats: 3,
      candidateId: 'wrong-cand',
      candidateEligibility: { searchEvaluated: true, canonicalSearchAdmitted: true }
    })
    assert.equal(badTarget.classification, 'exploratory_reuse')

    const badAdmission = classifyHoldoutEligibility({
      ...baseArgs,
      holdoutRepeats: 3,
      candidateId: 'planned-cand',
      candidateEligibility: { searchEvaluated: true, canonicalSearchAdmitted: false }
    })
    assert.equal(badAdmission.classification, 'exploratory_unscreened')

    const validPlanned = classifyHoldoutEligibility({
      ...baseArgs,
      holdoutRepeats: 3,
      candidateId: 'planned-cand',
      candidateEligibility: { searchEvaluated: true, canonicalSearchAdmitted: true }
    })
    assert.equal(validPlanned.classification, 'pre_registered_planned_check')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Increment B (orchestrator): orderPolicy preserves legacy hashes when omitted, updates baseContextHash for balanced_block, forwards orderSeed, and sanitizes validation scheduling', () => {
  const dir = makeTempDir('dsh-orch-inc-b-')
  try {
    const spec = join(dir, 'spec.yaml')
    writeFileSync(spec, 'version: 1\nevaluators:\n  - id: ok\n    type: metric\n    required: true\n    field: finalText\n    equals: OK\n', 'utf8')
    const baseCfgObj = {
      version: 1,
      campaign: 'inc-b',
      autonomous: true,
      seedVariant: { system: 'seed', model: 'm' },
      tasks: [{ id: 's1', sessionId: 'ss1', turn: 1, spec }],
      validation: { tasks: [{ id: 'v-secret-1', sessionId: 'vs1', turn: 1, spec }], repeats: 2 },
      repeats: 2,
      budget: { maxCandidates: 5, maxReplayCalls: 10, maxValidationCalls: 2 },
      sandbox: { mode: 'unsafe_local' }
    }
    const cfgLegacy = loadCampaignConfig(baseCfgObj)
    const cfgBalanced = loadCampaignConfig({ ...baseCfgObj, orderPolicy: 'balanced_block', orderSeed: 'my-seed' })
    assert.equal(cfgLegacy.configHash, cfgBalanced.configHash)
    assert.equal('orderPolicy' in cfgLegacy.config, false)

    const archLegacy = join(dir, 'arch-legacy')
    const archBal = join(dir, 'arch-bal')
    const initLegacy = initLedger(cfgLegacy, { archiveDir: archLegacy, workspaceMode: 'ephemeral' })
    const initBal = initLedger(cfgBalanced, { archiveDir: archBal, workspaceMode: 'ephemeral' })
    assert.notEqual(initLegacy.state.canonicalSearchContextHash, initBal.state.canonicalSearchContextHash)

    registerCandidate(archBal, { name: 'c1', variant: { system: 'c1' } })
    const evalCli = resolve(here, '..', 'eval', 'cli.mjs')
    const seenReqs = []
    let seq = 0
    const tools = {
      runReplayJson: req => {
        seenReqs.push(req)
        const arms = req.variants.map(v => ({
          name: `${v.name}-1`, group: v.name, repeat: 1, id: `a-${++seq}`, resultId: `r-${seq}`,
          model: 'm', status: 'completed', finalText: 'OK', steps: 1,
          usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, reasoningTokens: 0 },
          tree: { steps: 1, usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, reasoningTokens: 0 } },
          subagents: { count: 0, accountingComplete: true }
        }))
        return {
          schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, repeats: req.repeats,
          scheduling: { orderPolicy: req.orderPolicy, orderSeed: req.orderSeed, baselineGroup: 'baseline', plannedOrder: ['baseline', 'c1'], actualOrder: ['c1', 'baseline'], positionCounts: {}, blockBalanceComplete: true },
          arms
        }
      },
      runEvalJson: input => {
        const res = spawnSync(process.execPath, [evalCli, '--json'], { input: JSON.stringify(input), encoding: 'utf8' })
        if (res.status !== 0) throw new Error(res.stdout + res.stderr)
        return JSON.parse(res.stdout)
      }
    }

    const searchOut = runEvalStep(archBal, { candidateId: 'c1', split: 'search' }, { tools })
    assert.equal(seenReqs[0].orderPolicy, 'balanced_block')
    assert.equal(seenReqs[0].orderSeed, 'my-seed:s1')
    assert.equal(searchOut.experiment.scheduling.s1.orderPolicy, 'balanced_block')

    const valOut = runEvalStep(archBal, { candidateId: 'c1', split: 'validation' }, { tools })
    assert.equal(seenReqs[1].orderPolicy, 'balanced_block')
    assert.equal(seenReqs[1].orderSeed, 'my-seed:v-secret-1')
    assert.equal('scheduling' in valOut.experiment, false)
    const pubVal = readFileSync(join(archBal, 'public', 'experiments', valOut.experiment.id, 'experiment.json'), 'utf8')
    assert.equal(pubVal.includes('v-secret-1'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Increment A (A1-A5): crash recovery, conservative hold, accept_unknown accounting taint, idempotent receipt replay, projection rebuild, live owner guard, and RPC boundary', () => {
  const dir = makeTempDir('dsh-orch-inc-a-')
  try {
    const spec = join(dir, 'spec.yaml')
    writeFileSync(spec, 'version: 1\nevaluators:\n  - id: ok\n    type: metric\n    required: true\n    field: finalText\n    equals: OK\n', 'utf8')
    const cfg = loadCampaignConfig({
      version: 1,
      campaign: 'inc-a',
      autonomous: true,
      seedVariant: { system: 'seed', model: 'm' },
      tasks: [{ id: 't1', sessionId: 's1', turn: 1, spec }],
      validation: { tasks: [{ id: 'v-hidden', sessionId: 'vs1', turn: 1, spec }], repeats: 1 },
      pricing: { m: { input_miss: 1000, output: 1000 } },
      budget: { maxCandidates: 5, maxReplayCalls: 1, maxValidationCalls: 2 },
      sandbox: { mode: 'unsafe_local' }
    })

    // A1: dead reserved reservation auto-releases on resume, validation quota is NOT refunded
    const arch1 = join(dir, 'arch-a1')
    initLedger(cfg, { archiveDir: arch1, workspaceMode: 'ephemeral' })
    const l1Path = join(arch1, 'vault', 'ledger.json')
    const l1 = JSON.parse(readFileSync(l1Path, 'utf8'))
    l1.validationQuota.usedCalls = 1
    l1.validationQuota.remainingCalls = 1
    l1.budget.activeReservations.push({
      id: 'res-dead-reserved', attemptId: 'exp-0001', experimentId: 'exp-0001', kind: 'eval_step',
      dispatchState: 'reserved', ownerPid: 999999, candidateId: 'c1', split: 'validation',
      replayCalls: 1, arms: 2, tokens: 0, usd: 0, createdAt: new Date().toISOString()
    })
    writeFileSync(l1Path, JSON.stringify(l1, null, 2), 'utf8')
    const res1 = initLedger(cfg, { archiveDir: arch1, resume: true })
    assert.equal(res1.state.budget.reserved.activeCount, 0)
    assert.equal(res1.state.budget.remaining.replayCalls, 1)
    assert.equal(res1.state.validationQuota.usedCalls, 1)
    assert.equal(res1.reconciliation.actions[0].action, 'released_unstarted')

    // A2: dead dispatched reservation holds budget as pending_reconciliation until accept_unknown
    const arch2 = join(dir, 'arch-a2')
    initLedger(cfg, { archiveDir: arch2, workspaceMode: 'ephemeral' })
    const l2Path = join(arch2, 'vault', 'ledger.json')
    const l2 = JSON.parse(readFileSync(l2Path, 'utf8'))
    l2.budget.activeReservations.push({
      id: 'res-dead-disp', attemptId: 'exp-0002', experimentId: 'exp-0002', kind: 'eval_step',
      dispatchState: 'dispatched', ownerPid: 999999, candidateId: 'c1', split: 'search',
      replayCalls: 1, arms: 2, tokens: 100, usd: 0.1, createdAt: new Date().toISOString()
    })
    writeFileSync(l2Path, JSON.stringify(l2, null, 2), 'utf8')
    const res2 = initLedger(cfg, { archiveDir: arch2, resume: true })
    assert.equal(res2.state.budget.remaining.replayCalls, 0)
    assert.equal(res2.state.budget.reserved.pendingReconciliationCount, 1)
    const rec2 = reconcileLedger(arch2, { reservationId: 'res-dead-disp', resolution: 'accept_unknown', note: 'host audit' })
    assert.equal(rec2.actions[0].action, 'reconciled_unknown_usage')
    assert.equal(rec2.budget.remaining.replayCalls, 1)
    const l2After = JSON.parse(readFileSync(l2Path, 'utf8'))
    assert.equal(l2After.budget.tokenAccountingComplete, false)
    assert.equal(l2After.cost.accountingComplete, false)
    assert.ok(l2After.cost.untrackedSources.includes('reconciled_unknown_usage'))
    assert.ok(l2After.reconciliationHistory.some(h => h.resolution === 'accept_unknown'))
    // Must stay incomplete even after another syncLedgerViews/resume
    const res2After = initLedger(cfg, { archiveDir: arch2, resume: true })
    assert.equal(res2After.state.cost.accountingComplete, false)

    // A3: receipt_recorded replays idempotently; duplicate reconcile never double-charges
    const arch3 = join(dir, 'arch-a3')
    const cfg3 = loadCampaignConfig({ ...cfg.config, budget: { maxCandidates: 5, maxReplayCalls: 5 } })
    initLedger(cfg3, { archiveDir: arch3, workspaceMode: 'ephemeral' })
    const l3Path = join(arch3, 'vault', 'ledger.json')
    const l3 = JSON.parse(readFileSync(l3Path, 'utf8'))
    l3.budget.activeReservations.push({
      id: 'res-rcpt', attemptId: 'exp-0003', experimentId: 'exp-0003', kind: 'eval_step',
      dispatchState: 'receipt_recorded', ownerPid: 999999, candidateId: 'c1', split: 'search',
      replayCalls: 1, arms: 2, tokens: 50, usd: 0.05, createdAt: new Date().toISOString()
    })
    writeFileSync(l3Path, JSON.stringify(l3, null, 2), 'utf8')
    writeAttemptReceipt(arch3, 'exp-0003', {
      kind: 'eval_step', experimentId: 'exp-0003', candidateId: 'c1', baselineId: 'seed', split: 'search',
      actualReplayCalls: 1, actualArms: 2, actualTokens: 50, observedUsd: 0.05, completedTaskCount: 1, repeats: 1, expStatus: 'completed'
    })
    const rec3a = reconcileLedger(arch3, { resolution: 'auto' })
    assert.equal(rec3a.actions[0].action, 'replayed_receipt')
    assert.equal(rec3a.budget.settled.replayCalls, 1)
    assert.equal(rec3a.budget.settled.totalTokens, 50)
    assert.equal(rec3a.budget.settled.costUsd, 0.05)
    // Re-add dangling reservation for same attemptId and reconcile again -> deduped, no double charge!
    const l3b = JSON.parse(readFileSync(l3Path, 'utf8'))
    l3b.budget.activeReservations.push({
      id: 'res-rcpt-dup', attemptId: 'exp-0003', experimentId: 'exp-0003', kind: 'eval_step',
      dispatchState: 'receipt_recorded', ownerPid: 999999, candidateId: 'c1', split: 'search',
      replayCalls: 1, arms: 2, tokens: 50, usd: 0.05, createdAt: new Date().toISOString()
    })
    writeFileSync(l3Path, JSON.stringify(l3b, null, 2), 'utf8')
    const rec3b = reconcileLedger(arch3, { resolution: 'auto' })
    assert.equal(rec3b.actions[0].action, 'deduped_already_settled')
    assert.equal(rec3b.budget.settled.replayCalls, 1)
    assert.equal(rec3b.budget.settled.experiments, 1)

    // A4: rebuild missing/stale public/state.json and summary.md from vault/ledger.json without leaking validation/holdout
    rmSync(join(arch3, 'public', 'state.json'), { force: true })
    rmSync(join(arch3, 'summary.md'), { force: true })
    const rec4 = reconcileLedger(arch3, { rebuildProjections: true })
    assert.equal(rec4.projectionsRebuilt, true)
    const rebuiltPub = JSON.parse(readFileSync(join(arch3, 'public', 'state.json'), 'utf8'))
    const rebuiltVault = JSON.parse(readFileSync(l3Path, 'utf8'))
    assert.equal(rebuiltPub.sourceCommitSeq, rebuiltVault.commitSeq)
    assert.ok(existsSync(join(arch3, 'summary.md')))
    assert.equal(JSON.stringify(rebuiltPub).includes('v-hidden'), false)

    // A5: live PID reservation is skipped; RPC channel blocks reconcile; host CLI works
    const l3c = JSON.parse(readFileSync(l3Path, 'utf8'))
    l3c.budget.activeReservations.push({
      id: 'res-live', attemptId: 'exp-0009', experimentId: 'exp-0009', kind: 'eval_step',
      dispatchState: 'reserved', ownerPid: process.pid, candidateId: 'c1', split: 'search',
      replayCalls: 1, arms: 2, tokens: 0, usd: 0, createdAt: new Date().toISOString()
    })
    writeFileSync(l3Path, JSON.stringify(l3c, null, 2), 'utf8')
    const rec5 = reconcileLedger(arch3, { resolution: 'auto' })
    assert.equal(rec5.actions[0].action, 'skipped_live_owner')
    assert.equal(rec5.budget.reserved.activeCount, 1)
    assert.throws(() => filterAgentRpcRequest({ action: 'reconcile', archive: arch3 }), /Permission denied/i)
    const cliOut = invoke({ action: 'reconcile', archive: arch3, dryRun: true })
    assert.equal(cliOut.action, 'reconcile')
    assert.equal(cliOut.dryRun, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Increment D (D1-D4): four-role capabilities matrix, strict CAPABILITY_REQUIRED pre-exec rejection, evidenceBinding, and exploratory gaps disclosure', () => {
  const dir = makeTempDir('dsh-orch-inc-d-')
  try {
    const spec = join(dir, 'spec.yaml')
    writeFileSync(spec, 'version: 1\nevaluators:\n  - id: ok\n    type: metric\n    required: true\n    field: finalText\n    equals: OK\n', 'utf8')
    const regPath = join(dir, 'reg.json')

    // D2: strict requiredCapabilities fails closed with CAPABILITY_REQUIRED pre-exec (zero budget spent)
    const strictCfg = loadCampaignConfig({
      version: 1,
      campaign: 'inc-d-strict',
      autonomous: true,
      seedVariant: { system: 'seed', model: 'm' },
      tasks: [{ id: 't1', sessionId: 's1', turn: 1, spec }],
      budget: { maxCandidates: 5, maxReplayCalls: 4 },
      sandbox: { mode: 'unsafe_local', requiredCapabilities: ['network_egress_control'], quotaRegistryPath: regPath }
    })
    assert.throws(
      () => initLedger(strictCfg, { archiveDir: join(dir, 'arch-strict'), workspaceMode: 'ephemeral' }),
      err => err.code === 'CAPABILITY_REQUIRED' && Array.isArray(err.missingCapabilities) && err.missingCapabilities.length > 0
    )

    // D1 + D3 + D4: exploratory mode runs smoothly while disclosing all 4 roles, 6 domains, unverifiedGaps, and evidenceBinding
    const expCfg = loadCampaignConfig({
      version: 1,
      campaign: 'inc-d-exp',
      project: 'p-inc-d',
      autonomous: true,
      seedVariant: { system: 'seed', model: 'm' },
      tasks: [{ id: 't1', sessionId: 's1', turn: 1, spec }],
      budget: { maxCandidates: 5, maxReplayCalls: 6 },
      sandbox: { mode: 'unsafe_local', quotaRegistryPath: regPath }
    })
    const arch = join(dir, 'arch-exp')
    const initRes = initLedger(expCfg, { archiveDir: arch, workspaceMode: 'ephemeral' })
    const rc = initRes.state.roleCapabilities
    assert.deepEqual(Object.keys(rc.roles).sort(), ['candidate_sandbox', 'controller', 'evaluator', 'research_agent'])
    assert.ok(rc.unverifiedGaps.length > 0)
    assert.match(rc.digest, /^sha256:/)

    const overview = queryLedger(arch, { view: 'overview' })
    assert.equal(overview.roleCapabilities.digest, rc.digest)
    const summaryMd = readFileSync(join(arch, 'summary.md'), 'utf8')
    assert.ok(summaryMd.includes('## Runtime Capabilities & Isolation Gaps'))
    assert.ok(summaryMd.includes('network_egress_control'))

    registerCandidate(arch, { name: 'c1', variant: { system: 'c1' } })
    const evalCli = resolve(here, '..', 'eval', 'cli.mjs')
    let seq = 0
    const tools = {
      runReplayJson: req => {
        const arms = req.variants.map(v => ({
          name: `${v.name}-1`, group: v.name, repeat: 1, id: `da-${++seq}`, resultId: `dr-${seq}`,
          model: 'm', status: 'completed', finalText: 'OK', steps: 1,
          usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, reasoningTokens: 0 },
          tree: { steps: 1, usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, reasoningTokens: 0 } },
          subagents: { count: 0, accountingComplete: true }
        }))
        return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, repeats: 1, arms }
      },
      runEvalJson: input => {
        const res = spawnSync(process.execPath, [evalCli, '--json'], { input: JSON.stringify(input), encoding: 'utf8' })
        if (res.status !== 0) throw new Error(res.stdout + res.stderr)
        return JSON.parse(res.stdout)
      }
    }
    const stepOut = runEvalStep(arch, { candidateId: 'c1', split: 'search' }, { tools })
    assert.equal(stepOut.experiment.evidenceBinding.roleCapabilitiesDigest, rc.digest)
    assert.equal('holdoutDatasetHash' in stepOut.experiment.evidenceBinding, false)

    const holdoutObj = {
      version: 1,
      project: 'p-inc-d',
      tasks: [{ id: 'h1', sessionId: 'hs1', turn: 1, spec }],
      repeats: 1,
      admission: { mode: 'pass', requireAggregatePass: true }
    }
    const vRes = verifyHoldout(arch, holdoutObj, { candidateId: 'c1', tools, quotaRegistryPath: regPath })
    assert.equal(vRes.evidenceBinding.split, 'holdout')
    assert.ok(vRes.evidenceBinding.holdoutDatasetHash)
    const pubStateRaw = readFileSync(join(arch, 'public', 'state.json'), 'utf8')
    assert.equal(pubStateRaw.includes(vRes.evidenceBinding.holdoutDatasetHash), false)
    assert.equal(pubStateRaw.includes('hs1'), false)

    // Inject requiredCapabilities into ledger after init -> runEvalStep and verifyHoldout fail pre-exec with 0 extra calls
    const lPath = join(arch, 'vault', 'ledger.json')
    const lObj = JSON.parse(readFileSync(lPath, 'utf8'))
    const callsBefore = lObj.budget.settled.replayCalls
    lObj.config.sandbox.requiredCapabilities = ['network_egress_control']
    writeFileSync(lPath, JSON.stringify(lObj, null, 2), 'utf8')
    assert.throws(() => runEvalStep(arch, { candidateId: 'c1', split: 'search' }, { tools }), err => err.code === 'CAPABILITY_REQUIRED')
    assert.throws(() => verifyHoldout(arch, holdoutObj, { candidateId: 'c1', tools, quotaRegistryPath: regPath }), err => err.code === 'CAPABILITY_REQUIRED')
    const lAfter = JSON.parse(readFileSync(lPath, 'utf8'))
    assert.equal(lAfter.budget.settled.replayCalls, callsBefore)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Review fixes: container unsupported status, agent-exec sandboxMode override, receipt settlement fields, additional Holdout taint isolation, and orphan receipt prevention', async () => {
  const dir = makeTempDir('dsh-orch-rev-fix-')
  try {
    // 1. Unimplemented container backend for checkpoint_fork is unsupported (never verified)
    const containerCaps = assessRoleCapabilities({
      sandboxInfo: { backend: 'container', isolationLevel: 'container' },
      executionMode: 'checkpoint_fork',
      accountingComplete: true,
      vaultProtected: true
    })
    assert.equal(containerCaps.roles.research_agent.workspace_isolation.status, 'unsupported')
    assert.equal(containerCaps.roles.research_agent.holdout_isolation.status, 'unsupported')
    assert.equal(containerCaps.roles.candidate_sandbox.workspace_isolation.status, 'unsupported')
    assert.throws(
      () => enforceRequiredCapabilities(containerCaps, ['research_agent.holdout_isolation']),
      err => err?.code === 'CAPABILITY_REQUIRED'
    )

    const spec = join(dir, 'spec.yaml')
    writeFileSync(spec, 'version: 1\nevaluators:\n  - id: ok\n    type: metric\n    required: true\n    field: finalText\n    equals: OK\n', 'utf8')
    const cfg = loadCampaignConfig({
      version: 1,
      campaign: 'rev-fix',
      autonomous: true,
      seedVariant: { system: 'seed', model: 'm' },
      tasks: [{ id: 't1', sessionId: 's1', turn: 1, spec }],
      budget: { maxCandidates: 5, maxReplayCalls: 5, verification: { mode: 'additional', maxReplayCalls: 2 } },
      sandbox: { mode: 'unsafe_local' }
    })

    // 2. agent-exec --sandbox-mode unsafe_local override is re-assessed against requiredCapabilities
    const archExec = join(dir, 'arch-exec')
    initLedger(cfg, { archiveDir: archExec, workspaceMode: 'ephemeral' })
    const lExecPath = join(archExec, 'vault', 'ledger.json')
    const lExec = JSON.parse(readFileSync(lExecPath, 'utf8'))
    lExec.config.sandbox.requiredCapabilities = ['research_agent.holdout_isolation']
    // Simulate a persisted bwrap capability matrix so only re-assessment on override catches unsafe_local
    lExec.roleCapabilities = assessRoleCapabilities({
      sandboxInfo: { backend: 'bwrap', isolationLevel: 'bwrap_namespace' },
      executionMode: 'checkpoint_fork',
      accountingComplete: true,
      vaultProtected: true
    })
    writeFileSync(lExecPath, JSON.stringify(lExec, null, 2), 'utf8')
    await assert.rejects(
      () => invokeAsync({ action: 'agent-exec', archive: archExec, sandboxMode: 'unsafe_local', command: ['echo', 'nope'] }),
      err => err?.code === 'CAPABILITY_REQUIRED'
    )

    // 3. eval_step receipt replay uses replayArms (not calls) and resets consecutiveErrors on completed
    const archRcpt = join(dir, 'arch-rcpt')
    initLedger(cfg, { archiveDir: archRcpt, workspaceMode: 'ephemeral' })
    const lRcptPath = join(archRcpt, 'vault', 'ledger.json')
    const lRcpt = JSON.parse(readFileSync(lRcptPath, 'utf8'))
    lRcpt.budget.settled.consecutiveErrors = 3
    lRcpt.budget.activeReservations.push({
      id: 'res-eval-ok', attemptId: 'exp-0010', experimentId: 'exp-0010', kind: 'eval_step',
      dispatchState: 'receipt_recorded', ownerPid: 999999, candidateId: 'c1', split: 'search',
      replayCalls: 1, arms: 2, tokens: 40, usd: 0.04, createdAt: new Date().toISOString()
    })
    writeFileSync(lRcptPath, JSON.stringify(lRcpt, null, 2), 'utf8')
    writeAttemptReceipt(archRcpt, 'exp-0010', {
      kind: 'eval_step', experimentId: 'exp-0010', candidateId: 'c1', baselineId: 'seed', split: 'search',
      actualReplayCalls: 1, actualArms: 2, actualTokens: 40, observedUsd: 0.04, completedTaskCount: 1, repeats: 1, expStatus: 'completed'
    })
    reconcileLedger(archRcpt, { resolution: 'auto' })
    const lRcptAfter = JSON.parse(readFileSync(lRcptPath, 'utf8'))
    assert.equal(lRcptAfter.budget.settled.consecutiveErrors, 0)
    assert.equal(lRcptAfter.cost.buckets.subjectCandidate.replayArms, 2)
    assert.equal('calls' in lRcptAfter.cost.buckets.subjectCandidate, false)
    assert.equal(lRcptAfter.cost.buckets.subjectCandidate.estimatedUsd, 0.04)
    assert.equal(lRcptAfter.cost.buckets.subjectCandidate.observedFloorUsd, 0.04)

    // 4. within_total Holdout receipt replay credits subjectCandidate and finalizes quota registry
    const regPath = join(dir, 'holdout-rcpt-reg.json')
    writeFileSync(regPath, JSON.stringify({
      schemaVersion: 1,
      quotas: {},
      holdoutDatasets: {
        'proj:ds': {
          completedAttempts: 0,
          abortedAttempts: 0,
          attempts: [{ attemptId: 'attempt-0099', archiveDir: resolve(archRcpt), status: 'running', verificationEligibility: 'pending' }]
        }
      }
    }, null, 2), 'utf8')
    const lHold = JSON.parse(readFileSync(lRcptPath, 'utf8'))
    lHold.verificationBudget.activeReservations.push({
      id: 'res-hold-wt', attemptId: 'attempt-0099', kind: 'holdout', mode: 'within_total',
      dispatchState: 'receipt_recorded', ownerPid: 999999, candidateId: 'c1',
      replayCalls: 1, arms: 2, tokens: 20, usd: 0.02, createdAt: new Date().toISOString()
    })
    writeFileSync(lRcptPath, JSON.stringify(lHold, null, 2), 'utf8')
    writeAttemptReceipt(archRcpt, 'attempt-0099', {
      kind: 'holdout', attemptId: 'attempt-0099', candidateId: 'c1', verificationMode: 'within_total',
      verificationEligibility: 'pre_registered_planned_check', status: 'admitted',
      actualReplayCalls: 1, actualArms: 2, actualTokens: 20, observedUsd: 0.02,
      quotaRegistryPath: regPath, registryKey: 'proj:ds', archiveDir: archRcpt
    })
    reconcileLedger(archRcpt, { resolution: 'auto' })
    const lHoldAfter = JSON.parse(readFileSync(lRcptPath, 'utf8'))
    assert.equal(lHoldAfter.cost.buckets.subjectCandidate.replayArms, 4)
    assert.equal(lHoldAfter.cost.buckets.subjectCandidate.estimatedUsd, 0.06)
    const regAfter = JSON.parse(readFileSync(regPath, 'utf8'))
    assert.equal(regAfter.holdoutDatasets['proj:ds'].attempts[0].status, 'admitted')
    assert.equal(regAfter.holdoutDatasets['proj:ds'].completedAttempts, 1)

    // 5. accept_unknown on mode='additional' Holdout only taints verificationBudget, NOT public Search cost
    const lAdd = JSON.parse(readFileSync(lRcptPath, 'utf8'))
    const costCompleteBefore = lAdd.cost.accountingComplete
    const untrackedBefore = [...lAdd.cost.untrackedSources]
    lAdd.verificationBudget.activeReservations.push({
      id: 'res-hold-add', attemptId: 'attempt-0100', kind: 'holdout', mode: 'additional',
      dispatchState: 'dispatched', ownerPid: 999999, candidateId: 'c1',
      replayCalls: 1, arms: 2, tokens: 10, usd: 0.01, createdAt: new Date().toISOString()
    })
    writeFileSync(lRcptPath, JSON.stringify(lAdd, null, 2), 'utf8')
    reconcileLedger(archRcpt, { reservationId: 'res-hold-add', resolution: 'accept_unknown', note: 'isolated taint' })
    const lAddAfter = JSON.parse(readFileSync(lRcptPath, 'utf8'))
    assert.equal(lAddAfter.verificationBudget.accountingComplete, false)
    assert.equal(lAddAfter.budget.tokenAccountingComplete, true)
    assert.equal(lAddAfter.cost.accountingComplete, costCompleteBefore)
    assert.deepEqual(lAddAfter.cost.untrackedSources, untrackedBefore)
    const pubAdd = JSON.parse(readFileSync(join(archRcpt, 'public', 'state.json'), 'utf8'))
    assert.equal(pubAdd.cost.accountingComplete, costCompleteBefore)
    assert.equal(pubAdd.cost.untrackedSources.includes('reconciled_unknown_usage'), false)

    // 6. Stale reservation reconciled mid-flight throws STALE_RESERVATION_OWNER without leaving an orphan receipt
    const archStale = join(dir, 'arch-stale')
    initLedger(cfg, { archiveDir: archStale, workspaceMode: 'ephemeral' })
    registerCandidate(archStale, { name: 'c1', variant: { system: 'c1' } })
    const evalCli = resolve(here, '..', 'eval', 'cli.mjs')
    let staleExpId = null
    const staleTools = {
      runReplayJson: req => {
        // Simulate host reconciling away the active reservation mid-flight
        const lp = join(archStale, 'vault', 'ledger.json')
        const lo = JSON.parse(readFileSync(lp, 'utf8'))
        staleExpId = lo.budget.activeReservations[0]?.experimentId
        lo.budget.activeReservations = []
        writeFileSync(lp, JSON.stringify(lo, null, 2), 'utf8')
        const arms = req.variants.map((v, i) => ({
          name: `${v.name}-1`, group: v.name, repeat: 1, id: `sa-${i}`, resultId: `sr-${i}`,
          model: 'm', status: 'completed', finalText: 'OK', steps: 1,
          usage: { inputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 },
          tree: { steps: 1, usage: { inputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 } },
          subagents: { count: 0, accountingComplete: true }
        }))
        return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'compare', parent: req.id, repeats: 1, arms }
      },
      runEvalJson: input => {
        const res = spawnSync(process.execPath, [evalCli, '--json'], { input: JSON.stringify(input), encoding: 'utf8' })
        if (res.status !== 0) throw new Error(res.stdout + res.stderr)
        return JSON.parse(res.stdout)
      }
    }
    assert.throws(
      () => runEvalStep(archStale, { candidateId: 'c1', split: 'search' }, { tools: staleTools }),
      err => err?.code === 'STALE_RESERVATION_OWNER'
    )
    assert.ok(staleExpId)
    assert.equal(existsSync(attemptReceiptPath(archStale, staleExpId)), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})









