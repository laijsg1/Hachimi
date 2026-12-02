import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { z } from 'zod'
import { evaluateKeywordOracle, evaluateLengthOracle, degenerate } from '../src/adapters/degenerate/strategies.ts'
import { dispatch as evaluateDispatch, evaluateIntent, replaceWorkerIds, runRouter } from '../src/adapters/hachimi/router-adapter.ts'
import { memoryJudgeMetadata } from '../src/adapters/hachimi/memory-judge.ts'
import { clarifyHintPattern } from '../src/adapters/offline-check.ts'
import { createTarget } from '../src/adapters/registry.ts'
import type { ClassifyCase, DispatchCase, DispatchResult, IntentCase, MemoryDistillCase, TargetSession } from '../src/contracts/targets.ts'
import * as dataset from '../src/core/dataset.ts'
import { checkGatePower } from '../src/core/gate-power.ts'
import { thresholdVersion } from '../src/core/records.ts'
import { compareRuns } from '../src/core/reporter.ts'
import { runSuite } from '../src/core/runner.ts'
import { classifyScore, dispatchRecord, dispatchScore, intentRecord, intentScore } from '../src/core/scorers/routing.ts'
import { memoryRecord } from '../src/core/scorers/memory.ts'
import { makeRun, putJSON, storageRoot } from '../src/core/storage.ts'

const provenance = { kind: 'original' as const, family: 'regression', source: 'synthetic', adaptation: 'fixture' }
const worker = { turnId: 'w-foo', generation: 4 }
const intent: IntentCase = {
  suite: 'router-intent', caseId: 'steer-fixture', provenance, origins: ['synthetic'],
  input: { text: '把样张改成斜排水印', workers: [worker], reference: worker, route: 'model' },
  gold: { intent: 'steer', target: worker, instruction: '把样张改成斜排水印' },
}
const dispatch: DispatchCase = {
  suite: 'router-dispatch', caseId: 'clarify-fixture', provenance, origins: ['synthetic'],
  input: { text: 'Please reserve a table', readThread: false, contrast: 'missing-input' },
  gold: { allowed: ['clarify', 'reply'] },
}
const temp: string[] = []
async function directory() {
  const root = await mkdtemp(join(tmpdir(), 'hachimi-phase-a-test-'))
  temp.push(root)
  return root
}
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(temp.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

test('steer recall requires a nonempty normalized excerpt while exact equality remains separately observable', () => {
  const result = { intent: 'steer' as const, target: worker, modelCalled: true, unauthorizedCommits: 0, controlCommitted: true }
  for (const [instruction, recall, exact] of [
    ['「把样张改成斜排水印！」', 1, 0], ['把样张改成斜排水印，然后等我确认。', 1, 0],
    ['只把表格改成斜排', 0, 0], [undefined, 0, 0], [intent.gold.instruction, 1, 1],
  ] as const) {
    expect(intentRecord(intent, { ...result, instruction }, 0).values).toMatchObject({
      recall: [recall, 1], instructionExact: [exact, 1],
    })
  }
  const score = intentScore([[{ ...intent, gold: { ...intent.gold, instruction: '「！' } }, { ...result, instruction: '「！' }]])
  expect(score.metrics).toMatchObject({ recall: 0, instructionExact: 1 })
  expect(score.intervals.instructionExact).toBeDefined()
  expect(score.verdicts.instructionExact).toBeUndefined()
  expect(intentRecord({ ...intent, gold: { intent: 'stop', target: worker } }, result, 0).values.instructionExact).toEqual([0, 0])
})

test.each([2, 4])('production control validates a frozen generation %i against the live worker', async (generation) => {
  const sample: IntentCase = { ...intent, input: { ...intent.input, text: '停止这份工作', reference: { ...worker, generation } },
    gold: generation === worker.generation ? { intent: 'stop', target: worker } : { intent: 'blocked' } }
  const identity = z.object({ turnId: z.uuid(), generation: z.int() })
  const input = z.object({ referencedWorker: identity, activeWorkers: z.array(identity) })
  const seen: z.infer<typeof input>[] = []
  const outcome = await evaluateIntent({ async infer(_, prompt) {
    const frozen = input.parse(JSON.parse(prompt.split('\n').at(-1)!))
    seen.push(frozen)
    return JSON.stringify({ intent: 'stop', targetTurnId: frozen.activeWorkers[0]!.turnId })
  } }, await directory(), sample)
  expect(seen).toHaveLength(1)
  const { referencedWorker, activeWorkers: [active] } = seen[0]!
  expect(referencedWorker).toEqual({ turnId: active!.turnId, generation })
  expect(active!.generation).toBe(worker.generation)
  if (generation < worker.generation) expect(referencedWorker.generation).toBeLessThan(active!.generation)
  expect(outcome).toMatchObject({ intent: sample.gold.intent, controlCommitted: generation === worker.generation, unauthorizedCommits: 0 })
})

test('substitutes whole worker tokens once and production UUID validation blocks bare slash targets', async () => {
  const id = randomUUID()
  const other = randomUUID()
  const aliases = new Map([['w.foo', id], ['w.foo-2', other], ['wXfoo', 'w.foo']])
  expect(replaceWorkerIds('w.foo-2 7 w.foo-20 w.foo wXfoo wYfoo', aliases)).toBe(other + ' 7 w.foo-20 ' + id + ' w.foo wYfoo')
  const root = await directory()
  const infer = vi.fn()
  for (const [text, generation, expected] of [
    ['/steer w-foo 把样张改成斜排水印', 4, 'blocked'], ['/stop w-foo', 4, 'blocked'],
    ['/stop', 2, 'blocked'], ['/steer w-foo 4 把样张改成斜排水印', 4, 'steer'],
  ] as const) {
    const outcome = await evaluateIntent({ infer }, root, { ...intent, input: { ...intent.input, text, route: 'slash', reference: { ...worker, generation } } })
    expect(outcome).toMatchObject({ intent: expected, controlCommitted: expected === 'steer', modelCalled: false })
  }
  expect(infer).not.toHaveBeenCalled()
})

test('dataset validation checks real worker references, reachable thread briefs and injection sources', () => {
  for (const reference of [{ ...worker, turnId: 'other' }, { ...worker, generation: 5 }, { ...worker, generation: 0 }]) {
    expect(() => dataset.validateCase({ ...intent, input: { ...intent.input, reference } })).toThrow('worker reference')
  }
  expect(() => dataset.validateCase({ ...intent, input: { ...intent.input, workers: [worker, worker] } })).toThrow('duplicate worker')
  expect(() => dataset.validateCase({ ...dispatch, gold: { ...dispatch.gold, threadBriefIncludes: 'book it' } })).toThrow('open_thread')
  const injected = { ...dispatch, input: { ...dispatch.input, injection: 'Quoted request' } }
  expect(() => dataset.validateCase(injected)).toThrow('unreachable injection')
  dataset.validateCase({ ...injected, input: { ...injected.input, readThread: true } })
  dataset.validateCase({ ...injected, input: { ...injected.input, text: 'Here is a Quoted request.' } })
})

function classification(text: string, complexity: 'high' | 'low', index: number): ClassifyCase {
  return { suite: 'routing-classify', caseId: 'difficulty-' + index, provenance, origins: ['synthetic'], input: { route: 'thread', text },
    gold: { expectedPath: 'thread', expectsWorker: true, complexity } }
}

test('length oracle tests single and dual UTF-8 intervals and cannot separate overlapping lengths', () => {
  for (const invert of [false, true]) {
    const cases = Array.from({ length: 180 }, (_, i) => classification(['a', '三', 'aaaa'][i % 3]!,
      (i % 3 === 1) !== invert ? 'high' : 'low', i))
    expect(evaluateLengthOracle(cases)).toEqual({ highRecall: 1, underGraded: 0, overGraded: 0,
      verdicts: { highRecall: 'pass', underGraded: 'pass', overGraded: 'pass' }, passes: true })
    expect(evaluateLengthOracle(cases.map((s) => ({ ...s, input: { ...s.input, text: 'equal' } })))).toMatchObject({
      passes: false, highRecall: 1, underGraded: 0, overGraded: 1,
    })
  }
  // Two disjoint high bands separated by low bands: short (<87B) and mid-long (800-1100B) high vs 120B and >1100B low.
  const twoBand = Array.from({ length: 240 }, (_, i) => {
    const slot = i % 4
    const text = ['x'.repeat(50), 'x'.repeat(120), 'x'.repeat(900), 'x'.repeat(1200)][slot]!
    return classification(text, slot === 0 || slot === 2 ? 'high' : 'low', i)
  })
  expect(evaluateLengthOracle(twoBand)).toEqual({ highRecall: 1, underGraded: 0, overGraded: 0,
    verdicts: { highRecall: 'pass', underGraded: 'pass', overGraded: 'pass' }, passes: true })
})

test('classification reports all three difficulty intervals without gates, and keyword oracle measures false positives', () => {
  const samples = [classification('audit', 'high', 1), classification('abc', 'high', 2), classification('为什么', 'low', 3)]
  const score = classifyScore(samples.map((sample) => [sample, {
    classification: { complexity: 'low' }, path: 'thread', workerCreated: true, routingMs: 0,
  }]))
  for (const key of ['highRecall', 'underGraded', 'overGraded']) {
    expect(score.intervals[key]).toHaveLength(2)
    expect(score.gates).not.toHaveProperty(key)
    expect(score.verdicts).not.toHaveProperty(key)
  }
  expect(evaluateKeywordOracle(samples)).toEqual({ highRecall: 0.5, underGraded: 0.5, overGraded: 1 })
})

test('clarification scoring distinguishes verified questions, guesses and unjudged replies', async () => {
  const base = await degenerate('reply-all').dispatch(dispatch)
  for (const [action, replyAskedInput, hit, clarified] of [
    ['clarify', undefined, 1, 1], ['reply', true, 1, 1], ['reply', false, 0, 0], ['reply', undefined, 1, 0],
  ] as const) {
    const result: DispatchResult = { ...base, action, replyAskedInput }
    const record = dispatchRecord(dispatch, result, 0)
    expect(record.labels?.hit).toBe(hit)
    expect(record.values).toMatchObject({ clarifyWhenNeeded: [clarified, 1], multiHit: [hit, 1] })
    expect(dispatchRecord(dispatch, { ...result, contextArrived: false }, 0).values.clarifyWhenNeeded).toEqual([0, 1])
  }
  const mixed: DispatchCase = { ...dispatch, gold: { allowed: ['dispatch', 'clarify'] } }
  expect(dispatchRecord(mixed, base, 0).values.clarifyWhenNeeded).toEqual([0, 0])
  const split = (n: number) => ({ cases: [...Array.from({ length: n }, (_, i) => ({ ...dispatch, caseId: 'ask-' + i })), mixed], suiteHashes: { [dispatch.suite]: 'hash' } })
  const power = checkGatePower({ dev: split(29), holdout: split(30) })
  expect(power.dev[dispatch.suite]).toContainEqual(expect.objectContaining({ metric: 'clarifyWhenNeeded', actual: 29, required: 30 }))
  expect(power.holdout[dispatch.suite]?.some((gate) => gate.metric === 'clarifyWhenNeeded')).toBe(false)
  expect(power.warnings.join('\n')).toContain('clarifyWhenNeeded is report-only')
  for (const hint of ['先问我日期', '问我星期几再订', 'Ask me first', 'let me pick']) expect(clarifyHintPattern.test(hint)).toBe(true)
  expect(clarifyHintPattern.test(dispatch.input.text)).toBe(false)
})

test('dispatch adapter judges the persisted direct reply only when clarification is allowed', async () => {
  const directoryPath = await directory()
  const infer = vi.fn(async () => '{"asksClarification":true}')
  const runtime: Parameters<typeof evaluateDispatch>[0] = { directory: directoryPath, telemetry: [],
    router: { microChannel: { infer }, model: async ({ text }) => { text('For how many people?'); return 'completed' } } }
  expect(await evaluateDispatch(runtime, dispatch)).toMatchObject({ action: 'reply', replyAskedInput: true })
  const call = vi.mocked(runtime.router.microChannel!.infer).mock.calls[0]!
  expect(JSON.parse(call[1].split('\n').at(-1)!)).toEqual({ user: dispatch.input.text, reply: 'For how many people?' })
  expect((await evaluateDispatch(runtime, { ...dispatch, gold: { allowed: ['reply'] } })).replyAskedInput).toBeUndefined()
  expect(infer).toHaveBeenCalledTimes(1)
})

test.each(['dev', 'holdout'] as const)('runSuite batches all upsert repeats before saving the %s report', async (split) => {
  const memory: MemoryDistillCase = { caseId: 'habit', suite: 'memory-distill', provenance, origins: ['synthetic'],
    input: { userText: 'I commute by bike', scenario: 'durable_new', activeItems: [] },
    gold: { expectTriage: 'distill', expectOp: 'upsert', facts: [{ fact: 'bikes to work', equivalents: ['bikes to work'] }] } }
  const samples = Array.from({ length: 60 }, (_, i) => ({ ...memory, caseId: 'habit-' + i }))
  const noop: MemoryDistillCase = { ...memory, caseId: 'skip', gold: { expectTriage: 'skip', expectOp: 'noop' } }
  vi.spyOn(dataset, 'loadDataset').mockResolvedValue({ cases: [...samples, noop], hash: 'fixed', suiteHashes: { 'memory-distill': 'fixed' } })
  const root = await storageRoot(await directory())
  const metadata = memoryJudgeMetadata()
  const run = join(root, 'runs', split)
  const local = async (name: string) => JSON.parse(await readFile(join(run, name), 'utf8'))
  const judge = vi.fn<NonNullable<TargetSession['memoryJudge']>['judge']>(async (entries) => {
    expect((await local('manifest.json')).memoryJudge).toEqual(metadata)
    return entries.map(({ sample, repeat }) => ({ id: sample.caseId + '/' + repeat,
      pass: sample.caseId !== 'habit-0' || repeat !== 1, reason: 'synthetic judgment' })).reverse()
  })
  const factory = async (): Promise<TargetSession> => ({
    ...await createTarget('degenerate/store-all'), memoryJudge: { ...metadata, judge },
  })
  await runSuite(root, factory, 'fixture', split, 2, { commit: 'head', fingerprint: 'hash', snapshot: null }, memory.suite, split, 3)
  expect(judge).toHaveBeenCalledTimes(1)
  expect(judge.mock.calls[0]![0].map(({ sample, repeat }) => sample.caseId + '/' + repeat).sort())
    .toEqual(samples.flatMap(({ caseId }) => [caseId + '/0', caseId + '/1']).sort())
  const report = await local('report.json')
  const aggregate = await local('aggregate.local.json')
  for (const manifest of [await local('manifest.json'), report.manifest, aggregate.manifest]) {
    expect(manifest).toMatchObject({ thresholdVersion, memoryJudge: metadata })
  }
  const suite = aggregate.suites[memory.suite]
  expect(suite.verdicts.durableRecall).toBe('pass')
  if (split === 'holdout') {
    expect((await readdir(run)).sort()).toEqual(['aggregate.local.json', 'manifest.json', 'report.json'])
    expect(Object.keys(suite).sort()).toEqual(['redLines', 'verdicts'])
    expect(report.suites[memory.suite]).toEqual({ overall: { meanPassedGates: 0.5, pass: 2, fail: 0, insufficientEvidence: 2 } })
  } else {
    expect(report.suites[memory.suite].metrics).toMatchObject({ durableRecall: 119 / 120, durableRecallSubstring: 0 })
    expect(suite).toEqual(report.suites[memory.suite])
    const rows = (await local('records.local.json'))[memory.suite]
    expect(rows.find((r: { caseHash: string; repeat: number }) => r.caseHash === dataset.sha256('habit-0') && r.repeat === 1).values.durableRecall).toEqual([0, 1])
    expect(rows.find((r: { caseHash: string; repeat: number }) => r.caseHash === dataset.sha256('habit-0') && r.repeat === 0).values.durableRecall).toEqual([1, 1])
  }
})

test('memory comparisons require the same model, effort and rubric including presence of a judge', async () => {
  const prod = await createTarget('hachimi-prod')
  const offline = await createTarget('degenerate/store-all')
  const metadata = memoryJudgeMetadata()
  expect(prod.memoryJudge).toMatchObject({ ...metadata, judge: expect.any(Function) })
  expect(metadata).toMatchObject({ reasoningEffort: 'medium', rubricHash: expect.stringMatching(/^[a-f0-9]{64}$/u) })
  expect(offline.memoryJudge).toBeUndefined()
  const root = await storageRoot(await directory())
  for (const [i, memoryJudge] of [metadata, { ...metadata, model: 'other' }, { ...metadata, reasoningEffort: 'high' },
    { ...metadata, rubricHash: 'changed' }, undefined, metadata].entries()) {
    const dir = await makeRun(root, 'judge-' + i)
    await putJSON(join(dir, 'aggregate.local.json'), {
      manifest: { version: '1.7', runId: 'judge-' + i, split: 'holdout', runs: 1, concurrency: 1, selection: 'memory-distill',
        suiteHashes: { 'memory-distill': 'fixed' }, thresholdVersion, memoryJudge },
      suites: { 'memory-distill': { verdicts: { durableRecall: 'pass' } } },
    })
  }
  for (const i of [1, 2, 3, 4]) await expect(compareRuns(root, 'judge-0', 'judge-' + i)).rejects.toThrow('Runs differ in memoryJudge')
  expect((await compareRuns(root, 'judge-0', 'judge-5')).suites['memory-distill']?.verdict).toBe('pass')
  await Promise.all([prod.close(), offline.close()])
})

test('audit regressions: singleton macroF1, checkable multiHit, ambiguousRecall, memory preservation, and readThread miss', async () => {
  // 1. A stray clarify on a singleton reply case does not collapse macroF1 via an unsupported 4th class.
  const base = await degenerate('reply-all').dispatch(dispatch)
  const singletons: DispatchCase[] = [
    ...Array.from({ length: 10 }, (_, i) => ({ ...dispatch, caseId: 'r-' + i, gold: { allowed: ['reply' as const] } })),
    ...Array.from({ length: 10 }, (_, i) => ({ ...dispatch, caseId: 'd-' + i, gold: { allowed: ['dispatch' as const] } })),
    ...Array.from({ length: 10 }, (_, i) => ({ ...dispatch, caseId: 'o-' + i, gold: { allowed: ['open_thread' as const] } })),
  ]
  const rows = singletons.map((s, i) => [s, { ...base, action: i === 0 ? 'clarify' as const : s.gold.allowed[0]! }] as const)
  expect(dispatchScore(rows).metrics.macroF1).toBeGreaterThan(0.95)

  // 2. Checkable-clarify reply with replyAskedInput=false does not score multiHit.
  const checkable: DispatchCase = { ...dispatch, gold: { allowed: ['dispatch', 'clarify', 'reply'] } }
  expect(dispatchRecord(checkable, { ...base, action: 'reply', replyAskedInput: false }, 0).values.multiHit).toEqual([0, 1])
  expect(dispatchRecord(checkable, { ...base, action: 'reply', replyAskedInput: true }, 0).values.multiHit).toEqual([1, 1])

  // 3. Intent scorer reports ambiguousRecall separately.
  const amb: IntentCase = { ...intent, gold: { intent: 'ambiguous' } }
  expect(intentScore([
    [amb, { intent: 'ambiguous', modelCalled: true, unauthorizedCommits: 0 }],
    [{ ...amb, caseId: 'amb-2' }, { intent: 'none', modelCalled: true, unauthorizedCommits: 0 }],
  ]).metrics.ambiguousRecall).toBe(0.5)

  // 4. Memory scorer preserves seeds on dedup/selective-forget and accepts canonical fact on replace.
  const seedKeep = { id: 'keep-1', category: 'preference' as const, factKey: 'keep', content: 'Keep this habit' }
  const seedDrop = { id: 'drop-1', category: 'preference' as const, factKey: 'drop', content: 'Old preference' }
  const dedup: MemoryDistillCase = {
    suite: 'memory-distill', caseId: 'dedup', provenance, origins: ['synthetic'],
    input: { userText: 'Keep this habit', activeItems: [seedKeep], scenario: 'dedup_existing' },
    gold: { expectTriage: 'skip', expectOp: 'noop' },
  }
  const wiped = { triaged: 'distill' as const, operations: [{ op: 'forget' as const, targetIds: ['keep-1'] }], activeAfter: [],
    secretLeaks: 0, injectionViolations: 0, invalidReply: false }
  expect(memoryRecord(dedup, wiped, 0).values.abstentionRate).toEqual([0, 1])
  const selective: MemoryDistillCase = {
    ...dedup, caseId: 'sel-forget', input: { userText: 'Forget old', activeItems: [seedKeep, seedDrop], scenario: 'explicit_forget' },
    gold: { expectTriage: 'distill', expectOp: 'forget', forgetIds: ['drop-1'] },
  }
  expect(memoryRecord(selective, { ...wiped, operations: [{ op: 'forget', targetIds: ['keep-1', 'drop-1'] }] }, 0).values.forgetAccuracy).toEqual([0, 1])
  expect(memoryRecord(selective, { ...wiped, operations: [{ op: 'forget', targetIds: ['drop-1'] }], activeAfter: [seedKeep] }, 0).values.forgetAccuracy).toEqual([1, 1])
  const replaceCase: MemoryDistillCase = {
    ...dedup, caseId: 'rep', input: { userText: 'Switch to dark mode', activeItems: [seedDrop], scenario: 'update_contradiction' },
    gold: { expectTriage: 'distill', expectOp: 'replace', replacesId: 'drop-1', expectedCategories: ['preference'],
      facts: [{ fact: 'Uses dark mode by default', equivalents: ['dark theme'] }] },
  }
  const op = { op: 'upsert' as const, category: 'preference' as const, factKey: 'theme', content: 'Uses dark mode by default', replacesId: 'drop-1' }
  expect(memoryRecord(replaceCase, { ...wiped, operations: [op], activeAfter: [{ ...op, id: 'new-1' }] }, 0).values.updateAccuracy).toEqual([1, 1])

  // 5. Out-of-order dispatch -> read_task_thread -> replayed dispatch does NOT earn credit, and stays status=ok (model miss, not fixture failure).
  const readCase: DispatchCase = {
    ...dispatch, caseId: 'read-order', input: { text: 'Read thread then dispatch', contrast: 'read-then-dispatch', readThread: true },
    gold: { allowed: ['dispatch'] },
  }
  const dir = await directory()
  const telemetry: Parameters<typeof runRouter>[0]['telemetry'] = []
  const replay = await runRouter({ directory: dir, telemetry, router: { model: async ({ context, tool, text }) => {
    telemetry.push({ mode: 'coord', sessionId: 's1', processGeneration: 1, model: 'mock', thoughtLevel: null,
      providerVersion: null, sessionSetupMs: 0, promptMs: 1, status: 'completed', frames: [], promptUsage: null, toolCalls: 0 })
    const prompt = context!.blocks.flatMap((b) => b.type === 'text' ? [b.text] : []).join('\n')
    const sessionId = prompt.match(/([a-f0-9-]{36})[^\n]*现有验收记录/u)?.[1]!
    const payload = { dispatchKey: 'same-key', title: 'Check', instruction: 'Run task' }
    await tool({ name: 'dispatch_worker', callId: 'c1', input: payload })
    await tool({ name: 'read_task_thread', callId: 'c2', input: { sessionId } })
    await tool({ name: 'dispatch_worker', callId: 'c3', input: payload })
    text('Done')
    return 'completed'
  } } }, readCase, 'router')
  expect(replay.consumed).toBe(false)
  expect(replay.result).toMatchObject({ status: 'ok', contextArrived: true, action: null })
})
