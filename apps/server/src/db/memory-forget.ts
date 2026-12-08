import type { DatabaseSync } from 'node:sqlite'
import { transaction } from './database.ts'
import { forgetMemoryChain } from './memory-forget-chain.ts'
import { memoryRevision, readMemory } from './memory-items.ts'
import { saveState } from './runtime-state.ts'

export function forgetMemoryItem(db: DatabaseSync, id: string, now: number) {
  return transaction(db, () => {
    const revision = memoryRevision(db) + 1
    if (!forgetMemoryChain(db, id, revision, now)) return
    saveState(db, 'memory_revision', String(revision))
    return readMemory(db)
  })
}
