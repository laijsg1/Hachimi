import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AmbientGrant } from './ambient.ts'
import { settleContextEntry } from './context-archive.ts'
import { insertOutbox } from './outbox.ts'
import { insertMessage } from './sessions.ts'

export const ambientAlertCooldownMs = 4 * 3_600_000
export const ambientAlertMaxPerGrantPerDay = 8
export const ambientAlertMaxGlobalPerHour = 6
export const ambientAlertMaxGlobalPerDay = 20

export type AmbientAlertCandidate = {
  id: string
  version: string
  slot: number
  urgency: 'high' | 'medium'
  title: string
  summary: string
  sourceLabel: string
}

export function ambientAlertBlocked(
  db: DatabaseSync,
  grantId: string,
  objectId: string,
  version: string,
  now: number,
  cooldownMs = ambientAlertCooldownMs,
) {
  if (db.prepare(`
    SELECT 1 FROM ambient_alerts
    WHERE source_grant_id = ? AND source_object_id = ? AND source_object_version = ?
    LIMIT 1
  `).get(grantId, objectId, version)) return true
  if (cooldownMs <= 0) return false
  return Boolean(db.prepare(`
    SELECT 1 FROM ambient_alerts
    WHERE source_grant_id = ? AND source_object_id = ? AND created_at_ms > ?
    LIMIT 1
  `).get(grantId, objectId, now - cooldownMs))
}

export function ambientAlertCountSince(db: DatabaseSync, grantId: string, sinceMs: number) {
  const row = db.prepare(`
    SELECT count(DISTINCT message_id) AS count FROM ambient_alerts
    WHERE source_grant_id = ? AND created_at_ms >= ?
  `).get(grantId, sinceMs)
  return Number(row?.count ?? 0)
}

export function ambientGlobalAlertCountSince(db: DatabaseSync, sinceMs: number) {
  const row = db.prepare(`
    SELECT count(DISTINCT message_id) AS count FROM ambient_alerts
    WHERE created_at_ms >= ?
  `).get(sinceMs)
  return Number(row?.count ?? 0)
}

export function ambientAlertWithinLimits(
  db: DatabaseSync,
  grantId: string,
  now: number,
  limits: { maxPerGrantPerDay?: number; maxGlobalPerHour?: number; maxGlobalPerDay?: number } = {},
) {
  const {
    maxPerGrantPerDay = ambientAlertMaxPerGrantPerDay,
    maxGlobalPerHour = ambientAlertMaxGlobalPerHour,
    maxGlobalPerDay = ambientAlertMaxGlobalPerDay,
  } = limits
  return ambientAlertCountSince(db, grantId, now - 86_400_000) < maxPerGrantPerDay
    && ambientGlobalAlertCountSince(db, now - 3_600_000) < maxGlobalPerHour
    && ambientGlobalAlertCountSince(db, now - 86_400_000) < maxGlobalPerDay
}

export function recordAmbientAlertInTransaction<T extends { id: string; version: string }>(
  db: DatabaseSync,
  input: {
    grant: AmbientGrant
    sessionId: string
    items: readonly T[]
    now: number
    sourceLabel: string
    cooldownMs?: number
    maxPerGrantPerDay?: number
    maxGlobalPerHour?: number
    maxGlobalPerDay?: number
  } & ({ formatText: (items: readonly T[]) => string; text?: never } | { text: string; formatText?: never }),
) {
  const {
    grant,
    sessionId,
    items,
    now,
    sourceLabel,
    cooldownMs = ambientAlertCooldownMs,
    maxPerGrantPerDay,
    maxGlobalPerHour,
    maxGlobalPerDay,
  } = input
  if (items.length === 0) return undefined
  const seenIds = new Set<string>()
  const unblocked = items.filter((item) => {
    if (seenIds.has(item.id) || ambientAlertBlocked(db, grant.id, item.id, item.version, now, cooldownMs)) return false
    seenIds.add(item.id)
    return true
  })
  if (unblocked.length === 0) return undefined
  if (!ambientAlertWithinLimits(db, grant.id, now, { maxPerGrantPerDay, maxGlobalPerHour, maxGlobalPerDay })) {
    return undefined
  }
  const rawText = input.formatText ? input.formatText(unblocked) : input.text
  const trimmed = rawText.trim()
  if (!trimmed) return undefined
  const message = insertMessage(db, {
    id: randomUUID(), sessionId, turnId: null, localId: null, role: 'assistant', text: trimmed, attachments: [], createdAtMs: now,
  })
  settleContextEntry(db, sessionId, message.id, now, 'heartbeat')
  const stmt = db.prepare(`
    INSERT INTO ambient_alerts (source_grant_id, source_object_id, source_object_version, grant_generation, message_id, created_at_ms)
    VALUES (?, ?, ?, ?, ?, ?)
  `)
  for (const item of unblocked) {
    stmt.run(grant.id, item.id, item.version, grant.grantGeneration, message.id, now)
  }
  insertOutbox(db, {
    kind: 'ambient',
    sessionId,
    dedupeKey: message.id,
    now,
    payload: { messageId: message.id, variant: 'alert', sourceLabel },
  })
  return message
}
