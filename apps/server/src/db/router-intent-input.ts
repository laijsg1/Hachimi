import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { readTransaction } from './database.ts'
import { readFrozenContext } from './primary-read.ts'
import { liveRouter } from './router-decisions.ts'

export function hasActiveIntentWorkers(db: DatabaseSync, sessionId: string) {
  return Boolean(db.prepare("SELECT 1 FROM turns WHERE session_id = ? AND source = 'worker' AND execution_status IN ('queued','running') LIMIT 1")
    .get(sessionId))
}

export function readRouterIntentInput(db: DatabaseSync, task: TurnV2) {
  return readTransaction(db, () => {
    if (!liveRouter(db, task)) return
    const origin = db.prepare("SELECT text FROM messages WHERE id = ? AND session_id = ? AND role = 'user'")
      .get(task.userMessageId, task.sessionId)
    if (typeof origin?.text !== 'string') return
    const workers = db.prepare(`
      SELECT t.id, t.generation, m.text FROM turns t JOIN messages m ON m.id = t.user_message_id
      WHERE t.session_id = ? AND t.source = 'worker' AND t.execution_status IN ('queued','running')
        AND m.session_id = t.session_id AND m.role = 'user' ORDER BY t.rowid
    `).all(task.sessionId).map(({ id, generation, text }) => ({
      turnId: String(id), generation: Number(generation), originUserText: String(text),
    }))
    const reference = readFrozenContext(db, task.id).replyTo?.activeWorker
    return {
      originUserText: origin.text,
      referencedWorker: reference ? { turnId: reference.id, generation: reference.generation } : null,
      activeWorkers: workers,
    }
  })
}

export type RouterIntentInput = NonNullable<ReturnType<typeof readRouterIntentInput>>
