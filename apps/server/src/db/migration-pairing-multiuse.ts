import type { DatabaseSync } from 'node:sqlite'

export const pairingMultiuseVersion = 29

export function pairingMultiuseSchema(db: DatabaseSync) {
  const columns = db.prepare("SELECT name FROM pragma_table_info('pairing_codes')").all() as Array<{ name: string }>
  if (!columns.some((col) => col.name === 'remaining_uses')) {
    db.exec('ALTER TABLE pairing_codes ADD COLUMN remaining_uses INTEGER NOT NULL DEFAULT 1;')
  }
  db.exec(`PRAGMA user_version = ${pairingMultiuseVersion};`)
}
