import { isIP } from 'node:net'

const privateHost = /(?:\b(?:localhost|intranet)\b|\b[\w-]+\.(?:local|internal|localhost|localdomain|lan|corp|home|test|invalid|example|onion|arpa)(?![.\w-])|\b(?:\d{1,3}\.){3}\d{1,3}\b)/iu
const email = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]{1,128}@[\p{L}\p{N}.-]{1,255}/gu
const secretToken = /(?<![A-Za-z0-9_-])(?:(?:sk|pk|rk)-(?:proj-|live-|test-|ant-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?|AKIA[0-9A-Z]{16}|hch_dev_[\w-]{20,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-fA-F\d]{32,}|(?=[A-Za-z0-9_]*[A-Za-z])(?=[A-Za-z0-9_]*\d)[A-Za-z0-9_]{32,}|(?=[A-Za-z0-9_]*[A-Z])(?=[A-Za-z0-9_]*[a-z])[A-Za-z0-9_]{32,})(?![A-Za-z0-9_-])/gu
const urlPattern = /(?:https?:\/\/|www\.)[^\s<>"'\[\](){}|（）【】「」『』，。！？；：、]+/giu
const privateProvider = /(?:^|\.)slack\.com$|^(?:docs|drive)\.google\.com$/iu
const wordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' })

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

export function cleanHttpsPublicUrl(input: string) {
  if (!/^https:/iu.test(input)) return
  const url = cleanPublicUrl(input)
  return url?.startsWith('https:') ? url : undefined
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
  return !privateHost.test(text) && !text.includes('[已隐藏]')
    && text.replace(email, '') === text && text.replace(secretToken, '') === text
    && !/\b(?:hch_dev_[\w-]{43}|[A-Za-z0-9]{48,})\b/u.test(text)
}

const normalized = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const twoPartCompound = /(?<![\p{L}\p{N}-])([a-z0-9]+)-([a-z0-9]+)(?![\p{L}\p{N}-])/giu

function isLongPrivateClause(rawQuery: string, phrase: string) {
  if (phrase.length < 24) return false
  const raw = rawQuery.normalize('NFKC').toLowerCase()
  const segmented = normalized(raw.replace(twoPartCompound, '$1$2'))
  let words = 0
  for (const { isWordLike } of wordSegmenter.segment(segmented)) {
    if (isWordLike) words++
  }
  return words >= 4
}

export function copiesPrivateText(query: string, sources: readonly string[]) {
  const phrase = normalized(query)
  if (!isLongPrivateClause(query, phrase)) return false
  return sources.some((source) => {
    const excerpts = [
      ...source.split(/[\r\n。！!?]/u),
      ...Array.from(source.matchAll(/["“「『《]([^"”」』》]+)["”」』》]/gu), (match) => match[1]!),
    ]
    return excerpts.some((excerpt) => normalized(excerpt) === phrase)
      || (' ' + normalized(source) + ' ').includes(' ' + phrase + ' ')
  })
}
