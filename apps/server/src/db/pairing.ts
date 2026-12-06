import type { DatabaseSync } from 'node:sqlite'
import { deviceInfoSchema } from '@hachimi/protocol'
import { transaction } from './database.ts'

const deviceRecord = deviceInfoSchema.omit({ current: true })
const deviceIdentity = deviceRecord.pick({ id: true, name: true, role: true })
type Role = 'owner' | 'device'

export function insertPairingCode(db: DatabaseSync, hash: Buffer, label: string, role: Role, now: number, expiresAt: number, maxUses = 1) {
  db.prepare(
    'INSERT INTO pairing_codes (code_hash, label, role, expires_at_ms, created_at_ms, remaining_uses) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(hash, label, role, expiresAt, now, maxUses)
}

export function purgeExpiredPairingCodes(db: DatabaseSync, now: number) {
  db.prepare('DELETE FROM pairing_codes WHERE expires_at_ms <= ?').run(now)
}

export function redeemPairingCode(db: DatabaseSync, hash: Buffer, device: { id: string; hash: Buffer; name: string }, now: number) {
  return transaction(db, () => {
    const code = db.prepare('SELECT role, remaining_uses FROM pairing_codes WHERE code_hash = ? AND expires_at_ms > ?').get(hash, now) as
      | { role: unknown; remaining_uses: unknown }
      | undefined
    if (!code || typeof code.remaining_uses !== 'number' || code.remaining_uses <= 0) return
    const role = deviceIdentity.shape.role.parse(code.role)
    if (code.remaining_uses > 1) {
      db.prepare('UPDATE pairing_codes SET remaining_uses = remaining_uses - 1 WHERE code_hash = ?').run(hash)
    } else {
      db.prepare('DELETE FROM pairing_codes WHERE code_hash = ?').run(hash)
    }
    db.prepare(`
      INSERT INTO device_tokens (id, token_hash, name, role, created_at_ms, last_seen_at_ms)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(device.id, device.hash, device.name, role, now, now)
    return role
  })
}

export function findActiveDevice(db: DatabaseSync, hash: Buffer) {
  const row = db.prepare('SELECT id, name, role FROM device_tokens WHERE token_hash = ? AND revoked_at_ms IS NULL').get(hash)
  return row && deviceIdentity.parse(row)
}

export function isDeviceActive(db: DatabaseSync, id: string) {
  return Boolean(db.prepare('SELECT 1 FROM device_tokens WHERE id = ? AND revoked_at_ms IS NULL').get(id))
}

export function touchDevice(db: DatabaseSync, id: string, now: number) {
  db.prepare('UPDATE device_tokens SET last_seen_at_ms = ? WHERE id = ? AND revoked_at_ms IS NULL AND last_seen_at_ms < ?').run(now, id, now)
}

export function listActiveDevices(db: DatabaseSync, currentId: string, owner: boolean) {
  const rows = db.prepare(`
    SELECT id, name, role, created_at_ms AS createdAtMs, last_seen_at_ms AS lastSeenAtMs
    FROM device_tokens WHERE revoked_at_ms IS NULL AND (? OR id = ?) ORDER BY created_at_ms, id
  `).all(Number(owner), currentId)
  return rows.map((row) => ({ ...deviceRecord.parse(row), current: row.id === currentId }))
}

export function revokeDevice(db: DatabaseSync, id: string, now: number) {
  return transaction(db, () => {
    const updated = db.prepare('UPDATE device_tokens SET revoked_at_ms = ? WHERE id = ? AND revoked_at_ms IS NULL').run(now, id)
    db.prepare('DELETE FROM push_tokens WHERE device_id = ?').run(id)
    return updated.changes !== 0
  })
}

export function invalidateDeviceCredentials(db: DatabaseSync, now: number) {
  db.exec('DELETE FROM pairing_codes; DELETE FROM push_tokens WHERE device_id IS NOT NULL')
  db.prepare('UPDATE device_tokens SET revoked_at_ms = ? WHERE revoked_at_ms IS NULL').run(now)
}
