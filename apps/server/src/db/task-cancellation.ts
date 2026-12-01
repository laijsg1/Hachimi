import { drainWorkerBinding } from './session-bindings.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isActiveTurn } from '@hachimi/protocol'
import { reconcileModelFeedback } from './model-arm-stats.ts'
import { cancelPendingForTurn } from './permissions.ts'
import { findTask } from './primary-tasks.ts'

export function cancelTaskInTransaction(db: DatabaseSync, sessionId: string, id: string, generation: number, now: number,
  options: { instruction?: string; kind?: 'steer' | 'append'; watchdogReason?: string; workerOnly?: boolean }) {
  const { instruction, kind = 'steer', watchdogReason, workerOnly } = options
  const old = findTask(db, id)
  if (!old || old.sessionId !== sessionId || !isActiveTurn(old.executionStatus)
    || old.executionStatus === 'cancelling' || old.generation !== generation || !['worker', 'router', 'routine'].includes(old.source)) return
  if ((workerOnly && old.source !== 'worker') || (instruction && old.source === 'router')) return
  if (instruction) db.prepare(`
    INSERT INTO steer_queue(id, target_turn_id, expected_generation, instruction, kind, status, created_at_ms, updated_at_ms)
    VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
  `).run(randomUUID(), id, generation, instruction, kind, now, now)
  if (instruction && kind === 'steer' && old.source === 'worker') reconcileModelFeedback(db, old.id, 'corrected', now)
  db.prepare("UPDATE turns SET execution_status = 'cancelling', reason = ? WHERE id = ?").run(watchdogReason ?? null, id)
  drainWorkerBinding(db, old)
  const permissions = cancelPendingForTurn(db, id, now)
  const task = findTask(db, id)
  if (!task) throw new Error('取消目标不存在')
  return { task, permissions, queued: old.executionStatus === 'queued' }
}
