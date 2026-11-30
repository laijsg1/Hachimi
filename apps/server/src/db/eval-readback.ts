import type { DatabaseSync } from 'node:sqlite'
import type { MemoryCategory } from '@hachimi/protocol'
import { enqueueMemoryDistillation } from './memory-items.ts'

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

export function seedEvaluationMemoryTurn(
  db: DatabaseSync,
  sessionId: string,
  activeItems: readonly { id: string; category: MemoryCategory; factKey: string; content: string }[],
  userText: string,
  adjacentAssistantText: string | undefined,
  now: number,
) {
  const insertItem = db.prepare(`
    INSERT INTO memory_items (id, category, fact_key, content, status, created_revision, retired_revision, created_at_ms, updated_at_ms)
    VALUES (?, ?, ?, ?, 'active', 1, NULL, ?, ?)
  `)
  for (const item of activeItems) {
    insertItem.run(item.id, item.category, item.factKey, item.content, now - 10_000, now - 10_000)
  }
  const insertMessage = db.prepare(`
    INSERT INTO messages (id, session_id, seq, role, text, created_at_ms)
    VALUES (?, ?, ?, ?, ?, ?)
  `)
  let seq = 1
  if (adjacentAssistantText) {
    insertMessage.run('eval-assistant-msg', sessionId, seq++, 'assistant', adjacentAssistantText, now - 1_000)
  }
  const userMessageId = 'eval-user-msg'
  insertMessage.run(userMessageId, sessionId, seq, 'user', userText, now)
  enqueueMemoryDistillation(db, userMessageId)
  return userMessageId
}
