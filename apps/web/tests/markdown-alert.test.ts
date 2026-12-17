// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttachmentV2 } from '@hachimi/protocol'
import { setLanguagePreference } from '../src/framework/i18n/index.ts'
import { AssistantMarkdown } from '../src/product/AssistantMarkdown.tsx'
import { extractMarkdownAlert } from '../src/product/MarkdownAlert.tsx'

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

beforeEach(() => {
  setLanguagePreference('zh-CN')
  document.body.innerHTML = ''
})

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('extractMarkdownAlert', () => {
  it('detects GitHub alert blockquotes with remark-breaks, inline text, custom p components, and multi-paragraph bodies', () => {
    const withBreak = extractMarkdownAlert([
      '\n',
      createElement('p', { key: 'p1' }, '[!TIP]', createElement('br', { key: 'br' }), '优先保留本地缓存'),
      '\n',
    ])
    expect(withBreak?.kind).toBe('tip')
    expect(withBreak?.content).toHaveLength(3)

    const inline = extractMarkdownAlert(createElement('p', null, '[!WARNING] 注意检查端口占用'))
    expect(inline?.kind).toBe('warning')

    function CustomParagraph({ children }: { node?: { tagName?: string }; children?: React.ReactNode }) {
      return createElement('p', null, children)
    }
    const customP = extractMarkdownAlert(
      createElement(CustomParagraph, { node: { tagName: 'p' } }, '[!NOTE]', createElement('br'), '来自自定义段落组件'),
    )
    expect(customP?.kind).toBe('note')
    expect(customP?.content).toHaveLength(1)

    const multiParagraph = extractMarkdownAlert([
      createElement('p', { key: 'p1' }, '[!IMPORTANT]'),
      createElement('p', { key: 'p2' }, '第二段正文'),
    ])
    expect(multiParagraph?.kind).toBe('important')
    expect(multiParagraph?.content).toHaveLength(1)
  })

  it('leaves ordinary blockquotes untouched', () => {
    expect(extractMarkdownAlert(createElement('p', null, '普通引用文本'))).toBeNull()
    expect(extractMarkdownAlert(createElement('p', null, '[!UNKNOWN] 未知类型'))).toBeNull()
  })
})

describe('AssistantMarkdown GitHub alert rendering', () => {
  it('renders GitHub [!TIP] alerts through default AssistantMarkdown and quote mode with title and bold body', async () => {
    const dom = setupDom()
    const markdown = '> [!TIP]\n> **安全与隐私合规**：先在测试环境确认权限边界。'

    await dom.render(createElement(AssistantMarkdown, { text: markdown }))

    const tip = dom.container.querySelector('.markdown-alert[data-alert="tip"]')
    expect(tip).not.toBeNull()
    expect(dom.container.querySelector('blockquote')).toBeNull()
    expect(tip?.querySelector('.markdown-alert-title')?.textContent).toBe('提示')
    expect(tip?.querySelector('.markdown-alert-body')?.textContent?.trim()).toBe('安全与隐私合规：先在测试环境确认权限边界。')
    expect(tip?.querySelector('.markdown-alert-body strong')?.textContent).toBe('安全与隐私合规')

    // Quote mode (uses quoteMarkdownComponents without custom p) also renders cleanly
    await dom.render(createElement(AssistantMarkdown, { text: markdown, quote: true }))
    const quoteTip = dom.container.querySelector('.markdown-alert[data-alert="tip"]')
    expect(quoteTip).not.toBeNull()
    expect(quoteTip?.querySelector('.markdown-alert-title')?.textContent).toBe('提示')
    expect(quoteTip?.querySelector('.markdown-alert-body strong')?.textContent).toBe('安全与隐私合规')

    // Ordinary blockquote remains <blockquote>
    await dom.render(createElement(AssistantMarkdown, { text: '> 普通引用内容' }))
    expect(dom.container.querySelector('.markdown-alert')).toBeNull()
    expect(dom.container.querySelector('blockquote')?.textContent?.trim()).toBe('普通引用内容')

    await dom.cleanup()
  })

  it('preserves StableMarkdownParagraph block-attachment handling inside GitHub alerts', async () => {
    const dom = setupDom()
    const htmlAtt: AttachmentV2 = {
      id: 'att-alert-widget',
      name: 'panel.html',
      mediaType: 'text/html; charset=utf-8',
      url: '/api/attachments/att-alert-widget',
    }
    const markdown = '> [!NOTE]\n> [看板](/api/attachments/att-alert-widget "agent-embed")'

    await dom.render(createElement(AssistantMarkdown, { text: markdown, attachments: [htmlAtt], version: 1 }))

    const alert = dom.container.querySelector('.markdown-alert[data-alert="note"]')
    expect(alert).not.toBeNull()
    const widget = alert?.querySelector('.widget-frame[data-widget-mode="inline"]')
    expect(widget).not.toBeNull()
    expect(widget?.closest('p')).toBeNull()

    await dom.cleanup()
  })
})
