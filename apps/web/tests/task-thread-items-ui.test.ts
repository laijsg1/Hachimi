// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MessageV2, TaskThreadItem, TaskThreadItemQuote } from '@hachimi/protocol'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../src/framework/sync/use-conversation.ts', () => ({
  useConversation: () => ({
    status: 'connected',
    connection: { serverUrl: 'http://127.0.0.1:8787', bearerToken: 'tok' },
  }),
  conversationActions: {
    openThread: vi.fn(),
  },
}))

const { initI18n, setLanguagePreference } = await import('../src/framework/i18n/index.ts')
const { TaskThreadItemsPanel } = await import('../src/product/TaskThreadItemsPanel.tsx')
const { ThreadMessage } = await import('../src/product/ThreadMessage.tsx')
const { WorkbenchComposer } = await import('../src/product/WorkbenchComposer.tsx')

function makeItem(seq: number, kind: TaskThreadItem['kind'], title: string, detail: string | null = null): TaskThreadItem {
  return {
    id: `item-${seq}`,
    sessionId: 'thread-1',
    turnId: 'turn-1',
    generation: 1,
    seq,
    kind,
    title,
    detail,
    createdAtMs: 1_700_000_000_000 + seq * 60_000,
  }
}

function render(node: ReturnType<typeof createElement>) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => { root.render(node) })
  return {
    container,
    unmount: () => {
      act(() => { root.unmount() })
      container.remove()
    },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
  setLanguagePreference('zh-CN')
})

describe('TaskThreadItemsPanel & structured item quote UI', () => {
  it('hides filters when < 4 items, shows 3-way filters at >= 4 items, highlights decisions, and triggers quote callback', () => {
    initI18n()
    setLanguagePreference('zh-CN')
    const onQuote = vi.fn()
    const threeItems = [
      makeItem(1, 'progress', '完成日志收集'),
      makeItem(2, 'decision', '改用独立追加表', '选了独立追加表避免被 compact 影响；放弃复用 messages。'),
      makeItem(3, 'blocker', '缺少测试环境凭据', '需要配置只读 token 才能验证。'),
    ]

    const small = render(createElement(TaskThreadItemsPanel, {
      active: true,
      items: threeItems,
      oldestLoadedSeq: 1,
      supported: true,
      loaded: true,
      error: null,
      paging: false,
      connected: true,
      activeRunning: true,
      liveLabel: '正在分析依赖…',
      disabledQuote: false,
      onLoadOlder: vi.fn(),
      onRetry: vi.fn(),
      onQuoteItem: onQuote,
      onNearBottomChange: vi.fn(),
    }))
    expect(small.container.querySelector('.task-items-filters')).toBeNull()
    expect(small.container.querySelectorAll('.task-item-row')).toHaveLength(3)
    expect(small.container.querySelector('.task-item-card[data-item-kind="decision"]')?.textContent).toContain('改用独立追加表')
    expect(small.container.querySelector('.task-items-live-row')?.textContent).toContain('正在分析依赖…')

    const quoteBtn = small.container.querySelector<HTMLButtonElement>('[data-item-seq="2"] .task-item-quote-btn')!
    act(() => { quoteBtn.click() })
    expect(onQuote).toHaveBeenCalledWith({
      id: 'item-2',
      seq: 2,
      kind: 'decision',
      title: '改用独立追加表',
    })
    small.unmount()

    const fourItems = [...threeItems, makeItem(4, 'progress', '补齐单测')]
    const filtered = render(createElement(TaskThreadItemsPanel, {
      active: true,
      items: fourItems,
      oldestLoadedSeq: 1,
      supported: true,
      loaded: true,
      error: null,
      paging: false,
      connected: true,
      activeRunning: false,
      disabledQuote: false,
      onLoadOlder: vi.fn(),
      onRetry: vi.fn(),
      onQuoteItem: vi.fn(),
      onNearBottomChange: vi.fn(),
    }))
    const pills = filtered.container.querySelectorAll<HTMLButtonElement>('.task-items-filter-pill')
    expect(pills).toHaveLength(3)
    act(() => { pills[1]!.click() }) // 决策
    expect(filtered.container.querySelectorAll('.task-item-row')).toHaveLength(1)
    expect(filtered.container.querySelector('.task-item-title')?.textContent).toBe('改用独立追加表')
    act(() => { pills[2]!.click() }) // 阻塞
    expect(filtered.container.querySelectorAll('.task-item-row')).toHaveLength(1)
    expect(filtered.container.querySelector('.task-item-title')?.textContent).toBe('缺少测试环境凭据')
    filtered.unmount()
  })

  it('renders local error retry banner, EN localization, composer item quote bar, and chat bubble item quote chip', () => {
    initI18n()
    setLanguagePreference('en')
    const onRetry = vi.fn()
    const onClearQuote = vi.fn()

    const panel = render(createElement(TaskThreadItemsPanel, {
      active: true,
      items: [],
      oldestLoadedSeq: 0,
      supported: true,
      loaded: false,
      error: 'Unable to load items. Chat is unaffected.',
      paging: false,
      connected: true,
      activeRunning: false,
      disabledQuote: false,
      onLoadOlder: vi.fn(),
      onRetry,
      onQuoteItem: vi.fn(),
      onNearBottomChange: vi.fn(),
    }))
    expect(panel.container.textContent).toContain('Unable to load items. Chat is unaffected.')
    const retryBtn = panel.container.querySelector<HTMLButtonElement>('.task-items-error button')!
    expect(retryBtn.textContent).toContain('Retry')
    act(() => { retryBtn.click() })
    expect(onRetry).toHaveBeenCalledTimes(1)
    panel.unmount()

    const quote: TaskThreadItemQuote = { id: 'item-2', seq: 2, kind: 'decision', title: 'Use isolated append-only table' }
    const composer = render(createElement(WorkbenchComposer, {
      draft: '',
      setDraft: vi.fn(),
      attachments: { slots: [], error: '', add: vi.fn(), remove: vi.fn() },
      attachmentsEnabled: false,
      voice: {
        supported: false,
        captureGeneration: 0,
        listening: false,
        phase: 'idle',
        activeSource: null,
        error: null,
        start: vi.fn(),
        stop: vi.fn(),
        cancel: vi.fn(),
        speak: undefined,
        stopSpeaking: undefined,
      },
      voiceEnabled: false,
      disabled: false,
      onSend: vi.fn(),
      onClearReply: vi.fn(),
      quotedItem: quote,
      onClearQuotedItem: onClearQuote,
    }))
    expect(composer.container.querySelector('.composer-item-quote')?.textContent).toContain('Decision')
    expect(composer.container.querySelector('.composer-item-quote')?.textContent).toContain('#2')
    expect(composer.container.querySelector('.composer-item-quote')?.textContent).toContain('Use isolated append-only table')
    act(() => { composer.container.querySelector<HTMLButtonElement>('.composer-item-quote button')?.click() })
    expect(onClearQuote).toHaveBeenCalledTimes(1)
    composer.unmount()

    const msg: MessageV2 = {
      id: 'msg-1',
      sessionId: 'thread-1',
      turnId: 'turn-2',
      seq: 3,
      localId: 'local-1',
      role: 'user',
      text: 'Please also cover compaction.',
      attachments: [],
      createdAtMs: 1_700_000_000_000,
      quotedItem: quote,
    }
    const bubble = render(createElement(ThreadMessage, {
      message: msg,
      version: 1,
      speaking: false,
      onReply: vi.fn(),
    }))
    expect(bubble.container.querySelector('.thread-item-quote')?.textContent).toContain('Decision')
    expect(bubble.container.querySelector('.thread-item-quote')?.textContent).toContain('Use isolated append-only table')
    bubble.unmount()

    // Quote button is hidden when gateway downgraded to level <= 7 (supported: false)
    const downgraded = render(createElement(TaskThreadItemsPanel, {
      active: true,
      items: [makeItem(1, 'decision', 'Downgraded item')],
      oldestLoadedSeq: 1,
      supported: false,
      loaded: true,
      error: null,
      paging: false,
      connected: true,
      activeRunning: false,
      disabledQuote: false,
      onLoadOlder: vi.fn(),
      onRetry: vi.fn(),
      onQuoteItem: vi.fn(),
      onNearBottomChange: vi.fn(),
    }))
    expect(downgraded.container.querySelector('.task-item-quote-btn')).toBeNull()
    downgraded.unmount()
  })

  it('preserves scrolled-up position in Items timeline across hidden tab toggles and loadOlder prepends', () => {
    initI18n()
    const items = [
      makeItem(3, 'progress', '阶段三'),
      makeItem(4, 'decision', '阶段四决策', '选了方案 A，放弃方案 B。'),
      makeItem(5, 'progress', '阶段五'),
    ]
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const props = {
      active: true,
      items,
      oldestLoadedSeq: 3,
      supported: true,
      loaded: true,
      error: null,
      paging: false,
      connected: true,
      activeRunning: false,
      disabledQuote: false,
      onLoadOlder: vi.fn(),
      onRetry: vi.fn(),
      onQuoteItem: vi.fn(),
      onNearBottomChange: vi.fn(),
    }

    act(() => { root.render(createElement(TaskThreadItemsPanel, props)) })
    const scroller = container.querySelector<HTMLDivElement>('.task-items-scroll')!
    let scrollTop = 0
    let scrollHeight = 1400
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 500 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => scrollHeight })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = Math.max(0, Math.min(value, scrollHeight - 500)) },
    })

    // Scroll up away from bottom
    scrollTop = 260
    act(() => { scroller.dispatchEvent(new Event('scroll')) })

    // Switch away to Chat tab (browser resets scrollTop to 0 when hidden)
    act(() => { root.render(createElement(TaskThreadItemsPanel, { ...props, active: false })) })
    scrollTop = 0

    // Return to Items tab -> restores saved scrollTop instead of staying at 0
    act(() => { root.render(createElement(TaskThreadItemsPanel, { ...props, active: true })) })
    expect(scrollTop).toBe(260)

    // Prepend older items (#1, #2) -> retains anchor instead of jumping to top
    scrollHeight = 1800
    act(() => {
      root.render(createElement(TaskThreadItemsPanel, {
        ...props,
        items: [makeItem(1, 'progress', '阶段一'), makeItem(2, 'progress', '阶段二'), ...items],
        oldestLoadedSeq: 1,
      }))
    })
    expect(scrollTop).toBe(260)

    act(() => { root.unmount() })
    container.remove()
  })

  it('persists scrolled-up position via external ref across full panel unmount/remount and offers loadOlder on empty paginated filter', () => {
    initI18n()
    setLanguagePreference('zh-CN')
    const position = { current: { atBottom: true, top: 0 } }
    const onNearBottomChange = vi.fn()
    const items = [
      makeItem(11, 'progress', '节点 11'),
      makeItem(12, 'progress', '节点 12'),
      makeItem(13, 'progress', '节点 13'),
      makeItem(14, 'progress', '节点 14'),
    ]
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const baseProps = {
      active: true,
      items,
      oldestLoadedSeq: 11,
      supported: true,
      loaded: true,
      error: null,
      paging: false,
      connected: true,
      activeRunning: false,
      disabledQuote: false,
      position,
      onLoadOlder: vi.fn(),
      onRetry: vi.fn(),
      onQuoteItem: vi.fn(),
      onNearBottomChange,
    }

    const bindScroller = () => {
      const scroller = container.querySelector<HTMLDivElement>('.task-items-scroll')!
      let scrollTop = 0
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 500 })
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 1500 })
      Object.defineProperty(scroller, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => { scrollTop = Math.max(0, Math.min(value, 1000)) },
      })
      return { scroller, getTop: () => scrollTop, setTop: (v: number) => { scrollTop = v } }
    }

    act(() => { root.render(createElement(TaskThreadItemsPanel, baseProps)) })
    const firstMount = bindScroller()
    firstMount.setTop(240)
    act(() => { firstMount.scroller.dispatchEvent(new Event('scroll')) })
    expect(position.current.atBottom).toBe(false)
    expect(position.current.top).toBe(240)

    // Filter to blockers (0 in loaded slice, while oldestLoadedSeq=11 > 1) -> shows loadOlder hint & button
    act(() => { container.querySelectorAll<HTMLButtonElement>('.task-items-filter-pill')[2]!.click() })
    expect(container.querySelector('.task-items-empty')?.textContent).toContain('已加载的事项中暂无此类记录')
    expect(container.querySelector('.task-items-empty')?.textContent).toContain('加载更早事项')

    // Simulate SessionConversation becoming invisible (visible=false -> unmounts panel)
    act(() => { root.render(null) })

    // Remount panel with new item arriving -> restores saved top without forcing near-bottom!
    onNearBottomChange.mockClear()
    position.current = { atBottom: false, top: 240 }
    act(() => {
      root.render(createElement(TaskThreadItemsPanel, {
        ...baseProps,
        items: [...items, makeItem(15, 'progress', '节点 15')],
      }))
    })
    expect(position.current.atBottom).toBe(false)
    expect(onNearBottomChange).not.toHaveBeenCalledWith(true)

    act(() => { root.unmount() })
    container.remove()
  })
})
