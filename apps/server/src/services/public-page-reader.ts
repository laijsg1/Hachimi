import sax from 'sax'
import { limitBytes } from '../db/context-text.ts'
import { OutboundError, outboundUrl } from '../security/outbound-http.ts'
import type { OutboundHttp } from '../security/outbound-http.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { withRedactor } from './connector-redaction.ts'
import { WorkbenchError } from './workbench-error.ts'

const ignored = new Set(['head', 'script', 'style', 'template', 'svg'])
const headTags = new Set(['head', 'title', 'base', 'link', 'meta', 'style', 'script', 'noscript', 'template'])
const block = new Set(['address', 'article', 'aside', 'blockquote', 'br', 'dd', 'div', 'dl', 'dt', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'p', 'pre', 'section', 'table', 'td', 'th', 'tr'])
const outputBytes = 48 * 1024

function textFromHtml(html: string) {
  const htmlParser = sax.parser(false, { lowercase: true })
  const skip: string[] = []
  const title: string[] = []
  const text: string[] = []
  let inTitle = false
  htmlParser.onopentag = ({ name }) => {
    if (skip.at(-1) === 'head' && !headTags.has(name)) {
      skip.pop()
      inTitle = false
    }
    if (name === 'title' && skip.at(-1) === 'head') inTitle = true
    if (ignored.has(name)) skip.push(name)
    if (!skip.length && block.has(name)) text.push('\n')
  }
  htmlParser.onclosetag = (name) => {
    if (name === 'title') inTitle = false
    if (skip.at(-1) === name) skip.pop()
    if (!skip.length && block.has(name)) text.push('\n')
  }
  htmlParser.ontext = (value) => {
    if (inTitle) title.push(value)
    else if (!skip.length) text.push(value.replace(/\s+/gu, ' '))
  }
  htmlParser.write(html).close()
  return {
    title: title.join('').replace(/\s+/gu, ' ').trim(),
    text: text.join('').split('\n').map((line) => line.trim()).filter(Boolean).join('\n'),
  }
}

export function createPublicPageReader(outbound: OutboundHttp, vault: VaultStore, credentials: readonly string[]) {
  const scrub = <T>(use: (redact: (text: string) => string) => T) => withRedactor(vault, use, { credentials, allowUnconfigured: true })
  return async function readPublicPage(rawUrl: string, offsetBytes = 0, signal?: AbortSignal) {
    try {
      const url = outboundUrl(rawUrl.split('#', 1)[0]!)
      let pathname: string
      try {
        pathname = decodeURIComponent(url.pathname)
      } catch (error) {
        if (error instanceof URIError) throw new WorkbenchError(400, '公开页面读取地址包含无效编码')
        throw error
      }
      scrub((redact) => {
        const parts = [rawUrl, pathname, ...[...url.searchParams].flat()]
        if (parts.some((part) => redact(part) !== part)) throw new WorkbenchError(400, '公开页面读取地址不能包含凭据')
      })
      const { status, body, headers } = await outbound(url.href, {
        signal, totalTimeoutMs: 12_000, maxResponseBytes: 1024 * 1024,
        headers: { accept: 'text/html, application/xhtml+xml, text/plain;q=0.9' },
      })
      if (status < 200 || status >= 300) throw new WorkbenchError(502, '公开页面返回 HTTP ' + status)
      const type = headers['content-type'] ?? ''
      const mediaType = type.split(';', 1)[0]?.trim().toLowerCase()
      if (mediaType !== 'text/html' && mediaType !== 'application/xhtml+xml' && mediaType !== 'text/plain') {
        throw new WorkbenchError(415, '页面未提供可直接读取的 HTML 或纯文本，可使用浏览器检查该来源')
      }
      const charset = /;\s*charset\s*=\s*["']?([^"';\s]+)/iu.exec(type)?.[1]
      let decoder: TextDecoder
      try {
        decoder = new TextDecoder(charset)
      } catch {
        decoder = new TextDecoder()
      }
      const decoded = decoder.decode(body)
      const { title, text } = mediaType === 'text/plain' ? { title: '', text: decoded.trim() } : textFromHtml(decoded)
      return scrub((redact) => {
        const clean = Buffer.from(redact(text))
        if (clean.length === 0) throw new WorkbenchError(422, '页面没有可直接读取的文字，可使用浏览器检查动态内容')
        if (offsetBytes >= clean.length || (clean[offsetBytes]! & 0xc0) === 0x80) {
          throw new WorkbenchError(400, '请使用上次读取结果中的 nextOffsetBytes 继续读取')
        }
        const content = limitBytes(clean.subarray(offsetBytes).toString('utf8'), outputBytes)
        const next = offsetBytes + Buffer.byteLength(content)
        const truncated = next < clean.length
        return { source: redact(url.href), title: limitBytes(redact(title), 1024), text: content, truncated,
          ...(truncated && { nextOffsetBytes: next }) }
      })
    } catch (error) {
      if (error instanceof WorkbenchError) throw error
      signal?.throwIfAborted()
      if (error instanceof OutboundError && error.code === 'outbound_redirect') {
        throw new WorkbenchError(502, '公开页面发生重定向，出于安全策略无法直接跟随，可使用浏览器检查该来源')
      }
      if (error instanceof OutboundError && error.code === 'outbound_response_limit') {
        throw new WorkbenchError(502, '公开页面内容超过直接读取上限，可使用浏览器检查该来源')
      }
      throw new WorkbenchError(502, '无法直接读取公开页面，可使用浏览器检查该来源')
    }
  }
}
