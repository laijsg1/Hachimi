import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { DesktopTakeoverReason, TurnV2 } from '@hachimi/protocol'
import { desktopTakeoverVersion } from './migration-desktop-takeover.ts'
import { taskChainId } from './task-chains.ts'

export const desktopTakeoverWaitTtlMs = 30 * 60_000

export type PendingDesktopTakeover = {
  scopeId: string
  reason: DesktopTakeoverReason
  summary: string | null
  daemonInstanceId: string
  browserEpoch: number
  scopeIncarnation: number
}

export function desktopTakeoverSchemaAvailable(db: DatabaseSync): boolean {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= desktopTakeoverVersion
}

export function insertTakeoverWaitInTransaction(
  db: DatabaseSync,
  task: TurnV2,
  input: PendingDesktopTakeover,
  now: number,
): boolean {
  if (!desktopTakeoverSchemaAvailable(db)) return false
  const chainId = taskChainId(db, task.id)
  if (!chainId) return false
  const taskRow = db.prepare('SELECT rowid FROM turns WHERE id = ?').get(task.id)
  if (typeof taskRow?.rowid !== 'number') return false
  const taskRowid = taskRow.rowid

  const chainConflict = db.prepare(`
    SELECT 1 FROM task_chain_turns m JOIN turns t ON t.id = m.turn_id
    WHERE m.chain_id = ? AND t.id <> ? AND (t.execution_status IN ('queued','running','cancelling') OR t.rowid > ?)
    LIMIT 1
  `).get(chainId, task.id, taskRowid)
  if (chainConflict) return false

  const isThread = Boolean(db.prepare('SELECT 1 FROM task_threads WHERE session_id = ?').get(task.sessionId))
  if (isThread) {
    const threadConflict = db.prepare(`
      SELECT 1 FROM turns t
      WHERE t.session_id = ? AND t.id <> ? AND (t.execution_status IN ('queued','running','cancelling') OR t.rowid > ?)
      LIMIT 1
    `).get(task.sessionId, task.id, taskRowid)
    if (threadConflict) return false
  }

  const pendingSteer = db.prepare(`
    SELECT 1 FROM task_chain_turns m JOIN steer_queue s ON s.target_turn_id = m.turn_id
    WHERE m.chain_id = ? AND s.status IN ('pending','dispatching') LIMIT 1
  `).get(chainId)
  if (pendingSteer) return false

  db.prepare(`
    UPDATE desktop_takeover_waits
    SET status = 'superseded', updated_at_ms = ?
    WHERE status = 'waiting' AND (scope_id = ? OR chain_id = ?)
  `).run(now, input.scopeId, chainId)

  db.prepare(`
    INSERT INTO desktop_takeover_waits (
      id, scope_id, session_id, chain_id, turn_id, user_message_id,
      reason, summary, daemon_instance_id, browser_epoch, scope_incarnation,
      status, resumed_turn_id, created_at_ms, updated_at_ms, expires_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', NULL, ?, ?, ?)
  `).run(
    randomUUID(),
    input.scopeId,
    task.sessionId,
    chainId,
    task.id,
    task.userMessageId,
    input.reason,
    input.summary,
    input.daemonInstanceId,
    input.browserEpoch,
    input.scopeIncarnation,
    now,
    now,
    now + desktopTakeoverWaitTtlMs,
  )
  return true
}

export function supersedeTakeoverWaits(
  db: DatabaseSync,
  target: { chainId?: string; sessionId?: string },
  now: number,
): number {
  if (!desktopTakeoverSchemaAvailable(db)) return 0
  const clauses: string[] = []
  const params: SQLInputValue[] = [now]
  if (target.chainId) {
    clauses.push('chain_id = ?')
    params.push(target.chainId)
  }
  if (target.sessionId) {
    clauses.push('session_id = ?')
    params.push(target.sessionId)
  }
  if (!clauses.length) return 0
  const result = db.prepare(`
    UPDATE desktop_takeover_waits
    SET status = 'superseded', updated_at_ms = ?
    WHERE status = 'waiting' AND (${clauses.join(' OR ')})
  `).run(...params)
  return Number(result.changes)
}
