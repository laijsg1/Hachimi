import { randomUUID } from 'node:crypto'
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
import { commitRouterMutation, finishRouterDecision, readRouterDecision, setRouterDispatch } from '../src/db/router-decisions.ts'
import { finishRouterVerification } from '../src/db/router-verification-commit.ts'
import { beginRouterVerification, readRouterCheck } from '../src/db/router-checks.ts'
import { readRouterIntentInput } from '../src/db/router-intent-input.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { insertTimelineMessage, listMessagesV2 } from '../src/db/sessions.ts'
import { beginCancellation, recoverPrimaryTasks, recordOperation, settleCancellation, stalledTasks } from '../src/db/steering.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createRouterTools } from '../src/services/router-tools.ts'
import { verifyRouterIntent } from '../src/services/router-intent-guard.ts'
import { drainMemory } from './support/memory.ts'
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
  expect(source?.version).toBe(1)
  expect(source?.version === 1 && source.originUserText).toBe(text)
  expect(source?.version === 1 && source.referencedWorker).toEqual(reference ? { turnId: task.id, generation: 1 } : null)
  expect(source?.activeWorkers[0]).toEqual({ turnId: task.id, generation: 1, title: task.title, originUserText: 'weekly data analysis' })
  expect(JSON.stringify(source)).not.toContain('Untrusted quoted assistant text')
  const proposed = vi.fn()
  const { tool } = h.tools(router, { onProposal: proposed, threads: {
    workerEnabled: true, desktopEnabled: false, directory: (cwd) => ({ cwd, branchLabel: null }), publish() {}, created() {},
  } })
  const result = await tool(controlCall(task, instruction))
  expect(result).toEqual({ status: 'pending_verification' })
  expect(await tool(controlCall(task, instruction))).toEqual(result)
  expect(await tool(controlCall(task, instruction, 'new'))).toHaveProperty('error')
  expect(await tool(controlCall(task, instruction ? instruction + ' altered' : 'unexpected'))).toHaveProperty('error')
  expect(proposed).toHaveBeenCalledOnce()
  expect(await tool(dispatchCall('late'))).toHaveProperty('error')
  expect(await tool({ name: 'open_task_thread', callId: 'late', input: { title: 'Extra', initialBrief: 'Do something else' } })).toHaveProperty('error')
  setRouterDispatch(db, router, true, 120)
  expect(readRouterDecision(db, router.id)).toMatchObject({ phase: 'pending', allow_fallback_dispatch: 0 })
  expect(finishRouterDecision(db, router, 120, { status: 'completed', fallback: true, text: 'Stopped already', timedOut: false })).toBeUndefined()
  expect(findTask(db, task.id)?.executionStatus).toBe('running')
  expect(db.prepare('SELECT instruction FROM steer_queue').get()).toBeUndefined()
  const lease = beginRouterVerification(db, router, 130)!
  expect(lease.input).toEqual(source)
  const decision = await verifyRouterIntent(lease.input!, new AbortController().signal,
    () => ({ intent: instruction === undefined ? 'stop' : 'steer', targetTurnId: task.id, ...(instruction !== undefined && { instruction }) }), microUsage)
  expect(finishRouterVerification(db, router, 140, { decision, lease: 'old-lease', fallback: true })).toBeUndefined()
  expect(finishRouterVerification(db, { ...router, runEpoch: 'stale' }, 140, { decision, lease: lease.lease, fallback: true })).toBeUndefined()
  const done = finishRouterVerification(db, router, 140, { decision, lease: lease.lease, fallback: true })
  expect(done?.result?.settlement?.message?.text).toBe(instruction === undefined ? '已提交停止请求。' : '已提交改向请求。')
  expect(findTask(db, task.id)?.executionStatus).toBe('cancelling')
  if (sibling) expect(findTask(db, sibling.id)?.executionStatus).toBe('running')
  expect(db.prepare('SELECT instruction FROM steer_queue').get()?.instruction).toBe(instruction)
  expect(readRouterCheck(db, router)).toMatchObject({ state: 'done', lease: null, verdict: instruction ? 'steer' : 'stop' })
})

it.each([
  ['none', { intent: 'none' }, 'unrelated'],
  ['ambiguous', { intent: 'ambiguous' }, 'ambiguous'],
  ['forged excerpt', { intent: 'steer', instruction: 'open the browser' }, 'blocked'],
  ['wrong action', { intent: 'steer', instruction: 'review the totals' }, 'blocked'],
  ['unrelated with a target', { intent: 'none', targetTurnId: 'extra' }, 'failed'],
  ['malformed', { intent: 'none', surplus: 'value' }, 'failed'],
] as const)('clarifies %s for a pending stop without dispatching', async (_label, reply, verdict) => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const { task } = h.liveWorker('weekly totals')
  h.admit('Stop the worker and review the totals')
  const router = h.claim('router')
  expect(await h.tools(router).tool(controlCall(task))).toEqual({ status: 'pending_verification' })
  const lease = beginRouterVerification(db, router, 120)!
  const decision = await verifyRouterIntent(lease.input!, new AbortController().signal,
    () => 'instruction' in reply ? { ...reply, targetTurnId: task.id } : reply, microUsage)
  finishRouterVerification(db, router, 130, { decision, lease: lease.lease, fallback: true })
  expect(findTask(db, task.id)?.executionStatus).toBe('running')
  expect(readRouterDecision(db, router.id)).toMatchObject({ committed_action: 'ask_clarification', allow_fallback_dispatch: 0 })
  expect(readRouterCheck(db, router)?.verdict).toBe(verdict)
})

it('blocks the pending proposal if another instruction advances the target generation during verification', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const { task, message } = h.liveWorker('original request')
  const request = h.admit('Stop this job', { replyToMessageId: message.id })
  const router = h.claim('router')
  const { tool } = h.tools(router)
  expect(await tool(controlCall(task))).toEqual({ status: 'pending_verification' })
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
  expect(db.prepare('SELECT count(*) AS count FROM memory_distillation WHERE source_user_message_id IN (?, ?)').get(command.message.id, invalid.message.id)?.count).toBe(0)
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
  const router = h.claim('router')
  expect(await h.tools(router).tool(controlCall(task))).toEqual({ status: 'pending_verification' })
  const lease = beginRouterVerification(db, router, 45_100)!
  expect(stalledTasks(db, h.sessionId, task.startedAtMs + 55_000, 0)).toEqual([])
  const decision = await verifyRouterIntent(lease.input!, new AbortController().signal,
    () => ({ intent: 'stop', targetTurnId: task.id }), microUsage)
  expect(finishRouterVerification(db, router, lease.deadline + 1, { decision, lease: lease.lease, fallback: true })
    ?.result?.settlement?.message?.text).toContain('请引用')
  expect(readRouterCheck(db, router)?.verdict).toBe('failed')
  expect(findTask(db, task.id)?.executionStatus).toBe('running')
})

it('allows only one transactional fallback and identifies unrecovered Routers after 55 seconds', () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  h.admit('Read public information')
  const task = h.claim('router')
  expect(stalledTasks(db, h.sessionId, task.startedAtMs + 54_999, 0)).toEqual([])
  expect(stalledTasks(db, h.sessionId, task.startedAtMs + 55_000, 0)).toMatchObject([{ id: task.id }])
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

it.each(['dispatch_worker', 'open_task_thread'] as const)('allows %s even when allow_fallback_dispatch is 0 before any proposal', async (action) => {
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
  const router = h.claim('router')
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

it('commits the verifier verbatim excerpt when Router proposes the same steer action and target with different excerpt slicing', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const { task } = h.liveWorker('统计本周冷热启动占比')
  h.admit('把正在跑的那个任务改成只统计移动端流量')
  const router = h.claim('router')
  expect(await h.tools(router).tool(controlCall(task, '移动端流量汇总'))).toEqual({ status: 'pending_verification' })
  const lease = beginRouterVerification(db, router, 120)!
  const decision = await verifyRouterIntent(lease.input!, new AbortController().signal,
    () => ({ intent: 'steer', targetTurnId: task.id, instruction: '改成只统计移动端流量' }), microUsage)
  const done = finishRouterVerification(db, router, 130, { decision, lease: lease.lease, fallback: false })
  expect(done?.result?.settlement?.message?.text).toBe('已提交改向请求。')
  expect(readRouterDecision(db, router.id)?.committed_action).toBe('steer_worker')
  expect(db.prepare('SELECT instruction FROM steer_queue').get()?.instruction).toBe('改成只统计移动端流量')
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
