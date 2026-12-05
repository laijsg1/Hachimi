import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { maxSettledOrder } from './context-archive.ts'
import { hotExchanges } from './context-checkpoint.ts'
import { limitBytes } from './context-text.ts'
import { readValidTaskThreadCompaction, threadTranscript } from './task-threads.ts'
import { routerBatchSchemaAvailable } from './router-batches.ts'
import { freezeReplyTarget } from './message-references.ts'

export function freezeHistory(db: DatabaseSync, task: TurnV2, replyToMessageId?: string) {
  const { sessionId, inputWatermarkSeq, userMessageId } = task
  const settled = maxSettledOrder(db)
  const checkpoint = db.prepare(`
    SELECT summary FROM context_checkpoints WHERE session_id = ? AND watermark_seq <= ?
  `).get(sessionId, inputWatermarkSeq)
  const columns = 'entry_kind, user_excerpt, assistant_excerpt, attachment_summary'
  const scope = 'session_id = $session AND settled_seq <= $seq AND settled_order <= $settled AND user_message_id <> $origin AND folded_in_checkpoint = 0'
  const bindings = { session: sessionId, seq: inputWatermarkSeq, settled, origin: userMessageId, limit: hotExchanges }
  const entries = routerBatchSchemaAvailable(db) ? db.prepare(`
    WITH tail AS (
      SELECT user_message_id, b.leader_id FROM archived_exchanges e LEFT JOIN router_batch_members b ON b.message_id = e.user_message_id
      WHERE ${scope} ORDER BY user_seq DESC LIMIT $limit
    ), roots AS (
      SELECT user_message_id FROM tail
      UNION SELECT m.message_id FROM router_batch_members m WHERE m.leader_id IN (SELECT leader_id FROM tail)
    )
    SELECT ${columns} FROM archived_exchanges WHERE user_message_id IN (SELECT user_message_id FROM roots)
      AND ${scope} ORDER BY user_seq
  `).all(bindings) : db.prepare(`
    SELECT ${columns} FROM archived_exchanges WHERE ${scope} ORDER BY user_seq DESC LIMIT $limit
  `).all(bindings).reverse()
  const archivedHistory = entries.flatMap((entry) => {
    const user = [entry.user_excerpt, entry.attachment_summary].filter(Boolean).join(' ')
    const answer = String(entry.assistant_excerpt)
    return [
      ...(user ? [{ role: entry.user_excerpt ? 'user' : 'attachment', text: limitBytes(user, 640) }] : []),
      ...(answer ? [{ role: String(entry.entry_kind === 'exchange' || entry.entry_kind === 'legacy' ? 'assistant' : entry.entry_kind),
        text: limitBytes(answer, 640) }] : []),
    ]
  })
  const thread = db.prepare('SELECT 1 FROM task_threads WHERE session_id = ?').get(sessionId)
  const compaction = thread ? readValidTaskThreadCompaction(db, sessionId, inputWatermarkSeq - 1) : undefined
  const history = thread ? threadTranscript(db, sessionId, 16, inputWatermarkSeq - 1, false, true)
    .filter(({ seq, role, kind, provenance }) => seq > (compaction?.watermarkSeq ?? 0) && (role !== 'system' || provenance === 'auto_reply') && kind !== 'receipt')
    .map(({ role, text, provenance }) => ({ role: provenance === 'auto_reply' ? 'primary_assistant_reply' : role, text: limitBytes(text, 1024) })) : archivedHistory
  const active = db.prepare(`
    SELECT id, generation, execution_status AS status, title FROM turns
    WHERE session_id = ? AND input_watermark_seq <= ? AND source = 'worker'
      AND execution_status IN ('queued','running','cancelling') ORDER BY rowid DESC LIMIT 8
  `).all(sessionId, inputWatermarkSeq)
  const recent = db.prepare(`
    SELECT h.worker_turn_id AS id, t.generation, h.status, h.headline AS title
    FROM worker_handoffs h JOIN turns t ON t.id = h.worker_turn_id
    JOIN archived_exchanges e ON e.user_message_id = h.origin_user_message_id AND e.session_id = h.session_id
    WHERE h.session_id = ? AND h.settled_seq <= ? AND h.settled_order <= ?
      AND e.settled_seq <= ? AND e.settled_order <= ? ORDER BY h.settled_order DESC LIMIT 8
  `).all(sessionId, inputWatermarkSeq, settled, inputWatermarkSeq, settled)
  const recentWorkers = [...active, ...recent].map(({ id, generation, status, title }) => ({
    id: String(id), generation: Number(generation), status: String(status), title: limitBytes(String(title), 160),
  }))
  const replyTo = replyToMessageId ? freezeReplyTarget(db, sessionId, replyToMessageId, inputWatermarkSeq, settled) : undefined
  const controlTargets = task.source === 'router' ? db.prepare(`
    SELECT id AS turnId, generation FROM turns WHERE session_id = ? AND run_epoch = ? AND source = 'worker'
      AND execution_status IN ('queued','running')
  `).all(sessionId, task.runEpoch) : undefined
  return { version: 2, controlTargets, checkpoint: String(checkpoint?.summary ?? ''), history, recentWorkers, replyTo, maxSettledOrder: settled }
}
