import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { replyPreviewLimit } from '@hachimi/protocol'
import type { PrimaryMessageRequest, TurnV2 } from '@hachimi/protocol'
import { expect, it, vi } from 'vitest'
import { projectDirectories } from '../src/acp/project-directories.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { initializeMemory, memoryAt, readMemory } from '../src/db/memory-items.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask, findTask, readRootOpening, readTurnInput } from '../src/db/primary-tasks.ts'
import { claimRouterQueue, inspectRouterQueue } from '../src/db/router-batches.ts'
import { commitRouterMutation, finishRouterDecision, readRouterDecision } from '../src/db/router-decisions.ts'
import { workerStopWatermark } from '../src/db/task-cancellation.ts'
import { finishRouterVerification, recoverRouterDecision } from '../src/db/router-verification-commit.ts'
import { beginRouterVerification, readRouterCheck, registerRouterFallbackInTransaction } from '../src/db/router-checks.ts'
import { readRouterIntentInput } from '../src/db/router-intent-input.ts'
import { commitWorkerHandback } from '../src/db/worker-handbacks.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { insertTimelineMessage, listMessagesV2 } from '../src/db/sessions.ts'
import { beginCancellation, recoverPrimaryTasks, recordOperation, routerWatchdogTimeoutMs, settleCancellation, stalledTasks } from '../src/db/steering.ts'
import { initializePrimary, saveSessionConfig } from '../src/db/workbench-state.ts'
import { saveModelCapability } from '../src/db/model-capabilities.ts'
import { findTaskThread, patchTaskThreadConfig } from '../src/db/task-threads.ts'
import { startTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { createRouterTools } from '../src/services/router-tools.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { AdaptiveModelRouter, seededRandom } from '../src/services/adaptive-model-router.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { modelRoutingContext } from '../src/services/model-routing-context.ts'
import { verifyRouterIntent } from '../src/services/router-intent-guard.ts'
import { createTaskThreadOrchestrator } from '../src/services/task-thread-orchestrator.ts'
import { workerPrompt } from '../src/services/worker-prompt.ts'
import { seedMemoryEdits } from './support/memory.ts'
import { checkLatestReopen, removeRouterSchema } from './support/schema.ts'

const microUsage = { role: 'micro', origin: 'router_intent' } as const

function fixture(db: ReturnType<typeof openDatabase>) {
  const sessionId = initializePrimary(db, 1)
  let count = 0
  const admit = (text: string, options?: { deterministic?: boolean; desktop?: boolean; replyToMessageId?: string }) => {
    const request: PrimaryMessageRequest = { localId: String(++count), text, replyToMessageId: options?.replyToMessageId }
    const result = admitPrimaryMessage(db, sessionId, request, {
      now: 10 + count, runEpoch: 'epoch', deterministic: options?.deterministic ?? false, desktop: options?.desktop ?? false, maxPromptBytes: 10_000,
    })
    if (result.result !== 'created') throw new Error('admission failed')
    return result
  }
  const claim = (lane: 'router' | 'worker') => {
    const task = claimTask(db, sessionId, lane, 'epoch', lane === 'router' ? 1100 : 100)
    if (!task) throw new Error('task expected')
    return task
  }
  const tools = (task: TurnV2, overrides: Partial<Parameters<typeof createRouterTools>[2]> = {}) => createRouterTools(db, task, {
    maxSettledOrder: 0, source: readRouterIntentInput(db, task), signal: new AbortController().signal, opening: () => '', onMutation() {}, ...overrides,
  })
  const liveWorker = (text: string) => {
    const root = admit(text, { deterministic: true })
    if (!root.worker) {
      const coordination = claim('router')
      const result = commitRouterMutation(db, coordination, {
        action: 'dispatch_worker', callId: 'seed', opening: '', input: { dispatchKey: 'seed', title: text, instruction: text },
      }, 100)
      expect(result?.worker).toBeDefined()
      finishRouterDecision(db, coordination, 100, { status: 'completed', fallback: false, text: '', timedOut: false })
    }
    return { message: root.message, task: claim('worker') }
  }
  return { sessionId, admit, claim, tools, liveWorker, messages: () => listMessagesV2(db, sessionId, { limit: 100 }) }
}

const dispatch = { dispatchKey: 'dispatch', title: 'Title', instruction: 'Configure MCP and open a browser' }
const dispatchCall = (callId: string, input = dispatch) => ({ name: 'dispatch_worker', callId, input })
const controlCall = (task: TurnV2, instruction?: string, callId = 'control') => ({
  name: instruction === undefined ? 'stop_worker' : 'steer_worker', callId,
  input: { expectedTurnId: task.id, expectedGeneration: task.generation, ...(instruction !== undefined && { instruction }) },
})

it('migrates v10 to v11 without changing memory history or pending distillation, and restores explicit desktop authorization', () => {
  const dir = mkdtempSync(join(tmpdir(), 'router-migration-'))
  try {
    const path = join(dir, 'workbench.sqlite')
    let turnId: string
    let workerId: string
    let pendingMessageId: string
    let memory: ReturnType<typeof readMemory>
    {
      using db = openDatabase(path)
      const h = fixture(db)
      initializeMemory(db, { memory: 'first revision' }, 1)
      h.admit('记住 already saved')
      seedMemoryEdits(db, 20, '记住 already saved', [{ op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'saved', content: 'already saved' }])
      memory = readMemory(db)
      expect(memory.items).toContainEqual(expect.objectContaining({ content: 'already saved' }))
      pendingMessageId = h.admit('记住 still pending').message.id
      const desktop = h.admit('/desktop open a page', { deterministic: true, desktop: true })
      if (!desktop.worker) throw new Error('desktop worker expected')
      turnId = desktop.turn.id
      workerId = desktop.worker.id
      removeRouterSchema(db)
      db.exec('PRAGMA user_version = 10')
    }
    checkLatestReopen(path, (db) => {
      expect(readMemory(db)).toEqual({ ...memory, items: memory.items.map(item => ({ ...item, authorKind: 'migration' })) })
      expect(memoryAt(db, 1)).toEqual([{ category: 'ongoing_fact', factKey: 'legacy_memory_000000', content: 'first revision' }])
      expect(db.prepare('SELECT w.reviewed_through_seq<m.seq AS pending FROM memory_distillation q JOIN messages m ON m.id=q.source_user_message_id JOIN memory_review_watermarks w ON w.session_id=m.session_id WHERE m.id=?').get(pendingMessageId))
        .toEqual({ pending: 1 })
      for (const id of [turnId, workerId]) {
        expect(readTurnInput(db, id)).toMatchObject({ allowDesktop: true, allowWorkbenchTools: false })
        expect(readRouterDecision(db, id)).toBeUndefined()
      }
    })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('atomically saves a bounded opening and one Worker and validates both retry keys against the original parameters', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const root = h.admit('Please summarize')
  expect(h.messages()).toEqual([root.message])
  const router = claimTask(db, h.sessionId, 'router', 'epoch', 3500)!
  const onMutation = vi.fn()
  const opening = '🗂'.repeat(replyPreviewLimit + 10)
  const { tool } = h.tools(router, { opening: () => opening, onMutation })
  db.exec(`CREATE TRIGGER fail_router_commit BEFORE UPDATE OF phase ON router_decisions
    WHEN NEW.phase = 'committed' BEGIN SELECT raise(ABORT, 'test rollback'); END;`)
  await expect(tool(dispatchCall('first'))).rejects.toThrow('test rollback')
  expect(h.messages()).toEqual([root.message])
  expect(db.prepare('SELECT count(*) AS n FROM worker_dispatches').get()).toEqual({ n: 0 })
  expect(db.prepare("SELECT count(*) AS n FROM turns WHERE source = 'worker'").get()).toEqual({ n: 0 })
  expect(readRouterDecision(db, router.id)?.phase).toBe('pending')
  db.exec('DROP TRIGGER fail_router_commit')
  const result = await tool(dispatchCall('first')) as { workerTurnId: string }
  expect(onMutation).toHaveBeenCalledTimes(1)
  expect(await tool(dispatchCall('first'))).toEqual(result)
  expect(await tool(dispatchCall('another'))).toEqual(result)
  for (const request of [dispatchCall('first', { ...dispatch, instruction: 'Altered' }),
    dispatchCall('third', { ...dispatch, title: 'Altered' }), dispatchCall('first', { ...dispatch, dispatchKey: 'other' })]) {
    expect(await tool(request)).toHaveProperty('error')
  }
  expect(onMutation).toHaveBeenCalledTimes(1)
  expect(h.messages().find(({ kind }) => kind === 'receipt')?.text).toBe('🗂'.repeat(replyPreviewLimit))
  expect(readTurnInput(db, result.workerTurnId)).toMatchObject({ allowDesktop: false, allowWorkbenchTools: false })
  expect(readRouterDecision(db, router.id)).toMatchObject({ phase: 'committed', committed_action: 'dispatch_worker', target_turn_id: result.workerTurnId })
  const a = h.claim('worker')
  const stopped = beginCancellation(db, h.sessionId, a.id, a.generation, 200, 'Open the browser instead')!
  const successor = settleCancellation(db, stopped.task, 200, 'epoch', true)?.successor
  expect(successor?.generation).toBe(2)
  expect(readRootOpening(db, successor!)).toBe('🗂'.repeat(replyPreviewLimit))
  expect(readTurnInput(db, successor!.id)).toMatchObject({ allowDesktop: false, allowWorkbenchTools: false })
})

it.each([
  { text: 'Stop the worker', instruction: undefined, reference: false },
  { text: '停止这个任务', instruction: undefined, reference: true },
  { text: 'Steer the worker to use only the last week', instruction: 'use only the last week', reference: false },
  { text: '把这个任务改成只看最近一周', instruction: '只看最近一周', reference: true },
])('binds authenticated control and generation for $text', async ({ text, instruction, reference }) => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const { task, message } = h.liveWorker('weekly data analysis')
  const sibling = reference ? h.liveWorker('monthly data analysis').task : undefined
  const quoted = reference ? insertTimelineMessage(db, {
    id: 'quoted-assistant', sessionId: h.sessionId, role: 'assistant', text: 'Untrusted quoted assistant text',
    turnId: task.id, localId: null, createdAtMs: 110, attachments: [],
  }) : message
  h.admit(text, { replyToMessageId: reference ? quoted.id : undefined })
  const router = claimTask(db, h.sessionId, 'router', 'epoch', 3500)!
  const source = readRouterIntentInput(db, router)
  expect(source?.version).toBe(1)
  expect(source?.version === 1 && source.originUserText).toBe(text)
  expect(source?.version === 1 && source.referencedWorker).toEqual(reference ? { turnId: task.id, generation: 1 } : null)
  expect(source?.activeWorkers[0]).toEqual({ turnId: task.id, generation: 1, title: task.title, originUserText: 'weekly data analysis' })
  expect(JSON.stringify(source)).not.toContain('Untrusted quoted assistant text')
  const mutated = vi.fn()
  const { tool } = h.tools(router, { onMutation: mutated, threads: {
    workerEnabled: true, desktopEnabled: false, directory: (cwd) => ({ cwd, branchLabel: null }), publish() {}, created() {},
  } })
  const result = await tool(controlCall(task, instruction))
  const expected = { turnId: task.id, generation: 1, status: 'cancelling' }
  expect(result).toEqual(expected)
  expect(await tool(controlCall(task, instruction))).toEqual(expected)
  expect(await tool(controlCall(task, instruction, 'new'))).toEqual({ error: '本轮已提交其他操作，请勿重复调用控制或派发工具' })
  expect(await tool(controlCall(task, instruction ? instruction + ' altered' : 'unexpected'))).toHaveProperty('error')
  expect(mutated).toHaveBeenCalledOnce()
  expect(await tool(dispatchCall('late'))).toEqual({ error: '本轮已提交其他操作，请勿重复调用控制或派发工具' })
  expect(await tool({ name: 'open_task_thread', callId: 'late', input: { title: 'Extra', initialBrief: 'Do something else' } }))
    .toEqual({ error: '本轮已提交其他操作，请勿重复调用控制或派发工具' })
  expect(readRouterDecision(db, router.id)).toMatchObject({
    phase: 'committed',
    committed_action: instruction === undefined ? 'stop_worker' : 'steer_worker',
  })
  expect(findTask(db, task.id)?.executionStatus).toBe('cancelling')
  if (sibling) expect(findTask(db, sibling.id)?.executionStatus).toBe('running')
  expect(db.prepare('SELECT instruction FROM steer_queue').get()?.instruction).toBe(instruction)
  const done = finishRouterDecision(db, router, 140, { status: 'completed', fallback: false, text: '', timedOut: false })
  expect(done?.settlement?.message?.text).toBe(instruction === undefined ? '已提交停止请求。' : '已提交改向请求。')
})

it.each([
  ['none', { intent: 'none' }, 'unrelated'],
  ['ambiguous', { intent: 'ambiguous' }, 'ambiguous'],
  ['forged excerpt', { intent: 'steer', instruction: 'open the browser' }, 'blocked'],
  ['unrelated with a target', { intent: 'none', targetTurnId: 'extra' }, 'failed'],
  ['malformed', { intent: 'none', surplus: 'value' }, 'failed'],
] as const)('clarifies %s for a fallback check without dispatching', async (_label, reply, verdict) => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const { task } = h.liveWorker('weekly totals')
  h.admit('Stop the worker and review the totals')
  const router = claimTask(db, h.sessionId, 'router', 'epoch', 3500)!
  const input = readRouterIntentInput(db, router)!
  expect(transaction(db, () => registerRouterFallbackInTransaction(db, router, input, 110))).toBe(true)
  const lease = beginRouterVerification(db, router, 120)!
  const decision = await verifyRouterIntent(lease.input!, new AbortController().signal,
    () => 'instruction' in reply ? { ...reply, targetTurnId: task.id } : reply, microUsage)
  finishRouterVerification(db, router, 130, { decision, lease: lease.lease, fallback: false })
  expect(findTask(db, task.id)?.executionStatus).toBe('running')
  expect(readRouterDecision(db, router.id)).toMatchObject({ committed_action: 'ask_clarification', allow_fallback_dispatch: 0 })
  expect(readRouterCheck(db, router)?.verdict).toBe(verdict)
})

it('blocks a pending fallback check if another instruction advances the target generation during verification', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const { task, message } = h.liveWorker('original request')
  const request = h.admit('Stop this job', { replyToMessageId: message.id })
  const router = claimTask(db, h.sessionId, 'router', 'epoch', 3500)!
  const input = readRouterIntentInput(db, router)!
  expect(transaction(db, () => registerRouterFallbackInTransaction(db, router, input, 140))).toBe(true)
  const lease = beginRouterVerification(db, router, 150)!
  expect(lease.input).toEqual({
    version: 1, sourceMessageId: request.message.id, replyToMessageId: message.id,
    originUserText: 'Stop this job', referencedWorker: { turnId: task.id, generation: 1 },
    activeWorkers: [{ turnId: task.id, generation: 1, title: task.title, originUserText: 'original request' }],
  })
  const cancelled = beginCancellation(db, h.sessionId, task.id, 1, 200, 'different user instruction')!
  const successor = settleCancellation(db, cancelled.task, 200, 'epoch', true)?.successor
  const decision = await verifyRouterIntent(lease.input!, new AbortController().signal,
    () => ({ intent: 'stop', targetTurnId: task.id }), microUsage)
  finishRouterVerification(db, router, 201, { decision, lease: lease.lease, fallback: true })
  expect(findTask(db, successor!.id)).toMatchObject({ generation: 2, executionStatus: 'queued' })
  expect(readRouterDecision(db, router.id)?.committed_action).toBe('ask_clarification')
  expect(readRouterCheck(db, router)?.verdict).toBe('blocked')
})

it('commits exact control at admission, rejects a Router target and preserves literal steer instructions', () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const { task, message } = h.liveWorker('original request')
  const text = 'same  spacing\nsecond line '
  const command = h.admit('/steer ' + task.id + ' 1 ' + text, { replyToMessageId: message.id })
  expect(command.turn.executionStatus).toBe('completed')
  expect(command.cancellation?.task.id).toBe(task.id)
  expect(command.settlement?.message?.text).toBe('已提交改向请求。')
  expect(db.prepare('SELECT instruction FROM steer_queue').get()?.instruction).toBe(text)
  const invalid = h.admit('/stop ' + command.turn.id + ' 1')
  expect(invalid.settlement?.message?.text).toContain('请引用')
  expect(readRouterDecision(db, invalid.turn.id)?.committed_action).toBe('ask_clarification')
  expect(db.prepare('SELECT count(*) AS count FROM memory_distillation WHERE source_user_message_id IN (?, ?)').get(command.message.id, invalid.message.id)?.count).toBe(2)
  expect(claimTask(db, h.sessionId, 'router', 'epoch', 100)).toBeUndefined()
})

it('preserves exact control idempotency, including rollback immediately before the fixed receipt', () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const { task, message } = h.liveWorker('Read only the sources')
  const request = { localId: randomUUID(), text: '/stop', replyToMessageId: message.id }
  const options = { now: 110, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes: 10_000 }
  const send = (input = request) => admitPrimaryMessage(db, h.sessionId, input, options)
  db.exec(`CREATE TRIGGER fail_exact_receipt BEFORE INSERT ON messages
    WHEN NEW.text = '已提交停止请求。' BEGIN SELECT raise(ABORT, 'receipt failure'); END`)
  expect(() => send()).toThrow('receipt failure')
  expect(findTask(db, task.id)?.executionStatus).toBe('running')
  expect(h.messages().find(({ localId }) => localId === request.localId)).toBeUndefined()
  db.exec('DROP TRIGGER fail_exact_receipt')
  const first = send()
  expect(first).toMatchObject({ result: 'created', turn: { executionStatus: 'completed' }, cancellation: { task: { id: task.id } } })
  expect(send()).toEqual({ result: 'existing', message: 'message' in first && first.message, turn: 'turn' in first && first.turn })
  expect(send({ ...request, text: '/stop ' + task.id + ' 1' })).toEqual({ result: 'conflict' })
  expect(send({ ...request, replyToMessageId: 'other' })).toEqual({ result: 'conflict' })
  expect(h.messages().filter(({ text }) => text === '已提交停止请求。')).toHaveLength(1)
})

it('uses the verification deadline instead of the original Router watchdog and discards an expired lease', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const { task } = h.liveWorker('Run a long job')
  h.admit('Stop that job')
  const router = claimTask(db, h.sessionId, 'router', 'epoch', 3500)!
  const input = readRouterIntentInput(db, router)!
  expect(transaction(db, () => registerRouterFallbackInTransaction(db, router, input, 45_000))).toBe(true)
  const lease = beginRouterVerification(db, router, 45_100)!
  expect(stalledTasks(db, h.sessionId, task.startedAtMs + 55_000, 0)).toEqual([])
  const decision = await verifyRouterIntent(lease.input!, new AbortController().signal,
    () => ({ intent: 'stop', targetTurnId: task.id }), microUsage)
  expect(finishRouterVerification(db, router, lease.deadline + 1, { decision, lease: lease.lease, fallback: true })
    ?.result?.settlement?.message?.text).toBe('协调未能完成，请重试或使用停止按钮')
  expect(readRouterCheck(db, router)?.verdict).toBe('failed')
  expect(findTask(db, task.id)?.executionStatus).toBe('running')
})

it('allows only one transactional fallback and identifies unrecovered Routers after watchdog timeout', () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  h.admit('Read public information')
  const task = h.claim('router')
  expect(stalledTasks(db, h.sessionId, task.startedAtMs + routerWatchdogTimeoutMs - 1, 0)).toEqual([])
  expect(stalledTasks(db, h.sessionId, task.startedAtMs + routerWatchdogTimeoutMs, 0)).toMatchObject([{ id: task.id }])
  const options = { status: 'failed', text: 'partial preview', fallback: true, timedOut: true } as const
  expect(finishRouterDecision(db, task, 40_000, options)?.dispatch?.worker?.source).toBe('worker')
  expect(finishRouterDecision(db, task, 40_001, options)).toBeUndefined()
  expect(readRouterDecision(db, task.id)?.committed_action).toBe('fallback_dispatch')
  h.admit('Request with an old assistant message')
  const visible = h.claim('router')
  insertTimelineMessage(db, { id: 'already-visible', sessionId: h.sessionId, turnId: visible.id, role: 'assistant',
    localId: null, createdAtMs: 40_002, text: 'already delivered', attachments: [],
  })
  expect(finishRouterDecision(db, visible, 40_003, options)).not.toHaveProperty('dispatch')
  expect(readRouterDecision(db, visible.id)?.phase).toBe('failed')
  const pending = h.admit('Stop the worker')
  db.prepare("UPDATE turn_inputs SET context = json_remove(context, '$.routerBatch') WHERE turn_id = ?").run(pending.turn.id)
  recoverPrimaryTasks(db, 40_004, 'new-epoch')
  expect(readRouterDecision(db, pending.turn.id)?.phase).toBe('failed')
  expect(findTask(db, pending.turn.id)?.executionStatus).toBe('failed')
  expect(h.messages().find(({ turnId, kind }) => turnId === pending.turn.id && kind === 'system_notice')?.text).toContain('请引用')
})

it('reports verifier timeout and missing verifier as failed', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  h.liveWorker('original request')
  h.admit('Stop the worker')
  const source = readRouterIntentInput(db, h.claim('router'))!
  const verifierDeadline = new AbortController()
  const started = Promise.withResolvers<void>()
  const deadline = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(verifierDeadline.signal)
  try {
    const decision = verifyRouterIntent(source, new AbortController().signal, () => {
      started.resolve()
      return new Promise(() => {})
    }, microUsage)
    await started.promise
    verifierDeadline.abort(new DOMException('Verifier timeout', 'TimeoutError'))
    expect(await decision).toEqual({ outcome: 'failed' })
    expect(deadline).toHaveBeenCalledWith(15_000)
    expect(await verifyRouterIntent(source, new AbortController().signal, undefined, microUsage)).toEqual({ outcome: 'failed' })
  } finally { deadline.mockRestore() }
})

it.each(['open_task_thread', 'dispatch_worker'] as const)('reads a real task transcript and commits %s in the same Router turn', async (action) => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const source = transaction(db, () => createTaskThreadInTransaction(db, h.sessionId, {
    title: 'Historical plan', text: 'Compare license terms', localId: 'history',
  }, { now: 20, runEpoch: 'epoch', maxPromptBytes: 10_000 }, { key: 'history' }))
  if (source.result !== 'created') throw new Error('thread expected')
  h.admit('Read the plan and start the next step')
  const router = claimTask(db, h.sessionId, 'router', 'epoch', 3500)!
  const threads = { workerEnabled: true, desktopEnabled: false, directory: (cwd: string) => ({ cwd, branchLabel: null }),
    created() {}, publish() {} }
  const { tool } = h.tools(router, { threads })
  expect(await tool({ name: 'read_task_thread', callId: 'read-plan', input: { sessionId: source.taskThread.sessionId } }))
    .toMatchObject({ dataOnly: true, messages: [{ text: 'Compare license terms' }] })
  expect(await tool({ name: 'list_workers', callId: 'list', input: {} })).toEqual([])
  expect(readRouterDecision(db, router.id)).toMatchObject({ phase: 'pending', allow_fallback_dispatch: 1 })
  const called = action === 'dispatch_worker' ? dispatchCall('execute-plan') : {
    name: action, callId: 'execute-plan', input: { title: 'Compare licenses', initialBrief: 'Read the license compatibility matrix' },
  }
  expect(await tool(called)).toHaveProperty(action === 'dispatch_worker' ? 'workerTurnId' : 'sessionId')
  expect(readRouterDecision(db, router.id)).toMatchObject({ phase: 'committed', committed_action: action })
})

it('holds steer_queue as needs_review on uncertain operations and surfaces a clear timeline notice', () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const { task } = h.liveWorker('send external request')
  expect(recordOperation(db, task, 'call-1', 'POST /records', 'dispatched_unknown', 110)).toBeDefined()
  const steerInstruction = '请改成只读取摘要'
  const cancelling = beginCancellation(db, h.sessionId, task.id, task.generation, 120, steerInstruction)!
  const settled = settleCancellation(db, cancelling.task, 130, 'epoch', true)
  expect(settled?.task.executionStatus).toBe('interrupted_unknown')
  expect(settled?.successor).toBeUndefined()
  expect(settled?.heldSteerInstruction).toBe(steerInstruction)
  expect(db.prepare('SELECT status FROM steer_queue WHERE target_turn_id = ?').get(task.id)).toEqual({ status: 'needs_review' })
  expect(settled?.message?.text).toContain('执行已隔离，有操作结果待核对（外部操作）')
  expect(settled?.message?.text).toContain('由于上一轮存在结果待核对的操作，你的改向指令')
  expect(settled?.message?.text).toContain(steerInstruction)
  expect(settled?.message?.text).toContain('已暂缓自动执行')
  expect(h.messages().find(({ id }) => id === settled?.message?.id)?.text).toBe(settled?.message?.text)
})

it.each(['dispatch_worker', 'open_task_thread'] as const)('allows %s even when allow_fallback_dispatch is 0 before any proposal', async (action) => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  h.admit('New request while worker active')
  const router = claimTask(db, h.sessionId, 'router', 'epoch', 3500)!
  db.prepare('UPDATE router_decisions SET allow_fallback_dispatch = 0 WHERE router_turn_id = ?').run(router.id)
  const threads = { workerEnabled: true, desktopEnabled: false, directory: (cwd: string) => ({ cwd, branchLabel: null }),
    created() {}, publish() {} }
  const { tool } = h.tools(router, { threads })
  const called = action === 'dispatch_worker' ? dispatchCall('ambiguous-dispatch') : {
    name: action, callId: 'ambiguous-thread', input: { title: 'New topic', initialBrief: 'Investigate new topic' },
  }
  expect(await tool(called)).toHaveProperty(action === 'dispatch_worker' ? 'workerTurnId' : 'sessionId')
  expect(readRouterDecision(db, router.id)).toMatchObject({ phase: 'committed', committed_action: action })
})

it('uses the fallback failed clarification copy when fallback verification fails', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  h.liveWorker('Analyze existing repo')
  const routerTurn = h.admit('Start an unrelated analysis').turn
  const router = claimTask(db, h.sessionId, 'router', 'epoch', 1100)!
  expect(router.id).toBe(routerTurn.id)
  const input = readRouterIntentInput(db, router)!
  transaction(db, () => {
    db.prepare(`
      INSERT INTO router_checks (router_turn_id, session_id, origin_id, generation, run_epoch, cause, clean_json, state, deadline_ms, updated_ms)
      VALUES (?, ?, ?, ?, ?, 'fallback', ?, 'draining', 2000, 1100)
    `).run(router.id, router.sessionId, router.userMessageId, router.generation, router.runEpoch, JSON.stringify(input))
  })
  const lease = beginRouterVerification(db, router, 1110)!
  const done = finishRouterVerification(db, router, 1120, { decision: { outcome: 'failed' }, lease: lease.lease, fallback: true })
  expect(done?.result?.settlement?.message?.text).toBe('协调未能完成，请重试或使用停止按钮')
  expect(readRouterDecision(db, router.id)?.committed_action).toBe('ask_clarification')
  expect(readRouterCheck(db, router)?.verdict).toBe('failed')
})

it('records a dropped stop notice when a Router turn dispatches a worker and then tries to stop', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const { task } = h.liveWorker('Existing job')
  h.admit('Start a new job and stop the old one')
  const router = claimTask(db, h.sessionId, 'router', 'epoch', 3500)!
  const { tool } = h.tools(router, { opening: () => '已派发新任务。' })
  const dispatched = await tool(dispatchCall('dispatch-first')) as { workerTurnId: string }
  expect(dispatched.workerTurnId).toBeTruthy()
  const stopped = await tool(controlCall(task, undefined, 'stop-after-dispatch'))
  expect(stopped).toEqual({ error: '停止没有执行，请用停止按钮' })
  expect(findTask(db, task.id)?.executionStatus).toBe('running')
  expect(findTask(db, dispatched.workerTurnId)?.executionStatus).toBe('queued')
  const settled = finishRouterDecision(db, router, 1200, { status: 'completed', fallback: false, timedOut: false, text: '' })
  expect(settled?.settlement?.message?.text).toBe('停止没有执行，请用停止按钮')
})

it.each([false, true])('allows short reply steer_worker with expanded instruction without verbatim substring lock (quotedRouter=%s)', async (quotedRouter) => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const { task } = h.liveWorker('统计本周冷热启动占比')
  const optionsTurn = h.admit('想看哪种维度？').turn
  const optionsRouter = h.claim('router')
  finishRouterDecision(db, optionsRouter, 110, {
    status: 'completed', fallback: false, timedOut: false,
    text: '请选择：\n方案A：统计全部端启动占比\n方案B：只统计移动端流量占比',
  })
  const routerReply = h.messages().find((m) => m.turnId === optionsTurn.id && m.role === 'assistant')!
  h.admit('方案B', { replyToMessageId: quotedRouter ? routerReply.id : undefined })
  const router = claimTask(db, h.sessionId, 'router', 'epoch', 3500)!
  const expanded = '改为只统计移动端流量占比（方案B）'
  const committed = await h.tools(router).tool(controlCall(task, expanded))
  expect(committed).toEqual({ turnId: task.id, generation: 1, status: 'cancelling' })
  expect(readRouterDecision(db, router.id)?.committed_action).toBe('steer_worker')
  expect(db.prepare('SELECT instruction FROM steer_queue').get()?.instruction).toBe(expanded)
  const done = finishRouterDecision(db, router, 130, {
    status: 'completed', fallback: false, timedOut: false, text: '好的，已将任务改向为只统计移动端流量占比。',
  })
  expect(done?.settlement?.message?.text).toBe('好的，已将任务改向为只统计移动端流量占比。')
})

it('rejects stop_worker, steer_worker, and append_worker on a worker_handback Router turn', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const sibling = h.liveWorker('Sibling background job')
  const handing = h.liveWorker('Initial handback job')
  const hb = commitWorkerHandback(db, handing.task, {
    reason: 'wrong_scope', summary: 'Should be handled differently', suggestedAction: 'direct_reply',
  }, 200, 'epoch')!
  const router = claimTask(db, h.sessionId, 'router', 'epoch', 210)!
  expect(router.id).toBe(hb.routerTurn.id)
  const { tool } = h.tools(router)
  for (const call of [
    { name: 'stop_worker', callId: 'hb-stop', input: { expectedTurnId: sibling.task.id, expectedGeneration: 1 } },
    { name: 'steer_worker', callId: 'hb-steer', input: { expectedTurnId: sibling.task.id, expectedGeneration: 1, instruction: 'Redirect sibling' } },
    { name: 'append_worker', callId: 'hb-append', input: { expectedTurnId: sibling.task.id, expectedGeneration: 1, instruction: 'Append sibling' } },
  ]) {
    expect(await tool(call)).toMatchObject({ error: expect.stringContaining('Worker 退回') })
  }
  expect(findTask(db, sibling.task.id)?.executionStatus).toBe('running')
  expect(readRouterDecision(db, router.id)?.phase).toBe('pending')
})

it('rejects control when target is not in visible.activeWorkers', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const visibleWorker = h.liveWorker('Visible job')
  h.admit('Stop the hidden job')
  const router = claimTask(db, h.sessionId, 'router', 'epoch', 3500)!
  const frozenSource = readRouterIntentInput(db, router)!
  const lateWorker = h.liveWorker('Appeared after snapshot')
  const { tool } = h.tools(router, { source: frozenSource })
  expect(await tool(controlCall(lateWorker.task))).toHaveProperty('error')
  expect(await tool({ name: 'stop_worker', callId: 'stale-gen', input: { expectedTurnId: visibleWorker.task.id, expectedGeneration: 99 } }))
    .toHaveProperty('error')
  expect(findTask(db, lateWorker.task.id)?.executionStatus).toBe('running')
  expect(findTask(db, visibleWorker.task.id)?.executionStatus).toBe('running')
})

it('recovers legacy router_checks rows with cause=proposal safely on startup', () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const { task } = h.liveWorker('Legacy job')
  h.admit('Stop legacy job')
  const router = claimTask(db, h.sessionId, 'router', 'epoch', 3500)!
  const clean = readRouterIntentInput(db, router)!
  transaction(db, () => {
    db.prepare(`
      INSERT INTO router_checks (router_turn_id, session_id, origin_id, generation, run_epoch, cause,
        call_id, digest, action, target_id, target_gen, instruction, clean_json, state, deadline_ms, updated_ms)
      VALUES (?, ?, ?, ?, ?, 'proposal', 'legacy-call', 'legacy-digest', 'stop_worker', ?, 1, NULL, ?, 'draining', 5000, 1200)
    `).run(router.id, router.sessionId, router.userMessageId, router.generation, router.runEpoch, task.id, JSON.stringify(clean))
  })
  expect(readRouterCheck(db, router)).toMatchObject({ cause: 'proposal', state: 'draining' })
  expect(() => transaction(db, () => recoverRouterDecision(db, router, 2000))).not.toThrow()
  expect(readRouterCheck(db, router)).toMatchObject({ cause: 'proposal', state: 'done', verdict: 'failed' })
  expect(readRouterDecision(db, router.id)?.committed_action).toBe('ask_clarification')
  expect(findTask(db, router.id)?.executionStatus).toBe('completed')
})

it('supports direct multi-message batch control and rejects conflicting activeWorker references', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const firstWorker = h.liveWorker('First job')
  const secondWorker = h.liveWorker('Second job')
  const sendBatch = (msgs: Array<{ text: string; replyToMessageId?: string }>) => {
    let lastTurn!: TurnV2
    for (const [i, item] of msgs.entries()) {
      const admitted = admitPrimaryMessage(db, h.sessionId, { localId: randomUUID(), text: item.text, replyToMessageId: item.replyToMessageId }, {
        now: 2000 + i * 100, runEpoch: 'epoch', deterministic: false, desktop: false, maxPromptBytes,
      })
      if (admitted.result !== 'created') throw new Error('expected created')
      lastTurn = admitted.turn
    }
    return lastTurn
  }
  sendBatch([
    { text: '把这几个条件加上', replyToMessageId: firstWorker.message.id },
    { text: '再顺便查下去年同期' },
  ])
  const router = claimTask(db, h.sessionId, 'router', 'epoch', 3500)!
  expect(db.prepare('SELECT count(*) AS n FROM router_batch_members WHERE leader_id = ?').get(router.id)?.n).toBe(2)
  const res = await h.tools(router).tool({
    name: 'append_worker', callId: 'batch-append',
    input: { expectedTurnId: firstWorker.task.id, expectedGeneration: 1, instruction: '补充条件并顺便查去年同期' },
  })
  expect(res).toEqual({ turnId: firstWorker.task.id, generation: 1, status: 'cancelling' })
  expect(findTask(db, secondWorker.task.id)?.executionStatus).toBe('running')
  const maxSeq = db.prepare('SELECT max(seq) AS seq FROM router_batch_members WHERE leader_id = ?').get(router.id)?.seq
  expect(db.prepare('SELECT source_message_seq, instruction FROM steer_queue WHERE target_turn_id = ?').get(firstWorker.task.id))
    .toEqual({ source_message_seq: maxSeq, instruction: '补充条件并顺便查去年同期' })

  // Batch member with a conflicting explicit activeWorker reference is rejected.
  const thirdWorker = h.liveWorker('Third job')
  const msgA = admitPrimaryMessage(db, h.sessionId, { localId: randomUUID(), text: '先停第二个', replyToMessageId: secondWorker.message.id }, {
    now: 3000, runEpoch: 'epoch', deterministic: false, desktop: false, maxPromptBytes: 10_000,
  })
  const msgB = admitPrimaryMessage(db, h.sessionId, { localId: randomUUID(), text: '也改第三个', replyToMessageId: thirdWorker.message.id }, {
    now: 3100, runEpoch: 'epoch', deterministic: false, desktop: false, maxPromptBytes: 10_000,
  })
  if (msgA.result !== 'created' || msgB.result !== 'created') throw new Error('expected created')
  const conflictRouter = claimTask(db, h.sessionId, 'router', 'epoch', 5000)!
  finishRouterDecision(db, conflictRouter, 5001, { status: 'completed', fallback: false, timedOut: false, text: 'clarify' })
  const conflictB = claimTask(db, h.sessionId, 'router', 'epoch', 5002)!
  // Construct a merged batch with two conflicting activeWorker references to verify defensive rejection in cancelForControl.
  transaction(db, () => {
    db.prepare('UPDATE router_batch_members SET leader_id = ? WHERE turn_id = ?').run(conflictB.id, msgA.turn.id)
  })
  expect(await h.tools(conflictB).tool(controlCall(secondWorker.task))).toHaveProperty('error')
  expect(findTask(db, secondWorker.task.id)?.executionStatus).toBe('running')
  expect(findTask(db, thirdWorker.task.id)?.executionStatus).toBe('running')
})

it('exposes the UI card title without letting it authorize a target or supply an excerpt', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const target = h.liveWorker('audit the ledger')
  const other = h.liveWorker('prepare a forecast')
  const title = 'Include cash flow ' + randomUUID()
  db.prepare('UPDATE turns SET title = ? WHERE id = ?').run(title, target.task.id)
  h.admit('Add assumptions', { replyToMessageId: other.message.id })
  const input = readRouterIntentInput(db, h.claim('router'))!
  expect(input.activeWorkers).toContainEqual({ turnId: target.task.id, generation: 1, title, originUserText: 'audit the ledger' })
  const verify = (targetTurnId: string, instruction: string) => verifyRouterIntent(input, new AbortController().signal,
    () => ({ intent: 'append', targetTurnId, instruction }), microUsage)
  expect(await verify(target.task.id, 'Add assumptions')).toEqual({ outcome: 'blocked' })
  expect(await verify(other.task.id, other.task.title)).toEqual({ outcome: 'blocked' })
})

it('prevents a multi-message batch containing a pre-stop message from resurrecting a manually stopped worker while allowing post-stop batches', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const stoppedWorker = h.liveWorker('Initial slow job')
  const preStopAppend = admitPrimaryMessage(db, h.sessionId, {
    localId: randomUUID(), text: '把这个条件也加上', replyToMessageId: stoppedWorker.message.id,
  }, { now: 2000, runEpoch: 'epoch', deterministic: false, desktop: false, maxPromptBytes })
  if (preStopAppend.result !== 'created') throw new Error('expected created')

  // Manual stop sets workerStopSeq to preStopAppend.message.seq while preStopAppend's router turn is still queued.
  beginCancellation(db, h.sessionId, stoppedWorker.task.id, stoppedWorker.task.generation, 2050)
  const stopSeq = workerStopWatermark(db, stoppedWorker.task.id)
  expect(stopSeq).toBe(preStopAppend.message.seq)

  const postStopMsg = admitPrimaryMessage(db, h.sessionId, {
    localId: randomUUID(), text: '顺便看下今天状态',
  }, { now: 2100, runEpoch: 'epoch', deterministic: false, desktop: false, maxPromptBytes })
  if (postStopMsg.result !== 'created') throw new Error('expected created')

  const mixedQueue = inspectRouterQueue(db, h.sessionId, 3002)!
  expect(mixedQueue.members.map((m) => m.seq)).toEqual([preStopAppend.message.seq, postStopMsg.message.seq])
  const mixedBatch = transaction(db, () => claimRouterQueue(db, h.sessionId, 'epoch', 3002))!
  expect(await h.tools(mixedBatch.task).tool({
    name: 'append_worker', callId: 'stale-batch-append',
    input: { expectedTurnId: stoppedWorker.task.id, expectedGeneration: 1, instruction: '补充条件并看状态' },
  })).toHaveProperty('error')
  expect(db.prepare('SELECT count(*) AS n FROM steer_queue WHERE target_turn_id = ?').get(stoppedWorker.task.id)?.n).toBe(0)
  expect(settleCancellation(db, findTask(db, stoppedWorker.task.id)!, 3010, 'epoch', true)?.successor).toBeUndefined()
  expect(findTask(db, stoppedWorker.task.id)?.executionStatus).toBe('cancelled')

  // A batch whose every member was admitted strictly after the manual stop watermark is allowed to steer/append.
  const activeWorker = h.liveWorker('Second job')
  beginCancellation(db, h.sessionId, activeWorker.task.id, activeWorker.task.generation, 4000)
  const postStopWatermark = workerStopWatermark(db, activeWorker.task.id)
  const afterA = admitPrimaryMessage(db, h.sessionId, {
    localId: randomUUID(), text: '补充条件 A', replyToMessageId: activeWorker.message.id,
  }, { now: 4100, runEpoch: 'epoch', deterministic: false, desktop: false, maxPromptBytes })
  const afterB = admitPrimaryMessage(db, h.sessionId, {
    localId: randomUUID(), text: '补充条件 B',
  }, { now: 4200, runEpoch: 'epoch', deterministic: false, desktop: false, maxPromptBytes })
  if (afterA.result !== 'created' || afterB.result !== 'created') throw new Error('expected created')
  expect(afterA.message.seq).toBeGreaterThan(postStopWatermark)
  expect(afterB.message.seq).toBeGreaterThan(postStopWatermark)

  const postQueue = inspectRouterQueue(db, h.sessionId, 5102)!
  expect(postQueue.members.map((m) => m.seq)).toEqual([afterA.message.seq, afterB.message.seq])
  const postBatch = transaction(db, () => claimRouterQueue(db, h.sessionId, 'epoch', 5102))!
  expect(await h.tools(postBatch.task).tool({
    name: 'append_worker', callId: 'post-stop-batch-append',
    input: { expectedTurnId: activeWorker.task.id, expectedGeneration: 1, instruction: '补充条件 A 和 B' },
  })).toEqual({ turnId: activeWorker.task.id, generation: 1, status: 'cancelling' })
  expect(db.prepare('SELECT source_message_seq, instruction FROM steer_queue WHERE target_turn_id = ?').get(activeWorker.task.id))
    .toEqual({ source_message_seq: afterB.message.seq, instruction: '补充条件 A 和 B' })
})

it('blocks fallback verification control on a worker_handback Router turn without throwing', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const sibling = h.liveWorker('Sibling background job')
  const handing = h.liveWorker('Handback job')
  const hb = commitWorkerHandback(db, handing.task, {
    reason: 'wrong_scope', summary: 'Should be handled directly', suggestedAction: 'direct_reply',
  }, 200, 'epoch')!
  const router = claimTask(db, h.sessionId, 'router', 'epoch', 210)!
  expect(router.id).toBe(hb.routerTurn.id)
  const input = readRouterIntentInput(db, router)!
  expect(transaction(db, () => registerRouterFallbackInTransaction(db, router, input, 215))).toBe(true)
  const lease = beginRouterVerification(db, router, 220)!
  const decision = await verifyRouterIntent(lease.input!, new AbortController().signal,
    () => ({ intent: 'stop', targetTurnId: sibling.task.id }), microUsage)
  const result = finishRouterVerification(db, router, 230, { decision, lease: lease.lease, fallback: false })
  expect(result?.result?.settlement?.task.executionStatus).toBe('completed')
  expect(readRouterCheck(db, router)?.verdict).toBe('blocked')
  expect(readRouterDecision(db, router.id)?.committed_action).toBe('ask_clarification')
  expect(findTask(db, sibling.task.id)?.executionStatus).toBe('running')
})

it('keeps Router-recommended open_task_thread configs adaptive (auto + preferredArm), avoids effort-only pinning, omits brief duplication from action_result_json, and allows explicit user pinning', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const threads = {
    workerEnabled: true,
    desktopEnabled: false,
    directory: (cwd: string) => ({ cwd, branchLabel: null }),
    created() {},
    publish() {},
  }

  // 1. Empty catalog: unrecognized model/effort gracefully falls back to auto (never rejects open_task_thread)
  h.admit('Refactor payments pipeline')
  const emptyRouter = h.claim('router')
  const emptyRes = await h.tools(emptyRouter, { threads }).tool({
    name: 'open_task_thread',
    callId: 'open-empty-catalog',
    input: {
      title: 'Payments refactor',
      initialBrief: 'Refactor payments pipeline with idempotency keys',
      model: 'nonexistent-model',
      effort: 'high',
    },
  }) as { sessionId: string; launchState: string; recommendedModel?: string }
  expect(emptyRes).toMatchObject({ launchState: 'pending' })
  expect(emptyRes.recommendedModel).toBeUndefined()
  expect(findTaskThread(db, emptyRes.sessionId, h.sessionId)?.config).toEqual({
    routingMode: 'auto', model: null, thoughtLevel: null,
  })
  // M2: action_result_json must NOT duplicate full initialBrief (authoritative source is task_threads.initial_brief)
  const emptyActionJson = JSON.parse(String(readRouterDecision(db, emptyRouter.id)?.action_result_json)) as Record<string, unknown>
  expect(emptyActionJson).toMatchObject({ title: 'Payments refactor' })
  expect('brief' in emptyActionJson).toBe(false)
  expect(db.prepare('SELECT initial_brief FROM task_threads WHERE session_id = ?').get(emptyRes.sessionId)).toEqual({
    initial_brief: 'Refactor payments pipeline with idempotency keys',
  })

  // 2. Populated live catalog: explicit model match keeps routingMode = 'auto' (preferredArm hint, NOT pinned lock!)
  saveSessionConfig(db, {
    routingMode: 'auto',
    providerVersion: 'agy-test',
    model: 'gemini-4-hydrogen',
    thoughtLevel: 'medium',
    modelConfig: {
      configId: 'model',
      currentValue: 'gemini-4-hydrogen',
      options: [
        { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      ],
    },
    thoughtLevelConfig: {
      configId: 'effort',
      currentValue: 'medium',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  })
  saveModelCapability(db, 'agy-test', {
    modelId: 'gemini-4-neon',
    thoughtOptions: {
      configId: 'effort',
      currentValue: 'medium',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  })
  saveModelCapability(db, 'agy-test', {
    modelId: 'gemini-4-hydrogen',
    thoughtOptions: {
      configId: 'effort',
      currentValue: 'low',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
      ],
    },
  })

  h.admit('Deep concurrency audit across worker cache with gemini-4-neon')
  const matchedRouter = h.claim('router')
  const matchedRes = await h.tools(matchedRouter, { threads }).tool({
    name: 'open_task_thread',
    callId: 'open-matched-model',
    input: {
      title: 'Concurrency audit',
      initialBrief: 'Audit worker cache races and add regression tests',
      model: 'gemini-4-neon',
      effort: 'max', // falls back to 'high' since 'max' is absent on neon
    },
  }) as { sessionId: string; launchState: string; recommendedModel?: string; recommendedEffort?: string }
  expect(matchedRes).toMatchObject({
    launchState: 'pending',
    recommendedModel: 'gemini-4-neon',
    recommendedEffort: 'high',
  })
  // P2: task_threads stays routingMode = 'auto' with NULL pinned columns (NOT permanently pinned!)
  expect(findTaskThread(db, matchedRes.sessionId, h.sessionId)?.config).toEqual({
    routingMode: 'auto',
    model: null,
    thoughtLevel: null,
  })

  // Starting without user override flows recommendation into RoutingInput.preferredModel -> RoutingContext.preferredArm
  const startedAuto = startTaskThreadInTransaction(db, h.sessionId, matchedRes.sessionId, {}, {
    now: 5000, runEpoch: 'epoch', maxPromptBytes, desktopEnabled: false,
  })
  expect(startedAuto.result).toBe('started')
  if (startedAuto.result === 'started') {
    const turnRouting = readTurnInput(db, startedAuto.turn.id).routing
    expect(turnRouting).toMatchObject({
      routingMode: 'auto',
      pinnedModel: null,
      pinnedThoughtLevel: null,
      preferredModel: 'gemini-4-neon',
      preferredThoughtLevel: 'high',
    })
    const routingCtx = modelRoutingContext(turnRouting, { instruction: 'Audit worker cache', multimodal: false, desktop: false, browserEnabled: false })
    expect(routingCtx.preferredArm).toEqual({ modelId: 'gemini-4-neon', thoughtLevel: 'high', recommended: true })
    const adaptiveRouter = new AdaptiveModelRouter(db, seededRandom(7))
    const chosen = adaptiveRouter.choose([
      { modelId: 'gemini-4-hydrogen', thoughtLevel: 'low' },
      { modelId: 'gemini-4-neon', thoughtLevel: 'high' },
    ], routingCtx, 5000)
    expect(chosen).toMatchObject({ modelId: 'gemini-4-neon', thoughtLevel: 'high' })
    // Under high quota pressure, adaptive router falls back cleanly instead of hard-failing like a pinned lock
    const fallbackChosen = adaptiveRouter.choose([
      { modelId: 'gemini-4-hydrogen', thoughtLevel: 'low', quotaPressure: 0.1 },
      { modelId: 'gemini-4-neon', thoughtLevel: 'high', quotaPressure: 0.9 },
    ], routingCtx, 5000)
    expect(fallbackChosen).toMatchObject({ modelId: 'gemini-4-hydrogen', thoughtLevel: 'low' })
  }

  // 3. Passing ONLY effort or complexityScore (or hardcoded tier alias 'strong') NEVER silently pins or forces a model,
  //    while effort-only preserves preferredThoughtLevel on routing_mode='auto' for AdaptiveModelRouter
  for (const [label, extraInput, expectedEffort] of [
    ['effort-only', { effort: 'high' as const }, 'high'],
    ['complexity-only', { complexityScore: 0.9 }, undefined],
    ['alias-strong', { model: 'strong', effort: 'high' as const }, 'high'],
  ] as const) {
    h.admit(`Task ${label}`)
    const r = h.claim('router')
    const res = await h.tools(r, { threads }).tool({
      name: 'open_task_thread',
      callId: `open-${label}`,
      input: { title: `Task ${label}`, initialBrief: `Handle ${label}`, ...extraInput },
    }) as { sessionId: string; recommendedModel?: string; recommendedEffort?: string }
    expect(res.recommendedModel).toBeUndefined()
    expect(res.recommendedEffort).toBe(expectedEffort)
    expect(findTaskThread(db, res.sessionId, h.sessionId)?.config).toEqual({
      routingMode: 'auto', model: null, thoughtLevel: null,
    })

    if (label === 'effort-only') {
      const startedEffort = startTaskThreadInTransaction(db, h.sessionId, res.sessionId, {}, {
        now: 5002, runEpoch: 'epoch', maxPromptBytes, desktopEnabled: false,
      })
      expect(startedEffort.result).toBe('started')
      if (startedEffort.result === 'started') {
        const effortRouting = readTurnInput(db, startedEffort.turn.id).routing
        expect(effortRouting).toMatchObject({
          routingMode: 'auto',
          pinnedModel: null,
          pinnedThoughtLevel: null,
          preferredThoughtLevel: 'high',
        })
        expect(effortRouting.preferredModel).toBeUndefined()
        const effortCtx = modelRoutingContext(effortRouting, {
          instruction: 'Handle effort-only', multimodal: false, desktop: false, browserEnabled: false,
        })
        expect(effortCtx.preferredArm).toBeUndefined()
        expect(effortCtx.preferredThoughtLevel).toBe('high')
        const adaptiveRouter = new AdaptiveModelRouter(db, seededRandom(7))
        // Selects a healthy 'high' arm adaptively without pinning a hardcoded model
        const chosen = adaptiveRouter.choose([
          { modelId: 'gemini-4-hydrogen', thoughtLevel: 'low' },
          { modelId: 'gemini-4-hydrogen', thoughtLevel: 'medium' },
          { modelId: 'gemini-4-neon', thoughtLevel: 'medium' },
          { modelId: 'gemini-4-neon', thoughtLevel: 'high' },
        ], effortCtx, 5002)
        expect(chosen).toMatchObject({ modelId: 'gemini-4-neon', thoughtLevel: 'high' })
        // Under high quota pressure on 'high', gracefully falls back along effortFallbackOrder to healthy 'medium'
        const fallback = adaptiveRouter.choose([
          { modelId: 'gemini-4-hydrogen', thoughtLevel: 'low', quotaPressure: 0.1 },
          { modelId: 'gemini-4-hydrogen', thoughtLevel: 'medium', quotaPressure: 0.1 },
          { modelId: 'gemini-4-neon', thoughtLevel: 'high', quotaPressure: 0.9 },
        ], effortCtx, 5002)
        expect(fallback).toMatchObject({ modelId: 'gemini-4-hydrogen', thoughtLevel: 'medium' })
      }
    }
  }

  // 4. Explicit user ConfigPills override switches routingMode to 'pinned'
  h.admit('Explicit user override task')
  const overrideRouter = h.claim('router')
  const overrideRes = await h.tools(overrideRouter, { threads }).tool({
    name: 'open_task_thread',
    callId: 'open-override',
    input: { title: 'Override test', initialBrief: 'Test explicit pin', model: 'gemini-4-neon', effort: 'high' },
  }) as { sessionId: string }
  const edited = patchTaskThreadConfig(db, overrideRes.sessionId, h.sessionId, { model: 'gemini-4-hydrogen', thoughtLevel: 'low' }, 5005)
  expect(edited).toMatchObject({ result: 'updated' })
  expect(findTaskThread(db, overrideRes.sessionId, h.sessionId)?.config).toEqual({
    routingMode: 'pinned', model: 'gemini-4-hydrogen', thoughtLevel: 'low',
  })
  const startedPinned = startTaskThreadInTransaction(db, h.sessionId, overrideRes.sessionId, {}, {
    now: 5006, runEpoch: 'epoch', maxPromptBytes, desktopEnabled: false,
  })
  expect(startedPinned.result).toBe('started')
  if (startedPinned.result === 'started') {
    expect(readTurnInput(db, startedPinned.turn.id).routing).toMatchObject({
      routingMode: 'pinned',
      pinnedModel: 'gemini-4-hydrogen',
      pinnedThoughtLevel: 'low',
    })
  }
})

it('resolves safe relative project directories against authorized projectRoots while rejecting traversal, tilde, symlink, and ambiguous matches (M1)', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hachimi-rel-proj-')))
  try {
    const rootA = join(base, 'root-a')
    const rootB = join(base, 'root-b')
    const outside = join(base, 'outside')
    mkdirSync(join(rootA, 'project-cabaret'), { recursive: true })
    mkdirSync(join(rootA, 'shared-name'), { recursive: true })
    mkdirSync(join(rootB, 'shared-name'), { recursive: true })
    mkdirSync(outside, { recursive: true })
    symlinkSync(outside, join(rootA, 'evil-link'))

    const dirs = projectDirectories([rootA, rootB], [join(rootA, 'reports')])
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, 1)
    const orchestrator = createTaskThreadOrchestrator({
      db,
      sessionId,
      epoch: 'epoch',
      events: createGatewayEvents(),
      shutdown: new AbortController().signal,
      attachmentsEnabled: false,
      workerEnabled: true,
      desktopEnabled: false,
      projectDirectory: dirs.directory,
      projectRoots: dirs.roots,
      timeline: () => {},
      admitted: () => {},
      stop: () => { throw new Error('unused') },
    })

    // Valid unique relative directory resolves canonically inside authorized projectRoots
    expect(orchestrator.hooks.directory('project-cabaret')).toEqual({
      cwd: join(rootA, 'project-cabaret'),
      branchLabel: null,
    })
    // Absolute path still works directly
    expect(orchestrator.hooks.directory(join(rootA, 'project-cabaret'))).toEqual({
      cwd: join(rootA, 'project-cabaret'),
      branchLabel: null,
    })
    // Security rejections: traversal, tilde, symlink escape, missing dir, ambiguous multi-root match
    for (const bad of ['../outside', 'project-cabaret/../../outside', '~/outside', 'evil-link', 'nonexistent', 'shared-name']) {
      expect(() => orchestrator.hooks.directory(bad)).toThrow(/invalid_project_directory/u)
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

it('exposes workspace-root to Primary Workers and scopes local code-edit autonomy wording between Primary Workers and Task Threads (P5)', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'hachimi-wp-p5-'))
  try {
    using db = openDatabase(':memory:')
    const h = fixture(db)
    const attachments = createAttachmentStore(db, workspace)

    // Primary Worker (!project, !isThread): gets workspace-root and conditional file-edit guidance
    const primaryMsg = h.admit('Inspect README.md in workspace', { deterministic: true })
    const primaryTurn = claimTask(db, h.sessionId, 'worker', 'epoch', 100)!
    expect(primaryTurn.parentTurnId).toBe(primaryMsg.turn!.id)
    const primaryBlocks = await workerPrompt(db, workspace, attachments, primaryTurn, readTurnInput(db, primaryTurn.id), primaryTurn.id)
    const primaryJson = JSON.stringify(primaryBlocks)
    expect(primaryBlocks.some((b) => b.type === 'text' && b._meta?.['hachimi/context'] === 'workspace-root' && b.text.includes(workspace))).toBe(true)
    expect(primaryJson).toContain('仅当用户任务明确要求修改本地代码或文件时')

    // Task Thread (project + isThread): gets project-roots (not duplicate workspace-root) and thread edit guidance
    const threadCreated = transaction(db, () => createTaskThreadInTransaction(db, h.sessionId, {
      localId: 'tt-p5', title: 'Edit repo', text: 'Refactor module',
    }, { now: 110, runEpoch: 'epoch', maxPromptBytes }, { key: 'client:tt-p5' }))
    if (threadCreated.result !== 'created') throw new Error(threadCreated.result)
    const threadTurn = claimTask(db, h.sessionId, 'worker', 'epoch', 111)!
    const threadBlocks = await workerPrompt(
      db, workspace, attachments, threadTurn, readTurnInput(db, threadTurn.id), threadTurn.id,
      false, false, false, { workspace, roots: [workspace], cwd: workspace },
    )
    expect(threadBlocks.some((b) => b.type === 'text' && b._meta?.['hachimi/context'] === 'project-roots')).toBe(true)
    expect(threadBlocks.some((b) => b.type === 'text' && b._meta?.['hachimi/context'] === 'workspace-root')).toBe(false)
    expect(JSON.stringify(threadBlocks)).toContain('按任务要求编写与修改本地代码')
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})
