import type { DatabaseSync } from 'node:sqlite'
import { manifest, writeArchiveEntry } from './context-archive.ts'
import { attachmentAnchors } from './message-references.ts'
import { routerBatchSchemaAvailable } from './router-batches.ts'
import type { findRouterBatch } from './router-batches.ts'

export function archiveRouterBatch(db: DatabaseSync, batch: NonNullable<ReturnType<typeof findRouterBatch>>,
  sessionId: string, now: number) {
  const { leaderId, rootId, highSeq, replyId } = batch
  const blocked = db.prepare(`
    SELECT 1 FROM turns t JOIN router_batch_members m ON m.message_id = t.user_message_id
    WHERE m.leader_id = ? AND t.session_id = ? AND (
      t.execution_status IN ('queued','running','cancelling') OR EXISTS (
        SELECT 1 FROM steer_queue s WHERE s.target_turn_id = t.id AND s.status IN ('pending','dispatching')
      )
    ) LIMIT 1
  `).get(leaderId, sessionId)
  if (blocked || db.prepare('SELECT 1 FROM archived_exchanges WHERE user_message_id = ?').get(rootId)) return
  const worker = db.prepare(`
    SELECT id FROM turns WHERE user_message_id = ? AND session_id = ? AND source = 'worker'
    ORDER BY generation DESC, rowid DESC LIMIT 1
  `).get(rootId, sessionId)
  const answer = replyId && db.prepare('SELECT * FROM messages WHERE id = ? AND session_id = ?').get(replyId, sessionId)
  const timeline = db.prepare(`
    SELECT max(m.seq) AS seq FROM messages m
    WHERE m.session_id = ? AND (m.turn_id IN (
      SELECT t.id FROM turns t JOIN router_batch_members b ON b.message_id = t.user_message_id WHERE b.leader_id = ?
    ) OR m.id = (
      SELECT json_extract(action_result_json, '$.result.anchorMessageId') FROM router_decisions
      WHERE router_turn_id = ? AND committed_action = 'open_task_thread'
    ))
  `).get(sessionId, leaderId, leaderId)
  const settledSeq = Math.max(Number(timeline?.seq ?? 0), highSeq)
  const roots = db.prepare(`
    SELECT m.id, m.seq, m.text, m.attachments FROM router_batch_members b JOIN messages m ON m.id = b.message_id
    WHERE b.leader_id = ? AND m.session_id = ? ORDER BY b.seq
  `).all(leaderId, sessionId)
  for (const root of roots) {
    const response = root.id === rootId ? answer : undefined
    const anchors = [root, response].flatMap((row) => row ? [attachmentAnchors(db, String(row.id), String(row.attachments))] : [])
      .filter(Boolean).join(' ')
    writeArchiveEntry(db, { rootId: String(root.id), sessionId, userSeq: Number(root.seq), settledSeq, entryKind: 'exchange', now,
      userText: String(root.text), anchors, assistant: response ? String(response.text) : '',
      workerId: typeof worker?.id === 'string' ? worker.id : null,
      reportNames: response ? manifest(String(response.attachments)).map(({ name }) => name) : [] })
  }
  return true
}

export function recordRouterBatchReply(db: DatabaseSync, sessionId: string, rootId: string, messageId: string) {
  if (!routerBatchSchemaAvailable(db)) return
  db.prepare(`
    UPDATE router_batches SET reply_id = ? WHERE reply_id IS NULL AND leader_id IN (
      SELECT m.leader_id FROM router_batch_members m JOIN turns t ON t.id = m.leader_id
      WHERE m.message_id = ? AND t.session_id = ?
    )
  `).run(messageId, rootId, sessionId)
}
