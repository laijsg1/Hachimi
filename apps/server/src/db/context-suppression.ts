import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table))
}

function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column))
}

function suppressionSchemaAvailable(db: DatabaseSync): boolean {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 43
    || (tableExists(db, 'chat_radar_suppressions') && columnExists(db, 'ambient_notices', 'suppressed_at_ms'))
}

export function suppressedArchivedExchangeFilter(
  db: DatabaseSync,
  exchangeAlias = 'e',
  msgAlias?: string,
): string {
  if (!suppressionSchemaAvailable(db)) return ''
  const msgTurnClause = msgAlias
    ? `
  AND (
    ${msgAlias}.turn_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM ambient_notices n
      JOIN messages nm ON nm.id = n.message_id
      WHERE n.suppressed_at_ms IS NOT NULL AND nm.turn_id = ${msgAlias}.turn_id
    )
  )`
    : ''
  return `
  AND NOT EXISTS (
    SELECT 1 FROM chat_radar_suppressions s
    WHERE s.kind = 'forget'
      AND s.entity_key = 'exchange:' || ${exchangeAlias}.user_message_id
  )
  AND NOT EXISTS (
    SELECT 1 FROM ambient_notices n
    WHERE n.suppressed_at_ms IS NOT NULL
      AND n.message_id = ${exchangeAlias}.user_message_id
  )${msgTurnClause}`
}

export function suppressedMessageFilter(db: DatabaseSync, msgAlias = 'm'): string {
  if (!suppressionSchemaAvailable(db)) return ''
  return `
  AND NOT EXISTS (
    SELECT 1 FROM chat_radar_suppressions s
    WHERE s.kind = 'forget'
      AND s.entity_key = 'exchange:' || ${msgAlias}.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM ambient_notices n
    WHERE n.suppressed_at_ms IS NOT NULL
      AND n.message_id = ${msgAlias}.id
  )
  AND (
    ${msgAlias}.turn_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM turns t
      JOIN chat_radar_suppressions s
        ON s.kind = 'forget' AND s.entity_key = 'exchange:' || t.user_message_id
      WHERE t.id = ${msgAlias}.turn_id
    )
  )
  AND (
    ${msgAlias}.turn_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM ambient_notices n
      JOIN messages nm ON nm.id = n.message_id
      WHERE n.suppressed_at_ms IS NOT NULL AND nm.turn_id = ${msgAlias}.turn_id
    )
  )`
}

export function filterUnsuppressedMessageIds(db: DatabaseSync, messageIds: readonly string[]): Set<string> {
  const unique = [...new Set(messageIds.filter(Boolean))]
  if (unique.length === 0) return new Set()
  const filter = suppressedMessageFilter(db, 'm')
  if (!filter) return new Set(unique)
  const rows = db.prepare(`
    SELECT m.id
    FROM messages m
    WHERE m.id IN (SELECT value FROM json_each(?))
    ${filter}
  `).all(JSON.stringify(unique)) as Array<{ id: string }>
  return new Set(rows.map((r) => String(r.id)))
}

export function recordExchangeForgetSuppression(db: DatabaseSync, userMessageId: string, now: number): void {
  if (!suppressionSchemaAvailable(db) || !userMessageId) return
  const key = `exchange:${userMessageId}`
  db.prepare(`
    INSERT INTO chat_radar_suppressions (id, kind, fingerprint, entity_key, title_hint, created_at_ms)
    VALUES (?, 'forget', ?, ?, '', ?)
    ON CONFLICT(kind, fingerprint) DO UPDATE SET
      entity_key = excluded.entity_key,
      created_at_ms = excluded.created_at_ms
  `).run(randomUUID(), key, key, now)
}

export function invalidateCheckpointsForSuppressedExchanges(db: DatabaseSync, userMessageIds: Iterable<string>): void {
  const ids = [...new Set([...userMessageIds].filter(Boolean))]
  if (ids.length === 0) return
  if (!tableExists(db, 'archived_exchanges') || !tableExists(db, 'context_checkpoints')) return
  const affected = db.prepare(`
    SELECT DISTINCT session_id
    FROM archived_exchanges
    WHERE user_message_id IN (SELECT value FROM json_each(?))
      AND folded_in_checkpoint = 1
  `).all(JSON.stringify(ids)) as Array<{ session_id: string }>
  if (affected.length === 0) return
  const filter = suppressedArchivedExchangeFilter(db, 'e')
  const deleteCheckpoint = db.prepare('DELETE FROM context_checkpoints WHERE session_id = ?')
  const resetUnfolded = db.prepare(`
    UPDATE archived_exchanges
    SET folded_in_checkpoint = 0
    WHERE session_id = ?
      AND folded_in_checkpoint = 1
      AND user_message_id IN (
        SELECT e.user_message_id
        FROM archived_exchanges e
        WHERE e.session_id = ? AND e.folded_in_checkpoint = 1 ${filter}
      )
  `)
  for (const row of affected) {
    const sessionId = String(row.session_id)
    deleteCheckpoint.run(sessionId)
    resetUnfolded.run(sessionId, sessionId)
  }
}

export function deleteRecallExchangeFts(db: DatabaseSync, userMessageIds: Iterable<string>): void {
  if (!tableExists(db, 'recall_fts')) return
  const stmt = db.prepare("DELETE FROM recall_fts WHERE doc_kind = 'exchange' AND doc_id = ?")
  for (const id of userMessageIds) {
    if (id) stmt.run(id)
  }
}
