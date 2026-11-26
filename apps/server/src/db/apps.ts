import type { DatabaseSync } from 'node:sqlite'

export type AppKind = 'mcp' | 'composio'

export function listAppRecords(db: DatabaseSync, kind: AppKind): unknown[] {
  return db.prepare('SELECT data FROM app_connectors WHERE kind = ? ORDER BY rowid').all(kind)
    .map((row) => JSON.parse(String(row.data)))
}

export function saveAppRecord(db: DatabaseSync, kind: AppKind, id: string, data: object) {
  db.prepare(`
    INSERT INTO app_connectors (id, kind, data) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET data = excluded.data WHERE kind = excluded.kind
  `).run(id, kind, JSON.stringify(data))
}

export function deleteAppRecord(db: DatabaseSync, kind: AppKind, id: string) {
  db.prepare('DELETE FROM app_connectors WHERE kind = ? AND id = ?').run(kind, id)
}

export function getAppSetting(db: DatabaseSync, key: string): unknown {
  const row = db.prepare('SELECT value FROM kv_state WHERE key = ?').get(key)
  return row ? JSON.parse(String(row.value)) : undefined
}

export function saveAppSetting(db: DatabaseSync, key: string, data: unknown) {
  if (data === undefined) db.prepare('DELETE FROM kv_state WHERE key = ?').run(key)
  else db.prepare('INSERT INTO kv_state(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(data))
}
