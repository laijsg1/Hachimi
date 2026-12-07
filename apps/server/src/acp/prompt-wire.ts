import type { ContentBlock } from '@agentclientprotocol/sdk'

export const maxPromptBytes = 12 * 1024 * 1024

function countLeadingNewlines(text: string): 0 | 1 | 2 {
  if (text[0] !== '\n') return 0
  return text[1] === '\n' ? 2 : 1
}

function countTrailingNewlines(text: string): 0 | 1 | 2 {
  const len = text.length
  if (len === 0 || text[len - 1] !== '\n') return 0
  return len >= 2 && text[len - 2] === '\n' ? 2 : 1
}

/**
 * Ensures at least `\n\n` boundary separation between consecutive non-empty
 * text blocks within each contiguous text run, strictly idempotent across
 * repeated calls and never mutating any input block.
 */
export function separateAdjacentTextBlocks(prompt: readonly ContentBlock[]): ContentBlock[] {
  const result: ContentBlock[] = []
  let hasTextInRun = false
  let trailingNewlines: 0 | 1 | 2 = 0

  for (const block of prompt) {
    if (block.type !== 'text') {
      result.push(block)
      hasTextInRun = false
      trailingNewlines = 0
      continue
    }
    if (block.text.length === 0) {
      result.push(block)
      continue
    }
    if (/^\n+$/u.test(block.text)) {
      result.push(block)
      if (hasTextInRun) {
        trailingNewlines = Math.min(2, trailingNewlines + block.text.length) as 0 | 1 | 2
      }
      continue
    }
    const leadingNewlines = countLeadingNewlines(block.text)
    if (hasTextInRun && trailingNewlines + leadingNewlines < 2) {
      result.push({ type: 'text', text: trailingNewlines + leadingNewlines === 1 ? '\n' : '\n\n' })
    }
    result.push(block)
    hasTextInRun = true
    trailingNewlines = countTrailingNewlines(block.text)
  }

  return result
}

export function wirePromptBytes(prompt: readonly ContentBlock[]): number {
  return Buffer.byteLength(JSON.stringify(separateAdjacentTextBlocks(prompt)))
}
