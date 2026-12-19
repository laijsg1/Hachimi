import { isIP } from 'node:net'

const privateHost = /(?:\b(?:localhost|intranet)\b|\b[\w-]+\.(?:local|internal|localhost|localdomain|lan|corp|home|test|invalid|example|onion|arpa)(?![.\w-])|\b(?:\d{1,3}\.){3}\d{1,3}\b)/iu
const privateAlertHost = /(?:\b(?:localhost|intranet)\b|\b[\w-]+\.(?:local|internal|localhost|localdomain|lan|corp|home|onion|arpa)(?![.\w-])|\b(?:\d{1,3}\.){3}\d{1,3}\b)/iu
const email = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]{1,128}@[\p{L}\p{N}.-]{1,255}/gu
const secretToken = /(?<![A-Za-z0-9_-])(?:(?:sk|pk|rk)-(?:proj-|live-|test-|ant-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?|AKIA[0-9A-Z]{16}|hch_dev_[\w-]{20,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-fA-F\d]{32,}|(?=[A-Za-z0-9_]*[A-Za-z])(?=[A-Za-z0-9_]*\d)[A-Za-z0-9_]{32,}|(?=[A-Za-z0-9_]*[A-Z])(?=[A-Za-z0-9_]*[a-z])[A-Za-z0-9_]{32,})(?![A-Za-z0-9_-])/gu
const privateAlertSecretToken = /(?<![A-Za-z0-9_-])(?:(?:sk|pk|rk)-(?:proj-|live-|test-|ant-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?|AKIA[0-9A-Z]{16}|hch_dev_[\w-]{20,})(?![A-Za-z0-9_-])/gu
const privateAlertSecretTokenCheck = /(?<![A-Za-z0-9_-])(?:(?:sk|pk|rk)-(?:proj-|live-|test-|ant-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?|AKIA[0-9A-Z]{16}|hch_dev_[\w-]{20,})(?![A-Za-z0-9_-])/u
export const sensitiveQueryKey = /(?:^|[-_])(?:amz|goog|token|sig|signature|key|auth|secret|code|password|passwd|credential|session|sid|jwt|ticket|policy|expires)/iu
const urlPattern = /(?:https?:\/\/|www\.)[^\s<>"'\[\](){}|（）【】「」『』，。！？；：、]+/giu
const markdownLinkPattern = /\[([^\]\n]+)\]\(\s*([^)\s]+)\s*\)/gu
const markdownImagePattern = /!\[([^\]\n]*)\]\([^)\n]*\)/gu
const angleUrlPattern = /<((?:https?:\/\/|www\.)[^>\s]+)>/giu
const angleEmailPattern = /<([^\s<>@]+@[^\s<>@]+)>/gu
const dangerousTagOrDecl = /<\/?[a-z][a-z0-9:_-]*(?:\s[^<>]*>|\/?>|\s+[a-z_:@][a-z0-9_.:-]*\s*=|\/)|<[!?]/iu
const dangerousAngleScheme = /<(?!https?:\/\/|www\.|[^\s<>@]+@[^\s<>@]+>)[a-z][a-z0-9+.-]{1,31}:[^\s<>]*>/iu
const dangerousMarkdownRef = /!\[|\]\[|(?:^|\n)[\s>]*\[[^\]]+\]:|\]\s*\(\s*(?!https?:\/\/|www\.)/iu
const privateProvider = /(?:^|\.)slack\.com$|^(?:docs|drive)\.google\.com$/iu
const wordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' })

function isPrivateIpOrHost(hostname: string) {
  const clean = hostname.replace(/^\[|\]$/gu, '').replace(/\.$/u, '').toLowerCase()
  if (!clean || !clean.includes('.') || isIP(clean) || privateAlertHost.test(clean)) return true
  return false
}

export function cleanPrivateAlertUrl(input: string, redact?: (text: string) => string) {
  const value = input.trim().replace(/[.,;!?]+$/u, '')
  try {
    const url = new URL(/^www\./iu.test(value) ? 'https://' + value : value)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return
    if (isPrivateIpOrHost(url.hostname)) return
    url.hash = ''
    for (const key of [...url.searchParams.keys()]) {
      const val = url.searchParams.get(key) ?? ''
      if (sensitiveQueryKey.test(key) || privateAlertSecretTokenCheck.test(val) || (redact && redact(val) !== val)) {
        url.searchParams.delete(key)
      }
    }
    const href = url.href
    if (redact && redact(decodeURIComponentSafe(href)) !== decodeURIComponentSafe(href)) return
    return href
  } catch {
    return
  }
}

export function extractAlertUrls(texts: readonly (string | undefined)[]) {
  const urls = new Set<string>()
  for (const text of texts) {
    if (!text) continue
    for (const match of text.matchAll(urlPattern)) {
      const cleaned = cleanPrivateAlertUrl(match[0])
      if (cleaned) urls.add(cleaned)
    }
  }
  return urls
}

function toAllowedUrlSet(allowedUrls?: ReadonlySet<string> | readonly string[]) {
  if (!allowedUrls) return undefined
  const set = new Set<string>()
  for (const raw of allowedUrls) {
    const cleaned = cleanPrivateAlertUrl(raw)
    if (cleaned) set.add(cleaned)
  }
  return set
}

function normalizePathname(pathname: string) {
  return pathname.length > 1 ? pathname.replace(/\/+$/u, '') : pathname
}

function docsDocumentId(url: URL) {
  return /^\/document\/d\/([A-Za-z0-9_-]+)/u.exec(url.pathname)?.[1]
}

function queryParamsSubset(candidate: URL, allowed: URL) {
  for (const [key, value] of candidate.searchParams.entries()) {
    if (!allowed.searchParams.getAll(key).includes(value)) return false
  }
  return true
}

function urlMatchesAllowed(candidate: string, allowed: ReadonlySet<string>) {
  if (allowed.has(candidate)) return true
  let candUrl: URL
  try {
    candUrl = new URL(candidate)
  } catch {
    return false
  }
  const candPath = normalizePathname(candUrl.pathname)
  const candDocId = candUrl.hostname.toLowerCase() === 'docs.google.com' ? docsDocumentId(candUrl) : undefined
  for (const raw of allowed) {
    let allowedUrl: URL
    try {
      allowedUrl = new URL(raw)
    } catch {
      continue
    }
    if (candUrl.origin !== allowedUrl.origin) continue
    if (!queryParamsSubset(candUrl, allowedUrl)) continue
    if (candPath === normalizePathname(allowedUrl.pathname)) return true
    if (candDocId && docsDocumentId(allowedUrl) === candDocId) return true
  }
  return false
}

export function hasDangerousAlertMarkup(text: string, allowedUrls?: ReadonlySet<string> | readonly string[]) {
  const withoutAngleAllowedShapes = text.replace(angleUrlPattern, ' ').replace(angleEmailPattern, ' ')
  if (dangerousTagOrDecl.test(withoutAngleAllowedShapes) || dangerousAngleScheme.test(text) || dangerousMarkdownRef.test(text)) {
    return true
  }
  const allowed = toAllowedUrlSet(allowedUrls)
  if (!allowed) {
    return /\]\s*\(/u.test(text) || /<(?:https?:\/\/|www\.)[^>\s]+>/iu.test(text)
  }
  for (const match of text.matchAll(markdownLinkPattern)) {
    const cleaned = cleanPrivateAlertUrl(match[2]!)
    if (!cleaned || !urlMatchesAllowed(cleaned, allowed)) return true
  }
  for (const match of text.matchAll(angleUrlPattern)) {
    const cleaned = cleanPrivateAlertUrl(match[1]!)
    if (!cleaned || !urlMatchesAllowed(cleaned, allowed)) return true
  }
  const withoutMdAndAngle = text.replace(markdownLinkPattern, ' ').replace(angleUrlPattern, ' ')
  for (const match of withoutMdAndAngle.matchAll(urlPattern)) {
    const cleaned = cleanPrivateAlertUrl(match[0])
    if (!cleaned || !urlMatchesAllowed(cleaned, allowed)) return true
  }
  return false
}

export function sanitizePrivateAlertText(
  text: string,
  redact: (text: string) => string,
  options?: { allowedUrls?: ReadonlySet<string> | readonly string[] },
) {
  const allowed = toAllowedUrlSet(options?.allowedUrls)
  let next = text
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, ' ')
    .replace(angleEmailPattern, '$1')
    .replace(markdownImagePattern, (_all, alt: string) => alt.trim())
    .replace(markdownLinkPattern, (_all, label: string, rawUrl: string) => {
      const cleaned = cleanPrivateAlertUrl(rawUrl, redact)
      if (!cleaned || (allowed && !urlMatchesAllowed(cleaned, allowed))) return label.trim()
      return `${label.trim()} (${cleaned})`
    })
    .replace(angleUrlPattern, (_all, rawUrl: string) => {
      const cleaned = cleanPrivateAlertUrl(rawUrl, redact)
      if (!cleaned || (allowed && !urlMatchesAllowed(cleaned, allowed))) return '[链接已隐藏]'
      return cleaned
    })
    .replace(/<\/?[a-z][a-z0-9:_-]*(?:\s[^<>]*>|\/?>)/giu, ' ')

  next = next.replace(urlPattern, (raw) => {
    const cleaned = cleanPrivateAlertUrl(raw, redact)
    if (!cleaned || (allowed && !urlMatchesAllowed(cleaned, allowed))) return '[链接已隐藏]'
    return cleaned
  })

  return redact(next)
    .replace(privateAlertSecretToken, '[已隐藏]')
    .replace(/[ \t]+/gu, ' ')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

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
