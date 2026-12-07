import type { DatabaseSync } from 'node:sqlite'

export const operationReceiptClaimVersion = 30

export function operationReceiptClaimSchema(db: DatabaseSync) {
  const columns = db.prepare("SELECT name FROM pragma_table_info('operation_receipts')").all() as Array<{ name: string }>
  if (!columns.some((col) => col.name === 'permission_claimed')) {
    db.exec(`
      ALTER TABLE operation_receipts ADD COLUMN permission_claimed INTEGER NOT NULL DEFAULT 0 CHECK (permission_claimed IN (0, 1));
      UPDATE operation_receipts SET permission_claimed = 1 WHERE target_summary IS NOT NULL;
    `)
  }
  db.exec(`PRAGMA user_version = ${operationReceiptClaimVersion};`)
}
