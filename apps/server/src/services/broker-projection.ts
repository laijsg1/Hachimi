import { z } from 'zod'

const object = z.record(z.string(), z.unknown())
const fieldPolicy = z.object({ type: z.enum(['string', 'integer', 'number', 'boolean', 'null']) })
const reservedField = /token|secret|password|credential|authorization|cookie|headers?|redirect|location|error|api.?key|private.?key|session.?id|signature/i

export function outputFields(schema: unknown) {
  const parsed = z.object({ properties: object }).safeParse(schema)
  if (!parsed.success) return {}
  const entries = Object.entries(parsed.data.properties).flatMap(([name, value]) => {
    const field = fieldPolicy.safeParse(value)
    return field.success && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u.test(name) && !reservedField.test(name)
      ? [[name, field.data.type] as const] : []
  })
  return Object.fromEntries(entries.slice(0, 32))
}

export type OutputFields = ReturnType<typeof outputFields>
export type ProjectedFields = Record<string, string | number | boolean | null>

export function projectFields(fields: OutputFields, input: unknown, redact: (text: string) => string): ProjectedFields {
  const value = object.safeParse(input)
  if (!value.success) return {}
  const result: ProjectedFields = Object.create(null)
  for (const [key, kind] of Object.entries(fields)) {
    if (!Object.hasOwn(value.data, key) || redact(key) !== key) continue
    const field = value.data[key]
    if (kind === 'string' && typeof field === 'string') result[key] = redact(field).slice(0, 1024)
    if (kind === 'boolean' && typeof field === 'boolean') result[key] = field
    if (kind === 'null' && field === null) result[key] = field
    if ((kind === 'number' && typeof field === 'number' && Number.isFinite(field)) || (kind === 'integer' && typeof field === 'number' && Number.isSafeInteger(field))) {
      if (redact(String(field)) === String(field)) result[key] = field
    }
  }
  return result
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
