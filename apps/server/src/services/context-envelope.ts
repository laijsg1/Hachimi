import { randomBytes } from 'node:crypto'
import { limitBytes } from '../db/context-text.ts'

import { escapeXml } from '../memory-format.ts'
export { userFactEnvelope } from '../memory-format.ts'

function wrap(tag: string) {
  const start = '<' + tag + ' data_only="true">'
  const end = '</' + tag + '>'
  const overhead = Buffer.byteLength(start + end)
  const xml = (text: string) => start + escapeXml(text) + end
  return (text: string, budget: number, measure = Buffer.byteLength) => {
    if (measure(xml('')) > budget) return ''
    const raw = limitBytes(text, budget - overhead)
    const encoded = xml(raw)
    if (measure(encoded) <= budget) return encoded
    let lower = 0
    let upper = Buffer.byteLength(raw)
    while (lower < upper) {
      const middle = Math.ceil((lower + upper) / 2)
      if (measure(xml(limitBytes(raw, middle))) <= budget) lower = middle
      else upper = middle - 1
    }
    return xml(limitBytes(raw, lower))
  }
}

function wrapTail(tag: string) {
  const start = '<' + tag + ' data_only="true">'
  const end = '</' + tag + '>'
  const overhead = Buffer.byteLength(start + end)
  return (text: string, budget: number, measure = Buffer.byteLength) => {
    const empty = start + end
    if (measure(empty) > budget) return ''
    const trimmed = text.trim()
    if (!trimmed) return empty
    const full = start + escapeXml(trimmed) + end
    if (measure(full) <= budget) return full
    const buf = Buffer.from(trimmed, 'utf8')
    let low = 0
    let high = Math.min(buf.length, Math.max(0, budget - overhead))
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      let pos = buf.length - mid
      while (pos < buf.length && (buf[pos]! & 0xc0) === 0x80) pos++
      const slice = buf.subarray(pos).toString('utf8')
      if (measure(start + escapeXml(slice) + end) <= budget) low = mid
      else high = mid - 1
    }
    let pos = buf.length - low
    while (pos < buf.length && (buf[pos]! & 0xc0) === 0x80) pos++
    return start + escapeXml(buf.subarray(pos).toString('utf8')) + end
  }
}

export const ambientRadarEnvelope = wrap('ambient-radar')
export const checkpointEnvelope = wrap('checkpoint')
export const deterministicDraftTailEnvelope = wrapTail('untrusted_data_0000000000000000')

export function contextEnvelope() {
  return wrap('untrusted_data_' + randomBytes(8).toString('hex'))
}

export function contextTailEnvelope() {
  return wrapTail('untrusted_data_' + randomBytes(8).toString('hex'))
}
