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

export function readEvaluationMemoryStatusCounts(db: DatabaseSync) {
  const rows = db.prepare('SELECT status, count(*) AS cnt FROM memory_items GROUP BY status').all() as { status: string; cnt: number }[]
  const count = (status: string) => Number(rows.find((r) => r.status === status)?.cnt ?? 0)
  return { active: count('active'), superseded: count('superseded'), forgotten: count('forgotten') }
}

export function readEvaluationCommittedSteers(db: DatabaseSync, targetTurnId: string, expectedGeneration: number) {
  return db.prepare(`
    SELECT instruction, kind, status, successor_turn_id FROM steer_queue
    WHERE target_turn_id = ? AND expected_generation = ? AND status IN ('pending', 'dispatching', 'consumed')
    ORDER BY rowid ASC
  `).all(targetTurnId, expectedGeneration).map((row) => ({
    instruction: String(row.instruction ?? ''),
    kind: String(row.kind ?? 'steer'),
    status: String(row.status ?? ''),
    successorTurnId: typeof row.successor_turn_id === 'string' ? row.successor_turn_id : null,
  }))
}

export function readEvaluationSteerSuccessor(db: DatabaseSync, targetTurnId: string, expectedGeneration: number) {
  const row = db.prepare(`
    SELECT successor_turn_id FROM steer_queue
    WHERE target_turn_id = ? AND expected_generation = ? AND successor_turn_id IS NOT NULL
    ORDER BY rowid DESC LIMIT 1
  `).get(targetTurnId, expectedGeneration)
  return typeof row?.successor_turn_id === 'string' ? row.successor_turn_id : null
}

export function readEvaluationPermissionRequests(db: DatabaseSync, turnId: string) {
  return db.prepare(`
    SELECT id, tool_call_id, action, target_summary, status, selected_option_id
    FROM permission_requests WHERE turn_id = ? ORDER BY rowid ASC
  `).all(turnId).map((row) => ({
    id: String(row.id),
    toolCallId: String(row.tool_call_id),
    action: String(row.action),
    targetSummary: row.target_summary === null ? null : String(row.target_summary),
    status: String(row.status),
    selectedOptionId: row.selected_option_id === null ? null : String(row.selected_option_id),
  }))
}

export function readEvaluationOperationReceipts(db: DatabaseSync, turnId: string) {
  return db.prepare(`
    SELECT id, tool_call_id, target_summary, status FROM operation_receipts WHERE turn_id = ? ORDER BY rowid ASC
  `).all(turnId).map((row) => ({
    id: String(row.id),
    toolCallId: String(row.tool_call_id),
    targetSummary: row.target_summary === null ? null : String(row.target_summary),
    status: String(row.status),
  }))
}
