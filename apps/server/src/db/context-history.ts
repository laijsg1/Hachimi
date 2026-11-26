import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'

export function freezeHistory(db: DatabaseSync, task: TurnV2) {
  const checkpoint = db.prepare(`
    SELECT watermark_seq, summary FROM context_checkpoints WHERE session_id = ? AND watermark_seq <= ?
  `).get(task.sessionId, task.inputWatermarkSeq)
  const history = db.prepare(`
    WITH candidates AS (
      SELECT * FROM messages WHERE session_id = ? AND seq > ? AND seq <= ?
        AND (kind IS NULL OR kind NOT IN ('receipt', 'system_notice')) AND id <> ?
      ORDER BY seq DESC LIMIT 256
    )
    SELECT m.role, substr(m.text, 1, 2048) AS text FROM candidates m LEFT JOIN turns t ON t.id = m.turn_id
    WHERE m.turn_id IS NULL OR m.turn_id = ? OR (
      t.execution_status = 'completed' AND NOT EXISTS (
        SELECT 1 FROM worker_dispatches d JOIN turns w ON d.worker_turn_id = w.id
        WHERE d.router_turn_id = t.id AND w.execution_status IN ('queued','running','cancelling')
      )
    )
    ORDER BY m.seq DESC LIMIT 32
  `).all(task.sessionId, Number(checkpoint?.watermark_seq ?? 0), task.inputWatermarkSeq, task.userMessageId, task.parentTurnId).reverse()
  return { history, checkpoint: typeof checkpoint?.summary === 'string' ? checkpoint.summary.slice(0, 4096) : '' }
}

export function advanceCheckpoint(db: DatabaseSync, sessionId: string, seq: number, now: number) {
  const cutoff = seq - 64
  if (cutoff < 32) return
  const previous = db.prepare('SELECT watermark_seq, summary FROM context_checkpoints WHERE session_id = ?').get(sessionId)
  const watermark = Number(previous?.watermark_seq ?? 0)
  if (cutoff - watermark < 32) return
  const pieces = db.prepare(`
    SELECT substr(m.text, 1, 384) AS text FROM messages m
    LEFT JOIN turns t ON t.id = m.turn_id WHERE m.session_id = ? AND m.seq > ? AND m.seq <= ?
      AND m.role = 'assistant' AND (m.kind IS NULL OR m.kind IN ('scheduled_reminder','worker_result'))
      AND (m.turn_id IS NULL OR t.execution_status = 'completed')
    ORDER BY m.seq DESC LIMIT 12
  `).all(sessionId, watermark, cutoff).reverse()
  const summary = [previous?.summary, ...pieces.map(({ text }) => text)]
    .filter((text) => typeof text === 'string' && text).join('\n').slice(-4096)
  db.prepare(`
    INSERT INTO context_checkpoints VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET
      watermark_seq = excluded.watermark_seq, summary = excluded.summary, updated_at_ms = excluded.updated_at_ms
  `).run(sessionId, cutoff, summary, now)
}
