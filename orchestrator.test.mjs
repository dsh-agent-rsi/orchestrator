import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  admitCandidate,
  compareParetoPair,
  computeParetoFrontier,
  createArchive,
  discoverTargets,
  extractCandidateMetrics,
  loadCampaignConfig,
  runCampaign,
  runProposer,
  selectParent
} from './index.mjs'
import { resolveWin32Command } from './tools.mjs'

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
