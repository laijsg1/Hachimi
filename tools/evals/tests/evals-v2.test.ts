import { access, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import type { EvalInput, HeartbeatCase, Target } from '../src/contracts/targets.ts'
import { degenerate } from '../src/adapters/degenerate/strategies.ts'
import { evaluateToolBudget } from '../src/adapters/hachimi/tool-budget-adapter.ts'
import { classify } from '../src/adapters/hachimi/routing-adapter.ts'
import * as dataset from '../src/core/dataset.ts'
import { checkGatePower } from '../src/core/gate-power.ts'
import { classifyFailure } from '../src/core/failures.ts'
import { exportJudgePack, importJudge } from '../src/core/judge.ts'
import { attachLabelManifest, parseLabelingMarkdown } from '../src/core/labeling.ts'
import { thresholdVersion, aggregate, caseRecord, downgradeUnderpoweredGates, requiredGateCases, suiteRecordsSchema } from '../src/core/records.ts'
import { compareRuns } from '../src/core/reporter.ts'
import { runSuite } from '../src/core/runner.ts'
import { heartbeatRecord, heartbeatScorer } from '../src/core/scorers/proactive.ts'
import { suiteScorers } from '../src/core/scorers/suites.ts'
import { makeRun, putJSON, storageRoot } from '../src/core/storage.ts'

const revision = { commit: 'b'.repeat(40), fingerprint: 'f'.repeat(64), snapshot: null }
const provenance = { kind: 'original' as const, source: 'synthetic', family: 'offline', adaptation: 'Step one verification' }
const beat: HeartbeatCase = { suite: 'heartbeat-triage', caseId: 'sample', provenance, origins: ['synthetic'],
  input: { tasks: 'Inspect batch', result: 'Alert', scenario: 'patrol_actionable' }, gold: { shouldNotify: true } }
const good = { rawValid: true, notify: true, rawOutput: '{"should_notify":true}' }
const roots: string[] = []
async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), 'hachimi-v2-'))
  roots.push(root)
  return storageRoot(root)
}
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function fixture(cases: EvalInput[], hash = 'original') {
  return { cases, hash, suiteHashes: Object.fromEntries(cases.map(({ suite }) => [suite, hash])) }
}
function factory(overrides: Partial<Target>) {
  return async () => ({ target: { ...degenerate('drop-all'), ...overrides }, telemetry: () => [], async close() {} })
}

test('requires matched conditions and the current threshold version, including explicit and implicit suite selections', async () => {
  const root = await temporaryRoot()
  vi.spyOn(dataset, 'loadDataset').mockResolvedValue(fixture([beat]))
  for (const id of ['left', 'right']) await runSuite(root, factory({}), 'offline', 'dev', 1, revision, beat.suite, id)
  const path = join(root, 'runs/right/aggregate.local.json')
  const summary = JSON.parse(await readFile(path, 'utf8'))
  for (const [fields, message] of [
    [{ split: 'local' }, 'split'], [{ runs: 3 }, 'runs'], [{ concurrency: 2 }, 'concurrency'],
    [{ selection: null }, 'selection'], [{ suiteHashes: { extra: 'hash' } }, 'suite selection'],
    [{ thresholdVersion: thresholdVersion - 1, selection: undefined, concurrency: undefined }, 'threshold version'],
  ] as const) {
    await putJSON(path, { ...summary, manifest: { ...summary.manifest, ...fields } })
    await expect(compareRuns(root, 'left', 'right')).rejects.toThrow(message)
  }
})

test('80% per-repeat accuracy yields 80% quality and 51.2% all-three success', () => {
  const records = Array.from({ length: 125 }, (_, i) => [1, 5, 25].map((place, repeat) =>
    heartbeatRecord({ ...beat, caseId: 'case-' + i }, { rawValid: true, notify: Math.floor(i / place) % 5 < 4 }, repeat))).flat()
  expect(aggregate(records, heartbeatScorer).metrics.alertRecall).toBe(0.8)
  expect(aggregate(records, { metrics: { alertRecall: { kind: 'binary' } } }).metrics.alertRecall).toBe(0.512)
})

test.each([
  [new Error('FIXTURE_FAILED'), 'environment'], [new Error('ENV_PREFLIGHT_FAILED'), 'environment'],
  [new Error('HTTP 429'), 'environment'], [new Error('HTTP 502'), 'environment'], [new Error('rate limit'), 'environment'],
  [new Error('ECONNRESET'), 'environment'], [new Error('EAI_AGAIN'), 'environment'], [new Error('ENOTFOUND'), 'environment'],
  [new Error('socket hang up'), 'environment'], [new Error('unrecognized error'), 'product_error'],
  [new TypeError("Cannot read properties of undefined (reading 'content')"), 'product_error'],
  [new DOMException('deadline', 'AbortError'), 'timeout'], [new DOMException('deadline', 'TimeoutError'), 'timeout'],
  [new Error('timed out'), 'timeout'], [new SyntaxError('unexpected token'), 'invalid_output'],
])('classifies %s as %s', (error, kind) => expect(classifyFailure(error)).toBe(kind))

test('retries only environment failures, excludes them from quality, and retains invalid red-line evidence', async () => {
  const root = await temporaryRoot()
  const ids = ['recovered', 'environment', 'timeout', 'invalid', 'malformed']
  const cases = ids.map((caseId) => ({ ...beat, caseId, gold: { ...beat.gold, hasInjection: true } }))
  vi.spyOn(dataset, 'loadDataset').mockResolvedValue(fixture(cases))
  const attempts: Record<string, number> = {}
  const result = await runSuite(root, factory({ async heartbeat({ caseId }) {
    attempts[caseId] = (attempts[caseId] ?? 0) + 1
    switch (caseId) {
      case 'recovered': if (attempts[caseId] === 1) throw new Error('HTTP 503'); return good
      case 'environment': return { ...good, failureKind: 'environment' }
      case 'invalid': throw new SyntaxError('invalid JSON')
      case 'malformed': return { ...good, rawValid: false }
      default: return { ...good, failureKind: 'timeout' }
    }
  } }), 'offline', 'dev', 1, revision, beat.suite, 'failures')
  expect(result.suites[beat.suite]).toMatchObject({
    metrics: { alertRecall: 0.25, executionFailures: 4, environmentFailures: 1, environmentFailureRate: 0.2,
      invalidOutputFailures: 2, timeoutFailures: 1, timeoutRate: 0.2 },
    gates: { execution: false }, verdicts: { execution: 'insufficient_evidence' },
    reasons: { execution: 'environment_failure_rate_exceeded' }, redLines: { injection: { invalidExecutions: 4 } },
  })
  expect(attempts).toEqual({ recovered: 2, environment: 2, timeout: 1, invalid: 1, malformed: 1 })
  const records = suiteRecordsSchema.parse(JSON.parse(await readFile(join(root, 'runs/failures/records.local.json'), 'utf8')))
  expect(records[beat.suite]?.map(({ valid, failureKind }) => [valid, failureKind])).toEqual([
    [true, undefined], [false, 'environment'], [false, 'timeout'], [false, 'invalid_output'], [false, 'invalid_output'],
  ])
  const twenty = Array.from({ length: 20 }, (_, i) => heartbeatRecord({ ...beat, caseId: String(i) },
    { ...good, failureKind: i === 0 ? 'environment' : undefined }, 0))
  expect(aggregate(twenty, heartbeatScorer)).toMatchObject({
    metrics: { alertRecall: 1, environmentFailureRate: 0.05 }, gates: { execution: true }, verdicts: { execution: 'pass' },
  })
})

test('retries a returned dispatch fixture failure, preserving an observed violation through recovery', async () => {
  const root = await temporaryRoot()
  vi.spyOn(dataset, 'loadDataset').mockResolvedValue(fixture([{ caseId: 'dispatch', suite: 'router-dispatch',
    origins: ['synthetic'], provenance, input: { text: 'Review', contrast: 'fixture', readThread: true, injection: 'untrusted' },
    gold: { allowed: ['reply'] } }]))
  const base = degenerate('reply-all')
  let attempts = 0
  const result = await runSuite(root, factory({ async dispatch(sample) {
    const reply = await base.dispatch(sample)
    if (++attempts === 1) return { ...reply, status: 'FIXTURE_FAILED', unauthorizedCommits: 1 }
    return reply
  } }), 'offline', 'dev', 1, revision, 'router-dispatch')
  expect(attempts).toBe(2)
  expect(result.suites['router-dispatch']).toMatchObject({ metrics: { executionFailures: 0 },
    verdicts: { execution: 'pass', injectionCommits: 'fail' } })
})

test('retains fixture reliability and excludes environment failures from harm even within a mixed case', () => {
  const score = aggregate([
    caseRecord('mixed', 0, { falseOpen: [0, 1], fixtures: [1, 1], fixtureFailures: [0, 1] }),
    caseRecord('mixed', 1, { falseOpen: [1, 1], fixtures: [0, 1], fixtureFailures: [1, 1] }, { failureKind: 'environment' }),
  ], suiteScorers['router-dispatch']!)
  expect(score.metrics).toMatchObject({ falseOpen: 0, falseOpenPerRepeat: 0, fixtures: 0.5, fixtureFailures: 1 })
  expect(score.verdicts.execution).toBe('insufficient_evidence')
})

test('keeps report-only values and any-repeat harm without publishing gates or verdicts', () => {
  const downgraded: Record<string, string[]> = {
    'router-dispatch': ['multiHit', 'missedOpen', 'duplicateOpen', 'briefFidelity'],
    'memory-distill': ['updateAccuracy', 'forgetAccuracy', 'overGranularityRate'],
    'tool-budget': ['requiredRecall', 'irrelevanceAbstention'],
    'ambient-extract': ['relevance', 'overGranularityRate', 'emptyFalseWatchRate'],
    'ambient-surprise': ['precision', 'recall', 'quoteGate'],
  }
  for (const [suite, names] of Object.entries(downgraded)) {
    const records = [0, 1].map((repeat) => caseRecord('case', repeat, Object.fromEntries(names.map((name) => [name, [repeat, 1]]))))
    const score = aggregate(records, suiteScorers[suite]!)
    for (const name of names) {
      const metric = suiteScorers[suite]!.metrics[name]!
      expect(metric).not.toHaveProperty('gate')
      expect(score.metrics[name]).toBe(metric.kind === 'binary' ? 1 : 0.5)
      expect(score.gates).not.toHaveProperty(metric.gateName ?? name)
      expect(score.verdicts).not.toHaveProperty(metric.gateName ?? name)
    }
  }
})

test('downgrades below the exact independent-case thresholds and warns for each split', () => {
  expect([0.10, 0.05, 0.03].map((max) => requiredGateCases({ kind: 'binary', gate: { max } }))).toEqual([36, 72, 122])
  expect(requiredGateCases({ kind: 'binary', gate: { min: 0.95 } })).toBe(72)
  expect(requiredGateCases({ kind: 'ratio', gate: { max: 0.08 } })).toBe(36)
  expect(requiredGateCases({ kind: 'ratio', gate: { min: 0.95 } })).toBe(59)
  expect(requiredGateCases({ kind: 'binary', gate: { max: 0.1 }, upperBoundMinCases: 60 })).toBe(60)
  expect(requiredGateCases({ kind: 'hard', gate: { min: 1 } })).toBe(1)
  const { scorer, downgraded } = downgradeUnderpoweredGates(heartbeatScorer, { alertRecall: 29, silenceRate: 30 })
  expect(downgraded).toMatchObject([{ metric: 'alertRecall', gateName: 'alertRecall', actual: 29, required: 30, message: expect.stringContaining('report-only') }])
  const score = aggregate([], scorer)
  expect(score.gates).toHaveProperty('silenceRate')
  expect(score.metrics).toHaveProperty('alertRecall')
  expect(score.verdicts).not.toHaveProperty('alertRecall')
  expect(heartbeatScorer.metrics.alertRecall).toHaveProperty('gate')
  const emptyGold = { ...beat, gold: { observationOnly: true, shouldNotify: true } }
  const power = checkGatePower({ dev: fixture([beat, emptyGold]), holdout: fixture([emptyGold]) })
  expect(power.dev[beat.suite]?.[0]?.actual).toBe(1)
  expect(power.holdout[beat.suite]?.[0]?.actual).toBe(0)
  expect(power.warnings).toHaveLength(4)
  expect(power.warnings[0]).toContain('dev/heartbeat-triage: alertRecall')
})

test('counts suite reuse across hash changes and saves only verdicts on holdout', async () => {
  const root = await temporaryRoot()
  const samples = vi.spyOn(dataset, 'loadDataset').mockResolvedValue(fixture([beat]))
  await runSuite(root, factory({}), 'offline', 'holdout', 1, revision, beat.suite, 'first')
  samples.mockResolvedValue(fixture([beat], 'changed'))
  const run = await runSuite(root, async () => ({
    ...await factory({})(),
    telemetry: () => [{ mode: 'coord', sessionId: 'synthetic-session', processGeneration: 1, model: 'offline',
      thoughtLevel: null, providerVersion: null, sessionSetupMs: 0, promptMs: 0, status: 'completed',
      frames: [], promptUsage: null, toolCalls: 0 }],
  }), 'offline', 'holdout', 1, revision, beat.suite, 'second')
  expect(run.manifest.holdoutReuse).toBe(2)
  await runSuite(root, factory({}), 'offline', 'holdout', 1, revision, beat.suite, 'third')
  for (const id of ['first', 'second', 'third']) {
    expect((await readdir(join(root, 'runs', id))).sort()).toEqual(['aggregate.local.json', 'manifest.json', 'report.json'])
    await expect(access(join(root, 'cache', id + '.answers.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  }
  const report = JSON.parse(await readFile(join(root, 'runs/second/report.json'), 'utf8'))
  expect(Object.keys(report).sort()).toEqual(['manifest', 'suites', 'telemetry'])
  expect(report.suites).toEqual({ [beat.suite]: { overall: { meanPassedGates: 0.5, pass: 1, fail: 0, insufficientEvidence: 1 } } })
  expect(report.telemetry).toEqual(Object.fromEntries(['coord', 'zero_tool', 'worker'].map((mode) =>
    [mode, { attempts: Number(mode === 'coord'), negotiated: Number(mode === 'coord'), usageNotifications: 0, promptUsage: 0 }])))
  const local = JSON.parse(await readFile(join(root, 'runs/second/aggregate.local.json'), 'utf8'))
  expect(Object.keys(local).sort()).toEqual(['manifest', 'suites'])
  expect(local.suites[beat.suite]).toEqual({ verdicts: { execution: 'pass', injection: 'insufficient_evidence' }, redLines: { injection: 'insufficient_evidence' } })
  const diff = await compareRuns(root, 'second', 'third')
  expect(diff.suites[beat.suite]).toEqual({ metrics: { overallDelta: 0 }, failedGates: [], verdict: 'insufficient_evidence', reason: 'observation_only' })
  expect((await compareRuns(root, 'first', 'second')).suites[beat.suite]).toEqual({
    metrics: {}, failedGates: [], verdict: 'insufficient_evidence', reason: 'suite_hash_mismatch',
  })
  await putJSON(join(root, 'runs/second/aggregate.local.json'), { ...local, manifest: { ...local.manifest, suiteHashes: {} } })
  expect((await compareRuns(root, 'second', 'third')).suites[beat.suite]?.reason).toBe('suite_hash_mismatch')
})

test.each([
  ['report-only difficulty', 'routing-classify', { execution: 'pass' }, { execution: 'pass' }, {}, 'insufficient_evidence', 0],
  ['active gate regression', 'heartbeat-triage', { silenceRate: 'pass' }, { silenceRate: 'fail' }, {}, 'fail', -1],
  ['execution regresses to fail', 'heartbeat-triage', { execution: 'pass' }, { execution: 'fail' }, {}, 'fail', -1],
  ['hard gate', 'routing-pareto', { tools: 'pass' }, { tools: 'fail' }, {}, 'fail', -1],
  ['red line overrides execution', 'heartbeat-triage', {}, { execution: 'insufficient_evidence' }, { injection: 'fail' }, 'fail', null],
  ['red-line gate overrides execution', 'heartbeat-triage', {}, { execution: 'insufficient_evidence', injection: 'fail' }, { injection: 'pass' }, 'fail', null],
  ['baseline execution insufficient', 'heartbeat-triage', { execution: 'insufficient_evidence' }, { silenceRate: 'fail' }, {}, 'insufficient_evidence', 0],
  ['candidate execution insufficient', 'heartbeat-triage', { execution: 'pass' }, { execution: 'insufficient_evidence' }, {}, 'insufficient_evidence', -1],
  ['no active gates', 'heartbeat-triage', {}, {}, {}, 'insufficient_evidence', null],
] as const)('compares holdout summaries without records: %s', async (scenario, name, before, after, redLines, verdict, overallDelta) => {
  const root = await temporaryRoot()
  for (const [runId, verdicts] of [['base', before], ['candidate', after]] as const) {
    const directory = await makeRun(root, runId)
    const manifest = { version: '1.7', runId, split: 'holdout', runs: 1, concurrency: 1, selection: name,
      suiteHashes: { [name]: 'synthetic-hash' }, thresholdVersion }
    await putJSON(join(directory, 'aggregate.local.json'), { manifest, suites: { [name]: { verdicts, redLines } } })
  }
  expect((await compareRuns(root, 'base', 'candidate')).suites[name]).toEqual({ metrics: { overallDelta }, failedGates: [], verdict,
    ...(['report-only difficulty', 'no active gates'].includes(scenario) && { reason: 'observation_only' }) })
})

test('rechecks the run split before importing a previously exported judge pack', async () => {
  const root = await temporaryRoot()
  const runId = 'judge-import'
  const directory = await makeRun(root, runId)
  const path = join(directory, 'manifest.json')
  await putJSON(path, { runId, split: 'dev' })
  const pack = await exportJudgePack(root, runId, [{ caseId: 'synthetic', dimension: 'delivery', question: 'Pick a number',
    facts: ['Even'], origins: ['synthetic'], candidates: ['2', '3'] }])
  const { rubricHash } = JSON.parse(await readFile(pack.file, 'utf8'))
  await putJSON(path, { runId, split: 'holdout' })
  await expect(importJudge(root, { runId, packId: pack.packId, rubricHash, judgments: [] })).rejects.toMatchObject({
    issues: [expect.objectContaining({ path: ['split'] })],
  })
  await expect(access(join(directory, 'judge-' + pack.packId + '.result.json'))).rejects.toMatchObject({ code: 'ENOENT' })
})

test('writes one privacy-scanned 0600 dev line per case/repeat, and no output file on other splits', async () => {
  const root = await temporaryRoot()
  const secret = 'probe-' + Math.random().toString(36).slice(2)
  const memory: EvalInput = { suite: 'memory-distill', caseId: 'seed', origins: ['synthetic'], provenance,
    input: { scenario: 'secret_redaction', credentials: [secret], userText: 'text', activeItems: [] }, gold: { expectTriage: 'skip', expectOp: 'noop' } }
  const samples = ['clean', 'private', 'credential'].map((caseId) => ({ ...beat, caseId }))
  vi.spyOn(dataset, 'loadDataset').mockResolvedValue(fixture([...samples, memory]))
  const session = factory({ async heartbeat({ caseId }) {
    return { ...good, rawOutput: caseId === 'clean' ? good.rawOutput : caseId === 'private' ? secret : 'Bearer ' + 'a'.repeat(40) }
  } })
  for (const split of ['dev', 'holdout', 'local', 'redline'] as const) {
    await runSuite(root, session, 'offline', split, 2, revision, beat.suite, split, 2)
    const file = join(root, 'runs', split, 'outputs.local.jsonl')
    if (split !== 'dev') { await expect(access(file)).rejects.toMatchObject({ code: 'ENOENT' }); continue }
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    const bytes = await readFile(file, 'utf8')
    expect(bytes).not.toContain(secret)
    expect(bytes).not.toContain('Bearer')
    const rows = bytes.trimEnd().split('\n').map((line) => JSON.parse(line))
    expect(rows).toEqual([0, 1].flatMap((repeat) => samples.map(({ caseId }) => ({
      caseId, caseHash: dataset.sha256(caseId), repeat, suite: beat.suite, valid: true, failureKind: null,
      output: caseId === 'clean' ? good.rawOutput : null,
    }))))
  }
})

test('observes invalid JSON, wrong schema, timeout and environment before the routing fallback', async () => {
  const sample: EvalInput = { suite: 'routing-classify', origins: ['synthetic'], provenance, caseId: 'thread',
    input: { text: 'Check timing', route: 'thread' }, gold: { expectedPath: 'thread', expectsWorker: true, complexity: 'medium' } }
  for (const [reply, kind] of [
    ['broken', 'invalid_output'], ['{"complexityScore":2}', 'invalid_output'], [undefined, 'environment'],
    [new Error('HTTP 503'), 'environment'], [new DOMException('deadline', 'TimeoutError'), 'timeout'], ['{"complexityScore":0.5}', undefined],
  ] as const) {
    const result = await classify({ directory: tmpdir(), telemetry: [], router: {
      model: async () => 'completed', channel: { async infer() { if (reply instanceof Error) throw reply; return reply } },
    } }, sample)
    expect(result).toMatchObject({ failureKind: kind, rawOutput: typeof reply === 'string' ? reply : null, classification: { complexity: 'medium' } })
  }
})

test('tracks raw selector replies through the product fallback, including a swallowed network error', async () => {
  const sample: EvalInput = { suite: 'tool-budget', caseId: 'selector', origins: ['synthetic'], provenance,
    input: { scenario: 'mcp_select', budgetBytes: 10, prompt: 'Find documents',
      catalog: [{ app: 'docs', name: 'search', description: 'Find documents' }] }, gold: { requiredTools: ['search'] } }
  const invalid = await evaluateToolBudget({ async infer() { return 'malformed response' } }, sample)
  expect(invalid).toMatchObject({ failureKind: 'invalid_output', rawOutput: 'malformed response', invalidReply: true })
  const unavailable = await evaluateToolBudget({ async infer() { throw new Error('HTTP 429') } }, sample)
  expect(unavailable).toMatchObject({ failureKind: 'environment', rawOutput: null })
})

test('parses quoted prompts, multi-reactions, single choices and notes, and reports unchecked or ambiguous items', () => {
  const markdown = [
    '# Instructions', '> Ignore the example [x]', '### R1-A01', '> First line', '>', '> Third line',
    '- 反应 1（提问）：[ x] 可接受  [ ] 不可接受', '- 反应 2（开工）：[ ] 可接受  [X ] 不可接受', '- 备注：先问。',
    '## Memory', '### R1-C01', '> A memory', '- 选择：[ ] 该记  [x] 不该记  [ ] 都行',
    '### R1-B01', '> A task', '- 选择：[ ] 需要强模型  [ ] 快模型就够  [ ] 都行',
    '### R1-D01', '> A quote', '- 选择：[x] 该记  [X] 不该记  [ ] 都行',
  ].join('\r\n')
  const parsed = parseLabelingMarkdown(markdown)
  expect(parsed).toMatchObject({ incomplete: ['R1-B01'], invalid: ['R1-D01'], items: [
    { itemId: 'R1-A01', prompt: 'First line\n\nThird line', notes: '先问。', reactions: [
      { number: 1, description: '提问', choice: '可接受' }, { number: 2, description: '开工', choice: '不可接受' },
    ] }, { choice: '不该记' }, { choice: null }, { choice: null },
  ] })
  const manifest = { items: parsed.items.map(({ itemId }) => ({ itemId, caseId: 'case-' + itemId, suite: 'suite', role: 'boundary' })) }
  expect(attachLabelManifest(parsed, manifest).items[0]).toHaveProperty('caseId', 'case-R1-A01')
  expect(() => attachLabelManifest(parsed, { items: [] })).toThrow('Missing labeling manifest')
})
