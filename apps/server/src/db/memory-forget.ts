import type { DatabaseSync } from 'node:sqlite'
import { cascadeForgetChatRadarSync, collectForgetChainItemIds, collectSourceMessageIdsForItems } from './chat-dream-radar.ts'
import { transaction } from './database.ts'
import { buildForgottenGuardText, collectForgetChainContents, forgetMemoryChain } from './memory-forget-chain.ts'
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
    const itemId = String(item.id)
    const forgottenItemIds = collectForgetChainItemIds(db, itemId)
    const chainContents = collectForgetChainContents(db, itemId)
    const forgottenMessageIds = collectSourceMessageIdsForItems(db, forgottenItemIds)
    const guardTexts = skipTextGuard
      ? []
      : [...new Set(chainContents.flatMap((row) => {
          const guard = buildForgottenGuardText(row.content, redact)
          return guard ? [guard] : []
        }))]
    const forgotten = forgetMemoryChain(db, itemId, revision, now, undefined, redact, { skipTextGuard })
    if (!forgotten) return
    recordMemoryEvent(db, revision, 'forget', forgotten.headId, null, forgotten.bucket, { kind: 'user_ui' }, now, forgotten.minRevision)
    saveState(db, 'memory_revision', String(revision))
    cascadeForgetChatRadarSync(db, {
      forgottenItemIds,
      forgottenMessageIds,
      guardTexts,
      revision,
      now,
      skipTextGuard,
    })
    return readMemory(db)
  })
}
