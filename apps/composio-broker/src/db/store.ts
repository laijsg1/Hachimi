import { timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { Installation, InstallationStore } from '../store-types.ts'

const missingHash = '0'.repeat(64)

export function openStore(path: string) {
  const database = new DatabaseSync(path, { timeout: 5_000 })
  database.exec(`
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS installations (
      id TEXT PRIMARY KEY NOT NULL,
      token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
      composio_user_id TEXT NOT NULL UNIQUE,
      created_at_ms INTEGER NOT NULL,
      last_seen_at_ms INTEGER NOT NULL,
      disabled_at_ms INTEGER
    ) STRICT;
  `)
  const columns = database.prepare('PRAGMA table_info(installations)').all() as Array<{ name: string }>
  if (!columns.some((column) => column.name === 'disabled_at_ms')) {
    database.exec('ALTER TABLE installations ADD COLUMN disabled_at_ms INTEGER;')
  }

  const insert = database.prepare(`
    INSERT INTO installations (id, token_hash, composio_user_id, created_at_ms, last_seen_at_ms)
    VALUES (?, ?, ?, ?, ?)
  `)
  const lookup = database.prepare(`
    SELECT id, token_hash, composio_user_id AS composioUserId, disabled_at_ms AS disabledAtMs
    FROM installations WHERE token_hash = ?
  `)
  const touch = database.prepare('UPDATE installations SET last_seen_at_ms = max(last_seen_at_ms, ?) WHERE id = ?')

  return {
    insert(installation: Installation, tokenHash: string, now: number) {
      insert.run(installation.id, tokenHash, installation.composioUserId, now, now)
    },
    authenticate(tokenHash: string, now: number) {
      const found = lookup.get(tokenHash) as (Installation & { token_hash: string; disabledAtMs?: number | null }) | undefined
      const matches = timingSafeEqual(Buffer.from(tokenHash, 'hex'), Buffer.from(found?.token_hash ?? missingHash, 'hex'))
      if (!matches || !found || found.disabledAtMs != null) return
      touch.run(now, found.id)
      return { id: found.id, composioUserId: found.composioUserId }
    },
    close() {
      database.close()
    },
  } satisfies InstallationStore & { close(): void }
}
