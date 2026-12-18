import type { DatabaseSync } from 'node:sqlite'
import { cascadeForgetChatRadarSync, collectForgetChainItemIds, collectSourceMessageIdsForItems } from './chat-dream-radar.ts'
import { transaction } from './database.ts'
import { buildForgottenGuardText, collectForgetChainContents, forgetMemoryChain } from './memory-forget-chain.ts'
import { nextMemoryRevision, readMemory } from './memory-items.ts'
import { eraseObservationsByIdsInTx, forgetMemoryObservationInTx } from './memory-observations.ts'
import { recordMemoryEvent } from './memory-write.ts'
import { memoryObservationsSchemaAvailable } from './migration-memory-observations.ts'
import { saveState } from './runtime-state.ts'

export type ForgetMemoryOptions = {
  redact?: (text: string) => string
  skipTextGuard?: boolean
}

function forgetMemoryItemInTx(
  db: DatabaseSync,
  id: string,
  now: number,
  redact?: (text: string) => string,
  skipTextGuard = false,
): boolean {
  const revision = nextMemoryRevision(db)
  const item = db.prepare('SELECT id FROM memory_items WHERE id=? OR handle=? ORDER BY id=? DESC LIMIT 1').get(id, id, id)
  if (!item) return false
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
  if (!forgotten) return false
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
  return true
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
    if (!forgetMemoryItemInTx(db, id, now, redact, skipTextGuard)) return
    return readMemory(db)
  })
}

/** Explicitly forgets a provisional or promoted observation in a single transaction with sync cascade. */
export function forgetMemoryObservation(
  db: DatabaseSync,
  observationId: string,
  now: number,
  options?: ((text: string) => string) | ForgetMemoryOptions,
) {
  const redact = typeof options === 'function' ? options : options?.redact
  const skipTextGuard = typeof options === 'function' ? false : Boolean(options?.skipTextGuard)
  return transaction(db, () => {
    if (!memoryObservationsSchemaAvailable(db)) return readMemory(db)
    const row = db.prepare('SELECT status, promoted_item_id FROM memory_observations WHERE id = ?')
      .get(observationId) as { status: string; promoted_item_id: string | null } | undefined
    if (!row || row.status === 'forgotten' || row.status === 'expired') return readMemory(db)

    if (row.status === 'promoted') {
      if (row.promoted_item_id) {
        forgetMemoryItemInTx(db, row.promoted_item_id, now, redact, skipTextGuard)
      }
      eraseObservationsByIdsInTx(db, [observationId], now, 'forgotten')
      return readMemory(db)
    }

    const revision = nextMemoryRevision(db)
    const res = forgetMemoryObservationInTx(db, {
      observationId,
      revision,
      now,
      author: { kind: 'user_ui' },
      redact,
      skipTextGuard,
    })
    if (!res.forgotten) return readMemory(db)
    saveState(db, 'memory_revision', String(revision))
    cascadeForgetChatRadarSync(db, {
      forgottenItemIds: res.forgottenItemIds,
      forgottenMessageIds: res.forgottenMessageIds,
      guardTexts: skipTextGuard ? [] : res.guardTexts,
      revision,
      now,
      skipTextGuard,
    })
    return readMemory(db)
  })
}
