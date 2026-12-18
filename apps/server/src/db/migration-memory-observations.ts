import type { DatabaseSync } from 'node:sqlite'

export const memoryObservationsVersion = 46

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table))
}

function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  if (!tableExists(db, table)) return false
  return Boolean(db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column))
}

function triggerExists(db: DatabaseSync, trigger: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'trigger' AND name = ?").get(trigger))
}

/** Checks whether Schema v46 (`memory_observations` table, FK link, and delete trigger) is present. */
export function memoryObservationsSchemaAvailable(db: DatabaseSync): boolean {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= memoryObservationsVersion
    || (
      tableExists(db, 'memory_observations')
      && columnExists(db, 'chat_interest_candidates', 'linked_observation_id')
      && triggerExists(db, 'trg_memory_observations_on_message_delete')
    )
}

/** Applies Schema v46 atomically in a savepoint: creates `memory_observations`, indices, candidate FK, and message-delete erasure trigger. */
export function memoryObservationsSchema(db: DatabaseSync): void {
  db.exec('SAVEPOINT memory_observations_v46')
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_observations (
        id TEXT PRIMARY KEY,
        origin TEXT NOT NULL CHECK(origin IN ('review', 'dream', 'chat_radar')),
        kind TEXT NOT NULL CHECK(kind IN ('preference', 'user_profile', 'response_style', 'ongoing_fact', 'habit')),
        bucket TEXT NOT NULL CHECK(bucket IN ('user', 'memory')),
        draft_fact TEXT NOT NULL,
        scope_note TEXT,
        source_message_ids_json TEXT NOT NULL DEFAULT '[]',
        session_ids_json TEXT NOT NULL DEFAULT '[]',
        episode_keys_json TEXT NOT NULL DEFAULT '[]',
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK(status IN ('provisional', 'promoted', 'expired', 'forgotten')),
        promoted_item_id TEXT REFERENCES memory_items(id) ON DELETE SET NULL,
        guard_checked_forget_revision INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        CHECK(
          (kind IN ('preference', 'user_profile', 'response_style', 'habit') AND bucket = 'user')
          OR (kind = 'ongoing_fact' AND bucket = 'memory')
        ),
        CHECK(status <> 'provisional' OR (length(draft_fact) >= 1 AND length(draft_fact) <= 500)),
        CHECK(
          status = 'provisional'
          OR (
            draft_fact = ''
            AND scope_note IS NULL
            AND source_message_ids_json = '[]'
            AND session_ids_json = '[]'
            AND episode_keys_json = '[]'
          )
        )
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_observations_provisional_recency
        ON memory_observations(updated_at_ms DESC, id ASC)
        WHERE status = 'provisional';

      CREATE INDEX IF NOT EXISTS memory_observations_provisional_origin
        ON memory_observations(origin, updated_at_ms ASC, created_at_ms ASC, id ASC)
        WHERE status = 'provisional';

      CREATE INDEX IF NOT EXISTS memory_observations_provisional_expiry
        ON memory_observations(expires_at_ms ASC)
        WHERE status = 'provisional';

      CREATE INDEX IF NOT EXISTS memory_observations_promoted_item
        ON memory_observations(promoted_item_id)
        WHERE promoted_item_id IS NOT NULL;
    `)

    if (tableExists(db, 'chat_interest_candidates')) {
      if (!columnExists(db, 'chat_interest_candidates', 'linked_observation_id')) {
        db.exec(`
          ALTER TABLE chat_interest_candidates
            ADD COLUMN linked_observation_id TEXT REFERENCES memory_observations(id) ON DELETE SET NULL;
        `)
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS chat_interest_candidates_linked_obs
          ON chat_interest_candidates(linked_observation_id)
          WHERE linked_observation_id IS NOT NULL;
      `)
    }

    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_memory_observations_on_message_delete
      AFTER DELETE ON messages
      BEGIN
        UPDATE chat_interest_candidates
          SET linked_observation_id = NULL
          WHERE linked_observation_id IN (
            SELECT o.id FROM memory_observations o
            WHERE o.status = 'provisional'
              AND EXISTS (SELECT 1 FROM json_each(o.source_message_ids_json) WHERE value = OLD.id)
          );
        UPDATE memory_observations
          SET status = 'forgotten',
              draft_fact = '',
              scope_note = NULL,
              source_message_ids_json = '[]',
              session_ids_json = '[]',
              episode_keys_json = '[]',
              promoted_item_id = NULL
          WHERE status = 'provisional'
            AND EXISTS (SELECT 1 FROM json_each(source_message_ids_json) WHERE value = OLD.id);
      END;
    `)

    if (db.prepare('PRAGMA foreign_key_check').get()) {
      throw new Error('memory_observations_migration_fk_check_failed')
    }

    db.exec(`PRAGMA user_version = ${memoryObservationsVersion};`)
    db.exec('RELEASE SAVEPOINT memory_observations_v46')
  } catch (error) {
    db.exec('ROLLBACK TO SAVEPOINT memory_observations_v46')
    db.exec('RELEASE SAVEPOINT memory_observations_v46')
    throw error
  }
}
