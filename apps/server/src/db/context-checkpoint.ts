import type { DatabaseSync } from 'node:sqlite'
import { suppressedArchivedExchangeFilter } from './context-suppression.ts'
import { routerBatchSchemaAvailable } from './router-batches.ts'
import { limitBytes } from './context-text.ts'

export const hotExchanges = 12

export function advanceCheckpointByExchange(db: DatabaseSync, sessionId: string, now: number) {
  const previous = db.prepare('SELECT watermark_seq, summary FROM context_checkpoints WHERE session_id = ?').get(sessionId)
  const watermark = Number(previous?.watermark_seq ?? 0)
  const filter = suppressedArchivedExchangeFilter(db, 'e')
  const hot = db.prepare(`
    SELECT e.user_seq FROM archived_exchanges e WHERE e.session_id = ? ${filter} ORDER BY e.user_seq DESC LIMIT 1 OFFSET ?
  `).get(sessionId, hotExchanges - 1)
  if (typeof hot?.user_seq !== 'number' || hot.user_seq <= watermark) return
  const blocker = db.prepare(`
    SELECT m.seq FROM messages m LEFT JOIN turns t ON t.id = m.turn_id
    WHERE m.session_id = ? AND m.seq > ? AND m.seq < ? AND (
      t.user_message_id = m.id OR (m.turn_id IS NULL AND m.role IN ('user','assistant')
        AND (m.kind IS NULL OR m.kind IN ('scheduled_reminder','worker_result')))
    ) AND NOT EXISTS (SELECT 1 FROM archived_exchanges e WHERE e.user_message_id = m.id)
    ORDER BY m.seq LIMIT 1
  `).get(sessionId, watermark, hot.user_seq)
  const edge = Number(blocker?.seq ?? hot.user_seq)
  // Keep every member in the same checkpoint or hot-history partition.
  const spanning = routerBatchSchemaAvailable(db) && db.prepare(`
    SELECT min(m.seq) AS seq FROM router_batches b JOIN router_batch_members m USING (leader_id)
    JOIN turns t ON t.id = b.leader_id
    WHERE t.session_id = ? AND m.seq < ? AND b.high_seq >= ?
  `).get(sessionId, edge, edge)
  const cutoff = Number((spanning ? spanning.seq : null) ?? edge)
  const folded = db.prepare(`
    SELECT e.user_seq, e.user_excerpt, e.assistant_excerpt, e.attachment_summary FROM archived_exchanges e
    WHERE e.session_id = ? AND e.folded_in_checkpoint = 0 AND e.user_seq > ? AND e.user_seq < ? ${filter} ORDER BY e.user_seq
  `).all(sessionId, watermark, cutoff)
  if (!folded.length) return
  let summary = String(previous?.summary ?? '')
  for (const entry of folded) {
    const piece = [entry.user_excerpt, entry.attachment_summary, entry.assistant_excerpt]
      .filter(Boolean).map((value) => limitBytes(String(value), 384)).join('\n')
    const next = [summary, piece].filter(Boolean).join('\n')
    const lines = next.split('\n')
    let bytes = Buffer.byteLength(next)
    while (bytes > 6 * 1024 && lines.length > 1) bytes -= Buffer.byteLength(lines.shift()!) + 1
    summary = lines.join('\n')
  }
  db.prepare(`
    UPDATE archived_exchanges SET folded_in_checkpoint = 1
    WHERE session_id = ? AND user_seq > ? AND user_seq < ? AND folded_in_checkpoint = 0
      AND user_message_id IN (
        SELECT e.user_message_id FROM archived_exchanges e
        WHERE e.session_id = ? AND e.user_seq > ? AND e.user_seq < ? AND e.folded_in_checkpoint = 0 ${filter}
      )
  `).run(sessionId, watermark, cutoff, sessionId, watermark, cutoff)
  const last = db.prepare(`
    SELECT max(m.seq) AS seq FROM messages m LEFT JOIN turns t ON t.id = m.turn_id
    JOIN archived_exchanges e ON e.user_message_id = coalesce(t.user_message_id, m.id)
    WHERE m.session_id = ? AND m.seq > ? AND m.seq < ? AND e.folded_in_checkpoint = 1
  `).get(sessionId, watermark, cutoff)
  db.prepare(`
    INSERT INTO context_checkpoints VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET
      watermark_seq = excluded.watermark_seq, summary = excluded.summary, updated_at_ms = excluded.updated_at_ms
  `).run(sessionId, Number(last?.seq ?? folded.at(-1)?.user_seq), summary, now)
}
