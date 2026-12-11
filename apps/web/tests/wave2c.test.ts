import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { linkedFile } from '../src/framework/components/message-links.ts'
import { prepareAttachment } from '../src/framework/components/attachment-files.ts'
import { VncKeyboard, vncKeys } from '../src/framework/components/VncKeyboard.tsx'
import { isExternalUrl } from '../src/framework/native/external-url.ts'
import { AssistantMarkdown, resolveMessageAttachment, rewriteLocalReportLinks } from '../src/product/AssistantMarkdown.tsx'

describe('Wave 2C platform input', () => {
  it('matches legacy and encoded report references to authenticated attachment URLs', () => {
    const name = '项目复盘 周五.md'
    const file = { id: 'test', name, mediaType: 'text/markdown', url: '/api/attachments/test' }
    for (const path of [name, './reports/' + name, '/reports/' + name, 'reports/' + name, file.url]) {
      expect(linkedFile([file], path)).toBe(file)
      expect(linkedFile([file], encodeURIComponent(path))).toBe(file)
    }
    for (const url of ['https://external.test/reports/' + name, '%e0%a', './reports/../' + name, './reports/else.md']) {
      expect(linkedFile([file], url)).toBeUndefined()
    }
  })

  it('recognizes web and email schemes without treating internal paths as external', () => {
    for (const url of ['https://cloud.example', 'http://cloud.example', 'mailto:team@example.test']) expect(isExternalUrl(url)).toBe(true)
    for (const url of ['reports/a.md', 'data:text/html,hello', 'file:///tmp/file']) expect(isExternalUrl(url)).toBe(false)
  })

  it('normalizes browser-reported code MIME types without changing the file contents', async () => {
    const source = 'export const source = "报告"\n'
    const file = new File([source], 'test.ts', { type: 'video/mp2t' })
    const normalized = await prepareAttachment(file, new AbortController().signal)
    expect(normalized.name).toBe(file.name)
    expect(normalized.type).toBe('text/plain')
    expect(await normalized.text()).toBe(source)
  })

  it('converts Unicode codepoints and CRLF to RFB keysyms', () => {
    expect(vncKeys('A字\r\n🧪é\n')).toEqual([65, 0x01005b57, 0xff0d, 0x0101f9ea, 233, 0xff0d])
    expect(VncKeyboard).toBeTypeOf('function')
  })

  it('resolves scoped/local report links to unique attachments and never renders empty href anchors', () => {
    const file = { id: 'rep-1', name: 'summary.md', mediaType: 'text/markdown', url: '/api/attachments/rep-1' }
    const duplicateA = { id: 'rep-a', name: 'dup.md', mediaType: 'text/markdown', url: '/api/attachments/rep-a' }
    const duplicateB = { id: 'rep-b', name: 'dup.md', mediaType: 'text/markdown', url: '/api/attachments/rep-b' }

    expect(resolveMessageAttachment([file], 'reports/turn-1/summary.md')).toBe(file)
    expect(resolveMessageAttachment([file], './reports/turn-1/summary.md')).toBe(file)
    expect(resolveMessageAttachment([file], 'reports/../secret/summary.md')).toBeUndefined()
    expect(resolveMessageAttachment([file], '%e0%a')).toBeUndefined()
    expect(resolveMessageAttachment([duplicateA, duplicateB], 'reports/turn-1/dup.md')).toBeUndefined()

    const raw = [
      'Inline [A](reports/turn-1/summary.md)',
      'File [B](file:///tmp/reports/turn-1/summary.md)',
      'Sandbox [C](sandbox:/workspace/reports/summary.md)',
      'Missing [D](file:///tmp/reports/missing.md)',
      'Danger [E](javascript:alert(1))',
      'Code `file:///tmp/reports/turn-1/summary.md`',
      '',
      '[ref]: sandbox:/tmp/reports/summary.md',
      'Ref [F][ref]',
    ].join('\n\n')
    const rewritten = rewriteLocalReportLinks(raw, [file])
    expect(rewritten).toContain('`file:///tmp/reports/turn-1/summary.md`')
    expect(rewritten).toContain('[ref]: /api/attachments/rep-1')

    const html = renderToStaticMarkup(createElement(AssistantMarkdown, {
      text: raw,
      attachments: [file],
      download: async () => undefined,
    }))
    expect(html).not.toContain('href=""')
    expect(html).not.toContain('javascript:')
    expect(html).toContain('<button type="button"')
    expect(html).toContain('>A</button>')
    expect(html).toContain('>B</button>')
    expect(html).toContain('>C</button>')
    expect(html).toContain('>F</button>')
    expect(html).toContain('<span>D</span>')
    expect(html).toContain('<span>E</span>')
  })
})
