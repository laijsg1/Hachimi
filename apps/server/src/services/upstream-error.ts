import type { VaultStore } from '../security/vault-store.ts'
import { withRedactor } from './connector-redaction.ts'

export class UpstreamFailureError extends Error {
  readonly detail: string
  constructor(detail: string) {
    super(detail)
    this.detail = detail
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

export function extractErrorMessage(value: unknown): string {
  if (typeof value === 'string') return value.trim().slice(0, 600)
  const record = asRecord(value)
  if (!record) return ''
  const nestedError = asRecord(record.error)
  const nestedData = asRecord(record.data)
  for (const candidate of [
    nestedError?.message, nestedError?.detail, record.error, record.message,
    record.detail, record.details, record.error_description, nestedData?.message,
  ]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim().slice(0, 600)
  }
  return ''
}

export function extractErrorDetail(body: Buffer | string): string {
  const text = (typeof body === 'string' ? body : body.toString('utf8')).trim()
  if (!text) return ''
  try {
    const parsed: unknown = JSON.parse(text)
    const message = extractErrorMessage(parsed)
    if (message) return message
    const obj = asRecord(parsed)
    if (obj && Object.keys(obj).length === 0) return ''
    if (Array.isArray(parsed) && parsed.length === 0) return ''
  } catch {}
  return text.slice(0, 600)
}

export function formatHttpError(status: number, body: Buffer | string): string {
  const detail = extractErrorDetail(body)
  return detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`
}

export function extractMcpContentError(content: unknown[] | undefined): string | undefined {
  if (!content?.length) return
  const parts = content.flatMap((block) => {
    const record = asRecord(block)
    return record?.type === 'text' && typeof record.text === 'string' && record.text.trim()
      ? [record.text.trim()] : []
  })
  const joined = parts.join(' ').trim()
  return joined ? joined.slice(0, 600) : undefined
}

export function formatBrokerFailure(vault: VaultStore, error?: string) {
  if (!error) return 'broker_upstream_failed'
  const cleaned = withRedactor(vault, (redact) => redact(error))
    .replace(/[\u0000-\u001f\u007f]+/gu, ' ')
    .trim()
  if (!cleaned) return 'broker_upstream_failed'
  return cleaned.length > 512 ? cleaned.slice(0, 509) + '...' : cleaned
}
