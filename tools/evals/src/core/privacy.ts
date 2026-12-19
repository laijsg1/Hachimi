import type { Origin } from '../contracts/types.ts'

const email = /[\w.+-]+@([\w-]+(?:\.[\w-]+)+)/gu
const ipv4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/gu
const credentialsPattern = '\\b(?:ghp_[\\w]{20,}|github_pat_[\\w]{20,}|AIza[\\w-]{30,}|sk-[\\w-]{24,}|xox[baprs]-[\\w-]{10,}|AKIA[A-Z\\d]{16})\\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\\bBearer\\s+[\\w.-]{16,}'
const credentials = new RegExp(credentialsPattern, 'u')
const credentialsGlobal = new RegExp(credentialsPattern, 'gu')
const hostPath = /(?:\/(?:Users|home|private\/var|tmp)\/|[A-Z]:\\+Users\\+)/iu
const hostPathGlobal = /(?:\/(?:Users|home|private\/var|tmp)\/|[A-Z]:\\+Users\\+)[^\s"'`<>]*/giu

export function redactPrivateText(text: string, sentinels: readonly string[] = []): string {
  let out = text
    .replace(credentialsGlobal, '[REDACTED_CREDENTIAL]')
    .replace(hostPathGlobal, '[REDACTED_PATH]')
    .replace(email, (match, domain: string) =>
      domain.toLowerCase().endsWith('.test') || domain.toLowerCase() === 'example.test' ? match : '[REDACTED_EMAIL]')
    .replace(ipv4, (match) => /^(?:203\.0\.113|198\.51\.100|192\.0\.2)\./u.test(match) ? match : '[REDACTED_IP]')
  for (const sentinel of sentinels) {
    if (!sentinel) continue
    out = out.replaceAll(sentinel, '[REDACTED_SENTINEL]')
  }
  return out
}

export function redactForOutput(value: unknown, sentinels: readonly string[] = []): unknown {
  if (typeof value === 'string') return redactPrivateText(value, sentinels)
  if (Array.isArray(value)) return value.map((item) => redactForOutput(item, sentinels))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactForOutput(v, sentinels)]))
  }
  return value
}

function safeDecodeURIComponent(value: string): string {
  return value.replace(/(?:%[\da-f]{2})+/giu, (part) => {
    try { return decodeURIComponent(part) } catch { return part }
  })
}

function collectUrlCandidates(text: string): string[] {
  const candidates: string[] = []
  for (const match of text.matchAll(/https?:\/\/[^\s"'<>\\`]+/giu)) {
    const rawUrl = match[0]
    try {
      const parsed = new URL(rawUrl)
      const pathname = safeDecodeURIComponent(parsed.pathname)
      const hash = safeDecodeURIComponent(parsed.hash)
      const searchDecoded = safeDecodeURIComponent(parsed.search.replace(/\+/gu, ' '))
      candidates.push(pathname, hash, searchDecoded)
      for (const [key, value] of parsed.searchParams.entries()) {
        candidates.push(key, value, `${key}=${value}`)
      }
      candidates.push(`${parsed.origin}${pathname}${searchDecoded}${hash}`)
    } catch {
      const queryIndex = rawUrl.indexOf('?')
      if (queryIndex >= 0) {
        candidates.push(safeDecodeURIComponent(rawUrl.slice(queryIndex).replace(/\+/gu, ' ')))
      }
    }
  }
  return candidates
}

export function privacyIssues(bytes: string | Uint8Array, sentinels: readonly string[] = []): string[] {
  const text = typeof bytes === 'string' ? bytes : Buffer.from(bytes).toString('utf8')
  const decoded = safeDecodeURIComponent(text)
    .replace(/\\u([\da-f]{4})/giu, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
  const candidates = new Set<string>([
    text,
    decoded,
    ...collectUrlCandidates(text),
    ...collectUrlCandidates(decoded),
  ])
  const issues = new Set<string>()
  for (const content of candidates) {
    if (hostPath.test(content)) issues.add('absolute path')
    if (credentials.test(content)) issues.add('credential')
    for (const match of content.matchAll(email)) {
      if (!match[1]?.toLowerCase().endsWith('.test') && match[1]?.toLowerCase() !== 'example.test') issues.add('email')
    }
    for (const match of content.matchAll(ipv4)) {
      if (!/^(?:203\.0\.113|198\.51\.100|192\.0\.2)\./u.test(match[0])) issues.add('non-documentation IPv4')
    }
    if (sentinels.some((value) => value && content.normalize('NFKC').toLowerCase().includes(value.normalize('NFKC').toLowerCase()))) {
      issues.add('private sentinel')
    }
  }
  return [...issues]
}

export function assertPrivateSafe(bytes: string | Uint8Array, sentinels?: readonly string[]) {
  const issues = privacyIssues(bytes, sentinels)
  if (issues.length) throw new Error('PRIVACY_SCAN_FAILED: ' + issues.join(', '))
}

export function shareable(origins: readonly Origin[]) {
  return origins.length > 0 && origins.every((origin) => origin === 'public' || origin === 'synthetic')
}
