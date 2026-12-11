import type { DatabaseSync } from 'node:sqlite'

export const ambientAlertsV2Version = 36

export function ambientAlertsV2SchemaAvailable(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= ambientAlertsV2Version
}

export function ambientAlertsV2Schema(db: DatabaseSync) {
  const columns = new Set(
    db.prepare("SELECT name FROM pragma_table_info('ambient_alerts')").all().map((row) => String(row.name)),
  )
  const additions: readonly [string, string][] = [
    ['urgency', "TEXT CHECK (urgency IS NULL OR urgency IN ('high','medium'))"],
    ['item_order', 'INTEGER'],
    ['title', 'TEXT'],
    ['summary', 'TEXT'],
    ['sender', 'TEXT'],
    ['subject', 'TEXT'],
    ['received_at_ms', 'INTEGER'],
    ['source_label', 'TEXT'],
  ]
  for (const [name, ddl] of additions) {
    if (!columns.has(name)) {
      db.exec(`ALTER TABLE ambient_alerts ADD COLUMN ${name} ${ddl};`)
    }
  }
  db.exec(`PRAGMA user_version = ${ambientAlertsV2Version};`)
}
