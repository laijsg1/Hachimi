export type SanitizeHtmlEmbedOptions = {
  redact?: (text: string) => string
}

export type SanitizeHtmlEmbedResult = {
  html: string
  title?: string
  needsTailwind: boolean
}

export const hachimiTailwindMarker = '<!--hachimi:tailwind-->'

const officialTailwindHost = 'www.gstatic.com'
const officialTailwindPath = '/antigravity/web/dev/tailwindcss.min.js'
const blockedLinkRels = new Set(['prefetch', 'preconnect', 'dns-prefetch', 'preload', 'modulepreload', 'stylesheet'])

function decodeHtmlEntities(value: string) {
  return value
    .replace(/&#x([0-9a-f]+);?/giu, (_, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&#([0-9]+);?/gu, (_, dec: string) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&amp;/giu, '&')
    .replace(/&lt;/giu, '<')
    .replace(/&gt;/giu, '>')
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'")
}

function cleanTitle(raw: string) {
  const cleaned = decodeHtmlEntities(raw)
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  if (!cleaned) return undefined
  if (cleaned.length <= 120) return cleaned
  return cleaned.slice(0, 120).replace(/[\uD800-\uDBFF]$/u, '').trim() || undefined
}

function normalizeUrlAttr(raw: string) {
  return decodeHtmlEntities(raw).replace(/[\u0000-\u001f\u007f]/gu, '').trim()
}

function isOfficialTailwindSrc(rawSrc: string) {
  const normalized = normalizeUrlAttr(rawSrc)
  if (!normalized) return false
  try {
    const parsed = new URL(normalized)
    return parsed.protocol === 'https:'
      && parsed.hostname.toLowerCase() === officialTailwindHost
      && parsed.pathname === officialTailwindPath
  } catch {
    return false
  }
}

function isExternalHref(rawHref: string) {
  const normalized = normalizeUrlAttr(rawHref)
  if (!normalized) return false
  const lower = normalized.toLowerCase()
  if (lower.startsWith('data:') || lower.startsWith('blob:') || lower.startsWith('#')) return false
  return true
}

function shouldStripLink(attrs: Map<string, string>) {
  const rel = attrs.get('rel')
  if (rel) {
    const tokens = decodeHtmlEntities(rel).toLowerCase().split(/\s+/u).filter(Boolean)
    if (tokens.some((token) => blockedLinkRels.has(token))) return true
  }
  const href = attrs.get('href')
  if (href !== undefined && isExternalHref(href)) return true
  return false
}

function isAsciiLetter(code: number) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isTagNameChar(code: number) {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45 || code === 58
}

function isWhitespace(code: number) {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12
}

function parseOpeningTag(input: string, lt: number) {
  let cursor = lt + 1
  if (cursor >= input.length || !isAsciiLetter(input.charCodeAt(cursor))) return undefined
  const nameStart = cursor
  while (cursor < input.length && isTagNameChar(input.charCodeAt(cursor))) cursor += 1
  const tagName = input.slice(nameStart, cursor).toLowerCase()
  const attrs = new Map<string, string>()
  let selfClosing = false

  while (cursor < input.length) {
    while (cursor < input.length && isWhitespace(input.charCodeAt(cursor))) cursor += 1
    if (cursor >= input.length) break
    const ch = input[cursor]
    if (ch === '>') {
      return { tagName, attrs, selfClosing, end: cursor + 1 }
    }
    if (ch === '/') {
      if (input[cursor + 1] === '>') {
        selfClosing = true
        return { tagName, attrs, selfClosing, end: cursor + 2 }
      }
      cursor += 1
      continue
    }
    const attrStart = cursor
    while (cursor < input.length) {
      const code = input.charCodeAt(cursor)
      if (isWhitespace(code) || code === 61 || code === 62 || code === 47) break
      cursor += 1
    }
    const attrName = input.slice(attrStart, cursor).toLowerCase()
    if (!attrName) {
      cursor += 1
      continue
    }
    while (cursor < input.length && isWhitespace(input.charCodeAt(cursor))) cursor += 1
    let attrValue = ''
    if (input[cursor] === '=') {
      cursor += 1
      while (cursor < input.length && isWhitespace(input.charCodeAt(cursor))) cursor += 1
      const quote = input[cursor]
      if (quote === '"' || quote === "'") {
        cursor += 1
        const valStart = cursor
        const closeQuote = input.indexOf(quote, cursor)
        if (closeQuote === -1) {
          attrValue = input.slice(valStart)
          cursor = input.length
        } else {
          attrValue = input.slice(valStart, closeQuote)
          cursor = closeQuote + 1
        }
      } else {
        const valStart = cursor
        while (cursor < input.length) {
          const code = input.charCodeAt(cursor)
          if (isWhitespace(code) || code === 62) break
          cursor += 1
        }
        attrValue = input.slice(valStart, cursor)
      }
    }
    if (!attrs.has(attrName)) attrs.set(attrName, attrValue)
  }

  return { tagName, attrs, selfClosing, end: input.length }
}

function findClosingTag(input: string, lower: string, from: number, tagName: string) {
  const needle = '</' + tagName
  let cursor = from
  while (cursor < lower.length) {
    const idx = lower.indexOf(needle, cursor)
    if (idx === -1) return undefined
    const afterName = idx + needle.length
    const nextCode = afterName < lower.length ? lower.charCodeAt(afterName) : 62
    if (afterName >= lower.length || isWhitespace(nextCode) || nextCode === 62 || nextCode === 47) {
      const gt = lower.indexOf('>', afterName)
      return { start: idx, end: gt === -1 ? input.length : gt + 1 }
    }
    cursor = afterName
  }
  return undefined
}

export function sanitizeHtmlEmbed(rawHtml: string, options?: SanitizeHtmlEmbedOptions): SanitizeHtmlEmbedResult {
  const input = options?.redact ? options.redact(rawHtml) : rawHtml
  const lowerInput = input.toLowerCase()
  let out = ''
  let cursor = 0
  let needsTailwind = false
  let docTitle: string | undefined
  let fallbackTitle: string | undefined
  let svgDepth = 0

  while (cursor < input.length) {
    const lt = input.indexOf('<', cursor)
    if (lt === -1) {
      out += input.slice(cursor)
      break
    }
    if (lt > cursor) out += input.slice(cursor, lt)

    if (input.startsWith('<!--', lt)) {
      const close = input.indexOf('-->', lt + 4)
      const end = close === -1 ? input.length : close + 3
      const comment = input.slice(lt, end)
      if (comment.trim().toLowerCase() !== hachimiTailwindMarker) {
        out += comment
      }
      cursor = end
      continue
    }

    if (input[lt + 1] === '!' || input[lt + 1] === '?') {
      const gt = input.indexOf('>', lt + 2)
      const end = gt === -1 ? input.length : gt + 1
      out += input.slice(lt, end)
      cursor = end
      continue
    }

    if (input[lt + 1] === '/') {
      const gt = input.indexOf('>', lt + 2)
      const end = gt === -1 ? input.length : gt + 1
      const closeName = input.slice(lt + 2, gt === -1 ? input.length : gt).trim().toLowerCase()
      if (closeName === 'svg' && svgDepth > 0) svgDepth -= 1
      out += input.slice(lt, end)
      cursor = end
      continue
    }

    const parsed = parseOpeningTag(input, lt)
    if (!parsed) {
      out += '<'
      cursor = lt + 1
      continue
    }

    const { tagName, attrs, selfClosing, end } = parsed

    if (tagName === 'script') {
      const closing = selfClosing ? undefined : findClosingTag(input, lowerInput, end, 'script')
      const blockEnd = closing ? closing.end : (selfClosing ? end : input.length)
      if (attrs.has('src')) {
        if (isOfficialTailwindSrc(attrs.get('src') ?? '')) needsTailwind = true
        cursor = blockEnd
        continue
      }
      out += input.slice(lt, blockEnd)
      cursor = blockEnd
      continue
    }

    if (tagName === 'style') {
      const closing = selfClosing ? undefined : findClosingTag(input, lowerInput, end, 'style')
      const blockEnd = closing ? closing.end : (selfClosing ? end : input.length)
      out += input.slice(lt, blockEnd)
      cursor = blockEnd
      continue
    }

    if (tagName === 'title') {
      const closing = selfClosing ? undefined : findClosingTag(input, lowerInput, end, 'title')
      const blockEnd = closing ? closing.end : (selfClosing ? end : input.length)
      if (closing) {
        const extracted = cleanTitle(input.slice(end, closing.start))
        if (extracted) {
          if (svgDepth === 0 && docTitle === undefined) docTitle = extracted
          else if (fallbackTitle === undefined) fallbackTitle = extracted
        }
      }
      out += input.slice(lt, blockEnd)
      cursor = blockEnd
      continue
    }

    if (tagName === 'svg') {
      if (!selfClosing) svgDepth += 1
      out += input.slice(lt, end)
      cursor = end
      continue
    }

    if (tagName === 'base') {
      cursor = end
      continue
    }

    if (tagName === 'meta' && attrs.has('http-equiv')) {
      cursor = end
      continue
    }

    if (tagName === 'link' && shouldStripLink(attrs)) {
      cursor = end
      continue
    }

    out += input.slice(lt, end)
    cursor = end
  }

  const title = docTitle ?? fallbackTitle
  const html = needsTailwind ? hachimiTailwindMarker + '\n' + out : out
  return {
    html,
    ...(title !== undefined && { title }),
    needsTailwind,
  }
}
