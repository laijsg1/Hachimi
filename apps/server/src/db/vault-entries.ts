import type { DatabaseSync } from 'node:sqlite'
import { vaultEntrySchema } from '@hachimi/protocol'
import type { VaultEntry } from '@hachimi/protocol'

type Entry = Omit<VaultEntry, 'version'> & {
  recordId: string; bindingHash: string; recordVersion: number; createdAtMs: number
}

function entryFrom(row: Record<string, unknown>): Entry {
  const { version, ...entry } = vaultEntrySchema.parse({
    id: row.id, kind: row.kind, label: row.label, siteOrigin: row.site_origin ?? undefined, username: row.username ?? undefined,
    hasTotp: row.has_totp === 1, version: row.record_version, updatedAtMs: row.updated_at_ms,
  })
  return { ...entry, recordVersion: version, recordId: String(row.record_id), bindingHash: String(row.binding_hash), createdAtMs: Number(row.created_at_ms) }
}

export function vaultEntryView({ recordId: _, bindingHash: _binding, recordVersion, createdAtMs: _created, ...entry }: Entry): VaultEntry {
  return { ...entry, version: recordVersion }
}

export function getVaultEntry(db: DatabaseSync, id: string) {
  const row = db.prepare('SELECT * FROM vault_entries WHERE id = ?').get(id)
  return row && entryFrom(row)
}

export function listVaultEntries(db: DatabaseSync) {
  return db.prepare('SELECT * FROM vault_entries ORDER BY created_at_ms, id').all().map(entryFrom)
}

export function saveVaultEntry(db: DatabaseSync, entry: Entry) {
  db.prepare(`
    INSERT INTO vault_entries(id, kind, label, site_origin, username, has_totp, record_id, binding_hash, record_version, created_at_ms, updated_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET label = excluded.label, site_origin = excluded.site_origin, username = excluded.username,
      has_totp = excluded.has_totp, record_id = excluded.record_id, binding_hash = excluded.binding_hash,
      record_version = excluded.record_version, updated_at_ms = excluded.updated_at_ms
  `).run(entry.id, entry.kind, entry.label, entry.siteOrigin ?? null, entry.username ?? null, Number(entry.hasTotp), entry.recordId,
    entry.bindingHash, entry.recordVersion, entry.createdAtMs, entry.updatedAtMs)
}

export function deleteVaultEntry(db: DatabaseSync, id: string) {
  db.prepare('DELETE FROM vault_entries WHERE id = ?').run(id)
}

const cleanupPrefix = 'vault.cleanup.'
type RecordRef = Pick<Entry, 'recordId' | 'kind' | 'bindingHash' | 'recordVersion'>

export function queueVaultCleanup(db: DatabaseSync, { recordId, kind, bindingHash, recordVersion }: RecordRef) {
  db.prepare('INSERT INTO kv_state(key, value) VALUES (?, ?)').run(cleanupPrefix + recordId,
    JSON.stringify({ recordId, kind, bindingHash, recordVersion }))
}

export function vaultCleanup(db: DatabaseSync) {
  return db.prepare(`
    SELECT value FROM kv_state WHERE key GLOB 'vault.cleanup.*'
      AND NOT EXISTS (SELECT 1 FROM vault_entries WHERE record_id = substr(kv_state.key, length(?) + 1))
  `).all(cleanupPrefix).map(({ value }) => JSON.parse(String(value)) as RecordRef)
}

export function clearVaultCleanup(db: DatabaseSync, recordId: string) {
  db.prepare('DELETE FROM kv_state WHERE key = ?').run(cleanupPrefix + recordId)
}
