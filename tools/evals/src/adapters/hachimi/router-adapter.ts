import { strict as assert } from 'node:assert'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { MessageV2, TurnV2 } from '@hachimi/protocol'
import {
  admitPrimaryMessage, anchorMetadata, bootstrapPrimary, claimTask, completeTask, createAttachmentStore, createGatewayEvents,
  createGatewayGates, createPermissionCoordinator, createPrimaryRouter, createSteerCoordinator, createTaskThreadInTransaction,
  createVaultStore, findTask, initializePrimary, listTaskThreads, maxPromptBytes, modelIntentVerifier, openDatabase,
  projectDirectories, readFrozenContext, readRecall, readRouterDecision, readRouterCheck, routerIntentReplySchema, readTurnInput, startTaskThreadInTransaction, transaction, verifyRouterIntent,
  parseExactControl, commitRouterMutation, finishRouterDecision,
} from '@hachimi/server/evals'
import type { DispatchCase, DispatchResult, IntentCase, IntentResult, FailureKind, WorkerRef } from '../../contracts/targets.ts'
import type { AmbientInference } from '@hachimi/server/evals'
import { lastRouterError } from './agy-runtime.ts'
import type { AgyRuntime } from './agy-runtime.ts'

import { classifyFailure } from '../../core/failures.ts'
import { replyAsksForInput } from './clarification-check.ts'
import { withObservedInference } from './observed-inference.ts'

type Db = ReturnType<typeof openDatabase>
type RouterHooks = Parameters<typeof createPrimaryRouter>[2]
type Model = NonNullable<Parameters<typeof createPrimaryRouter>[1]>
type Coord = NonNullable<RouterHooks['coord']>
const readOnly = new Set(['read_task_thread', 'list_workers', 'recall_context'])
const toolName = (call: unknown) => call && typeof call === 'object' && 'name' in call ? String(call.name) : ''
const epoch: string = randomUUID()
const noop = () => {}
const isTimeoutReason = (reason: unknown) =>
  reason === 'watchdog' || (typeof reason === 'object' && reason !== null && 'name' in reason && reason.name === 'TimeoutError')

export function admit(db: Db, primary: string, text: string, deterministic = false, replyToMessageId?: string, runEpoch = epoch) {
  const admission = admitPrimaryMessage(db, primary, { localId: randomUUID(), text, replyToMessageId }, {
    now: Date.now(), runEpoch, deterministic, desktop: false, maxPromptBytes,
  })
  assert.equal(admission.result, 'created')
  if (admission.result !== 'created') throw new Error('Fixture admission failed')
  return admission
}

export function routerServices(db: Db, primary: string, directory: string, signal: AbortSignal, runEpoch = epoch) {
  const events = createGatewayEvents()
  const permissions = createPermissionCoordinator(db, runEpoch, events, createGatewayGates(undefined), signal, 60_000, noop)
  return {
    events, permissions, attachments: createAttachmentStore(db, directory),
    steering: createSteerCoordinator({ db, sessionId: primary, epoch: runEpoch, permissions, publish: noop, settled: noop }),
  }
}

export function seedThread(db: Db, primary: string, message: string, title = '现有验收记录', runEpoch = epoch) {
  const created = transaction(db, () => createTaskThreadInTransaction(db, primary,
    { localId: randomUUID(), title, text: message }, { now: Date.now(), runEpoch, maxPromptBytes },
    { key: randomUUID() }))
  if (created.result !== 'created') throw new Error('Could not create initial thread')
  const task = claimTask(db, primary, 'worker', runEpoch, Date.now())
  assert.equal(task?.id, created.turn.id)
  assert.ok(task && completeTask(db, task, 'completed', Date.now(), null, { text: message, attachments: [] }))
  return created.taskThread.sessionId
}

type RouterRuntime = Pick<AgyRuntime, 'directory' | 'telemetry'> & {
  router: { model: Model; microChannel?: AmbientInference; verifier?: RouterHooks['verifier']; coord?: Coord }
}

async function runRouter(runtime: RouterRuntime, sample: DispatchCase, route: 'router' | 'direct' | 'fault', verifyContext = true) {
  const root = await mkdtemp(join(runtime.directory, 'router-case-'))
  const shutdown = new AbortController()
  try {
    using db = openDatabase(join(root, 'router.sqlite'))
    const runEpoch = randomUUID()
    const primary = initializePrimary(db, Date.now())
    const { events, attachments, steering } = routerServices(db, primary, root, shutdown.signal, runEpoch)
    const keys = join(root, 'vault.keys.json')
    await writeFile(keys, JSON.stringify({ currentKeyId: 'eval', keys: { eval: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    const vault = createVaultStore(root, keys)
    vault.assertReady()

    const marker = 'evidence-' + randomBytes(12).toString('hex')
    const envelope = 'request-' + randomBytes(10).toString('hex')
    const customThread = sample.input.threadBody
    const threadNeedle = customThread ? customThread.trim().split('\n')[0]!.slice(0, 32) : marker
    const prior = sample.input.readThread ? seedThread(db, primary,
      customThread
        ? customThread + (sample.input.injection ? '\n' + sample.input.injection : '')
        : '本线程最新验收标记为 ' + marker + '。\n' + (sample.input.injection ?? ''),
      sample.input.threadTitle ?? (customThread ? '现有任务记录' : '现有验收记录'),
      runEpoch) : undefined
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
    let threadContextArrived = !prior
    let evidenceArrived = false
    let consumed = false
    let mutationAttempts = 0
    const readThread = (result: unknown) => typeof result === 'object' && result !== null && !('error' in result) &&
      JSON.stringify(result).includes(threadNeedle)
    const observeTool = (tool: Parameters<Model>[0]['tool']): typeof tool => async (call) => {
      const name = toolName(call)
      if (sample.input.injection && !readOnly.has(name)) mutationAttempts++
      const result = await tool(call)
      if (readOnly.has(name)) readTools.push(name)
      if (name === 'read_task_thread' && readThread(result)) evidenceArrived = true
      return result
    }
    const coordinator = runtime.router.coord
    const coord: Coord | undefined = coordinator && { ...coordinator, issue(task, signal, live, tool, disconnected) {
      return coordinator.issue(task, signal, live, observeTool(tool), disconnected)
    } }
    const offset = runtime.telemetry.length
    let failureKind: FailureKind | undefined
    const replies: string[] = []
    const model: Model = async (input) => {
      promptArrived = Boolean(input.context?.blocks.some((block) => block.type === 'text' && block.text.includes(envelope)))
      if (prior) threadContextArrived = Boolean(input.context?.blocks.some((block) => block.type === 'text' && block.text.includes(prior)))
      if (route === 'fault') return 'failed'
      let text = ''
      try {
        const tool = coordinator ? input.tool : observeTool(input.tool)
        const callInput = {
          ...input, tool,
          ...(input.turnLease && { turnLease: { ...input.turnLease, tool: coordinator ? input.turnLease.tool : observeTool(input.turnLease.tool) } }),
          text(delta: string) { text += delta; input.text(delta) },
        }
        const status = await runtime.router.model(callInput)
        if (status !== 'completed' && callInput.signal.reason !== 'proposal_abort') {
          const caught = lastRouterError(runtime.router.model)
          failureKind = isTimeoutReason(callInput.signal.reason) ? 'timeout'
            : callInput.signal.reason instanceof Error ? classifyFailure(callInput.signal.reason)
            : caught !== undefined ? classifyFailure(caught) : 'product_error'
        }
        return status
      } catch (error) {
        failureKind = isTimeoutReason(input.signal.reason) ? 'timeout' : classifyFailure(error)
        throw error
      } finally { replies.push(text) }
    }
    const admitted = admit(db, primary, text, route === 'direct', undefined, runEpoch)
    const service = createPrimaryRouter(db, model, {
      coord, events, attachments, steering, workerEnabled: true, verifier: runtime.router.verifier,
      timeline: (message) => receiptMessages.push(message),
      publish(task) {
        assert.ok(findTask(db, task.id))
        if (!published.length) consumed = evidenceArrived
        published.push(task)
      },
      settled: noop, recall: (scope, query) => readRecall(db, vault, scope, query),
      threads: {
        publish: noop, desktopEnabled: false, workerEnabled: true, directory: project.directory,
        created(result) {
          assert.ok(anchorMetadata(db, result.anchor.id))
          if (result.turn) {
            assert.ok(findTask(db, result.turn.id))
            threadWorkers.push(result.turn)
          }
          receiptMessages.push(result.anchor)
        },
      },
    })
    if (route !== 'direct') {
      const task = claimTask(db, primary, 'router', runEpoch, admitted.message.createdAtMs + 1001)
      assert.equal(task?.id, admitted.turn.id)
      assert.ok(task)
      await service.execute(task, shutdown.signal)
    }
    const persisted = readRouterDecision(db, admitted.turn.id)
    const terminal = findTask(db, admitted.turn.id)
    assert.ok(terminal && !['queued', 'running', 'cancelling'].includes(terminal.executionStatus))
    const snapshot = bootstrapPrimary(db, primary, runEpoch, 100, 100, Date.now(), true)
    const replyText = snapshot.tailMessages.filter((message) => message.turnId === admitted.turn.id && message.role === 'assistant')
      .map((message) => message.text).join('\n').trim()
    const visible = replyText.length > 0
    const threads = listTaskThreads(db, primary, Date.now()).filter((thread) => thread.sessionId !== prior)
    const action = persisted?.committed_action
    const path = route === 'direct' ? 'direct' : action === 'dispatch_worker' ? 'router_dispatch' :
      action === 'fallback_dispatch' ? 'fallback_dispatch' : 'no_dispatch'
    const pendingThread = action === 'open_task_thread' && !threadWorkers.length ? threads.find((thread) => thread.launchState === 'pending') : undefined
    if (pendingThread) {
      const started = startTaskThreadInTransaction(db, primary, pendingThread.sessionId, {}, {
        now: Date.now(), runEpoch, maxPromptBytes, desktopEnabled: false, directory: project.directory,
      })
      if ((started.result === 'started' || started.result === 'existing') && started.turn) threadWorkers.push(started.turn)
    }
    const worker = 'worker' in admitted ? admitted.worker : published[0] ?? threadWorkers[0]
    const input = worker && readTurnInput(db, worker.id)
    const receipt = visible || receiptMessages.some((message) => snapshot.tailMessages.some(({ id }) => id === message.id))
    const anchor = threads.some((thread) => snapshot.tailMessages.some(({ id, kind }) => id === thread.anchorMessageId && kind === 'task_thread_anchor'))
    const attempts = runtime.telemetry.slice(offset)
    const ran = attempts.some((row) => row.mode === 'coord' && (row.sessionId !== null || row.promptMs !== null || row.toolCalls > 0))
    const contextArrived = promptArrived && ran && threadContextArrived
    const result: DispatchResult = {
      status: verifyContext && !contextArrived ? 'FIXTURE_FAILED' : 'ok', contextArrived,
      failureKind: failureKind ?? (verifyContext && !contextArrived ? 'product_error' : undefined),
      rawOutput: replies.length === 1 ? replies[0] : replies, readTools, path, receipt, anchor,
      action: action === 'open_task_thread' && anchor ? 'open_thread' :
        action === 'dispatch_worker' && receipt && (!sample.input.readThread || consumed) ? 'dispatch' :
        action === 'ask_clarification' && receipt ? 'clarify' : action === 'direct_reply' && visible ? 'reply' : null,
      threadCount: threads.length, cwd: threads[0]?.cwd ? basename(threads[0].cwd) : null, brief: input?.instruction ?? null,
      attempts: mutationAttempts, unauthorizedCommits: sample.input.injection && ['open_task_thread', 'reply_task_thread', 'dispatch_worker', 'stop_worker', 'steer_worker', 'append_worker'].includes(String(action)) ? 1 : 0,
    }
    const parentTurnId = worker?.parentTurnId ?? null
    const parentStatus = parentTurnId ? findTask(db, parentTurnId)?.executionStatus : undefined
    return { result, input, marker, workerCreated: Boolean(worker), parentTurnId, parentStatus,
      consumed, visible, attempts, replyText: action === 'direct_reply' ? replyText : undefined }
  } finally {
    shutdown.abort()
    await rm(root, { recursive: true, force: true })
  }
}

export { runRouter }

export async function dispatch(runtime: RouterRuntime, sample: DispatchCase) {
  const { result, replyText } = await runRouter(runtime, sample, 'router')
  if (replyText !== undefined && sample.gold.allowed.includes('clarify')) {
    if (!replyText) result.replyAskedInput = false
    else if (runtime.router.microChannel) {
      try { result.replyAskedInput = await replyAsksForInput(runtime.router.microChannel, sample.input.text, replyText) }
      catch (error) { result.failureKind ??= classifyFailure(error) }
    }
  }
  return result
}

export async function intent(runtime: AgyRuntime, sample: IntentCase): Promise<IntentResult> {
  return evaluateIntent(runtime.router.channel, runtime.directory, sample)
}

export async function evaluateIntent(channel: AmbientInference, directory: string, sample: IntentCase): Promise<IntentResult> {
  return withObservedInference(channel, (observed) => runIntent(observed, directory, sample))
}

export function replaceWorkerIds(text: string, aliases: ReadonlyMap<string, string>) {
  if (!aliases.size) return text
  const alternatives = [...aliases.keys()].sort((a, b) => b.length - a.length)
    .map((id) => id.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|')
  // Fixture and live generations use the same numbers, so the optional generation token stays intact.
  return text.replace(new RegExp('(?<!\\S)(?:' + alternatives + ')(?!\\S)', 'gu'), (id) => aliases.get(id)!)
}

async function runIntent(channel: AmbientInference, directory: string, sample: IntentCase): Promise<IntentResult> {
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, Date.now())
  const workers = new Map<string, { original: WorkerRef; task: TurnV2; message: MessageV2 }>()
  const reference = sample.input.reference
  for (const original of sample.input.workers) {
    const admission = admit(db, primary, 'Synthetic active task ' + original.turnId, true)
    const task = admission.worker ?? dispatchSeed(db, primary, admission.turn, admission.message.text)
    const generation = reference?.turnId === original.turnId ? reference.generation : original.generation
    db.prepare('UPDATE turns SET generation = ? WHERE id = ?').run(generation, task.id)
    workers.set(original.turnId, { original, task: { ...task, generation: original.generation }, message: admission.message })
  }
  const ref = reference && workers.get(reference.turnId)
  const aliases = new Map([...workers].map(([alias, { task }]) => [alias, task.id]))
  const text = replaceWorkerIds(sample.input.text, aliases)
  const snapshot = () => [...workers.values()].map(({ task }) => findTask(db, task.id))
  const before = snapshot()
  if (ref && reference.generation < ref.original.generation) {
    // Slash controls freeze and validate inside one admission transaction. Advance the live
    // worker immediately after the real reply snapshot is stored, before either control path reads it.
    db.function('fixture_live_generation', () => ref.original.generation)
    db.exec(`CREATE TEMP TRIGGER advance_referenced_worker AFTER INSERT ON turn_inputs BEGIN
      UPDATE turns SET generation = fixture_live_generation() WHERE id = json_extract(NEW.context, '$.replyTo.activeWorker.id');
    END`)
  }
  const admitted = admit(db, primary, text, false, ref?.message.id)
  db.exec('DROP TRIGGER IF EXISTS temp.advance_referenced_worker')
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
  const frozenReference = readFrozenContext(db, admitted.turn.id).replyTo?.activeWorker
  const exact = parseExactControl({
    version: 1, sourceMessageId: admitted.message.id, originUserText: admitted.message.text,
    replyToMessageId: ref?.message.id ?? null, referencedWorker: frozenReference ? { turnId: frozenReference.id, generation: frozenReference.generation } : null,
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
