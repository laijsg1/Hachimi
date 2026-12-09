import type { OperationReceipt, PrimaryBootstrap } from '@hachimi/protocol'
import { expect, it, vi } from 'vitest'
import { createWorkbenchReplica } from '../src/framework/sync/workbench-replica.ts'
import { startWsClient } from '../src/framework/sync/ws-client.ts'

vi.mock('../src/framework/sync/ws-client.ts', () => ({ startWsClient: vi.fn(() => ({ reconnect: vi.fn() })) }))

it('restores pending receipts and keeps live updates ahead of a stale bootstrap', async () => {
  const receipt: OperationReceipt = {
    id: 'saved', turnId: 'turn', toolCallId: 'tool', generation: 1, status: 'dispatched_unknown',
    targetSummary: 'Saved target', createdAtMs: 1, updatedAtMs: 1,
  }
  const another = { ...receipt, id: 'missed', targetSummary: 'Missed target' }
  const bootstrap: PrimaryBootstrap = {
    session: { id: 'session', title: 'Primary', createdAtMs: 1, updatedAtMs: 1 },
    tailMessages: [], syncedSeq: 0, oldestLoadedSeq: 0, activeTasks: [], activeTasksTotal: 0, pendingPermissions: [],
    pendingReceipts: [receipt], memoryRevision: 1,
    config: { routingMode: 'auto', model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null, providerVersion: null },
  }
  const stale = Promise.withResolvers<Response>()
  const fresh = Promise.withResolvers<Response>()
  const snapshots = vi.fn()
    .mockResolvedValueOnce(Response.json(bootstrap))
    .mockReturnValueOnce(stale.promise)
    .mockReturnValueOnce(fresh.promise)
  vi.stubGlobal('fetch', vi.fn((input: string) => {
    switch (new URL(input).pathname) {
      case '/api/primary/bootstrap': return snapshots()
      case '/api/primary/messages': return Promise.resolve(Response.json({ messages: [] }))
      case '/api/v2/capabilities': return Promise.resolve(Response.json({
        desktopEnabled: false, desktopAutomationEnabled: false, attachmentsEnabled: true, voiceBrowserHint: true, physicalWorkerSlots: 2,
        modelConfig: null, thoughtLevelConfig: null, routerModelCoordinationEnabled: false, memoryEnabled: true,
        vaultStatus: 'unconfigured', protocolVersions: [1, 2],
      }))
      default: throw new Error('Unexpected request')
    }
  }))
  const replica = createWorkbenchReplica('http://127.0.0.1:8787', 'token', () => {})
  try {
    const wire = vi.mocked(startWsClient).mock.lastCall?.[0]
    if (!wire) throw new Error('websocket options expected')
    const connect = () => {
      wire.onStatus('connected')
      wire.onOpen()
    }
    const update = (receipt: OperationReceipt) => wire.onFrame({ version: 2, kind: 'persistent', type: 'receipt.updated', receipt })
    connect()
    await expect.poll(() => replica.snapshot().receipts).toEqual([receipt])
    update(receipt)
    update(receipt)
    expect(replica.snapshot().receipts).toEqual([receipt])
    wire.onStatus('reconnecting')
    connect()
    await expect.poll(() => snapshots.mock.calls.length).toBe(2)
    update({ ...receipt, status: 'succeeded', updatedAtMs: 2 })
    stale.resolve(Response.json(bootstrap))
    await expect.poll(() => snapshots.mock.calls.length).toBe(3)
    expect(replica.snapshot().receipts).toEqual([])
    fresh.resolve(Response.json({ ...bootstrap, pendingReceipts: [another] }))
    await expect.poll(() => replica.snapshot().receipts).toEqual([another])
  } finally {
    replica.close()
    vi.unstubAllGlobals()
  }
})

it('keeps live probe options when the first bootstrap returns older config', async () => {
  const modelConfig = {
    configId: 'model', currentValue: 'gemini-4-hydrogen',
    options: [{ value: 'gemini-4-hydrogen', name: 'Gemini' }],
  }
  const thoughtLevelConfig = { configId: 'effort', currentValue: 'medium', options: [{ value: 'medium', name: 'Medium' }] }
  const config = { routingMode: 'pinned' as const, model: 'gemini-4-hydrogen', thoughtLevel: 'medium', modelConfig, thoughtLevelConfig, providerVersion: '1.0.0' }
  const bootstrap: PrimaryBootstrap = {
    session: { id: 'session', title: 'Primary', createdAtMs: 1, updatedAtMs: 1 },
    tailMessages: [], syncedSeq: 0, oldestLoadedSeq: 0, activeTasks: [], activeTasksTotal: 0, pendingPermissions: [],
    pendingReceipts: [], memoryRevision: 1,
    config: { routingMode: 'auto', model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null, providerVersion: null },
  }
  const arrived = Promise.withResolvers<void>()
  const first = Promise.withResolvers<Response>()
  let count = 0
  vi.stubGlobal('fetch', vi.fn((input: string) => {
    switch (new URL(input).pathname) {
      case '/api/primary/bootstrap':
        if (count++ > 0) return Promise.resolve(Response.json({ ...bootstrap, config }))
        arrived.resolve()
        return first.promise
      case '/api/primary/messages': return Promise.resolve(Response.json({ messages: [] }))
      case '/api/v2/capabilities': return Promise.resolve(Response.json({
        desktopEnabled: false, desktopAutomationEnabled: false, attachmentsEnabled: true, voiceBrowserHint: true, physicalWorkerSlots: 2,
        modelConfig, thoughtLevelConfig, routerModelCoordinationEnabled: false, memoryEnabled: true,
        vaultStatus: 'unconfigured', protocolVersions: [1, 2],
      }))
      default: throw new Error('Unexpected request')
    }
  }))
  const connected = Promise.withResolvers<void>()
  const replica = createWorkbenchReplica('http://127.0.0.1:8787', 'token', () => {
    if (replica.snapshot().status === 'connected') {
      expect(replica.snapshot().config).toEqual(config)
      connected.resolve()
    }
  })
  try {
    const wire = vi.mocked(startWsClient).mock.lastCall?.[0]
    if (!wire) throw new Error('websocket options expected')
    wire.onStatus('connected')
    wire.onOpen()
    await arrived.promise
    wire.onFrame({ version: 2, kind: 'persistent', type: 'config.updated', config })
    first.resolve(Response.json(bootstrap))
    await connected.promise
  } finally {
    replica.close()
    vi.unstubAllGlobals()
  }
})

it.each(['assistant', 'receipt', 'system_notice', 'completed-first'] as const)('holds a preview until the %s final message arrives and rejects late frames', async (kind) => {
  const task = {
    id: 'router', sessionId: 'session', userMessageId: 'origin', parentTurnId: null, dispatchKey: null,
    source: 'router', title: 'Router', executionStatus: 'running', generation: 1, inputWatermarkSeq: 1,
    memoryRevision: 1, runEpoch: 'epoch', startedAtMs: 1, endedAtMs: null, reason: null, hasPendingApproval: false,
  } as const
  const bootstrap: PrimaryBootstrap = {
    session: { id: 'session', title: 'Primary', createdAtMs: 1, updatedAtMs: 1 },
    tailMessages: [], syncedSeq: 0, oldestLoadedSeq: 0, activeTasks: [task], activeTasksTotal: 1, pendingPermissions: [],
    pendingReceipts: [], memoryRevision: 1,
    config: { routingMode: 'auto', model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null, providerVersion: null },
  }
  vi.stubGlobal('fetch', vi.fn((input: string) => {
    if (new URL(input).pathname === '/api/primary/bootstrap') return Promise.resolve(Response.json(bootstrap))
    return Promise.resolve(Response.json({
      desktopEnabled: false, desktopAutomationEnabled: false, attachmentsEnabled: true, voiceBrowserHint: true, physicalWorkerSlots: 2,
      modelConfig: null, thoughtLevelConfig: null, routerModelCoordinationEnabled: true, memoryEnabled: true,
      vaultStatus: 'unconfigured', protocolVersions: [1, 2],
    }))
  }))
  const replica = createWorkbenchReplica('http://127.0.0.1:8787', 'token', () => {})
  try {
    const wire = vi.mocked(startWsClient).mock.lastCall?.[0]
    if (!wire) throw new Error('websocket options expected')
    wire.onStatus('connected')
    wire.onOpen()
    await expect.poll(() => replica.snapshot().activeTasks).toEqual([task])
    const preview = (text: string) => wire.onFrame({ version: 2, kind: 'ephemeral', type: 'reply.preview',
      sessionId: 'session', turnId: 'router', generation: 1, text })
    preview('partial')
    const child = { version: 2, kind: 'ephemeral', turnId: task.id, sessionId: crypto.randomUUID() } as const
    wire.onFrame({ ...child, type: 'turn.step', step: { seq: 0, text: '子会话步骤' } })
    wire.onFrame({ ...child, type: 'turn.stream', seq: 1, offset: 0, text: '子会话片段' })
    expect(replica.snapshot().activeTurnStreams).toEqual([])
    expect(replica.snapshot().replyPreviews.router?.text).toBe('partial')
    if (kind === 'completed-first') {
      wire.onFrame({ version: 2, kind: 'persistent', type: 'task.updated',
        task: { ...task, executionStatus: 'completed', endedAtMs: 2 } })
      expect(replica.snapshot().activeTasks).toEqual([])
      expect(replica.snapshot().replyPreviews.router?.text).toBe('partial')
    }
    wire.onFrame({ version: 2, kind: 'persistent', type: 'message.created', message: {
      id: 'final', seq: 1, turnId: 'router', sessionId: 'session', localId: null, createdAtMs: 2,
      role: kind === 'system_notice' ? 'system' : 'assistant', text: 'final', attachments: [],
      ...((kind === 'receipt' || kind === 'system_notice') && { kind }),
    } })
    expect(replica.snapshot().replyPreviews).toEqual({})
    preview('late')
    expect(replica.snapshot().replyPreviews).toEqual({})
    expect(replica.snapshot().messages).toMatchObject([{ text: 'final' }])
  } finally {
    replica.close()
    vi.unstubAllGlobals()
  }
})

it('invalidates desktop views on the existing workbench socket', () => {
  const publish = vi.fn()
  const replica = createWorkbenchReplica('https://gateway.example', 'token', publish)
  try {
    const wire = vi.mocked(startWsClient).mock.lastCall![0]
    const before = replica.snapshot().desktopUpdates
    wire.onFrame({ type: 'desktop.updated', version: 2, kind: 'ephemeral', revision: 17 })
    expect(replica.snapshot().desktopUpdates).toBe(before + 1)
    expect(publish).toHaveBeenCalled()
  } finally { replica.close() }
})

it('retains the last completed Dream when an earlier read arrives at the same item revision', () => {
  const replica = createWorkbenchReplica('http://127.0.0.1:8787', 'token', () => {})
  try {
    const earlier = { revision: 2, items: [], docs: [] }
    replica.updateMemory({ ...earlier, lastDreamAtMs: 100 })
    replica.updateMemory(earlier)
    expect(replica.snapshot().memory?.lastDreamAtMs).toBe(100)
  } finally { replica.close() }
})
