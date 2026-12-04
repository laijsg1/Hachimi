import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MessageV2, TurnV2 } from '@hachimi/protocol'
import { DotThread } from '../src/product/DotThread.tsx'

afterEach(() => {
  vi.useRealTimers()
  vi.doUnmock('react')
  vi.doUnmock('../src/framework/components/use-delayed-boolean.ts')
  vi.resetModules()
  vi.unstubAllGlobals()
})

function stubDom() {
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
}

function makeTurn(overrides: Partial<TurnV2> = {}): TurnV2 {
  return {
    id: 'turn-1',
    sessionId: 'primary-1',
    userMessageId: 'msg-user-1',
    parentTurnId: null,
    dispatchKey: null,
    source: 'router',
    title: '请求',
    executionStatus: 'running',
    generation: 1,
    inputWatermarkSeq: 1,
    memoryRevision: 1,
    runEpoch: 'epoch-1',
    hasPendingApproval: false,
    startedAtMs: 1000,
    endedAtMs: null,
    reason: null,
    ...overrides,
  }
}

function makeMessage(overrides: Partial<MessageV2> = {}): MessageV2 {
  return {
    id: 'msg-1',
    seq: 1,
    turnId: 'turn-1',
    sessionId: 'primary-1',
    localId: null,
    createdAtMs: 1000,
    role: 'user',
    text: '你好',
    attachments: [],
    ...overrides,
  }
}

function renderThread(
  Component: typeof DotThread,
  overrides: Partial<Parameters<typeof DotThread>[0]> = {},
) {
  stubDom()
  return renderToStaticMarkup(createElement(Component, {
    authRevoked: false,
    unpaired: false,
    agyLoginNeeded: false,
    agyUnavailable: false,
    onLogin: () => undefined,
    onPair: () => undefined,
    messages: [makeMessage()],
    activeTasks: [],
    replyPreviews: {},
    version: 1,
    oldest: 1,
    pending: 0,
    route: 0,
    viewingHistory: false,
    paging: false,
    connected: true,
    speakingId: null,
    onReply: () => undefined,
    welcomeReturn: false,
    onNearBottomChange: () => undefined,
    onRevealHistory: () => undefined,
    children: null,
    ...overrides,
  }))
}

describe('DotThread typing indicator', () => {
  it('does not mount the primary-chat typing bubble before the 300ms delay elapses', () => {
    const html = renderThread(DotThread, {
      activeTasks: [makeTurn({ id: 'turn-1', executionStatus: 'queued' })],
    })
    expect(html).not.toContain('typing-bubble')
    expect(html).not.toContain('已收到，正在处理…')
  })

  it('delays activation by 300ms in useDelayedBoolean and cancels immediately when deactivated', async () => {
    vi.useFakeTimers()
    vi.resetModules()
    let stateValue = false
    let latestEffect: (() => void | (() => void)) | undefined
    let latestDeps: unknown[] | undefined
    let cleanup: (() => void) | undefined
    const setState = (next: boolean | ((prev: boolean) => boolean)) => {
      stateValue = typeof next === 'function' ? next(stateValue) : next
    }
    vi.doMock('react', () => ({
      useState: (initial: boolean) => {
        if (latestDeps === undefined) stateValue = initial
        return [stateValue, setState]
      },
      useEffect: (effect: () => void | (() => void), deps: unknown[]) => {
        if (!latestDeps || deps.some((dep, index) => dep !== latestDeps![index])) {
          latestDeps = deps
          latestEffect = effect
        }
      },
    }))
    const { useDelayedBoolean } = await import('../src/framework/components/use-delayed-boolean.ts')
    const renderHook = (active: boolean) => {
      const prevDeps = latestDeps
      const result = useDelayedBoolean(active, 300)
      if (latestDeps !== prevDeps && latestEffect) {
        cleanup?.()
        cleanup = latestEffect() || undefined
      }
      return result
    }

    expect(renderHook(true)).toBe(false)
    await vi.advanceTimersByTimeAsync(299)
    expect(renderHook(true)).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    expect(renderHook(true)).toBe(true)

    expect(renderHook(false)).toBe(false)
    expect(renderHook(true)).toBe(false)
    await vi.advanceTimersByTimeAsync(150)
    expect(renderHook(false)).toBe(false)
    await vi.advanceTimersByTimeAsync(300)
    expect(renderHook(false)).toBe(false)
    cleanup?.()
  })

  it('mounts a Dots-style typing bubble once 300ms have elapsed and hides on preview, reply, history, or disconnect', async () => {
    vi.resetModules()
    vi.doMock('../src/framework/components/use-delayed-boolean.ts', () => ({
      useDelayedBoolean: (active: boolean) => active,
    }))
    const { DotThread: DelayedDotThread } = await import('../src/product/DotThread.tsx')

    const html = renderThread(DelayedDotThread, {
      activeTasks: [makeTurn({ id: 'turn-1', executionStatus: 'queued' })],
    })
    expect(html).toContain('class="thread-bubble typing-bubble"')
    expect(html).toContain('role="status"')
    expect(html).toContain('aria-label="Hachimi 正在回复"')
    expect(html.match(/class="typing-dot"/gu)).toHaveLength(3)
    expect(html).not.toContain('已收到，正在处理…')

    const previewHtml = renderThread(DelayedDotThread, {
      activeTasks: [makeTurn()],
      replyPreviews: { 'turn-1': { text: '正在查看…', userMessageId: 'msg-user-1', title: '请求' } },
    })
    expect(previewHtml).not.toContain('typing-bubble')
    expect(previewHtml).toContain('aria-label="助手正在回复"')

    const repliedHtml = renderThread(DelayedDotThread, {
      activeTasks: [makeTurn()],
      messages: [makeMessage(), makeMessage({ id: 'msg-2', seq: 2, role: 'assistant', kind: 'receipt', text: '我先去核对一下。' })],
    })
    expect(repliedHtml).not.toContain('typing-bubble')

    const historyHtml = renderThread(DelayedDotThread, {
      activeTasks: [makeTurn()],
      viewingHistory: true,
    })
    expect(historyHtml).not.toContain('typing-bubble')

    const disconnectedHtml = renderThread(DelayedDotThread, {
      activeTasks: [makeTurn()],
      connected: false,
    })
    expect(disconnectedHtml).not.toContain('typing-bubble')
  })

  it('keeps the pixel working indicator in child task threads', () => {
    const html = renderThread(DotThread, {
      sessionId: 'child-thread-1',
      activeTasks: [makeTurn({ sessionId: 'child-thread-1', source: 'worker', executionStatus: 'running' })],
    })
    expect(html).not.toContain('typing-bubble')
    expect(html).toContain('已收到，正在处理…')
    expect(html).toContain('data-pixel="working"')
  })
})
