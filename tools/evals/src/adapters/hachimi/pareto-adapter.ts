import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  AdaptiveModelRouter, admitTaskThreadMessage, claimTask, completeTask, createPrimaryWorker, initializePrimary, maxPromptBytes,
  openDatabase, readEvaluationAttempts, readSessionConfig, saveSessionConfig,
} from '@hachimi/server/evals'
import type { Arm, ArmAttempt, ParetoCase, ParetoResult } from '../../contracts/targets.ts'
import { observeWorker } from './agy-runtime.ts'
import type { AgyRuntime } from './agy-runtime.ts'
import { admit, routerServices, seedThread } from './router-adapter.ts'

type Db = ReturnType<typeof openDatabase>
const epoch = 'eval-pinned'
export const candidateArms = [
  { model: 'gemini-4-neon', thought: 'medium' },
  { model: 'gemini-4-neon', thought: 'high' },
  { model: 'gemini-4-hydrogen', thought: 'low' },
  { model: 'gemini-4-carbon', thought: 'high' },
] as const satisfies readonly Arm[]

function sharedPrefix(a: string, b: string) {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  let bytes = 0
  while (bytes < Math.min(left.length, right.length) && left[bytes] === right[bytes]) bytes++
  return bytes
}

async function runPinned(runtime: AgyRuntime, db: Db, primary: string, text: string, requested: Arm, thread?: string, previousPrompt?: string) {
  const offset = runtime.telemetry.length
  const signal = AbortSignal.timeout(120_000)
  saveSessionConfig(db, { ...readSessionConfig(db), routingMode: 'pinned', model: requested.model, thoughtLevel: requested.thought })
  const admitted = thread ? admitTaskThreadMessage(db, thread, { text, localId: randomUUID() },
    { now: Date.now(), runEpoch: epoch, maxPromptBytes }) : admit(db, primary, text, true)
  assert.equal(admitted.result, 'created')
  const task = claimTask(db, primary, 'worker', epoch, Date.now())
  assert.ok(task && task.sessionId === (thread ?? primary))
  let actualPrompt = ''
  const engine = observeWorker(runtime, (prompt, isolated) => {
    assert.ok(isolated, 'Production Worker must create an isolated ACP session')
    actualPrompt = prompt
  })
  const { events, permissions, attachments } = routerServices(db, primary, runtime.directory, signal)
  const worker = createPrimaryWorker({
    db, executor: engine, events, permissions, attachments, workspace: runtime.workspace, fake: false, scopedReports: true,
    desktopAutomationEnabled: false, modelRouter: new AdaptiveModelRouter(db),
  })
  const result = await worker.execute(task, signal, { drained: true })
  const observed = runtime.telemetry.slice(offset)
  const negotiated = observed.find(({ model }) => model !== null)
  const rows = readEvaluationAttempts(db, task.id)
  const actual = negotiated?.model && negotiated.thoughtLevel !== null ? { model: negotiated.model, thought: negotiated.thoughtLevel } : null
  const ledgerMatches = rows.length === 1 && actual?.model === requested.model && actual.thought === requested.thought &&
    rows[0]?.model_id === actual.model && rows[0]?.thought_level === actual.thought && rows[0]?.routing_mode === 'pinned' &&
    Boolean(negotiated?.providerVersion) && rows[0]?.provider_version === negotiated?.providerVersion
  const reply = 'reply' in result ? result.reply : undefined
  assert.ok(completeTask(db, task, result.status, Date.now(), result.failureReason ?? null, reply))
  const attempt: ArmAttempt = {
    requested, actual, ledgerMatches, status: !ledgerMatches ? 'missing' : result.status === 'completed' ? 'completed' : 'failed',
    answer: ledgerMatches ? reply?.text ?? null : null, telemetry: observed, thread: task.sessionId,
    prefixBytes: previousPrompt !== undefined && actualPrompt ? sharedPrefix(previousPrompt, actualPrompt) : null,
  }
  return { attempt, prompt: actualPrompt }
}

export async function pinnedProbe(runtime: AgyRuntime, prompt: string, requested: Arm) {
  using db = openDatabase(':memory:')
  return (await runPinned(runtime, db, initializePrimary(db, Date.now()), prompt, requested)).attempt
}

export async function pareto(runtime: AgyRuntime, sample: ParetoCase): Promise<ParetoResult> {
  if (sample.input.kind === 'question') {
    const attempts = []
    for (const arm of candidateArms) attempts.push(await pinnedProbe(runtime, sample.input.text, arm))
    return { attempts }
  }
  const input = sample.input
  const workspace = await mkdtemp(join(runtime.directory, 'sticky-'))
  try {
    const seedPath = join(workspace, 'seed.sqlite')
    const { primary, thread } = (() => {
      using db = openDatabase(seedPath)
      const primary = initializePrimary(db, Date.now())
      return { primary, thread: seedThread(db, primary, 'Synthetic history committed before the branches. Continue the stated work.') }
    })()
    const a = candidateArms[0]
    const b = candidateArms[input.comparison === 'thought' ? 1 : 2]
    const options = { A: a, B: b }
    const sequences: NonNullable<ParetoResult['sequences']> = []
    const keys = ['AA', 'BA', 'BB', 'AB'] as const
    const balanced = Number(sample.caseId.at(-1)) % 2 ? [...keys].reverse() : keys
    for (const pair of balanced) {
      const path = join(workspace, pair + '.sqlite')
      await copyFile(seedPath, path)
      using db = openDatabase(path)
      await runtime.worker.retire()
      const first = await runPinned(runtime, db, primary, input.first, options[pair[0] === 'A' ? 'A' : 'B'], thread)
      if (input.stratum === 'fresh') await runtime.worker.retire()
      const second = await runPinned(runtime, db, primary, input.second, options[pair[1] === 'A' ? 'A' : 'B'], thread, first.prompt)
      const previous = first.attempt.telemetry[0]
      const next = second.attempt.telemetry[0]
      if (previous?.sessionId && next?.sessionId) {
        assert.notEqual(previous.sessionId, next.sessionId)
        assert.equal(previous.processGeneration === next.processGeneration, input.stratum === 'warm')
      }
      sequences.push({ pair, attempts: [first.attempt, second.attempt] })
    }
    await runtime.worker.retire()
    return { attempts: sequences.flatMap(({ attempts }) => attempts), sequences }
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
}
