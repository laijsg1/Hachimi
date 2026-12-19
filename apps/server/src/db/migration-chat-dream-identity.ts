import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { createSuppressedTombstoneTopicKey, formatTopicHashSuppression } from './chat-dream-topic-hash.ts'

export const chatDreamIdentityVersion = 46

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table))
}

function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column))
}

function indexExists(db: DatabaseSync, index: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = ?").get(index))
}

export function chatDreamIdentitySchemaAvailable(db: DatabaseSync): boolean {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= chatDreamIdentityVersion
    || (
      tableExists(db, 'chat_interest_candidates')
      && columnExists(db, 'chat_interest_candidates', 'merged_topic_hashes_json')
      && indexExists(db, 'chat_interest_candidates_visible')
    )
}

export function chatDreamIdentitySchema(db: DatabaseSync) {
  const currentVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
  db.exec('SAVEPOINT chat_dream_identity_v45')
  try {
    if (tableExists(db, 'chat_interest_candidates')) {
      if (!columnExists(db, 'chat_interest_candidates', 'merged_topic_hashes_json')) {
        db.exec(`
          ALTER TABLE chat_interest_candidates
            ADD COLUMN merged_topic_hashes_json TEXT NOT NULL DEFAULT '[]';
        `)
      }

      db.exec(`
        CREATE INDEX IF NOT EXISTS chat_interest_candidates_visible
          ON chat_interest_candidates(updated_at_ms DESC)
          WHERE status IN ('active', 'promoted_memory');
      `)

      // Version-gated one-time backfill converts ALL suppressed rows without skipping any "suppressed:" prefix.
      if (currentVersion < chatDreamIdentityVersion) {
        const hasSuppressions = tableExists(db, 'chat_radar_suppressions')
        const suppressedRows = db.prepare(`
          SELECT id, topic_key, updated_at_ms
          FROM chat_interest_candidates
          WHERE status = 'suppressed'
        `).all() as Array<{ id: string; topic_key: string; updated_at_ms: number }>

        const insertSuppression = hasSuppressions
          ? db.prepare(`
              INSERT OR IGNORE INTO chat_radar_suppressions (
                id, kind, fingerprint, entity_key, title_hint, created_at_ms
              ) VALUES (?, 'forget', ?, NULL, '', ?)
            `)
          : null

        const updateCandidate = db.prepare(`
          UPDATE chat_interest_candidates
          SET topic_key = ?, merged_topic_hashes_json = '[]'
          WHERE id = ?
        `)

        for (const row of suppressedRows) {
          const fingerprint = formatTopicHashSuppression(String(row.topic_key ?? ''))
          if (fingerprint && insertSuppression) {
            insertSuppression.run(randomUUID(), fingerprint, Number(row.updated_at_ms) || 0)
          }
          updateCandidate.run(createSuppressedTombstoneTopicKey(), row.id)
        }
      }
    }

    if (db.prepare('PRAGMA foreign_key_check').get()) {
      throw new Error('chat_dream_identity_migration_fk_check_failed')
    }

    db.exec(`PRAGMA user_version = ${chatDreamIdentityVersion};`)
    db.exec('RELEASE SAVEPOINT chat_dream_identity_v45')
  } catch (error) {
    db.exec('ROLLBACK TO SAVEPOINT chat_dream_identity_v45')
    db.exec('RELEASE SAVEPOINT chat_dream_identity_v45')
    throw error
  }
}
