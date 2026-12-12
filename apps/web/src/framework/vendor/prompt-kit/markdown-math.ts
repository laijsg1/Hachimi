import type { Token } from "marked"

const CJK_RE = /[\u3000-\u303F\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/u
const LATEX_CMD_RE = /\\[A-Za-z]+/u
const STRONG_MATH_OP_RE = /[=<>^_×÷≤≥≠≈→⇒±∞∑∏∫√∈∉⊂⊃∪∩∀∃]/u
const ANY_MATH_OP_RE = /[\\=<>^_+\-×÷≤≥≠≈→⇒±∞∑∏∫√∈∉⊂⊃∪∩∀∃]/u
const CURRENCY_CJK_LEAD_RE = /^\d[\d,]*(?:\.\d+)?[kKmMbBtT]?(?:\*\*|__|\*|_)?[ \t]*[\u3000-\u303F\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/u
const CURRENCY_PROSE_LEAD_RE = /^\d[\d,]*(?:\.\d+)?[kKmMbBtT]?(?:\*\*|__|\*|_)?(?:[ \t]*[),.;:!?]|(?=[ \t]+[A-Za-z]{2,})|[ \t]+\(|[ \t]*\|[ \t]*(?:[A-Za-z]{2,}|[\u3000-\u303F\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]))/u
const TABLE_DELIM_RE = /^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$/u
const FENCE_OPEN_RE = /^([ \t]*(?:>[ \t]?)*[ \t]*)(`{3,}|~{3,})(.*)$/u
const FENCE_CLOSE_RE = /^[ \t]*(?:>[ \t]?)*[ \t]*(`{3,}|~{3,})[ \t]*$/u
const QUOTE_PREFIX_RE = /^([ \t]*(?:>[ \t]?)*)/u
const LIST_MARKER_RE = /^([ \t]*(?:[-*+]|\d+[.)])[ \t]+)/u

function countPrecedingBackslashes(text: string, index: number): number {
  let count = 0
  let pos = index - 1
  while (pos >= 0 && text[pos] === "\\") {
    count += 1
    pos -= 1
  }
  return count
}

function isEscaped(text: string, index: number): boolean {
  return countPrecedingBackslashes(text, index) % 2 === 1
}

function hasUnescapedPipe(line: string): boolean {
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === "|" && !isEscaped(line, i)) return true
  }
  return false
}

function stripQuotePrefix(line: string): { quotePrefix: string; rest: string } {
  const match = QUOTE_PREFIX_RE.exec(line)
  const quotePrefix = match?.[1] ?? ""
  return { quotePrefix, rest: line.slice(quotePrefix.length) }
}

function buildLineIndex(text: string): { lineStarts: number[]; tableLines: boolean[] } {
  const lines = text.split("\n")
  const lineStarts: number[] = []
  const tableLines = new Array<boolean>(lines.length).fill(false)
  const inFenceLine = new Array<boolean>(lines.length).fill(false)

  let offset = 0
  let activeFence: { char: string; len: number } | null = null

  for (let i = 0; i < lines.length; i += 1) {
    lineStarts.push(offset)
    const line = lines[i] ?? ""
    offset += line.length + 1

    if (activeFence) {
      inFenceLine[i] = true
      const closeMatch = FENCE_CLOSE_RE.exec(line)
      if (closeMatch && closeMatch[1]![0] === activeFence.char && closeMatch[1]!.length >= activeFence.len) {
        activeFence = null
      }
      continue
    }

    const openMatch = FENCE_OPEN_RE.exec(line)
    if (openMatch) {
      const marker = openMatch[2]!
      const info = openMatch[3] ?? ""
      if (!(marker[0] === "`" && info.includes("`"))) {
        activeFence = { char: marker[0]!, len: marker.length }
        inFenceLine[i] = true
      }
    }
  }

  for (let i = 1; i < lines.length; i += 1) {
    if (inFenceLine[i] || inFenceLine[i - 1]) continue
    const prev = stripQuotePrefix(lines[i - 1] ?? "")
    const curr = stripQuotePrefix(lines[i] ?? "")
    if (prev.quotePrefix !== curr.quotePrefix) continue
    if (!TABLE_DELIM_RE.test(curr.rest)) continue
    if (!hasUnescapedPipe(prev.rest)) continue
    if (!curr.rest.includes("|") && !prev.rest.trim().startsWith("|")) continue

    tableLines[i - 1] = true
    tableLines[i] = true
    for (let j = i + 1; j < lines.length; j += 1) {
      if (inFenceLine[j]) break
      const row = stripQuotePrefix(lines[j] ?? "")
      if (row.quotePrefix !== curr.quotePrefix) break
      if (!row.rest.trim() || !hasUnescapedPipe(row.rest)) break
      tableLines[j] = true
    }
  }

  return { lineStarts, tableLines }
}

function lineNumberAt(lineStarts: readonly number[], pos: number): number {
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const start = lineStarts[mid]!
    if (start <= pos) {
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return Math.max(0, hi)
}

function isFenceLineAt(text: string, lineStart: number): boolean {
  const nl = text.indexOf("\n", lineStart)
  const line = nl === -1 ? text.slice(lineStart) : text.slice(lineStart, nl)
  const openMatch = FENCE_OPEN_RE.exec(line)
  if (!openMatch) return false
  const marker = openMatch[2]!
  const info = openMatch[3] ?? ""
  return !(marker[0] === "`" && info.includes("`"))
}

function findClosingInlineCode(text: string, start: number, tickLen: number): number {
  let pos = start + tickLen
  while (pos < text.length) {
    if (text[pos] === "\n" && text[pos + 1] === "\n") return -1
    if (text[pos] === "`") {
      let run = 1
      while (text[pos + run] === "`") run += 1
      if (run === tickLen) return pos
      pos += run
      continue
    }
    pos += 1
  }
  return -1
}

function findMarkdownLinkDestEnd(text: string, openParenPos: number): number {
  let pos = openParenPos + 1
  if (pos >= text.length) return -1
  if (text[pos] === "<") {
    const closeAngle = text.indexOf(">", pos + 1)
    if (closeAngle === -1 || text.slice(pos + 1, closeAngle).includes("\n")) return -1
    pos = closeAngle + 1
  } else {
    let depth = 0
    while (pos < text.length) {
      const ch = text[pos]!
      if (ch === "\n" || ch === "\r") return -1
      if (ch === "\\" && pos + 1 < text.length) {
        pos += 2
        continue
      }
      if (ch === "(") {
        depth += 1
      } else if (ch === ")") {
        if (depth === 0) return pos
        depth -= 1
      } else if (ch === " " || ch === "\t") {
        break
      }
      pos += 1
    }
    if (depth !== 0) return -1
  }

  while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) pos += 1
  if (text[pos] === ")") return pos
  if (text[pos] === "\"" || text[pos] === "'") {
    const quote = text[pos]!
    pos += 1
    while (pos < text.length && text[pos] !== quote) {
      if (text[pos] === "\n") return -1
      if (text[pos] === "\\" && pos + 1 < text.length) {
        pos += 2
        continue
      }
      pos += 1
    }
    if (text[pos] !== quote) return -1
    pos += 1
    while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) pos += 1
    if (text[pos] === ")") return pos
  }
  return -1
}

function findAutolinkEnd(text: string, ltPos: number): number {
  const rest = text.slice(ltPos + 1, ltPos + 16)
  if (!/^(?:https?:\/\/|mailto:)/iu.test(rest)) return -1
  let pos = ltPos + 1
  while (pos < text.length) {
    const ch = text[pos]!
    if (ch === ">") return pos
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "<") return -1
    pos += 1
  }
  return -1
}

function findClosingDisplayDelimiter(text: string, start: number, kind: "$$" | "\\]"): number {
  let pos = start
  while (pos < text.length) {
    if (pos === start || text[pos - 1] === "\n") {
      if (pos > start && isFenceLineAt(text, pos)) return -1
    }
    if (kind === "$$") {
      if (text[pos] === "$" && text[pos + 1] === "$" && !isEscaped(text, pos)) {
        let run = 2
        while (text[pos + run] === "$") run += 1
        if (run === 2) return pos
        pos += run
        continue
      }
    } else if (text[pos] === "\\" && text[pos + 1] === "]" && !isEscaped(text, pos)) {
      return pos
    }
    pos += 1
  }
  return -1
}

function findClosingInlineParen(text: string, start: number, stopAtNewline: boolean): number {
  let pos = start
  while (pos < text.length) {
    const ch = text[pos]!
    if (ch === "\n") {
      if (stopAtNewline || text[pos + 1] === "\n") return -1
      if (isFenceLineAt(text, pos + 1)) return -1
    }
    if (ch === "`") return -1
    if (ch === "\\" && text[pos + 1] === ")" && !isEscaped(text, pos)) {
      return pos
    }
    pos += 1
  }
  return -1
}

function findClosingSingleDollar(text: string, start: number, stopAtNewline: boolean): number {
  let pos = start
  while (pos < text.length) {
    const ch = text[pos]!
    if (ch === "\n") {
      if (stopAtNewline || text[pos + 1] === "\n") return -1
      if (isFenceLineAt(text, pos + 1)) return -1
    }
    if (ch === "`") return -1
    if (ch === "$" && !isEscaped(text, pos)) {
      if (text[pos + 1] === "$") return -1
      return pos
    }
    pos += 1
  }
  return -1
}

function isValidInlineMathSpan(content: string, beforeClose: string, afterClose: string): boolean {
  if (!content.length) return false
  if (/[ \t\n\r]/u.test(beforeClose)) return false
  if (/[0-9]/u.test(afterClose)) return false

  if (CJK_RE.test(content)) {
    if (CURRENCY_CJK_LEAD_RE.test(content)) return false
    if (content.includes("**")) return false
    if (!LATEX_CMD_RE.test(content) && !STRONG_MATH_OP_RE.test(content)) return false
  }

  if (CURRENCY_PROSE_LEAD_RE.test(content) && !ANY_MATH_OP_RE.test(content)) {
    return false
  }

  return true
}

function formatDisplayMath(
  rawInner: string,
  text: string,
  openPos: number,
  closeEnd: number,
  lineStart: number,
  isTableLine: boolean,
): string {
  const trimmed = rawInner.trim()
  if (isTableLine && !trimmed.includes("\n")) {
    return `$$${escapeUnescapedPipes(trimmed)}$$`
  }

  const lineBeforeOpen = text.slice(lineStart, openPos)
  const { quotePrefix, rest: afterQuote } = stripQuotePrefix(lineBeforeOpen)
  const listMatch = LIST_MARKER_RE.exec(afterQuote)
  const listIndent = listMatch ? " ".repeat(listMatch[1]!.length) : ""
  const contPrefix = quotePrefix + listIndent

  const hasTextBefore = (listMatch ? afterQuote.slice(listMatch[1]!.length) : afterQuote).trim().length > 0
  const nextNl = text.indexOf("\n", closeEnd)
  const lineAfterClose = nextNl === -1 ? text.slice(closeEnd) : text.slice(closeEnd, nextNl)
  const hasTextAfter = lineAfterClose.trim().length > 0

  const bodyLines = rawInner
    .replace(/^\r?\n/u, "")
    .replace(/\r?\n[ \t]*(?:>[ \t]?)*[ \t]*$/u, "")
    .split("\n")
    .map((line) => {
      let cleaned = line
      if (quotePrefix) {
        const stripped = stripQuotePrefix(cleaned)
        cleaned = stripped.rest
      }
      return cleaned.trim().length === 0 ? contPrefix.trimEnd() : `${contPrefix}${cleaned.trimStart()}`
    })

  // Trim leading/trailing empty lines from bodyLines
  while (bodyLines.length > 0 && bodyLines[0]!.trim() === quotePrefix.trim()) {
    bodyLines.shift()
  }
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1]!.trim() === quotePrefix.trim()) {
    bodyLines.pop()
  }

  const openBlock = hasTextBefore ? `\n${contPrefix}$$\n` : "$$\n"
  const closeBlock = hasTextAfter ? `\n${contPrefix}$$\n${contPrefix}` : `\n${contPrefix}$$`
  return `${openBlock}${bodyLines.join("\n")}${closeBlock}`
}

function escapeUnescapedDollars(tex: string): string {
  if (!tex.includes("$")) return tex
  let out = ""
  for (let i = 0; i < tex.length; i += 1) {
    if (tex[i] === "$" && !isEscaped(tex, i)) {
      out += "\\$"
    } else {
      out += tex[i]
    }
  }
  return out
}

function escapeUnescapedPipes(tex: string): string {
  if (!tex.includes("|")) return tex
  let out = ""
  for (let i = 0; i < tex.length; i += 1) {
    if (tex[i] === "|" && !isEscaped(tex, i)) {
      out += "\\|"
    } else {
      out += tex[i]
    }
  }
  return out
}

export function normalizeMarkdownMath(markdown: string): string {
  if (!markdown.includes("$") && !markdown.includes("\\(") && !markdown.includes("\\[")) {
    return markdown
  }

  const { lineStarts, tableLines } = buildLineIndex(markdown)
  let out = ""
  let i = 0
  let activeFence: { char: string; len: number } | null = null

  while (i < markdown.length) {
    if (i === 0 || markdown[i - 1] === "\n") {
      const nl = markdown.indexOf("\n", i)
      const lineEnd = nl === -1 ? markdown.length : nl
      const line = markdown.slice(i, lineEnd)

      if (activeFence) {
        out += nl === -1 ? line : `${line}\n`
        const closeMatch = FENCE_CLOSE_RE.exec(line)
        if (closeMatch && closeMatch[1]![0] === activeFence.char && closeMatch[1]!.length >= activeFence.len) {
          activeFence = null
        }
        i = nl === -1 ? lineEnd : lineEnd + 1
        continue
      }

      const openMatch = FENCE_OPEN_RE.exec(line)
      if (openMatch) {
        const marker = openMatch[2]!
        const info = openMatch[3] ?? ""
        if (!(marker[0] === "`" && info.includes("`"))) {
          activeFence = { char: marker[0]!, len: marker.length }
          out += nl === -1 ? line : `${line}\n`
          i = nl === -1 ? lineEnd : lineEnd + 1
          continue
        }
      }
    }

    const ch = markdown[i]!

    if (ch === "`") {
      let tickLen = 1
      while (markdown[i + tickLen] === "`") tickLen += 1
      const closeTick = findClosingInlineCode(markdown, i, tickLen)
      if (closeTick !== -1) {
        out += markdown.slice(i, closeTick + tickLen)
        i = closeTick + tickLen
      } else {
        out += markdown.slice(i, i + tickLen)
        i += tickLen
      }
      continue
    }

    if (ch === "]" && markdown[i + 1] === "(") {
      const destEnd = findMarkdownLinkDestEnd(markdown, i + 1)
      if (destEnd !== -1) {
        out += markdown.slice(i, destEnd + 1)
        i = destEnd + 1
        continue
      }
    }

    if (ch === "<") {
      const autoEnd = findAutolinkEnd(markdown, i)
      if (autoEnd !== -1) {
        out += markdown.slice(i, autoEnd + 1)
        i = autoEnd + 1
        continue
      }
    }

    if (ch === "\\" && markdown[i + 1] === "[" && !isEscaped(markdown, i)) {
      const closePos = findClosingDisplayDelimiter(markdown, i + 2, "\\]")
      if (closePos !== -1) {
        const inner = markdown.slice(i + 2, closePos)
        if (inner.trim().length > 0) {
          const lineIdx = lineNumberAt(lineStarts, i)
          out += formatDisplayMath(inner, markdown, i, closePos + 2, lineStarts[lineIdx]!, tableLines[lineIdx]!)
          i = closePos + 2
          continue
        }
      }
      out += "\\["
      i += 2
      continue
    }

    if (ch === "\\" && markdown[i + 1] === "(" && !isEscaped(markdown, i)) {
      const lineIdx = lineNumberAt(lineStarts, i)
      const isTable = tableLines[lineIdx]!
      const closePos = findClosingInlineParen(markdown, i + 2, isTable)
      if (closePos !== -1) {
        const inner = markdown.slice(i + 2, closePos).trim()
        if (inner.length > 0) {
          const baseInner = escapeUnescapedDollars(isTable ? inner.replace(/\s*\n\s*/gu, " ") : inner)
          const safeInner = isTable ? escapeUnescapedPipes(baseInner) : baseInner
          out += `$${safeInner}$`
          i = closePos + 2
          continue
        }
      }
      out += "\\("
      i += 2
      continue
    }

    if (ch === "$" && !isEscaped(markdown, i)) {
      let run = 1
      while (markdown[i + run] === "$") run += 1

      if (run > 2) {
        out += "\\$".repeat(run)
        i += run
        continue
      }

      if (run === 2) {
        const closePos = findClosingDisplayDelimiter(markdown, i + 2, "$$")
        if (closePos !== -1) {
          const inner = markdown.slice(i + 2, closePos)
          if (inner.trim().length > 0) {
            const lineIdx = lineNumberAt(lineStarts, i)
            out += formatDisplayMath(inner, markdown, i, closePos + 2, lineStarts[lineIdx]!, tableLines[lineIdx]!)
            i = closePos + 2
            continue
          }
          out += "\\$\\$\\$\\$"
          i = closePos + 2
          continue
        }
        out += "$$"
        i += 2
        continue
      }

      // Single inline $
      const beforeOpen = i > 0 ? markdown[i - 1]! : ""
      const afterOpen = markdown[i + 1] ?? ""
      if (!afterOpen || /[ \t\n\r]/u.test(afterOpen) || (/[A-Za-z0-9]/u.test(beforeOpen) && /[0-9]/u.test(afterOpen))) {
        out += "\\$"
        i += 1
        continue
      }

      const lineIdx = lineNumberAt(lineStarts, i)
      const isTable = tableLines[lineIdx]!
      const closePos = findClosingSingleDollar(markdown, i + 1, isTable)
      if (closePos !== -1) {
        const content = markdown.slice(i + 1, closePos)
        const beforeClose = markdown[closePos - 1] ?? ""
        const afterClose = markdown[closePos + 1] ?? ""
        if (isValidInlineMathSpan(content, beforeClose, afterClose)) {
          out += `$${isTable ? escapeUnescapedPipes(content) : content}$`
          i = closePos + 1
          continue
        }
      }

      out += "\\$"
      i += 1
      continue
    }

    out += ch
    i += 1
  }

  return out
}

function countDisplayMathFenceLines(raw: string): number {
  let count = 0
  let activeFence: { char: string; len: number } | null = null
  for (const line of raw.split("\n")) {
    if (activeFence) {
      const closeMatch = FENCE_CLOSE_RE.exec(line)
      if (closeMatch && closeMatch[1]![0] === activeFence.char && closeMatch[1]!.length >= activeFence.len) {
        activeFence = null
      }
      continue
    }
    const openMatch = FENCE_OPEN_RE.exec(line)
    if (openMatch) {
      const marker = openMatch[2]!
      const info = openMatch[3] ?? ""
      if (!(marker[0] === "`" && info.includes("`"))) {
        activeFence = { char: marker[0]!, len: marker.length }
        continue
      }
    }
    const { rest } = stripQuotePrefix(line)
    if (rest.trim() === "$$") {
      count += 1
    }
  }
  return count
}

export function mergeMathBlocks(tokens: readonly Token[]): string[] {
  const blocks: string[] = []
  let mathBuffer = ""
  let inMathBlock = false

  for (const token of tokens) {
    if (token.type === "code") {
      if (inMathBlock) {
        mathBuffer += token.raw
      } else {
        blocks.push(token.raw)
      }
      continue
    }

    const fenceCount = countDisplayMathFenceLines(token.raw)
    if (inMathBlock) {
      mathBuffer += token.raw
      if (fenceCount % 2 === 1) {
        blocks.push(mathBuffer)
        mathBuffer = ""
        inMathBlock = false
      }
    } else if (fenceCount % 2 === 1) {
      mathBuffer = token.raw
      inMathBlock = true
    } else {
      blocks.push(token.raw)
    }
  }

  if (mathBuffer) {
    blocks.push(mathBuffer)
  }

  return blocks
}
