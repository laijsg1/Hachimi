import type { DatabaseSync } from 'node:sqlite'

export const supervisorEvidenceVersion = 42

export function supervisorEvidenceSchemaAvailable(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= supervisorEvidenceVersion
    || Boolean(db.prepare("SELECT 1 FROM pragma_table_info('task_thread_supervisor_jobs') WHERE name = 'evidence_ids_json'").get())
}

export function supervisorEvidenceSchema(db: DatabaseSync) {
  const hasColumn = Boolean(
    db.prepare("SELECT 1 FROM pragma_table_info('task_thread_supervisor_jobs') WHERE name = 'evidence_ids_json'").get(),
  )
  if (!hasColumn) {
    db.exec('ALTER TABLE task_thread_supervisor_jobs ADD COLUMN evidence_ids_json TEXT;')
  }
  db.exec(`PRAGMA user_version = ${supervisorEvidenceVersion};`)
}
