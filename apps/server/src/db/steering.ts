import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isActiveTurn, operationReceiptSchema } from '@hachimi/protocol'
import type { TurnV2 } from '@hachimi/protocol'
import { transaction } from './database.ts'
import { cancelPendingForTurn } from './permissions.ts'
import { findTask, insertTask, readTurnInput, storeTurnInput, terminalTask } from './primary-tasks.ts'
import { continueRoutineRun } from './routines.ts'
import { turnV2From } from './rows.ts'
import { memoryRevision } from './workbench-state.ts'

export function beginCancellation(db: DatabaseSync, sessionId: string, id: string, generation: number, now: number, instruction?: string, watchdogReason?: string) {
  return transaction(db, () => {
    const old = findTask(db, id)
    if (!old || old.sessionId !== sessionId || !isActiveTurn(old.executionStatus)
      || old.executionStatus === 'cancelling' || old.generation !== generation || !['worker', 'router', 'routine'].includes(old.source)) return
    if (instruction && old.source === 'router') return
    if (instruction) db.prepare(`
      INSERT INTO steer_queue(id, target_turn_id, expected_generation, instruction, status, created_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, 'pending', ?, ?)
    `).run(randomUUID(), id, generation, instruction, now, now)
    db.prepare("UPDATE turns SET execution_status = 'cancelling', reason = ? WHERE id = ?").run(watchdogReason ?? null, id)
    const permissions = cancelPendingForTurn(db, id, now)
    const task = findTask(db, id)
    if (!task) throw new Error('取消目标不存在')
    return { task, permissions, queued: old.executionStatus === 'queued' }
  })
}

export function recordOperation(db: DatabaseSync, task: TurnV2, toolCallId: string, target: string | null,
  status: 'dispatched_unknown' | 'succeeded' | 'failed', now: number) {
  const row = status === 'dispatched_unknown' ? db.prepare(`
    INSERT OR IGNORE INTO operation_receipts (id, turn_id, generation, tool_call_id, target_summary, status, created_at_ms, updated_at_ms)
    SELECT ?, id, generation, ?, ?, ?, ?, ? FROM turns WHERE id = ? AND generation = ?
      AND run_epoch = ? AND execution_status = 'running' RETURNING *
  `).get(randomUUID(), toolCallId, target, status, now, now, task.id, task.generation, task.runEpoch) : db.prepare(`
    UPDATE operation_receipts SET status = ?, updated_at_ms = ? WHERE turn_id = ? AND generation = ?
      AND tool_call_id = ? AND status = 'dispatched_unknown' RETURNING *
  `).get(status, now, task.id, task.generation, toolCallId)
  return row ? operationReceiptSchema.parse({
    id: row.id, turnId: row.turn_id, generation: row.generation, toolCallId: row.tool_call_id,
    targetSummary: row.target_summary, status: row.status, createdAtMs: row.created_at_ms, updatedAtMs: row.updated_at_ms,
  }) : undefined
}

export function hasUnknownOperation(db: DatabaseSync, task: TurnV2) {
  return Boolean(db.prepare(`
    SELECT 1 FROM operation_receipts WHERE turn_id = ? AND generation = ? AND status = 'dispatched_unknown'
  `).get(task.id, task.generation))
}

function continueSteer(db: DatabaseSync, task: TurnV2, now: number, epoch: string) {
  const row = db.prepare(`
    UPDATE steer_queue SET status = 'dispatching', updated_at_ms = ? WHERE target_turn_id = ?
      AND expected_generation = ? AND status = 'pending' RETURNING *
  `).get(now, task.id, task.generation)
  if (!row || typeof row.instruction !== 'string') return
  const { desktop, attachmentIds } = readTurnInput(db, task.id)
  const successor = insertTask(db, {
    sessionId: task.sessionId, userMessageId: task.userMessageId, parentTurnId: task.id, generation: task.generation + 1,
    source: task.source, title: task.title, inputWatermarkSeq: task.inputWatermarkSeq,
    memoryRevision: memoryRevision(db), runEpoch: epoch, now,
  })
  const receipts = db.prepare(`
    SELECT coalesce(target_summary, tool_call_id) AS summary FROM operation_receipts
    WHERE turn_id = ? AND generation = ? AND status = 'succeeded' ORDER BY rowid LIMIT 32
  `).all(task.id, task.generation)
  const summary = receipts.map(({ summary }) => '已确认成功的操作：' + String(summary)).join('\n')
  storeTurnInput(db, successor, summary ? summary + '\n\n用户新指令：' + row.instruction : row.instruction, attachmentIds, desktop)
  db.prepare("UPDATE steer_queue SET status = 'consumed', successor_turn_id = ?, updated_at_ms = ? WHERE id = ?")
    .run(successor.id, now, row.id ?? null)
  if (task.source === 'routine') continueRoutineRun(db, task.id, successor.id)
  return successor
}

const uncertainReason = '执行已隔离，外部结果需要人工核对'

export function settleCancellation(db: DatabaseSync, task: TurnV2, now: number, epoch: string, drained: boolean) {
  return transaction(db, () => {
    const uncertain = !drained || hasUnknownOperation(db, task)
    const watchdogReason = findTask(db, task.id)?.reason
    const result = terminalTask(db, task, uncertain ? 'interrupted_unknown' : watchdogReason ? 'failed' : 'cancelled',
      now, uncertain ? uncertainReason : watchdogReason ?? null)
    if (!result) return
    if (uncertain) {
      db.prepare("UPDATE steer_queue SET status = 'needs_review', updated_at_ms = ? WHERE target_turn_id = ? AND status = 'pending'")
        .run(now, task.id)
      return result
    }
    return { ...result, successor: continueSteer(db, task, now, epoch) }
  })
}

export function recoverPrimaryTasks(db: DatabaseSync, now: number, epoch: string) {
  transaction(db, () => {
    db.prepare("UPDATE steer_queue SET status = 'needs_review', updated_at_ms = ? WHERE status = 'dispatching'").run(now)
    const stale = db.prepare(`
      SELECT t.* FROM turns t WHERE t.run_epoch <> ? AND t.source IN ('worker','router','routine')
        AND t.execution_status IN ('running','cancelling') ORDER BY t.rowid
    `).all(epoch)
    for (const row of stale) {
      const task = turnV2From(row)
      if (task.executionStatus === 'cancelling' && row.heartbeat_at_ms === null && !hasUnknownOperation(db, task)) {
        terminalTask(db, task, 'cancelled', now, null)
        continueSteer(db, task, now, epoch)
        continue
      }
      if (task.source === 'router' && task.executionStatus === 'running') {
        const dispatched = db.prepare('SELECT 1 FROM worker_dispatches WHERE router_turn_id = ?').get(task.id)
        if (dispatched) terminalTask(db, task, 'completed', now, null)
        else db.prepare("UPDATE turns SET execution_status = 'queued' WHERE id = ?").run(task.id)
      } else {
        terminalTask(db, task, 'interrupted_unknown', now, uncertainReason)
        db.prepare("UPDATE steer_queue SET status = 'needs_review', updated_at_ms = ? WHERE target_turn_id = ? AND status = 'pending'")
          .run(now, task.id)
      }
    }
    const confirmed = db.prepare(`
      SELECT t.* FROM turns t JOIN steer_queue s ON t.id = s.target_turn_id
      WHERE s.expected_generation = t.generation AND s.status = 'pending' AND t.execution_status = 'cancelled'
    `).all().map(turnV2From)
    for (const task of confirmed) {
      if (hasUnknownOperation(db, task)) {
        db.prepare("UPDATE steer_queue SET status = 'needs_review', updated_at_ms = ? WHERE target_turn_id = ? AND status = 'pending'")
          .run(now, task.id)
      } else continueSteer(db, task, now, epoch)
    }
  })
}

export function stalledTasks(db: DatabaseSync, sessionId: string, now: number, cutoff: number) {
  return db.prepare(`
    SELECT t.* FROM turns t WHERE t.session_id = ? AND t.source IN ('worker','routine') AND t.execution_status = 'running'
      AND (t.heartbeat_at_ms <= ? OR EXISTS (
        SELECT 1 FROM permission_requests p WHERE p.turn_id = t.id
        AND p.status IN ('pending','expired') AND p.expires_at_ms <= ?
      ))
  `).all(sessionId, cutoff, now).map(turnV2From)
}
