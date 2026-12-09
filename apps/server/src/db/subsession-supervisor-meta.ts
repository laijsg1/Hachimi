import { basename } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  taskThreadAutoReplyMetaSchema,
  taskThreadCheckinMetaSchema,
  type TaskThreadAutoReplyMeta,
  type TaskThreadCheckinMeta,
} from '@hachimi/protocol'
import { supervisorSchemaAvailable } from './migration-subsession-supervisor.ts'
import { subsessionRouterSchemaAvailable } from './migration-subsession-router.ts'
import { findRouterBatch, routerBatchSources } from './router-batches.ts'

function repoNameFromCwd(cwd: unknown) {
  if (typeof cwd !== 'string' || !cwd) return null
  if (cwd === '/') return '/'
  return basename(cwd) || cwd
}

export function enqueueSupervisorJobInTransaction(
  db: DatabaseSync,
  input: {
    sourceTurnId: string
    threadSessionId: string
    sourceStatus: 'completed' | 'failed' | 'interrupted_unknown'
    sourceReason: string | null
    now: number
  },
) {
  if (!supervisorSchemaAvailable(db)) return false
  const thread = db.prepare(`
    SELECT primary_session_id, launch_state FROM task_threads WHERE session_id = ?
  `).get(input.threadSessionId)
  if (!thread || thread.launch_state !== 'started' || typeof thread.primary_session_id !== 'string') return false
  const result = db.prepare(`
    INSERT OR IGNORE INTO task_thread_supervisor_jobs (
      source_turn_id, primary_session_id, thread_session_id, source_status, status, source_reason, created_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)
  `).run(input.sourceTurnId, thread.primary_session_id, input.threadSessionId, input.sourceStatus, input.sourceReason, input.now, input.now)
  return Boolean(result.changes)
}

export function readCheckinMetadata(db: DatabaseSync, messageId: string): TaskThreadCheckinMeta | undefined {
  if (!supervisorSchemaAvailable(db)) return undefined
  const row = db.prepare(`
    SELECT c.thread_session_id, c.category, c.summary, c.resolved_at_ms, c.resolved_reason,
      tt.title, tt.cwd, tt.branch_label
    FROM task_thread_checkins c
    JOIN task_threads tt ON tt.session_id = c.thread_session_id
    WHERE c.message_id = ?
  `).get(messageId)
  if (!row) return undefined
  return taskThreadCheckinMetaSchema.parse({
    threadSessionId: row.thread_session_id,
    threadTitle: row.title,
    category: row.category,
    summary: row.summary,
    repoName: repoNameFromCwd(row.cwd),
    branchLabel: typeof row.branch_label === 'string' ? row.branch_label : null,
    resolvedAtMs: typeof row.resolved_at_ms === 'number' ? row.resolved_at_ms : null,
    resolvedReason: typeof row.resolved_reason === 'string' ? row.resolved_reason : null,
  })
}

export function readAutoReplyMetadata(db: DatabaseSync, messageId: string): TaskThreadAutoReplyMeta | undefined {
  if (!supervisorSchemaAvailable(db)) return undefined
  const row = db.prepare(`
    SELECT source_turn_id, reason FROM task_thread_auto_replies WHERE message_id = ?
  `).get(messageId)
  if (!row) return undefined
  return taskThreadAutoReplyMetaSchema.parse({
    sourceTurnId: row.source_turn_id,
    reason: row.reason,
  })
}

export function isAutoReplyMessage(db: DatabaseSync, messageId: string): {
  sourceTurnId: string
  reason: string
  primarySessionId: string
  replyText: string
} | undefined {
  if (!supervisorSchemaAvailable(db)) return undefined
  const row = db.prepare(`
    SELECT ar.source_turn_id, ar.reason, tt.primary_session_id, m.text
    FROM task_thread_auto_replies ar
    JOIN task_threads tt ON tt.session_id = ar.session_id
    JOIN messages m ON m.id = ar.message_id
    WHERE ar.message_id = ?
  `).get(messageId)
  if (!row) return undefined
  return {
    sourceTurnId: String(row.source_turn_id),
    reason: String(row.reason),
    primarySessionId: String(row.primary_session_id),
    replyText: String(row.text),
  }
}

export function readRouterForward(db: DatabaseSync, messageId: string): {
  primaryMessageId: string
  primaryMessageText: string
  routerTurnId: string
  forwardText: string
} | undefined {
  if (!subsessionRouterSchemaAvailable(db)) return undefined
  const row = db.prepare(`
    SELECT rf.primary_message_id, rf.router_turn_id, pm.session_id AS primary_session_id, pm.text AS primary_text, fm.text AS forward_text
    FROM task_thread_router_forwards rf
    JOIN messages pm ON pm.id = rf.primary_message_id
    JOIN messages fm ON fm.id = rf.message_id
    WHERE rf.message_id = ?
  `).get(messageId)
  if (!row) return undefined
  const primaryMessageId = String(row.primary_message_id)
  const primarySessionId = String(row.primary_session_id)
  const batch = findRouterBatch(db, primarySessionId, primaryMessageId)
  const batchText = batch && batch.count > 1
    ? routerBatchSources(db, primarySessionId, primaryMessageId).map(({ text }) => text).filter(Boolean).join('\n\n')
    : ''
  return {
    primaryMessageId,
    primaryMessageText: batchText || String(row.primary_text),
    routerTurnId: String(row.router_turn_id),
    forwardText: String(row.forward_text),
  }
}
