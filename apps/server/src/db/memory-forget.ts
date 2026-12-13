import type { DatabaseSync } from 'node:sqlite'
import { transaction } from './database.ts'
import { forgetMemoryChain } from './memory-forget-chain.ts'
import { memoryRevision, readMemory } from './memory-items.ts'
import { recordMemoryEvent } from './memory-write.ts'
import { saveState } from './runtime-state.ts'

export type ForgetMemoryOptions = {
  redact?: (text: string) => string
  skipTextGuard?: boolean
}

export function forgetMemoryItem(
  db: DatabaseSync,
  id: string,
  now: number,
  options?: ((text: string) => string) | ForgetMemoryOptions,
) {
  const redact = typeof options === 'function' ? options : options?.redact
  const skipTextGuard = typeof options === 'function' ? false : Boolean(options?.skipTextGuard)
  return transaction(db, () => {
    const revision = memoryRevision(db) + 1
    const item = db.prepare('SELECT id FROM memory_items WHERE id=? OR handle=? ORDER BY id=? DESC LIMIT 1').get(id, id, id)
    if (!item) return
    const forgotten = forgetMemoryChain(db, String(item.id), revision, now, undefined, redact, { skipTextGuard })
    if (!forgotten) return
    recordMemoryEvent(db, revision, 'forget', forgotten.headId, null, forgotten.bucket, { kind: 'user_ui' }, now, forgotten.minRevision)
    saveState(db, 'memory_revision', String(revision))
    return readMemory(db)
  })
}
