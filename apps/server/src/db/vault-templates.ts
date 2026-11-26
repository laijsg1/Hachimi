import type { DatabaseSync } from 'node:sqlite'
import { vaultTemplateSchema } from '@hachimi/protocol'
import type { VaultTemplate } from '@hachimi/protocol'

function templateFrom(row: Record<string, unknown>) {
  return vaultTemplateSchema.parse({
    id: row.id, credentialId: row.credential_id, name: row.name, label: row.label, description: row.description,
    origin: row.origin, method: row.method, pathTemplate: row.path_template, authPlacement: row.auth_placement,
    authHeaderName: row.auth_header_name ?? undefined, paramSpecs: JSON.parse(String(row.param_specs)),
    outputFields: JSON.parse(String(row.output_fields)), granted: row.granted === 1, version: row.version,
    updatedAtMs: row.updated_at_ms,
  })
}

export function getVaultTemplate(db: DatabaseSync, id: string) {
  const row = db.prepare('SELECT * FROM vault_operation_templates WHERE id = ?').get(id)
  return row && templateFrom(row)
}

export function listVaultTemplates(db: DatabaseSync) {
  return db.prepare('SELECT * FROM vault_operation_templates ORDER BY created_at_ms, id').all().map(templateFrom)
}

export function grantedVaultTemplates(db: DatabaseSync, credentialId?: string) {
  const rows = credentialId === undefined
    ? db.prepare('SELECT * FROM vault_operation_templates WHERE granted = 1 ORDER BY created_at_ms, id').all()
    : db.prepare('SELECT * FROM vault_operation_templates WHERE granted = 1 AND credential_id = ? ORDER BY created_at_ms, id').all(credentialId)
  return rows.map(templateFrom)
}

export function vaultTemplateNameTaken(db: DatabaseSync, name: string, id: string) {
  return Boolean(db.prepare('SELECT 1 FROM vault_operation_templates WHERE name = ? AND id <> ?').get(name, id))
}

export function saveVaultTemplate(db: DatabaseSync, template: VaultTemplate) {
  db.prepare(`
    INSERT INTO vault_operation_templates(id, credential_id, name, label, description, origin, method, path_template,
      auth_placement, auth_header_name, param_specs, output_fields, granted, version, created_at_ms, updated_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET credential_id = excluded.credential_id, name = excluded.name, label = excluded.label,
      description = excluded.description, origin = excluded.origin, method = excluded.method, path_template = excluded.path_template,
      auth_placement = excluded.auth_placement, auth_header_name = excluded.auth_header_name, param_specs = excluded.param_specs,
      output_fields = excluded.output_fields, granted = excluded.granted, version = excluded.version, updated_at_ms = excluded.updated_at_ms
  `).run(template.id, template.credentialId, template.name, template.label, template.description, template.origin, template.method,
    template.pathTemplate, template.authPlacement, template.authHeaderName ?? null, JSON.stringify(template.paramSpecs),
    JSON.stringify(template.outputFields), Number(template.granted), template.version, template.updatedAtMs, template.updatedAtMs)
}

export function deleteVaultTemplate(db: DatabaseSync, id: string) {
  db.prepare('DELETE FROM vault_operation_templates WHERE id = ?').run(id)
}

export function invalidateVaultEntries(db: DatabaseSync, cause: 'key_loss' | 'backup_restore', now: number) {
  if (cause === 'key_loss') db.exec("DELETE FROM vault_entries; DELETE FROM kv_state WHERE key GLOB 'vault.cleanup.*'")
  else db.prepare('UPDATE vault_operation_templates SET granted = 0, version = version + 1, updated_at_ms = ? WHERE granted = 1').run(now)
}
