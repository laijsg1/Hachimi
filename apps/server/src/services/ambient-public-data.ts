import { isIP } from 'node:net'

const privateHost = /(?:\b(?:localhost|intranet)\b|\b[\w-]+\.(?:local|internal|localhost|localdomain|lan|corp|home|test|invalid|example|onion|arpa)(?![.\w-])|\b(?:\d{1,3}\.){3}\d{1,3}\b)/iu
const email = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]{1,128}@[\p{L}\p{N}.-]{1,255}/gu
const secretToken = /\b(?:[a-fA-F\d]{32,}|(?=[\w-]{24,}\b)(?=[\w-]*\d)[\w-]+|(?=[A-Za-z_+-]*[A-Z])(?=[A-Za-z_+-]*[a-z])[A-Za-z_+-]{40,})\b/gu
const urlPattern = /(?:https?:\/\/|www\.)[^\s<>"'\[\](){}|「」【】，。；]+/giu
const privateProvider = /(?:^|\.)slack\.com$|^(?:docs|drive)\.google\.com$/iu

export function cleanPublicUrl(input: string, keepDiscussionId = false) {
  const value = input.replace(/[.,;!?]+$/u, '')
  try {
    const url = new URL(/^www\./iu.test(value) ? 'https://' + value : value)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port
      || !url.hostname.includes('.') || isIP(url.hostname) || privateHost.test(url.hostname.replace(/\.$/u, '')) || privateProvider.test(url.hostname.replace(/\.$/u, ''))) return
    const itemId = keepDiscussionId && url.hostname === 'news.ycombinator.com' && url.pathname === '/item' && url.searchParams.get('id')
    url.search = ''
    url.hash = ''
    if (itemId && /^\d{1,12}$/u.test(itemId)) url.searchParams.set('id', itemId)
    return url.href
  } catch {
    return
  }
}

export function projectAmbientText(text: string, redact: (text: string) => string) {
  const withoutQueries = text.replace(urlPattern, (raw) => {
    const url = cleanPublicUrl(raw)
    if (!url || redact(decodeURIComponentSafe(url)) !== decodeURIComponentSafe(url)) return '[链接已隐藏]'
    return url
  })
  return redact(withoutQueries).replace(email, '[已隐藏]').replace(secretToken, '[已隐藏]')
}

function decodeURIComponentSafe(value: string) {
  try { return decodeURIComponent(value) } catch { return value }
}

export function safeSearchText(text: string) {
  return !privateHost.test(text) && !text.includes('[已隐藏]') && text.replace(secretToken, '') === text
    && !/\b(?:hch_dev_[\w-]{43}|[A-Za-z0-9]{48,})\b/u.test(text)
}

const normalized = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

export function copiesPrivateText(query: string, sources: readonly string[]) {
  const phrase = normalized(query)
  return sources.some((source) => {
    const excerpts = [...source.split(/[\r\n。！!?]/u), ...Array.from(source.matchAll(/["“「『]([^"”」』]+)["”」』]/gu), (match) => match[1]!)]
    return excerpts.some((excerpt) => normalized(excerpt) === phrase)
      || (phrase.split(' ').length >= 5 && (' ' + normalized(source) + ' ').includes(' ' + phrase + ' '))
  })
}
