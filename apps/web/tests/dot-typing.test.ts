import { createElement } from 'react'
import { renderToReadableStream, renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MessageV2, TurnV2 } from '@hachimi/protocol'
import { syncI18nFromEnvironment } from '../src/framework/i18n/index.ts'
import { DotThread } from '../src/product/DotThread.tsx'

beforeEach(() => {
  vi.stubGlobal('navigator', { languages: ['zh-CN'], language: 'zh-CN' })
  syncI18nFromEnvironment()
})

afterEach(() => {
  vi.useRealTimers()
  vi.doUnmock('react')
  vi.doUnmock('../src/framework/components/use-delayed-boolean.ts')
  vi.resetModules()
  vi.unstubAllGlobals()
  syncI18nFromEnvironment()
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

function threadElement(
  Component: typeof DotThread,
  overrides: Partial<Parameters<typeof DotThread>[0]> = {},
) {
  stubDom()
  return createElement(Component, {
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
  })
}

function renderThread(...args: Parameters<typeof threadElement>) {
  return renderToStaticMarkup(threadElement(...args))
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

    const dualPrimaryHtml = renderThread(DelayedDotThread, {
      activeTasks: [
        makeTurn({ id: 'turn-1', userMessageId: 'msg-1', executionStatus: 'running' }),
        makeTurn({ id: 'turn-2', userMessageId: 'msg-2', executionStatus: 'queued' }),
      ],
    })
    expect(dualPrimaryHtml.match(/class="thread-bubble typing-bubble"/gu)).toHaveLength(1)

    const dualChildHtml = renderThread(DelayedDotThread, {
      sessionId: 'child-thread-1',
      activeTasks: [
        makeTurn({ id: 'turn-1', sessionId: 'child-thread-1', userMessageId: 'msg-1', source: 'worker', executionStatus: 'running' }),
        makeTurn({ id: 'turn-2', sessionId: 'child-thread-1', userMessageId: 'msg-2', source: 'worker', executionStatus: 'queued' }),
      ],
    })
    expect(dualChildHtml.match(/class="task-live-activity"/gu)).toHaveLength(2)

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

  it('shows the animated cat working indicator with live status in child threads even after an unrelated maintenance notice', () => {
    const html = renderThread(DotThread, {
      sessionId: 'child-thread-1',
      threadStatusLabel: '正在读取工作区文件整理内容。',
      messages: [makeMessage({ role: 'system', kind: 'system_notice', turnId: null, text: '已自动压缩上下文' })],
      activeTasks: [makeTurn({ sessionId: 'child-thread-1', source: 'worker', executionStatus: 'running' })],
    })
    expect(html).not.toContain('typing-bubble')
    expect(html).not.toContain('已收到，正在处理…')
    expect(html).toContain('class="task-live-activity"')
    expect(html).toContain('data-state="working"')
    expect(html).toContain('data-pixel="working"')
    expect(html).toContain('正在读取工作区文件整理内容。')
    expect(html).toContain('已自动压缩上下文')
  })

  it('adapts the child-thread activity indicator across queued, awaiting-permission, writing, and English states', () => {
    const queuedHtml = renderThread(DotThread, {
      sessionId: 'child-thread-1',
      activeTasks: [makeTurn({ sessionId: 'child-thread-1', source: 'worker', executionStatus: 'queued' })],
    })
    expect(queuedHtml).toContain('data-state="queued"')
    expect(queuedHtml).toContain('data-pixel="loading"')
    expect(queuedHtml).toContain('正在排队等待启动…')

    const approvalHtml = renderThread(DotThread, {
      sessionId: 'child-thread-1',
      activeTasks: [makeTurn({ sessionId: 'child-thread-1', source: 'worker', executionStatus: 'running', hasPendingApproval: true })],
    })
    expect(approvalHtml).toContain('data-state="awaiting_permission"')
    expect(approvalHtml).toContain('data-pixel="thought"')
    expect(approvalHtml).toContain('等待你的操作确认…')

    const writingHtml = renderThread(DotThread, {
      sessionId: 'child-thread-1',
      threadStatusLabel: '正在读取工作区文件整理内容。',
      activeTasks: [makeTurn({ id: 'turn-1', sessionId: 'child-thread-1', source: 'worker', executionStatus: 'running' })],
      activeTurnStreams: [{ turnId: 'turn-1', userMessageId: 'msg-1', generation: 1, steps: [], activeSeq: 0, activeText: '初步结论', truncatedCount: 0 }],
    })
    expect(writingHtml).toContain('data-state="working"')
    expect(writingHtml).toContain('data-pixel="working"')
    expect(writingHtml).toContain('Hachimi 正在整理回复…')
    expect(writingHtml).not.toContain('正在读取工作区文件整理内容。')

    vi.stubGlobal('navigator', { languages: ['en-US'], language: 'en-US' })
    syncI18nFromEnvironment()
    const enHtml = renderThread(DotThread, {
      sessionId: 'child-thread-1',
      activeTasks: [makeTurn({ sessionId: 'child-thread-1', source: 'worker', executionStatus: 'running' })],
    })
    expect(enHtml).toContain('Hachimi is thinking and working…')
  })

  it('omits redundant thread-quote pill for a Router-dispatched system origin message while preserving true interleaved quotes', () => {
    const systemOrigin = makeMessage({
      id: 'msg-origin-sys',
      seq: 1,
      role: 'system',
      kind: undefined,
      turnId: 'turn-1',
      text: '排查并修复问题',
    })
    const activeTurnStreams = [{
      turnId: 'turn-1',
      userMessageId: 'msg-origin-sys',
      generation: 1,
      steps: [],
      activeSeq: 0,
      activeText: '',
      truncatedCount: 0,
    }]
    const singleHtml = renderThread(DotThread, {
      sessionId: 'child-thread-1',
      messages: [systemOrigin],
      activeTasks: [makeTurn({ id: 'turn-1', sessionId: 'child-thread-1', userMessageId: 'msg-origin-sys', source: 'worker', title: '修复短回复问题' })],
      activeTurnStreams,
    })
    expect(singleHtml).not.toContain('class="thread-quote"')
    expect(singleHtml).not.toContain('修复短回复问题')

    const followUp = makeMessage({
      id: 'msg-user-2',
      seq: 2,
      role: 'user',
      turnId: 'turn-2',
      text: '顺便看下日志',
    })
    const interleavedHtml = renderThread(DotThread, {
      sessionId: 'child-thread-1',
      messages: [systemOrigin, followUp],
      activeTasks: [makeTurn({ id: 'turn-1', sessionId: 'child-thread-1', userMessageId: 'msg-origin-sys', source: 'worker', title: '修复短回复问题' })],
      activeTurnStreams,
    })
    expect(interleavedHtml).toContain('class="thread-quote"')
    expect(interleavedHtml).toContain('排查并修复问题')
  })
})

it.each(['assistant', 'system'] as const)('renders persisted steps expanded as chat-flow bubbles above the %s body only in a child', async role => {
  const messages = [makeMessage({ role, kind: role === 'system' ? 'system_notice' : 'worker_result',
    steps: [{ seq: 0, text: '   ' }, { seq: 1, text: '**步骤记录**' }], text: '回合结束' })]
  const stream = await renderToReadableStream(threadElement(DotThread, { sessionId: 'child-thread-1', messages }))
  await stream.allReady
  const html = await new Response(stream).text()
  expect(html).not.toContain('<details')
  expect(html).toContain('class="task-message-flow"')
  expect(html).toContain('aria-label="执行步骤"')
  expect(html).toContain('data-step="true"')
  expect(html).toContain('<strong>步骤记录</strong>')
  expect(html.match(/data-step="true"/gu)).toHaveLength(1)
  expect(html.indexOf('data-step="true"')).toBeLessThan(html.indexOf('回合结束'))
  expect(renderThread(DotThread, { messages })).not.toContain('步骤记录')
})

it('renders live steps and the active segment in thread bubbles only in the child timeline', async () => {
  const step = crypto.randomUUID(), text = crypto.randomUUID()
  const activeTurnStreams = [{ turnId: 'turn-1', userMessageId: 'msg-1', generation: 1, steps: [{ seq: 0, text: step }],
    activeSeq: 1, activeText: text, truncatedCount: 0 }]
  const stream = await renderToReadableStream(threadElement(DotThread, { sessionId: 'child', activeTurnStreams }))
  await stream.allReady
  const html = await new Response(stream).text()
  expect(html).toContain('aria-label="执行步骤"')
  expect(html).toContain('data-step="true"')
  expect(html).toContain('data-live="true"')
  expect(html).toContain('class="thread-bubble"')
  expect(html).toContain(step)
  expect(html).toContain(text)
  expect(html).not.toContain('<details')
  expect(renderThread(DotThread, { activeTurnStreams })).not.toContain(step)
})

describe('protocol level 5 assistant checkin and anchored replyPreview', () => {
  it('renders new assistant threadCheckin as a normal assistant Markdown bubble with source button, reply enabled, fork disabled, and not grouped', () => {
    const priorAssistant = makeMessage({
      id: 'msg-assist-1',
      seq: 1,
      turnId: 'turn-1',
      role: 'assistant',
      text: '上一条普通助手回复',
    })
    const assistantCheckin = makeMessage({
      id: 'msg-checkin-assist',
      seq: 2,
      turnId: null,
      role: 'assistant',
      kind: undefined,
      text: '子会话 **构建修复** 已产出两个方案：\n\n1. 方案 A\n2. 方案 B',
      threadCheckin: {
        threadSessionId: 'thread-42',
        threadTitle: '构建修复',
        category: 'decision',
        summary: '选择方案 A 或 B',
        repoName: 'demo-repo',
        branchLabel: 'main',
        resolvedAtMs: null,
        resolvedReason: null,
      },
    })
    const html = renderThread(DotThread, {
      messages: [priorAssistant, assistantCheckin],
      onFork: () => undefined,
      speak: () => undefined,
    })

    expect(html).not.toContain('thread-checkin-card')
    expect(html).toContain('class="thread-checkin-source"')
    expect(html).toContain('aria-label="查看子会话 构建修复"')
    expect(html).toContain('<span class="min-w-0 truncate">构建修复</span>')
    expect(html).toContain('<li>方案 A</li>')

    const secondLiIdx = html.indexOf('data-message-id="msg-checkin-assist"')
    expect(secondLiIdx).toBeGreaterThan(-1)
    const secondLiTag = html.slice(html.lastIndexOf('<li ', secondLiIdx), html.indexOf('>', secondLiIdx) + 1)
    expect(secondLiTag).not.toContain('data-grouped="true"')

    const secondSection = html.slice(secondLiIdx)
    expect(secondSection).toContain('aria-label="引用"')
    expect(secondSection).toContain('aria-label="复制"')
    expect(secondSection).toContain('aria-label="朗读"')
    expect(secondSection).not.toContain('aria-label="转入子会话"')
  })

  it('anchors active replyPreview at afterSeq so newer messages render below the streaming preview', () => {
    const messages = [
      makeMessage({ id: 'msg-1', seq: 1, turnId: 'turn-1', role: 'user', text: '问题 1' }),
      makeMessage({ id: 'msg-2', seq: 2, turnId: 'turn-1', role: 'assistant', kind: 'receipt', text: '收到，我去查一下' }),
      makeMessage({ id: 'msg-3', seq: 3, turnId: null, role: 'assistant', text: '子会话汇报：已完成分析' }),
    ]
    const html = renderThread(DotThread, {
      messages,
      activeTasks: [makeTurn({ id: 'turn-1', userMessageId: 'msg-1' })],
      replyPreviews: {
        'turn-1': { text: '正在整理最终答案…', userMessageId: 'msg-1', title: '问题 1', afterSeq: 2 },
      },
    })

    const seq2Idx = html.indexOf('data-message-id="msg-2"')
    const previewIdx = html.indexOf('data-live-preview="turn-1"')
    const seq3Idx = html.indexOf('data-message-id="msg-3"')

    expect(seq2Idx).toBeGreaterThan(-1)
    expect(previewIdx).toBeGreaterThan(seq2Idx)
    expect(seq3Idx).toBeGreaterThan(previewIdx)

    const previewLiTag = html.slice(html.lastIndexOf('<li ', previewIdx), html.indexOf('>', previewIdx) + 1)
    expect(previewLiTag).toContain('class="thread-preview-item"')
    expect(previewLiTag).not.toContain('data-message-id')
    expect(html).toContain('正在整理最终答案…')
  })

  it('falls back to bottom rendering when replyPreview has no matching earlier message', () => {
    const messages = [
      makeMessage({ id: 'msg-3', seq: 3, turnId: null, role: 'assistant', text: '较新的消息' }),
    ]
    const html = renderThread(DotThread, {
      messages,
      activeTasks: [makeTurn({ id: 'turn-1', userMessageId: 'msg-1' })],
      replyPreviews: {
        'turn-1': { text: '底部兜底预览', userMessageId: 'msg-1', title: '请求', afterSeq: 1 },
      },
    })
    expect(html).toContain('底部兜底预览')
    expect(html.indexOf('底部兜底预览')).toBeGreaterThan(html.indexOf('较新的消息'))
    expect(html).not.toContain('data-live-preview')
  })
})
