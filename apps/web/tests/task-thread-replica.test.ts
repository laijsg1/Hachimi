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

function thread(sessionId: string, version = 1): TaskThread {
  const now = Date.now()
  return { sessionId, anchorMessageId: 'anchor-' + sessionId, title: sessionId, cwd: '/projects/' + sessionId, branchLabel: 'main',
    status: 'running', statusLabel: null, latestPreview: 'version ' + version, version, lastActiveAtMs: now, updatedAtMs: now, createdAtMs: now }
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
