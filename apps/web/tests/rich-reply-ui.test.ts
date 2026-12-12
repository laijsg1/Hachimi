// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttachmentV2, CardRespondRequest, MessageCard, MessageCardState, MessageV2 } from '@hachimi/protocol'
import type { CardRespondResult } from '../src/framework/sync/workbench-replica.ts'
import { clearPreviewCache } from '../src/framework/sync/use-attachments.ts'

const {
  openThreadSpy,
  openExternalUrlSpy,
  respondCardSpy,
  sendSpy,
  attachmentSpy,
} = vi.hoisted(() => ({
  openThreadSpy: vi.fn(),
  openExternalUrlSpy: vi.fn(async () => {}),
  respondCardSpy: vi.fn<(input: CardRespondRequest) => Promise<CardRespondResult>>(),
  sendSpy: vi.fn(async () => true),
  attachmentSpy: vi.fn(async (_version: number, path: string) => {
    if (path.includes('svg')) {
      return new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>window.__xss=1</script><circle r="10"/></svg>'], { type: 'image/svg+xml' })
    }
    if (path.includes('html')) {
      return new Blob(['<!doctype html><html><title>Sales</title><body><p>Widget</p></body></html>'], { type: 'text/html; charset=utf-8' })
    }
    return new Blob(['png-bytes'], { type: 'image/png' })
  }),
}))

vi.mock('../src/framework/sync/use-conversation.ts', () => ({
  conversationActions: {
    openThread: openThreadSpy,
    respondCard: respondCardSpy,
    send: sendSpy,
    attachment: attachmentSpy,
    openExternalUrl: openExternalUrlSpy,
  },
}))

vi.mock('../src/framework/native/external-url.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/framework/native/external-url.ts')>()
  return {
    ...actual,
    openExternalUrl: openExternalUrlSpy,
  }
})

const { AssistantMarkdown, extractInlineImageAttachmentIds } = await import('../src/product/AssistantMarkdown.tsx')
const { ChoiceCard } = await import('../src/product/ChoiceCard.tsx')
const { InlineAttachmentImage } = await import('../src/product/InlineAttachmentImage.tsx')
const { ThreadMessage } = await import('../src/product/ThreadMessage.tsx')
const { TurnSteps } = await import('../src/product/TurnSteps.tsx')
const { setLanguagePreference } = await import('../src/framework/i18n/index.ts')

class ImmediateIntersectionObserver {
  private readonly callback: IntersectionObserverCallback

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback
  }

  observe(target: Element) {
    this.callback([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
  }

  unobserve() {}
  disconnect() {}
  takeRecords() { return [] }
}

function setupDom() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  return {
    container,
    render: (node: React.ReactElement) => act(async () => {
      root.render(node)
    }),
    cleanup: () => act(async () => {
      root.unmount()
    }),
  }
}

let blobSeq = 0

beforeEach(() => {
  setLanguagePreference('zh-CN')
  clearPreviewCache()
  blobSeq = 0
  vi.stubGlobal('IntersectionObserver', ImmediateIntersectionObserver)
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${++blobSeq}`)
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  if (typeof HTMLDialogElement !== 'undefined') {
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute('open', '')
    }
    HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute('open')
    }
  }
})

afterEach(() => {
  openThreadSpy.mockClear()
  openExternalUrlSpy.mockClear()
  respondCardSpy.mockReset()
  sendSpy.mockClear()
  attachmentSpy.mockClear()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('AssistantMarkdown & InlineAttachmentImage', () => {
  it('strips external markdown images, data URIs, and raw <img> tags while rendering sealed images inline', async () => {
    const dom = setupDom()
    const pngAtt: AttachmentV2 = {
      id: 'att-img-1',
      name: 'chart.png',
      mediaType: 'image/png',
      url: '/api/attachments/att-img-1',
      width: 800,
      height: 400,
    }
    const svgAtt: AttachmentV2 = {
      id: 'att-svg-1',
      name: 'diagram.svg',
      mediaType: 'image/svg+xml',
      url: '/api/attachments/att-svg-1',
      width: 300,
      height: 150,
    }

    const markdown = [
      '![exfil-https](https://evil.example/canary.png)',
      '![exfil-http](http://evil.example/canary.png)',
      '![exfil-proto](//evil.example/canary.png)',
      '![exfil-data](data:image/png;base64,iVBORw0KGgo=)',
      '<img src="https://evil.example/raw.png" alt="raw" />',
      '',
      '![趋势图](/api/attachments/att-img-1)',
      '',
      '![架构图](/api/attachments/att-svg-1)',
    ].join('\n')

    await dom.render(createElement(AssistantMarkdown, {
      text: markdown,
      attachments: [pngAtt, svgAtt],
      version: 3,
    }))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    const imgs = [...dom.container.querySelectorAll('img')]
    expect(imgs).toHaveLength(2)
    expect(imgs.every((img) => img.getAttribute('src')?.startsWith('blob:test-'))).toBe(true)
    expect(dom.container.innerHTML).not.toContain('https://evil.example/raw.png')
    // Ensure sealed images are NOT wrapped in <p>
    for (const img of imgs) {
      expect(img.closest('p')).toBeNull()
    }
    // Aspect ratio reserved on frame
    const frames = [...dom.container.querySelectorAll('.inline-image-frame')] as HTMLElement[]
    expect(frames[0]?.style.aspectRatio).toBe('800 / 400')
    expect(frames[1]?.style.aspectRatio).toBe('300 / 150')
    // SVG is rendered strictly via <img>, never injected as inline <svg> DOM
    expect(dom.container.querySelector('.inline-image-frame svg')).toBeNull()
    expect(attachmentSpy).toHaveBeenCalledWith(3, '/api/attachments/att-img-1', expect.any(AbortSignal), true)
    expect(attachmentSpy).toHaveBeenCalledWith(3, '/api/attachments/att-svg-1', expect.any(AbortSignal), true)

    await dom.cleanup()
  })

  it('renders agent-embed HTML links as block WidgetFrame outside <p> and standalone HTML links as fullscreen modal trigger', async () => {
    const dom = setupDom()
    const htmlAtt: AttachmentV2 = {
      id: 'att-html-1',
      name: 'sales.html',
      mediaType: 'text/html; charset=utf-8',
      url: '/api/attachments/att-html-1',
    }
    const markdown = [
      '先看这个交互图表：',
      '[销售看板](/api/attachments/att-html-1 "agent-embed")',
      '',
      '完整页面见 [完整报表](/api/attachments/att-html-1)。',
    ].join('\n')

    await dom.render(createElement(AssistantMarkdown, {
      text: markdown,
      attachments: [htmlAtt],
      version: 2,
    }))

    const widget = dom.container.querySelector('.widget-frame[data-widget-mode="inline"]')
    expect(widget).not.toBeNull()
    expect(widget?.closest('p')).toBeNull()

    const htmlLinkBtn = dom.container.querySelector('.rich-html-link') as HTMLButtonElement | null
    expect(htmlLinkBtn).not.toBeNull()
    expect(htmlLinkBtn?.textContent).toContain('完整报表')

    await act(async () => {
      htmlLinkBtn?.click()
    })
    const modal = document.body.querySelector('dialog.widget-fullscreen-modal')
    expect(modal).not.toBeNull()
    expect(modal?.parentElement).toBe(document.body)
    expect(modal?.getAttribute('aria-label')).toBe('完整报表')

    await dom.cleanup()
  })

  it('preserves mounted WidgetFrame DOM node across locale switches without remounting', async () => {
    const dom = setupDom()
    const htmlAtt: AttachmentV2 = {
      id: 'att-html-stable',
      name: 'budget.html',
      mediaType: 'text/html; charset=utf-8',
      url: '/api/attachments/att-html-stable',
    }
    const markdown = '[预算模拟组件](/api/attachments/att-html-stable "agent-embed")'

    await dom.render(createElement(AssistantMarkdown, {
      text: markdown,
      attachments: [htmlAtt],
      version: 5,
    }))
    const widgetBefore = dom.container.querySelector('.widget-frame[data-widget-mode="inline"]')
    expect(widgetBefore).not.toBeNull()

    await act(async () => {
      setLanguagePreference('en')
    })
    await dom.render(createElement(AssistantMarkdown, {
      text: markdown,
      attachments: [htmlAtt],
      version: 5,
    }))
    const widgetEn = dom.container.querySelector('.widget-frame[data-widget-mode="inline"]')
    expect(widgetEn).toBe(widgetBefore)

    await act(async () => {
      setLanguagePreference('zh-CN')
    })
    await dom.render(createElement(AssistantMarkdown, {
      text: markdown,
      attachments: [htmlAtt],
      version: 5,
    }))
    const widgetAfter = dom.container.querySelector('.widget-frame[data-widget-mode="inline"]')
    expect(widgetAfter).toBe(widgetBefore)

    await dom.cleanup()
  })

  it('hides uncompiled <agent-embed> tags in non-streaming AssistantMarkdown and TurnSteps', async () => {
    const dom = setupDom()
    const rawStep = '正在准备图表与交互组件…\n<agent-embed src="reports/pending/calc.html"></agent-embed>'

    await dom.render(createElement(AssistantMarkdown, {
      text: rawStep,
      streaming: false,
      version: 1,
    }))
    expect(dom.container.textContent).toContain('正在准备交互组件…')
    expect(dom.container.textContent).not.toContain('<agent-embed')

    await dom.render(createElement(TurnSteps, {
      steps: [{ seq: 0, text: rawStep }],
      version: 1,
    }))
    expect(dom.container.textContent).toContain('正在准备交互组件…')
    expect(dom.container.textContent).not.toContain('<agent-embed')

    await dom.cleanup()
  })

  it('does not render bogus failure status for offscreen InlineAttachmentImage and only sets failure on real errors', async () => {
    class OffscreenIntersectionObserver {
      private readonly callback: IntersectionObserverCallback
      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback
      }
      observe(target: Element) {
        this.callback([{ isIntersecting: false, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
      }
      unobserve() {}
      disconnect() {}
      takeRecords() { return [] }
    }

    vi.stubGlobal('IntersectionObserver', OffscreenIntersectionObserver)
    const dom = setupDom()
    const imgAtt: AttachmentV2 = {
      id: 'att-offscreen-1',
      name: 'trend.png',
      mediaType: 'image/png',
      url: '/api/attachments/att-offscreen-1',
      width: 320,
      height: 160,
    }

    await dom.render(createElement(InlineAttachmentImage, {
      attachment: imgAtt,
      alt: '趋势图',
      version: 9,
      onDownload: async () => {},
    }))

    expect(dom.container.querySelector('[role="status"]')).toBeNull()
    expect(dom.container.innerHTML).not.toContain('无法预览图片')
    expect(attachmentSpy).not.toHaveBeenCalled()
    await dom.cleanup()

    // Now test visible image whose fetch fails with a real error
    vi.stubGlobal('IntersectionObserver', ImmediateIntersectionObserver)
    const { GatewayError } = await import('../src/framework/sync/gateway-api.ts')
    attachmentSpy.mockRejectedValueOnce(new GatewayError(404, 'not found'))

    const domFailed = setupDom()
    await domFailed.render(createElement(InlineAttachmentImage, {
      attachment: { ...imgAtt, id: 'att-broken-1', url: '/api/attachments/att-broken-1' },
      alt: '损坏图片',
      version: 9,
      onDownload: async () => {},
    }))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    const status = domFailed.container.querySelector('[role="status"]')
    expect(status).not.toBeNull()
    expect(status?.getAttribute('aria-label')).toContain('无法预览图片')
    await domFailed.cleanup()
  })

  it('replaces streaming <agent-embed> with localized placeholder and handles hachimi://thread links', async () => {
    const dom = setupDom()
    await dom.render(createElement(AssistantMarkdown, {
      text: '正在生成：\n<agent-embed src="reports/t1/chart.html"></agent-embed>',
      streaming: true,
    }))
    expect(dom.container.textContent).toContain('正在准备交互组件…')
    expect(dom.container.textContent).not.toContain('<agent-embed')

    await dom.render(createElement(AssistantMarkdown, {
      text: '详情见 [构建子会话](hachimi://thread/thread-99)',
      version: 1,
    }))
    const threadBtn = dom.container.querySelector('.rich-thread-link') as HTMLButtonElement | null
    expect(threadBtn).not.toBeNull()
    await act(async () => {
      threadBtn?.click()
    })
    expect(openThreadSpy).toHaveBeenCalledWith('thread-99')

    await dom.cleanup()
  })

  it('deduplicates bottom thread-files thumbnails for inline images while keeping non-inline attachments', async () => {
    const dom = setupDom()
    const inlineImg: AttachmentV2 = {
      id: 'att-inline',
      name: 'inline.png',
      mediaType: 'image/png',
      url: '/api/attachments/att-inline',
      width: 200,
      height: 100,
    }
    const extraFile: AttachmentV2 = {
      id: 'att-pdf',
      name: 'summary.pdf',
      mediaType: 'application/pdf',
      url: '/api/attachments/att-pdf',
    }
    const extraImg: AttachmentV2 = {
      id: 'att-extra-img',
      name: 'extra.png',
      mediaType: 'image/png',
      url: '/api/attachments/att-extra-img',
    }

    const message: MessageV2 = {
      id: 'msg-rich-1',
      sessionId: 'primary',
      turnId: 'turn-1',
      seq: 1,
      localId: 'loc-1',
      role: 'assistant',
      text: '结果如下：\n\n![内嵌图](/api/attachments/att-inline)',
      attachments: [inlineImg, extraFile, extraImg],
      createdAtMs: 1_700_000_000_000,
    }

    expect([...extractInlineImageAttachmentIds(message.text, message.attachments)]).toEqual(['att-inline'])

    await dom.render(createElement(ThreadMessage, {
      message,
      version: 1,
      speaking: false,
      onReply: () => {},
    }))

    const bottomTiles = [...dom.container.querySelectorAll('.thread-files .thread-file')]
    expect(bottomTiles).toHaveLength(2)
    expect(bottomTiles.map((el) => el.textContent)).toEqual(expect.arrayContaining([
      expect.stringContaining('summary.pdf'),
      expect.stringContaining('extra.png'),
    ]))
    expect(bottomTiles.some((el) => el.textContent?.includes('inline.png'))).toBe(false)

    await dom.cleanup()
  })
})

describe('ChoiceCard', () => {
  const baseCard: MessageCard = {
    id: 'card-1',
    title: '选择发布方案',
    body: '请选择本次发布的策略',
    fields: [{ label: '环境', value: 'Production' }],
    choice: {
      mode: 'single',
      allowOther: true,
      options: [
        { id: 'canary', label: '灰度发布', description: '先放量 10%', recommended: true },
        { id: 'full', label: '全量发布' },
      ],
    },
    actions: [
      { id: 'open-docs', kind: 'open_url', label: '查看文档', url: 'https://example.com/docs' },
    ],
  }

  const openState: MessageCardState = {
    cardId: 'card-1',
    status: 'open',
    revision: 1,
    response: null,
    responseMessageId: null,
    updatedAtMs: 1000,
  }

  it('submits single-select choice and transitions to locked submitted summary', async () => {
    const dom = setupDom()
    const submittedState: MessageCardState = {
      cardId: 'card-1',
      status: 'submitted',
      revision: 2,
      response: { optionIds: ['canary'], summary: '灰度发布' },
      responseMessageId: 'msg-reply-1',
      updatedAtMs: 2000,
    }
    respondCardSpy.mockResolvedValueOnce({
      ok: true,
      response: { cardState: submittedState, targetSessionId: 'primary', message: null, turn: null },
    })

    const onReplySpy = vi.fn()
    await dom.render(createElement(ChoiceCard, {
      messageId: 'msg-1',
      card: baseCard,
      state: openState,
      onReply: onReplySpy,
    }))

    expect(dom.container.textContent).toContain('推荐')
    expect(dom.container.textContent).toContain('Production')

    // Click open_url action
    const docsBtn = [...dom.container.querySelectorAll('button')].find((b) => b.textContent?.includes('查看文档'))
    await act(async () => { docsBtn?.click() })
    expect(openExternalUrlSpy).toHaveBeenCalledWith('https://example.com/docs')

    // Click "其他…" on same-session card triggers onReply
    const otherBtn = [...dom.container.querySelectorAll('button')].find((b) => b.textContent?.includes('其他…'))
    await act(async () => { otherBtn?.click() })
    expect(onReplySpy).toHaveBeenCalledTimes(1)

    // Tap single-select option
    const canaryBtn = [...dom.container.querySelectorAll('.choice-card-option')].find((b) => b.textContent?.includes('灰度发布')) as HTMLButtonElement | undefined
    await act(async () => { canaryBtn?.click() })

    expect(respondCardSpy).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 'msg-1',
      cardId: 'card-1',
      expectedRevision: 1,
      optionIds: ['canary'],
      clientRequestId: expect.any(String),
    }))
    expect(dom.container.textContent).toContain('已选择：灰度发布')
    expect(dom.container.querySelectorAll('.choice-card-option')).toHaveLength(0)

    await dom.cleanup()
  })

  it('handles 409 conflict & stale state with subsession inline other input', async () => {
    const dom = setupDom()
    const subsessionCard: MessageCard = {
      ...baseCard,
      source: { kind: 'thread', sessionId: 'thread-7', title: '发布流水线', repoName: 'hachimi' },
    }
    const staleState: MessageCardState = {
      cardId: 'card-1',
      status: 'stale',
      revision: 2,
      response: null,
      responseMessageId: null,
      updatedAtMs: 3000,
    }
    respondCardSpy.mockResolvedValueOnce({
      ok: false,
      conflict: true,
      code: 'thread_stale',
      cardState: staleState,
    })

    await dom.render(createElement(ChoiceCard, {
      messageId: 'msg-2',
      card: subsessionCard,
      state: openState,
      onReply: () => {},
    }))

    // Subsession card "其他…" opens inline input instead of main composer reply, and dismisses via Cancel and Escape
    const otherBtn = [...dom.container.querySelectorAll('button')].find((b) => b.textContent?.includes('其他…')) as HTMLButtonElement | undefined
    await act(async () => { otherBtn?.click() })

    let input = dom.container.querySelector('.choice-card-other-input') as HTMLInputElement | null
    expect(input).not.toBeNull()
    expect(document.activeElement).toBe(input)

    // Dismiss via Cancel button
    const cancelBtn = dom.container.querySelector('button[aria-label="取消"]') as HTMLButtonElement | null
    expect(cancelBtn).not.toBeNull()
    await act(async () => { cancelBtn?.click() })
    expect(dom.container.querySelector('.choice-card-other-input')).toBeNull()

    // Re-open and dismiss via Escape key
    const reopenBtn = [...dom.container.querySelectorAll('button')].find((b) => b.textContent?.includes('其他…')) as HTMLButtonElement | undefined
    await act(async () => { reopenBtn?.click() })
    input = dom.container.querySelector('.choice-card-other-input') as HTMLInputElement | null
    expect(input).not.toBeNull()
    await act(async () => {
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(dom.container.querySelector('.choice-card-other-input')).toBeNull()

    // Re-open and submit custom text
    const reopenBtn2 = [...dom.container.querySelectorAll('button')].find((b) => b.textContent?.includes('其他…')) as HTMLButtonElement | undefined
    await act(async () => { reopenBtn2?.click() })
    input = dom.container.querySelector('.choice-card-other-input') as HTMLInputElement | null
    expect(input).not.toBeNull()
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, '先跑完集成测试再发布')
      input?.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const form = dom.container.querySelector('form.choice-card-other-row') as HTMLFormElement | null
    await act(async () => {
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })

    expect(respondCardSpy).toHaveBeenCalledWith(expect.objectContaining({
      otherText: '先跑完集成测试再发布',
    }))
    expect(dom.container.textContent).toContain('子会话已有新进展')

    const openThreadBtn = [...dom.container.querySelectorAll('button')].find((b) => b.textContent?.includes('进入子会话')) as HTMLButtonElement | undefined
    await act(async () => { openThreadBtn?.click() })
    expect(openThreadSpy).toHaveBeenCalledWith('thread-7')

    await dom.cleanup()
  })

  it('supports multi-select checkboxes and 409 other-device conflict message', async () => {
    const dom = setupDom()
    const multiCard: MessageCard = {
      id: 'card-multi',
      title: '选择测试目标',
      choice: {
        mode: 'multi',
        submitLabel: '确认运行',
        options: [
          { id: 'unit', label: '单元测试' },
          { id: 'e2e', label: '端到端测试' },
        ],
      },
    }
    const multiState: MessageCardState = {
      cardId: 'card-multi',
      status: 'open',
      revision: 1,
      response: null,
      responseMessageId: null,
      updatedAtMs: 1000,
    }
    respondCardSpy.mockResolvedValueOnce({
      ok: false,
      conflict: true,
      code: 'card_conflict',
      cardState: {
        cardId: 'card-multi',
        status: 'submitted',
        revision: 2,
        response: { optionIds: ['unit'], summary: '单元测试' },
        responseMessageId: 'msg-other-dev',
        updatedAtMs: 2500,
      },
    })

    await dom.render(createElement(ChoiceCard, {
      messageId: 'msg-3',
      card: multiCard,
      state: multiState,
    }))

    const checkboxes = [...dom.container.querySelectorAll('[role="checkbox"]')] as HTMLButtonElement[]
    expect(checkboxes).toHaveLength(2)
    await act(async () => { checkboxes[0]?.click() })
    await act(async () => { checkboxes[1]?.click() })
    expect(checkboxes[0]?.getAttribute('aria-checked')).toBe('true')
    expect(checkboxes[1]?.getAttribute('aria-checked')).toBe('true')

    const submitBtn = [...dom.container.querySelectorAll('button')].find((b) => b.textContent?.includes('确认运行')) as HTMLButtonElement | undefined
    await act(async () => { submitBtn?.click() })

    expect(respondCardSpy).toHaveBeenCalledWith(expect.objectContaining({
      cardId: 'card-multi',
      optionIds: ['unit', 'e2e'],
    }))
    expect(dom.container.textContent).toContain('已在另一设备选择：单元测试')

    await dom.cleanup()
  })

  it('hides duplicate source thread chip when card source matches threadCheckin and does not steal focus from card clicks', async () => {
    const dom = setupDom()
    const checkinCard: MessageCard = {
      id: 'card-checkin',
      source: { kind: 'thread', sessionId: 'thread-42', title: '富消息联调子会话' },
      title: '子会话等待你拍板',
      choice: {
        mode: 'multi',
        options: [
          { id: 'a', label: '方案 A' },
          { id: 'b', label: '方案 B' },
        ],
      },
    }
    const otherThreadCard: MessageCard = {
      id: 'card-other-thread',
      source: { kind: 'thread', sessionId: 'thread-99', title: '其他子会话' },
      title: '关联子会话',
    }
    const checkinMessage: MessageV2 = {
      id: 'msg-checkin-card',
      sessionId: 'primary',
      turnId: null,
      seq: 7,
      localId: null,
      role: 'assistant',
      text: '子会话等待你拍板。',
      attachments: [],
      createdAtMs: 1_700_000_000_000,
      threadCheckin: {
        threadSessionId: 'thread-42',
        threadTitle: '富消息联调子会话',
        category: 'decision',
        summary: '请选择方案',
        repoName: null,
        branchLabel: null,
        resolvedAtMs: null,
        resolvedReason: null,
      },
      cards: [checkinCard, otherThreadCard],
      cardStates: [{
        cardId: 'card-checkin',
        status: 'open',
        revision: 1,
        response: null,
        responseMessageId: null,
        updatedAtMs: 1_700_000_000_000,
      }],
    }

    await dom.render(createElement(ThreadMessage, {
      message: checkinMessage,
      version: 1,
      speaking: false,
      onReply: () => {},
    }))

    // Message bubble displays the thread checkin header once, while matching card hides its redundant source chip
    expect(dom.container.querySelectorAll('.thread-checkin-source')).toHaveLength(1)
    const matchingSection = dom.container.querySelector('section[data-card-id="card-checkin"]')
    const otherSection = dom.container.querySelector('section[data-card-id="card-other-thread"]')
    expect(matchingSection?.querySelector('.choice-card-source')).toBeNull()
    expect(otherSection?.querySelector('.choice-card-source')).not.toBeNull()

    // Mousedown on checkbox inside unfocused .thread-bubble must NOT focus .thread-bubble
    const bubble = dom.container.querySelector('.thread-bubble') as HTMLElement | null
    expect(bubble).not.toBeNull()
    const focusSpy = vi.spyOn(bubble!, 'focus')
    const checkbox = matchingSection?.querySelector('[role="checkbox"]') as HTMLButtonElement | null
    expect(checkbox).not.toBeNull()
    await act(async () => {
      checkbox?.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true }))
      checkbox?.click()
    })
    expect(focusSpy).not.toHaveBeenCalled()
    expect(checkbox?.getAttribute('aria-checked')).toBe('true')

    await dom.cleanup()
  })
})
