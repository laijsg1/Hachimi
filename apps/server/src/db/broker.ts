import { invalidateDeviceCredentials } from './pairing.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { z } from 'zod'
import { transaction } from './database.ts'
import { readState, saveState } from './runtime-state.ts'
import { interruptBrokerPermissions } from './permissions.ts'
import { invalidateVaultEntries } from './vault-templates.ts'
import { recordOperation } from './steering.ts'

const account = z.object({
  id: z.string(), connection_id: z.string(), label: z.string(), endpoint: z.string(), record_id: z.string(),
  binding_hash: z.string(), credential_version: z.number(), record_version: z.number(),
  status: z.enum(['connected', 'disconnected', 'reconnect_required', 'reverify_required']),
})

export function getBrokerAccount(db: DatabaseSync, id: string) {
  const row = db.prepare('SELECT * FROM broker_accounts WHERE id = ?').get(id)
  return row && account.parse(row)
}

export function saveBrokerAccount(db: DatabaseSync, entry: {
  id: string; connectionId: string; label: string; endpoint: string; recordId: string; bindingHash: string; recordVersion: number
}) {
  return account.parse(db.prepare(`
    INSERT INTO broker_accounts (id, connection_id, label, endpoint, record_id, binding_hash, record_version, credential_version, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'connected')
    ON CONFLICT(id) DO UPDATE SET connection_id = excluded.connection_id, label = excluded.label, endpoint = excluded.endpoint,
      record_id = excluded.record_id, binding_hash = excluded.binding_hash, record_version = excluded.record_version,
      credential_version = CASE
        WHEN broker_accounts.status <> 'connected'
          OR broker_accounts.connection_id <> excluded.connection_id
          OR broker_accounts.endpoint <> excluded.endpoint
          OR broker_accounts.record_id <> excluded.record_id
          OR broker_accounts.binding_hash <> excluded.binding_hash
          OR broker_accounts.record_version <> excluded.record_version
        THEN broker_accounts.credential_version + 1
        ELSE broker_accounts.credential_version
      END,
      status = 'connected'
    RETURNING *
  `).get(entry.id, entry.connectionId, entry.label, entry.endpoint, entry.recordId, entry.bindingHash, entry.recordVersion))
}

export function disconnectBrokerAccount(db: DatabaseSync, id: string) {
  db.prepare(`
    UPDATE broker_accounts SET status = 'disconnected', credential_version = credential_version + 1 WHERE id = ?
  `).run(id)
}

export function brokerTurnIsLive(db: DatabaseSync, task: TurnV2) {
  return Boolean(db.prepare(`
    SELECT 1 FROM turns WHERE id = ? AND generation = ? AND run_epoch = ? AND source IN ('worker','routine') AND execution_status = 'running'
  `).get(task.id, task.generation, task.runEpoch))
}

export type BrokerApproval = {
  turnId: string; generation: number; accountId: string; tool: string
  paramsHash: string; credentialVersion: number; grantId: string
}

export function createBrokerApproval(db: DatabaseSync, id: string, entry: BrokerApproval) {
  db.prepare(`
    INSERT INTO broker_approvals(permission_id, turn_id, generation, account_id, tool_name, canonical_params_hash, credential_version, grant_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, entry.turnId, entry.generation, entry.accountId, entry.tool, entry.paramsHash, entry.credentialVersion, entry.grantId)
}

export function hasBrokerApproval(db: DatabaseSync, entry: BrokerApproval) {
  return Boolean(db.prepare(`
    SELECT 1 FROM broker_approvals
    WHERE turn_id = ? AND generation = ? AND account_id = ? AND tool_name = ? AND canonical_params_hash = ?
  `).get(entry.turnId, entry.generation, entry.accountId, entry.tool, entry.paramsHash))
}

export function consumeBrokerApproval(db: DatabaseSync, entry: BrokerApproval, task: TurnV2, toolCallId: string, target: string) {
  const now = Date.now()
  return transaction(db, () => {
    const row = db.prepare(`
      UPDATE broker_approvals SET consumed_at_ms = ?
      WHERE turn_id = ? AND generation = ? AND account_id = ? AND tool_name = ? AND canonical_params_hash = ?
        AND credential_version = ? AND grant_id = ? AND consumed_at_ms IS NULL
        AND permission_id IN (
          SELECT id FROM permission_requests WHERE tool_call_id = ? AND status = 'approved' AND expires_at_ms > ? AND run_epoch = ?
        )
    `).run(now, entry.turnId, entry.generation, entry.accountId, entry.tool, entry.paramsHash, entry.credentialVersion,
      entry.grantId, toolCallId, now, task.runEpoch)
    if (!row.changes) return
    const receipt = recordOperation(db, task, toolCallId, target, 'dispatched_unknown', now)
    if (!receipt) throw new Error('broker_receipt_conflict')
    return receipt
  })
}

export function vaultState(db: DatabaseSync) {
  const row = db.prepare('SELECT epoch, backup_restore_pending FROM vault_state WHERE id = 1').get()
  return { epoch: Number(row?.epoch), backupRestorePending: row?.backup_restore_pending === 1 }
}

export function invalidateBrokerState(db: DatabaseSync, cause: 'key_loss' | 'backup_restore', now = Date.now(), restoreIdentity?: string) {
  return transaction(db, () => {
    if (restoreIdentity !== undefined && !vaultState(db).backupRestorePending && readState(db, 'vault.restore_identity') === restoreIdentity) {
      return { epoch: vaultState(db).epoch, permissions: [] }
    }
    if (restoreIdentity !== undefined) saveState(db, 'vault.restore_identity', restoreIdentity)
    db.prepare('UPDATE vault_state SET epoch = epoch + 1, backup_restore_pending = 0 WHERE id = 1').run()
    db.prepare(`
      UPDATE broker_accounts SET status = CASE WHEN status = 'reconnect_required' THEN status ELSE ? END, credential_version = credential_version + 1 WHERE status <> 'disconnected'
    `).run(cause === 'key_loss' ? 'reconnect_required' : 'reverify_required')
    if (cause === 'backup_restore') invalidateDeviceCredentials(db, now)
    invalidateVaultEntries(db, cause, now)
    return { epoch: vaultState(db).epoch, permissions: interruptBrokerPermissions(db, now) }
  })
}
