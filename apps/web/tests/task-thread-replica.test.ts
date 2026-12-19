import type { MessageV2, OperationReceipt, PrimaryBootstrap, TaskThread } from '@hachimi/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { createWorkbenchReplica } from '../src/framework/sync/workbench-replica.ts'
import { startWsClient } from '../src/framework/sync/ws-client.ts'

vi.mock('../src/framework/sync/ws-client.ts', () => ({ startWsClient: vi.fn(() => ({ reconnect: vi.fn() })) }))
afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

function message(sessionId: string, seq: number): MessageV2 {
  return { id: sessionId + '-' + seq, sessionId, seq, turnId: sessionId + '-turn', localId: null,
    createdAtMs: seq, role: 'user', text: sessionId + ':' + seq, attachments: [] }
}

function thread(sessionId: string, version = 1, overrides: Partial<TaskThread> = {}): TaskThread {
  const now = Date.now()
  return {
    sessionId, anchorMessageId: 'anchor-' + sessionId, title: sessionId, cwd: '/projects/' + sessionId, branchLabel: 'main',
    status: 'running', statusLabel: null, launchState: 'started',
    config: { routingMode: 'auto', model: null, thoughtLevel: null },
    latestPreview: 'version ' + version, version, lastActiveAtMs: now, updatedAtMs: now, createdAtMs: now,
    ...overrides,
  }
}

function anchor(thread: TaskThread, seq: number): MessageV2 {
  const { anchorMessageId, updatedAtMs: _updated, createdAtMs: _created, ...taskThread } = thread
  return { ...message('primary', seq), id: anchorMessageId, turnId: null, text: '', role: 'system', kind: 'task_thread_anchor', taskThread }
}

function bootstrap(id: string, items: MessageV2[] = []): PrimaryBootstrap {
  return {
    session: { id, title: id, createdAtMs: 1, updatedAtMs: 1 },
    tailMessages: items, oldestLoadedSeq: items[0]?.seq ?? 0, syncedSeq: items.at(-1)?.seq ?? 0,
    pendingReceipts: [], pendingPermissions: [], activeTasks: [], activeTasksTotal: 0, memoryRevision: 1,
    config: { routingMode: 'auto', model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null, providerVersion: null },
  }
}

function setup(fetchData: (url: URL, init?: RequestInit) => unknown) {
  const fetch = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input)
    if (url.pathname === '/api/v2/capabilities') return Response.json({
      desktopEnabled: false, desktopAutomationEnabled: false, attachmentsEnabled: true, voiceBrowserHint: true, physicalWorkerSlots: 2,
      modelConfig: null, thoughtLevelConfig: null, routerModelCoordinationEnabled: false, memoryEnabled: true,
      vaultStatus: 'unconfigured', protocolVersions: [1, 2],
    })
    if (url.pathname === '/api/v2/model-capabilities') {
      const override = await fetchData(url, init)
      return Response.json(override ?? { providerVersion: '1.0.0', models: {} })
    }
    return Response.json(await fetchData(url, init))
  })
  vi.stubGlobal('fetch', fetch)
  const replica = createWorkbenchReplica('http://127.0.0.1:8787', 'token', () => {})
  const wire = vi.mocked(startWsClient).mock.lastCall![0]
  const connect = () => { wire.onStatus('connected'); wire.onOpen() }
  const push = (message: MessageV2) => wire.onFrame({ version: 2, kind: 'persistent', type: 'message.created', message })
  connect()
  return { replica, wire, fetch, connect, push }
}

it('isolates concurrent sequences, gaps, preview ownership and receipts behind one authenticated socket', async () => {
  const { replica, wire, fetch, push } = setup((url) => {
    if (url.pathname === '/api/primary/bootstrap') return bootstrap('primary')
    const id = url.pathname.split('/')[3]!
    if (url.pathname.endsWith('/bootstrap')) return { ...bootstrap(id), taskThread: thread(id) }
    if (id === 'A') return { messages: [message('A', 2), message('A', 3)] }
    return { messages: [] }
  })
  try {
    push(message('unopened', 120))
    replica.openThread('A')
    replica.openThread('B')
    await expect.poll(() => replica.thread('A')?.snapshot().status).toBe('connected')
    await expect.poll(() => replica.thread('B')?.snapshot().status).toBe('connected')
    push(message('A', 1))
    push(message('B', 1))
    push(message('A', 3))
    await expect.poll(() => replica.thread('A')?.snapshot().messages.map(({ seq }) => seq)).toEqual([1, 2, 3])
    expect(replica.thread('B')?.snapshot().messages).toEqual([message('B', 1)])
    expect(replica.snapshot().messages).toEqual([])
    expect(startWsClient).toHaveBeenCalledOnce()
    expect(fetch.mock.calls.filter(([url]) => String(url).includes('after_seq')).map(([url]) => new URL(url).pathname))
      .toEqual(['/api/task-threads/A/messages'])
    const receipt: OperationReceipt = {
      id: 'receipt', turnId: 'B-turn', generation: 1, toolCallId: 'tool', status: 'dispatched_unknown',
      targetSummary: null, createdAtMs: 1, updatedAtMs: 1,
    }
    wire.onFrame({ version: 2, kind: 'persistent', type: 'receipt.updated', receipt })
    expect(replica.thread('B')?.snapshot().receipts).toEqual([receipt])
    expect(replica.thread('A')?.snapshot().receipts).toEqual([])
    wire.onFrame({ version: 2, kind: 'persistent', type: 'receipt.updated', sessionId: 'B', receipt: { ...receipt, status: 'succeeded' } })
    expect(replica.thread('B')?.snapshot().receipts).toEqual([])
  } finally { replica.close() }
})

it('reconciles metadata-only offline changes without changing the primary sequence or duplicating anchors', async () => {
  const old = anchor(thread('A'), 1)
  const newer = anchor(thread('A', 2), 1)
  const history = [old, message('primary', 2)]
  let bootstraps = 0
  const { replica, wire, connect, push } = setup((url) => {
    if (url.pathname.endsWith('/bootstrap')) {
      return { ...bootstrap('primary', ++bootstraps === 1 ? history : history.slice(1)), taskThreads: [], recentDirectories: [] }
    }
    return { messages: url.searchParams.get('after_seq') === '0' ? [newer, history[1]] : [] }
  })
  try {
    await expect.poll(() => replica.snapshot().messages).toEqual(history)
    wire.onStatus('reconnecting')
    connect()
    await expect.poll(() => replica.snapshot().messages[0]?.taskThread?.version).toBe(2)
    wire.onFrame({ version: 2, kind: 'persistent', type: 'task_thread.updated', taskThread: thread('A', 3) })
    push(message('primary', 3))
    expect(replica.snapshot().messages.map(({ seq }) => seq)).toEqual([1, 2, 3])
    expect(replica.snapshot().messages[0]?.taskThread?.latestPreview).toBe('version 3')
    expect(replica.snapshot().taskThreads[0]?.version).toBe(3)
  } finally { replica.close() }
})

it('stages POST results without advancing the cursor and rejects a late result after gateway close', async () => {
  const delayed = Promise.withResolvers<MessageV2>()
  const { replica } = setup(async (url, init) => {
    if (url.pathname === '/api/primary/bootstrap') return bootstrap('primary')
    if (url.pathname.endsWith('/bootstrap')) return { ...bootstrap('A'), taskThread: thread('A') }
    if (init?.method === 'POST') return { message: await delayed.promise, turn: null }
    return { messages: [] }
  })
  try {
    replica.openThread('A')
    await expect.poll(() => replica.thread('A')?.snapshot().status).toBe('connected')
    const pending = replica.thread('A')!.send({ text: 'hello' })
    replica.close()
    delayed.resolve(message('A', 2))
    await expect(pending).rejects.toBeDefined()
    expect(replica.thread('A')?.snapshot().messages).toEqual([])
    expect(replica.signal.aborted).toBe(true)
  } finally { replica.close() }

  const live = setup((url, init) => {
    if (url.pathname === '/api/primary/bootstrap') return bootstrap('primary')
    if (url.pathname.endsWith('/bootstrap')) return { ...bootstrap('A'), taskThread: thread('A') }
    if (init?.method === 'POST') return { message: message('A', 2), turn: null }
    return { messages: [] }
  })
  try {
    live.replica.openThread('A')
    await expect.poll(() => live.replica.thread('A')?.snapshot().status).toBe('connected')
    await expect(live.replica.thread('A')?.send({ text: 'hello' })).resolves.toBe(true)
    expect(live.replica.thread('A')?.snapshot().messages).toEqual([])
    live.push(message('A', 1))
    live.push(message('A', 2))
    expect(live.replica.thread('A')?.snapshot().messages.map(({ seq }) => seq)).toEqual([1, 2])
  } finally { live.replica.close() }
})

it('caches modelCapabilities, refreshes on config.updated, retains pending_start, and supports config/start/dismiss/compact with idempotent localId', async () => {
  const oldMs = Date.now() - 14 * 86_400_000
  const pendingThread = thread('pending-1', 1, {
    status: 'pending_start',
    launchState: 'pending',
    lastActiveAtMs: oldMs,
    updatedAtMs: oldMs,
    createdAtMs: oldMs,
  })
  let modelCapsCalls = 0
  let compactAttempts = 0
  const compactLocalIds: string[] = []
  const { replica, wire } = setup(async (url, init) => {
    if (url.pathname === '/api/v2/model-capabilities') {
      modelCapsCalls++
      return modelCapsCalls === 1
        ? { providerVersion: '1.0.0', models: {} }
        : {
            providerVersion: '1.0.1',
            models: {
              'gemini-4-neon': {
                thoughtOptions: { configId: 'effort', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
              },
            },
          }
    }
    if (url.pathname === '/api/primary/bootstrap') {
      return { ...bootstrap('primary'), taskThreads: [pendingThread], recentDirectories: [] }
    }
    if (url.pathname === '/api/task-threads/pending-1/config' && init?.method === 'PATCH') {
      return {
        taskThread: thread('pending-1', 2, {
          status: 'pending_start',
          launchState: 'pending',
          config: { routingMode: 'pinned', model: 'gemini-4-neon', thoughtLevel: 'high' },
        }),
      }
    }
    if (url.pathname === '/api/task-threads/pending-1/start' && init?.method === 'POST') {
      return {
        taskThread: thread('pending-1', 3, {
          status: 'queued',
          launchState: 'started',
          config: { routingMode: 'pinned', model: 'gemini-4-neon', thoughtLevel: 'high' },
        }),
        message: message('pending-1', 1),
        turn: null,
      }
    }
    if (url.pathname === '/api/task-threads/pending-1/dismiss' && init?.method === 'POST') {
      return {
        taskThread: thread('pending-1', 4, { status: 'cancelled', launchState: 'cancelled' }),
      }
    }
    if (url.pathname === '/api/task-threads/pending-1/bootstrap') {
      return { ...bootstrap('pending-1'), taskThread: thread('pending-1', 3) }
    }
    if (url.pathname === '/api/task-threads/pending-1/compact' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { localId: string; instructions?: string }
      compactLocalIds.push(body.localId)
      if (++compactAttempts === 1) throw new Error('network glitch')
      return {
        message: { ...message('pending-1', 2), role: 'system', text: '/compact ' + (body.instructions ?? '') },
        turn: null,
      }
    }
    return { messages: [] }
  })
  try {
    await expect.poll(() => replica.snapshot().status).toBe('connected')
    await expect.poll(() => replica.snapshot().modelCapabilities).toEqual({ providerVersion: '1.0.0', models: {} })
    expect(replica.snapshot().taskThreads.map(({ sessionId }) => sessionId)).toEqual(['pending-1'])

    wire.onFrame({
      version: 2,
      kind: 'persistent',
      type: 'config.updated',
      config: { routingMode: 'auto', model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null, providerVersion: '1.0.1' },
    })
    await expect.poll(() => replica.snapshot().modelCapabilities?.providerVersion).toBe('1.0.1')
    expect(replica.snapshot().modelCapabilities?.models['gemini-4-neon']?.thoughtOptions?.currentValue).toBe('high')

    const patched = await replica.patchThreadConfig('pending-1', { model: 'gemini-4-neon', thoughtLevel: 'high', routingMode: 'pinned' })
    expect(patched.config).toEqual({ routingMode: 'pinned', model: 'gemini-4-neon', thoughtLevel: 'high' })
    expect(replica.snapshot().taskThreads[0]?.config).toEqual(patched.config)

    const started = await replica.startThread('pending-1')
    expect(started.launchState).toBe('started')
    expect(replica.snapshot().taskThreads[0]?.status).toBe('queued')

    replica.openThread('pending-1')
    await expect.poll(() => replica.thread('pending-1')?.snapshot().status).toBe('connected')
    await expect(replica.thread('pending-1')!.compact('focus on errors')).rejects.toBeDefined()
    await expect(replica.thread('pending-1')!.compact('focus on errors')).resolves.toBe(true)
    expect(compactLocalIds).toHaveLength(2)
    expect(compactLocalIds[0]).toBe(compactLocalIds[1])

    const dismissed = await replica.dismissThread('pending-1')
    expect(dismissed.launchState).toBe('cancelled')
    expect(replica.snapshot().taskThreads[0]?.status).toBe('cancelled')
  } finally {
    replica.close()
  }
})

it('does not block connected status on slow modelCapabilities and accepts existing pending thread creation with null message/turn', async () => {
  const pending = thread('pending-fork', 1, { status: 'pending_start', launchState: 'pending' })
  const slowCaps = Promise.withResolvers<unknown>()
  let capsCalls = 0
  const { replica, wire } = setup(async (url, init) => {
    if (url.pathname === '/api/v2/model-capabilities') {
      capsCalls++
      if (capsCalls === 1) return await slowCaps.promise
      return { providerVersion: '2.0.0', models: {} }
    }
    if (url.pathname === '/api/primary/bootstrap') {
      return {
        ...bootstrap('primary'),
        config: { routingMode: 'auto', model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null, providerVersion: '1.0.0' },
        taskThreads: [],
        recentDirectories: [],
      }
    }
    if (url.pathname === '/api/task-threads' && init?.method === 'POST') {
      return { taskThread: pending, message: null, turn: null }
    }
    return { messages: [] }
  })
  try {
    await expect.poll(() => replica.snapshot().status).toBe('connected')
    expect(replica.snapshot().modelCapabilities).toBeNull()

    await expect(replica.createThread({ localId: 'fork-1', fromMessageId: 'msg-1' })).resolves.toBe('pending-fork')
    expect(replica.snapshot().taskThreads.map(({ sessionId }) => sessionId)).toEqual(['pending-fork'])

    wire.onFrame({
      version: 2,
      kind: 'persistent',
      type: 'config.updated',
      config: { routingMode: 'auto', model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null, providerVersion: '2.0.0' },
    })

    slowCaps.resolve({ providerVersion: '1.0.0', models: {} })
    await expect.poll(() => replica.snapshot().modelCapabilities?.providerVersion).toBe('2.0.0')
    expect(capsCalls).toBeGreaterThanOrEqual(2)
  } finally {
    replica.close()
  }
})

it('restores and hands off a live request across task and message ordering', async () => {
  const sessionId = crypto.randomUUID()
  const task = {
    id: crypto.randomUUID(), sessionId, userMessageId: sessionId + '-1', source: 'worker', parentTurnId: null,
    dispatchKey: null, title: '核对', executionStatus: 'running', generation: 1, inputWatermarkSeq: 1,
    memoryRevision: 1, runEpoch: 'first', hasPendingApproval: false, startedAtMs: 1, endedAtMs: null, reason: null,
  } as const
  const origin = { ...message(sessionId, 1), turnId: task.id }
  const snapshot = { ...bootstrap(sessionId, [origin]), taskThread: thread(sessionId), taskThreadsLevel: 3,
    activeTasks: [task], activeTasksTotal: 1, activeTurnStreams: [{ turnId: task.id, userMessageId: origin.id,
      generation: 1, steps: [], activeSeq: 0, activeText: '开始', truncatedCount: 0 }] }
  const delayed = Promise.withResolvers<typeof snapshot>()
  const { replica, wire, push } = setup(url => url.pathname.includes('primary') ? bootstrap('primary') : delayed.promise)
  try {
    replica.openThread(sessionId)
    const view = () => replica.thread(sessionId)!.snapshot()
    const frame = { version: 2, kind: 'ephemeral', sessionId, turnId: task.id } as const
    wire.onFrame({ ...frame, type: 'turn.stream', seq: 0, offset: 1, text: '始核对' })
    delayed.resolve(snapshot)
    await expect.poll(() => view().activeTurnStreams[0]?.activeText).toBe('开始核对')
    wire.onFrame({ ...frame, type: 'turn.step', step: { seq: 0, text: '开始核对' } })
    wire.onFrame({ ...frame, type: 'turn.step', step: { seq: 0, text: '开始核对' } })
    push({ ...message(sessionId, 2), turnId: null, role: 'system', kind: 'system_notice' })
    push({ ...message(sessionId, 3), turnId: task.id })
    expect(view().activeTurnStreams[0]?.steps).toEqual([{ seq: 0, text: '开始核对' }])
    wire.onFrame({ version: 2, kind: 'persistent', type: 'task.updated', task: { ...task, executionStatus: 'cancelled', endedAtMs: 3 } })
    expect(view().activeTurnStreams[0]?.steps).toHaveLength(1)
    const next = { ...task, id: crypto.randomUUID(), generation: 2, parentTurnId: task.id }
    wire.onFrame({ version: 2, kind: 'persistent', type: 'task.updated', task: next })
    wire.onFrame({ ...frame, turnId: next.id, type: 'turn.stream', seq: 1, offset: 0, text: '🔍' })
    wire.onFrame({ ...frame, turnId: next.id, type: 'turn.stream', seq: 1, offset: 2, text: '完成' })
    expect(view().activeTurnStreams).toMatchObject([{ turnId: next.id, activeText: '🔍完成', steps: [{ seq: 0 }] }])
    push({ ...message(sessionId, 4), turnId: next.id, role: 'assistant', steps: [{ seq: 0, text: '开始核对' }] })
    wire.onFrame({ ...frame, turnId: next.id, type: 'turn.stream', seq: 1, offset: 2, text: '迟到' })
    expect(view().activeTurnStreams).toEqual([])
    expect(replica.snapshot().activeTurnStreams).toEqual([])
    const queued = { ...task, id: crypto.randomUUID(), userMessageId: sessionId + '-5', executionStatus: 'queued' } as const
    push({ ...message(sessionId, 5), turnId: queued.id })
    expect(view().activeTurnStreams).toMatchObject([{ turnId: queued.id, userMessageId: queued.userMessageId, steps: [] }])
    wire.onFrame({ version: 2, kind: 'persistent', type: 'task.updated', task: queued })
    expect(view().activeTurnStreams).toHaveLength(1)
  } finally { replica.close() }
})

it.each([undefined, 0, 1, 2, 3, 4, 5, 6, 7, 8])('gates every send shape on child bootstrap level %s', async level => {
  const sessionId = crypto.randomUUID()
  const bodies: object[] = []
  const queries: URLSearchParams[] = []
  const { replica } = setup((url, init) => {
    if (url.pathname.endsWith('/bootstrap')) {
      queries.push(url.searchParams)
      return url.pathname.includes('primary') ? bootstrap('primary')
        : { ...bootstrap(sessionId), taskThread: thread(sessionId), taskThreadsLevel: level }
    }
    if (init?.method === 'POST') {
      bodies.push(JSON.parse(String(init.body)) as object)
      return { message: message(sessionId, 1), turn: null }
    }
    return { messages: [] }
  })
  try {
    replica.openThread(sessionId)
    const child = replica.thread(sessionId)!
    await expect.poll(() => child.snapshot().status).toBe('connected')
    expect(child.snapshot().capabilities).toBeNull()
    expect(queries.map(query => Object.fromEntries(query))).toEqual(Array(2).fill(expect.objectContaining({
      taskThreads: '1', taskThreadsV2: '1', taskThreadsV3: '1', taskThreadsV4: '1', taskThreadsV5: '1', taskThreadsV6: '1', taskThreadsV7: '1', taskThreadsV8: '1',
    })))
    for (const input of [{ text: 'hello' }, { attachmentIds: ['photo'] }, { text: 'quote', replyToMessageId: 'source' }, { text: 'check', attachmentIds: ['file'], replyToMessageId: 'quote' }]) {
      await expect(child.send(input)).resolves.toBe(true)
      expect(bodies.at(-1)).toEqual({ ...input, localId: expect.any(String), ...((level ?? 0) >= 3 && { interrupt: true }) })
    }
  } finally { replica.close() }
})

it('keeps legacy child previews and excludes manual compaction from stop targets', async () => {
  const id = crypto.randomUUID()
  const task = {
    id: 'working', sessionId: id, userMessageId: id + '-1', source: 'worker', parentTurnId: null,
    dispatchKey: null, title: '继续', executionStatus: 'running', generation: 1, inputWatermarkSeq: 1,
    memoryRevision: 1, runEpoch: 'run', hasPendingApproval: false, startedAtMs: 1, endedAtMs: null, reason: null,
  } as const
  const { replica, wire, push } = setup(url => url.pathname.endsWith('primary/bootstrap') ? bootstrap('primary')
    : { ...bootstrap(id, [{ ...message(id, 1), turnId: task.id }]), activeTasks: [task], activeTasksTotal: 1, taskThread: thread(id) })
  try {
    replica.openThread(id)
    const child = replica.thread(id)!
    await expect.poll(() => child.snapshot().status).toBe('connected')
    wire.onFrame({ version: 2, kind: 'ephemeral', type: 'reply.preview', sessionId: id, turnId: task.id, generation: 1, text: '旧网关预览' })
    expect(child.snapshot().replyPreviews[task.id]?.text).toBe('旧网关预览')
    expect(child.snapshot().activeNonCompactTask?.id).toBe(task.id)
    await expect(child.compact()).resolves.toBe(false)
    const compact = { ...task, id: 'compact-turn', userMessageId: id + '-2' }
    push({ ...message(id, 2), role: 'system', turnId: compact.id, text: '/compact 保留结论' })
    wire.onFrame({ version: 2, kind: 'persistent', type: 'task.updated', task: { ...task, executionStatus: 'completed', endedAtMs: 2 } })
    wire.onFrame({ version: 2, kind: 'persistent', type: 'task.updated', task: compact })
    expect(child.snapshot().activeNonCompactTask).toBeUndefined()
    await expect(child.compact()).resolves.toBe(false)
  } finally { replica.close() }
})
