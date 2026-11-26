import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

type OutboxItem = {
  kind: 'done' | 'permission'
  sessionId: string
  dedupeKey: string
  payload: { messageId: string } | { permissionId: string }
  now: number
  status?: 'pending' | 'skipped'
}

export function insertOutbox(db: DatabaseSync, item: OutboxItem) {
  db.prepare(`
    INSERT INTO delivery_outbox(id, kind, session_id, dedupe_key, payload, created_at_ms, status)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(randomUUID(), item.kind, item.sessionId, item.dedupeKey, JSON.stringify(item.payload), item.now, item.status ?? 'pending')
}

export function registerPushToken(db: DatabaseSync, token: string, now: number) {
  db.prepare(`
    INSERT INTO push_tokens (token, created_at_ms, updated_at_ms) VALUES (?, ?, ?)
    ON CONFLICT(token) DO UPDATE SET updated_at_ms = max(updated_at_ms, excluded.updated_at_ms)
  `).run(token, now, now)
}

export function deletePushToken(db: DatabaseSync, token: string) {
  db.prepare('DELETE FROM push_tokens WHERE token = ?').run(token)
}

export function getDelivery(db: DatabaseSync, kind: OutboxItem['kind'], dedupeKey: string) {
  const row = db.prepare(`
    SELECT status, payload FROM delivery_outbox WHERE kind = ? AND dedupe_key = ?
  `).get(kind, dedupeKey)
  if (!row || typeof row.payload !== 'string') return
  const payload: unknown = JSON.parse(row.payload)
  return { status: row.status, payload }
}
