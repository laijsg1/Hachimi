import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { transaction } from './database.ts'
import { appendOpening, findTask } from './primary-tasks.ts'

const maxProgress = 3

function workerReceipts(db: DatabaseSync, id: string, generation: number) {
  return db.prepare(`
    SELECT m.created_at_ms, m.text FROM opening_receipts r JOIN messages m ON m.id = r.message_id
    WHERE r.turn_id = ? AND r.generation = ? ORDER BY r.segment_no DESC
  `).all(id, generation)
}

export function appendWorkerProgress(db: DatabaseSync, task: TurnV2, text: string, now: number, interval: number) {
  return transaction(db, () => {
    const current = findTask(db, task.id)
    if (current?.executionStatus !== 'running' || current.generation !== task.generation || current.runEpoch !== task.runEpoch) return null
    if (!task.parentTurnId) {
      if (!db.prepare('SELECT 1 FROM task_threads WHERE session_id = ?').get(task.sessionId)) return null
      const receipts = workerReceipts(db, current.id, current.generation)
      if (receipts.length >= maxProgress) return null
      if (receipts.some((receipt) => receipt.text === text)) return {}
      const last = receipts[0]
      const remaining = last ? interval - (now - Number(last.created_at_ms)) : 0
      if (remaining > 0) return { remaining }
      const segment = receipts.length + 1
      return { message: appendOpening(db, current, text, now, segment), exhausted: segment === maxProgress }
    }
    const root = db.prepare(`
      SELECT t.id FROM messages m JOIN turns t ON t.id = m.turn_id
      WHERE m.id = ? AND t.session_id = ? AND t.source = 'router'
    `).get(task.userMessageId, task.sessionId)
    const router = typeof root?.id === 'string' ? findTask(db, root.id) : undefined
    if (!router) return null
    const receipts = db.prepare(`
      SELECT r.segment_no, m.created_at_ms, m.text FROM opening_receipts r JOIN messages m ON m.id = r.message_id
      WHERE r.turn_id = ? ORDER BY r.segment_no DESC, m.created_at_ms DESC
    `).all(router.id)
    const last = receipts[0]
    if (!last || Number(last.segment_no) >= maxProgress) return null
    if (receipts.some((receipt) => receipt.text === text)) return {}
    const remaining = interval - (now - Number(last.created_at_ms))
    if (remaining > 0) return { remaining }
    const segment = Number(last.segment_no) + 1
    const message = appendOpening(db, router, text, now, segment)
    return { message, exhausted: segment === maxProgress }
  })
}
