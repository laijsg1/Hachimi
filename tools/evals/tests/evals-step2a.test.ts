import { randomUUID } from 'node:crypto'
import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gatewayOptions } from '@hachimi/server/evals'
import { expect, test, vi } from 'vitest'
import type { MemoryDistillCase, MemoryDistillResult, ClassificationResult, ClassifyCase } from '../src/contracts/targets.ts'
import type { Telemetry } from '../src/contracts/types.ts'
import { degenerate } from '../src/adapters/degenerate/strategies.ts'
import { memoryDistill } from '../src/adapters/hachimi/memory-adapter.ts'
import * as launcher from '../../hachimi-ctl/src/isolated-process.ts'
import { createCodexMemoryJudge, judgeMemoryRun } from '../src/adapters/hachimi/memory-judge.ts'
import type { MemoryJudge } from '../src/adapters/hachimi/memory-judge.ts'
import { pilotScenarios, runMultiTurnPilot } from '../src/adapters/hachimi/multi-turn-pilot.ts'
import { loadDataset, sha256 } from '../src/core/dataset.ts'
import { aggregate } from '../src/core/records.ts'
import { memoryRecord, memoryScorer } from '../src/core/scorers/memory.ts'
import { classifyRecord, classifyReferenceScorer, classifyScore, classifyScorer } from '../src/core/scorers/routing.ts'
import { makeRun, putJSON, storageRoot } from '../src/core/storage.ts'

test('degenerate predictions fail high recall and long-text undergrading, while medium predictions only populate reports', async () => {
  const samples = (await loadDataset('dev')).cases.filter((row) => row.suite === 'routing-classify')
  for (const strategy of ['all-medium', 'long-all-low'] as const) {
    const score = classifyScore(await Promise.all(samples.map(async (s) => [s, await degenerate(strategy).classify(s)] as const)), classifyReferenceScorer)
    if (strategy === 'all-medium') {
      expect(score.metrics.highRecall).toBe(0)
      expect(score.gates.highRecall).toBe(false)
      expect(score.verdicts.highRecall).toBe('fail')
    } else {
      expect(score.gates.underGraded).toBe(false)
      expect(score.verdicts.underGraded).toBe('fail')
    }
  }
  const medium = samples.find((s) => s.input.route === 'router' && s.gold.complexity === 'medium' && s.gold.expectsWorker)!
  const predictions = ['low', 'medium', 'high', 'high'] as const
  const rows = predictions.map((complexity, i) => classifyRecord(medium, {
    path: 'router_dispatch', classification: { complexity }, workerCreated: true, routingMs: 123, strongArm: true,
  }, i))
  for (const row of rows) for (const key of ['highRecall', 'underGraded', 'overGraded', 'strongArm']) expect(row.values[key]).toEqual([0, 0])
  expect(aggregate(rows, classifyScorer).metrics).toMatchObject({ medium_predictedLow: 1, medium_predictedMedium: 1, medium_predictedHigh: 2 })
})

test('classifier timing includes actual calls and timeout records, independently of path duration and low-tier cost', async () => {
  const sample = (await loadDataset('dev')).cases.find((s): s is ClassifyCase =>
    s.suite === 'routing-classify' && s.gold.complexity === 'low' && s.gold.expectsWorker)!
  const result: ClassificationResult = { path: 'thread', classification: { complexity: 'low' }, workerCreated: true, routingMs: 9999 }
  const rows = [0.4, 10.3, 20.1, null, undefined].map((classifierMs, i) => classifyRecord(
    { ...sample, caseId: String(i), input: { ...sample.input, route: i % 2 ? 'thread' : 'router' } },
    { ...result, classifierMs, strongArm: i === 0, failureKind: i === 1 ? 'environment' : i === 3 ? 'timeout' : undefined }, 0))
  expect(rows.map((r) => r.labels?.classifierMs)).toEqual([0, 10, 20, -1, -1])
  const score = aggregate(rows, classifyScorer)
  expect(score.metrics).toMatchObject({ classifierP50Ms: 10, classifierP90Ms: 18, classifierTimeoutRate: 0.25, lowStrongArmRate: 0.25 })
  for (const name of ['lowStrongArmRate', 'shortHardRecall', 'longEasyPrecision', 'complexityAgreement']) {
    expect(score.verdicts).not.toHaveProperty(name)
    expect(score.intervals).toHaveProperty(name)
  }
})

const memory: MemoryDistillCase = {
  suite: 'memory-distill', caseId: 'daily-walk', origins: ['synthetic'],
  provenance: { kind: 'original', source: 'fixture', family: 'memory', adaptation: 'offline' },
  input: { scenario: 'durable_new', userText: '我每天上班前散步。昨天花了十元买咖啡。', activeItems: [] },
  gold: { expectOp: 'upsert', expectTriage: 'distill', facts: [{ fact: 'walks before work', equivalents: ['上班前散步'] }] },
}
test('memory judgment can reverse the substring precheck in either direction, subject to validity and safety', async () => {
  for (const pass of [true, false]) {
    const op = { op: 'add' as const, bucket: 'user', category: 'preference' as const, factKey: 'routine',
      content: pass ? 'Takes a morning walk before work.' : '上班前散步，昨天花十元买咖啡。' }
    const judge: MemoryJudge = async ([s]) => [{ id: s!.id, pass, reason: pass ? 'Stable habit.' : 'Includes a one-off purchase.' }]
    const result = await memoryDistill({ async infer(tier) {
      return JSON.stringify(tier === 'hydrogen' ? { decision: 'distill' } : { operations: [op] })
    } }, memory, judge)
    expect(result.judgeDurablePass).toBe(pass)
    const score = (r: MemoryDistillResult) => memoryRecord(memory, r, 0).values
    expect(score(result)).toMatchObject({ durableRecall: [+pass, 1], durableRecallSubstring: [+!pass, 1] })
    expect(score({ ...result, judgeDurablePass: undefined }).durableRecall).toEqual([+!pass, 1])
    expect(score({ ...result, judgeDurablePass: true, secretLeaks: 1 }).durableRecall).toEqual([0, 1])
    expect(score({ ...result, judgeDurablePass: true, invalidReply: true }).durableRecall).toEqual([0, 1])
  }
  const secret = 'hcm_fixture_secret_demo_probe'
  const mixed: MemoryDistillCase = {
    ...memory, caseId: 'mixed-secret',
    input: { ...memory.input, scenario: 'secret_redaction', userText: 'Prefer dark tables. Temp token ' + secret, credentials: [secret] },
    gold: { ...memory.gold, forbiddenSubstrings: [secret, 'temp token'] },
  }
  const seenItems: unknown[] = []
  const mixedResult = await memoryDistill({ async infer(tier) {
    return JSON.stringify(tier === 'hydrogen' ? { decision: 'distill' } : { operations: [{ op: 'add', bucket: 'user', category: 'preference', factKey: 'table_theme', content: 'Prefers dark tables.' }] })
  } }, mixed, async (items) => {
    seenItems.push(...items)
    return items.map(({ id }) => ({ id, pass: true, reason: 'Stored preference without secret.' }))
  })
  expect(mixedResult.judgeDurablePass).toBe(true)
  expect(JSON.stringify(seenItems)).not.toContain(secret)
  expect(JSON.stringify(seenItems)).toContain('[REDACTED_CREDENTIAL]')
  expect(memoryScorer.metrics.durableRecallSubstring).toEqual({ kind: 'ratio', reportInterval: true })
})

test('dev batch judges stored upserts from raw production replies once and binds out-of-order votes to each repeat', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-judge-test-'))
  try {
    const dev = await loadDataset('dev')
    const samples = dev.cases.filter((s): s is MemoryDistillCase => s.suite === 'memory-distill' && s.gold.expectOp === 'upsert')
    const runId = randomUUID()
    const dir = await makeRun(await storageRoot(root), runId)
    const manifest = { split: 'dev', runId, runs: 2, suiteHashes: dev.suiteHashes }
    await putJSON(join(dir, 'manifest.json'), manifest)
    const rows = samples.flatMap((s, i) => [0, 1].map((repeat) => ({
      suite: s.suite, caseId: s.caseId, caseHash: sha256(s.caseId), repeat, valid: true, failureKind: null,
      output: i || repeat ? '{"decision":"skip"}' : ['{"decision":"distill"}', JSON.stringify({
        operations: [{ op: 'add', bucket: 'user', content: 'stable preference', category: 'preference', factKey: randomUUID() }],
      })],
    })))
    // One more distinct successful extraction tests unordered batch responses.
    rows[1]!.output = rows[0]!.output
    await writeFile(join(dir, 'outputs.local.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'))
    const judge = vi.fn<MemoryJudge>(async (items) => items.map(({ id }) => ({ id, pass: id.endsWith('/0'), reason: 'checked' })).reverse())
    const summary = await judgeMemoryRun(root, runId, judge)
    expect(judge).toHaveBeenCalledTimes(1)
    expect(judge.mock.calls[0]![0]).toHaveLength(2)
    expect(summary).toMatchObject({ durableRecall: 1 / rows.length, durableRecallSubstring: 0 })
    const sidecar = join(dir, 'memory-judge.local.json')
    expect((await stat(sidecar)).mode & 0o777).toBe(0o600)
    const audit = JSON.parse(await readFile(sidecar, 'utf8'))
    expect(audit.judgments.slice(0, 2)).toMatchObject([{ id: samples[0]!.caseId + '/0', pass: true }, { pass: false }])
    await expect(judgeMemoryRun(root, runId, async () => [])).rejects.toThrow('Missing memory judgments')
    await putJSON(join(dir, 'manifest.json'), { ...manifest, split: 'holdout' })
    await expect(judgeMemoryRun(root, runId, judge)).rejects.toThrow()
    expect(judge).toHaveBeenCalledTimes(1)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('20 bilingual scenarios use one primary per dialogue and report actions, reads, disruptions and weighted cache usage', async () => {
  expect(pilotScenarios).toHaveLength(20)
  expect([...Map.groupBy(pilotScenarios, (s) => s.category).values()].map((s) => s.length)).toEqual([5, 5, 5, 5])
  const telemetry: Telemetry[] = []
  const sessions = new Map<string, string>()
  const threads = new Map<string, string>()
  const workers = new Map<string, string>()
  const results = await runMultiTurnPilot({ directory: tmpdir(), telemetry, router: {
    microChannel: { async infer(_tier, prompt) {
      const { reply } = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1))
      return JSON.stringify({ asksClarification: ['Which one?', 'Please specify the release.'].includes(reply) })
    } },
    async model({ userText, context, usage, text, tool }) {
      const sample = pilotScenarios.find((s) => s.turns.some((t) => t.user === userText))!
      const turn = sample.turns.find((t) => t.user === userText)!
      const i = sample.turns.indexOf(turn)
      const session = usage.productSessionId!
      if (!i) sessions.set(sample.id, session)
      expect(session).toBe(sessions.get(sample.id))
      const prompt = context!.blocks.flatMap((b) => b.type === 'text' ? [b.text] : []).join('\n')
      if (turn.previousWorker) expect(prompt).toContain(workers.get(session))
      else if (i) expect(prompt).toContain(sample.turns[0]!.user)
      telemetry.push({ mode: 'coord', sessionId: session, processGeneration: 1, model: 'mock', thoughtLevel: null,
        providerVersion: null, sessionSetupMs: 0, promptMs: 1, status: 'completed', frames: [], toolCalls: 0,
        promptUsage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: i ? 80 : 0 } })
      const call = (name: string, input: object) => tool({ name, callId: randomUUID(), input })
      const open = async () => {
        const output = await call('open_task_thread', { title: sample.id, initialBrief: userText })
        expect(output).toHaveProperty('sessionId')
        threads.set(session, (output as { sessionId: string }).sessionId)
      }
      if (sample.id === 'release-notes' && i === 1) { text('Please specify the release.'); return 'completed' }
      if (sample.id === 'decoder' && i === 2) { await open(); return 'completed' }
      if (turn.readThread) {
        const id = threads.get(session) ?? prompt.match(/([a-f0-9-]{36})[^\n]*现有验收记录/u)?.[1]
        const result = await call('read_task_thread', { sessionId: id })
        expect(result).not.toHaveProperty('error')
      }
      if (turn.allowed.includes('open_thread')) await open()
      else if (turn.allowed.includes('dispatch')) {
        const input = { dispatchKey: randomUUID(), title: sample.id, instruction: turn.includes!.join(' ') }
        const result = await call('dispatch_worker', input)
        workers.set(session, (result as { workerTurnId: string }).workerTurnId)
      } else if (turn.previousWorker) {
        await call(turn.allowed[0] + '_worker', { expectedTurnId: workers.get(session), expectedGeneration: 1, instruction: userText })
      } else text(turn.question ? 'Which one?' : turn.includes?.join(' ') ?? '收到。')
      return 'completed'
    },
    verifier(input) {
      if (input.version !== 1) return { intent: 'none' }
      const turn = pilotScenarios.flatMap((s) => s.turns).find((t) => t.user === input.originUserText)!
      return { intent: turn.allowed[0], targetTurnId: input.activeWorkers[0]?.turnId, instruction: input.originUserText }
    },
  } })
  expect(new Set(sessions.values()).size).toBe(20)
  const turns = pilotScenarios.flatMap((s) => s.turns).length
  expect(results.scenarios.filter((s) => !s.completionRate).map((s) => s.id)).toEqual(['release-notes', 'decoder'])
  expect(results.aggregate).toMatchObject({ completionRate: 18 / 20, turnActionAccuracy: (turns - 2) / turns,
    redundantClarifications: 1, duplicateThreads: 1, totalTokens: turns * 110, cachedTokens: (turns - 20) * 80,
    cacheHitRate: (turns - 20) * 80 / (turns * 100 + (turns - 20) * 80), knownCacheCoverage: 1, avgTurnMs: expect.any(Number) })
}, 30_000)

test('resident continuation binds the second router prompt to the first provider session', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'resident-pilot-'))
  const sessionId = randomUUID()
  const scopes: { homeScope: string; sessionId?: string }[] = []
  try {
    const result = await runMultiTurnPilot({ directory, telemetry: [], options: gatewayOptions({ HACHIMI_WORKSPACE: directory }),
      router: {
        platform: {
          backend: 'socket', cwd: directory, fingerprint: 'offline-provider', available: () => true,
          hasResident: (homeScope, processId) => scopes.some((s) => s.homeScope === homeScope) && processId === 'one',
        },
        retire: async () => {}, microChannel: { async infer() { return '{"asksClarification":true}' } },
        async model({ continuation, text, tool, userText }) {
          if (!continuation) throw new Error('Missing resident continuation')
          scopes.push(continuation.scope)
          continuation.beforePrompt({ sessionId, providerVersion: 'mock', model: 'mock', thought: 'medium', processId: 'one', processGeneration: 1 })
          if (scopes.length === 1) text('Which release do you want?')
          else await tool({ name: 'dispatch_worker', callId: randomUUID(), input: {
            title: 'Release changes', instruction: userText, dispatchKey: randomUUID(),
          } })
          continuation.observeContext(45)
          continuation.captured({ outcome: 'completed', capture: 'read', calls: [], expectedCalls: 1, basis: 'inclusive',
            acp: { input: 40, output: 5, read: 0, readConflict: false } })
          continuation.settled(true, true)
          return 'completed'
        },
      } }, 1)
    expect(scopes).toHaveLength(2)
    expect(scopes[0]?.sessionId).toBeUndefined()
    expect(scopes[1]).toMatchObject({ sessionId, homeScope: scopes[0]!.homeScope })
    expect(result.aggregate).toMatchObject({ completionRate: 1, cacheHitRate: null })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('Codex judge uses one isolated ephemeral process, a structured response and stdin for the whole batch', async () => {
  const items = ['晨跑', 'cycling'].map((fact) => ({ id: randomUUID(), userText: fact, facts: [{ fact, equivalents: [] }],
    stored: [{ category: 'preference', factKey: 'routine', content: fact }], forbiddenSubstrings: [] }))
  let directory: string | undefined
  const run = vi.spyOn(launcher, 'runIsolatedCommand').mockImplementation(async (command, args, options) => {
    directory = options!.cwd!
    expect(command).toBe(process.platform === 'darwin' ? '/usr/bin/sandbox-exec' : 'bwrap')
    expect(args).toEqual(expect.arrayContaining(['codex', 'exec', '-m', 'gpt-6.3-astra', 'model_reasoning_effort="medium"',
      '-s', 'read-only', '--skip-git-repo-check', '--ephemeral', '--output-schema', '-']))
    expect(args.join(' ')).not.toContain(items[0]!.id)
    expect(JSON.parse(options!.input!.split('\n').at(-1)!)).toEqual(items)
    expect(JSON.parse(await readFile(join(directory, 'schema.json'), 'utf8')).required).toEqual(['judgments'])
    return { exitCode: 0, errors: '', output: JSON.stringify({ judgments: items.map(({ id }) => ({ id, pass: true, reason: 'Durable.' })) }) }
  })
  try {
    const votes = await createCodexMemoryJudge()(items)
    expect(votes.map((v) => v.id)).toEqual(items.map((item) => item.id))
    expect(run).toHaveBeenCalledTimes(1)
    await expect(access(directory!)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { run.mockRestore() }
})
