import type { DatabaseSync } from 'node:sqlite'
import { memoryDocSchema, memoryKeySchema, sessionConfigSchema } from '@hachimi/protocol'
import type { MemoryKey, MemoryPatchRequest, SessionConfig } from '@hachimi/protocol'
import { transaction } from './database.ts'
import { readState, saveState } from './runtime-state.ts'
import { createSession } from './sessions.ts'

export function initializePrimary(db: DatabaseSync, now: number) {
  return transaction(db, () => {
    const saved = readState(db, 'primary_session_id')
    if (typeof saved === 'string') return saved
    const row = db.prepare(`
      SELECT id FROM sessions ORDER BY EXISTS (
        SELECT 1 FROM messages WHERE messages.session_id = sessions.id
      ) DESC, updated_at_ms DESC, rowid DESC LIMIT 1
    `).get()
    const id = typeof row?.id === 'string' ? row.id : createSession(db, 'Hachimi', now).id
    saveState(db, 'primary_session_id', id)
    db.prepare('UPDATE cron_jobs SET session_id = ? WHERE deleted_at_ms IS NULL').run(id)
    return id
  })
}

export function initializeMemory(db: DatabaseSync, content: Partial<Record<MemoryKey, string>>, now: number) {
  transaction(db, () => {
    if (readState(db, 'memory_migrated') === '1') return
    for (const key of memoryKeySchema.options) {
      const text = content[key] ?? ''
      db.prepare('INSERT INTO memory_docs VALUES (?, ?, 1, ?)').run(key, text, now)
      db.prepare('INSERT INTO memory_history VALUES (?, 1, ?)').run(key, text)
    }
    saveState(db, 'memory_revision', '1')
    saveState(db, 'memory_migrated', '1')
  })
}

export function memoryRevision(db: DatabaseSync) {
  return Number(readState(db, 'memory_revision') ?? 1)
}

export function readMemory(db: DatabaseSync) {
  return {
    revision: memoryRevision(db),
    docs: db.prepare('SELECT key, content, revision, updated_at_ms AS updatedAtMs FROM memory_docs ORDER BY rowid')
      .all().map((row) => memoryDocSchema.parse(row)),
  }
}

export function updateMemory(db: DatabaseSync, key: MemoryKey, { content, expectedRevision }: MemoryPatchRequest, now: number) {
  return transaction(db, () => {
    const revision = memoryRevision(db) + 1
    const updated = db.prepare(`
      UPDATE memory_docs SET content = ?, revision = ?, updated_at_ms = ?
      WHERE key = ? AND revision = ?
    `).run(content, revision, now, key, expectedRevision)
    if (!updated.changes) return
    db.prepare('INSERT INTO memory_history VALUES (?, ?, ?)').run(key, revision, content)
    saveState(db, 'memory_revision', String(revision))
    return readMemory(db)
  })
}

export function memoryAt(db: DatabaseSync, revision: number) {
  return db.prepare(`
    SELECT d.key, (SELECT h.content FROM memory_history h WHERE h.key = d.key AND h.revision <= ?
      ORDER BY h.revision DESC LIMIT 1) AS content FROM memory_docs d ORDER BY d.rowid
  `).all(revision)
}

export function readSessionConfig(db: DatabaseSync): SessionConfig {
  const state = readState(db, 'primary.config')
  return typeof state === 'string' ? sessionConfigSchema.parse(JSON.parse(state)) : {
    model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null, providerVersion: null,
  }
}

export function saveSessionConfig(db: DatabaseSync, value: SessionConfig) {
  saveState(db, 'primary.config', JSON.stringify(value))
}
