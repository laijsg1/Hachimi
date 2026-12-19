import type { DatabaseSync } from 'node:sqlite'
import { scrubForgottenNoticeDerivedData } from './context-suppression.ts'

export const patrolLifecycleVersion = 48

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table))
}

function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  if (!tableExists(db, table)) return false
  return Boolean(db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column))
}

/** Checks whether Schema v47 (`watch_items.first_poll_policy`) is present. */
export function patrolLifecycleSchemaAvailable(db: DatabaseSync): boolean {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= patrolLifecycleVersion
    || columnExists(db, 'watch_items', 'first_poll_policy')
}

/**
 * Applies Schema v47 atomically inside a savepoint:
 * - Defensively throws if `watch_items` is missing without advancing `user_version`.
 * - Adds `watch_items.first_poll_policy` (`'baseline_only' | 'check_once'`, default `'baseline_only'`).
 * - Idempotently scrubs pre-existing suppressed/forgotten watch notices (`messages.text`, `delivery_outbox`, `archived_exchanges`, `recall_fts`, `context_checkpoints`).
 */
export function patrolLifecycleSchema(db: DatabaseSync): void {
  db.exec('SAVEPOINT patrol_lifecycle_v47')
  try {
    if (!tableExists(db, 'watch_items')) {
      throw new Error('patrol_lifecycle_migration_missing_watch_items')
    }

    if (!columnExists(db, 'watch_items', 'first_poll_policy')) {
      db.exec(`
        ALTER TABLE watch_items
          ADD COLUMN first_poll_policy TEXT NOT NULL DEFAULT 'baseline_only'
          CHECK (first_poll_policy IN ('baseline_only', 'check_once'));
      `)
    }

    if (tableExists(db, 'ambient_notices')) {
      const hasSuppressedAt = columnExists(db, 'ambient_notices', 'suppressed_at_ms')
      const hasForgottenAt = columnExists(db, 'watch_items', 'forgotten_at_ms')
      const predicates: string[] = []
      if (hasSuppressedAt) predicates.push('n.suppressed_at_ms IS NOT NULL')
      if (hasForgottenAt) predicates.push('w.forgotten_at_ms IS NOT NULL')

      if (predicates.length > 0) {
        if (hasSuppressedAt && hasForgottenAt) {
          db.exec(`
            UPDATE ambient_notices
            SET suppressed_at_ms = (
              SELECT w.forgotten_at_ms FROM watch_items w WHERE w.id = ambient_notices.watch_id
            )
            WHERE suppressed_at_ms IS NULL
              AND watch_id IN (SELECT id FROM watch_items WHERE forgotten_at_ms IS NOT NULL);
          `)
        }
        const legacyRows = db.prepare(`
          SELECT n.message_id
          FROM ambient_notices n
          LEFT JOIN watch_items w ON w.id = n.watch_id
          WHERE ${predicates.join(' OR ')}
        `).all() as Array<{ message_id?: string | null }>
        const legacyIds = [...new Set(legacyRows.map((row) => (typeof row.message_id === 'string' ? row.message_id : '')).filter(Boolean))]
        if (legacyIds.length > 0) {
          scrubForgottenNoticeDerivedData(db, legacyIds)
        }
      }
    }

    if (db.prepare('PRAGMA foreign_key_check').get()) {
      throw new Error('patrol_lifecycle_migration_fk_check_failed')
    }

    db.exec(`PRAGMA user_version = ${patrolLifecycleVersion};`)
    db.exec('RELEASE SAVEPOINT patrol_lifecycle_v47')
  } catch (error) {
    db.exec('ROLLBACK TO SAVEPOINT patrol_lifecycle_v47')
    db.exec('RELEASE SAVEPOINT patrol_lifecycle_v47')
    throw error
  }
}
