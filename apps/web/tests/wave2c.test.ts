import { describe, expect, it } from 'vitest'
import { linkedFile } from '../src/framework/components/message-links.ts'
import { prepareAttachment } from '../src/framework/components/attachment-files.ts'
import { vncKeys } from '../src/framework/components/VncKeyboard.tsx'
import { isExternalUrl } from '../src/framework/native/external-url.ts'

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
  })
})
