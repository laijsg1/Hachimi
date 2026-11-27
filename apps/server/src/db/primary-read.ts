import type { DatabaseSync } from 'node:sqlite'
import type { PrimaryBootstrap, TurnV2 } from '@hachimi/protocol'
import { z } from 'zod'
import { readTransaction } from './database.ts'
import { listTasks } from './primary-tasks.ts'
import { operationReceiptFrom } from './rows.ts'
import { getSession, listMessagesV2, pendingForSession } from './sessions.ts'
import { memoryAt, memoryRevision, readSessionConfig } from './workbench-state.ts'

export function bootstrapPrimary(db: DatabaseSync, sessionId: string, epoch: string, limit: number, taskLimit: number, now: number): PrimaryBootstrap {
  return readTransaction(db, () => {
    const session = getSession(db, sessionId)
    if (!session) throw new Error('主会话不存在')
    const tailMessages = listMessagesV2(db, sessionId, { limit })
    const { tasks, total } = listTasks(db, sessionId, taskLimit, 0, false, false, now)
    const pendingReceipts = db.prepare(`
      SELECT r.* FROM operation_receipts r JOIN turns t ON t.id = r.turn_id
      WHERE t.session_id = ? AND r.status = 'dispatched_unknown'
      ORDER BY r.updated_at_ms DESC, r.id DESC LIMIT 20
    `).all(sessionId).map(operationReceiptFrom)
    return {
      session, tailMessages, syncedSeq: tailMessages.at(-1)?.seq ?? 0, oldestLoadedSeq: tailMessages[0]?.seq ?? 0,
      activeTasks: tasks, activeTasksTotal: total, pendingPermissions: pendingForSession(db, sessionId, now, epoch),
      pendingReceipts, memoryRevision: memoryRevision(db), config: readSessionConfig(db),
    }
  })
}

const frozenContext = z.object({
  checkpoint: z.string(),
  history: z.array(z.object({ role: z.string(), text: z.string() })),
})

export function readTaskContext(db: DatabaseSync, task: TurnV2) {
  return readTransaction(db, () => {
    const row = db.prepare('SELECT context FROM turn_inputs WHERE turn_id = ?').get(task.id)
    const snapshot = typeof row?.context === 'string' ? frozenContext.parse(JSON.parse(row.context)) : { checkpoint: '', history: [] }
    const origin = db.prepare(`
      SELECT substr(m.text, 1, 4096) AS text FROM messages m WHERE m.id = ? AND m.seq <= ?
    `).get(task.userMessageId, task.inputWatermarkSeq)
    const parents = db.prepare(`
      WITH RECURSIVE ancestors(id, depth) AS (
        SELECT parent_turn_id, 1 FROM turns WHERE id = ? UNION ALL
        SELECT t.parent_turn_id, a.depth + 1 FROM turns t JOIN ancestors a ON a.id = t.id WHERE a.depth < 8
      )
      SELECT substr(i.instruction, 1, 4096) AS text FROM ancestors a JOIN turn_inputs i ON i.turn_id = a.id
      JOIN turns t ON t.id = a.id WHERE t.source IN ('worker','routine') ORDER BY a.depth DESC
    `).all(task.id)
    const parentInput = [origin?.text, ...parents.map(({ text }) => text)].filter((value) => typeof value === 'string' && value)
      .join('\n\n')
    return { ...snapshot, parentInput, memory: memoryAt(db, task.memoryRevision) }
  })
}
