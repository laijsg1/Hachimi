import type { DatabaseSync } from 'node:sqlite'
import type { PermissionDecision, PermissionRequest } from '@hachimi/protocol'
import { transaction } from './database.ts'
import { insertOutbox } from './outbox.ts'
import { permissionFrom } from './rows.ts'
import { touchSession } from './sessions.ts'

export function createPermissionWithOutbox(db: DatabaseSync, permission: PermissionRequest, extend?: (id: string) => void) {
  return transaction(db, () => {
    const p = permission
    const row = db.prepare(`
      INSERT INTO permission_requests (id, session_id, turn_id, tool_call_id, action, target_summary, options,
        status, created_at_ms, expires_at_ms, run_epoch)
      SELECT ?, t.session_id, t.id, ?, ?, ?, ?, 'pending', ?, ?, t.run_epoch FROM turns t
      WHERE t.id = ? AND t.session_id = ? AND t.run_epoch = ? AND t.execution_status = 'running'
      RETURNING *
    `).get(p.id, p.toolCallId, p.action, p.targetSummary, JSON.stringify(p.options), p.createdAtMs,
      p.expiresAtMs, p.turnId, p.sessionId, p.runEpoch)
    if (!row) return
    extend?.(p.id)
    insertOutbox(db, {
      kind: 'permission', sessionId: p.sessionId, dedupeKey: p.id, payload: { permissionId: p.id }, now: p.createdAtMs,
    })
    touchSession(db, p.sessionId, p.createdAtMs)
    return permissionFrom(row)
  })
}

export function getPermission(db: DatabaseSync, id: string) {
  const row = db.prepare('SELECT * FROM permission_requests WHERE id = ?').get(id)
  return row && permissionFrom(row)
}

export function resolvePermissionAtomic(
  db: DatabaseSync, id: string, decision: PermissionDecision, now: number, runEpoch: string,
) {
  return transaction(db, () => {
    const current = getPermission(db, id)
    if (!current) return { result: 'missing' } as const
    if (current.status !== 'pending' || current.runEpoch !== runEpoch) return { result: 'stale' } as const
    if (current.expiresAtMs <= now) return { result: 'expired' } as const

    const optionId = decision.outcome === 'selected' ? decision.optionId : null
    const option = current.options.find((candidate) => candidate.optionId === optionId)
    if (optionId !== null && !option) return { result: 'invalid_option' } as const
    const status = option ? (option.kind === 'reject_once' ? 'rejected' : 'approved') : 'cancelled'
    const row = db.prepare(`
      UPDATE permission_requests SET status = ?, resolved_at_ms = ?, selected_option_id = ?
      WHERE id = ? AND status = 'pending' AND expires_at_ms > ? AND run_epoch = ?
      RETURNING *
    `).get(status, now, optionId, id, now, runEpoch)
    if (!row) return { result: 'stale' } as const
    const permission = permissionFrom(row)
    recordResolution(db, permission, now)
    return { result: 'resolved', permission } as const
  })
}

export function expireOverduePermissions(db: DatabaseSync, now: number, runEpoch: string) {
  return transaction(db, () => {
    const permissions = db.prepare(`
      UPDATE permission_requests SET status = 'expired', resolved_at_ms = ?
      WHERE status = 'pending' AND expires_at_ms <= ? AND run_epoch = ? RETURNING *
    `).all(now, now, runEpoch).map(permissionFrom)
    for (const permission of permissions) recordResolution(db, permission, now)
    return permissions
  })
}

export function cancelPendingForTurn(db: DatabaseSync, turnId: string, now: number) {
  const permissions = db.prepare(`
    UPDATE permission_requests SET status = CASE WHEN expires_at_ms <= ? THEN 'expired' ELSE 'cancelled' END,
      resolved_at_ms = ? WHERE turn_id = ? AND status = 'pending' RETURNING *
  `).all(now, now, turnId).map(permissionFrom)
  for (const permission of permissions) recordResolution(db, permission, now)
  return permissions
}

export function interruptOldPermissions(db: DatabaseSync, runEpoch: string, now: number) {
  const permissions = db.prepare(`
    UPDATE permission_requests SET status = 'interrupted', resolved_at_ms = ?
    WHERE run_epoch <> ? AND status = 'pending' RETURNING *
  `).all(now, runEpoch).map(permissionFrom)
  for (const permission of permissions) recordResolution(db, permission, now)
  return permissions
}

export function interruptBrokerPermissions(db: DatabaseSync, now: number) {
  const permissions = db.prepare(`
    UPDATE permission_requests SET status = 'interrupted', resolved_at_ms = ?
    WHERE status = 'pending' AND id IN (SELECT permission_id FROM broker_approvals) RETURNING *
  `).all(now).map(permissionFrom)
  for (const permission of permissions) recordResolution(db, permission, now)
  return permissions
}

function recordResolution(db: DatabaseSync, permission: PermissionRequest, now: number) {
  db.prepare(`
    UPDATE delivery_outbox SET status = 'skipped', outcome = ?
    WHERE kind = 'permission' AND dedupe_key = ? AND status = 'pending'
  `).run(JSON.stringify({ result: 'suppressed', reason: 'permission-inactive' }), permission.id)
  touchSession(db, permission.sessionId, now)
}
