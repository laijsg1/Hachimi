import type { DatabaseSync } from 'node:sqlite'
import { transaction } from './database.ts'
import { memoryRevision, readMemory } from './memory-items.ts'
import { saveState } from './runtime-state.ts'

export function forgetMemoryItem(db: DatabaseSync, id: string, now: number) {
  return transaction(db, () => {
    const revision = memoryRevision(db) + 1
    const forgotten = db.prepare(`
      UPDATE memory_items SET status = 'forgotten', retired_revision = ?, updated_at_ms = ?
      WHERE id = ? AND status = 'active'
    `).run(revision, now, id)
    if (!forgotten.changes) return
    saveState(db, 'memory_revision', String(revision))
    return readMemory(db)
  })
}
