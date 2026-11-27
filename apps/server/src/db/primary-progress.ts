import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { transaction } from './database.ts'
import { appendOpening, findTask } from './primary-tasks.ts'

const updates = [
  '我还在处理中，请再等我一会儿。',
  '这一步花的时间比预期长，我还在继续。',
  '还需要一点时间，有结果我就发在这里。',
]

export function appendWorkerProgress(db: DatabaseSync, task: TurnV2, now: number, interval: number) {
  return transaction(db, () => {
    const current = findTask(db, task.id)
    if (current?.executionStatus !== 'running' || current.generation !== task.generation || current.runEpoch !== task.runEpoch) return null
    const root = db.prepare(`
      SELECT t.id FROM messages m JOIN turns t ON t.id = m.turn_id
      WHERE m.id = ? AND t.session_id = ? AND t.source = 'router'
    `).get(task.userMessageId, task.sessionId)
    const router = typeof root?.id === 'string' ? findTask(db, root.id) : undefined
    if (!router) return null
    const last = db.prepare(`
      SELECT r.segment_no, m.created_at_ms FROM opening_receipts r JOIN messages m ON m.id = r.message_id
      WHERE r.turn_id = ? AND r.generation = ? ORDER BY r.segment_no DESC LIMIT 1
    `).get(router.id, router.generation)
    if (!last || Number(last.segment_no) >= updates.length) return null
    if (now - Number(last.created_at_ms) < interval) return
    const segment = Number(last.segment_no) + 1
    const message = appendOpening(db, router, updates[segment - 1]!, now, segment)
    return { message, exhausted: segment === updates.length }
  })
}
