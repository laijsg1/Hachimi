import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PrimaryMessageRequest, TurnV2 } from '@hachimi/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { maxSettledOrder, settleContextEntry } from '../src/db/context-archive.ts'
import { recallContext } from '../src/db/context-recall.ts'
import { createPermissionWithOutbox } from '../src/db/permissions.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readFrozenContext, readTaskContext } from '../src/db/primary-read.ts'
import { claimScheduledTask, claimTask, completeTask, findTask, queuedTaskLane, readTurnInput } from '../src/db/primary-tasks.ts'
import { findRouterBatch, inspectRouterQueue, routerBatchSources, splitUnstartedRouterBatch, startRouterBatchPrompt } from '../src/db/router-batches.ts'
import { beginRouterVerification, readRouterCheck, registerRouterProposal } from '../src/db/router-checks.ts'
import { commitRouterMutation, finishRouterDecision, finishRouterFault, readRouterDecision } from '../src/db/router-decisions.ts'
import { finishRouterVerification } from '../src/db/router-verification-commit.ts'
import { readRouterIntentInput } from '../src/db/router-intent-input.ts'
import { saveState } from '../src/db/runtime-state.ts'
import { createSession, insertTimelineMessage } from '../src/db/sessions.ts'
import { startTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { beginCancellation, recordOperation, recoverPrimaryTasks, settleCancellation } from '../src/db/steering.ts'
import { initializePrimary, readSessionConfig, saveSessionConfig } from '../src/db/workbench-state.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { routerPrompt, workerPrompt } from '../src/services/primary-context.ts'
import { createMemoryBudget } from '../src/services/memory-budget.ts'
import { createPrimaryScheduler } from '../src/services/primary-scheduler.ts'
import { verifyRouterIntent } from '../src/services/router-intent-guard.ts'
import { admitWorkerFixture } from './support/worker-admission.ts'

const t0 = 10_000
const usage = { role: 'micro', origin: 'router_intent' } as const
const finish = { status: 'completed', fallback: false, timedOut: false, text: '共享答复' } as const
const dispatch = { action: 'dispatch_worker', callId: 'dispatch', opening: '不要单独写入开场',
  input: { dispatchKey: 'work', title: '后台任务', instruction: '完成合并后的簿记任务' } } as const

function fixture(db: ReturnType<typeof openDatabase>) {
  const session = initializePrimary(db, t0 - 100)
  const options = { now: t0, runEpoch: 'epoch', deterministic: false, desktop: false, maxPromptBytes }
  function send(at: number, text: string, fields: Partial<PrimaryMessageRequest> = {}, owner = session) {
    const result = admitPrimaryMessage(db, owner, { localId: randomUUID(), text, ...fields }, { ...options, now: t0 + at })
    if (result.result !== 'created') throw new Error('Could not admit message: ' + result.result)
    return result
  }
  function claim(at: number, owner = session, epoch = 'epoch') {
    return claimScheduledTask(db, owner, 'router', epoch, t0 + at)
  }
  function rows(task: TurnV2) { return routerBatchSources(db, task.sessionId, task.userMessageId) }
  function target(text: string, owner = session) {
    const result = admitWorkerFixture(db, owner, { localId: randomUUID(), text }, { ...options, now: t0 - 10 })
    if (result.result !== 'created' || !result.worker) throw new Error('Could not seed Worker')
    return { ...result, worker: result.worker }
  }
  return { session, options, send, claim, rows, target, db }
}

afterEach(() => vi.useRealTimers())

it.each([[0, 500, 999], [0, 999, 1000]])('claims the fixed inclusive window for %i/%i/%i ms', (...times) => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const messages = times.map((ms) => h.send(ms, '  原文\n' + ms + '  '))
  const due = vi.fn()
  expect(queuedTaskLane(db, h.session, [], [], t0 + 1000, due)).toBeUndefined()
  expect(due).toHaveBeenCalledExactlyOnceWith(t0 + 1001)
  expect(h.claim(1000)).toBeUndefined()
  expect(queuedTaskLane(db, h.session, [], [], t0 + 1001)).toBe('router')
  const claimed = h.claim(1001)!
  expect(claimed.task.id).toBe(messages[2]!.turn.id)
  expect(claimed.followers.map(({ id, executionStatus }) => [id, executionStatus]))
    .toEqual(messages.slice(0, 2).map(({ turn }) => [turn.id, 'completed']))
  expect(claimed.followers.every(({ id }) => !readRouterDecision(db, id))).toBe(true)
  expect(h.rows(claimed.task).map(({ messageId, seq, text }) => ({ messageId, seq, text })))
    .toEqual(messages.map(({ message }) => ({ messageId: message.id, seq: message.seq, text: message.text })))
  expect(findRouterBatch(db, h.session, messages[0]!.message.id)).toMatchObject({ started: false, highSeq: messages[2]!.message.seq })
  expect(db.prepare('SELECT count(*) AS count FROM archived_exchanges').get()?.count).toBe(0)
})

it('excludes a message at 1001 ms and gives the fifth message its own window after an immediate four-member claim', () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const first = h.send(0, 'First')
  const next = h.send(1001, 'Next')
  expect(h.claim(1001)?.task.id).toBe(first.turn.id)
  expect(h.claim(2001)).toBeUndefined()
  expect(h.claim(2002)?.task.id).toBe(next.turn.id)
  const sameMillisecond = Array.from({ length: 5 }, (_, i) => h.send(3000, 'Burst ' + i))
  const full = h.claim(3000)!
  expect(h.rows(full.task).map(({ messageId }) => messageId)).toEqual(sameMillisecond.slice(0, 4).map(({ message }) => message.id))
  expect(h.claim(4000)).toBeUndefined()
  expect(h.claim(4001)?.task.id).toBe(sameMillisecond[4]!.turn.id)
})

it('runs exact H at admission, cuts the prefix, isolates sessions and keeps idempotent retries out of the window', () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const target = h.target('Existing job')
  const first = h.send(0, 'Before stop', { localId: 'same-id' })
  const separate = h.send(200, 'Other session', {}, createSession(db, 'Other', t0).id)
  const stop = h.send(500, '/stop ' + target.worker.id + ' 1')
  const last = h.send(700, 'After stop')
  const retry = admitPrimaryMessage(db, h.session, { localId: 'same-id', text: 'Before stop' }, { ...h.options, now: t0 + 999 })
  expect(retry).toMatchObject({ result: 'existing', message: { id: first.message.id }, turn: { id: first.turn.id } })
  expect(stop.cancellation?.task.id).toBe(target.worker.id)
  expect(stop.settlement?.message?.text).toBe('已提交停止请求。')
  expect(h.claim(200, separate.turn.sessionId)?.task.id).toBe(separate.turn.id)
  expect(h.claim(1001)?.task.id).toBe(first.turn.id)
  expect(h.claim(1700)).toBeUndefined()
  expect(h.claim(1701)?.task.id).toBe(last.turn.id)
  expect(db.prepare('SELECT 1 FROM router_batch_members WHERE turn_id = ?').get(stop.turn.id)).toBeUndefined()
})

it('claims an idle single Router message at 0ms while keeping batching active during bursts or active Router turns', () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const idle = h.send(0, 'Single idle message')
  const due = vi.fn()
  const idleQueue = inspectRouterQueue(db, h.session, t0)
  expect(idleQueue).toMatchObject({ head: { id: idle.turn.id }, members: [{ id: idle.turn.id }] })
  expect(idleQueue?.dueAt).toBeUndefined()
  expect(queuedTaskLane(db, h.session, [], [], t0, due)).toBe('router')
  expect(due).not.toHaveBeenCalled()
  const active = h.claim(0)!
  expect(active.task.id).toBe(idle.turn.id)
  expect(active.task.startedAtMs).toBe(t0)
  expect(findRouterBatch(db, h.session, idle.message.id)).toMatchObject({ count: 1, highSeq: idle.message.seq })

  const queuedDuringActive = h.send(100, 'Follow-up while router is running')
  expect(inspectRouterQueue(db, h.session, t0 + 100)?.dueAt).toBe(t0 + 1101)
  expect(queuedTaskLane(db, h.session, [], [], t0 + 100, due)).toBeUndefined()
  expect(due).toHaveBeenCalledExactlyOnceWith(t0 + 1101)
  const burstFollowUp = h.send(300, 'Second follow-up in window')
  expect(h.claim(1100)).toBeUndefined()
  const merged = h.claim(1101)!
  expect(merged.task.id).toBe(burstFollowUp.turn.id)
  expect(h.rows(merged.task).map(({ messageId }) => messageId)).toEqual([queuedDuringActive.message.id, burstFollowUp.message.id])

  completeTask(db, active.task, 'completed', t0 + 1102, null, { text: 'Done 1', attachments: [] })
  completeTask(db, merged.task, 'completed', t0 + 1103, null, { text: 'Done 2', attachments: [] })
  const activeNext = h.claim(1150)
  expect(activeNext).toBeUndefined()
  const runningSolo = h.send(1150, 'Solo active')
  const solo = h.claim(1150)!
  expect(solo.task.id).toBe(runningSolo.turn.id)
  const trailing = h.send(1200, 'Arrives while active')
  expect(inspectRouterQueue(db, h.session, t0 + 1200)?.dueAt).toBe(t0 + 2201)
  completeTask(db, solo.task, 'completed', t0 + 1250, null, { text: 'Done solo', attachments: [] })
  expect(inspectRouterQueue(db, h.session, t0 + 1250)?.dueAt).toBeUndefined()
  expect(h.claim(1250)?.task.id).toBe(trailing.turn.id)
})

it('never skips a conflicting reference to combine two compatible messages', () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const one = h.target('First quoted task')
  const two = h.target('Second quoted task')
  const a = h.send(0, 'Quote first', { replyToMessageId: one.message.id })
  const b = h.send(100, 'Quote second', { replyToMessageId: two.message.id })
  const c = h.send(200, 'Quote first again', { replyToMessageId: one.message.id })
  expect(h.claim(1001)?.task.id).toBe(a.turn.id)
  expect(h.claim(1101)?.task.id).toBe(b.turn.id)
  expect(h.claim(1201)?.task.id).toBe(c.turn.id)
})

it('continues another lane without reserving a Router slot and recomputes the timer after rebuilding the scheduler', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(t0)
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const worker = h.target('Queued background execution').worker
  h.send(0, 'First waiting')
  const second = h.send(0, 'Second waiting')
  const budget = createMemoryBudget({ probe: () => ({ hostMemAvailable: Infinity, cgroupAvailable: Infinity }) })
  const reserve = vi.spyOn(budget, 'reserveRouter')
  const execute = vi.fn(async () => {})
  const make = (epoch: string) => createPrimaryScheduler({ db, sessionId: h.session, epoch, shutdown: new AbortController().signal, budget, execute })
  const initial = make('epoch')
  initial.wake()
  await vi.advanceTimersByTimeAsync(500)
  expect(execute.mock.calls).toEqual([[expect.objectContaining({ id: worker.id })]])
  expect(reserve).not.toHaveBeenCalled()
  await initial.close()
  recoverPrimaryTasks(db, Date.now(), 'next')
  const current = make('next')
  try {
    current.wake()
    await vi.advanceTimersByTimeAsync(500)
    expect(reserve).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(reserve).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls[1]).toEqual([expect.objectContaining({ id: second.turn.id, runEpoch: 'next' })])
  } finally { await current.close() }
  expect(vi.getTimerCount()).toBe(0)
})

it('splits the attachment union and wire budget at the incompatible prefix', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-batch-files-'))
  try {
    const store = createAttachmentStore(db, dir)
    const ids = await Promise.all(Array.from({ length: 4 }, (_, i) =>
      store.upload('file-' + i + '.txt', Buffer.from(randomUUID()), 'text/plain').then(({ id }) => id)))
    const first = h.send(0, 'First files', { attachmentIds: ids.slice(0, 2) })
    const second = h.send(500, 'Second files', { attachmentIds: ids.slice(2) })
    expect(h.claim(1001)?.task.id).toBe(first.turn.id)
    expect(h.claim(1501)?.task.id).toBe(second.turn.id)
    const pdf = Buffer.alloc(3 * 1024 * 1024 - 4096, ' ')
    pdf.write('%PDF-1.7\n')
    pdf.write('%%EOF', pdf.length - 5)
    const large = await Promise.all([1, 2, 3].map((i) => store.upload('large-' + i + '.pdf', pdf, 'application/pdf')))
    const a = h.send(2000, 'Large files A', { attachmentIds: large.slice(0, 2).map(({ id }) => id) })
    const b = h.send(2100, 'Large file B', { attachmentIds: [large[2]!.id] })
    expect(h.claim(3001)?.task.id).toBe(a.turn.id)
    expect(h.claim(3101)?.task.id).toBe(b.turn.id)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it('builds full per-message origins for Router, fallback, shared Worker and steer while preserving attachment bindings', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-batch-prompt-'))
  try {
    const store = createAttachmentStore(db, dir)
    const file = await store.upload('source.txt', Buffer.from(randomUUID()), 'text/plain')
    const original = ['开头，保留两列\n' + 'a'.repeat(20_000) + '  ', '后续，保留换行\n' + 'b'.repeat(20_000)]
    const one = h.send(0, original[0]!, { attachmentIds: [file.id] })
    const two = h.send(500, original[1]!)
    const { task } = h.claim(1001)!
    const context = readTaskContext(db, task)
    const prompt = await routerPrompt(context, store, [], context.originText, false)
    expect(prompt.filter(({ _meta }) => _meta?.['hachimi/context'] === 'origin')).toEqual(
      [one, two].map(({ message }) => ({ type: 'text', text: message.text, _meta: { 'hachimi/context': 'origin', messageId: message.id, seq: message.seq } })))
    expect(prompt.map(({ _meta }) => _meta?.['hachimi/context']).join('|')).toContain('origin|attachment:source.txt|origin-identity|origin')
    expect(commitRouterMutation(db, task, { ...dispatch, input: { ...dispatch.input, attachmentIds: [randomUUID()] } }, t0 + 1002)).toBeUndefined()
    const { result } = finishRouterFault(db, task, t0 + 1002, { ...finish, status: 'failed', fallback: true }, undefined, true)
    const worker = result?.dispatch?.worker
    expect(worker).toBeDefined()
    expect(result?.dispatch?.receipt).toBeUndefined()
    const started = claimTask(db, h.session, 'worker', 'epoch', t0 + 1003)!
    const input = readTurnInput(db, started.id)
    expect(input.attachmentIds).toEqual([file.id])
    expect(input.instruction.length).toBeLessThan(32_768)
    expect(db.prepare('SELECT message_id, turn_id FROM attachments WHERE id = ?').get(file.id))
      .toEqual({ message_id: one.message.id, turn_id: one.turn.id })
    const workerBlocks = await workerPrompt(db, dir, store, started, input, undefined)
    expect(workerBlocks.filter(({ _meta }) => _meta?.['hachimi/context'] === 'origin')).toEqual(prompt.filter(({ _meta }) => _meta?.['hachimi/context'] === 'origin'))
    const cancelling = beginCancellation(db, h.session, started.id, started.generation, t0 + 1100, '改为只核对摘要')!.task
    const successor = settleCancellation(db, cancelling, t0 + 1101, 'epoch', true)!.successor!
    expect(readTaskContext(db, successor)).toMatchObject({ parentInput: original.join('\n\n'), steer: '改为只核对摘要' })
    expect(readTurnInput(db, successor.id).attachmentIds).toEqual([file.id])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it.each(['ambiguous', 'missing source', 'foreign source', 'cross-message excerpt', 'valid source'] as const)
('verifies the full ordered clean batch and handles %s', async (outcome) => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const target = h.target('Prepare the ledger')
  h.target('Translate a separate report')
  const first = h.send(0, '请改成  只检查青色记录\n', { replyToMessageId: target.message.id })
  const tail = h.send(500, outcome === 'ambiguous' ? '收回上一条，继续原任务' : '并且沿用报表表头')
  const { task } = h.claim(1001)!
  const clean = readRouterIntentInput(db, task)!
  expect(clean).toMatchObject({ version: 2, messages: [{ sourceMessageId: first.message.id, originUserText: first.message.text },
    { sourceMessageId: tail.message.id, originUserText: tail.message.text }] })
  const excerpt = '只检查青色记录'
  expect(registerRouterProposal(db, task, clean, {
    action: 'steer_worker', callId: 'steer', turnId: target.worker.id, generation: 1, instruction: excerpt, digest: 'same',
  }, t0 + 1002, t0 + 3000, false)).toBe('registered')
  const verification = beginRouterVerification(db, task, t0 + 1003)!
  const sourceMessageId = outcome === 'missing source' ? undefined : outcome === 'foreign source' ? randomUUID()
    : outcome === 'cross-message excerpt' ? tail.message.id : first.message.id
  const reply = outcome === 'ambiguous' ? { intent: 'ambiguous' } : { intent: 'steer', targetTurnId: target.worker.id, instruction: excerpt, sourceMessageId }
  const verdict = await verifyRouterIntent(verification.input!, new AbortController().signal, () => reply, usage)
  const settlement = finishRouterVerification(db, task, t0 + 1004, { decision: verdict, lease: verification.lease, fallback: true })
  if (outcome === 'valid source') {
    expect(settlement?.result?.settlement?.message?.text).toBe('已提交改向请求。')
    expect(settlement?.cancellation?.task.id).toBe(target.worker.id)
  } else {
    expect(settlement?.result?.settlement?.message?.text).toContain('请引用')
    expect(findTask(db, target.worker.id)?.executionStatus).toBe('queued')
    expect(readRouterCheck(db, task)?.verdict).toBe(outcome === 'ambiguous' ? 'ambiguous' : 'blocked')
  }
})

it('archives every original atomically after the shared Worker and steer successor settle', () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const a = h.send(0, 'orchid analytics')
  const b = h.send(999, 'pine color preference')
  const { task } = h.claim(1001)!
  expect(commitRouterMutation(db, task, dispatch, t0 + 1002)?.receipt).toBeUndefined()
  finishRouterDecision(db, task, t0 + 1003, finish)
  const worker = claimTask(db, h.session, 'worker', 'epoch', t0 + 1004)!
  const follow = h.send(2000, 'Continue the request', { replyToMessageId: a.message.id })
  expect(readFrozenContext(db, follow.turn.id).replyTo).toMatchObject({ id: a.message.id, activeWorker: { id: worker.id, generation: 1 } })
  const cancelling = beginCancellation(db, h.session, worker.id, 1, t0 + 2001, 'Switch to pine trees')!.task
  transaction(db, () => settleContextEntry(db, h.session, a.message.id, t0 + 2002))
  expect(db.prepare('SELECT count(*) AS total FROM archived_exchanges').get()?.total).toBe(0)
  const { successor } = settleCancellation(db, cancelling, t0 + 2003, 'epoch', true)!
  expect(db.prepare('SELECT count(*) AS total FROM archived_exchanges').get()?.total).toBe(0)
  const running = claimTask(db, h.session, 'worker', 'epoch', t0 + 2004)!
  expect(running.id).toBe(successor?.id)
  const done = completeTask(db, running, 'completed', t0 + 2005, null, { text: finish.text, attachments: [] })!
  expect(done.message?.kind).toBe('worker_result')
  const rows = db.prepare('SELECT user_message_id, user_seq, settled_seq, assistant_excerpt FROM archived_exchanges ORDER BY user_seq').all()
  expect(rows).toEqual([a, b].map(({ message }, i) => ({
    user_message_id: message.id, user_seq: message.seq, settled_seq: done.message!.seq, assistant_excerpt: i === 0 ? '' : finish.text,
  })))
  expect(findRouterBatch(db, h.session, a.message.id)?.replyId).toBe(done.message?.id)
  const probe = h.send(2100, 'Recall earlier work', { replyToMessageId: a.message.id })
  const snapshot = readFrozenContext(db, probe.turn.id)
  expect(snapshot.replyTo).toMatchObject({ id: a.message.id, detail: expect.stringContaining(finish.text) })
  expect(snapshot.history.map(({ text }) => text)).toEqual([a.message.text, b.message.text, finish.text])
  const boundary = { sessionId: h.session, watermarkSeq: probe.message.seq, maxSettledOrder: maxSettledOrder(db) }
  expect(recallContext(db, boundary, { query: 'orchid' })).toContainEqual(expect.objectContaining({ id: a.message.id, body: finish.text, replyId: done.message?.id }))
  const around = recallContext(db, boundary, { aroundSeq: a.message.seq })
  expect(around).toContainEqual(expect.objectContaining({ id: a.message.id, workerTurnId: running.id }))
  expect(around.filter(({ body }) => body === finish.text)).toHaveLength(1)
})

it('restores unstarted membership, interrupts a possibly delivered prompt and deduplicates recovery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-batch-reopen-'))
  try {
    const file = join(dir, 'gateway.db')
    const seeded = (() => {
      using db = openDatabase(file)
      const h = fixture(db)
      const first = h.send(0, 'one')
      const last = h.send(500, 'two')
      expect(h.claim(1001)?.task.id).toBe(last.turn.id)
      return { first, last, session: h.session }
    })()
    const { first, last, session } = seeded
    {
      using db = openDatabase(file)
      recoverPrimaryTasks(db, t0 + 2000, 'second')
      const resumed = claimScheduledTask(db, session, 'router', 'second', t0 + 2000)!
      expect(resumed.task.id).toBe(last.turn.id)
      expect(resumed.followers).toEqual([])
      expect(routerBatchSources(db, session, last.message.id).map(({ messageId }) => messageId)).toEqual([first.message.id, last.message.id])
      expect(startRouterBatchPrompt(db, resumed.task)).toBe(true)
      expect(startRouterBatchPrompt(db, resumed.task)).toBe(false)
    }
    using db = openDatabase(file)
    recoverPrimaryTasks(db, t0 + 2500, 'third')
    recoverPrimaryTasks(db, t0 + 2600, 'fourth')
    expect(claimTask(db, session, 'router', 'fourth', t0 + 2600)).toBeUndefined()
    const batch = findRouterBatch(db, session, first.message.id)!
    expect(batch.started).toBe(true)
    expect(db.prepare('SELECT text FROM messages WHERE id = ?').get(batch.replyId!)?.text).toContain('协调中断')
    expect(db.prepare('SELECT count(*) AS total FROM archived_exchanges').get()?.total).toBe(2)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it('requeues untouched members when the exact prompt check requires repartitioning', () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const original = [h.send(0, 'First'), h.send(500, 'Second'), h.send(700, 'Third')]
  const { task } = h.claim(1001)!
  expect(splitUnstartedRouterBatch(db, task, t0 + 1002).map(({ id, executionStatus }) => [id, executionStatus]))
    .toEqual(original.map(({ turn }) => [turn.id, 'queued']))
  expect(h.rows(h.claim(1002)!.task).map(({ messageId }) => messageId)).toEqual(original.slice(0, 2).map(({ message }) => message.id))
  expect(h.claim(1701)?.task.id).toBe(task.id)
})

it('splits at frozen routing changes and claims the maximum member memory revision', () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const a = h.send(0, 'Use automatic routing')
  saveSessionConfig(db, { ...readSessionConfig(db), routingMode: 'pinned', model: 'another-model' })
  const b = h.send(200, 'Use the pinned model')
  saveState(db, 'memory_revision', '2')
  const c = h.send(300, 'Use the revised memory')
  expect(h.claim(1001)?.task.id).toBe(a.turn.id)
  db.prepare('UPDATE turns SET memory_revision=3 WHERE id=?').run(b.turn.id)
  const merged = h.claim(1201)!
  expect(merged.task).toMatchObject({ id: c.turn.id, memoryRevision: 3 })
  expect(merged.followers.map(f => f.id)).toEqual([b.turn.id])
  expect(db.prepare('SELECT memory_revision FROM turns WHERE id=?').get(c.turn.id)?.memory_revision).toBe(3)
})

it('splits a cross-revision prefix when the larger snapshot exceeds the frozen byte allowance', () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  h.options.maxPromptBytes = 76_000
  const first = h.send(0, 'small seed')
  for (let i = 0; i < 10; i++) db.prepare(`INSERT INTO memory_items(id,category,fact_key,content,status,created_revision,created_at_ms,updated_at_ms)
    VALUES(?,'ongoing_fact',?,?,'active',2,1,1)`).run('id'+i, 'fact'+i, '字'.repeat(450))
  saveState(db, 'memory_revision', '2')
  const second = h.send(100, 'large seed')
  expect(h.claim(1101)?.task).toMatchObject({ id: first.turn.id, memoryRevision: 1 })
  expect(h.claim(1102)?.task).toMatchObject({ id: second.turn.id, memoryRevision: 2 })
})

it('passes every batch source and its attachments into the initial Worker of an opened child thread', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-batch-thread-'))
  try {
    const store = createAttachmentStore(db, dir)
    const file = await store.upload('child-source.txt', Buffer.from('source <&> ' + randomUUID()), 'text/plain')
    const first = h.send(0, 'Main discussion part A ' + '甲'.repeat(2000), { attachmentIds: [file.id] })
    const second = h.send(500, 'Main discussion part B')
    const { task } = h.claim(1001)!
    const created = commitRouterMutation(db, task, { action: 'open_task_thread', callId: 'child',
      title: 'Independent task', initialBrief: 'Carry over all requirements' }, t0 + 1002, {
      directory: (cwd) => ({ cwd, branchLabel: null }), desktopEnabled: false, maxPromptBytes,
    })?.thread
    expect(created).toBeDefined()
    expect(created!.taskThread.launchState).toBe('pending')
    const started = startTaskThreadInTransaction(db, h.session, created!.taskThread.sessionId, {}, {
      now: t0 + 1003, runEpoch: 'epoch', desktopEnabled: false, maxPromptBytes,
    })
    if (started.result !== 'started') throw new Error('expected started')
    const child = started.turn
    const snapshot = readTaskContext(db, child)
    expect(snapshot.parentInput).toBe(first.message.text + '\n\n' + second.message.text)
    const blocks = await workerPrompt(db, dir, store, child, readTurnInput(db, child.id), undefined, false, false, false, undefined, snapshot)
    expect(blocks.find(({ _meta }) => _meta?.['hachimi/context'] === 'attachment:child-source.txt')).toBeDefined()
    expect(blocks.filter(({ _meta }) => _meta?.['hachimi/context'] === 'origin')).toEqual(
      [first, second].map(({ message }) => ({ type: 'text', text: message.text, _meta: { 'hachimi/context': 'origin', messageId: message.id, seq: message.seq } })))
    expect(db.prepare('SELECT turn_id FROM attachments WHERE id = ?').get(file.id)?.turn_id).toBe(first.turn.id)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it('lets a silent cancellation unblock the checkpoint without a duplicate answer or split batch', () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const first = h.send(0, 'silent first')
  const last = h.send(10, 'silent last')
  const { task } = h.claim(1001)!
  for (let index = 1; index <= 12; index++) {
    const at = 2000 * index
    h.send(at, 'Later exchange ' + index)
    finishRouterDecision(db, h.claim(at + 1001)!.task, t0 + at + 1002, finish)
  }
  expect(db.prepare('SELECT 1 FROM context_checkpoints').get()).toBeUndefined()
  const cancel = beginCancellation(db, h.session, task.id, 1, t0 + 30_000)!.task
  expect(settleCancellation(db, cancel, t0 + 30_001, 'epoch', true)?.message).toBeUndefined()
  const folded = db.prepare('SELECT user_message_id, folded_in_checkpoint FROM archived_exchanges WHERE user_message_id IN (?, ?) ORDER BY user_seq')
    .all(first.message.id, last.message.id)
  expect(folded).toEqual([first, last].map(({ message }) => ({ user_message_id: message.id, folded_in_checkpoint: 1 })))
  expect(db.prepare('SELECT watermark_seq FROM context_checkpoints').get()?.watermark_seq).toBeGreaterThanOrEqual(last.message.seq)
  expect(findRouterBatch(db, h.session, first.message.id)?.replyId).toBeUndefined()
})

it('recovers the committed dispatch and pending check before considering resending an already started batch', () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const target = h.target('Continue primary work')
  h.send(0, 'This batch commits a dispatch')
  h.send(500, 'Include supporting details')
  const dispatched = h.claim(1001)!.task
  expect(startRouterBatchPrompt(db, dispatched)).toBe(true)
  commitRouterMutation(db, dispatched, dispatch, t0 + 1002)
  h.send(2000, 'Pause the original work', { replyToMessageId: target.message.id })
  h.send(2100, 'Keep the draft')
  const checked = h.claim(3001)!.task
  expect(startRouterBatchPrompt(db, checked)).toBe(true)
  expect(registerRouterProposal(db, checked, readRouterIntentInput(db, checked), {
    action: 'stop_worker', callId: 'stop', turnId: target.worker.id, generation: 1, digest: 'same',
  }, t0 + 3002, t0 + 4000, false)).toBe('registered')
  recoverPrimaryTasks(db, t0 + 4000, 'next')
  expect(findTask(db, dispatched.id)?.executionStatus).toBe('completed')
  expect(readRouterDecision(db, dispatched.id)?.committed_action).toBe('dispatch_worker')
  expect(db.prepare('SELECT count(*) AS total FROM worker_dispatches WHERE router_turn_id = ?').get(dispatched.id)?.total).toBe(1)
  expect(readRouterCheck(db, checked)).toMatchObject({ state: 'done', verdict: 'failed' })
  expect(readRouterDecision(db, checked.id)?.committed_action).toBe('ask_clarification')
  expect(h.claim(5000, h.session, 'next')).toBeUndefined()
})

it.each(['queued', 'uncertain operation', 'intervening stop', 'second cancellation fails'] as const)
('commits a verified additive batch atomically with %s', async (scenario) => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const { worker } = h.target('Prepare the quarterly report')
  const originalGoal = readTurnInput(db, worker.id).instruction
  const permissionId = randomUUID()
  if (scenario === 'uncertain operation') {
    const running = claimTask(db, h.session, 'worker', 'epoch', t0)!
    recordOperation(db, running, 'send-report', 'POST /report', 'dispatched_unknown', t0)
    expect(createPermissionWithOutbox(db, {
      id: permissionId, turnId: worker.id, sessionId: h.session, runEpoch: 'epoch', toolCallId: 'pending-call',
      action: 'write', targetSummary: null, options: [], status: 'pending', createdAtMs: t0, expiresAtMs: t0 + 9000,
    })).toBeDefined()
  }
  const first = h.send(0, 'Also include part1').message
  if (scenario === 'intervening stop') {
    insertTimelineMessage(db, { id: randomUUID(), sessionId: h.session, turnId: worker.id, localId: null,
      role: 'assistant', text: 'Progress update', attachments: [], createdAtMs: t0 + 50 })
    expect(beginCancellation(db, h.session, worker.id, worker.generation, t0 + 100)).toBeDefined()
  }
  const second = h.send(500, 'Please add part2').message
  const { task } = h.claim(1001)!
  const additions = [{ sourceMessageId: first.id, instruction: 'part1' }, { sourceMessageId: second.id, instruction: 'part2' }]
  expect(registerRouterProposal(db, task, readRouterIntentInput(db, task), {
    action: 'append_worker', callId: 'append', turnId: worker.id, generation: 1, instruction: 'part1', digest: 'append',
  }, t0 + 1002, t0 + 5000, false)).toBe('registered')
  const job = beginRouterVerification(db, task, t0 + 1003)!
  const decision = await verifyRouterIntent(job.input!, new AbortController().signal,
    () => ({ intent: 'append', targetTurnId: worker.id, additions }), usage)
  expect(decision).toMatchObject({ outcome: 'control', control: { instruction: 'part1\n\npart2', additions } })
  const complete = () => finishRouterVerification(db, task, t0 + 1004, { decision, lease: job.lease, fallback: false })
  const rows = () => db.prepare('SELECT kind, status, source_message_seq, instruction FROM steer_queue ORDER BY rowid').all()
  if (scenario === 'second cancellation fails') {
    // Force the second cancellation to lose its generation after the first insert.
    db.exec(`CREATE TEMP TRIGGER advance_worker AFTER INSERT ON steer_queue BEGIN
      UPDATE turns SET generation = generation + 1 WHERE id = NEW.target_turn_id; END`)
    expect(complete).toThrow()
    expect(rows()).toEqual([])
    expect(readRouterCheck(db, task)?.state).toBe('verifying')
    expect(findTask(db, worker.id)).toMatchObject({ generation: 1, executionStatus: 'queued' })
    return
  }
  const done = complete()
  if (scenario === 'intervening stop') {
    expect(readRouterCheck(db, task)?.verdict).toBe('blocked')
    expect(done?.cancellation).toBeUndefined()
    expect(rows()).toEqual([])
    return
  }
  expect(rows()).toEqual(additions.map(({ instruction }, index) => ({
    kind: 'append', status: 'pending', instruction, source_message_seq: [first.seq, second.seq][index],
  })))
  expect(readRouterDecision(db, task.id)?.committed_action).toBe('append_worker')
  expect(db.prepare("SELECT text FROM messages WHERE turn_id = ? AND role = 'assistant'").all(task.id))
    .toEqual([{ text: '已提交追加信息请求。' }])
  expect(done?.cancellation?.queued).toBe(scenario === 'queued')
  const settled = settleCancellation(db, done!.cancellation!.task, t0 + 1005, 'epoch', true)!
  if (scenario === 'uncertain operation') {
    expect(done?.cancellation?.permissions).toMatchObject([{ id: permissionId, status: 'cancelled' }])
    expect(settled.successor).toBeUndefined()
    expect(rows().map(({ status }) => status)).toEqual(['needs_review', 'needs_review'])
  } else {
    expect(settled.successor?.generation).toBe(worker.generation + 1)
    expect(readTurnInput(db, settled.successor!.id).instruction).toBe(originalGoal)
    expect(readTaskContext(db, settled.successor!).append).toBe('part1\n\npart2')
  }
})

it.each(['cross-message excerpt', 'foreign source', 'duplicate source', 'out of order', 'ambiguous excerpt', 'nonverbatim excerpt', 'borrowed reference'] as const)
('blocks additive batches with %s in verification and direct commit', async (scenario) => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const target = h.target('Prepare ledger')
  if (scenario === 'borrowed reference') h.target('Separate report')
  const first = h.send(0, 'Include receipts and totals', { replyToMessageId: target.message.id }).message
  const second = h.send(300, 'Add invoices and totals').message
  const { task } = h.claim(1001)!
  const a = { sourceMessageId: first.id, instruction: 'receipts' }
  const b = { sourceMessageId: second.id, instruction: 'invoices' }
  if (scenario === 'cross-message excerpt') b.instruction = 'receipts'
  if (scenario === 'foreign source') b.sourceMessageId = target.message.id
  if (scenario === 'duplicate source') Object.assign(b, a)
  if (scenario === 'ambiguous excerpt') b.instruction = 'totals'
  if (scenario === 'nonverbatim excerpt') b.instruction = '“invoices”'
  const additions = scenario === 'out of order' ? [b, a] : [a, b]
  const input = readRouterIntentInput(db, task)!
  const reply = { intent: 'append', targetTurnId: target.worker.id, additions }
  expect(await verifyRouterIntent(input, new AbortController().signal, () => reply, usage)).toEqual({ outcome: 'blocked' })
  expect(commitRouterMutation(db, task, { action: 'append_worker', callId: 'direct', turnId: target.worker.id, generation: 1,
    instruction: additions.map((entry) => entry.instruction).join('\n\n'), additions }, t0 + 1002)).toBeUndefined()
  expect(db.prepare('SELECT instruction FROM steer_queue').all()).toEqual([])
})

it.each(['stop', 'steer'] as const)('binds an explicit later %s override to the later message', async (intent) => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const target = h.target('Audit ledger')
  h.send(0, 'Add invoices to the ledger audit')
  const later = h.send(500, intent === 'stop' ? 'Actually, stop the ledger audit' : 'Scratch that, review only ledger totals')
  const { task } = h.claim(1001)!
  const input = readRouterIntentInput(db, task)!
  const instruction = intent === 'steer' ? 'review only ledger totals' : undefined
  expect(registerRouterProposal(db, task, input, {
    action: intent === 'stop' ? 'stop_worker' : 'steer_worker', callId: 'override', turnId: target.worker.id,
    generation: 1, digest: 'override', instruction,
  }, t0 + 1002, t0 + 5000, false)).toBe('registered')
  const job = beginRouterVerification(db, task, t0 + 1003)!
  const decision = await verifyRouterIntent(job.input!, new AbortController().signal,
    () => ({ intent, targetTurnId: target.worker.id, sourceMessageId: later.message.id, ...(instruction && { instruction }) }), usage)
  finishRouterVerification(db, task, t0 + 1004, { decision, lease: job.lease, fallback: false })
  expect(readRouterCheck(db, task)?.verdict).toBe(intent)
  const queue = db.prepare('SELECT source_message_seq, instruction FROM steer_queue').all()
  expect(queue).toEqual(instruction ? [{ source_message_seq: later.message.seq, instruction }] : [])
  expect(JSON.parse(String(readRouterDecision(db, task.id)?.action_result_json))).toMatchObject({ sourceMessageId: later.message.id })
})
