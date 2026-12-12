const htmlDocumentSignal = /<(?:!doctype|html|head|body|table|meta|style|script)\b/iu
const htmlMarkupSignal = /<(?:!doctype|!--|\/?(?:html|head|body|title|meta|link|style|script|noscript|svg|xml|table|thead|tbody|tfoot|tr|td|th|div|p|br|hr|span|a|img|h[1-6]|ul|ol|li|blockquote|pre|code|section|article|header|footer|nav|main|center|font|strong|em|b|i|u|small|label|form|button)\b)/iu
const htmlBlockBoundary = /<\/?(?:p|div|br|hr|tr|li|h[1-6]|table|thead|tbody|tfoot|blockquote|section|article|header|footer|nav|main|pre|ul|ol|center)\b[^>]*>/giu
const htmlCellBoundary = /<\/(?:td|th)\b[^>]*>/giu
const htmlGenericTag = /<\/?[a-z][a-z0-9:_-]*(?:\s[^<>]*>|\/?>)/giu
const angleUrlOrEmail = /<(?:(?:https?:\/\/|www\.)[^>\s]+|[^\s<>@]+@[^\s<>@]+)>/giu

const cssPropertySignal = /(?:font-family|font-size|font-weight|text-decoration|text-align|background-color|background|border-collapse|border-spacing|line-height|margin(?:-(?:top|right|bottom|left))?|padding(?:-(?:top|right|bottom|left))?|display|max-width|min-width|width|height|color|-webkit-[a-z-]+|-ms-[a-z-]+|mso-[a-z-]+)\s*:|!important\b/iu
const cssRuleBlock = /\{[^{}]*\}/gu
const cssAtDirectiveLine = /^[ \t]*@(?:media|supports|import|charset|font-face|keyframes|-webkit-[a-z-]+)\b[^\n{}]*\{?;?[ \t]*$/iu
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
  if (/^@(?:media|supports|import|charset|font-face|keyframes|-webkit-[a-z-]+)\b/iu.test(trimmed)) return true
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
        return cssAtDirectiveLine.test(line) ? '' : line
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
  const preserved: string[] = []
  const withPlaceholders = text.replace(angleUrlOrEmail, (match) => {
    const token = `\u0000ANGLE_${preserved.length}\u0000`
    preserved.push(match)
    return token
  })
  const stripped = withPlaceholders
    .replace(htmlBlockBoundary, '\n')
    .replace(htmlCellBoundary, ' ')
    .replace(htmlGenericTag, ' ')
    .replace(/<\/?[a-z][a-z0-9:_-]*\s[^<>]*$/giu, ' ')
  return stripped.replace(/\u0000ANGLE_(\d+)\u0000/gu, (_all, index: string) => preserved[Number(index)] ?? '')
}

/**
 * Pure structural HTML/CSS-to-text normalizer for ambient email/document inputs.
 * Strips `<head>`, `<style>`, `<script>`, HTML comments, layout tags, and CSS rule blocks
 * inside HTML documents while preserving plain-text numbers, `#channel`, `.name`, prose,
 * and visible URLs. Never decodes `&lt;` / `&gt;` into raw angle brackets.
 */
export function stripHtmlCssToText(raw: string): string {
  if (!raw) return ''
  let text = raw.replace(/\r\n?/gu, '\n')
  const isHtmlDoc = htmlDocumentSignal.test(text)
  const hasHtml = isHtmlDoc || htmlMarkupSignal.test(text)

  if (hasHtml) {
    text = text
      .replace(/<!DOCTYPE\b[^>]*>/giu, '\n')
      .replace(/<!--[\s\S]*?-->/gu, ' ')
      .replace(/<!--[\s\S]*$/gu, ' ')
      .replace(/<head\b[^>]*>[\s\S]*?<\/head>/giu, '\n')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, '\n')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, '\n')
      .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/giu, '\n')
      .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/giu, '\n')
      .replace(/<xml\b[^>]*>[\s\S]*?<\/xml>/giu, '\n')
      // Also strip truncated unclosed boilerplate blocks at end of byte-capped HTML bodies.
      .replace(/<head\b[^>]*>[\s\S]*$/giu, '\n')
      .replace(/<style\b[^>]*>[\s\S]*$/giu, '\n')
      .replace(/<script\b[^>]*>[\s\S]*$/giu, '\n')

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
