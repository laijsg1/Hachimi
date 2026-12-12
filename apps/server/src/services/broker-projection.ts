import { z } from 'zod'
import { projectAmbientText } from './ambient-public-data.ts'
import { stripHtmlCssToText } from './ambient-text.ts'

const object = z.record(z.string(), z.unknown())
const fieldPolicy = z.object({ type: z.enum(['string', 'integer', 'number', 'boolean', 'null']) })
const paginationToken = /^(?:nextpage|page|prevpage|previouspage|sync|continuation|cursor)token$/iu
const reservedField = /token|secret|password|credential|authorization|cookie|headers?|redirect|error|api.?key|private.?key|session.?id|signature/i

export function outputFields(schema: unknown) {
  const parsed = z.object({ properties: object }).safeParse(schema)
  if (!parsed.success) return {}
  const entries = Object.entries(parsed.data.properties).flatMap(([name, value]) => {
    const field = fieldPolicy.safeParse(value)
    const allowed = !reservedField.test(name) || paginationToken.test(name.replace(/[\s_.-]/gu, ''))
    return field.success && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u.test(name) && allowed
      ? [[name, field.data.type] as const] : []
  })
  return Object.fromEntries(entries.slice(0, 32))
}

export type OutputFields = ReturnType<typeof outputFields>
export type ProjectedFields = Record<string, string | number | boolean | null>

const outputLimit = 65_536
const sensitiveKey = /^(?:.*(?:tokens?|secrets?|passwords?|credentials?|authorization|cookies?|apikey|privatekey|sessionid|signature)(?:values?|headers?)?|headers?|redirect(?:url)?)$/iu

function cleanJson(value: unknown, redact: (text: string) => string, depth: number): unknown {
  if (depth > 128) return null
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map((item: unknown) => cleanJson(item, redact, depth + 1))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
      const safe = redact(key)
      const normalized = key.replace(/[\s_.-]/gu, '')
      if (safe !== key || (!paginationToken.test(normalized) && sensitiveKey.test(normalized))) return []
      return [[safe, cleanJson(item, redact, depth + 1)]]
    }))
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return redact(String(value)) === String(value) ? value : null
  }
  return null
}

export function projectJson(input: unknown, redact: (text: string) => string) {
  const value = cleanJson(input, redact, 0)
  const json = JSON.stringify(value)
  if (Buffer.byteLength(json) <= outputLimit) return value
  const empty = JSON.stringify({ truncated: true, preview: '' })
  return { truncated: true, preview: fitJsonString(json, outputLimit, outputLimit - Buffer.byteLength(empty)) }
}

export function projectDottedFields(fields: readonly string[], input: unknown, redact: (text: string) => string): ProjectedFields {
  const projected: ProjectedFields = Object.create(null)
  for (const field of fields) {
    if (redact(field) !== field) continue
    let value = input
    for (const part of field.split('.')) {
      value = value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, part)
        ? Reflect.get(value, part) : undefined
    }
    if (typeof value === 'string') projected[field] = redact(value).slice(0, 1024)
    if (typeof value === 'boolean' || value === null || (typeof value === 'number' && Number.isFinite(value))) {
      if (redact(String(value)) === String(value)) projected[field] = value
    }
  }
  return projected
}

type AmbientProjectionBinding = {
  accountId: string; toolName: string; toolVersion: string; purpose: 'ambient_read'
}

const ambientStringBytes = { id: 256, threadId: 256, from: 512, to: 512, subject: 512, updatedAt: 128, snippet: 2048, bodyText: 4096 }
const detailBodyBytes = 12_288
type AmbientField = keyof typeof ambientStringBytes
export type AmbientRows = Partial<Record<AmbientField, string>>[]

const ambientBindingKey = ({ accountId, toolName, toolVersion, purpose }: AmbientProjectionBinding) =>
  JSON.stringify([accountId, toolName, toolVersion, purpose])

export function createAmbientProjection() {
  const registered = new Map<string, Readonly<Partial<Record<AmbientField, string>>>>()
  return {
    register(binding: AmbientProjectionBinding, fields: Readonly<Partial<Record<AmbientField, string>>>) {
      registered.set(ambientBindingKey(binding), Object.freeze({ ...fields }))
    },
    remove(binding: AmbientProjectionBinding) { registered.delete(ambientBindingKey(binding)) },
    project(binding: AmbientProjectionBinding, input: unknown, redact: (text: string) => string, detail = false): AmbientRows {
      const fields = registered.get(ambientBindingKey(binding))
      if (!fields || !Array.isArray(input)) return []
      let remaining = (detail ? 32 : 24) * 1024 - 2
      const page = input.slice(0, 40)
      return page.flatMap((row: unknown, index) => {
        if (!row || typeof row !== 'object' || Array.isArray(row) || remaining < 4) return []
        const safe: AmbientRows[number] = Object.create(null)
        let available = Math.floor(remaining / (page.length - index)) - 3
        for (const [name, source] of Object.entries(fields).sort(([a], [b]) => Number(a === 'snippet') - Number(b === 'snippet'))) {
          if (!Object.hasOwn(ambientStringBytes, name) || !Object.hasOwn(row, source)) continue
          const value: unknown = Reflect.get(row, source)
          if (typeof value !== 'string' && (typeof value !== 'number' || !Number.isFinite(value))) continue
          const field = name as AmbientField
          const redacted = field === 'bodyText' || field === 'snippet' || field === 'subject'
            ? projectAmbientText(stripHtmlCssToText(String(value)), redact) : redact(String(value))
          const overhead = Buffer.byteLength(JSON.stringify(name)) + 4
          if (available <= overhead) break
          const fieldLimit = detail && field === 'bodyText' ? detailBodyBytes : ambientStringBytes[field]
          const text = fitJsonString(redacted, fieldLimit, available - overhead)
          safe[field] = text
          available -= overhead + Buffer.byteLength(JSON.stringify(text)) - 2
        }
        remaining -= Buffer.byteLength(JSON.stringify(safe)) + 1
        return [safe]
      })
    },
  }
}

function fitJsonString(text: string, fieldBytes: number, packetBytes: number) {
  let bytes = 0
  let encoded = 0
  let end = 0
  for (const character of text) {
    bytes += Buffer.byteLength(character)
    encoded += Buffer.byteLength(JSON.stringify(character)) - 2
    if (bytes > fieldBytes || encoded > packetBytes) break
    end += character.length
  }
  return text.slice(0, end)
}
