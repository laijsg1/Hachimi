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

export const ambientRadarEnvelope = wrap('ambient-radar')
export const checkpointEnvelope = wrap('checkpoint')

export function contextEnvelope() {
  return wrap('untrusted_data_' + randomBytes(8).toString('hex'))
}
