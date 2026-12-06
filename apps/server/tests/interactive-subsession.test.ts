import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WsFrame, WsFrameV2 } from '@hachimi/protocol'
import { expect, it } from 'vitest'
import { claimOrphanAttachments } from '../src/db/attachments.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { claimTask, completeTask, readTurnInput } from '../src/db/primary-tasks.ts'
import { claimWorkerBinding, rebindWorkerDelivery, recordWorkerQuiescence, restoreUnsentWorkerBinding, startWorkerDelivery } from '../src/db/session-bindings.ts'
import { beginCancellation, completeAppendedWorker, recordOperation, settleCancellation } from '../src/db/steering.ts'
import { admitTaskThreadMessage, createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { isThreadFreshForSupervisor } from '../src/db/subsession-supervisor.ts'
import { readThreadCompactHistory } from '../src/db/task-threads.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { AdaptiveModelRouter } from '../src/services/adaptive-model-router.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryWorker } from '../src/services/primary-worker.ts'
import { workbenchRoute } from '../src/http/workbench.ts'
import type { Gateway } from '../src/services/gateway.ts'
import { activeTurnStreams, finishTurnStream, startTurnStream } from '../src/services/turn-stream.ts'
import { estimateContextBlocksTokens } from '../src/services/worker-continuation.ts'
import { workerDelta, workerPrompt } from '../src/services/worker-prompt.ts'

function setup(db: ReturnType<typeof openDatabase>) {
  const primary = initializePrimary(db, 1)
  const options = { now: Date.now(), runEpoch: randomUUID(), maxPromptBytes }
  const root = transaction(db, () => createTaskThreadInTransaction(db, primary, { localId: randomUUID(), text: randomUUID() }, options, { key: randomUUID() }))
  if (root.result !== 'created') throw Error('missing thread')
  const claim = () => claimTask(db, primary, 'worker', options.runEpoch, Date.now())!
  const task = claim()
  function post(request: Parameters<typeof admitTaskThreadMessage>[2]) {
    const result = admitTaskThreadMessage(db, task.sessionId, request, options)
    if (result.result !== 'created' && result.result !== 'existing') throw Error(result.result)
    return result
  }
  return { task, claim, post, root, options }
}

it('keeps the final reply and freezes new history for an independent append successor', async () => {
  using db = openDatabase(':memory:')
  const { task, post, claim, root } = setup(db)
  const folder = await mkdtemp(join(tmpdir(), 'interactive-append-'))
  try {
    const files = createAttachmentStore(db, folder)
    const firstFile = await files.upload('a.txt', Buffer.from(randomUUID()), 'text/plain')
    const secondFile = await files.upload('b.txt', Buffer.from(randomUUID()), 'text/plain')
    const request = { localId: randomUUID(), interrupt: true, attachmentIds: [firstFile.id], replyToMessageId: root.message.id }
    const first = post(request)
    const second = post({ localId: randomUUID(), text: randomUUID(), interrupt: true, attachmentIds: [secondFile.id] })
    expect(first.message.turnId).toBe(task.id)
    expect(first).toHaveProperty('cancellation')
    expect(second).not.toHaveProperty('cancellation')
    expect(post(request)).toMatchObject({ result: 'existing', message: { id: first.message.id } })
    const answer = randomUUID()
    const result = completeAppendedWorker(db, task, Date.now(), { text: answer, attachments: [], endTurn: true })!
    expect(result.task.executionStatus).toBe('completed')
    expect(result.successor).toMatchObject({ userMessageId: first.message.id, parentTurnId: null })
    const next = claim()
    const input = readTurnInput(db, next.id), context = readTaskContext(db, next)
    expect(next.id).toBe(result.successor.id)
    expect(input.instruction).toBe(first.message.text)
    expect(context.history.filter(message => message.text === answer)).toEqual([{ role: 'assistant', text: answer }])
    expect(claim()).toBeUndefined()
    expect(input.attachmentIds).toEqual([firstFile.id])
    expect(context.replyTo?.id).toBe(root.message.id)
    expect(context.appendItems.map(item => item.attachmentIds)).toEqual([[secondFile.id]])
    const blocks = await workerDelta(db, files, next, context, input, folder, next.id, first.message.seq)
    for (const file of [firstFile, secondFile]) expect(JSON.stringify(blocks)).toContain('attachment:' + file.name)
    expect(readThreadCompactHistory(db, task.sessionId, 100).messages.map(item => item.seq)).toContain(second.message.seq)
    completeTask(db, next, 'completed', Date.now(), null, { text: 'done', attachments: [] })
    expect(isThreadFreshForSupervisor(db, task.sessionId, next.id)).toBe(true)
  } finally { await rm(folder, { recursive: true, force: true }) }
})

it('bounds UTF-8 steps across generations, preserves the full answer, and seals the last segment on stop', () => {
  using db = openDatabase(':memory:')
  const { task, post, claim, options } = setup(db)
  const events = createGatewayEvents()
  const old: (WsFrame | WsFrameV2)[] = [], current: (WsFrame | WsFrameV2)[] = []
  events.subscribe(frame => old.push(frame), 'active', () => true, 2, 2)
  events.subscribe(frame => current.push(frame), 'active', () => true, 2, 3)
  const stream = startTurnStream(db, task, events)
  stream.append('一'); stream.flush(); stream.append('二'); stream.freeze()
  stream.freeze()
  expect(current).toMatchObject([{ type: 'turn.stream', seq: 0, offset: 0, text: '一' },
    { type: 'turn.stream', seq: 0, offset: 1, text: '二' }, { type: 'turn.step', step: { seq: 0, text: '一二' } }])
  expect(old).toHaveLength(0)
  post({ localId: randomUUID(), text: randomUUID(), interrupt: true })
  stream.append('冻结')
  finishTurnStream(db, task, false)
  expect(settleCancellation(db, task, Date.now(), options.runEpoch, true)?.message).toBeUndefined()
  const next = claim()
  expect(activeTurnStreams(db, next.sessionId)[0]).toMatchObject({ activeSeq: 2, userMessageId: task.userMessageId })
  const resumed = startTurnStream(db, next, events)
  for (let i = 0; i < 61; i++) { resumed.append(randomUUID()); resumed.freeze() }
  const answer = '🧪'.repeat(30_000)
  resumed.append(answer)
  expect(resumed.finalText()).toBe(answer)
  beginCancellation(db, next.sessionId, next.id, next.generation, Date.now())
  finishTurnStream(db, next, false)
  const notice = settleCancellation(db, next, Date.now(), options.runEpoch, true)?.message
  expect(notice?.kind).toBe('system_notice')
  expect(notice?.steps?.length).toBe(60)
  expect(notice?.steps?.slice(0, 2)).toEqual([{ seq: 0, text: '一二' }, { seq: 1, text: '冻结' }])
  expect(resumed.state.truncatedCount).toBe(4)
  expect(estimateContextBlocksTokens([{ type: 'image', mimeType: 'image/png', data: 'x'.repeat(300000) }])).toBe(1500)
})

it('sends only current files on hot append and rebuilds all consumed files and references on cold seed', async () => {
  using db = openDatabase(':memory:')
  const { task, post, claim, root, options } = setup(db)
  const folder = await mkdtemp(join(tmpdir(), 'interactive-cold-'))
  try {
    const files = createAttachmentStore(db, folder)
    const first = await files.upload('prior.txt', Buffer.from(randomUUID()), 'text/plain')
    const second = await files.upload('current.txt', Buffer.from(randomUUID()), 'text/plain')
    let current = task
    for (const file of [first, second]) {
      post({ localId: randomUUID(), attachmentIds: [file.id], interrupt: true, replyToMessageId: root.message.id })
      settleCancellation(db, current, Date.now(), options.runEpoch, true)
      current = claim()
    }
    const context = readTaskContext(db, current), input = readTurnInput(db, current.id)
    const cold = JSON.stringify(await workerPrompt(db, folder, files, current, input, current.id))
    const hot = JSON.stringify(await workerDelta(db, files, current, context, input, folder, current.id, current.inputWatermarkSeq))
    expect(cold).toContain('attachment:prior.txt'); expect(cold).toContain('attachment:current.txt')
    expect(hot).not.toContain('attachment:prior.txt'); expect(hot).toContain('attachment:current.txt')
    const stopped = post({ localId: randomUUID(), interrupt: true, text: randomUUID() })
    beginCancellation(db, current.sessionId, current.id, current.generation, Date.now())
    settleCancellation(db, current, Date.now(), options.runEpoch, true)
    const history = readThreadCompactHistory(db, current.sessionId, 100)
    expect(history.messages.map(item => item.seq)).not.toContain(stopped.message.seq)
    expect(history.messages.filter(item => item.role === 'user')).toHaveLength(2)
  } finally { await rm(folder, { recursive: true, force: true }) }
})

it('drops a stopped end_turn sidebar preview and drains a tool reclassified as read', async () => {
  using db = openDatabase(':memory:')
  const { task, options } = setup(db)
  const folder = await mkdtemp(join(tmpdir(), 'interactive-stop-'))
  const events = createGatewayEvents()
  const stop = new AbortController()
  const permissions = createPermissionCoordinator(db, options.runEpoch, events, createGatewayGates(), stop.signal, 60_000, () => {})
  try {
    const discarded = randomUUID()
    const worker = createPrimaryWorker({ db, workspace: folder, events, permissions, attachments: createAttachmentStore(db, folder),
      modelRouter: new AdaptiveModelRouter(db), fake: false, desktopAutomationEnabled: false,
      executor: { async close() {}, async execute(turn) {
        const tool = { sessionId: task.sessionId, toolCallId: randomUUID() }
        await turn.onUpdate({ ...tool, type: 'tool_call', kind: 'other', status: 'pending' })
        const pending = turn.pendingWrite?.()
        expect(pending).toBeDefined()
        await turn.onUpdate({ ...tool, type: 'tool_call_update', kind: 'read', status: 'completed' })
        expect(turn.pendingWrite?.()).toBeUndefined()
        await pending
        beginCancellation(db, task.sessionId, task.id, task.generation, Date.now())
        stop.abort()
        await turn.onUpdate({ type: 'agent_message_chunk', sessionId: task.sessionId, text: discarded })
        turn.onEndTurn?.()
        return 'cancelled'
      } } })
    const result = await worker.execute(task, stop.signal, { drained: true })
    expect(result.reply).toMatchObject({ text: discarded, endTurn: true })
    expect(db.prepare('SELECT latest_preview FROM task_threads WHERE session_id=?').get(task.sessionId)?.latest_preview).not.toBe(discarded)
  } finally {
    permissions.close()
    await rm(folder, { recursive: true, force: true })
  }
})

it.each(['bytes', 'steps'])('delivers the full answer and a downloadable report outside the %s budget', async budget => {
  using db = openDatabase(':memory:')
  const { task, options } = setup(db)
  const folder = await mkdtemp(join(tmpdir(), 'interactive-report-'))
  const events = createGatewayEvents()
  const signal = new AbortController().signal
  const permissions = createPermissionCoordinator(db, options.runEpoch, events, createGatewayGates(), signal, 60_000, () => {})
  try {
    const before = '文'.repeat(21845) + '🧪'
    const contents = randomUUID(), name = randomUUID() + '.txt'
    const link = '[资料](reports/' + task.id + '/' + name + ')'
    const answer = randomUUID() + before
    const files = createAttachmentStore(db, folder)
    const worker = createPrimaryWorker({ db, workspace: folder, events, permissions, attachments: files, modelRouter: new AdaptiveModelRouter(db),
      fake: false, desktopAutomationEnabled: false, executor: { async close() {}, async execute(turn) {
        await writeFile(join(turn.cwd!, name), contents)
        const send = (text: string) => turn.onUpdate({ sessionId: task.sessionId, type: 'agent_message_chunk', text })
        await send(budget === 'bytes' ? before : randomUUID())
        // Only an earlier segment contains the link, after the selected display budget has run out.
        for (let i = 0; i < 61; i++) {
          await turn.onUpdate({ type: 'tool_call', kind: 'read', status: 'completed', sessionId: task.sessionId, toolCallId: randomUUID() })
          await send(i === 60 ? link : 'x')
        }
        await turn.onUpdate({ type: 'tool_call', kind: 'read', status: 'completed', sessionId: task.sessionId, toolCallId: randomUUID() })
        await send(answer)
        return 'completed'
      } } })
    const { reply } = await worker.execute(task, signal, { drained: true })
    expect(reply?.text).toBe(answer)
    const [file] = reply!.attachments
    expect(reply!.attachments).toHaveLength(1)
    expect(file?.name).toBe(name)
    expect(db.prepare('SELECT session_id,turn_id,report_scope FROM attachments WHERE id=?').get(file!.id))
      .toEqual({ session_id: task.sessionId, turn_id: task.id, report_scope: task.id })
    const [live] = activeTurnStreams(db, task.sessionId)
    if (budget === 'bytes') expect(Buffer.byteLength(live!.steps[0]!.text)).toBe(65535)
    else expect(live!.steps).toHaveLength(60)
    expect(live!.steps.some(step => step.text.includes(link))).toBe(false)
    expect(live!.truncatedCount).toBeGreaterThan(0)
    beginCancellation(db, task.sessionId, task.id, task.generation, Date.now())
    finishTurnStream(db, task, false)
    expect(claimOrphanAttachments(db, Date.now())).toEqual([])
    const notice = settleCancellation(db, task, Date.now(), options.runEpoch, true)?.message
    expect(notice).toMatchObject({ kind: 'system_notice', attachments: [file] })
    const workbench = { attachments: files, reportDownloaded() {} } satisfies Pick<Gateway['workbench'], 'attachments' | 'reportDownloaded'>
    const gateway = { workbench } as unknown as Gateway
    await using server = createServer((req, res) => {
      void workbenchRoute(req, res, new URL(req.url!, 'http://localhost'), gateway).catch(() => { res.writeHead(500); res.end() })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('missing port')
    const download = await fetch('http://127.0.0.1:' + address.port + notice!.attachments[0]!.url)
    expect(download.status).toBe(200)
    expect(download.headers.get('content-disposition')).toContain('attachment;')
    expect(await download.text()).toBe(contents)
  } finally { permissions.close(); await rm(folder, { recursive: true, force: true }) }
})

it('delivers a steer followed by a pre-prompt append on a retained worker session', async () => {
  using db = openDatabase(':memory:')
  const { task, post, claim, options } = setup(db)
  const env = { account: randomUUID(), credential: randomUUID(), backend: 'local', cwd: '/isolated', project: null,
    reportScope: task.id, profile: 'scoped', mcp: '{}', digest: randomUUID() }
  const select = { inputDigest: randomUUID(), accept: () => undefined }
  const initial = claimWorkerBinding(db, task, 1, env, select)!
  const sessionId = randomUUID()
  expect(startWorkerDelivery(db, initial.lease, { sessionId, model: 'hydrogen', providerVersion: '1', thought: 'medium' })).toBe(true)
  expect(recordWorkerQuiescence(db, initial.lease, { processId: randomUUID(), processGeneration: 1, modelCallMs: Date.now(), contextTokens: 300 })).toBe(true)
  completeTask(db, task, 'completed', Date.now(), null, { text: randomUUID(), attachments: [] })
  const original = post({ text: randomUUID(), localId: randomUUID() })
  const second = claim()
  const resume = claimWorkerBinding(db, second, 1, { ...env, reportScope: second.id }, select)!
  restoreUnsentWorkerBinding(db, resume.lease, resume.previous!)
  expect(db.prepare('SELECT status,agy_session_id FROM session_bindings WHERE home_scope=?').get(resume.lease.homeScope))
    .toEqual({ status: 'ready', agy_session_id: sessionId })
  const steer = randomUUID()
  beginCancellation(db, second.sessionId, second.id, second.generation, Date.now(), steer)
  settleCancellation(db, second, Date.now(), options.runEpoch, true)
  const steered = claim()
  post({ interrupt: true, localId: randomUUID(), text: randomUUID() })
  settleCancellation(db, steered, Date.now(), options.runEpoch, true)
  const appended = claim()
  const context = readTaskContext(db, appended)
  expect(context).toMatchObject({ unsentOrigin: true, previousSteers: [steer], originText: original.message.text })
  const files = createAttachmentStore(db, tmpdir())
  const delta = await workerDelta(db, files, appended, context, readTurnInput(db, appended.id), tmpdir(), appended.id, appended.inputWatermarkSeq)
  expect(delta.filter(block => block._meta?.['hachimi/context'] === 'previous-steer')).toMatchObject([{ text: steer }])
})

it('returns an unsent resume to ready and fences a cold retry against the same delivery', () => {
  using db = openDatabase(':memory:')
  const { task, post, claim, options } = setup(db)
  const env = { account: randomUUID(), credential: randomUUID(), backend: 'local', cwd: '/isolated', project: null,
    reportScope: task.id, profile: 'scoped', mcp: '{}', digest: randomUUID() }
  const select = { inputDigest: randomUUID(), accept: () => undefined }
  const initial = claimWorkerBinding(db, task, 1, env, select)!
  const sessionId = randomUUID()
  expect(startWorkerDelivery(db, initial.lease, { sessionId, model: 'hydrogen', providerVersion: '1', thought: 'medium' })).toBe(true)
  expect(recordWorkerQuiescence(db, initial.lease, { processId: randomUUID(), processGeneration: 1, modelCallMs: Date.now(), contextTokens: 300 })).toBe(true)
  completeTask(db, task, 'completed', Date.now(), null, { text: randomUUID(), attachments: [] })
  const original = post({ text: randomUUID(), localId: randomUUID() })
  const second = claim()
  const resume = claimWorkerBinding(db, second, 1, { ...env, reportScope: second.id }, select)!
  restoreUnsentWorkerBinding(db, resume.lease, resume.previous!)
  expect(db.prepare('SELECT status,agy_session_id FROM session_bindings WHERE home_scope=?').get(resume.lease.homeScope))
    .toEqual({ status: 'ready', agy_session_id: sessionId })
  post({ interrupt: true, localId: randomUUID(), text: randomUUID() })
  settleCancellation(db, second, Date.now(), options.runEpoch, true)
  expect(rebindWorkerDelivery(db, resume.lease, second, 1, env, select.inputDigest)).toBeUndefined()
  const third = claim()
  expect(readTaskContext(db, third)).toMatchObject({ unsentOrigin: true, originText: original.message.text })
  const retry = claimWorkerBinding(db, third, 1, { ...env, reportScope: third.id }, select)!
  restoreUnsentWorkerBinding(db, retry.lease, retry.previous!)
  const replacement = rebindWorkerDelivery(db, retry.lease, third, 2, { ...env, reportScope: randomUUID() }, select.inputDigest)
  expect(replacement?.deliveryId).toBe(retry.lease.deliveryId)
  expect(replacement?.homeScope).not.toBe(retry.lease.homeScope)
})

it.each(['stop', 'failed', 'needs_review'] as const)('retains visible steps and the interrupt upload on %s', async outcome => {
  using db = openDatabase(':memory:')
  const { task, post, options, claim } = setup(db)
  const folder = await mkdtemp(join(tmpdir(), 'interactive-stop-'))
  try {
    const files = createAttachmentStore(db, folder)
    const payload = Buffer.from(randomUUID())
    const file = await files.upload('附言.txt', payload, 'text/plain')
    const orphan = await files.upload('unused.txt', payload, 'text/plain')
    const text = randomUUID()
    const stream = startTurnStream(db, task, createGatewayEvents())
    stream.append(text)
    if (outcome === 'needs_review') recordOperation(db, task, randomUUID(), null, 'dispatched_unknown', Date.now())
    const interrupt = post({ localId: randomUUID(), interrupt: true, attachmentIds: [file.id] })
    expect(interrupt.message.turnId).toBe(task.id)
    expect(db.prepare('SELECT message_id,turn_id FROM attachments WHERE id=?').get(file.id))
      .toEqual({ message_id: interrupt.message.id, turn_id: task.id })
    expect(claimOrphanAttachments(db, Date.now()).map(row => row.id)).toEqual([orphan.id])
    let terminal = task
    if (outcome === 'failed') {
      finishTurnStream(db, task, false)
      settleCancellation(db, task, Date.now(), options.runEpoch, true)
      terminal = claim()
      startTurnStream(db, terminal, createGatewayEvents()).append('last')
    } else if (outcome === 'stop') beginCancellation(db, task.sessionId, task.id, task.generation, Date.now())
    finishTurnStream(db, terminal, false)
    const result = outcome === 'failed' ? completeTask(db, terminal, 'failed', Date.now(), '执行失败')
      : settleCancellation(db, terminal, Date.now(), options.runEpoch, true)
    const steps = [{ seq: 0, text }, ...(outcome === 'failed' ? [{ seq: 1, text: 'last' }] : [])]
    expect(result?.message).toMatchObject({ kind: 'system_notice', turnId: terminal.id, steps })
    expect(db.prepare('SELECT steps_json FROM messages WHERE id=?').get(result!.message!.id))
      .toEqual({ steps_json: JSON.stringify(steps) })
    expect(db.prepare('SELECT status FROM steer_queue WHERE source_message_id=?').get(interrupt.message.id)?.status)
      .toBe(outcome === 'needs_review' ? 'needs_review' : outcome === 'stop' ? 'cancelled' : 'consumed')
    expect((await files.read(file.id))?.bytes).toEqual(payload)
    expect(claim()).toBeUndefined()
  } finally { await rm(folder, { recursive: true, force: true }) }
})
