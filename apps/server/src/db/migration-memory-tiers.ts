import type { DatabaseSync } from 'node:sqlite'

export const memoryTiersVersion = 48

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table))
}

function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  if (!tableExists(db, table)) return false
  return Boolean(db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column))
}

/** Checks whether Schema v48 (`memory_items.tier`) is present. */
export function memoryTiersSchemaAvailable(db: DatabaseSync): boolean {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= memoryTiersVersion
    || columnExists(db, 'memory_items', 'tier')
}

export const hasMemoryTiers = memoryTiersSchemaAvailable

/**
 * Applies Schema v48 atomically inside a savepoint:
 * - Defensively throws `'memory_tiers_migration_missing_memory_items'` if `memory_items` is absent without advancing `user_version`.
 * - Adds `memory_items.tier` (`'core' | 'archival'`, default `'core'`, non-`ongoing_fact` locked to `'core'`).
 * - Creates partial index `memory_items_tier_active` for active tier lookups without reclassifying existing rows.
 */
export function memoryTiersSchema(db: DatabaseSync): void {
  db.exec('SAVEPOINT memory_tiers_v48')
  try {
    if (!tableExists(db, 'memory_items')) {
      throw new Error('memory_tiers_migration_missing_memory_items')
    }

    if (!columnExists(db, 'memory_items', 'tier')) {
      db.exec(`
        ALTER TABLE memory_items
          ADD COLUMN tier TEXT NOT NULL DEFAULT 'core'
          CHECK (tier IN ('core', 'archival') AND (category = 'ongoing_fact' OR tier = 'core'));
      `)
    }

    db.exec(`
      CREATE INDEX IF NOT EXISTS memory_items_tier_active
        ON memory_items(tier, bucket, updated_at_ms DESC) WHERE status = 'active';
    `)

    if (db.prepare('PRAGMA foreign_key_check').get()) {
      throw new Error('memory_tiers_migration_fk_check_failed')
    }

    db.exec(`PRAGMA user_version = ${memoryTiersVersion};`)
    db.exec('RELEASE SAVEPOINT memory_tiers_v48')
  } catch (error) {
    db.exec('ROLLBACK TO SAVEPOINT memory_tiers_v48')
    db.exec('RELEASE SAVEPOINT memory_tiers_v48')
    throw error
  }
}
