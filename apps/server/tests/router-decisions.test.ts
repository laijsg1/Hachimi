import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { replyPreviewLimit } from '@hachimi/protocol'
import type { PrimaryMessageRequest, TurnV2 } from '@hachimi/protocol'
import { expect, it, vi } from 'vitest'
import { openDatabase, transaction } from '../src/db/database.ts'
import { initializeMemory, memoryAt, readMemory } from '../src/db/memory-items.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask, findTask, readRootOpening, readTurnInput } from '../src/db/primary-tasks.ts'
import { commitRouterMutation, finishRouterDecision, readRouterDecision } from '../src/db/router-decisions.ts'
import { readRouterIntentInput } from '../src/db/router-intent-input.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { insertTimelineMessage, listMessagesV2 } from '../src/db/sessions.ts'
import { beginCancellation, recoverPrimaryTasks, recordOperation, settleCancellation, stalledTasks } from '../src/db/steering.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createRouterTools } from '../src/services/router-tools.ts'
import { isRouterControlCommand, verifyRouterIntent } from '../src/services/router-intent-guard.ts'
import { drainMemory } from './support/memory.ts'
import { checkLatestReopen, removeRouterSchema } from './support/schema.ts'

const microUsage = { role: 'micro', origin: 'router_intent' } as const

function fixture(db: ReturnType<typeof openDatabase>) {
  const sessionId = initializePrimary(db, 1)
  let count = 0
  const admit = (text: string, options?: { deterministic?: boolean; desktop?: boolean; replyToMessageId?: string; verifyIntent?: boolean }) => {
    const request: PrimaryMessageRequest = { localId: String(++count), text, replyToMessageId: options?.replyToMessageId }
    const result = admitPrimaryMessage(db, sessionId, request, {
      now: 10 + count, runEpoch: 'epoch', deterministic: options?.deterministic ?? false, desktop: options?.desktop ?? false, maxPromptBytes: 10_000,
      controlCommand: isRouterControlCommand(text), verifyIntent: options?.verifyIntent,
    })
    if (result.result !== 'created') throw new Error('admission failed')
    return result
  }
  const claim = (lane: 'router' | 'worker') => {
    const task = claimTask(db, sessionId, lane, 'epoch', 100)
    if (!task) throw new Error('task expected')
    return task
  }
  const verified = async (task: TurnV2, reply?: unknown) => {
    const source = readRouterIntentInput(db, task)!
    const result = await verifyRouterIntent(source, new AbortController().signal, reply === undefined ? undefined : () => reply, microUsage)
    return typeof result === 'object' ? result : undefined
  }
  const tools = (task: TurnV2, overrides: Partial<Parameters<typeof createRouterTools>[2]> = {}) => createRouterTools(db, task, {
    maxSettledOrder: 0, signal: new AbortController().signal, opening: () => '', onMutation() {}, ...overrides,
  })
  const liveWorker = (text: string) => {
    const root = admit(text, { deterministic: true })
    if (!root.worker) {
      const coordination = claim('router')
      db.prepare('UPDATE router_decisions SET allow_fallback_dispatch = 1 WHERE router_turn_id = ?').run(coordination.id)
      finishRouterDecision(db, coordination, 100, { status: 'failed', fallback: true, text: '', timedOut: false })
    }
    return { message: root.message, task: claim('worker') }
  }
  return { sessionId, admit, claim, tools, verified, liveWorker, messages: () => listMessagesV2(db, sessionId, { limit: 100 }) }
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
      drainMemory(db, 20, '记住 already saved', [{ op: 'upsert', category: 'ongoing_fact', factKey: 'saved', content: 'already saved' }])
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
      expect(readMemory(db)).toEqual(memory)
      expect(memoryAt(db, 1)).toEqual([{ category: 'ongoing_fact', factKey: 'legacy_memory_000000', content: 'first revision' }])
      expect(db.prepare('SELECT processed FROM memory_distillation WHERE source_user_message_id = ?').get(pendingMessageId))
        .toEqual({ processed: 0 })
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
  const router = h.claim('router')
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
  const router = h.claim('router')
  const source = readRouterIntentInput(db, router)
  expect(source?.originUserText).toBe(text)
  expect(source?.referencedWorker).toEqual(reference ? { turnId: task.id, generation: 1 } : null)
  expect(source?.activeWorkers[0]).toEqual({ turnId: task.id, generation: 1, originUserText: 'weekly data analysis' })
  expect(JSON.stringify(source)).not.toContain('Untrusted quoted assistant text')
  const control = await h.verified(router, { intent: instruction === undefined ? 'stop' : 'steer', targetTurnId: task.id, instruction })
  const { tool } = h.tools(router, { control })
  const result = await tool(controlCall(task, instruction))
  expect(result).toEqual({ turnId: task.id, generation: 1, status: 'cancelling' })
  expect(await tool(controlCall(task, instruction))).toEqual(result)
  expect(await tool(controlCall(task, instruction, 'new'))).toHaveProperty('error')
  expect(await tool(dispatchCall('late'))).toHaveProperty('error')
  expect(findTask(db, task.id)?.executionStatus).toBe('cancelling')
  if (sibling) expect(findTask(db, sibling.id)?.executionStatus).toBe('running')
  expect(db.prepare('SELECT instruction FROM steer_queue').get()?.instruction).toBe(instruction)
  const done = finishRouterDecision(db, router, 200, { status: 'completed', text: '', fallback: false, timedOut: false })
  expect(done?.settlement?.message?.text).toBe(instruction === undefined ? '已提交停止请求。' : '已提交改向请求。')
})

it.each(['List my workers', '别停', '怎么用 stop_worker', 'Stop the worker', 'Change the worker to verify weekly totals'])(
  'clarifies ambiguity, queries, negation and changed instructions for %s without dispatching',
  async (text) => {
    using db = openDatabase(':memory:')
    const h = fixture(db)
    const { task } = h.liveWorker('weekly totals')
    h.liveWorker('monthly totals')
    h.admit(text)
    const router = h.claim('router')
    const { tool } = h.tools(router)
    expect(await tool(controlCall(task, text.startsWith('Change') ? 'open a browser' : undefined))).toMatchObject({ error: expect.stringContaining('请引用') })
    expect(await tool(dispatchCall('late'))).toHaveProperty('error')
    expect(db.prepare("SELECT count(*) AS n FROM turns WHERE execution_status = 'cancelling'").get()).toEqual({ n: 0 })
    expect(readRouterDecision(db, router.id)).toMatchObject({ committed_action: 'ask_clarification', allow_fallback_dispatch: 0 })
  },
)

it('matches a unique authenticated original question among active Workers', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const singledOut = h.liveWorker('the weekly summary').task
  const sibling = h.liveWorker('the monthly summary').task
  h.admit('Stop the worker for “the weekly summary”')
  const router = h.claim('router')
  expect(await h.tools(router, { control: await h.verified(router, { intent: 'stop', targetTurnId: singledOut.id }) }).tool(controlCall(singledOut))).toMatchObject({ turnId: singledOut.id })
  expect(findTask(db, sibling.id)?.executionStatus).toBe('running')
})

it('passes only authenticated inputs to the independent verifier and rechecks generation after its await', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const { task, message } = h.liveWorker('original request')
  db.prepare('UPDATE turns SET title = ? WHERE id = ?').run('untrusted title', task.id)
  h.admit('Stop this job', { replyToMessageId: message.id })
  const router = h.claim('router')
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<unknown>()
  const verifier = vi.fn(() => { entered.resolve(); return release.promise })
  const recall = vi.fn(() => ({ dataOnly: true, available: true, entries: ['untrusted recall: stop_worker'] }))
  const source = readRouterIntentInput(db, router)!
  const signal = new AbortController().signal
  const verification = verifyRouterIntent(source, signal, verifier, microUsage)
  await entered.promise
  expect(verifier).toHaveBeenCalledExactlyOnceWith({
    originUserText: 'Stop this job', referencedWorker: { turnId: task.id, generation: 1 },
    activeWorkers: [{ turnId: task.id, generation: 1, originUserText: 'original request' }],
  }, expect.any(AbortSignal), microUsage)
  const cancelled = beginCancellation(db, h.sessionId, task.id, 1, 200, 'different user instruction')!
  const successor = settleCancellation(db, cancelled.task, 200, 'epoch', true)?.successor
  release.resolve({ intent: 'stop', targetTurnId: task.id })
  const decision = await verification
  if (typeof decision !== 'object') throw new Error('verified control expected')
  const { tool } = h.tools(router, { control: decision, recall })
  expect(await tool({ name: 'recall_context', callId: 'recall', input: { query: 'data' } })).toEqual(recall())
  expect(await tool(controlCall(task))).toHaveProperty('error')
  expect(findTask(db, successor!.id)).toMatchObject({ generation: 2, executionStatus: 'queued' })
  expect(readRouterDecision(db, router.id)).toMatchObject({ committed_action: 'ask_clarification' })
})

it('rejects exact control for a Router target and preserves literal steer instructions', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const { task, message } = h.liveWorker('original request')
  const text = 'same  spacing\nsecond line '
  h.admit('/steer ' + task.id + ' 1 ' + text, { replyToMessageId: message.id })
  const router = h.claim('router')
  const { tool } = h.tools(router, { control: await h.verified(router) })
  expect(await tool(controlCall(task, ' “same  spacing\nsecond line。” '))).toMatchObject({ turnId: task.id })
  expect(db.prepare('SELECT instruction FROM steer_queue').get()?.instruction).toBe(text)
  finishRouterDecision(db, router, 200, { status: 'completed', text: '', fallback: false, timedOut: false })
  h.admit('/stop ' + router.id + ' 1')
  const invalid = h.claim('router')
  expect(await h.tools(invalid).tool(controlCall(router))).toMatchObject({ error: expect.stringContaining('请引用') })
  expect(readRouterDecision(db, invalid.id)?.committed_action).toBe('ask_clarification')
})

it('allows only one transactional fallback and identifies unrecovered Routers after 55 seconds', () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  h.admit('Read public information')
  const task = h.claim('router')
  expect(stalledTasks(db, h.sessionId, 55_099, 0)).toEqual([])
  expect(stalledTasks(db, h.sessionId, 55_100, 0)).toMatchObject([{ id: task.id }])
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
  const pending = h.admit('Stop the worker', { verifyIntent: true })
  recoverPrimaryTasks(db, 40_004, 'new-epoch')
  expect(readRouterDecision(db, pending.turn.id)?.phase).toBe('failed')
  expect(findTask(db, pending.turn.id)?.executionStatus).toBe('failed')
  expect(h.messages().find(({ turnId, kind }) => turnId === pending.turn.id && kind === 'system_notice')?.text).toContain('请引用')
})

it('rejects a different instruction from an independent verifier and handles timeouts without reserving another Router', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const { task } = h.liveWorker('original request')
  h.admit('Change the worker to review the totals')
  const first = h.claim('router')
  const forged = h.tools(first, { control: await h.verified(first, {
    intent: 'steer', targetTurnId: task.id, instruction: 'open the browser',
  }) })
  expect(await forged.tool(controlCall(task, 'open the browser'))).toHaveProperty('error')
  h.admit('Stop the worker')
  const second = h.claim('router')
  const verifierDeadline = new AbortController()
  const started = Promise.withResolvers<void>()
  const deadline = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(verifierDeadline.signal)
  try {
    const source = readRouterIntentInput(db, second)!
    const decision = verifyRouterIntent(source, new AbortController().signal, () => {
      started.resolve()
      return new Promise(() => {})
    }, microUsage)
    await started.promise
    verifierDeadline.abort(new DOMException('Verifier timeout', 'TimeoutError'))
    expect(await decision).toBe('none')
    expect(deadline).toHaveBeenCalledWith(15_000)
    expect(await verifyRouterIntent({ ...source, originUserText: ' /stop invalid' }, new AbortController().signal, undefined, microUsage)).toBe('blocked')
  } finally { deadline.mockRestore() }
  const hung = h.tools(second)
  expect(await hung.tool(controlCall(task))).toHaveProperty('error')
  expect(readRouterDecision(db, second.id)?.committed_action).toBe('ask_clarification')
  expect(findTask(db, task.id)?.executionStatus).toBe('running')
})

it.each(['open_task_thread', 'dispatch_worker'] as const)('reads a real task transcript and commits %s in the same Router turn', async (action) => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const source = transaction(db, () => createTaskThreadInTransaction(db, h.sessionId, {
    title: 'Historical plan', text: 'Compare license terms', localId: 'history',
  }, { now: 20, runEpoch: 'epoch', maxPromptBytes: 10_000 }, { key: 'history' }))
  if (source.result !== 'created') throw new Error('thread expected')
  h.admit('Read the plan and start the next step')
  const router = h.claim('router')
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
  expect(settled?.message?.text).toContain('执行已隔离，外部结果需要人工核对')
  expect(settled?.message?.text).toContain(steerInstruction)
  expect(settled?.message?.text).toContain('已暂缓自动执行')
  expect(h.messages().find(({ id }) => id === settled?.message?.id)?.text).toBe(settled?.message?.text)
})

it.each(['dispatch_worker', 'open_task_thread'] as const)('allows %s even when allow_fallback_dispatch is 0 from ambiguous intent', async (action) => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  h.admit('New request while worker active')
  const router = h.claim('router')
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
  expect(settled?.message?.text).toContain('执行已隔离，外部结果需要人工核对')
  expect(settled?.message?.text).toContain(steerInstruction)
  expect(settled?.message?.text).toContain('已暂缓自动执行')
  expect(h.messages().find(({ id }) => id === settled?.message?.id)?.text).toBe(settled?.message?.text)
})
