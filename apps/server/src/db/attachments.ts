import type { DatabaseSync } from 'node:sqlite'
import { uploadedAttachmentSchema } from '@hachimi/protocol'
import type { UploadedAttachment } from '@hachimi/protocol'
import { transaction } from './database.ts'

export function reserveAttachment(db: DatabaseSync, file: UploadedAttachment, storagePath: string, quota: number) {
  return transaction(db, () => {
    const used = Number(db.prepare('SELECT coalesce(sum(byte_size), 0) AS used FROM attachments').get()?.used)
    if (file.byteSize + used > quota) return false
    db.prepare(`
      INSERT INTO attachments(id, origin, name, media_type, byte_size, width, height, sha256, storage_path, created_at_ms, stored)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    `).run(file.id, file.origin, file.name, file.mediaType, file.byteSize, file.width, file.height, file.sha256, storagePath, file.createdAtMs)
    return true
  })
}

export function storeAttachment(db: DatabaseSync, id: string) {
  db.prepare('UPDATE attachments SET stored = 1 WHERE id = ?').run(id)
}

export function forgetAttachment(db: DatabaseSync, id: string) {
  db.prepare('DELETE FROM attachments WHERE id = ? AND message_id IS NULL').run(id)
}

export function attachmentFromRow(row: Record<string, unknown>) {
  return uploadedAttachmentSchema.parse({
    id: row.id, name: row.name, mediaType: row.media_type, url: '/api/attachments/' + row.id, origin: row.origin,
    byteSize: row.byte_size, width: row.width, height: row.height, sha256: row.sha256, createdAtMs: row.created_at_ms,
  })
}

export function getAttachment(db: DatabaseSync, id: string) {
  const row = db.prepare('SELECT * FROM attachments WHERE id = ? AND stored = 1').get(id)
  return row && typeof row.storage_path === 'string' ? { file: attachmentFromRow(row), path: row.storage_path } : undefined
}

export function unboundUploads(db: DatabaseSync, ids: string[]) {
  const find = db.prepare("SELECT * FROM attachments WHERE id = ? AND stored = 1 AND origin = 'upload' AND message_id IS NULL")
  return ids.flatMap((id) => {
    const row = find.get(id)
    return row ? [attachmentFromRow(row)] : []
  })
}

export function bindAttachments(db: DatabaseSync, ids: string[], session: string, message: string, turn: string, now: number) {
  const bind = db.prepare(`
    UPDATE attachments SET session_id = ?, message_id = ?, turn_id = ?, bound_at_ms = ?
    WHERE id = ? AND stored = 1 AND message_id IS NULL
  `)
  for (const id of ids) if (!bind.run(session, message, turn, now, id).changes) throw new Error('无法绑定附件')
}

export function attachmentIdsForMessage(db: DatabaseSync, messageId: string) {
  return db.prepare("SELECT id FROM attachments WHERE message_id = ? AND origin = 'upload' AND stored = 1")
    .all(messageId).flatMap(({ id }) => typeof id === 'string' ? [id] : [])
}

export function claimOrphanAttachments(db: DatabaseSync, cutoff: number) {
  return db.prepare(`
    UPDATE attachments SET stored = 0
    WHERE message_id IS NULL AND turn_id IS NULL AND origin = 'upload' AND created_at_ms <= ?
    RETURNING id, storage_path
  `).all(cutoff).flatMap(({ id, storage_path }) =>
    typeof id === 'string' && typeof storage_path === 'string' ? [{ id, path: storage_path }] : [])
}
