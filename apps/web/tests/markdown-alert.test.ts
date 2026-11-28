import { createElement } from 'react'
import { describe, expect, it } from 'vitest'
import { extractMarkdownAlert } from '../src/product/MarkdownAlert.tsx'

describe('extractMarkdownAlert', () => {
  it('detects GitHub alert blockquotes with remark-breaks, inline text, and multi-paragraph bodies', () => {
    const withBreak = extractMarkdownAlert([
      '\n',
      createElement('p', { key: 'p1' }, '[!TIP]', createElement('br', { key: 'br' }), '优先保留本地缓存'),
      '\n',
    ])
    expect(withBreak?.kind).toBe('tip')
    expect(withBreak?.content).toHaveLength(3)

    const inline = extractMarkdownAlert(createElement('p', null, '[!WARNING] 注意检查端口占用'))
    expect(inline?.kind).toBe('warning')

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
