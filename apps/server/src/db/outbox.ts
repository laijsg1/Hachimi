import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { supportedLocaleSchema, taskSessionIdSchema } from '@hachimi/protocol'
import type { SupportedLocale } from '@hachimi/protocol'

type OutboxContent =
  | { kind: 'permission'; payload: { permissionId: string } }
  | { kind: 'done'; payload: { messageId: string } }
  | { kind: 'heartbeat'; payload: { messageId: string } }
  | { kind: 'ambient'; payload: { messageId: string; variant?: 'alert'; sourceLabel?: string } }
  | { kind: 'scheduled_reminder'; payload: { messageId: string } }

type OutboxItem = OutboxContent & { sessionId: string; dedupeKey: string; now: number }

export type PushOutcome =
  | { result: 'sent'; tokens: number }
  | { result: 'partial'; tokens: number; delivered: number; reason: string }
  | { result: 'suppressed'; reason: string }
  | { result: 'no_tokens' }
  | { result: 'failed'; reason: string }

function taskSessionForDelivery(db: DatabaseSync, item: OutboxItem) {
  let owner
  if (item.kind === 'done') {
    owner = db.prepare(`
      SELECT tt.session_id FROM turns t JOIN task_threads tt ON tt.session_id = t.session_id
      WHERE t.id = ? AND tt.session_id = ?
    `).get(item.dedupeKey, item.sessionId)
  } else if (item.kind === 'permission') {
    owner = db.prepare(`
      SELECT tt.session_id FROM permission_requests p JOIN task_threads tt ON tt.session_id = p.session_id
      WHERE p.id = ? AND tt.session_id = ?
    `).get(item.payload.permissionId, item.sessionId)
  }
  return taskSessionIdSchema.safeParse(owner?.session_id).data
}

export function insertOutbox(db: DatabaseSync, item: OutboxItem) {
  const taskSessionId = taskSessionForDelivery(db, item)
  const payload = taskSessionId ? { ...item.payload, taskSessionId } : item.payload
  db.prepare(`
    INSERT INTO delivery_outbox(id, kind, session_id, dedupe_key, payload, created_at_ms, next_attempt_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(randomUUID(), item.kind, item.sessionId, item.dedupeKey, JSON.stringify(payload), item.now, item.now)
}

export function registerPushToken(
  db: DatabaseSync,
  token: string,
  now: number,
  deviceId: string | null = null,
  locale?: SupportedLocale,
) {
  db.prepare(`
    INSERT INTO push_tokens (token, created_at_ms, updated_at_ms, device_id, locale) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(token) DO UPDATE SET
      updated_at_ms = max(updated_at_ms + 1, excluded.updated_at_ms),
      device_id = excluded.device_id,
      locale = COALESCE(?, locale)
  `).run(token, now, now, deviceId, locale ?? 'zh-CN', locale ?? null)
}

export function deletePushToken(db: DatabaseSync, token: string, deviceId?: string) {
  db.prepare('DELETE FROM push_tokens WHERE token = ? AND (? IS NULL OR device_id = ?)').run(token, deviceId ?? null, deviceId ?? null)
}

export function listPushTokens(db: DatabaseSync) {
  const schema = z.object({
    token: z.string(),
    updated_at_ms: z.int(),
    locale: supportedLocaleSchema.catch('zh-CN'),
  })
  return db.prepare('SELECT token, updated_at_ms, locale FROM push_tokens ORDER BY rowid').all().map((row) => schema.parse(row))
}

export function hasActivePushToken(db: DatabaseSync, token: string, updatedAtMs: number): boolean {
  return Boolean(db.prepare('SELECT 1 FROM push_tokens WHERE token = ? AND updated_at_ms = ?').get(token, updatedAtMs))
}

export function deleteStalePushToken(db: DatabaseSync, token: ReturnType<typeof listPushTokens>[number]) {
  db.prepare('DELETE FROM push_tokens WHERE token = ? AND updated_at_ms = ?').run(token.token, token.updated_at_ms)
}

const receiptSchema = z.discriminatedUnion('result', [
  z.strictObject({ result: z.literal('accepted') }),
  z.strictObject({ result: z.literal('rejected'), reason: z.string() }),
])
type TokenReceipt = z.infer<typeof receiptSchema>
const storedReceipts = z.record(z.string(), receiptSchema)

const storedDelivery = z.object({
  id: z.string(), kind: z.enum(['permission', 'scheduled_reminder', 'done', 'heartbeat', 'ambient']),
  session_id: z.string(), dedupe_key: z.string(), payload: z.string(), token_receipts: z.string(), attempts: z.int(),
  created_at_ms: z.int(),
})

export function nextDeliveryAt(db: DatabaseSync) {
  const row = db.prepare(`
    SELECT next_attempt_at_ms FROM delivery_outbox WHERE status = 'pending' ORDER BY next_attempt_at_ms LIMIT 1
  `).get()
  return typeof row?.next_attempt_at_ms === 'number' ? row.next_attempt_at_ms : undefined
}

export function claimDelivery(db: DatabaseSync, now: number) {
  const row = db.prepare(`
    UPDATE delivery_outbox SET status = 'sending', attempts = attempts + 1
    WHERE id = (SELECT id FROM delivery_outbox WHERE status = 'pending' AND next_attempt_at_ms <= ?
      ORDER BY next_attempt_at_ms, rowid LIMIT 1) AND status = 'pending'
    RETURNING *
  `).get(now)
  if (row) {
    const { token_receipts, ...delivery } = storedDelivery.parse(row)
    return { ...delivery, receipts: new Map<string, TokenReceipt>(Object.entries(storedReceipts.parse(JSON.parse(token_receipts)))) }
  }
}

export type ClaimedDelivery = NonNullable<ReturnType<typeof claimDelivery>>

export function deliveryTaskSessionId(delivery: ClaimedDelivery) {
  if (delivery.kind !== 'permission' && delivery.kind !== 'done') return
  const route = z.object({ taskSessionId: taskSessionIdSchema }).safeParse(JSON.parse(delivery.payload))
  if (route.success && route.data.taskSessionId === delivery.session_id) return route.data.taskSessionId
}

export function deliveryAmbientVariant(delivery: ClaimedDelivery) {
  if (delivery.kind !== 'ambient') return
  const parsed = z.object({ variant: z.literal('alert') }).safeParse(JSON.parse(delivery.payload))
  if (parsed.success) return parsed.data.variant
}

export function pushPermissionExpiry(db: DatabaseSync, id: string, now: number) {
  const row = db.prepare(`
    SELECT expires_at_ms FROM permission_requests WHERE id = ? AND status = 'pending' AND expires_at_ms > ?
  `).get(id, now)
  if (typeof row?.expires_at_ms === 'number') return row.expires_at_ms
}

export function finishDelivery(db: DatabaseSync, delivery: ClaimedDelivery, outcome: PushOutcome, now: number,
  retryAt?: number,
) {
  const status = retryAt !== undefined ? 'pending' : {
    sent: 'delivered', partial: 'delivered', failed: 'failed', suppressed: 'skipped', no_tokens: 'skipped',
  }[outcome.result]
  db.prepare(`
    UPDATE delivery_outbox SET status = ?, outcome = ?, delivered_at_ms = ?, next_attempt_at_ms = ?, token_receipts = ?
    WHERE id = ? AND status = 'sending'
  `).run(status, JSON.stringify(outcome), status === 'delivered' ? now : null, retryAt ?? now,
    JSON.stringify(Object.fromEntries(delivery.receipts)), delivery.id)
}

export function sweepSendingDeliveries(db: DatabaseSync) {
  db.prepare(`
    UPDATE delivery_outbox SET status = 'unknown', outcome = ? WHERE status = 'sending'
  `).run(JSON.stringify({ result: 'failed', reason: 'interrupted_send' }))
}

export function getDelivery(db: DatabaseSync, kind: OutboxItem['kind'], dedupeKey: string) {
  const row = db.prepare(`
    SELECT status, payload FROM delivery_outbox WHERE kind = ? AND dedupe_key = ?
  `).get(kind, dedupeKey)
  if (!row || typeof row.payload !== 'string') return
  const payload: unknown = JSON.parse(row.payload)
  return { status: row.status, payload }
}
