import type { DatabaseSync } from 'node:sqlite'
import type { RecallBoundary } from './context-recall.ts'
import { routerBypassedMessages } from './router-context.ts'
import { isRecallSession } from './context-recall.ts'

export function routerBypassedPage(db: DatabaseSync, boundary: RecallBoundary, turnId: string,
  pointer: { sessionId: string; watermark: number; fromSeq: number }, offset: number) {
  if (pointer.sessionId !== boundary.sessionId || pointer.watermark !== boundary.watermarkSeq || !isRecallSession(db, boundary.sessionId)) return
  const delivery = db.prepare(`SELECT d.members_json, d.target_json FROM session_deliveries d JOIN session_bindings b ON b.home_scope=d.home_scope
    WHERE b.router_id=? AND b.owner_turn_id=? AND b.version=d.fence AND d.turn_id=? AND d.state='sending'`)
    .get(boundary.sessionId, turnId, turnId)
  if (!delivery) return
  const target = JSON.parse(String(delivery.target_json)) as { previousSeq: number; seq: number }
  if (pointer.fromSeq <= target.previousSeq || pointer.fromSeq > target.seq || target.seq !== pointer.watermark) return
  const members = JSON.parse(String(delivery.members_json)) as { messageId: string }[]
  return routerBypassedMessages(db, boundary.sessionId, Math.max(pointer.fromSeq - 1, offset), target.seq, members.map(({ messageId }) => messageId))
}

export function routerMessageSource(db: DatabaseSync, boundary: RecallBoundary,
  pointer: { sessionId: string; id: string; seq: number }, threadWatermark?: number) {
  if (!isRecallSession(db, boundary.sessionId)) return
  if (pointer.sessionId !== boundary.sessionId && (threadWatermark === undefined || !db.prepare(`
    SELECT 1 FROM task_threads tt JOIN messages a ON a.id=tt.anchor_message_id
    WHERE tt.session_id=? AND tt.primary_session_id=? AND a.seq<=?
  `).get(pointer.sessionId, boundary.sessionId, boundary.watermarkSeq))) return
  const watermark = pointer.sessionId === boundary.sessionId ? boundary.watermarkSeq : threadWatermark!
  if (pointer.seq > watermark) return
  return db.prepare('SELECT id,role,text FROM messages WHERE session_id=? AND id=? AND seq=?')
    .get(pointer.sessionId, pointer.id, pointer.seq)
}

export function routerAttachmentSource(db: DatabaseSync, boundary: RecallBoundary, pointer: {
  sessionId: string; messageId: string; id: string; seq: number; version: string
}) {
  const message = routerMessageSource(db, boundary, { ...pointer, id: pointer.messageId })
  if (!message || message.role !== 'user') return false
  return Boolean(db.prepare(`
    SELECT 1 FROM attachments WHERE id=? AND message_id=? AND session_id=? AND sha256=? AND stored=1 AND origin='upload'
  `).get(pointer.id, pointer.messageId, pointer.sessionId, pointer.version))
}

export function routerThreadWatermarks(db: DatabaseSync, sessionId: string, seq: number) {
  return new Map(db.prepare(`
    SELECT tt.session_id, (SELECT max(m.seq) FROM messages m WHERE m.session_id=tt.session_id) AS high_seq
    FROM task_threads tt JOIN messages a ON a.id=tt.anchor_message_id
    WHERE tt.primary_session_id=? AND a.seq<=?
  `).all(sessionId, seq).map((row) => [String(row.session_id), Number(row.high_seq)]))
}
