import type { DatabaseSync } from 'node:sqlite'

export const pushLocaleVersion = 28

export function pushLocaleSchema(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE push_tokens
      ADD COLUMN locale TEXT NOT NULL DEFAULT 'zh-CN';

    PRAGMA user_version = ${pushLocaleVersion};
  `)
}
