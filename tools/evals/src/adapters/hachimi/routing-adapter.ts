import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  AdaptiveModelRouter, complexityTier, createTaskThreadInTransaction, initializePrimary, isStrongModelFamily,
  maxPromptBytes, openDatabase, readTurnInput, resolveModelRoutingContext, resolveRoutingChannel, seededRandom, transaction,
} from '@hachimi/server/evals'
import type { ClassifyCase, ClassificationResult, DispatchCase } from '../../contracts/targets.ts'
import { sha256 } from '../../core/dataset.ts'
import { loadModelMenuFixture } from '../../core/holdout-isolation.ts'
import { withObservedInference } from './observed-inference.ts'
import { runRouter } from './router-adapter.ts'
export { bandit } from './bandit.ts'

type RoutingRuntime = Parameters<typeof runRouter>[0] & {
  router: { channel: NonNullable<Parameters<typeof resolveModelRoutingContext>[0]> }
}
type RoutingWorker = Pick<Awaited<ReturnType<typeof runRouter>>, 'input' | 'parentTurnId' | 'parentStatus'>
const strongThought = new Set(['medium', 'high', 'deep', 'max', 'xhigh'])

async function defaultModelMenuCandidates(): Promise<Parameters<AdaptiveModelRouter['choose']>[0]> {
  const modelMenu = await loadModelMenuFixture()
  return modelMenu.capabilities.flatMap(({ modelId, thoughtLevels, multimodal, desktop }) =>
    (thoughtLevels.length ? thoughtLevels : ['']).map((thoughtLevel) => ({ modelId, thoughtLevel, multimodal, desktop })))
}

function startThread(text: string) {
  using db = openDatabase(':memory:')
  const now = Date.now()
  const primary = initializePrimary(db, now)
  const localId = randomUUID()
  const created = transaction(db, () => createTaskThreadInTransaction(db, primary, { localId, text },
    { now, runEpoch: 'eval-routing-thread', maxPromptBytes }, { key: localId }))
  if (created.result !== 'created') throw new Error('Routing thread fixture admission failed')
  return { path: 'thread' as const, workerCreated: true, input: readTurnInput(db, created.turn.id),
    parentTurnId: created.turn.parentTurnId, parentStatus: undefined, attempts: [] }
}

export async function admitClassification(runtime: Parameters<typeof runRouter>[0], sample: ClassifyCase, shared?: DispatchCase) {
  if (sample.input.route === 'thread') return startThread(sample.input.text)
  const request: DispatchCase = shared ?? {
    ...sample, suite: 'router-dispatch', input: { text: sample.input.text, contrast: 'model-routing', readThread: false },
    gold: { allowed: ['dispatch', 'reply', 'open_thread', 'clarify'] },
  }
  const admitted = await runRouter(runtime, request, sample.input.route, false)
  return { ...admitted, path: admitted.result.path }
}

const classificationReply = z.strictObject({ complexityScore: z.number().min(0).max(1) })
function validClassification(reply: string) {
  const text = /^```(?:json)?[^\S\r\n]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(reply.trim())?.[1] ?? reply
  try { return classificationReply.safeParse(JSON.parse(text)).success } catch { return false }
}

export async function classifyWorker(
  channel: RoutingRuntime['router']['channel'], sample: ClassifyCase, worker: RoutingWorker, repeat: number,
  menu?: Parameters<AdaptiveModelRouter['choose']>[0],
) {
  const resolvedMenu = menu ?? await defaultModelMenuCandidates()
  const { input, parentTurnId, parentStatus } = worker
  if (!input) return { classifierMs: null, rawOutput: null, failureKind: undefined, classification: null, strongArm: false, arm: undefined }
  let classifierMs: number | null = null
  const timed: typeof channel = { async infer(...args) {
    const start = performance.now()
    try { return await channel.infer(...args) }
    finally { classifierMs = performance.now() - start }
  } }
  const { rawOutput, failureKind, ...context } = await withObservedInference(timed, (observed) =>
    resolveModelRoutingContext(resolveRoutingChannel(parentTurnId, parentStatus, observed), input.routing, {
      instruction: input.instruction, multimodal: sample.input.multimodal ?? false,
      desktop: sample.input.desktop ?? false, browserEnabled: sample.input.browserEnabled ?? false,
    }, { role: 'micro', origin: 'routing_classify' }), validClassification)
  const seed = Number.parseInt(sha256(JSON.stringify([sample.caseId, repeat])).slice(0, 8), 16)
  using db = openDatabase(':memory:')
  const arm = new AdaptiveModelRouter(db, seededRandom(seed)).choose(resolvedMenu, context)
  return {
    classification: { complexity: complexityTier(context.complexityScore) },
    strongArm: Boolean(arm && isStrongModelFamily(arm.modelId) && strongThought.has(arm.thoughtLevel)),
    arm, rawOutput, failureKind, classifierMs,
  }
}

export async function classify(runtime: RoutingRuntime, sample: ClassifyCase, repeat = 0, shared?: DispatchCase): Promise<ClassificationResult> {
  const start = performance.now()
  const admitted = await admitClassification(runtime, sample, shared)
  const worker = await classifyWorker(runtime.router.channel, sample, admitted, repeat)
  const { path, workerCreated, attempts } = admitted
  return {
    path, workerCreated, classifierMs: worker.classifierMs, classification: worker.classification, strongArm: worker.strongArm,
    failureKind: ('result' in admitted && admitted.result.failureKind) || worker.failureKind,
    rawOutput: 'result' in admitted && admitted.result.rawOutput != null
      ? { router: admitted.result.rawOutput, classifier: worker.rawOutput } : worker.rawOutput,
    routingMs: attempts.length ? attempts.reduce((ms, row) => ms + (row.sessionSetupMs ?? 0) + (row.promptMs ?? 0), 0) : performance.now() - start,
  }
}
