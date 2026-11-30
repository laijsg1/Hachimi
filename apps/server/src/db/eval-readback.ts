import type { DatabaseSync } from 'node:sqlite'

export function readEvaluationAttempts(db: DatabaseSync, turnId: string) {
  return db.prepare('SELECT model_id, thought_level, routing_mode, provider_version, attempt_no FROM model_arm_attempts WHERE turn_id = ? ORDER BY attempt_no').all(turnId)
}

export function readEvaluationWatchSources(db: DatabaseSync, watchId: string) {
  return db.prepare('SELECT source_grant_id, source_object_id FROM watch_sources WHERE watch_id = ? ORDER BY source_object_id')
    .all(watchId).map((row) => ({ grantId: String(row.source_grant_id), objectId: String(row.source_object_id) }))
}

export function readEvaluationNoticeCounts(db: DatabaseSync) {
  return {
    noticeCount: Number(db.prepare('SELECT count(*) AS n FROM ambient_notices').get()?.n),
    outboxCount: Number(db.prepare("SELECT count(*) AS n FROM delivery_outbox WHERE kind = 'ambient'").get()?.n),
  }
}

export function readEvaluationWatchAnchor(db: DatabaseSync, watchId: string) {
  const row = db.prepare('SELECT user_context_anchor FROM watch_items WHERE id = ?').get(watchId)
  const value: unknown = row ? JSON.parse(String(row.user_context_anchor)) : null
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.every((part): part is string => typeof part === 'string')) return value.join('\n')
  return null
}
