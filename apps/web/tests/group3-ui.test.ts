// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { MessageV2, TaskThread } from '@hachimi/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDraftStore, useDraftStore } from '../src/framework/components/use-draft-store.ts'
import { LANGUAGE_STORAGE_KEY, syncI18nFromEnvironment, useI18n } from '../src/framework/i18n/index.ts'
import { formatThreadStatusLabel } from '../src/product/TaskThreadAnchorCard.tsx'
import { ThreadMessage } from '../src/product/ThreadMessage.tsx'
import { TurnSteps } from '../src/product/TurnSteps.tsx'

function flushMicrotasks() {
  return Promise.resolve().then(() => Promise.resolve()).then(() => Promise.resolve())
}

function makeMessage(overrides: Partial<MessageV2> = {}): MessageV2 {
  return {
    id: 'msg-1',
    seq: 1,
    turnId: 'turn-1',
    sessionId: 'thread-1',
    localId: null,
    createdAtMs: 1_700_000_000_000,
    role: 'assistant',
    text: '测试回复内容',
    attachments: [],
    ...overrides,
  }
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.setItem(LANGUAGE_STORAGE_KEY, 'zh-CN')
  syncI18nFromEnvironment()
  sessionStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  sessionStorage.clear()
  localStorage.removeItem(LANGUAGE_STORAGE_KEY)
  syncI18nFromEnvironment()
  document.body.innerHTML = ''
})

describe('useDraftStore persistence', () => {
  it('persists non-empty drafts in sessionStorage per key, removes whitespace-only entries, and degrades safely', () => {
    const keyA = 'hachimi.draft:gw1:thread:t-a'
    const keyB = 'hachimi.draft:gw1:thread:t-b'

    const storeA = createDraftStore('', keyA)
    storeA.set('草稿 A')
    expect(sessionStorage.getItem(keyA)).toBe('草稿 A')

    // Simulate reload into same storage key
    const reloadedA = createDraftStore('', keyA)
    expect(reloadedA.get()).toBe('草稿 A')

    // Sibling thread B is isolated
    const storeB = createDraftStore('', keyB)
    expect(storeB.get()).toBe('')
    storeB.set('草稿 B')
    expect(sessionStorage.getItem(keyB)).toBe('草稿 B')
    expect(sessionStorage.getItem(keyA)).toBe('草稿 A')

    // Conditional clear (e.g. only clear when sent draft matches)
    reloadedA.set((current) => current.trim() === '其他内容' ? '' : current)
    expect(reloadedA.get()).toBe('草稿 A')
    reloadedA.set((current) => current.trim() === '草稿 A' ? '' : current)
    expect(reloadedA.get()).toBe('')
    expect(sessionStorage.getItem(keyA)).toBeNull()

    // Storage access throwing must not break draft store
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('denied') })
    const safeStore = createDraftStore('', keyA)
    safeStore.set('离线草稿')
    expect(safeStore.get()).toBe('离线草稿')
  })

  it('carries unsent draft when storageKey transitions from undefined to a newly created sessionId', async () => {
    let api!: ReturnType<typeof useDraftStore>
    function Harness({ storageKey }: { storageKey?: string }) {
      api = useDraftStore(storageKey)
      return null
    }
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => { root.render(createElement(Harness, { storageKey: undefined })) })
      act(() => { api.set('新建草稿') })
      await act(async () => { root.render(createElement(Harness, { storageKey: 'hachimi.draft:gw:thread:new-1' })) })
      expect(api.get()).toBe('新建草稿')
      expect(sessionStorage.getItem('hachimi.draft:gw:thread:new-1')).toBe('新建草稿')
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
    }
  })
})

describe('ThreadMessage copy feedback, /compact 6-condition styling, and TurnSteps', () => {
  it('shows copied feedback with Check icon for 1800ms then resets automatically', async () => {
    vi.useFakeTimers()
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(createElement(ThreadMessage, {
          message: makeMessage({ text: '待复制回复' }),
          version: 1,
          speaking: false,
          onReply: () => undefined,
        }))
      })
      const copyBtn = host.querySelector<HTMLButtonElement>('button[aria-label="复制"]')!
      expect(copyBtn).not.toBeNull()

      await act(async () => {
        copyBtn.click()
        await flushMicrotasks()
      })
      expect(writeText).toHaveBeenCalledWith('待复制回复')
      const article = host.querySelector('article.thread-message')!
      expect(article.getAttribute('data-copy-status')).toBe('copied')
      expect(host.querySelector('button[data-copied="true"]')).not.toBeNull()
      expect(host.querySelector('.message-action-status')?.textContent).toBe('已复制')

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1800)
      })
      expect(article.hasAttribute('data-copy-status')).toBe(false)
      expect(host.querySelector('button[data-copied="true"]')).toBeNull()
      expect(host.querySelector('.message-action-status')?.textContent).toBe('')
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
    }
  })

  it('styles true /compact user commands as monospace user bubbles while keeping start prompts and auto-replies excluded', async () => {
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      const cases = [
        // True /compact in child thread
        makeMessage({ id: 'c1', role: 'system', turnId: 't1', sessionId: 's1', localId: 'loc-1', text: '/compact 保留关键结论' }),
        // Start prompt whose text happens to start with /compact must NOT become user compact bubble
        makeMessage({ id: 'c2', role: 'system', turnId: 't2', sessionId: 's1', localId: 'start:s1', text: '/compact 说明' }),
        // Auto-reply must NOT become compact bubble
        makeMessage({ id: 'c3', role: 'system', turnId: 't3', sessionId: 's1', autoReply: { sourceTurnId: 'src-1', reason: '自动' }, text: '/compact' }),
        // Primary session (showSteps=false) must NOT style system /compact
        makeMessage({ id: 'c4', role: 'system', turnId: 't4', sessionId: 'primary', text: '/compact' }),
      ]
      await act(async () => {
        root.render(createElement('div', null,
          createElement(ThreadMessage, { showSteps: true, message: cases[0]!, version: 1, speaking: false, onReply: () => undefined }),
          createElement(ThreadMessage, { showSteps: true, message: cases[1]!, version: 1, speaking: false, onReply: () => undefined }),
          createElement(ThreadMessage, { showSteps: true, message: cases[2]!, version: 1, speaking: false, onReply: () => undefined }),
          createElement(ThreadMessage, { showSteps: false, message: cases[3]!, version: 1, speaking: false, onReply: () => undefined }),
        ))
      })
      const articles = host.querySelectorAll('article.thread-message')
      expect(articles[0]!.getAttribute('data-variant')).toBe('user')
      expect(articles[0]!.getAttribute('data-command')).toBe('compact')
      expect(articles[1]!.getAttribute('data-variant')).toBe('notice')
      expect(articles[1]!.hasAttribute('data-command')).toBe(false)
      expect(articles[2]!.getAttribute('data-variant')).toBe('auto-reply')
      expect(articles[2]!.hasAttribute('data-command')).toBe(false)
      expect(articles[3]!.getAttribute('data-variant')).toBe('notice')
      expect(articles[3]!.hasAttribute('data-command')).toBe(false)
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
    }
  })

  it('passes attachments and context menu handler into TurnSteps and preserves real approval reasons while shielding stale progress labels', async () => {
    const file = { id: 'att-step', name: 'audit.md', mediaType: 'text/markdown', url: '/api/attachments/att-step' }
    const onDownload = vi.fn(async () => undefined)
    const onStepContextMenu = vi.fn()
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)

    let zhLabels: Array<string | undefined> = []
    function LabelProbe() {
      const { t, locale } = useI18n()
      zhLabels = [
        formatThreadStatusLabel('正在调用 Gmail 工具。', 'running', t, locale),
        formatThreadStatusLabel('正在执行终端命令检查状态。', 'awaiting_permission' as TaskThread['status'], t, locale),
        formatThreadStatusLabel('等待确认写入线上配置', 'awaiting_permission' as TaskThread['status'], t, locale),
      ]
      return null
    }

    try {
      await act(async () => {
        root.render(createElement('div', null,
          createElement(LabelProbe),
          createElement(TurnSteps, {
            steps: [{ seq: 1, text: '核对 [报告](reports/turn-1/audit.md)' }],
            attachments: [file],
            download: onDownload,
            onStepContextMenu,
          }),
        ))
      })
      expect(zhLabels).toEqual(['正在调用 Gmail 工具。', undefined, '等待确认写入线上配置'])

      const btn = host.querySelector<HTMLButtonElement>('.task-step-item button')!
      expect(btn.textContent).toBe('报告')
      btn.click()
      expect(onDownload).toHaveBeenCalledWith(file)

      const stepBubble = host.querySelector<HTMLElement>('.task-step-item .thread-bubble')!
      stepBubble.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }))
      expect(onStepContextMenu).toHaveBeenCalledTimes(1)
      expect(onStepContextMenu.mock.calls[0]![1]).toBe('核对 [报告](reports/turn-1/audit.md)')
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
    }
  })
})
