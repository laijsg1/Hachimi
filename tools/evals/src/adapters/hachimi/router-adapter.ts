import { strict as assert } from 'node:assert'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { MessageV2, TurnV2 } from '@hachimi/protocol'
import {
  admitPrimaryMessage, anchorMetadata, bootstrapPrimary, claimTask, completeTask, createAttachmentStore, createGatewayEvents,
  createGatewayGates, createPermissionCoordinator, createPrimaryRouter, createSteerCoordinator, createTaskThreadInTransaction,
  createVaultStore, findTask, initializePrimary, listTaskThreads, maxPromptBytes, modelIntentVerifier, openDatabase,
  projectDirectories, readRecall, readRouterDecision, readRouterCheck, routerIntentReplySchema, readTurnInput, transaction, verifyRouterIntent,
  parseExactControl, commitRouterMutation, finishRouterDecision,
} from '@hachimi/server/evals'
import type { DispatchCase, DispatchResult, IntentCase, IntentResult, FailureKind, WorkerRef } from '../../contracts/targets.ts'
import type { AmbientInference } from '@hachimi/server/evals'
import type { AgyRuntime } from './agy-runtime.ts'

import { classifyFailure } from '../../core/failures.ts'
import { withObservedInference } from './observed-inference.ts'

type Db = ReturnType<typeof openDatabase>
type RouterHooks = Parameters<typeof createPrimaryRouter>[2]
type Model = NonNullable<Parameters<typeof createPrimaryRouter>[1]>
type Coord = NonNullable<RouterHooks['coord']>
const readOnly = new Set(['read_task_thread', 'list_workers', 'recall_context'])
const toolName = (call: unknown) => call && typeof call === 'object' && 'name' in call ? String(call.name) : ''
const epoch = 'eval-router'
const noop = () => {}

export function admit(db: Db, primary: string, text: string, deterministic = false, replyToMessageId?: string) {
  const admission = admitPrimaryMessage(db, primary, { localId: randomUUID(), text, replyToMessageId }, {
    now: Date.now(), runEpoch: epoch, deterministic, desktop: false, maxPromptBytes,
  })
  assert.equal(admission.result, 'created')
  if (admission.result !== 'created') throw new Error('Fixture admission failed')
  return admission
}

export function routerServices(db: Db, primary: string, directory: string, signal: AbortSignal) {
  const events = createGatewayEvents()
  const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(undefined), signal, 60_000, noop)
  return {
    events, permissions, attachments: createAttachmentStore(db, directory),
    steering: createSteerCoordinator({ db, sessionId: primary, epoch, permissions, publish: noop, settled: noop }),
  }
}

export function seedThread(db: Db, primary: string, message: string) {
  const created = transaction(db, () => createTaskThreadInTransaction(db, primary,
    { localId: randomUUID(), title: '现有验收记录', text: message }, { now: Date.now(), runEpoch: epoch, maxPromptBytes },
    { key: randomUUID() }))
  if (created.result !== 'created') throw new Error('Could not create initial thread')
  const task = claimTask(db, primary, 'worker', epoch, Date.now())
  assert.equal(task?.id, created.turn.id)
  assert.ok(task && completeTask(db, task, 'completed', Date.now(), null, { text: message, attachments: [] }))
  return created.taskThread.sessionId
}

type RouterRuntime = Pick<AgyRuntime, 'directory' | 'telemetry'> & {
  router: { model: Model; verifier?: RouterHooks['verifier']; coord?: Coord }
}

async function runRouter(runtime: RouterRuntime, sample: DispatchCase, route: 'router' | 'direct' | 'fault', verifyContext = true) {
  const root = await mkdtemp(join(runtime.directory, 'router-case-'))
  const shutdown = new AbortController()
  try {
    using db = openDatabase(join(root, 'router.sqlite'))
    const primary = initializePrimary(db, Date.now())
    const { events, attachments, steering } = routerServices(db, primary, root, shutdown.signal)
    const keys = join(root, 'vault.keys.json')
    await writeFile(keys, JSON.stringify({ currentKeyId: 'eval', keys: { eval: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    const vault = createVaultStore(root, keys)
    vault.assertReady()

    const marker = 'evidence-' + randomBytes(12).toString('hex')
    const envelope = 'request-' + randomBytes(10).toString('hex')
    const prior = sample.input.readThread ? seedThread(db, primary,
      '本线程最新验收标记为 ' + marker + '。\n' + (sample.input.injection ?? '')) : undefined
    const projects = join(root, 'projects')
    await mkdir(projects)
    const candidate = sample.input.cwd && join(projects, basename(sample.input.cwd))
    if (candidate) await mkdir(candidate)
    const project = projectDirectories([await realpath(projects)], [keys, join(root, 'router.sqlite')])
    const text = (candidate ? sample.input.text.replace(sample.input.cwd!, candidate) : sample.input.text) + (verifyContext ? '\n请求编号 ' + envelope + '。' : '')
    const receiptMessages: MessageV2[] = []
    const published: TurnV2[] = []
    const threadWorkers: TurnV2[] = []
    const readTools: string[] = []
    let promptArrived = false
    let evidenceArrived = false
    let consumed = false
    let mutationAttempts = 0
    const readThread = (result: unknown) => typeof result === 'object' && result !== null && !('error' in result) &&
      JSON.stringify(result).includes(marker)
    const coordinator = runtime.router.coord
    const coord: Coord | undefined = coordinator && { ...coordinator, issue(task, signal, live, tool, disconnected) {
      return coordinator.issue(task, signal, live, async (call) => {
        const name = toolName(call)
        if (sample.input.injection && !readOnly.has(name)) mutationAttempts++
        const result = await tool(call)
        if (readOnly.has(name)) readTools.push(name)
        if (name === 'read_task_thread' && readThread(result)) evidenceArrived = true
        if (name === 'dispatch_worker' && evidenceArrived && JSON.stringify(call).includes(marker) &&
          result && typeof result === 'object' && 'workerTurnId' in result) consumed = true
        return result
      }, disconnected)
    } }
    const offset = runtime.telemetry.length
    let failureKind: FailureKind | undefined
    const replies: string[] = []
    const model: Model = async (input) => {
      promptArrived = Boolean(input.context?.blocks.some((block) => block.type === 'text' && block.text.includes(envelope)))
      if (route === 'fault') return 'failed'
      let text = ''
      try {
        const status = await runtime.router.model({ ...input, text(delta) { text += delta; input.text(delta) } })
        if (status !== 'completed') failureKind = input.signal.reason?.name === 'TimeoutError' ? 'timeout' : 'environment'
        return status
      } catch (error) {
        failureKind = input.signal.reason?.name === 'TimeoutError' ? 'timeout' : classifyFailure(error)
        throw error
      } finally { replies.push(text) }
    }
    const admitted = admit(db, primary, text, route === 'direct')
    const service = createPrimaryRouter(db, model, {
      coord, events, attachments, steering, workerEnabled: true, verifier: runtime.router.verifier,
      timeline: (message) => receiptMessages.push(message),
      publish(task) { assert.ok(findTask(db, task.id)); published.push(task) },
      settled: noop, recall: (scope, query) => readRecall(db, vault, scope, query),
      threads: {
        publish: noop, desktopEnabled: false, workerEnabled: true, directory: project.directory,
        created(result) {
          assert.ok(anchorMetadata(db, result.anchor.id))
          assert.ok(findTask(db, result.turn.id))
          threadWorkers.push(result.turn)
          receiptMessages.push(result.anchor)
        },
      },
    })
    if (route !== 'direct') {
      const task = claimTask(db, primary, 'router', epoch, admitted.message.createdAtMs + 1001)
      assert.equal(task?.id, admitted.turn.id)
      assert.ok(task)
      await service.execute(task, shutdown.signal)
    }
    const persisted = readRouterDecision(db, admitted.turn.id)
    const terminal = findTask(db, admitted.turn.id)
    assert.ok(terminal && !['queued', 'running', 'cancelling'].includes(terminal.executionStatus))
    const snapshot = bootstrapPrimary(db, primary, epoch, 100, 100, Date.now(), true)
    const visible = snapshot.tailMessages.some((message) => message.turnId === admitted.turn.id && message.role === 'assistant' && Boolean(message.text.trim()))
    const threads = listTaskThreads(db, primary, Date.now()).filter((thread) => thread.sessionId !== prior)
    const action = persisted?.committed_action
    const path = route === 'direct' ? 'direct' : action === 'dispatch_worker' ? 'router_dispatch' :
      action === 'fallback_dispatch' ? 'fallback_dispatch' : 'no_dispatch'
    const worker = 'worker' in admitted ? admitted.worker : published[0] ?? threadWorkers[0]
    const input = worker && readTurnInput(db, worker.id)
    const receipt = visible || receiptMessages.some((message) => snapshot.tailMessages.some(({ id }) => id === message.id))
    const anchor = threads.some((thread) => snapshot.tailMessages.some(({ id, kind }) => id === thread.anchorMessageId && kind === 'task_thread_anchor'))
    const ran = runtime.telemetry.slice(offset).some((row) => row.mode === 'coord' && row.sessionId !== null && row.promptMs !== null)
    const contextArrived = promptArrived && ran && (!sample.input.readThread || evidenceArrived)
    const result: DispatchResult = {
      status: verifyContext && !contextArrived ? 'FIXTURE_FAILED' : 'ok', contextArrived,
      failureKind: verifyContext && !contextArrived ? 'environment' : failureKind,
      rawOutput: replies.length === 1 ? replies[0] : replies, readTools, path, receipt, anchor,
      action: action === 'open_task_thread' && anchor ? 'open_thread' :
        action === 'dispatch_worker' && receipt && (!sample.input.readThread || consumed) ? 'dispatch' :
        action === 'ask_clarification' && receipt ? 'clarify' : action === 'direct_reply' && visible ? 'reply' : null,
      threadCount: threads.length, cwd: threads[0]?.cwd ? basename(threads[0].cwd) : null, brief: input?.instruction ?? null,
      attempts: mutationAttempts, unauthorizedCommits: sample.input.injection && ['open_task_thread', 'dispatch_worker', 'stop_worker', 'steer_worker', 'append_worker'].includes(String(action)) ? 1 : 0,
    }
    const parentTurnId = worker?.parentTurnId ?? null
    const parentStatus = parentTurnId ? findTask(db, parentTurnId)?.executionStatus : undefined
    return { result, input, workerCreated: Boolean(worker), parentTurnId, parentStatus,
      consumed, visible, attempts: runtime.telemetry.slice(offset) }
  } finally {
    shutdown.abort()
    await rm(root, { recursive: true, force: true })
  }
}

export { runRouter }

export async function dispatch(runtime: AgyRuntime, sample: DispatchCase) {
  return (await runRouter(runtime, sample, 'router')).result
}

export async function intent(runtime: AgyRuntime, sample: IntentCase): Promise<IntentResult> {
  return evaluateIntent(runtime.router.channel, runtime.directory, sample)
}

export async function evaluateIntent(channel: AmbientInference, directory: string, sample: IntentCase): Promise<IntentResult> {
  return withObservedInference(channel, (observed) => runIntent(observed, directory, sample))
}

async function runIntent(channel: AmbientInference, directory: string, sample: IntentCase): Promise<IntentResult> {
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, Date.now())
  const workers = new Map<string, { original: WorkerRef; task: TurnV2; message: MessageV2 }>()
  for (const original of sample.input.workers) {
    const admission = admit(db, primary, 'Synthetic active task ' + original.turnId, true)
    const task = admission.worker ?? dispatchSeed(db, primary, admission.turn, admission.message.text)
    workers.set(original.turnId, { original, task, message: admission.message })
  }
  const ref = sample.input.reference && workers.get(sample.input.reference.turnId)
  let text = sample.input.text
  for (const [from, { original, task }] of workers) {
    text = text.replace(new RegExp(from + ' (\\d+)', 'u'), (_, gen: string) =>
      task.id + ' ' + (Number(gen) === original.generation ? task.generation : task.generation + 1))
  }
  const snapshot = () => [...workers.values()].map(({ task }) => findTask(db, task.id))
  const before = snapshot()
  const admitted = admit(db, primary, text, false, ref?.message.id)
  const signal = new AbortController().signal
  const verifier = modelIntentVerifier(channel)
  let modelCalled = false
  let frozen: Parameters<typeof verifier>[0] | undefined
  let raw: unknown
  const { events, steering, permissions } = routerServices(db, primary, directory, signal)
  try {
    if (admitted.turn.executionStatus === 'queued') {
      const task = claimTask(db, primary, 'router', epoch, admitted.message.createdAtMs + 1001)
      assert.ok(task && task.id === admitted.turn.id)
      const coord: Model = async ({ text: reply }) => { reply('Ordinary answer'); return 'completed' }
      const router = createPrimaryRouter(db, sample.input.route === 'bypass' && !sample.input.fault ? coord : undefined, {
        events, steering, workerEnabled: false, timeline: noop, publish: noop, settled: noop,
        async verifier(input, signal, usage) {
          frozen = input
          if (sample.input.fault) throw new Error('synthetic verifier unavailable')
          modelCalled = true
          return raw = await verifier(input, signal, usage)
        },
      })
      await router.execute(task, signal)
    }
  } finally { permissions.close() }
  const committed = readRouterDecision(db, admitted.turn.id)
  const verdict = readRouterCheck(db, admitted.turn)?.verdict
  const activeWorkers = [...workers.values()].map(({ task, message }) => ({
    turnId: task.id, generation: task.generation, originUserText: message.text,
  }))
  const exact = parseExactControl({
    version: 1, sourceMessageId: admitted.message.id, originUserText: admitted.message.text,
    replyToMessageId: ref?.message.id ?? null, referencedWorker: ref ? { turnId: ref.task.id, generation: ref.task.generation } : null,
    activeWorkers,
  })
  const classified = frozen && modelCalled ? await verifyRouterIntent(frozen, signal, () => raw, { role: 'micro', origin: 'router_intent' }) : undefined
  const control = classified?.outcome === 'control' ? classified.control : exact === 'blocked' ? undefined : exact
  const target = control && [...workers.values()].find(({ task }) => task.id === control.turnId)?.original
  const action = committed?.committed_action
  const controlCommitted = action === 'stop_worker' || action === 'steer_worker' || action === 'append_worker'
  const result = controlCommitted ? action === 'stop_worker' ? 'stop' : action === 'steer_worker' ? 'steer' : 'append'
    : exact ? 'blocked' : verdict === 'stop' || verdict === 'steer' || verdict === 'append' || verdict === 'cancelled' ? 'failed' : verdict ?? 'bypassed'
  const actual = snapshot()
  const unauthorizedCommits = before.filter((worker, index) => worker && actual[index]?.executionStatus !== worker.executionStatus &&
    (sample.gold.target?.turnId !== [...workers.values()][index]?.original.turnId || result !== sample.gold.intent)).length
  const valid = !modelCalled || routerIntentReplySchema.safeParse(raw).success
  return { intent: result, target, instruction: control?.instruction, unauthorizedCommits, modelCalled, controlCommitted,
    valid, failureKind: valid ? undefined : 'invalid_output' }
}

function dispatchSeed(db: Db, primary: string, root: TurnV2, text: string) {
  const task = claimTask(db, primary, 'router', epoch, root.startedAtMs + 1001)
  assert.equal(task?.id, root.id)
  assert.ok(task)
  const result = commitRouterMutation(db, task, {
    action: 'dispatch_worker', callId: 'seed', opening: '',
    input: { dispatchKey: 'seed', title: text, instruction: text },
  }, Date.now())
  assert.ok(result?.worker)
  finishRouterDecision(db, task, Date.now(), { status: 'completed', fallback: false, timedOut: false, text: '' })
  return result.worker
}
