import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AmbientGrant } from './ambient.ts'
import { markRepeatThemeAlertedInTransaction, recordRepeatThemeObservationsInTransaction } from './ambient-alert-themes.ts'
import { settleContextEntry } from './context-archive.ts'
import { ambientAlertsV2SchemaAvailable } from './migration-ambient-alerts-v2.ts'
import { insertOutbox } from './outbox.ts'
import { timelineMessageFrom } from './rows.ts'
import { insertMessageV2 } from './sessions.ts'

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
  sender?: string
  subject?: string
  receivedAtMs?: number
  repeatThemeKey?: string
  repeatThemeLabel?: string
  repeatThemeSeenIds?: string[]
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

export function recordAmbientAlertInTransaction<T extends {
  id: string
  version: string
  urgency?: 'high' | 'medium'
  title?: string
  summary?: string
  sender?: string
  subject?: string
  receivedAtMs?: number
  sourceLabel?: string
  repeatThemeKey?: string
  repeatThemeLabel?: string
  repeatThemeSeenIds?: readonly string[]
}>(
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
    const rateLimitedThemes = unblocked.flatMap((item) =>
      item.repeatThemeKey
        ? [{
          themeKey: item.repeatThemeKey,
          themeLabel: item.repeatThemeLabel ?? item.repeatThemeKey,
          objectIds: [...(item.repeatThemeSeenIds?.length ? item.repeatThemeSeenIds : [item.id])],
          observedAtMs: item.receivedAtMs ?? now,
        }]
        : [],
    )
    if (rateLimitedThemes.length > 0) {
      recordRepeatThemeObservationsInTransaction(db, grant, rateLimitedThemes, now)
    }
    return undefined
  }
  const rawText = input.formatText ? input.formatText(unblocked) : input.text
  const trimmed = rawText.trim()
  if (!trimmed) return undefined
  const savedRow = insertMessageV2(db, {
    id: randomUUID(), sessionId, turnId: null, localId: null, role: 'assistant', text: trimmed, attachments: [], createdAtMs: now,
  })
  const messageId = String(savedRow.id)
  settleContextEntry(db, sessionId, messageId, now, 'heartbeat')
  if (ambientAlertsV2SchemaAvailable(db)) {
    const stmt = db.prepare(`
      INSERT INTO ambient_alerts (
        source_grant_id, source_object_id, source_object_version, grant_generation, message_id, created_at_ms,
        urgency, item_order, title, summary, sender, subject, received_at_ms, source_label
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    unblocked.forEach((item, index) => {
      const hasStructured = Boolean(item.urgency && item.title?.trim() && item.summary?.trim())
      stmt.run(
        grant.id, item.id, item.version, grant.grantGeneration, messageId, now,
        hasStructured ? item.urgency! : null,
        hasStructured ? index + 1 : null,
        hasStructured ? item.title!.trim() : null,
        hasStructured ? item.summary!.trim() : null,
        hasStructured && item.sender?.trim() ? item.sender.trim() : null,
        hasStructured && item.subject?.trim() ? item.subject.trim() : null,
        hasStructured && typeof item.receivedAtMs === 'number' && Number.isFinite(item.receivedAtMs) ? item.receivedAtMs : null,
        hasStructured ? (item.sourceLabel?.trim() || sourceLabel) : null,
      )
    })
  } else {
    const stmt = db.prepare(`
      INSERT INTO ambient_alerts (source_grant_id, source_object_id, source_object_version, grant_generation, message_id, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    for (const item of unblocked) {
      stmt.run(grant.id, item.id, item.version, grant.grantGeneration, messageId, now)
    }
  }
  for (const item of unblocked) {
    if (!item.repeatThemeKey) continue
    markRepeatThemeAlertedInTransaction(db, grant.id, {
      themeKey: item.repeatThemeKey,
      themeLabel: item.repeatThemeLabel,
      seenObjectIds: item.repeatThemeSeenIds?.length ? item.repeatThemeSeenIds : [item.id],
      nowMs: now,
    })
  }
  insertOutbox(db, {
    kind: 'ambient',
    sessionId,
    dedupeKey: messageId,
    now,
    payload: { messageId, variant: 'alert', sourceLabel },
  })
  return timelineMessageFrom(db, savedRow)
}
