import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CANDIDATE_STAGES,
  PREFLIGHT_FORMATS,
  PREFLIGHT_WHEN,
  STOP_REASONS,
  admitCandidate,
  compareParetoPair,
  computeParetoFrontier,
  createArchive,
  discoverTargets,
  extractCandidateMetrics,
  loadCampaignConfig,
  loadHoldoutConfig,
  maxReplayCallsPerCandidate,
  runCampaign,
  runPreflightCheck,
  runProposer,
  selectBestCandidate,
  selectParent,
  verifyHoldout
} from './index.mjs'
import { isShellExecErrorStatus, resolveWin32Command } from './tools.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const cliPath = join(here, 'cli.mjs')
const replayCli = resolve(here, '..', 'replay', 'cli.mjs')
const replayStream = resolve(here, '..', 'replay', 'test-stream.mjs')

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





