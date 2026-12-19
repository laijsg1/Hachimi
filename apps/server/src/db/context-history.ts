import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { maxSettledOrder } from './context-archive.ts'
import { hotExchanges } from './context-checkpoint.ts'
import { suppressedArchivedExchangeFilter, suppressedMessageFilter } from './context-suppression.ts'
import { limitBytes, limitBytesHeadTail } from './context-text.ts'
import { supervisorSchemaAvailable } from './migration-subsession-supervisor.ts'
import { readRouterForward } from './subsession-supervisor-meta.ts'
import { readValidTaskThreadCompaction, threadTranscript } from './task-threads.ts'
import { routerBatchSchemaAvailable } from './router-batches.ts'
import { freezeReplyTarget } from './message-references.ts'
import { freezeQuotedThreadItem } from './task-thread-items.ts'

export function freezeHistory(db: DatabaseSync, task: TurnV2, replyToMessageId?: string, quotedItemId?: string) {
  const { sessionId, inputWatermarkSeq, userMessageId } = task
  const settled = maxSettledOrder(db)
  const checkpoint = db.prepare(`
    SELECT summary FROM context_checkpoints WHERE session_id = ? AND watermark_seq <= ?
  `).get(sessionId, inputWatermarkSeq)
  const columns = 'e.settled_seq, e.entry_kind, e.user_excerpt, e.assistant_excerpt, e.attachment_summary'
  const scope = 'e.session_id = $session AND e.settled_seq <= $seq AND e.settled_order <= $settled AND e.user_message_id <> $origin AND e.folded_in_checkpoint = 0'
  const exchangeFilter = suppressedArchivedExchangeFilter(db, 'e')
  const msgFilter = suppressedMessageFilter(db, 'm')
  const bindings = { session: sessionId, seq: inputWatermarkSeq, settled, origin: userMessageId, limit: hotExchanges }
  const entries = routerBatchSchemaAvailable(db) ? db.prepare(`
    WITH tail AS (
      SELECT e.user_message_id, b.leader_id FROM archived_exchanges e LEFT JOIN router_batch_members b ON b.message_id = e.user_message_id
      WHERE ${scope} ${exchangeFilter} ORDER BY e.user_seq DESC LIMIT $limit
    ), roots AS (
      SELECT user_message_id FROM tail
      UNION SELECT m.message_id FROM router_batch_members m WHERE m.leader_id IN (SELECT leader_id FROM tail)
    )
    SELECT ${columns} FROM archived_exchanges e WHERE e.user_message_id IN (SELECT user_message_id FROM roots)
      AND ${scope} ${exchangeFilter} ORDER BY e.user_seq
  `).all(bindings) : db.prepare(`
    SELECT ${columns} FROM archived_exchanges e WHERE ${scope} ${exchangeFilter} ORDER BY e.user_seq DESC LIMIT $limit
  `).all(bindings).reverse()
  const thread = db.prepare('SELECT 1 FROM task_threads WHERE session_id = ?').get(sessionId)
  const briefings = !thread && supervisorSchemaAvailable(db) ? db.prepare(`
    SELECT m.seq, m.text, c.thread_session_id, tt.title
    FROM messages m
    LEFT JOIN task_thread_checkins c ON c.message_id = m.id
    LEFT JOIN task_threads tt ON tt.session_id = c.thread_session_id
    WHERE m.session_id = ? AND m.role = 'assistant' AND m.turn_id IS NULL AND m.kind IS NULL
      AND m.seq <= ? AND m.id <> ? ${msgFilter}
    ORDER BY m.seq DESC LIMIT 4
  `).all(sessionId, inputWatermarkSeq, userMessageId).reverse() : []
  const timelineItems: Array<{ seq: number; items: Array<{ role: string; text: string }> }> = [
    ...entries.map((entry) => {
      const user = [entry.user_excerpt, entry.attachment_summary].filter(Boolean).join(' ')
      const answer = String(entry.assistant_excerpt)
      return {
        seq: Number(entry.settled_seq),
        items: [
          ...(user ? [{ role: entry.user_excerpt ? 'user' : 'attachment', text: limitBytes(user, 640) }] : []),
          ...(answer ? [{ role: String(entry.entry_kind === 'exchange' || entry.entry_kind === 'legacy' ? 'assistant' : entry.entry_kind),
            text: limitBytes(answer, 640) }] : []),
        ],
      }
    }),
    ...briefings.map((row) => {
      const prefix = typeof row.thread_session_id === 'string' && typeof row.title === 'string'
        ? `[子会话 ${row.thread_session_id}（${row.title}）汇报] `
        : ''
      return {
        seq: Number(row.seq),
        items: [{ role: 'assistant', text: prefix + limitBytesHeadTail(String(row.text), 640) }],
      }
    }),
  ].sort((a, b) => a.seq - b.seq)
  const archivedHistory = timelineItems.flatMap((entry) => entry.items)
  const compaction = thread ? readValidTaskThreadCompaction(db, sessionId, inputWatermarkSeq - 1) : undefined
  const history = thread ? threadTranscript(db, sessionId, 16, inputWatermarkSeq - 1, false, true)
    .filter(({ seq, role, kind, provenance }) => seq > (compaction?.watermarkSeq ?? 0) && (role !== 'system' || provenance === 'auto_reply') && kind !== 'receipt')
    .map(({ id, role, text, provenance }) => {
      if (provenance === 'auto_reply') return { role: 'primary_assistant_reply', text: limitBytes(text, 1024) }
      if (provenance === 'router_forward') {
        const fwd = readRouterForward(db, id)
        return fwd?.primaryMessageText
          ? { role: 'user', text: limitBytes(fwd.primaryMessageText, 1024) }
          : { role: 'primary_assistant_reply', text: limitBytes(text, 1024) }
      }
      return { role, text: limitBytes(text, 1024) }
    }) : archivedHistory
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
      AND e.settled_seq <= ? AND e.settled_order <= ? ${exchangeFilter} ORDER BY h.settled_order DESC LIMIT 8
  `).all(sessionId, inputWatermarkSeq, settled, inputWatermarkSeq, settled)
  const recentWorkers = [...active, ...recent].map(({ id, generation, status, title }) => ({
    id: String(id), generation: Number(generation), status: String(status), title: limitBytes(String(title), 160),
  }))
  const replyTo = replyToMessageId ? freezeReplyTarget(db, sessionId, replyToMessageId, inputWatermarkSeq, settled) : undefined
  const quotedItem = quotedItemId ? freezeQuotedThreadItem(db, sessionId, quotedItemId) : undefined
  const controlTargets = task.source === 'router' ? db.prepare(`
    SELECT id AS turnId, generation FROM turns WHERE session_id = ? AND run_epoch = ? AND source = 'worker'
      AND execution_status IN ('queued','running')
  `).all(sessionId, task.runEpoch) : undefined
  return { version: 2, controlTargets, checkpoint: String(checkpoint?.summary ?? ''), history, recentWorkers, replyTo, quotedItem, maxSettledOrder: settled }
}
