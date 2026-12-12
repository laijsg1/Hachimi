const maxRawInputChars = 256 * 1024

const htmlDocumentSignal = /<(?:!doctype|html|head|body|table|meta|style|script)\b/iu
const htmlMarkupSignal = /<(?:!doctype|!--|\/?(?:html|head|body|title|meta|link|style|script|noscript|svg|xml|table|thead|tbody|tfoot|tr|td|th|div|p|br|hr|span|a|img|h[1-6]|ul|ol|li|blockquote|pre|code|section|article|header|footer|nav|main|center|font|strong|em|b|i|u|small|label|form|button)\b)/iu
const angleUrlOrEmailExact = /^(?:<(?:https?:\/\/|www\.)[^<>\s]+>|<[^\s<>@]+@[^\s<>@]+>)$/iu
const htmlTagPrefix = /^<\/?([a-z][a-z0-9:_-]*)(?:\s|\/?>)/iu
const trailingUnclosedTag = /^<\/?[a-z][a-z0-9:_-]*\s/iu
const blockBoundaryTags = new Set([
  'p', 'div', 'br', 'hr', 'tr', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'table', 'thead', 'tbody', 'tfoot', 'blockquote', 'section', 'article',
  'header', 'footer', 'nav', 'main', 'pre', 'ul', 'ol', 'center',
])

const cssPropertySignal = /(?:font-family|font-size|font-weight|text-decoration|text-align|background-color|background|border-collapse|border-spacing|line-height|margin(?:-(?:top|right|bottom|left))?|padding(?:-(?:top|right|bottom|left))?|display|max-width|min-width|width|height|color|-webkit-[a-z-]{1,32}|-ms-[a-z-]{1,32}|mso-[a-z-]{1,32})\s{0,8}:|!important\b/iu
const cssRuleBlock = /\{[^{}]*\}/gu
const cssAtDirectiveLine = /^@(?:media|supports|import|charset|font-face|keyframes|-webkit-[a-z-]{1,32})\b[^{}]*\{?;?$/iu
const htmlTagToken = /^(?:html|body|head|div|span|p|a|img|table|thead|tbody|tfoot|tr|td|th|ul|ol|li|h[1-6]|pre|code|blockquote|section|article|header|footer|nav|main|center|font|strong|em|b|i|u|small|label|form|button|input|hr|br)$/iu
const cssSentinel = '\u0000CSS_BLOCK\u0000'

const namedHtmlEntities: Readonly<Record<string, string>> = {
  amp: '&',
  apos: "'",
  quot: '"',
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bull: '•',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
}

function isTagDelimiter(ch: string | undefined) {
  return ch === undefined || ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
}

function stripDoctype(text: string) {
  const lower = text.toLowerCase()
  const parts: string[] = []
  let cursor = 0
  let searchFrom = 0
  while (searchFrom < text.length) {
    const start = lower.indexOf('<!doctype', searchFrom)
    if (start === -1) break
    const afterKeyword = start + 9
    if (!isTagDelimiter(lower[afterKeyword])) {
      searchFrom = afterKeyword
      continue
    }
    const gt = text.indexOf('>', afterKeyword)
    if (gt === -1) break
    parts.push(text.slice(cursor, start), '\n')
    cursor = gt + 1
    searchFrom = cursor
  }
  if (parts.length === 0) return text
  parts.push(text.slice(cursor))
  return parts.join('')
}

function stripHtmlComments(text: string) {
  const parts: string[] = []
  let cursor = 0
  while (cursor < text.length) {
    const start = text.indexOf('<!--', cursor)
    if (start === -1) break
    const end = text.indexOf('-->', start + 4)
    parts.push(text.slice(cursor, start), ' ')
    if (end === -1) return parts.join('')
    cursor = end + 3
  }
  if (parts.length === 0) return text
  parts.push(text.slice(cursor))
  return parts.join('')
}

function stripBlockTag(text: string, tagName: string, dropUnclosed: boolean) {
  const openPrefix = `<${tagName}`
  const closePrefix = `</${tagName}`
  const lower = text.toLowerCase()
  const parts: string[] = []
  let cursor = 0
  let searchFrom = 0

  while (searchFrom < text.length) {
    const start = lower.indexOf(openPrefix, searchFrom)
    if (start === -1) break
    const afterName = start + openPrefix.length
    if (!isTagDelimiter(lower[afterName])) {
      searchFrom = afterName
      continue
    }
    const gt = text.indexOf('>', afterName)
    if (gt === -1) {
      if (dropUnclosed) {
        parts.push(text.slice(cursor, start), '\n')
        return parts.join('')
      }
      break
    }
    if (text[gt - 1] === '/') {
      parts.push(text.slice(cursor, start), '\n')
      cursor = gt + 1
      searchFrom = cursor
      continue
    }

    let closeSearch = gt + 1
    let closeEnd = -1
    while (closeSearch < text.length) {
      const closeStart = lower.indexOf(closePrefix, closeSearch)
      if (closeStart === -1) break
      let pos = closeStart + closePrefix.length
      while (pos < text.length && (lower[pos] === ' ' || lower[pos] === '\t' || lower[pos] === '\n' || lower[pos] === '\r')) {
        pos++
      }
      if (lower[pos] === '>') {
        closeEnd = pos + 1
        break
      }
      closeSearch = closeStart + closePrefix.length
    }

    if (closeEnd === -1) {
      if (dropUnclosed) {
        parts.push(text.slice(cursor, start), '\n')
        return parts.join('')
      }
      break
    }

    parts.push(text.slice(cursor, start), '\n')
    cursor = closeEnd
    searchFrom = cursor
  }

  if (parts.length === 0) return text
  parts.push(text.slice(cursor))
  return parts.join('')
}

function decodeSafeHtmlEntities(text: string) {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,10}));/giu, (match, dec?: string, hex?: string, named?: string) => {
    if (named) {
      return namedHtmlEntities[named.toLowerCase()] ?? match
    }
    const codePoint = dec ? Number.parseInt(dec, 10) : hex ? Number.parseInt(hex, 16) : NaN
    // Never decode '<' (60) or '>' (62) to avoid fabricating HTML tags from escaped entities.
    if (!Number.isInteger(codePoint) || codePoint === 60 || codePoint === 62 || codePoint > 0x10ffff) {
      return match
    }
    if (codePoint === 9 || codePoint === 10) return String.fromCodePoint(codePoint)
    if (codePoint === 160) return ' '
    if (codePoint < 32 || (codePoint >= 0x7f && codePoint <= 0x9f) || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
      return match
    }
    return String.fromCodePoint(codePoint)
  })
}

function isCssSelectorPrefix(fragment: string) {
  const trimmed = fragment.trim()
  if (!trimmed || trimmed.endsWith(':') || /[:.?!]\s/u.test(trimmed)) return false
  if (/^@(?:media|supports|import|charset|font-face|keyframes|-webkit-[a-z-]{1,32})\b/iu.test(trimmed)) return true
  if (/[.#*:[>+~,]/u.test(trimmed) && /^[a-z0-9_.*#:[\]=,"'()@>+~/\s-]+$/iu.test(trimmed)) return true
  const tokens = trimmed.split(/\s+/u)
  return tokens.length > 0 && tokens.every((token) => htmlTagToken.test(token))
}

function stripResidualCssBlocks(text: string) {
  let next = text
  for (let pass = 0; pass < 4; pass++) {
    let changed = false
    next = next.replace(cssRuleBlock, (block) => {
      if (!cssPropertySignal.test(block) && !block.includes(cssSentinel)) return block
      changed = true
      return cssSentinel
    })
    if (!changed) break
  }
  for (let pass = 0; pass < 3; pass++) {
    const trailingBrace = next.lastIndexOf('{')
    if (trailingBrace < 0 || next.includes('}', trailingBrace)) break
    const tail = next.slice(trailingBrace)
    if (!cssPropertySignal.test(tail) && !tail.includes(cssSentinel)) break
    next = next.slice(0, trailingBrace) + cssSentinel
  }
  if (!next.includes(cssSentinel) && !/@(?:media|supports|import|font-face|keyframes)\b/iu.test(next)) {
    return next
  }
  return next
    .split('\n')
    .map((line) => {
      if (!line.includes(cssSentinel)) {
        return cssAtDirectiveLine.test(line.trim()) ? '' : line
      }
      const before = line.slice(0, line.indexOf(cssSentinel)).trim()
      const after = line.slice(line.lastIndexOf(cssSentinel) + cssSentinel.length).trim()
      const keepBefore = before && !isCssSelectorPrefix(before) ? before : ''
      const keepAfter = after && !isCssSelectorPrefix(after) ? after : ''
      return [keepBefore, keepAfter].filter(Boolean).join(' ')
    })
    .join('\n')
}

function stripTagsPreservingAngleLinks(text: string) {
  const parts: string[] = []
  let cursor = 0
  let gt = -1

  while (cursor < text.length) {
    const lt = text.indexOf('<', cursor)
    if (lt === -1) {
      parts.push(text.slice(cursor))
      break
    }
    if (gt <= lt) {
      gt = text.indexOf('>', lt + 1)
    }
    if (gt === -1) {
      const lastLt = text.lastIndexOf('<')
      if (lastLt >= cursor && trailingUnclosedTag.test(text.slice(lastLt))) {
        parts.push(text.slice(cursor, lastLt), ' ')
      } else {
        parts.push(text.slice(cursor))
      }
      break
    }

    const nextLt = text.indexOf('<', lt + 1)
    if (nextLt !== -1 && nextLt < gt) {
      parts.push(text.slice(cursor, nextLt))
      cursor = nextLt
      continue
    }

    if (lt > cursor) parts.push(text.slice(cursor, lt))
    const token = text.slice(lt, gt + 1)
    if (angleUrlOrEmailExact.test(token)) {
      parts.push(token)
    } else {
      const tagMatch = htmlTagPrefix.exec(token)
      if (tagMatch) {
        const tag = tagMatch[1]!.toLowerCase()
        parts.push(blockBoundaryTags.has(tag) ? '\n' : ' ')
      } else {
        parts.push(token)
      }
    }
    cursor = gt + 1
  }

  return parts.join('')
}

/**
 * Pure linear-time structural HTML/CSS-to-text normalizer for ambient email/document inputs.
 * Strips `<head>`, `<style>`, `<script>`, HTML comments, layout tags, and CSS rule blocks
 * inside HTML documents while preserving plain-text numbers, `#channel`, `.name`, prose,
 * and visible URLs. Never decodes `&lt;` / `&gt;` into raw angle brackets.
 */
export function stripHtmlCssToText(raw: string): string {
  if (!raw) return ''
  const bounded = raw.length > maxRawInputChars ? raw.slice(0, maxRawInputChars) : raw
  let text = bounded.replace(/\r\n?/gu, '\n')
  const isHtmlDoc = htmlDocumentSignal.test(text)
  const hasHtml = isHtmlDoc || htmlMarkupSignal.test(text)

  if (hasHtml) {
    text = stripDoctype(text)
    text = stripHtmlComments(text)
    text = stripBlockTag(text, 'head', true)
    text = stripBlockTag(text, 'style', true)
    text = stripBlockTag(text, 'script', true)
    text = stripBlockTag(text, 'noscript', false)
    text = stripBlockTag(text, 'svg', false)
    text = stripBlockTag(text, 'xml', false)

    text = stripTagsPreservingAngleLinks(text)
    if (isHtmlDoc && cssPropertySignal.test(text)) {
      text = stripResidualCssBlocks(text)
    }
  }

  text = decodeSafeHtmlEntities(text)

  if (!hasHtml) {
    return text.replace(/[ \t]+\n/gu, '\n').replace(/\n{3,}/gu, '\n\n')
  }

  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]+/gu, ' ').trim())
    .filter((line, index, all) => line.length > 0 || (index > 0 && all[index - 1]!.length > 0))
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}
