import { randomBytes } from 'node:crypto'
import { limitBytes } from '../db/context-text.ts'

const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }

function escapeXml(value: string) {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/gu, ' ')
    .replace(/[&<>"']/gu, (char) => entities[char as keyof typeof entities])
}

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

export function userFactEnvelope(content: string) {
  return '<user_fact data_only="true">' + escapeXml(content) + '</user_fact>'
}

export function contextEnvelope() {
  return wrap('untrusted_data_' + randomBytes(8).toString('hex'))
}
