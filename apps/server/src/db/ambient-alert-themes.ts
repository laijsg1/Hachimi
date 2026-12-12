import type { DatabaseSync } from 'node:sqlite'
import { currentAmbientGrant } from './ambient.ts'
import type { AmbientGrant } from './ambient.ts'
import { transaction } from './database.ts'
import { ambientAlertsV3SchemaAvailable } from './migration-ambient-alerts-v3.ts'

export const ambientRepeatThemeWindowMs = 7 * 86_400_000
export const ambientRepeatThemeCooldownMs = 4 * 3_600_000
export const ambientRepeatThemeMaxActive = 20
export const ambientRepeatThemeMaxStored = 64
export const ambientRepeatThemeMaxSeenIds = 64

export type RepeatThemeSnapshot = {
  themeKey: string
  themeLabel: string
  occurrenceCount: number
  lastSeenAtMs: number
  lastAlertedAtMs: number | null
  seenObjectIds: string[]
}

export type RepeatThemeObservation = {
  themeKey: string
  themeLabel: string
  objectIds: string[]
  observedAtMs: number
  /** When true (e.g., Stage 2 judge rejected as non-alertable noise), persist seen IDs and enter cooldown. */
  cooldown?: boolean
}

export type AmbientRepeatThemePort = {
  listActive(nowMs: number): RepeatThemeSnapshot[]
  recordObservations(observations: readonly RepeatThemeObservation[], nowMs: number): void
}

function clampChars(text: string, max: number) {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  let end = max
  if (end > 0 && trimmed.charCodeAt(end - 1) >= 0xd800 && trimmed.charCodeAt(end - 1) <= 0xdbff) end--
  return trimmed.slice(0, end).trim()
}

export function normalizeRepeatThemeKey(raw: string) {
  return clampChars(raw.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim(), 120)
}

function normalizeThemeLabel(raw: string, fallbackKey: string, sanitizeLabel?: (text: string) => string) {
  const cleaned = sanitizeLabel ? sanitizeLabel(raw) : raw
  const compact = clampChars(cleaned.replace(/\s+/gu, ' ').trim(), 120)
  return compact || fallbackKey
}

function parseSeenIds(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of parsed) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (!trimmed || seen.has(trimmed)) continue
      seen.add(trimmed)
      out.push(trimmed)
    }
    return out.slice(-ambientRepeatThemeMaxSeenIds)
  } catch {
    return []
  }
}

function normalizeObjectIds(ids: readonly string[]) {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of ids) {
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function pruneThemesInTransaction(db: DatabaseSync, grantId: string, nowMs: number, windowMs: number) {
  db.prepare(`
    DELETE FROM ambient_alert_themes
    WHERE source_grant_id = ? AND last_seen_at_ms < ?
  `).run(grantId, nowMs - windowMs)
  db.prepare(`
    DELETE FROM ambient_alert_themes
    WHERE source_grant_id = ? AND theme_key IN (
      SELECT theme_key FROM ambient_alert_themes
      WHERE source_grant_id = ?
      ORDER BY last_seen_at_ms DESC, theme_key ASC
      LIMIT -1 OFFSET ?
    )
  `).run(grantId, grantId, ambientRepeatThemeMaxStored)
}

export function listActiveRepeatThemes(
  db: DatabaseSync,
  grantId: string,
  nowMs: number,
  options?: { windowMs?: number; limit?: number },
): RepeatThemeSnapshot[] {
  if (!ambientAlertsV3SchemaAvailable(db)) return []
  const windowMs = options?.windowMs ?? ambientRepeatThemeWindowMs
  const limit = Math.max(0, options?.limit ?? ambientRepeatThemeMaxActive)
  if (limit === 0) return []
  const rows = db.prepare(`
    SELECT theme_key, theme_label, occurrence_count, seen_object_ids_json, last_seen_at_ms, last_alerted_at_ms
    FROM ambient_alert_themes
    WHERE source_grant_id = ? AND last_seen_at_ms >= ?
    ORDER BY last_seen_at_ms DESC, theme_key ASC
    LIMIT ?
  `).all(grantId, nowMs - windowMs, limit)
  return rows.map((row) => ({
    themeKey: String(row.theme_key),
    themeLabel: String(row.theme_label),
    occurrenceCount: Number(row.occurrence_count ?? 0),
    lastSeenAtMs: Number(row.last_seen_at_ms),
    lastAlertedAtMs: typeof row.last_alerted_at_ms === 'number' && Number.isFinite(row.last_alerted_at_ms)
      ? row.last_alerted_at_ms
      : null,
    seenObjectIds: parseSeenIds(row.seen_object_ids_json),
  }))
}

export function recordRepeatThemeObservationsInTransaction(
  db: DatabaseSync,
  grant: AmbientGrant,
  observations: readonly RepeatThemeObservation[],
  nowMs: number,
  options?: { windowMs?: number; cooldownMs?: number; sanitizeLabel?: (text: string) => string },
) {
  if (!ambientAlertsV3SchemaAvailable(db) || observations.length === 0) return false
  if (!currentAmbientGrant(db, grant)) return false
  const windowMs = options?.windowMs ?? ambientRepeatThemeWindowMs
  const cooldownMs = options?.cooldownMs ?? ambientRepeatThemeCooldownMs
  const cutoffMs = nowMs - windowMs
  const selectExisting = db.prepare(`
    SELECT theme_label, occurrence_count, seen_object_ids_json, first_seen_at_ms, last_seen_at_ms, last_alerted_at_ms
    FROM ambient_alert_themes
    WHERE source_grant_id = ? AND theme_key = ?
    LIMIT 1
  `)
  const upsert = db.prepare(`
    INSERT INTO ambient_alert_themes (
      source_grant_id, theme_key, theme_label, occurrence_count, seen_object_ids_json,
      first_seen_at_ms, last_seen_at_ms, last_alerted_at_ms
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source_grant_id, theme_key) DO UPDATE SET
      theme_label = excluded.theme_label,
      occurrence_count = excluded.occurrence_count,
      seen_object_ids_json = excluded.seen_object_ids_json,
      first_seen_at_ms = excluded.first_seen_at_ms,
      last_seen_at_ms = excluded.last_seen_at_ms,
      last_alerted_at_ms = excluded.last_alerted_at_ms
  `)

  let mutated = false
  for (const obs of observations) {
    const themeKey = normalizeRepeatThemeKey(obs.themeKey)
    if (!themeKey) continue
    const incomingIds = normalizeObjectIds(obs.objectIds)
    if (incomingIds.length === 0) continue
    const observedAtMs = Number.isFinite(obs.observedAtMs) ? Math.trunc(obs.observedAtMs) : nowMs
    const themeLabel = normalizeThemeLabel(obs.themeLabel, themeKey, options?.sanitizeLabel)
    const existing = selectExisting.get(grant.id, themeKey)
    const expired = !existing || Number(existing.last_seen_at_ms) < cutoffMs
    const prevSeen = expired ? [] : parseSeenIds(existing.seen_object_ids_json)
    const prevSeenSet = new Set(prevSeen)
    const freshIds = incomingIds.filter((id) => !prevSeenSet.has(id))
    const prevAlertedAt = !expired && typeof existing.last_alerted_at_ms === 'number' && Number.isFinite(existing.last_alerted_at_ms)
      ? existing.last_alerted_at_ms
      : null
    const enterCooldown = obs.cooldown === true
    const inCooldown = prevAlertedAt !== null && cooldownMs > 0 && nowMs - prevAlertedAt < cooldownMs
    if (freshIds.length === 0 && !(enterCooldown && (!inCooldown || (!expired && Number(existing.occurrence_count ?? 0) > 0)))) {
      continue
    }

    const nextAlertedAt = enterCooldown ? nowMs : prevAlertedAt
    const nextCount = enterCooldown || inCooldown
      ? 0
      : (expired ? 0 : Number(existing.occurrence_count ?? 0)) + freshIds.length
    const nextSeen = [...prevSeen, ...freshIds].slice(-ambientRepeatThemeMaxSeenIds)
    const firstSeenAtMs = expired ? observedAtMs : Math.min(Number(existing.first_seen_at_ms), observedAtMs)
    const lastSeenAtMs = expired ? Math.max(observedAtMs, nowMs) : Math.max(Number(existing.last_seen_at_ms), observedAtMs, nowMs)

    upsert.run(
      grant.id,
      themeKey,
      themeLabel,
      nextCount,
      JSON.stringify(nextSeen),
      firstSeenAtMs,
      lastSeenAtMs,
      nextAlertedAt,
    )
    mutated = true
  }

  if (mutated) pruneThemesInTransaction(db, grant.id, nowMs, windowMs)
  return mutated
}

export function markRepeatThemeAlertedInTransaction(
  db: DatabaseSync,
  grantId: string,
  input: {
    themeKey: string
    themeLabel?: string
    seenObjectIds: readonly string[]
    nowMs: number
    windowMs?: number
    sanitizeLabel?: (text: string) => string
  },
) {
  if (!ambientAlertsV3SchemaAvailable(db)) return false
  const themeKey = normalizeRepeatThemeKey(input.themeKey)
  if (!themeKey) return false
  const windowMs = input.windowMs ?? ambientRepeatThemeWindowMs
  const cutoffMs = input.nowMs - windowMs
  const existing = db.prepare(`
    SELECT theme_label, seen_object_ids_json, first_seen_at_ms, last_seen_at_ms
    FROM ambient_alert_themes
    WHERE source_grant_id = ? AND theme_key = ?
    LIMIT 1
  `).get(grantId, themeKey)
  const expired = !existing || Number(existing.last_seen_at_ms) < cutoffMs
  const prevSeen = expired ? [] : parseSeenIds(existing.seen_object_ids_json)
  const mergedSeen = normalizeObjectIds([...prevSeen, ...input.seenObjectIds]).slice(-ambientRepeatThemeMaxSeenIds)
  const rawLabel = input.themeLabel?.trim() || (!expired && typeof existing.theme_label === 'string' ? existing.theme_label : '')
  const themeLabel = normalizeThemeLabel(rawLabel, themeKey, input.sanitizeLabel)
  const firstSeenAtMs = expired ? input.nowMs : Math.min(Number(existing.first_seen_at_ms), input.nowMs)
  const lastSeenAtMs = expired ? input.nowMs : Math.max(Number(existing.last_seen_at_ms), input.nowMs)

  db.prepare(`
    INSERT INTO ambient_alert_themes (
      source_grant_id, theme_key, theme_label, occurrence_count, seen_object_ids_json,
      first_seen_at_ms, last_seen_at_ms, last_alerted_at_ms
    )
    VALUES (?, ?, ?, 0, ?, ?, ?, ?)
    ON CONFLICT(source_grant_id, theme_key) DO UPDATE SET
      theme_label = excluded.theme_label,
      occurrence_count = 0,
      seen_object_ids_json = excluded.seen_object_ids_json,
      first_seen_at_ms = excluded.first_seen_at_ms,
      last_seen_at_ms = excluded.last_seen_at_ms,
      last_alerted_at_ms = excluded.last_alerted_at_ms
  `).run(
    grantId,
    themeKey,
    themeLabel,
    JSON.stringify(mergedSeen),
    firstSeenAtMs,
    lastSeenAtMs,
    input.nowMs,
  )
  pruneThemesInTransaction(db, grantId, input.nowMs, windowMs)
  return true
}

export function createAmbientRepeatThemePort(
  db: DatabaseSync,
  grant: AmbientGrant,
  options?: { windowMs?: number; cooldownMs?: number; sanitizeLabel?: (text: string) => string },
): AmbientRepeatThemePort {
  return {
    listActive(nowMs: number) {
      return listActiveRepeatThemes(db, grant.id, nowMs, { windowMs: options?.windowMs })
    },
    recordObservations(observations: readonly RepeatThemeObservation[], nowMs: number) {
      if (observations.length === 0) return
      transaction(db, () => {
        recordRepeatThemeObservationsInTransaction(db, grant, observations, nowMs, options)
      })
    },
  }
}
