import { drainWorkerBinding } from './session-bindings.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isActiveTurn } from '@hachimi/protocol'
import { reconcileModelFeedback } from './model-arm-stats.ts'
import { cancelPendingForTurn } from './permissions.ts'
import { findTask } from './primary-tasks.ts'

export function workerStopWatermark(db: DatabaseSync, turnId: string) {
  const row = db.prepare("SELECT json_extract(context,'$.workerStopSeq') AS seq FROM turn_inputs WHERE turn_id=?").get(turnId)
  return Number(row?.seq ?? 0)
}

export function cancelTaskInTransaction(db: DatabaseSync, sessionId: string, id: string, generation: number, now: number,
  options: { instruction?: string; sourceMessageSeq?: number; sourceMessageId?: string; kind?: 'steer' | 'append'; watchdogReason?: string; workerOnly?: boolean }) {
  const { instruction, kind = 'steer', watchdogReason, workerOnly } = options
  const old = findTask(db, id)
  if (!old || old.sessionId !== sessionId || !isActiveTurn(old.executionStatus)
    || old.generation !== generation || !['worker', 'router', 'routine'].includes(old.source)) return
  if ((workerOnly && old.source !== 'worker') || (instruction && old.source === 'router')) return
  const seq = options.sourceMessageSeq ?? null
  if (instruction && seq !== null && seq <= workerStopWatermark(db, id)) return
  const manualRoutineStop = old.source === 'routine' && !instruction && !watchdogReason
  if (old.executionStatus === 'cancelling' && old.source !== 'worker' && !manualRoutineStop) return
  if (instruction) {
    const entryId = randomUUID()
    db.prepare(`
      INSERT INTO steer_queue(id,target_turn_id,expected_generation,instruction,kind,status,created_at_ms,updated_at_ms,source_message_seq)
      VALUES (?,?,?,?,?,'pending',?,?,?)
    `).run(entryId, id, generation, instruction, kind, now, now, seq)
    if (options.sourceMessageId) {
      db.prepare('UPDATE steer_queue SET source_message_id=? WHERE id=?').run(options.sourceMessageId, entryId)
    }
  } else if ((old.source === 'worker' || manualRoutineStop) && !watchdogReason) {
    db.prepare(`UPDATE steer_queue SET status='cancelled', updated_at_ms=?
      WHERE target_turn_id=? AND expected_generation=? AND status='pending'`).run(now, id, generation)
    // Manual stops cover every source already admitted at the time of the click.
    const watermark = seq ?? Number(db.prepare('SELECT max(seq) AS seq FROM messages WHERE session_id=?').get(sessionId)?.seq)
    db.prepare(`UPDATE turn_inputs SET context=json_set(coalesce(context,'{"checkpoint":"","history":[]}'),'$.workerStopSeq',
      max(coalesce(json_extract(context,'$.workerStopSeq'),0),?)) WHERE turn_id=?`).run(watermark, id)
  }
  if (instruction && kind === 'steer' && old.source === 'worker') reconcileModelFeedback(db, old.id, 'corrected', now)
  if (old.executionStatus === 'cancelling') return { task: old, permissions: [], queued: false }
  db.prepare("UPDATE turns SET execution_status = 'cancelling', reason = ? WHERE id = ?").run(watchdogReason ?? null, id)
  drainWorkerBinding(db, old)
  const permissions = cancelPendingForTurn(db, id, now)
  const task = findTask(db, id)
  if (!task) throw new Error('取消目标不存在')
  return { task, permissions, queued: old.executionStatus === 'queued' }
}
