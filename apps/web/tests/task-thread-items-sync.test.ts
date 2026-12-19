import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MessageV2, PrimaryBootstrap, TaskThread, TaskThreadItem, WsFrameV2 } from '@hachimi/protocol'

const mockReconnect = vi.fn()

vi.mock('../src/framework/sync/ws-client.ts', () => ({
  startWsClient: vi.fn((options: {
    onFrame: (frame: WsFrameV2) => void
    onStatus: (status: 'connected' | 'reconnecting') => void
    onOpen: () => void
  }) => ({
    reconnect: mockReconnect,
    syncAppState: vi.fn(),
    _options: options,
  })),
  protocolMismatchMessage: () => 'mismatch',
}))

const { startWsClient } = await import('../src/framework/sync/ws-client.ts')
const { createWorkbenchReplica } = await import('../src/framework/sync/workbench-replica.ts')

function makeItem(sessionId: string, seq: number, kind: TaskThreadItem['kind'] = 'progress'): TaskThreadItem {
  return {
    id: `item-${sessionId}-${seq}`,
    sessionId,
    turnId: 'turn-1',
    generation: 1,
    seq,
    kind,
    title: `节点 ${seq}`,
    detail: kind === 'decision' ? `选了方案 ${seq}，放弃备选方案` : null,
    createdAtMs: 1_700_000_000_000 + seq * 1000,
  }
}

function makeMessage(sessionId: string, seq: number): MessageV2 {
  return {
    id: `msg-${sessionId}-${seq}`,
    sessionId,
    turnId: 'turn-1',
    seq,
    localId: null,
    role: 'assistant',
    text: `回复 ${seq}`,
    attachments: [],
    createdAtMs: 1_700_000_000_000 + seq * 1000,
  }
}

function makeBootstrap(sessionId: string, messages: MessageV2[] = [], level = 8): PrimaryBootstrap {
  return {
    session: { id: sessionId, title: sessionId, createdAtMs: 1, updatedAtMs: 1 },
    tailMessages: messages,
    syncedSeq: messages.at(-1)?.seq ?? 0,
    oldestLoadedSeq: messages[0]?.seq ?? 0,
    activeTasks: [],
    activeTasksTotal: 0,
    pendingPermissions: [],
    pendingReceipts: [],
    memoryRevision: 1,
    config: { routingMode: 'auto', model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null, providerVersion: null },
    taskThreadsLevel: level,
  }
}

function makeThread(sessionId: string): TaskThread {
  return {
    sessionId,
    anchorMessageId: 'anchor-' + sessionId,
    title: '子会话测试',
    status: 'running',
    statusLabel: null,
    launchState: 'started',
    cwd: '/workspace',
    branchLabel: 'feat/items',
    latestPreview: null,
    version: 1,
    lastActiveAtMs: 1,
    updatedAtMs: 1,
    createdAtMs: 1,
    config: { routingMode: 'auto', model: null, thoughtLevel: null },
  }
}

function capabilitiesJson() {
  return {
    desktopEnabled: false, desktopAutomationEnabled: false, attachmentsEnabled: true, voiceBrowserHint: true, physicalWorkerSlots: 2,
    modelConfig: null, thoughtLevelConfig: null, routerModelCoordinationEnabled: false, memoryEnabled: true,
    vaultStatus: 'unconfigured', protocolVersions: [1, 2],
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  mockReconnect.mockReset()
  vi.mocked(startWsClient).mockClear()
})

describe('Level 8 thread items isolated sync', () => {
  it('hydrates threadItems even when metadataRevision races, handles WS push + gap catchup, and isolates /items errors from WS reconnect', async () => {
    const threadId = '11111111-1111-4111-8111-111111111111'
    let releaseThreadBoot: (() => void) | undefined
    const threadBootReady = new Promise<void>((resolve) => { releaseThreadBoot = resolve })
    let itemsRequests = 0
    let failNextItems = false
    const postedBodies: unknown[] = []

    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input)
      if (url.pathname === '/api/primary/bootstrap') {
        return Response.json(makeBootstrap('primary'))
      }
      if (url.pathname === `/api/task-threads/${threadId}/bootstrap`) {
        await threadBootReady
        return Response.json({
          ...makeBootstrap(threadId, [makeMessage(threadId, 1)], 8),
          taskThread: makeThread(threadId),
          threadItems: {
            items: [makeItem(threadId, 1, 'progress'), makeItem(threadId, 2, 'decision')],
            syncedSeq: 2,
            oldestLoadedSeq: 1,
            totalCount: 2,
          },
        })
      }
      if (url.pathname === `/api/task-threads/${threadId}/items`) {
        itemsRequests++
        if (failNextItems) return new Response('boom', { status: 500 })
        const afterSeq = url.searchParams.get('after_seq')
        if (afterSeq === '2') {
          return Response.json({
            items: [makeItem(threadId, 3, 'progress'), makeItem(threadId, 4, 'blocker')],
            syncedSeq: 4,
            oldestLoadedSeq: 3,
            totalCount: 4,
          })
        }
        return Response.json({
          items: [
            makeItem(threadId, 1, 'progress'),
            makeItem(threadId, 2, 'decision'),
            makeItem(threadId, 3, 'progress'),
            makeItem(threadId, 4, 'blocker'),
          ],
          syncedSeq: 4,
          oldestLoadedSeq: 1,
          totalCount: 4,
        })
      }
      if (url.pathname === `/api/task-threads/${threadId}/messages` && init?.method === 'POST') {
        postedBodies.push(JSON.parse(String(init.body)))
        return Response.json({ message: { ...makeMessage(threadId, 2), role: 'user' }, turn: null })
      }
      if (url.pathname.endsWith('/messages')) return Response.json({ messages: [] })
      if (url.pathname === '/api/v2/capabilities') return Response.json(capabilitiesJson())
      if (url.pathname === '/api/v2/model-capabilities') return Response.json({ providerVersion: null, models: {} })
      throw new Error('Unexpected fetch: ' + url.pathname)
    }))

    const replica = createWorkbenchReplica('http://127.0.0.1:8787', 'token', () => {})
    try {
      const wire = vi.mocked(startWsClient).mock.lastCall?.[0]
      if (!wire) throw new Error('expected ws client')
      wire.onStatus('connected')
      wire.onOpen()
      replica.openThread(threadId)
      const thread = replica.thread(threadId)!

      // Mutate metadataRevision while thread bootstrap is still in-flight!
      wire.onFrame({
        version: 2,
        kind: 'persistent',
        type: 'task.updated',
        task: {
          id: 'turn-race',
          sessionId: threadId,
          userMessageId: 'u1',
          source: 'worker',
          parentTurnId: null,
          dispatchKey: null,
          title: 'race',
          executionStatus: 'running',
          generation: 1,
          inputWatermarkSeq: 1,
          memoryRevision: 1,
          runEpoch: 'e1',
          hasPendingApproval: false,
          startedAtMs: 1,
          endedAtMs: null,
          reason: null,
        },
      })
      releaseThreadBoot!()

      await expect.poll(() => thread.snapshot().itemsLoaded).toBe(true)
      expect(thread.snapshot().itemsSupported).toBe(true)
      expect(thread.snapshot().items.map((item) => item.seq)).toEqual([1, 2])
      expect(thread.snapshot().itemsTotalCount).toBe(2)

      // WS push with a seq gap (seq=4 when syncedSeq=2) triggers isolated /items catchup
      wire.onFrame({
        version: 2,
        kind: 'persistent',
        type: 'task_thread.item_created',
        sessionId: threadId,
        item: makeItem(threadId, 4, 'blocker'),
      })
      await expect.poll(() => thread.snapshot().itemsSyncedSeq).toBe(4)
      expect(thread.snapshot().items.map((item) => item.seq)).toEqual([1, 2, 3, 4])
      expect(itemsRequests).toBeGreaterThanOrEqual(1)
      expect(mockReconnect).not.toHaveBeenCalled()

      // Local /items error on retry does NOT trigger WS reconnect
      failNextItems = true
      await thread.retryItems()
      expect(thread.snapshot().itemsError).not.toBeNull()
      expect(thread.snapshot().status).toBe('connected')
      expect(mockReconnect).not.toHaveBeenCalled()

      // Recovery via retryItems clears local error
      failNextItems = false
      await thread.retryItems()
      expect(thread.snapshot().itemsError).toBeNull()
      expect(thread.snapshot().items).toHaveLength(4)

      // Sending with quotedItemId forwards it cleanly
      await expect(thread.send({ text: '方向调整', quotedItemId: 'item-' + threadId + '-2' })).resolves.toBe(true)
      expect(postedBodies.at(-1)).toMatchObject({
        text: '方向调整',
        quotedItemId: 'item-' + threadId + '-2',
        interrupt: true,
      })
    } finally {
      replica.close()
    }
  })

  it('isolates malformed bootstrap threadItems into local itemsError without breaking chat or reconnecting WS', async () => {
    const threadId = '22222222-2222-4222-8222-222222222222'

    vi.stubGlobal('fetch', vi.fn((input: string) => {
      const url = new URL(input)
      if (url.pathname === '/api/primary/bootstrap') return Response.json(makeBootstrap('primary'))
      if (url.pathname === `/api/task-threads/${threadId}/bootstrap`) {
        return Response.json({
          ...makeBootstrap(threadId, [makeMessage(threadId, 1)], 8),
          taskThread: makeThread(threadId),
          threadItems: { broken: true },
        })
      }
      if (url.pathname.endsWith('/messages')) return Response.json({ messages: [] })
      if (url.pathname === '/api/v2/capabilities') return Response.json(capabilitiesJson())
      if (url.pathname === '/api/v2/model-capabilities') return Response.json({ providerVersion: null, models: {} })
      throw new Error('Unexpected fetch: ' + url.pathname)
    }))

    const replica = createWorkbenchReplica('http://127.0.0.1:8787', 'token', () => {})
    try {
      const wire = vi.mocked(startWsClient).mock.lastCall?.[0]
      if (!wire) throw new Error('expected ws client')
      wire.onStatus('connected')
      wire.onOpen()
      replica.openThread(threadId)
      const thread = replica.thread(threadId)!

      await expect.poll(() => thread.snapshot().status).toBe('connected')
      expect(thread.snapshot().messages).toHaveLength(1)
      expect(thread.snapshot().itemsError).not.toBeNull()
      expect(mockReconnect).not.toHaveBeenCalled()
    } finally {
      replica.close()
    }
  })

  it('retries failed loadOlderItems with before_seq without discarding loaded items and disables support on level 7 downgrade', async () => {
    const threadId = '33333333-3333-4333-8333-333333333333'
    let bootLevel = 8
    let failOlderOnce = true
    const requestedUrls: string[] = []

    vi.stubGlobal('fetch', vi.fn((input: string) => {
      const url = new URL(input)
      if (url.pathname === '/api/primary/bootstrap') return Response.json(makeBootstrap('primary'))
      if (url.pathname === `/api/task-threads/${threadId}/bootstrap`) {
        if (bootLevel === 7) {
          return Response.json({
            ...makeBootstrap(threadId, [makeMessage(threadId, 1)], 7),
            taskThread: makeThread(threadId),
          })
        }
        return Response.json({
          ...makeBootstrap(threadId, [makeMessage(threadId, 1)], 8),
          taskThread: makeThread(threadId),
          threadItems: {
            items: [makeItem(threadId, 3, 'progress'), makeItem(threadId, 4, 'decision')],
            syncedSeq: 4,
            oldestLoadedSeq: 3,
            totalCount: 4,
          },
        })
      }
      if (url.pathname === `/api/task-threads/${threadId}/items`) {
        requestedUrls.push(url.search)
        if (url.searchParams.get('before_seq') === '3') {
          if (failOlderOnce) {
            failOlderOnce = false
            return new Response('temp error', { status: 500 })
          }
          return Response.json({
            items: [makeItem(threadId, 1, 'progress'), makeItem(threadId, 2, 'blocker')],
            syncedSeq: 4,
            oldestLoadedSeq: 1,
            totalCount: 4,
          })
        }
        return Response.json({ items: [], syncedSeq: 4, oldestLoadedSeq: 1, totalCount: 4 })
      }
      if (url.pathname.endsWith('/messages')) return Response.json({ messages: [] })
      if (url.pathname === '/api/v2/capabilities') return Response.json(capabilitiesJson())
      if (url.pathname === '/api/v2/model-capabilities') return Response.json({ providerVersion: null, models: {} })
      throw new Error('Unexpected fetch: ' + url.pathname)
    }))

    const replica = createWorkbenchReplica('http://127.0.0.1:8787', 'token', () => {})
    try {
      const wire = vi.mocked(startWsClient).mock.lastCall?.[0]
      if (!wire) throw new Error('expected ws client')
      wire.onStatus('connected')
      wire.onOpen()
      replica.openThread(threadId)
      const thread = replica.thread(threadId)!

      await expect.poll(() => thread.snapshot().itemsLoaded).toBe(true)
      expect(thread.snapshot().items.map((item) => item.seq)).toEqual([3, 4])

      // loadOlderItems fails once
      await thread.loadOlderItems()
      expect(thread.snapshot().itemsError).not.toBeNull()
      expect(thread.snapshot().items.map((item) => item.seq)).toEqual([3, 4])

      // retryItems remembers the failed 'older' op and prepends seq 1..2 without losing 3..4
      await thread.retryItems()
      expect(thread.snapshot().itemsError).toBeNull()
      expect(thread.snapshot().items.map((item) => item.seq)).toEqual([1, 2, 3, 4])
      expect(thread.snapshot().itemsOldestLoadedSeq).toBe(1)
      expect(requestedUrls.every((search) => search.includes('before_seq=3'))).toBe(true)

      // Downgrade to level 7 flips itemsSupported to false cleanly
      bootLevel = 7
      wire.onStatus('reconnecting')
      wire.onStatus('connected')
      wire.onOpen()
      await expect.poll(() => thread.snapshot().itemsSupported).toBe(false)
      expect(thread.snapshot().itemsError).toBeNull()
      expect(mockReconnect).not.toHaveBeenCalled()
    } finally {
      replica.close()
    }
  })

  it('recovers failed forward catch-up after loadOlderItems and ignores stale 404 rejections across reconnect', async () => {
    const threadId = '44444444-4444-4444-8444-444444444444'
    let failFirstCatchup = true
    let rejectStaleOlder: ((reason?: unknown) => void) | undefined
    let holdOlderOnce = false

    vi.stubGlobal('fetch', vi.fn((input: string) => {
      const url = new URL(input)
      if (url.pathname === '/api/primary/bootstrap') return Response.json(makeBootstrap('primary'))
      if (url.pathname === `/api/task-threads/${threadId}/bootstrap`) {
        return Response.json({
          ...makeBootstrap(threadId, [makeMessage(threadId, 1)], 8),
          taskThread: makeThread(threadId),
          threadItems: {
            items: [makeItem(threadId, 3, 'progress'), makeItem(threadId, 4, 'decision')],
            syncedSeq: 4,
            oldestLoadedSeq: 3,
            totalCount: 4,
          },
        })
      }
      if (url.pathname === `/api/task-threads/${threadId}/items`) {
        if (url.searchParams.get('after_seq') === '4') {
          if (failFirstCatchup) {
            failFirstCatchup = false
            return new Response('temp catchup failure', { status: 500 })
          }
          return Response.json({
            items: [makeItem(threadId, 5, 'progress'), makeItem(threadId, 6, 'blocker')],
            syncedSeq: 6,
            oldestLoadedSeq: 5,
            totalCount: 6,
          })
        }
        if (url.searchParams.get('before_seq') === '3') {
          if (holdOlderOnce) {
            holdOlderOnce = false
            return new Promise<Response>((_resolve, reject) => { rejectStaleOlder = reject })
          }
          return Response.json({
            items: [makeItem(threadId, 1, 'progress'), makeItem(threadId, 2, 'decision')],
            syncedSeq: 4,
            oldestLoadedSeq: 1,
            totalCount: 6,
          })
        }
        return Response.json({ items: [], syncedSeq: 6, oldestLoadedSeq: 1, totalCount: 6 })
      }
      if (url.pathname.endsWith('/messages')) return Response.json({ messages: [] })
      if (url.pathname === '/api/v2/capabilities') return Response.json(capabilitiesJson())
      if (url.pathname === '/api/v2/model-capabilities') return Response.json({ providerVersion: null, models: {} })
      throw new Error('Unexpected fetch: ' + url.pathname)
    }))

    const replica = createWorkbenchReplica('http://127.0.0.1:8787', 'token', () => {})
    try {
      const wire = vi.mocked(startWsClient).mock.lastCall?.[0]
      if (!wire) throw new Error('expected ws client')
      wire.onStatus('connected')
      wire.onOpen()
      replica.openThread(threadId)
      const thread = replica.thread(threadId)!

      await expect.poll(() => thread.snapshot().itemsLoaded).toBe(true)
      expect(thread.snapshot().items.map((item) => item.seq)).toEqual([3, 4])

      // 1. WS delivers #6 (missing #5) -> first catch-up fails -> error shown
      wire.onFrame({
        version: 2,
        kind: 'persistent',
        type: 'task_thread.item_created',
        sessionId: threadId,
        item: makeItem(threadId, 6, 'blocker'),
      })
      await expect.poll(() => thread.snapshot().itemsError).not.toBeNull()

      // 2. User loads older items (#1..#2) instead of clicking Retry -> forward catch-up automatically recovers #5..#6!
      await thread.loadOlderItems()
      await expect.poll(() => thread.snapshot().itemsSyncedSeq).toBe(6)
      expect(thread.snapshot().items.map((item) => item.seq)).toEqual([1, 2, 3, 4, 5, 6])
      expect(thread.snapshot().itemsError).toBeNull()
      expect(mockReconnect).not.toHaveBeenCalled()
    } finally {
      replica.close()
    }

    // 3. Stale loadOlderItems 404 rejection after reconnect must NOT clobber newer Level 8 connection
    const threadId2 = '55555555-5555-4555-8555-555555555555'
    let resolveStale404: ((res: Response) => void) | undefined
    vi.stubGlobal('fetch', vi.fn((input: string) => {
      const url = new URL(input)
      if (url.pathname === '/api/primary/bootstrap') return Response.json(makeBootstrap('primary'))
      if (url.pathname === `/api/task-threads/${threadId2}/bootstrap`) {
        return Response.json({
          ...makeBootstrap(threadId2, [makeMessage(threadId2, 1)], 8),
          taskThread: makeThread(threadId2),
          threadItems: {
            items: [makeItem(threadId2, 3, 'progress'), makeItem(threadId2, 4, 'decision')],
            syncedSeq: 4,
            oldestLoadedSeq: 3,
            totalCount: 4,
          },
        })
      }
      if (url.pathname === `/api/task-threads/${threadId2}/items` && url.searchParams.get('before_seq') === '3') {
        return new Promise<Response>((resolve) => { resolveStale404 = resolve })
      }
      if (url.pathname === `/api/task-threads/${threadId2}/items`) {
        return Response.json({ items: [], syncedSeq: 4, oldestLoadedSeq: 3, totalCount: 4 })
      }
      if (url.pathname.endsWith('/messages')) return Response.json({ messages: [] })
      if (url.pathname === '/api/v2/capabilities') return Response.json(capabilitiesJson())
      if (url.pathname === '/api/v2/model-capabilities') return Response.json({ providerVersion: null, models: {} })
      throw new Error('Unexpected fetch: ' + url.pathname)
    }))

    const replica2 = createWorkbenchReplica('http://127.0.0.1:8787', 'token', () => {})
    try {
      const wire2 = vi.mocked(startWsClient).mock.lastCall?.[0]
      if (!wire2) throw new Error('expected ws client')
      wire2.onStatus('connected')
      wire2.onOpen()
      replica2.openThread(threadId2)
      const thread2 = replica2.thread(threadId2)!
      await expect.poll(() => thread2.snapshot().itemsLoaded).toBe(true)

      const staleOlder = thread2.loadOlderItems()
      await expect.poll(() => Boolean(resolveStale404)).toBe(true)

      // Reconnect advances generation & re-bootstraps Level 8
      wire2.onStatus('reconnecting')
      wire2.onStatus('connected')
      wire2.onOpen()
      await expect.poll(() => thread2.snapshot().status).toBe('connected')
      expect(thread2.snapshot().itemsSupported).toBe(true)
      expect(thread2.snapshot().itemsPaging).toBe(false)

      // Now stale 404 arrives from old generation -> ignored!
      resolveStale404!(new Response('not found', { status: 404 }))
      await staleOlder
      expect(thread2.snapshot().itemsSupported).toBe(true)
      expect(thread2.snapshot().itemsError).toBeNull()
      expect(rejectStaleOlder).toBeUndefined()
    } finally {
      replica2.close()
    }
  })
})
