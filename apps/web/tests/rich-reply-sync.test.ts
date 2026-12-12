import type { MessageCard, MessageCardState, MessageV2, PrimaryBootstrap, TaskThread } from '@hachimi/protocol'
import { describe, expect, it, vi } from 'vitest'
import { createWorkbenchReplica } from '../src/framework/sync/workbench-replica.ts'
import { startWsClient } from '../src/framework/sync/ws-client.ts'

vi.mock('../src/framework/sync/ws-client.ts', () => ({
  startWsClient: vi.fn(() => ({ reconnect: vi.fn(), syncAppState: vi.fn() })),
}))

const sampleCard: MessageCard = {
  id: 'card-sync-1',
  title: '确认部署',
  choice: {
    mode: 'single',
    options: [
      { id: 'yes', label: '立即部署' },
      { id: 'no', label: '暂缓' },
    ],
  },
}

const openCardState: MessageCardState = {
  cardId: 'card-sync-1',
  status: 'open',
  revision: 1,
  response: null,
  responseMessageId: null,
  updatedAtMs: 1000,
}

function makeMessage(sessionId: string, id: string): MessageV2 {
  return {
    id,
    sessionId,
    turnId: 'turn-1',
    seq: 1,
    localId: 'loc-' + id,
    role: 'assistant',
    text: '请选择',
    attachments: [],
    cards: [sampleCard],
    cardStates: [openCardState],
    createdAtMs: 1000,
  }
}

function makeBootstrap(sessionId: string, messages: MessageV2[]): PrimaryBootstrap {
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
    taskThreadsLevel: 7,
  }
}

function makeThread(sessionId: string): TaskThread {
  return {
    sessionId,
    anchorMessageId: 'anchor-' + sessionId,
    title: 'Subtask',
    status: 'idle',
    statusLabel: null,
    launchState: 'started',
    cwd: '/workspace',
    branchLabel: 'feat/rich-reply',
    latestPreview: null,
    version: 1,
    lastActiveAtMs: 1,
    updatedAtMs: 1,
    createdAtMs: 1,
    config: { routingMode: 'auto', model: null, thoughtLevel: null },
  }
}

describe('Rich reply level 7 sync & card updates', () => {
  it('requests taskThreadsV7 and patches cardStates from message.cards_updated across primary & task threads', async () => {
    const primaryMsg = makeMessage('primary', 'msg-primary-1')
    const threadMsg = makeMessage('thread-1', 'msg-thread-1')
    const bootstrapQueries: URLSearchParams[] = []

    vi.stubGlobal('fetch', vi.fn((input: string) => {
      const url = new URL(input)
      if (url.pathname === '/api/primary/bootstrap') {
        bootstrapQueries.push(url.searchParams)
        return Promise.resolve(Response.json(makeBootstrap('primary', [primaryMsg])))
      }
      if (url.pathname === '/api/task-threads/thread-1/bootstrap') {
        bootstrapQueries.push(url.searchParams)
        return Promise.resolve(Response.json({
          ...makeBootstrap('thread-1', [threadMsg]),
          taskThread: makeThread('thread-1'),
        }))
      }
      if (url.pathname.endsWith('/messages')) {
        return Promise.resolve(Response.json({ messages: [] }))
      }
      if (url.pathname === '/api/v2/capabilities') {
        return Promise.resolve(Response.json({
          desktopEnabled: false, desktopAutomationEnabled: false, attachmentsEnabled: true, voiceBrowserHint: true, physicalWorkerSlots: 2,
          modelConfig: null, thoughtLevelConfig: null, routerModelCoordinationEnabled: false, memoryEnabled: true,
          vaultStatus: 'unconfigured', protocolVersions: [1, 2],
        }))
      }
      if (url.pathname === '/api/v2/model-capabilities') {
        return Promise.resolve(Response.json({ providerVersion: null, models: {} }))
      }
      throw new Error('Unexpected fetch: ' + url.pathname)
    }))

    const replica = createWorkbenchReplica('http://127.0.0.1:8787', 'token', () => {})
    try {
      const wire = vi.mocked(startWsClient).mock.lastCall?.[0]
      if (!wire) throw new Error('ws options expected')
      wire.onStatus('connected')
      wire.onOpen()
      replica.openThread('thread-1')
      const threadReplica = replica.thread('thread-1')!

      await expect.poll(() => replica.snapshot().status).toBe('connected')
      await expect.poll(() => threadReplica.snapshot().status).toBe('connected')

      expect(bootstrapQueries.every((params) => params.get('taskThreadsV7') === '1')).toBe(true)

      const updatedPrimary: MessageCardState = {
        cardId: 'card-sync-1',
        status: 'submitted',
        revision: 2,
        response: { optionIds: ['yes'], summary: '立即部署' },
        responseMessageId: 'msg-resp-1',
        updatedAtMs: 2000,
      }
      wire.onFrame({
        version: 2,
        kind: 'persistent',
        type: 'message.cards_updated',
        sessionId: 'primary',
        messageId: 'msg-primary-1',
        cardStates: [updatedPrimary],
      })
      expect(replica.snapshot().messages[0]?.cardStates).toEqual([updatedPrimary])

      // Stale older revision must not regress state
      wire.onFrame({
        version: 2,
        kind: 'persistent',
        type: 'message.cards_updated',
        sessionId: 'primary',
        messageId: 'msg-primary-1',
        cardStates: [openCardState],
      })
      expect(replica.snapshot().messages[0]?.cardStates).toEqual([updatedPrimary])

      // Task thread replica receives its own message.cards_updated frame
      const updatedThread: MessageCardState = {
        cardId: 'card-sync-1',
        status: 'stale',
        revision: 2,
        response: null,
        responseMessageId: null,
        updatedAtMs: 2100,
      }
      wire.onFrame({
        version: 2,
        kind: 'persistent',
        type: 'message.cards_updated',
        sessionId: 'thread-1',
        messageId: 'msg-thread-1',
        cardStates: [updatedThread],
      })
      expect(threadReplica.snapshot().messages[0]?.cardStates).toEqual([updatedThread])
    } finally {
      replica.close()
      vi.unstubAllGlobals()
    }
  })

  it('syncs cardStates immediately on respondCard 200 and 409 conflict responses', async () => {
    const primaryMsg = makeMessage('primary', 'msg-card-200')
    const conflictMsg = { ...makeMessage('primary', 'msg-card-409'), seq: 2 }

    const submittedState: MessageCardState = {
      cardId: 'card-sync-1',
      status: 'submitted',
      revision: 2,
      response: { optionIds: ['yes'], summary: '立即部署' },
      responseMessageId: 'msg-user-1',
      updatedAtMs: 3000,
    }
    const conflictState: MessageCardState = {
      cardId: 'card-sync-1',
      status: 'submitted',
      revision: 2,
      response: { optionIds: ['no'], summary: '暂缓' },
      responseMessageId: 'msg-user-2',
      updatedAtMs: 3100,
    }

    vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => {
      const url = new URL(input)
      if (url.pathname === '/api/primary/bootstrap') {
        return Promise.resolve(Response.json(makeBootstrap('primary', [primaryMsg, conflictMsg])))
      }
      if (url.pathname === '/api/primary/messages') {
        return Promise.resolve(Response.json({ messages: [] }))
      }
      if (url.pathname === '/api/v2/capabilities') {
        return Promise.resolve(Response.json({
          desktopEnabled: false, desktopAutomationEnabled: false, attachmentsEnabled: true, voiceBrowserHint: true, physicalWorkerSlots: 2,
          modelConfig: null, thoughtLevelConfig: null, routerModelCoordinationEnabled: false, memoryEnabled: true,
          vaultStatus: 'unconfigured', protocolVersions: [1, 2],
        }))
      }
      if (url.pathname === '/api/v2/model-capabilities') {
        return Promise.resolve(Response.json({ providerVersion: null, models: {} }))
      }
      if (url.pathname === '/api/cards/respond' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { messageId: string }
        if (body.messageId === 'msg-card-200') {
          return Promise.resolve(Response.json({
            cardState: submittedState,
            targetSessionId: 'primary',
            message: null,
            turn: null,
          }))
        }
        return Promise.resolve(Response.json(
          { error: 'card_conflict', cardState: conflictState },
          { status: 409 },
        ))
      }
      throw new Error('Unexpected fetch: ' + url.pathname)
    }))

    const replica = createWorkbenchReplica('http://127.0.0.1:8787', 'token', () => {})
    try {
      const wire = vi.mocked(startWsClient).mock.lastCall?.[0]
      if (!wire) throw new Error('ws options expected')
      wire.onStatus('connected')
      wire.onOpen()
      await expect.poll(() => replica.snapshot().status).toBe('connected')

      const okRes = await replica.respondCard({
        messageId: 'msg-card-200',
        cardId: 'card-sync-1',
        clientRequestId: 'req-1',
        expectedRevision: 1,
        optionIds: ['yes'],
      })
      expect(okRes).toEqual({
        ok: true,
        response: { cardState: submittedState, targetSessionId: 'primary', message: null, turn: null },
      })
      expect(replica.snapshot().messages[0]?.cardStates).toEqual([submittedState])

      const conflictRes = await replica.respondCard({
        messageId: 'msg-card-409',
        cardId: 'card-sync-1',
        clientRequestId: 'req-2',
        expectedRevision: 1,
        optionIds: ['yes'],
      })
      expect(conflictRes).toEqual({
        ok: false,
        conflict: true,
        code: 'card_conflict',
        cardState: conflictState,
      })
      expect(replica.snapshot().messages[1]?.cardStates).toEqual([conflictState])
    } finally {
      replica.close()
      vi.unstubAllGlobals()
    }
  })
})
