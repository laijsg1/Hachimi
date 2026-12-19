import type { DatabaseSync } from 'node:sqlite'
import type { MessageV2 } from '@hachimi/protocol'
import { canReplyToMessage, replyPreview, replyToSummarySchema } from '@hachimi/protocol'
import { attachmentFromRow } from './attachments.ts'
import {
  archivedExchangeExclusionSql,
  batchHasForgottenOrSuppressedMemberSql,
  isMessageForgottenOrSuppressed,
  isReplyDetailContaminated,
  suppressedAmbientNoticeFilter,
  workerHandoffExclusionSql,
} from './context-suppression.ts'
import { findRouterBatch } from './router-batches.ts'
import { limitBytes } from './context-text.ts'
import { supervisorSchemaAvailable } from './migration-subsession-supervisor.ts'
import { taskChainSchemaAvailable } from './task-chains.ts'

// Older and live messages use the same turn relationship, including after reconnect.
export function interleavedOrigin(db: DatabaseSync, message: MessageV2) {
  if (!message.turnId || (message.role !== 'assistant' && message.kind !== 'system_notice')) return
  const origin = db.prepare(`
    SELECT o.id FROM turns t JOIN messages o ON o.id = t.user_message_id
    WHERE t.id = ? AND o.session_id = ? AND o.role = 'user' AND EXISTS (
      SELECT 1 FROM messages newer WHERE newer.session_id = o.session_id AND newer.role = 'user'
        AND newer.seq > o.seq AND newer.seq < ?
    )
  `).get(message.turnId, message.sessionId, message.seq)
  if (typeof origin?.id !== 'string') return
  return origin.id
}

export function findReplyTarget(db: DatabaseSync, sessionId: string, id: string) {
  const row = db.prepare(`
    SELECT m.* FROM messages m
    WHERE m.session_id = ? AND m.id = ?
      ${suppressedAmbientNoticeFilter(db, 'm')}
  `).get(sessionId, id)
  if (!row || typeof row.role !== 'string' || !canReplyToMessage({ role: row.role, kind: row.kind as string | null })) return
  return row
}

export function summarizeReplyTarget(db: DatabaseSync, sessionId: string, id: string) {
  const row = findReplyTarget(db, sessionId, id)
  if (!row) return
  const attachments = JSON.parse(String(row.attachments)) as { name: string }[]
  return replyToSummarySchema.parse({
    id, role: row.role, previewText: replyPreview(String(row.text)) || replyPreview(attachments.map(({ name }) => name).join('、')),
    turnId: row.turn_id,
  })
}

export function replyImages(db: DatabaseSync, sessionId: string, messageId: string) {
  return db.prepare(`
    SELECT * FROM attachments WHERE session_id = ? AND message_id = ? AND origin = 'upload'
      AND stored = 1 AND media_type LIKE 'image/%' ORDER BY rowid
  `).all(sessionId, messageId).map(attachmentFromRow)
}

export function attachmentAnchors(db: DatabaseSync, messageId: string, serialized: string) {
  const files = db.prepare('SELECT name, media_type, width, height FROM attachments WHERE message_id = ? ORDER BY rowid LIMIT 8')
    .all(messageId)
  const fallback = (JSON.parse(serialized) as { name: string; mediaType: string }[]).slice(0, 8)
    .map(({ name, mediaType }) => ({ name, media_type: mediaType, width: null, height: null }))
  return (files.length ? files : fallback).map(({ name, media_type, width, height }) =>
    '[att:' + String(name) + ' ' + String(media_type) + (width && height ? ' ' + String(width) + '×' + String(height) : '') + ']').join(' ')
}

export function freezeReplyTarget(db: DatabaseSync, sessionId: string, id: string, watermarkSeq: number, maxSettledOrder: number) {
  const target = findReplyTarget(db, sessionId, id)
  const summary = summarizeReplyTarget(db, sessionId, id)
  if (!target || !summary || isMessageForgottenOrSuppressed(db, id)) return
  const root = target.role === 'user' ? id : target.turn_id && db.prepare('SELECT user_message_id FROM turns WHERE id = ? AND session_id = ?')
    .get(target.turn_id, sessionId)?.user_message_id
  if (typeof root === 'string' && root !== id && isMessageForgottenOrSuppressed(db, root)) return
  const batch = typeof root === 'string' ? findRouterBatch(db, sessionId, root) : undefined
  const exchangeExclusion = archivedExchangeExclusionSql(db, 'e')
  const batchContamExpr = batchHasForgottenOrSuppressedMemberSql(db, 'e.user_message_id')
  const settled = db.prepare(`
    SELECT e.user_excerpt, e.assistant_excerpt, e.attachment_summary, e.worker_turn_id,
      (${batchContamExpr}) AS batch_contaminated
    FROM archived_exchanges e
    WHERE e.session_id = ? AND e.user_message_id = ? AND e.settled_seq <= ? AND e.settled_order <= ?
      ${exchangeExclusion}
  `).get(sessionId, root ?? id, watermarkSeq, maxSettledOrder) as {
    user_excerpt?: string
    assistant_excerpt?: string
    attachment_summary?: string
    worker_turn_id?: string | null
    batch_contaminated?: number
  } | undefined
  const batchContaminated = Number(settled?.batch_contaminated) === 1
  const detailContaminated = isReplyDetailContaminated(db, sessionId, id)
  const shared = batch && root !== batch.rootId && !detailContaminated && db.prepare(`
    SELECT e.assistant_excerpt FROM archived_exchanges e
    WHERE e.session_id = ? AND e.user_message_id = ? AND e.settled_seq <= ? AND e.settled_order <= ?
      ${exchangeExclusion}
      AND NOT (${batchContamExpr})
  `).get(sessionId, batch.rootId, watermarkSeq, maxSettledOrder)
  const handoffExclusion = workerHandoffExclusionSql(db, 'h.origin_user_message_id', 'h.worker_turn_id')
  const handoff = !batchContaminated && !detailContaminated && settled?.worker_turn_id && db.prepare(`
    SELECT h.status, h.headline, h.key_facts, h.report_manifest FROM worker_handoffs h
    WHERE h.session_id = ? AND h.worker_turn_id = ? AND h.settled_seq <= ? AND h.settled_order <= ?
      ${handoffExclusion}
  `).get(sessionId, settled.worker_turn_id, watermarkSeq, maxSettledOrder)
  const active = root && target.kind !== 'scheduled_reminder' && db.prepare(`
    SELECT id, generation FROM turns WHERE session_id = ? AND user_message_id = ? AND source = 'worker'
      AND execution_status IN ('queued','running','cancelling') ORDER BY generation DESC, rowid DESC LIMIT 1
  `).get(sessionId, batch?.rootId ?? root)
  const settledChain = !active && target.kind !== 'scheduled_reminder' && typeof settled?.worker_turn_id === 'string' && handoff && taskChainSchemaAvailable(db)
    ? db.prepare(`
      SELECT c.id AS chain_id FROM task_chain_turns m JOIN task_chains c ON c.id = m.chain_id
      WHERE m.turn_id = ? AND c.primary_session_id = ? AND c.thread_session_id IS NULL
    `).get(settled.worker_turn_id, sessionId)
    : undefined
  const checkin = supervisorSchemaAvailable(db) ? db.prepare(`
    SELECT c.thread_session_id, tt.title
    FROM task_thread_checkins c
    JOIN task_threads tt ON tt.session_id = c.thread_session_id
    WHERE c.message_id = ? AND c.primary_session_id = ?
  `).get(id, sessionId) : undefined
  const assistant = batchContaminated || detailContaminated ? '' : String(settled?.assistant_excerpt || (shared && shared.assistant_excerpt) || '')
  const facts = [handoff && handoff.headline, handoff && handoff.key_facts]
    .filter((value) => !batch || typeof value === 'string' && !assistant.includes(value))
  const parts = detailContaminated
    ? (batchContaminated ? [settled?.user_excerpt] : [])
    : [settled?.user_excerpt, settled?.attachment_summary, assistant, ...facts, handoff && handoff.report_manifest]
  const detail = (batch ? [...new Set(parts)] : parts).filter(Boolean).join('\n')
  return {
    ...summary, text: limitBytes(String(target.text), 2048), detail: limitBytes(detail, 3072),
    imageIds: replyImages(db, sessionId, id).map(({ id: imageId }) => imageId),
    ...(active && { activeWorker: { id: String(active.id), generation: Number(active.generation) } }),
    ...(typeof settledChain?.chain_id === 'string' && typeof settled?.worker_turn_id === 'string' && handoff && {
      settledWorker: { turnId: String(settled.worker_turn_id), chainId: settledChain.chain_id, status: String(handoff.status) },
    }),
    ...(checkin && { threadCheckin: { threadSessionId: String(checkin.thread_session_id), threadTitle: String(checkin.title) } }),
  }
}
