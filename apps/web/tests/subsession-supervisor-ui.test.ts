// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { MessageV2, PrimaryBootstrap } from '@hachimi/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LANGUAGE_STORAGE_KEY, syncI18nFromEnvironment } from '../src/framework/i18n/index.ts'
import { mergeThreadCheckin } from '../src/framework/sync/session-replica.ts'
import { conversationActions } from '../src/framework/sync/use-conversation.ts'
import { createWorkbenchReplica } from '../src/framework/sync/workbench-replica.ts'
import { TaskThreadCheckinCard } from '../src/product/TaskThreadCheckinCard.tsx'
import { ThreadMessage } from '../src/product/ThreadMessage.tsx'

beforeEach(() => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, 'zh-CN')
  syncI18nFromEnvironment()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.removeItem(LANGUAGE_STORAGE_KEY)
  syncI18nFromEnvironment()
  document.body.innerHTML = ''
})

function bootstrap(id: string, items: MessageV2[] = [], taskThreadsLevel?: number): PrimaryBootstrap {
  return {
    session: { id, title: id, createdAtMs: 1, updatedAtMs: 1 },
    tailMessages: items,
    oldestLoadedSeq: items[0]?.seq ?? 0,
    syncedSeq: items.at(-1)?.seq ?? 0,
    pendingReceipts: [],
    pendingPermissions: [],
    activeTasks: [],
    activeTasksTotal: 0,
    memoryRevision: 1,
    config: { routingMode: 'auto', model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null, providerVersion: null },
    ...(taskThreadsLevel !== undefined && { taskThreadsLevel }),
  }
}

describe('subsession supervisor web UI and replica sync', () => {
  it('renders TaskThreadCheckinCard categories and resolved states and opens the subsession on click', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const openSpy = vi.spyOn(conversationActions, 'openThread').mockImplementation(() => null)
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)

    const cases: Array<{
      category: NonNullable<MessageV2['threadCheckin']>['category']
      categoryLabel: string
      resolvedAtMs: number | null
      resolvedReason: NonNullable<MessageV2['threadCheckin']>['resolvedReason']
      statusLabel: string
    }> = [
      { category: 'blocker', categoryLabel: '阻塞需处理', resolvedAtMs: null, resolvedReason: null, statusLabel: '待处理' },
      { category: 'decision', categoryLabel: '待你拍板', resolvedAtMs: 100, resolvedReason: 'viewed', statusLabel: '已查看' },
      { category: 'question', categoryLabel: '待你回答', resolvedAtMs: 200, resolvedReason: 'cancelled', statusLabel: '已取消' },
      { category: 'milestone', categoryLabel: '阶段成果待验收', resolvedAtMs: 300, resolvedReason: 'replied', statusLabel: '已处理' },
    ]

    try {
      for (const item of cases) {
        await act(() => root.render(createElement(TaskThreadCheckinCard, {
          checkin: {
            threadSessionId: 'thread-abc',
            threadTitle: '构建修复',
            category: item.category,
            summary: '请查看当前进度',
            repoName: 'demo-repo',
            branchLabel: 'feat/sup',
            resolvedAtMs: item.resolvedAtMs,
            resolvedReason: item.resolvedReason,
          },
        })))
        expect(host.textContent).toContain('构建修复')
        expect(host.textContent).toContain(item.categoryLabel)
        expect(host.textContent).toContain(item.statusLabel)
        expect(host.textContent).toContain('demo-repo')
        expect(host.textContent).toContain('feat/sup')
        expect(host.textContent).toContain('请查看当前进度')
        const card = host.querySelector('.thread-checkin-card')!
        expect(card.getAttribute('data-category')).toBe(item.category)
        expect(card.getAttribute('data-resolved')).toBe(item.resolvedAtMs ? 'true' : 'false')
      }

      const btn = host.querySelector<HTMLButtonElement>('button.thread-anchor-button')!
      await act(() => btn.click())
      expect(openSpy).toHaveBeenCalledWith('thread-abc')
    } finally {
      await act(() => root.unmount())
      host.remove()
    }
  })

  it('renders checkin cards and delegated auto-reply bubbles in ThreadMessage', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const noop = () => undefined

    const checkinMsg: MessageV2 = {
      id: 'm-checkin',
      sessionId: 'primary-1',
      turnId: null,
      seq: 1,
      localId: null,
      createdAtMs: 100,
      role: 'system',
      kind: 'system_notice',
      text: '「构建修复」阶段成果待验收：测试已通过',
      attachments: [],
      threadCheckin: {
        threadSessionId: 'thread-1',
        threadTitle: '构建修复',
        category: 'milestone',
        summary: '测试已通过',
        repoName: 'demo-repo',
        branchLabel: null,
        resolvedAtMs: null,
        resolvedReason: null,
      },
    }

    const autoReplyMsg: MessageV2 = {
      id: 'm-ar',
      sessionId: 'thread-1',
      turnId: 'turn-2',
      seq: 2,
      localId: null,
      createdAtMs: 200,
      role: 'system',
      text: '/compact 这是一段普通代回内容，已按用户偏好使用 pnpm',
      attachments: [],
      autoReply: {
        sourceTurnId: 'turn-1',
        reason: '依据记忆偏好包管理器使用 pnpm',
      },
    }

    try {
      await act(() => root.render(createElement(ThreadMessage, {
        message: checkinMsg,
        version: 1,
        speaking: false,
        onReply: noop,
      })))
      expect(host.querySelector('.thread-checkin-card')).not.toBeNull()
      expect(host.textContent).toContain('阶段成果待验收')

      await act(() => root.render(createElement(ThreadMessage, {
        message: autoReplyMsg,
        version: 1,
        speaking: false,
        onReply: noop,
      })))
      const article = host.querySelector('article.thread-message')!
      expect(article.getAttribute('data-variant')).toBe('auto-reply')
      expect(host.textContent).toContain('主助理已代回')
      expect(host.textContent).toContain('依据记忆偏好包管理器使用 pnpm')
      expect(host.textContent).toContain('已按用户偏好使用 pnpm')

      const openSpy = vi.spyOn(conversationActions, 'openThread').mockImplementation(() => null)
      const assistantCheckinMsg: MessageV2 = {
        id: 'm-assistant-checkin',
        sessionId: 'primary-1',
        turnId: null,
        seq: 3,
        localId: null,
        createdAtMs: 300,
        role: 'assistant',
        text: '子会话需要你确认是否继续部署。',
        attachments: [],
        threadCheckin: {
          threadSessionId: 'thread-99',
          threadTitle: '部署检查',
          category: 'decision',
          summary: '确认是否继续部署',
          repoName: null,
          branchLabel: null,
          resolvedAtMs: null,
          resolvedReason: null,
        },
      }
      await act(() => root.render(createElement(ThreadMessage, {
        message: assistantCheckinMsg,
        version: 1,
        speaking: false,
        onReply: noop,
      })))
      expect(host.querySelector('.thread-checkin-card')).toBeNull()
      const checkinArticle = host.querySelector('article.thread-message')!
      expect(checkinArticle.getAttribute('data-variant')).toBe('assistant')
      const sourceBtn = host.querySelector<HTMLButtonElement>('button.thread-checkin-source')!
      expect(sourceBtn).not.toBeNull()
      expect(sourceBtn.textContent).toContain('部署检查')
      await act(() => sourceBtn.click())
      expect(openSpy).toHaveBeenCalledWith('thread-99')
    } finally {
      await act(() => root.unmount())
      host.remove()
    }
  })

  it('merges task_thread.checkin_resolved in workbench-replica and gates app.state activeSessionId on taskThreadsLevel >= 4', async () => {
    const sentFrames: Array<Record<string, unknown>> = []
    const sockets: FakeSocket[] = []

    class FakeSocket {
      static readonly OPEN = 1
      readonly url: string
      readyState = 1
      onopen: (() => void) | null = null
      onmessage: ((event: MessageEvent<string>) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((event: CloseEvent) => void) | null = null
      constructor(url: string) {
        this.url = url
        sockets.push(this)
        queueMicrotask(() => this.onopen?.())
      }
      send(data: string) {
        sentFrames.push(JSON.parse(data) as Record<string, unknown>)
      }
      close() {
        this.readyState = 3
      }
    }

    vi.stubGlobal('WebSocket', FakeSocket)
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })

    let serverLevel = 3
    const checkinMsg: MessageV2 = {
      id: 'checkin-1',
      sessionId: 'primary-1',
      turnId: null,
      seq: 1,
      localId: null,
      createdAtMs: 100,
      role: 'system',
      kind: 'system_notice',
      text: 'fallback',
      attachments: [],
      threadCheckin: {
        threadSessionId: 'thread-1',
        threadTitle: '构建修复',
        category: 'decision',
        summary: '选 REST 还是 GraphQL',
        repoName: 'demo-repo',
        branchLabel: 'main',
        resolvedAtMs: null,
        resolvedReason: null,
      },
    }

    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input)
      if (url.pathname === '/api/ws-ticket') return Response.json({ ticket: 'ws-tok', expiresAtMs: Date.now() + 60_000 })
      if (url.pathname === '/api/v2/capabilities') {
        return Response.json({
          desktopEnabled: false, desktopAutomationEnabled: false, attachmentsEnabled: true, voiceBrowserHint: true,
          physicalWorkerSlots: 2, modelConfig: null, thoughtLevelConfig: null, routerModelCoordinationEnabled: false,
          memoryEnabled: true, vaultStatus: 'unconfigured', protocolVersions: [1, 2],
        })
      }
      if (url.pathname === '/api/v2/model-capabilities') return Response.json({ providerVersion: '1.0.0', models: {} })
      if (url.pathname === '/api/primary/bootstrap') return Response.json(bootstrap('primary-1', [checkinMsg], serverLevel))
      if (url.pathname === '/api/task-threads/thread-1/bootstrap') {
        return Response.json({
          ...bootstrap('thread-1', [], serverLevel),
          taskThread: {
            sessionId: 'thread-1', anchorMessageId: 'a-1', title: '构建修复', cwd: '/repo', branchLabel: 'main',
            status: 'idle', statusLabel: null, launchState: 'started', config: { routingMode: 'auto', model: null, thoughtLevel: null },
            lastActiveAtMs: 1, version: 1, latestPreview: null, createdAtMs: 1, updatedAtMs: 1,
          },
        })
      }
      return Response.json({ messages: [] })
    }))

    // 1. Level 3 server -> app.state must NOT carry activeSessionId
    const replicaV3 = createWorkbenchReplica('http://127.0.0.1:8787', 'tok', () => {})
    try {
      await expect.poll(() => replicaV3.snapshot().status).toBe('connected')
      replicaV3.setActiveSessionId('thread-1')
      const appStatesV3 = sentFrames.filter((f) => f.type === 'app.state')
      expect(appStatesV3.length).toBeGreaterThan(0)
      for (const frame of appStatesV3) {
        expect('activeSessionId' in frame).toBe(false)
      }
    } finally {
      replicaV3.close()
    }

    // 2. Level 4 server -> sends activeSessionId, merges task_thread.checkin_resolved, and tracks autoReply stream on child
    sentFrames.length = 0
    serverLevel = 4
    const replicaV4 = createWorkbenchReplica('http://127.0.0.1:8787', 'tok', () => {})
    try {
      await expect.poll(() => replicaV4.snapshot().status).toBe('connected')
      await expect.poll(() => sentFrames.some((f) => f.type === 'app.state' && f.activeSessionId === 'primary-1')).toBe(true)

      replicaV4.setActiveSessionId('thread-1')
      expect(sentFrames.at(-1)).toMatchObject({ type: 'app.state', state: 'active', activeSessionId: 'thread-1' })

      const socket = sockets.at(-1)!
      socket.onmessage?.(new MessageEvent('message', {
        data: JSON.stringify({
          version: 2,
          kind: 'persistent',
          type: 'task_thread.checkin_resolved',
          primarySessionId: 'primary-1',
          threadSessionId: 'thread-1',
          messageIds: ['checkin-1'],
          resolvedAtMs: 999,
          resolvedReason: 'viewed',
        }),
      }))

      await expect.poll(() => replicaV4.snapshot().messages[0]?.threadCheckin?.resolvedReason).toBe('viewed')
      expect(replicaV4.snapshot().messages[0]?.threadCheckin?.resolvedAtMs).toBe(999)

      // Child thread autoReply starting with /compact must expectTurn and NOT be treated as a compact turn
      replicaV4.openThread('thread-1')
      await expect.poll(() => replicaV4.thread('thread-1')?.snapshot().status).toBe('connected')
      socket.onmessage?.(new MessageEvent('message', {
        data: JSON.stringify({
          version: 2,
          kind: 'persistent',
          type: 'message.created',
          message: {
            id: 'ar-1',
            sessionId: 'thread-1',
            turnId: 'turn-ar-1',
            seq: 1,
            localId: null,
            createdAtMs: 1000,
            role: 'system',
            text: '/compact 保留上下文继续修复',
            attachments: [],
            autoReply: { sourceTurnId: 'turn-0', reason: '依据用户偏好' },
          },
        }),
      }))
      await expect.poll(() => replicaV4.thread('thread-1')?.snapshot().activeTurnStreams.map((s) => s.turnId)).toEqual(['turn-ar-1'])
      socket.onmessage?.(new MessageEvent('message', {
        data: JSON.stringify({
          version: 2,
          kind: 'persistent',
          type: 'task.updated',
          task: {
            id: 'turn-ar-1', sessionId: 'thread-1', userMessageId: 'ar-1', parentTurnId: null, dispatchKey: null,
            source: 'worker', title: '构建修复', executionStatus: 'running', generation: 1, inputWatermarkSeq: 1,
            memoryRevision: 1, runEpoch: 'ep-1', hasPendingApproval: false, startedAtMs: 1000, endedAtMs: null, reason: null,
          },
        }),
      }))
      expect(replicaV4.thread('thread-1')?.snapshot().activeNonCompactTask?.id).toBe('turn-ar-1')
    } finally {
      replicaV4.close()
    }
  })

  it('tracks replyPreviews.afterSeq across streaming chunks and newer messages at taskThreadsLevel 5', async () => {
    class FakeSocket {
      static readonly OPEN = 1
      readonly url: string
      readyState = 1
      onopen: (() => void) | null = null
      onmessage: ((event: MessageEvent<string>) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((event: CloseEvent) => void) | null = null
      constructor(url: string) {
        this.url = url
        sockets.push(this)
        queueMicrotask(() => this.onopen?.())
      }
      send(data: string) {
        sentFrames.push(JSON.parse(data) as Record<string, unknown>)
      }
      close() {
        this.readyState = 3
      }
    }

    const sentFrames: Array<Record<string, unknown>> = []
    const sockets: FakeSocket[] = []
    vi.stubGlobal('WebSocket', FakeSocket)
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })

    const initialMessages: MessageV2[] = [
      { id: 'u-1', sessionId: 'primary-1', turnId: 'turn-1', seq: 1, localId: null, createdAtMs: 100, role: 'user', text: '帮我查一下', attachments: [] },
      { id: 'r-0', sessionId: 'primary-1', turnId: 'turn-0', seq: 2, localId: null, createdAtMs: 110, role: 'assistant', kind: 'receipt', text: '收到', attachments: [] },
    ]
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input)
      if (url.pathname === '/api/ws-ticket') return Response.json({ ticket: 'ws-tok', expiresAtMs: Date.now() + 60_000 })
      if (url.pathname === '/api/v2/capabilities') {
        return Response.json({
          desktopEnabled: false, desktopAutomationEnabled: false, attachmentsEnabled: true, voiceBrowserHint: true,
          physicalWorkerSlots: 2, modelConfig: null, thoughtLevelConfig: null, routerModelCoordinationEnabled: false,
          memoryEnabled: true, vaultStatus: 'unconfigured', protocolVersions: [1, 2],
        })
      }
      if (url.pathname === '/api/v2/model-capabilities') return Response.json({ providerVersion: '1.0.0', models: {} })
      if (url.pathname === '/api/primary/bootstrap') {
        return Response.json({
          ...bootstrap('primary-1', initialMessages, 5),
          activeTasks: [{
            id: 'turn-1', sessionId: 'primary-1', userMessageId: 'u-1', parentTurnId: null, dispatchKey: null,
            source: 'router', title: '查询', executionStatus: 'running', generation: 1, inputWatermarkSeq: 1,
            memoryRevision: 1, runEpoch: 'ep-1', hasPendingApproval: false, startedAtMs: 100, endedAtMs: null, reason: null,
          }],
          activeTasksTotal: 1,
        })
      }
      return Response.json({ messages: [] })
    }))

    const replica = createWorkbenchReplica('http://127.0.0.1:8787', 'tok', () => {})
    try {
      await expect.poll(() => replica.snapshot().status).toBe('connected')
      await expect.poll(() => sentFrames.some((f) => f.type === 'app.state' && f.activeSessionId === 'primary-1')).toBe(true)

      const socket = sockets.at(-1)!
      socket.onmessage?.(new MessageEvent('message', {
        data: JSON.stringify({
          version: 2, kind: 'ephemeral', type: 'reply.preview',
          sessionId: 'primary-1', turnId: 'turn-1', generation: 1, text: '第一段',
        }),
      }))
      expect(replica.snapshot().replyPreviews['turn-1']).toMatchObject({ generation: 1, text: '第一段', afterSeq: 2 })

      // A newer message arrives while streaming continues
      socket.onmessage?.(new MessageEvent('message', {
        data: JSON.stringify({
          version: 2, kind: 'persistent', type: 'message.created',
          message: {
            id: 'checkin-late', sessionId: 'primary-1', turnId: null, seq: 3, localId: null,
            createdAtMs: 200, role: 'assistant', text: '子会话新通知', attachments: [],
          },
        }),
      }))
      socket.onmessage?.(new MessageEvent('message', {
        data: JSON.stringify({
          version: 2, kind: 'ephemeral', type: 'reply.preview',
          sessionId: 'primary-1', turnId: 'turn-1', generation: 1, text: '第一段第二段',
        }),
      }))
      // Existing (turnId, generation) preserves afterSeq = 2
      expect(replica.snapshot().replyPreviews['turn-1']).toMatchObject({ generation: 1, text: '第一段第二段', afterSeq: 2 })
    } finally {
      replica.close()
    }
  })

  it('reconciles resident pending/viewed threadCheckin cards inside and outside bootstrap tail on reconnect', async () => {
    class FakeSocket {
      static readonly OPEN = 1
      readonly url: string
      readyState = 1
      onopen: (() => void) | null = null
      onmessage: ((event: MessageEvent<string>) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((event: CloseEvent) => void) | null = null
      constructor(url: string) {
        this.url = url
        sockets.push(this)
        queueMicrotask(() => this.onopen?.())
      }
      send() {}
      close() {
        this.readyState = 3
      }
    }

    const sockets: FakeSocket[] = []
    vi.stubGlobal('WebSocket', FakeSocket)
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })

    const olderCheckin: MessageV2 = {
      id: 'checkin-older',
      sessionId: 'primary-1',
      turnId: null,
      seq: 1,
      localId: null,
      createdAtMs: 100,
      role: 'system',
      kind: 'system_notice',
      text: '子会话等待操作确认',
      attachments: [],
      threadCheckin: {
        threadSessionId: 'thread-older',
        threadTitle: '旧阻塞',
        category: 'blocker',
        summary: '需要操作确认：运行脚本',
        repoName: 'demo-repo',
        branchLabel: 'main',
        resolvedAtMs: null,
        resolvedReason: null,
      },
    }
    const tailFiller: MessageV2 = {
      id: 'm-tail-1',
      sessionId: 'primary-1',
      turnId: 'turn-tail',
      seq: 2,
      localId: null,
      createdAtMs: 150,
      role: 'assistant',
      text: '中间消息',
      attachments: [],
    }
    const tailCheckin: MessageV2 = {
      id: 'checkin-tail',
      sessionId: 'primary-1',
      turnId: null,
      seq: 3,
      localId: null,
      createdAtMs: 200,
      role: 'system',
      kind: 'system_notice',
      text: '子会话等待操作确认',
      attachments: [],
      threadCheckin: {
        threadSessionId: 'thread-tail',
        threadTitle: '新阻塞',
        category: 'blocker',
        summary: '需要操作确认：修改文件',
        repoName: 'demo-repo',
        branchLabel: 'main',
        resolvedAtMs: 210,
        resolvedReason: 'viewed',
      },
    }

    let reconnectPhase = false
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input)
      if (url.pathname === '/api/ws-ticket') return Response.json({ ticket: 'ws-tok', expiresAtMs: Date.now() + 60_000 })
      if (url.pathname === '/api/v2/capabilities') {
        return Response.json({
          desktopEnabled: false, desktopAutomationEnabled: false, attachmentsEnabled: true, voiceBrowserHint: true,
          physicalWorkerSlots: 2, modelConfig: null, thoughtLevelConfig: null, routerModelCoordinationEnabled: false,
          memoryEnabled: true, vaultStatus: 'unconfigured', protocolVersions: [1, 2],
        })
      }
      if (url.pathname === '/api/v2/model-capabilities') return Response.json({ providerVersion: '1.0.0', models: {} })
      if (url.pathname === '/api/primary/bootstrap') {
        const tailItems = reconnectPhase
          ? [
              tailFiller,
              {
                ...tailCheckin,
                threadCheckin: { ...tailCheckin.threadCheckin!, resolvedAtMs: 500, resolvedReason: 'replied' as const },
              },
            ]
          : [tailFiller, tailCheckin]
        return Response.json({
          ...bootstrap('primary-1', tailItems, 5),
          oldestLoadedSeq: 2,
          syncedSeq: 3,
        })
      }
      if (url.pathname === '/api/primary/messages') {
        const beforeSeq = url.searchParams.get('before_seq')
        const afterSeq = url.searchParams.get('after_seq')
        if (beforeSeq === '2') {
          return Response.json({ messages: [olderCheckin] })
        }
        if (afterSeq === '0') {
          return Response.json({
            messages: [
              reconnectPhase
                ? {
                    ...olderCheckin,
                    threadCheckin: { ...olderCheckin.threadCheckin!, resolvedAtMs: 450, resolvedReason: 'cancelled' as const },
                  }
                : olderCheckin,
            ],
          })
        }
      }
      return Response.json({ messages: [] })
    }))

    const replica = createWorkbenchReplica('http://127.0.0.1:8787', 'tok', () => {})
    try {
      await expect.poll(() => replica.snapshot().status).toBe('connected')
      // Load older checkin outside bootstrap tail via browse(false)
      await replica.browse(false)
      expect(replica.snapshot().messages.map((m) => m.id)).toEqual(['checkin-older', 'm-tail-1', 'checkin-tail'])
      expect(replica.snapshot().messages[0]?.threadCheckin?.resolvedReason).toBeNull()
      expect(replica.snapshot().messages[2]?.threadCheckin?.resolvedReason).toBe('viewed')

      // Simulate disconnect + server resolution while offline + reconnect
      reconnectPhase = true
      sockets.at(-1)!.onclose?.(new CloseEvent('close'))
      await expect.poll(() => sockets.length).toBeGreaterThan(1)

      await expect.poll(() => replica.snapshot().messages.find((m) => m.id === 'checkin-tail')?.threadCheckin?.resolvedReason).toBe('replied')
      expect(replica.snapshot().messages.find((m) => m.id === 'checkin-tail')?.threadCheckin?.resolvedAtMs).toBe(500)

      await expect.poll(() => replica.snapshot().messages.find((m) => m.id === 'checkin-older')?.threadCheckin?.resolvedReason).toBe('cancelled')
      expect(replica.snapshot().messages.find((m) => m.id === 'checkin-older')?.threadCheckin?.resolvedAtMs).toBe(450)
    } finally {
      replica.close()
    }
  })

  it('prevents late viewed frames and stale in-flight bootstrap/pages from regressing terminal check-ins', async () => {
    const pending = {
      threadSessionId: 'thread-1',
      threadTitle: '构建修复',
      category: 'blocker' as const,
      summary: '需要操作确认：执行命令',
      repoName: 'demo-repo',
      branchLabel: 'main',
      resolvedAtMs: null,
      resolvedReason: null,
    }
    const viewed = { ...pending, resolvedAtMs: 200, resolvedReason: 'viewed' as const }
    const replied = { ...pending, resolvedAtMs: 300, resolvedReason: 'replied' as const }
    const cancelled = { ...pending, resolvedAtMs: 350, resolvedReason: 'cancelled' as const }

    expect(mergeThreadCheckin(viewed, pending)).toEqual(viewed)
    expect(mergeThreadCheckin(replied, pending)).toEqual(replied)
    expect(mergeThreadCheckin(replied, viewed)).toEqual(replied)
    expect(mergeThreadCheckin(cancelled, viewed)).toEqual(cancelled)
    expect(mergeThreadCheckin(pending, viewed)).toEqual(viewed)
    expect(mergeThreadCheckin(viewed, replied)).toEqual(replied)

    class FakeSocket {
      static readonly OPEN = 1
      readonly url: string
      readyState = 1
      onopen: (() => void) | null = null
      onmessage: ((event: MessageEvent<string>) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((event: CloseEvent) => void) | null = null
      constructor(url: string) {
        this.url = url
        sockets.push(this)
        queueMicrotask(() => this.onopen?.())
      }
      send() {}
      close() {
        this.readyState = 3
      }
    }

    const sockets: FakeSocket[] = []
    vi.stubGlobal('WebSocket', FakeSocket)
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })

    const baseCheckinMsg: MessageV2 = {
      id: 'checkin-race',
      sessionId: 'primary-1',
      turnId: null,
      seq: 1,
      localId: null,
      createdAtMs: 100,
      role: 'system',
      kind: 'system_notice',
      text: '子会话等待操作确认',
      attachments: [],
      threadCheckin: pending,
    }

    let bootstrapCalls = 0
    const staleReconnectBootstrap = Promise.withResolvers<Response>()

    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input)
      if (url.pathname === '/api/ws-ticket') return Response.json({ ticket: 'ws-tok', expiresAtMs: Date.now() + 60_000 })
      if (url.pathname === '/api/v2/capabilities') {
        return Response.json({
          desktopEnabled: false, desktopAutomationEnabled: false, attachmentsEnabled: true, voiceBrowserHint: true,
          physicalWorkerSlots: 2, modelConfig: null, thoughtLevelConfig: null, routerModelCoordinationEnabled: false,
          memoryEnabled: true, vaultStatus: 'unconfigured', protocolVersions: [1, 2],
        })
      }
      if (url.pathname === '/api/v2/model-capabilities') return Response.json({ providerVersion: '1.0.0', models: {} })
      if (url.pathname === '/api/primary/bootstrap') {
        bootstrapCalls++
        if (bootstrapCalls === 1) return Response.json(bootstrap('primary-1', [baseCheckinMsg], 5))
        return staleReconnectBootstrap.promise
      }
      return Response.json({ messages: [] })
    }))

    const replica = createWorkbenchReplica('http://127.0.0.1:8787', 'tok', () => {})
    try {
      await expect.poll(() => replica.snapshot().status).toBe('connected')

      // Reconnect while an older bootstrap response (pending) is in flight,
      // and WS delivers 'replied' followed by an out-of-order late 'viewed' frame.
      sockets.at(-1)!.onclose?.(new CloseEvent('close'))
      await expect.poll(() => sockets.length).toBeGreaterThan(1)
      await expect.poll(() => bootstrapCalls).toBe(2)

      const socket = sockets.at(-1)!
      socket.onmessage?.(new MessageEvent('message', {
        data: JSON.stringify({
          version: 2, kind: 'persistent', type: 'task_thread.checkin_resolved',
          primarySessionId: 'primary-1', threadSessionId: 'thread-1',
          messageIds: ['checkin-race'], resolvedAtMs: 500, resolvedReason: 'replied',
        }),
      }))
      await expect.poll(() => replica.snapshot().messages[0]?.threadCheckin?.resolvedReason).toBe('replied')

      // Late 'viewed' WS frame must NOT regress 'replied'
      socket.onmessage?.(new MessageEvent('message', {
        data: JSON.stringify({
          version: 2, kind: 'persistent', type: 'task_thread.checkin_resolved',
          primarySessionId: 'primary-1', threadSessionId: 'thread-1',
          messageIds: ['checkin-race'], resolvedAtMs: 400, resolvedReason: 'viewed',
        }),
      }))
      // Stale in-flight bootstrap resolving with pending state must NOT regress 'replied'
      staleReconnectBootstrap.resolve(Response.json(bootstrap('primary-1', [baseCheckinMsg], 5)))

      await expect.poll(() => replica.snapshot().status).toBe('connected')
      expect(replica.snapshot().messages[0]?.threadCheckin).toMatchObject({
        resolvedAtMs: 500,
        resolvedReason: 'replied',
      })
    } finally {
      replica.close()
    }
  })

  it('reconciles check-ins even when a mid-reconnect config update skips applyBootstrap and a new message shifts the tail', async () => {
    const sockets: MockSocket[] = []
    class MockSocket {
      static readonly OPEN = 1
      readyState = MockSocket.OPEN
      onopen?: () => void
      onmessage?: (event: MessageEvent<unknown>) => void
      onerror?: () => void
      onclose?: (event: CloseEvent) => void
      constructor(_url: string) {
        sockets.push(this)
        queueMicrotask(() => this.onopen?.())
      }
      send(_data: string) {}
      close() { this.readyState = 3 }
    }
    vi.stubGlobal('WebSocket', MockSocket)

    const pending: NonNullable<MessageV2['threadCheckin']> = {
      threadSessionId: 'thread-1',
      threadTitle: '构建修复',
      category: 'blocker',
      summary: '需要操作确认：执行命令',
      repoName: 'demo-repo',
      branchLabel: 'main',
      resolvedAtMs: null,
      resolvedReason: null,
    }
    const pendingMsg: MessageV2 = {
      id: 'checkin-skip', sessionId: 'primary-1', turnId: null, seq: 1, localId: null,
      createdAtMs: 100, role: 'system', kind: 'system_notice', text: '等待确认', attachments: [], threadCheckin: pending,
    }
    const resolvedMsg: MessageV2 = {
      ...pendingMsg, threadCheckin: { ...pending, resolvedAtMs: 300, resolvedReason: 'replied' },
    }
    const newerMsg: MessageV2 = {
      id: 'newer-2', sessionId: 'primary-1', turnId: null, seq: 2, localId: null,
      createdAtMs: 400, role: 'assistant', text: '新消息把旧卡片顶出尾页', attachments: [],
    }

    let bootstrapCalls = 0
    const skippedReconnectBootstrap = Promise.withResolvers<Response>()

    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input)
      if (url.pathname === '/api/ws-ticket') return Response.json({ ticket: 'ws-tok', expiresAtMs: Date.now() + 60_000 })
      if (url.pathname === '/api/v2/capabilities') {
        return Response.json({
          desktopEnabled: false, desktopAutomationEnabled: false, attachmentsEnabled: true, voiceBrowserHint: true,
          physicalWorkerSlots: 2, modelConfig: null, thoughtLevelConfig: null, routerModelCoordinationEnabled: false,
          memoryEnabled: true, vaultStatus: 'unconfigured', protocolVersions: [1, 2],
        })
      }
      if (url.pathname === '/api/v2/model-capabilities') return Response.json({ providerVersion: '1.0.0', models: {} })
      if (url.pathname === '/api/primary/bootstrap') {
        bootstrapCalls++
        if (bootstrapCalls === 1) return Response.json(bootstrap('primary-1', [pendingMsg], 5))
        if (bootstrapCalls === 2) return skippedReconnectBootstrap.promise
        // 3rd bootstrap (retry after config.updated) no longer includes checkin-skip in tail
        return Response.json(bootstrap('primary-1', [newerMsg], 5))
      }
      return Response.json({ messages: [newerMsg] })
    }))

    const replica = createWorkbenchReplica('http://127.0.0.1:8787', 'tok', () => {})
    try {
      await expect.poll(() => replica.snapshot().status).toBe('connected')
      expect(replica.snapshot().messages[0]?.threadCheckin?.resolvedAtMs).toBeNull()

      sockets.at(-1)!.onclose?.(new CloseEvent('close'))
      await expect.poll(() => sockets.length).toBeGreaterThan(1)
      await expect.poll(() => bootstrapCalls).toBe(2)

      // Mid-flight config.updated bumps metadataRevision so bootstrap #2 skips applyBootstrap
      sockets.at(-1)!.onmessage?.(new MessageEvent('message', {
        data: JSON.stringify({
          version: 2, kind: 'persistent', type: 'config.updated',
          config: { routingMode: 'auto', model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null, providerVersion: '1.0.1' },
        }),
      }))
      skippedReconnectBootstrap.resolve(Response.json(bootstrap('primary-1', [resolvedMsg], 5)))

      await expect.poll(() => bootstrapCalls).toBe(3)
      await expect.poll(() => replica.snapshot().messages.find((m) => m.id === 'checkin-skip')?.threadCheckin?.resolvedReason).toBe('replied')
    } finally {
      replica.close()
    }
  })

  it('localizes server approval summary in English inside TaskThreadCheckinCard', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    localStorage.setItem(LANGUAGE_STORAGE_KEY, 'en')
    syncI18nFromEnvironment()
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(() => root.render(createElement(TaskThreadCheckinCard, {
        checkin: {
          threadSessionId: 'thread-en',
          threadTitle: 'Build Fix',
          category: 'blocker',
          summary: '需要操作确认：执行命令',
          repoName: 'demo-repo',
          branchLabel: 'main',
          resolvedAtMs: null,
          resolvedReason: null,
        },
      })))
      expect(host.textContent).toContain('Approval needed: Run command')
      expect(host.textContent).not.toContain('需要操作确认')
    } finally {
      await act(() => root.unmount())
      host.remove()
    }
  })
})
