import type { DatabaseSync } from 'node:sqlite'

export const watchLifecycleBoundaryVersion = 49

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table))
}

function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  if (!tableExists(db, table)) return false
  return Boolean(db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column))
}

/** Checks whether Schema v49 (`watch_items.resolved_boundary_ms`) is present. */
export function watchLifecycleBoundarySchemaAvailable(db: DatabaseSync): boolean {
  return tableExists(db, 'watch_items') && columnExists(db, 'watch_items', 'resolved_boundary_ms')
}

/**
 * Applies Schema v49 atomically inside a savepoint:
 * - Defensively throws `'watch_lifecycle_boundary_migration_missing_watch_items'` if `watch_items` is absent.
 * - Adds nullable `watch_items.resolved_boundary_ms INTEGER`.
 * - Backfills pre-v49 `resolved`/`dismissed` rows with `max(coalesce(last_evidence_at_ms, 0), updated_at_ms)`.
 */
export function watchLifecycleBoundarySchema(db: DatabaseSync): void {
  db.exec('SAVEPOINT watch_lifecycle_boundary_v49')
  try {
    if (!tableExists(db, 'watch_items')) {
      throw new Error('watch_lifecycle_boundary_migration_missing_watch_items')
    }

    if (!columnExists(db, 'watch_items', 'resolved_boundary_ms')) {
      db.exec(`
        ALTER TABLE watch_items ADD COLUMN resolved_boundary_ms INTEGER;
        UPDATE watch_items
        SET resolved_boundary_ms = max(coalesce(last_evidence_at_ms, 0), updated_at_ms)
        WHERE status IN ('resolved', 'dismissed') AND resolved_boundary_ms IS NULL;
      `)
    }

    if (db.prepare('PRAGMA foreign_key_check').get()) {
      throw new Error('watch_lifecycle_boundary_migration_fk_check_failed')
    }

    db.exec(`PRAGMA user_version = ${watchLifecycleBoundaryVersion};`)
    db.exec('RELEASE SAVEPOINT watch_lifecycle_boundary_v49')
  } catch (error) {
    db.exec('ROLLBACK TO SAVEPOINT watch_lifecycle_boundary_v49')
    db.exec('RELEASE SAVEPOINT watch_lifecycle_boundary_v49')
    throw error
  }
}
