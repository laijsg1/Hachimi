import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ContentBlock } from '@agentclientprotocol/sdk'
import type { WsFrame, WsFrameV2 } from '@hachimi/protocol'
import { expect, it } from 'vitest'
import { AgyAcpExecutor } from '../src/acp/agy-acp-executor.ts'
import { wirePromptBytes } from '../src/acp/prompt-wire.ts'
import { claimOrphanAttachments } from '../src/db/attachments.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { originSequence, readTaskContext, wasPreviousTurnCompact } from '../src/db/primary-read.ts'
import { claimTask, completeTask, readTurnInput } from '../src/db/primary-tasks.ts'
import { claimWorkerBinding, commitAutoCompactBinding, rebindWorkerDelivery, recordWorkerQuiescence, restoreUnsentWorkerBinding, startWorkerDelivery } from '../src/db/session-bindings.ts'
import { beginCancellation, completeAppendedWorker, recordOperation, settleCancellation } from '../src/db/steering.ts'
import { admitTaskThreadCompact, admitTaskThreadMessage, createTaskThreadInTransaction, startTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { isThreadFreshForSupervisor } from '../src/db/subsession-supervisor.ts'
import { readThreadCompactHistory } from '../src/db/task-threads.ts'
import { taskChainId } from '../src/db/task-chains.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { AdaptiveModelRouter } from '../src/services/adaptive-model-router.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { gatewayOptions } from '../src/services/gateway-options.ts'
import { gatewaySessionCache } from '../src/services/gateway-session-cache.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryWorker } from '../src/services/primary-worker.ts'
import { prepareWorkerAttempt } from '../src/services/worker-attempt-environment.ts'
import { createWorkerModelRouting } from '../src/services/worker-model-routing.ts'
import { workbenchRoute } from '../src/http/workbench.ts'
import type { Gateway } from '../src/services/gateway.ts'
import { activeTurnStreams, finishTurnStream, startTurnStream } from '../src/services/turn-stream.ts'
import { readTurnSteps } from '../src/db/turn-steps.ts'
import { estimateContextBlocksTokens, prepareWorkerContinuation } from '../src/services/worker-continuation.ts'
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

it('executes an append successor with exact origin sequence, authenticated wrapper, and wire separation via AgyAcpExecutor', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'interactive-append-wire-'))
  const dataDir = join(folder, 'data')
  const workspace = join(folder, 'workspace')
  await mkdir(dataDir, { recursive: true })
  await mkdir(workspace, { recursive: true })
  try {
    using db = openDatabase(join(dataDir, 'test.sqlite'))
    const primary = initializePrimary(db, 1)
    const epoch = randomUUID()
    const options = { now: Date.now(), runEpoch: epoch, maxPromptBytes }
    const root = transaction(db, () => createTaskThreadInTransaction(db, primary, {
      localId: randomUUID(), text: 'seed turn',
    }, options, { key: randomUUID() }))
    if (root.result !== 'created') throw new Error('expected root')
    const claim = () => claimTask(db, primary, 'worker', epoch, Date.now())!
    const seedTask = claim()

    const scenarioPath = join(folder, 'scenario.json')
    const wireLog = join(folder, 'wire.log')
    await writeFile(scenarioPath, JSON.stringify({
      version: '1.5.21',
      variants: [
        { contains: 'seed turn', steps: [{ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'seed reply' } } }] },
        { contains: 'second append body', steps: [{ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'append successor ok' } } }] },
      ],
      steps: [],
    }))
    const fakeAgy = { scenarioPath, dumpPath: join(folder, 'dump'), gateDir: folder, wireLog }
    const launch = {
      cwd: workspace, home: folder, executable: process.execPath, fakeAgy,
      args: [fileURLToPath(new URL('../../../tools/fake-agy/src/main.ts', import.meta.url)), 'acp'],
    }
    const sessionCache = await gatewaySessionCache(db, dataDir, {
      path: join(dataDir, 'test.sqlite'), token: 'tok', dataDir, launch,
    })
    const executor = new AgyAcpExecutor({
      ...launch,
      sessionCache: sessionCache.local,
    }, () => {}, () => {})
    const events = createGatewayEvents()
    const controller = new AbortController()
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), controller.signal, 60_000, () => {})
    const attachments = createAttachmentStore(db, dataDir)
    const worker = createPrimaryWorker({
      db, workspace, attachments, events, permissions, executor, sessionCache,
      desktopAutomationEnabled: false, fake: true, modelRouter: new AdaptiveModelRouter(db),
    })
    try {
      const seedRes = await worker.execute(seedTask, controller.signal, { drained: true })
      expect(seedRes).toMatchObject({ status: 'completed' })
      completeTask(db, seedTask, 'completed', Date.now(), null, seedRes.reply)

      // Start turn 2, post 2 appends mid-flight, then parent completes with endTurn -> append successor
      const run2Admit = admitTaskThreadMessage(db, seedTask.sessionId, { localId: randomUUID(), text: 'turn 2 body' }, options)
      if (run2Admit.result !== 'created') throw new Error('expected run2')
      const turn2 = claim()
      const app1 = admitTaskThreadMessage(db, seedTask.sessionId, { localId: randomUUID(), text: '1', interrupt: true }, options)
      const app2 = admitTaskThreadMessage(db, seedTask.sessionId, { localId: randomUUID(), text: 'second append body', interrupt: true }, options)
      if (app1.result !== 'created' || app2.result !== 'created') throw new Error('expected appends')

      const appended = completeAppendedWorker(db, turn2, Date.now(), { text: 'parent final reply', attachments: [], endTurn: true })!
      expect(appended.successor.userMessageId).toBe(app1.message.id)
      expect(originSequence(db, appended.successor)).toBe(app1.message.seq)
      expect(appended.successor.inputWatermarkSeq).toBeGreaterThan(app1.message.seq)

      const successor = claim()
      const succRes = await worker.execute(successor, controller.signal, { drained: true })
      expect(succRes.status).toBe('completed')
      expect(succRes.reply?.text).toBe('append successor ok')

      const frames = (await readFile(wireLog, 'utf8')).trim().split('\n')
        .map((line) => JSON.parse(JSON.parse(line).line) as { method?: string; params?: { prompt?: ContentBlock[] } })
      const prompts = frames.filter((frame) => frame.method === 'session/prompt')
      expect(prompts).toHaveLength(2)
      const resumePrompt = prompts[1]!.params!.prompt!
      const identityBlock = resumePrompt.find((block) => block.type === 'text' && block._meta?.['hachimi/context'] === 'origin-identity')
      expect(identityBlock).toMatchObject({ type: 'text', text: `认证用户消息 messageId=${app1.message.id} seq=${app1.message.seq}` })
      const originBlock = resumePrompt.find((block) => block.type === 'text' && block._meta?.['hachimi/context'] === 'origin')
      expect(originBlock).toMatchObject({ type: 'text', text: '<authenticated_origin_user_request>\n1\n</authenticated_origin_user_request>' })
      const joinedRun = resumePrompt.filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text').map((block) => block.text).join('')
      expect(joinedRun).toContain(`seq=${app1.message.seq}\n\n<authenticated_origin_user_request>\n1\n</authenticated_origin_user_request>`)
      expect(joinedRun).not.toContain(`seq=${app1.message.seq}1`)
      expect(joinedRun).toContain('second append body')
    } finally {
      controller.abort()
      permissions.close()
      await executor.close()
    }
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}, 20_000)

it('workerDelta enforces origin provenance, threadBrief + inherited attachments across system and attachment-only user starts, and batchSources + hasDirectOrigin', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'interactive-delta-provenance-'))
  try {
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, 1)
    const epoch = randomUUID()
    const now = Date.now() - 10_000
    const files = createAttachmentStore(db, folder)

    // 1. User message "1" wrapped in <authenticated_origin_user_request>
    const root = transaction(db, () => createTaskThreadInTransaction(db, primary, { localId: randomUUID(), text: '1' }, {
      now, runEpoch: epoch, maxPromptBytes,
    }, { key: randomUUID() }))
    if (root.result !== 'created') throw new Error('expected root')
    const userTask = claimTask(db, primary, 'worker', epoch, now + 1)!
    const userDelta = await workerDelta(db, files, userTask, readTaskContext(db, userTask), readTurnInput(db, userTask.id), folder, userTask.id, originSequence(db, userTask))
    expect(userDelta.find((b) => b._meta?.['hachimi/context'] === 'origin-identity')).toMatchObject({
      type: 'text', text: `认证用户消息 messageId=${root.message.id} seq=${root.message.seq}`,
    })
    expect(userDelta.find((b) => b._meta?.['hachimi/context'] === 'origin')).toMatchObject({
      type: 'text', text: '<authenticated_origin_user_request>\n1\n</authenticated_origin_user_request>',
    })

    // 2. System-authored start with brief + inherited attachment (no authenticated label, brief + file present)
    const inheritedSysFile = await files.upload('sys-proof.txt', Buffer.from('SYS_PROOF_SECRET'), 'text/plain')
    const sysParentMsg = admitPrimaryMessage(db, primary, { localId: 'sys-parent', text: 'Check sys proof', attachmentIds: [inheritedSysFile.id] }, {
      now: now + 10, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (sysParentMsg.result !== 'created') throw new Error('expected sysParentMsg')
    const sysPending = transaction(db, () => createTaskThreadInTransaction(db, primary, {
      localId: 'sys-pending', title: 'Sys Thread', fromMessageId: sysParentMsg.message.id,
    }, { now: now + 11, runEpoch: epoch, maxPromptBytes, deferStart: true }, { key: 'router:sys-proof', brief: 'Inspect sys-proof.txt' }))
    if (sysPending.result !== 'created') throw new Error('expected sysPending')
    const sysStarted = startTaskThreadInTransaction(db, primary, sysPending.taskThread.sessionId, {}, {
      now: now + 12, runEpoch: epoch, maxPromptBytes,
    })
    if (sysStarted.result !== 'started') throw new Error('expected sysStarted')
    const sysDelta = await workerDelta(db, files, sysStarted.turn, readTaskContext(db, sysStarted.turn), readTurnInput(db, sysStarted.turn.id), folder, sysStarted.turn.id, originSequence(db, sysStarted.turn))
    expect(sysDelta.find((b) => b._meta?.['hachimi/context'] === 'origin-identity')).toBeUndefined()
    expect(sysDelta.find((b) => b._meta?.['hachimi/context'] === 'thread-brief')).toMatchObject({
      type: 'text', text: expect.stringContaining('Inspect sys-proof.txt'),
    })
    expect(sysDelta.some((b) => b.type === 'text' && b._meta?.['hachimi/context'] === 'attachment:sys-proof.txt' && b.text.includes('SYS_PROOF_SECRET'))).toBe(true)
    const sysOrigin = sysDelta.find((b) => b._meta?.['hachimi/context'] === 'origin')
    expect(sysOrigin).toMatchObject({ type: 'text', text: '处理新建子任务，使用上方的派生简报与来源资料。' })

    // 3. Attachment-only user start of a pending thread: brief + BOTH inherited parent file AND current file in order, plus origin-identity
    const parentFile = await files.upload('parent.txt', Buffer.from('INHERITED_FILE_CONTENT'), 'text/plain')
    const userFile = await files.upload('user.txt', Buffer.from('CURRENT_USER_FILE_CONTENT'), 'text/plain')
    const userParentMsg = admitPrimaryMessage(db, primary, { localId: 'user-parent', text: 'Parent msg', attachmentIds: [parentFile.id] }, {
      now: now + 20, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (userParentMsg.result !== 'created') throw new Error('expected userParentMsg')
    const userPending = transaction(db, () => createTaskThreadInTransaction(db, primary, {
      localId: 'user-pending', title: 'User Attach Thread', fromMessageId: userParentMsg.message.id,
    }, { now: now + 21, runEpoch: epoch, maxPromptBytes, deferStart: true }, { key: 'router:user-attach', brief: 'Analyze both files' }))
    if (userPending.result !== 'created') throw new Error('expected userPending')
    const userStarted = admitTaskThreadMessage(db, userPending.taskThread.sessionId, {
      localId: 'user-attach-start', text: '', attachmentIds: [userFile.id],
    }, { now: now + 22, runEpoch: epoch, maxPromptBytes })
    if (userStarted.result !== 'created' || !userStarted.turn) throw new Error('expected userStarted')
    const attachDelta = await workerDelta(db, files, userStarted.turn, readTaskContext(db, userStarted.turn), readTurnInput(db, userStarted.turn.id), folder, userStarted.turn.id, originSequence(db, userStarted.turn))
    expect(attachDelta.find((b) => b._meta?.['hachimi/context'] === 'thread-brief')).toMatchObject({
      type: 'text', text: expect.stringContaining('Analyze both files'),
    })
    expect(attachDelta.find((b) => b._meta?.['hachimi/context'] === 'origin-identity')).toMatchObject({
      type: 'text', text: `认证用户消息 messageId=${userStarted.message.id} seq=${userStarted.message.seq}`,
    })
    const attachNames = attachDelta
      .map((b) => (b.type === 'text' ? b._meta?.['hachimi/context'] : undefined))
      .filter((name): name is string => typeof name === 'string' && name.startsWith('attachment:'))
    expect(attachNames).toEqual(['attachment:parent.txt', 'attachment:user.txt'])
    expect(attachDelta.find((b) => b._meta?.['hachimi/context'] === 'origin')).toMatchObject({
      type: 'text', text: '处理新建子任务，使用上方的派生简报与来源资料。',
    })

    // 4. batchSources + hasDirectOrigin
    const b1 = admitPrimaryMessage(db, primary, { localId: 'b1', text: 'Batch item one' }, {
      now: now + 30, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    const b2 = admitPrimaryMessage(db, primary, { localId: 'b2', text: 'Batch item two' }, {
      now: now + 31, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (b1.result !== 'created' || b2.result !== 'created') throw new Error('expected batch msgs')
    const leader = claimTask(db, primary, 'router', epoch, now + 32)!
    // Force router batch grouping across b1 & b2 (claimTask on router drains queue into batch)
    expect(leader.userMessageId).toBe(b2.message.id)
    const batchPending = transaction(db, () => createTaskThreadInTransaction(db, primary, {
      localId: 'batch-pending', title: 'Batch Thread', fromMessageId: b2.message.id,
    }, { now: now + 33, runEpoch: epoch, maxPromptBytes, deferStart: true }, { key: 'router:batch-thread', brief: 'Batch brief' }))
    if (batchPending.result !== 'created') throw new Error('expected batchPending')
    const directFile = await files.upload('direct.txt', Buffer.from('DIRECT_BATCH_FILE'), 'text/plain')
    const batchStarted = admitTaskThreadMessage(db, batchPending.taskThread.sessionId, {
      localId: 'batch-direct-start', text: 'Direct follow-up', attachmentIds: [directFile.id],
    }, { now: now + 34, runEpoch: epoch, maxPromptBytes })
    if (batchStarted.result !== 'created' || !batchStarted.turn) throw new Error('expected batchStarted')
    const batchDelta = await workerDelta(db, files, batchStarted.turn, readTaskContext(db, batchStarted.turn), readTurnInput(db, batchStarted.turn.id), folder, batchStarted.turn.id, originSequence(db, batchStarted.turn))
    expect(batchDelta.some((b) => b._meta?.['hachimi/context'] === 'origin-instructions')).toBe(true)
    expect(batchDelta.some((b) => b._meta?.['hachimi/context'] === 'origin' && b.type === 'text' && b.text === 'Batch item one')).toBe(true)
    expect(batchDelta.some((b) => b._meta?.['hachimi/context'] === 'origin' && b.type === 'text' && b.text === 'Batch item two')).toBe(true)
    expect(batchDelta.find((b) => b._meta?.['hachimi/context'] === 'thread-brief')).toMatchObject({
      type: 'text', text: expect.stringContaining('Batch brief'),
    })
    expect(batchDelta.findLast((b) => b._meta?.['hachimi/context'] === 'origin-identity')).toMatchObject({
      type: 'text', text: `认证用户消息 messageId=${batchStarted.message.id} seq=${batchStarted.message.seq}`,
    })
    expect(batchDelta.some((b) => b.type === 'text' && b._meta?.['hachimi/context'] === 'attachment:direct.txt' && b.text.includes('DIRECT_BATCH_FILE'))).toBe(true)
    expect(batchDelta.findLast((b) => b._meta?.['hachimi/context'] === 'origin')).toMatchObject({
      type: 'text', text: '<authenticated_origin_user_request>\nDirect follow-up\n</authenticated_origin_user_request>',
    })
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}, 20_000)

it('rejects oversized final wire payloads at exact maxPromptBytes + 1 with zero session/prompt requests, zero cold retry, and restored ready binding', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'interactive-12mib-boundary-'))
  const dataDir = join(folder, 'data')
  const workspace = join(folder, 'workspace')
  await mkdir(dataDir, { recursive: true })
  await mkdir(workspace, { recursive: true })
  try {
    // 1. Exact wirePromptBytes === maxPromptBytes passes checked()
    const prefix: ContentBlock[] = [{ type: 'text', text: 'head' }]
    const baseBytes = wirePromptBytes([...prefix, { type: 'text', text: 'x' }]) - 1
    const exactFill = 'x'.repeat(maxPromptBytes - baseBytes)
    const exactBlocks: ContentBlock[] = [...prefix, { type: 'text', text: exactFill }]
    expect(wirePromptBytes(exactBlocks)).toBe(maxPromptBytes)

    // 2. Full primary-worker call with a ready binding where wirePrompt exceeds maxPromptBytes by 1 byte
    using db = openDatabase(join(dataDir, 'test.sqlite'))
    const primary = initializePrimary(db, 1)
    const epoch = randomUUID()
    const options = { now: Date.now(), runEpoch: epoch, maxPromptBytes: 32 * 1024 * 1024 }
    const root = transaction(db, () => createTaskThreadInTransaction(db, primary, {
      localId: randomUUID(), text: 'seed small',
    }, options, { key: randomUUID() }))
    if (root.result !== 'created') throw new Error('expected root')
    const claim = () => claimTask(db, primary, 'worker', epoch, Date.now())!
    const seedTask = claim()

    const scenarioPath = join(folder, 'scenario.json')
    const wireLog = join(folder, 'wire.log')
    await writeFile(scenarioPath, JSON.stringify({ version: '1.5.21', steps: [] }))
    const fakeAgy = { scenarioPath, dumpPath: join(folder, 'dump'), gateDir: folder, wireLog }
    const launch = {
      cwd: workspace, home: folder, executable: process.execPath, fakeAgy,
      args: [fileURLToPath(new URL('../../../tools/fake-agy/src/main.ts', import.meta.url)), 'acp'],
    }
    const sessionCache = await gatewaySessionCache(db, dataDir, {
      path: join(dataDir, 'test.sqlite'), token: 'tok', dataDir, launch,
      workerSessionCache: { idleMs: 60 * 60_000, contextTokens: 100_000_000 },
    })
    const executor = new AgyAcpExecutor({
      ...launch,
      sessionCache: sessionCache.local,
    }, () => {}, () => {})
    const events = createGatewayEvents()
    const controller = new AbortController()
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), controller.signal, 60_000, () => {})
    const attachments = createAttachmentStore(db, dataDir)
    const worker = createPrimaryWorker({
      db, workspace, attachments, events, permissions, executor, sessionCache,
      desktopAutomationEnabled: false, fake: true, modelRouter: new AdaptiveModelRouter(db),
    })
    try {
      const seedRes = await worker.execute(seedTask, controller.signal, { drained: true })
      expect(seedRes).toMatchObject({ status: 'completed' })
      completeTask(db, seedTask, 'completed', Date.now(), null, seedRes.reply)

      const promptsBeforeOversize = (await readFile(wireLog, 'utf8')).trim().split('\n')
        .filter((line) => JSON.parse(JSON.parse(line).line).method === 'session/prompt').length
      expect(promptsBeforeOversize).toBe(1)

      // Measure baseline delta wire bytes for a 1-char message and verify exact maxPromptBytes vs maxPromptBytes + 1
      const probeAdmit = admitTaskThreadMessage(db, seedTask.sessionId, { localId: 'probe-oversize', text: 'a' }, options)
      if (probeAdmit.result !== 'created') throw new Error('expected probe')
      const probeTurn = claim()
      const baseDeltaBytes = wirePromptBytes(await workerDelta(db, attachments, probeTurn, readTaskContext(db, probeTurn), readTurnInput(db, probeTurn.id), workspace, probeTurn.id, originSequence(db, probeTurn)))
      const exactCandidate = 'a'.repeat(1 + (maxPromptBytes - baseDeltaBytes))
      db.prepare('UPDATE messages SET text = ? WHERE id = ?').run(exactCandidate, probeAdmit.message.id)
      db.prepare('UPDATE turn_inputs SET instruction = ? WHERE turn_id = ?').run(exactCandidate, probeTurn.id)
      expect(wirePromptBytes(await workerDelta(db, attachments, probeTurn, readTaskContext(db, probeTurn), readTurnInput(db, probeTurn.id), workspace, probeTurn.id, originSequence(db, probeTurn)))).toBe(maxPromptBytes)

      const overshootCandidate = exactCandidate + 'a'
      db.prepare('UPDATE messages SET text = ? WHERE id = ?').run(overshootCandidate, probeAdmit.message.id)
      db.prepare('UPDATE turn_inputs SET instruction = ? WHERE turn_id = ?').run(overshootCandidate, probeTurn.id)
      await expect(workerDelta(db, attachments, probeTurn, readTaskContext(db, probeTurn), readTurnInput(db, probeTurn.id), workspace, probeTurn.id, originSequence(db, probeTurn)))
        .rejects.toThrow('执行输入过大')

      const oversizeRes = await worker.execute(probeTurn, controller.signal, { drained: true })
      expect(oversizeRes).toMatchObject({ status: 'failed', failureReason: '执行输入过大' })
      expect(oversizeRes.retrySetup).toBeUndefined()
      expect(oversizeRes.retryArm).toBeUndefined()
      completeTask(db, probeTurn, 'failed', Date.now(), oversizeRes.failureReason!)

      // Zero new session/prompt requests on the wire (no hot send, no cold retry!)
      const promptsAfterOversize = (await readFile(wireLog, 'utf8')).trim().split('\n')
        .filter((line) => JSON.parse(JSON.parse(line).line).method === 'session/prompt').length
      expect(promptsAfterOversize).toBe(1)

      // Delivery never entered sending/unknown and ready binding was preserved cleanly
      const deliveries = db.prepare('SELECT state FROM session_deliveries WHERE turn_id = ?').all(probeTurn.id)
      expect(deliveries.some((row) => row.state === 'sending' || row.state === 'unknown')).toBe(false)
      expect(deliveries).toEqual([{ state: 'abandoned' }])
      expect(db.prepare('SELECT status FROM session_bindings WHERE status = ?').all('ready')).toHaveLength(1)
    } finally {
      controller.abort()
      permissions.close()
      await executor.close()
    }
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}, 20_000)

it('deduplicates A → tool → end on delivery while preserving A → tool → B and deliver=false steps', () => {
  using db = openDatabase(':memory:')
  const { task, post, claim, options } = setup(db)
  const events = createGatewayEvents()

  // 1. A → tool → end (deliver = true): freeze() pushes A, finishTurnStream pops A so it renders once as final bubble
  const s1 = startTurnStream(db, task, events)
  s1.append('Step A')
  s1.freeze()
  expect(s1.state.steps).toEqual([{ seq: 0, text: 'Step A' }])
  expect(s1.finalText()).toBe('Step A')
  finishTurnStream(db, task, true)
  expect(s1.state.steps).toEqual([])
  expect(readTurnSteps(db, task.id).steps).toEqual([])
  expect(s1.finalText()).toBe('Step A')
  completeTask(db, task, 'completed', Date.now(), null, { text: s1.finalText(), attachments: [] })

  // 2. A → tool → B (deliver = true): A stays in steps, B is finalText
  post({ localId: randomUUID(), text: 'turn 2' })
  const t2 = claim()
  const s2 = startTurnStream(db, t2, events)
  s2.append('Step A2')
  s2.freeze()
  s2.append('Final B2')
  finishTurnStream(db, t2, true)
  expect(s2.state.steps).toEqual([{ seq: 0, text: 'Step A2' }])
  expect(readTurnSteps(db, t2.id).steps).toEqual([{ seq: 0, text: 'Step A2' }])
  expect(s2.finalText()).toBe('Final B2')
  completeTask(db, t2, 'completed', Date.now(), null, { text: s2.finalText(), attachments: [] })

  // 3. A → tool → interrupt (deliver = false): A stays in steps above system_notice
  post({ localId: randomUUID(), text: 'turn 3' })
  const t3 = claim()
  const s3 = startTurnStream(db, t3, events)
  s3.append('Step A3')
  s3.freeze()
  beginCancellation(db, t3.sessionId, t3.id, t3.generation, Date.now())
  finishTurnStream(db, t3, false)
  expect(s3.state.steps).toEqual([{ seq: 0, text: 'Step A3' }])
  expect(readTurnSteps(db, t3.id).steps).toEqual([{ seq: 0, text: 'Step A3' }])
  const notice = settleCancellation(db, t3, Date.now(), options.runEpoch, true)?.message
  expect(notice?.steps).toEqual([{ seq: 0, text: 'Step A3' }])
})

it('includes settled messages.steps_json in readThreadCompactHistory, including inherited predecessor steps', () => {
  using db = openDatabase(':memory:')
  const { task, post, claim, options } = setup(db)
  const events = createGatewayEvents()

  // Turn 1 emits a step, then gets interrupted by an append message
  const s1 = startTurnStream(db, task, events)
  s1.append('First progress step')
  s1.freeze()
  post({ localId: randomUUID(), text: 'append follow-up', interrupt: true })
  finishTurnStream(db, task, false)
  settleCancellation(db, task, Date.now(), options.runEpoch, true)

  // Turn 2 (append successor) inherits Turn 1's step, adds another step (even matching final text), and completes
  const successor = claim()
  const s2 = startTurnStream(db, successor, events)
  s2.append('Second progress step')
  s2.freeze()
  s2.append('Second progress step')
  finishTurnStream(db, successor, true)
  const settled = completeTask(db, successor, 'completed', Date.now(), null, { text: s2.finalText(), attachments: [] })!
  expect(settled.message?.steps).toEqual([
    { seq: 0, text: 'First progress step' },
    { seq: 1, text: 'Second progress step' },
  ])

  const compact = readThreadCompactHistory(db, task.sessionId, settled.message!.seq + 1)
  const assistantEntry = compact.messages.find((m) => m.role === 'assistant')
  expect(assistantEntry).toEqual({
    seq: settled.message!.seq,
    role: 'assistant',
    text: 'First progress step\n\nSecond progress step\n\nSecond progress step',
  })
})

it('gates workerDelta postCompact reminder to the first hot turn after manual /compact or background auto-compact', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'post-compact-gating-'))
  try {
    const dbPath = join(dir, 'test.sqlite')
    using db = openDatabase(dbPath)
    const primary = initializePrimary(db, 1)
    const epoch = randomUUID()
    const now = Date.now() - 10_000
    const root = transaction(db, () => createTaskThreadInTransaction(db, primary, {
      localId: randomUUID(), text: 'initial turn',
    }, { now, runEpoch: epoch, maxPromptBytes }, { key: randomUUID() }))
    if (root.result !== 'created') throw new Error('expected thread')
    const claim = () => claimTask(db, primary, 'worker', epoch, Date.now())!
    const t1 = claim()
    const chainId = taskChainId(db, t1.id)!

    const cache = await gatewaySessionCache(db, dir, {
      ...gatewayOptions({ HACHIMI_DATABASE: dbPath, HACHIMI_AUTH_TOKEN: 'tok' }),
      dataDir: dir,
      launch: { executable: 'agy', args: [], cwd: dir, fakeAgy: { scenarioPath: 's', dumpPath: 'd', gateDir: dir } },
    })
    const events = createGatewayEvents()
    const { signal } = new AbortController()
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), signal, 60_000, () => {})
    const attachments = createAttachmentStore(db, dir)
    const executor = { sessionCacheBackend: 'local' as const, async execute() { return 'completed' as const }, async close() {} }
    try {
      const ctx = {
        db, events, permissions, workspace: dir, fake: true, desktopAutomationEnabled: false,
        attachments, sessionCache: cache, modelRouter: new AdaptiveModelRouter(db), executor,
      }
      const prepDelta = async (task: typeof t1) => {
        const env = await prepareWorkerAttempt(ctx, task, signal, 1)
        if ('error' in env) throw new Error(env.error)
        const routingContext = { complexityScore: 0.2, multimodal: false, desktop: false }
        const routing = createWorkerModelRouting(db, ctx.modelRouter, task, env.input.routing, routingContext, 1)
        let seenPostCompact: boolean | undefined
        const prep = await prepareWorkerContinuation({
          db, cache, task, attempt: 1, environment: env, routing, routingContext,
          mcpServers: [], signal, workspace: dir, revoke() {}, seed: async () => [], deltaText: 'work',
          delta: async (postCompact) => {
            seenPostCompact = postCompact
            return [{ type: 'text', text: 'delta' }]
          },
        })
        return { prep, getSeen: () => seenPostCompact }
      }

      // Seed binding on turn 1
      const p1 = await prepDelta(t1)
      const act1 = await cache.local.activate(p1.prep.continuation.activation, true)
      await mkdir(join(act1.home, '.fake-agy', 'sessions'), { recursive: true, mode: 0o700 })
      await writeFile(join(act1.home, '.fake-agy', 'sessions', 's1.json'), '{}', { mode: 0o600 })
      await act1.finish('s1')
      const setup1 = { path: 'new' as const, processId: 'p1', processGeneration: 1, sessionId: 's1', model: 'hydrogen', thought: 'medium', providerVersion: '1.0' }
      p1.prep.continuation.beforePrompt(setup1)
      p1.prep.continuation.onQuiescent({ setup: setup1, sent: true, drained: true, cached: true, modelCallMs: now + 10, contextTokens: 100 })
      completeTask(db, t1, 'completed', now + 11, null, { text: 'ok1', attachments: [] })

      // 1. Ordinary hot turn -> postCompact === false
      const m2 = admitTaskThreadMessage(db, t1.sessionId, { localId: randomUUID(), text: 'ordinary turn' }, { now: now + 12, runEpoch: epoch, maxPromptBytes })
      if (m2.result !== 'created') throw new Error('expected m2')
      const t2 = claim()
      expect(wasPreviousTurnCompact(db, t2)).toBe(false)
      const p2 = await prepDelta(t2)
      await p2.prep.continuation.blocks('delta')
      expect(p2.getSeen()).toBe(false)
      p2.prep.continuation.beforePrompt({ ...setup1, path: 'resume' })
      p2.prep.continuation.onQuiescent({ setup: { ...setup1, path: 'resume' }, sent: true, drained: true, cached: true, modelCallMs: now + 20, contextTokens: 200 })
      completeTask(db, t2, 'completed', now + 21, null, { text: 'ok2', attachments: [] })

      // 2. Manual /compact turn -> next hot turn sees wasPreviousTurnCompact === true and postCompact === true
      const mc = admitTaskThreadCompact(db, primary, t1.sessionId, { localId: randomUUID() }, { now: now + 30, runEpoch: epoch })
      if (mc.result !== 'created') throw new Error('expected compact')
      const tc = claim()
      completeTask(db, tc, 'completed', now + 31, null, undefined, false, 'compacted')

      const m3 = admitTaskThreadMessage(db, t1.sessionId, { localId: randomUUID(), text: 'after manual compact' }, { now: now + 32, runEpoch: epoch, maxPromptBytes })
      if (m3.result !== 'created') throw new Error('expected m3')
      const t3 = claim()
      expect(wasPreviousTurnCompact(db, t3)).toBe(true)
      const p3 = await prepDelta(t3)
      await p3.prep.continuation.blocks('delta')
      expect(p3.getSeen()).toBe(true)
      p3.prep.continuation.beforePrompt({ ...setup1, path: 'resume' })
      p3.prep.continuation.onQuiescent({ setup: { ...setup1, path: 'resume' }, sent: true, drained: true, cached: true, modelCallMs: now + 40, contextTokens: 250 })
      completeTask(db, t3, 'completed', now + 41, null, { text: 'ok3', attachments: [] })

      // 3. Subsequent ordinary hot turn -> postCompact === false again
      const m4 = admitTaskThreadMessage(db, t1.sessionId, { localId: randomUUID(), text: 'ordinary after manual' }, { now: now + 42, runEpoch: epoch, maxPromptBytes })
      if (m4.result !== 'created') throw new Error('expected m4')
      const t4 = claim()
      expect(wasPreviousTurnCompact(db, t4)).toBe(false)
      const p4 = await prepDelta(t4)
      await p4.prep.continuation.blocks('delta')
      expect(p4.getSeen()).toBe(false)
      p4.prep.continuation.beforePrompt({ ...setup1, path: 'resume' })
      p4.prep.continuation.onQuiescent({ setup: { ...setup1, path: 'resume' }, sent: true, drained: true, cached: true, modelCallMs: now + 50, contextTokens: 300 })
      completeTask(db, t4, 'completed', now + 51, null, { text: 'ok4', attachments: [] })

      // 4. Background auto-compact -> next hot turn sees postCompact === true even though previous turn was not compact
      const binding = db.prepare("SELECT * FROM session_bindings WHERE chain_id = ? AND status = 'ready'").get(chainId)!
      const autoEpoch = randomUUID()
      db.prepare("UPDATE session_bindings SET auto_compact_epoch = ?, version = version + 1 WHERE home_scope = ?")
        .run(autoEpoch, String(binding.home_scope))
      const fence = {
        previous: { home_scope: String(binding.home_scope) },
        version: Number(binding.version) + 1,
        epoch: autoEpoch,
        sessionId: t1.sessionId,
        chainId,
      } as Parameters<typeof commitAutoCompactBinding>[1]
      expect(commitAutoCompactBinding(db, fence, 180)).toBe(true)

      const m5 = admitTaskThreadMessage(db, t1.sessionId, { localId: randomUUID(), text: 'after auto compact' }, { now: now + 60, runEpoch: epoch, maxPromptBytes })
      if (m5.result !== 'created') throw new Error('expected m5')
      const t5 = claim()
      expect(wasPreviousTurnCompact(db, t5)).toBe(false)
      const p5 = await prepDelta(t5)
      await p5.prep.continuation.blocks('delta')
      expect(p5.getSeen()).toBe(true)
      p5.prep.continuation.beforePrompt({ ...setup1, path: 'resume' })
      p5.prep.continuation.onQuiescent({ setup: { ...setup1, path: 'resume' }, sent: true, drained: true, cached: true, modelCallMs: now + 70, contextTokens: 220 })
      completeTask(db, t5, 'completed', now + 71, null, { text: 'ok5', attachments: [] })

      // 5. Turn after auto-compact follow-up -> last_model_call_ms > auto_compacted_at_ms -> postCompact === false
      const m6 = admitTaskThreadMessage(db, t1.sessionId, { localId: randomUUID(), text: 'after auto follow-up' }, { now: now + 80, runEpoch: epoch, maxPromptBytes })
      if (m6.result !== 'created') throw new Error('expected m6')
      const t6 = claim()
      const p6 = await prepDelta(t6)
      await p6.prep.continuation.blocks('delta')
      expect(p6.getSeen()).toBe(false)
    } finally {
      permissions.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
