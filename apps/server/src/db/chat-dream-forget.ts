import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  eraseForgottenWatchRow,
  normalizeChatSuppressionFingerprint,
  purgeMatchingDismissSuppressions,
  recordCandidateTopicHashSuppression,
  recordChatWatchSuppression,
} from './ambient-watch-chat.ts'
import { parseAnchorText, parseStringArray } from './chat-dream-corpus.ts'
import { createSuppressedTombstoneTopicKey, parseMergedTopicHashes } from './chat-dream-topic-hash.ts'
import { sweepForgottenChatFastRadarJobs } from './chat-fast-radar-jobs.ts'
import {
  deleteRecallExchangeFts,
  invalidateCheckpointsForSuppressedExchanges,
  recordExchangeForgetSuppression,
} from './context-suppression.ts'
import { limitBytes } from './context-text.ts'
import { transaction } from './database.ts'
import {
  buildForgottenGuardText,
  latestForgetRevision,
  listActiveForgottenGuards,
} from './memory-forget-chain.ts'
import { bumpMemoryPrivacyRevision } from './memory-items.ts'
import {
  applyObservationForgetSweepInTx,
  cascadeForgetMemoryObservationsSync,
  eraseObservationsByIdsInTx,
  hasPendingObservationForgetSweep,
  readPendingObservationsForForgetSweep,
} from './memory-observations.ts'
import type { PendingObservationForSweep } from './memory-observations.ts'
import { chatDreamIdentitySchemaAvailable } from './migration-chat-dream-identity.ts'
import { chatDreamRadarSchemaAvailable } from './migration-chat-dream-radar.ts'
import { memoryObservationsSchemaAvailable } from './migration-memory-observations.ts'
import { readState, saveState } from './runtime-state.ts'

const chatRadarForgetSweepRevKey = 'chat_radar_forget_sweep_revision'
const chatRadarLockedForgetRevKey = 'chat_radar_locked_forget_revision'
const chatRecallForgetSweepRevKey = 'chat_recall_forget_sweep_revision'
const chatRecallForgetSweepCursorOrderKey = 'chat_recall_forget_sweep_cursor_order'
const chatRecallForgetSweepCursorRevKey = 'chat_recall_forget_sweep_cursor_rev'
const chatForgetSweepPrivacyRevKey = 'chat_forget_sweep_privacy_revision'
const chatRecallForgetSweepBatchLimit = 64

export type PendingChatForgetSweep = {
  forgetRevision: number
  lockedForgetRevision: number
  lastSweepRevision: number
  recallSweepRevision: number
  forgetEventAtMs: number
  hasMoreExchanges: boolean
  watches: Array<{
    id: string
    title: string
    anchor: string
    entityKind: string
    entityId: string
    publicSearchQuery: string | null
    guardCheckedForgetRevision: number
  }>
  candidates: Array<{
    id: string
    topicKey: string
    title: string
    anchor: string
    entityId: string | null
    publicSearchQuery: string | null
    guardCheckedForgetRevision: number
  }>
  dismissals: Array<{
    id: string
    fingerprint: string
    entityKey: string | null
    titleHint: string
  }>
  exchanges: Array<{
    userMessageId: string
    userExcerpt: string
    assistantExcerpt: string
    createdAtMs: number
    settledOrder: number
  }>
  observations: PendingObservationForSweep[]
}

function deleteState(db: DatabaseSync, key: string): void {
  db.prepare('DELETE FROM kv_state WHERE key = ?').run(key)
}

export function listActiveGuardsForChatSweep(db: DatabaseSync) {
  return listActiveForgottenGuards(db)
}

export function readLockedForgetRevision(db: DatabaseSync): number {
  return Number(readState(db, chatRadarLockedForgetRevKey) ?? 0)
}

export function readLastChatForgetSweepRevision(db: DatabaseSync): number {
  return Number(readState(db, chatRadarForgetSweepRevKey) ?? 0)
}

export function readChatForgetSweepPrivacyRevision(db: DatabaseSync): number {
  return Math.max(
    Number(readState(db, 'memory_privacy_revision') ?? 0),
    Number(readState(db, chatForgetSweepPrivacyRevKey) ?? 0),
  )
}

function latestForgetEventAtMs(db: DatabaseSync): number {
  const row = db.prepare(`
    SELECT max(
      coalesce((SELECT max(created_at_ms) FROM memory_events WHERE op = 'forget'), 0),
      coalesce((SELECT max(created_at_ms) FROM forgotten_memory_guards WHERE cleared_at_ms IS NULL), 0)
    ) AS at_ms
  `).get() as { at_ms?: number | null } | undefined
  return Number(row?.at_ms ?? 0)
}

export { recordExchangeForgetSuppression }

function suppressArchivedExchangesSync(db: DatabaseSync, userMessageIds: Iterable<string>, now: number): number {
  const ids = [...new Set([...userMessageIds].filter(Boolean))]
  if (ids.length === 0) return 0
  const checkStmt = db.prepare("SELECT 1 FROM chat_radar_suppressions WHERE kind = 'forget' AND entity_key = ? LIMIT 1")
  let newlySuppressed = 0
  deleteRecallExchangeFts(db, ids)
  for (const userMessageId of ids) {
    if (!checkStmt.get(`exchange:${userMessageId}`)) newlySuppressed++
    recordExchangeForgetSuppression(db, userMessageId, now)
  }
  invalidateCheckpointsForSuppressedExchanges(db, ids)
  return newlySuppressed
}

function readExchangeCursorOrder(db: DatabaseSync, forgetRevision: number): number | null {
  const cursorRev = Number(readState(db, chatRecallForgetSweepCursorRevKey) ?? 0)
  if (cursorRev !== forgetRevision) return null
  const raw = readState(db, chatRecallForgetSweepCursorOrderKey)
  if (raw === undefined) return null
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : null
}

export function hasPendingChatForgetSweep(db: DatabaseSync): boolean {
  if (!chatDreamRadarSchemaAvailable(db)) return false
  const forgetRev = latestForgetRevision(db)
  if (forgetRev <= 0) return false
  const lockedRev = readLockedForgetRevision(db)
  const lastSweepRev = readLastChatForgetSweepRevision(db)
  const guards = listActiveGuardsForChatSweep(db)
  const highestGuardRev = guards.reduce((max, g) => Math.max(max, g.forgetRevision), 0)
  // Quarantined pre-lock rows (<= lockedRev) cannot be certified when no active guards exist.
  const hasNewGuardsToSweep = guards.length > 0 && (highestGuardRev > lastSweepRev || lastSweepRev < forgetRev)
  const minCertifiableRev = lockedRev > 0 && !hasNewGuardsToSweep ? lockedRev : 0

  const watchPending = db.prepare(`
    SELECT 1 FROM watch_items w
    JOIN ambient_source_grants g ON g.id = w.source_grant_id
    WHERE g.connector_kind = 'chat'
      AND w.forgotten_at_ms IS NULL
      AND w.guard_checked_forget_revision >= ?
      AND w.guard_checked_forget_revision < ?
    LIMIT 1
  `).get(minCertifiableRev, forgetRev)
  if (watchPending) return true

  const candPending = db.prepare(`
    SELECT 1 FROM chat_interest_candidates
    WHERE status <> 'suppressed'
      AND guard_checked_forget_revision >= ?
      AND guard_checked_forget_revision < ?
    LIMIT 1
  `).get(minCertifiableRev, forgetRev)
  if (candPending) return true

  if (hasPendingObservationForgetSweep(db, minCertifiableRev, forgetRev)) return true

  const recallSweepRev = Number(readState(db, chatRecallForgetSweepRevKey) ?? 0)
  if (recallSweepRev < forgetRev && (lockedRev === 0 || recallSweepRev >= lockedRev || hasNewGuardsToSweep)) {
    const forgetEventAtMs = latestForgetEventAtMs(db)
    const cursorOrder = readExchangeCursorOrder(db, forgetRev)
    const exchangePending = cursorOrder !== null
      ? db.prepare(`
          SELECT 1 FROM archived_exchanges e
          JOIN messages m ON m.id = e.user_message_id
          WHERE m.created_at_ms <= ?
            AND e.settled_order < ?
            AND NOT EXISTS (
              SELECT 1 FROM chat_radar_suppressions s
              WHERE s.kind = 'forget' AND s.entity_key = 'exchange:' || e.user_message_id
            )
          LIMIT 1
        `).get(forgetEventAtMs, cursorOrder)
      : db.prepare(`
          SELECT 1 FROM archived_exchanges e
          JOIN messages m ON m.id = e.user_message_id
          WHERE m.created_at_ms <= ?
            AND NOT EXISTS (
              SELECT 1 FROM chat_radar_suppressions s
              WHERE s.kind = 'forget' AND s.entity_key = 'exchange:' || e.user_message_id
            )
          LIMIT 1
        `).get(forgetEventAtMs)
    if (exchangePending) return true
  }

  if (hasNewGuardsToSweep) {
    const forgetEventAtMs = latestForgetEventAtMs(db)
    const dismissPending = db.prepare(`
      SELECT 1 FROM chat_radar_suppressions
      WHERE kind = 'dismiss' AND created_at_ms <= ?
      LIMIT 1
    `).get(forgetEventAtMs)
    if (dismissPending) return true
  }
  return false
}

export function readPendingChatForgetSweep(db: DatabaseSync): PendingChatForgetSweep | undefined {
  if (!chatDreamRadarSchemaAvailable(db)) return undefined
  const forgetRevision = latestForgetRevision(db)
  const lockedForgetRevision = readLockedForgetRevision(db)
  const lastSweepRevision = readLastChatForgetSweepRevision(db)
  const recallSweepRevision = Number(readState(db, chatRecallForgetSweepRevKey) ?? 0)
  const forgetEventAtMs = latestForgetEventAtMs(db)

  const watches = db.prepare(`
    SELECT w.id, w.title, w.user_context_anchor, w.entity_kind, w.entity_id, w.public_search_query, w.guard_checked_forget_revision
    FROM watch_items w
    JOIN ambient_source_grants g ON g.id = w.source_grant_id
    WHERE g.connector_kind = 'chat'
      AND w.forgotten_at_ms IS NULL
      AND w.guard_checked_forget_revision < ?
    ORDER BY w.created_at_ms ASC, w.id ASC
  `).all(forgetRevision).map((row) => ({
    id: String(row.id),
    title: String(row.title),
    anchor: parseAnchorText(row.user_context_anchor),
    entityKind: String(row.entity_kind),
    entityId: String(row.entity_id),
    publicSearchQuery: typeof row.public_search_query === 'string' ? row.public_search_query : null,
    guardCheckedForgetRevision: Number(row.guard_checked_forget_revision),
  }))

  const candidates = db.prepare(`
    SELECT id, topic_key, title, anchor, entity_id, public_search_query, guard_checked_forget_revision
    FROM chat_interest_candidates
    WHERE status <> 'suppressed'
      AND guard_checked_forget_revision < ?
    ORDER BY updated_at_ms ASC, id ASC
  `).all(forgetRevision).map((row) => ({
    id: String(row.id),
    topicKey: String(row.topic_key),
    title: String(row.title),
    anchor: String(row.anchor),
    entityId: typeof row.entity_id === 'string' ? row.entity_id : null,
    publicSearchQuery: typeof row.public_search_query === 'string' ? row.public_search_query : null,
    guardCheckedForgetRevision: Number(row.guard_checked_forget_revision),
  }))

  const dismissals = lastSweepRevision < forgetRevision
    ? db.prepare(`
        SELECT id, fingerprint, entity_key, title_hint
        FROM chat_radar_suppressions
        WHERE kind = 'dismiss' AND created_at_ms <= ?
        ORDER BY created_at_ms DESC, id ASC
      `).all(forgetEventAtMs).map((row) => ({
        id: String(row.id),
        fingerprint: String(row.fingerprint),
        entityKey: typeof row.entity_key === 'string' ? row.entity_key : null,
        titleHint: String(row.title_hint ?? ''),
      }))
    : []

  const cursorOrder = readExchangeCursorOrder(db, forgetRevision)
  const rawExchanges = recallSweepRevision < forgetRevision
    ? (cursorOrder !== null
        ? db.prepare(`
            SELECT e.user_message_id, e.user_excerpt, e.assistant_excerpt, m.created_at_ms, e.settled_order
            FROM archived_exchanges e
            JOIN messages m ON m.id = e.user_message_id
            WHERE m.created_at_ms <= ?
              AND e.settled_order < ?
              AND NOT EXISTS (
                SELECT 1 FROM chat_radar_suppressions s
                WHERE s.kind = 'forget' AND s.entity_key = 'exchange:' || e.user_message_id
              )
            ORDER BY e.settled_order DESC
            LIMIT ?
          `).all(forgetEventAtMs, cursorOrder, chatRecallForgetSweepBatchLimit + 1)
        : db.prepare(`
            SELECT e.user_message_id, e.user_excerpt, e.assistant_excerpt, m.created_at_ms, e.settled_order
            FROM archived_exchanges e
            JOIN messages m ON m.id = e.user_message_id
            WHERE m.created_at_ms <= ?
              AND NOT EXISTS (
                SELECT 1 FROM chat_radar_suppressions s
                WHERE s.kind = 'forget' AND s.entity_key = 'exchange:' || e.user_message_id
              )
            ORDER BY e.settled_order DESC
            LIMIT ?
          `).all(forgetEventAtMs, chatRecallForgetSweepBatchLimit + 1)) as Array<{
        user_message_id: string
        user_excerpt: string
        assistant_excerpt: string
        created_at_ms: number
        settled_order: number
      }>
    : []

  const hasMoreExchanges = rawExchanges.length > chatRecallForgetSweepBatchLimit
  const exchanges = rawExchanges.slice(0, chatRecallForgetSweepBatchLimit).map((row) => ({
    userMessageId: String(row.user_message_id),
    userExcerpt: limitBytes(String(row.user_excerpt ?? ''), 600),
    assistantExcerpt: limitBytes(String(row.assistant_excerpt ?? ''), 600),
    createdAtMs: Number(row.created_at_ms),
    settledOrder: Number(row.settled_order),
  }))

  return {
    forgetRevision,
    lockedForgetRevision,
    lastSweepRevision,
    recallSweepRevision,
    forgetEventAtMs,
    hasMoreExchanges,
    watches,
    candidates,
    dismissals,
    exchanges,
    observations: readPendingObservationsForForgetSweep(db, forgetRevision),
  }
}

function suppressCandidateRow(
  db: DatabaseSync,
  candidateId: string,
  forgetRevision: number,
  now: number,
  hasObs = false,
): string | null {
  const hasIdentity = chatDreamIdentitySchemaAvailable(db)
  const row = db.prepare(`
    SELECT topic_key${hasIdentity ? ', merged_topic_hashes_json' : ''}${hasObs ? ', linked_observation_id' : ''}
    FROM chat_interest_candidates
    WHERE id = ?
  `).get(candidateId) as { topic_key?: string; merged_topic_hashes_json?: string; linked_observation_id?: string | null } | undefined
  if (!row) return null
  const linkedObsId = typeof row.linked_observation_id === 'string' && row.linked_observation_id ? row.linked_observation_id : null

  // Never skip based on "suppressed:" prefix at runtime: raw slugs like "suppressed:secret" must be hashed too.
  const rawTopicKey = typeof row.topic_key === 'string' ? row.topic_key : ''
  if (rawTopicKey) {
    recordCandidateTopicHashSuppression(db, rawTopicKey, now, false)
  }
  if (hasIdentity && typeof row.merged_topic_hashes_json === 'string') {
    for (const aliasHash of parseMergedTopicHashes(row.merged_topic_hashes_json)) {
      recordCandidateTopicHashSuppression(db, aliasHash, now, true)
    }
  }

  const tombstoneKey = createSuppressedTombstoneTopicKey()
  db.prepare(`
    UPDATE chat_interest_candidates
    SET topic_key = ?,
        status = 'suppressed',
        title = '',
        anchor = '',
        entity_kind = NULL,
        entity_id = NULL,
        public_search_query = NULL,
        evidence_message_ids_json = '[]',
        episode_keys_json = '[]',
        ${hasIdentity ? "merged_topic_hashes_json = '[]'," : ''}
        ${hasObs ? 'linked_observation_id = NULL,' : ''}
        guard_checked_forget_revision = ?,
        updated_at_ms = ?
    WHERE id = ?
  `).run(tombstoneKey, forgetRevision, now, candidateId)
  return linkedObsId
}

function recordForgottenWatchSuppression(
  db: DatabaseSync,
  watchRow: { entity_kind?: unknown; entity_id?: unknown; public_search_query?: unknown; title?: unknown },
  now: number,
) {
  const rawFp = typeof watchRow.public_search_query === 'string' && watchRow.public_search_query
    ? watchRow.public_search_query
    : typeof watchRow.entity_id === 'string' && watchRow.entity_id
      ? watchRow.entity_id
      : typeof watchRow.title === 'string' ? watchRow.title : ''
  const devaluedFp = buildForgottenGuardText(rawFp) || rawFp
  const entityKey = typeof watchRow.entity_kind === 'string' && typeof watchRow.entity_id === 'string' && watchRow.entity_id
    ? `${watchRow.entity_kind}:${buildForgottenGuardText(watchRow.entity_id) || watchRow.entity_id}`
    : null
  if (devaluedFp || entityKey) {
    recordChatWatchSuppression(db, 'forget', { fingerprint: devaluedFp, entityKey }, now)
  }
  purgeMatchingDismissSuppressions(db, {
    fingerprint: rawFp,
    entityKey: typeof watchRow.entity_kind === 'string' && typeof watchRow.entity_id === 'string' && watchRow.entity_id
      ? `${watchRow.entity_kind}:${watchRow.entity_id}`
      : entityKey,
    title: typeof watchRow.title === 'string' ? watchRow.title : null,
  })
}

export function commitChatForgetSweep(
  db: DatabaseSync,
  params: {
    expectedForgetRevision: number
    matchedWatchIds: readonly string[]
    matchedCandidateIds: readonly string[]
    matchedExchangeIds?: readonly string[]
    matchedObservationIds?: readonly string[]
    checkedWatchIds: readonly string[]
    checkedCandidateIds: readonly string[]
    checkedObservationIds?: readonly string[]
    checkedExchanges?: boolean
    hasMoreExchanges?: boolean
    nextExchangeCursorOrder?: number
    forgetEventAtMs?: number
    now: number
  },
): { status: 'stale' | 'applied'; privacyChanged: boolean } {
  return transaction(db, () => {
    if (latestForgetRevision(db) !== params.expectedForgetRevision) {
      return { status: 'stale', privacyChanged: false }
    }
    const hasObsSchema = memoryObservationsSchemaAvailable(db)
    const lockedForgetRevision = readLockedForgetRevision(db)
    const recallSweepRevision = Number(readState(db, chatRecallForgetSweepRevKey) ?? 0)
    const matchedWatches = new Set(params.matchedWatchIds)
    const matchedCandidates = new Set(params.matchedCandidateIds)
    const matchedExchangeIds = new Set(params.matchedExchangeIds ?? [])
    const watchLinkedExchangeIds = new Set<string>()
    const watchSourceStmt = db.prepare('SELECT source_object_id FROM watch_sources WHERE watch_id = ?')
    let erasedWatches = 0

    for (const watchId of matchedWatches) {
      const row = db.prepare('SELECT source_object_id, entity_kind, entity_id, public_search_query, title FROM watch_items WHERE id = ?')
        .get(watchId) as { source_object_id?: unknown; entity_kind?: unknown; entity_id?: unknown; public_search_query?: unknown; title?: unknown } | undefined
      if (row) {
        recordForgottenWatchSuppression(db, row, params.now)
        collectWatchExchangeMessageIds(
          typeof row.source_object_id === 'string' ? row.source_object_id : '',
          watchSourceStmt.all(watchId).map((r) => String(r.source_object_id)),
        ).forEach((msgId) => {
          matchedExchangeIds.add(msgId)
          watchLinkedExchangeIds.add(msgId)
        })
      }
      if (eraseForgottenWatchRow(db, watchId, params.now)) erasedWatches++
    }

    const suppressedCandidateIds = new Set<string>()
    const suppressedLinkedObsIds: string[] = []
    const deleteDismissStmt = db.prepare("DELETE FROM chat_radar_suppressions WHERE id = ? AND kind = 'dismiss'")
    for (const candId of matchedCandidates) {
      if (candId.startsWith('dismiss:')) {
        deleteDismissStmt.run(candId.slice('dismiss:'.length))
      } else {
        const linkedObsId = suppressCandidateRow(db, candId, params.expectedForgetRevision, params.now, hasObsSchema)
        if (linkedObsId) suppressedLinkedObsIds.push(linkedObsId)
        suppressedCandidateIds.add(candId)
      }
    }

    let suppressedExchanges = 0
    const suppressedExchangeMsgIds = new Set<string>(watchLinkedExchangeIds)
    if (matchedExchangeIds.size > 0) {
      const maxCreatedAtMs = params.forgetEventAtMs ?? latestForgetEventAtMs(db)
      const historicalOnly: string[] = []
      const createdAtStmt = db.prepare('SELECT created_at_ms FROM messages WHERE id = ?')
      for (const userMsgId of matchedExchangeIds) {
        const msgRow = createdAtStmt.get(userMsgId) as { created_at_ms?: number } | undefined
        if (!msgRow || typeof msgRow.created_at_ms !== 'number' || msgRow.created_at_ms <= maxCreatedAtMs) {
          historicalOnly.push(userMsgId)
          suppressedExchangeMsgIds.add(userMsgId)
        }
      }
      suppressedExchanges = suppressArchivedExchangesSync(db, historicalOnly, params.now)
    }

    if (suppressedExchangeMsgIds.size > 0) {
      const nonSuppressedCandidates = db.prepare(`
        SELECT id, evidence_message_ids_json
        FROM chat_interest_candidates
        WHERE status <> 'suppressed'
      `).all() as Array<{ id: string; evidence_message_ids_json: string }>
      for (const cand of nonSuppressedCandidates) {
        const candId = String(cand.id)
        if (suppressedCandidateIds.has(candId)) continue
        const evIds = parseStringArray(cand.evidence_message_ids_json)
        if (evIds.some((id) => suppressedExchangeMsgIds.has(id))) {
          const linkedObsId = suppressCandidateRow(db, candId, params.expectedForgetRevision, params.now, hasObsSchema)
          if (linkedObsId) suppressedLinkedObsIds.push(linkedObsId)
          suppressedCandidateIds.add(candId)
        }
      }
    }

    // Never certify pre-lock watches or candidates past an unguarded lockedForgetRevision.
    const updateWatchRev = db.prepare(`
      UPDATE watch_items
      SET guard_checked_forget_revision = ?
      WHERE id = ?
        AND forgotten_at_ms IS NULL
        AND guard_checked_forget_revision >= ?
        AND guard_checked_forget_revision < ?
    `)
    for (const watchId of params.checkedWatchIds) {
      if (!matchedWatches.has(watchId)) {
        updateWatchRev.run(params.expectedForgetRevision, watchId, lockedForgetRevision, params.expectedForgetRevision)
      }
    }

    const updateCandRev = db.prepare(`
      UPDATE chat_interest_candidates
      SET guard_checked_forget_revision = ?
      WHERE id = ?
        AND status <> 'suppressed'
        AND guard_checked_forget_revision >= ?
        AND guard_checked_forget_revision < ?
    `)
    for (const candId of params.checkedCandidateIds) {
      if (!suppressedCandidateIds.has(candId)) {
        updateCandRev.run(params.expectedForgetRevision, candId, lockedForgetRevision, params.expectedForgetRevision)
      }
    }

    applyObservationForgetSweepInTx(db, {
      expectedForgetRevision: params.expectedForgetRevision,
      lockedForgetRevision,
      matchedObservationIds: params.matchedObservationIds ?? [],
      checkedObservationIds: params.checkedObservationIds ?? [],
      suppressedExchangeMsgIds,
      suppressedLinkedObservationIds: suppressedLinkedObsIds,
      now: params.now,
    })

    if (!params.hasMoreExchanges) {
      saveState(db, chatRadarForgetSweepRevKey, String(params.expectedForgetRevision))
    }
    if (params.checkedExchanges) {
      if (params.hasMoreExchanges && params.nextExchangeCursorOrder !== undefined) {
        saveState(db, chatRecallForgetSweepCursorRevKey, String(params.expectedForgetRevision))
        saveState(db, chatRecallForgetSweepCursorOrderKey, String(params.nextExchangeCursorOrder))
      } else {
        deleteState(db, chatRecallForgetSweepCursorRevKey)
        deleteState(db, chatRecallForgetSweepCursorOrderKey)
        if (lockedForgetRevision === 0 || recallSweepRevision >= lockedForgetRevision) {
          saveState(db, chatRecallForgetSweepRevKey, String(params.expectedForgetRevision))
        }
      }
    }

    const privacyChanged = erasedWatches > 0 || suppressedExchanges > 0
    if (privacyChanged) {
      const nextPrivacy = bumpMemoryPrivacyRevision(db)
      saveState(db, chatForgetSweepPrivacyRevKey, String(nextPrivacy))
    }
    if (erasedWatches > 0 || suppressedExchanges > 0 || suppressedCandidateIds.size > 0 || privacyChanged) {
      sweepForgottenChatFastRadarJobs(db, params.now)
    }
    return { status: 'applied', privacyChanged }
  })
}

export function collectForgetChainItemIds(db: DatabaseSync, rootItemId: string): string[] {
  const rows = db.prepare(`
    WITH RECURSIVE successors(id, next) AS (
      SELECT id, superseded_by_id FROM memory_items WHERE id = ?
      UNION
      SELECT m.id, m.superseded_by_id FROM memory_items m JOIN successors s ON m.id = s.next
    ), head(id) AS (
      SELECT id FROM successors WHERE next IS NULL
    ), family(id) AS (
      SELECT id FROM head
      UNION
      SELECT m.id FROM memory_items m JOIN family f ON m.superseded_by_id = f.id
    )
    SELECT id FROM family
  `).all(rootItemId) as Array<{ id: string }>
  return rows.map((r) => String(r.id))
}

export function collectSourceMessageIdsForItems(db: DatabaseSync, itemIds: readonly string[]): string[] {
  if (itemIds.length === 0) return []
  const idsJson = JSON.stringify([...new Set(itemIds)])
  const rows = db.prepare(`
    SELECT DISTINCT message_id AS id
    FROM memory_item_sources
    WHERE item_id IN (SELECT value FROM json_each(?))
    UNION
    SELECT DISTINCT source_user_message_id AS id
    FROM memory_items
    WHERE id IN (SELECT value FROM json_each(?))
      AND source_user_message_id IS NOT NULL
  `).all(idsJson, idsJson) as Array<{ id: string }>
  return rows.map((r) => String(r.id)).filter(Boolean)
}

function collectWatchExchangeMessageIds(sourceObjectId: string, watchSourceIds: readonly string[]): string[] {
  const out: string[] = []
  for (const raw of [sourceObjectId, ...watchSourceIds]) {
    if (!raw || raw.startsWith('workbench:') || raw.startsWith('chat_seed:') || raw.startsWith('chat:')) continue
    const stripped = raw.replace(/^(?:chat_msg:|msg:|message:)/u, '')
    if (stripped) out.push(stripped)
  }
  return out
}

const repoTokenRegex = /(?:^|[^\p{L}\p{N}_-])([a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100})(?=$|[^\p{L}\p{N}_-])/giu
const arxivTokenRegex = /(?:^|[^\p{L}\p{N}._-])(?:arxiv:\s*)?(\d{4}\.\d{4,5})(?:v[1-9]\d{0,5})?(?=$|[^\p{L}\p{N}._-])/giu

function extractCanonicalTokens(text: string): { repos: Set<string>; papers: Set<string> } {
  const repos = new Set<string>()
  for (const m of text.matchAll(repoTokenRegex)) {
    const token = m[1]!.toLowerCase()
    const suffix = token.split('/')[1]
    if (suffix && suffix !== '.' && suffix !== '..') repos.add(token)
  }
  const papers = new Set<string>()
  for (const m of text.matchAll(arxivTokenRegex)) {
    papers.add(m[1]!.toLowerCase())
  }
  return { repos, papers }
}

export function exactGuardIdentityMatches(candidateRaw: string | null | undefined, guardTexts: readonly string[]): boolean {
  if (!candidateRaw) return false
  const cand = normalizeChatSuppressionFingerprint(candidateRaw.replace(/\[已隐藏\]/gu, ' '))
  if (!cand || cand.length < 3) return false
  const candTokens = extractCanonicalTokens(cand)
  for (const rawGuard of guardTexts) {
    const guard = normalizeChatSuppressionFingerprint(rawGuard.replace(/\[已隐藏\]/gu, ' '))
    if (!guard || guard.length < 3) continue
    if (cand === guard) return true
    const guardTokens = extractCanonicalTokens(guard)
    for (const repo of candTokens.repos) {
      if (guardTokens.repos.has(repo)) return true
    }
    for (const paper of candTokens.papers) {
      if (guardTokens.papers.has(paper)) return true
    }
  }
  return false
}

export function cascadeForgetChatRadarSync(
  db: DatabaseSync,
  params: {
    forgottenItemIds: readonly string[]
    forgottenMessageIds: readonly string[]
    guardTexts: readonly string[]
    revision: number
    now: number
    skipTextGuard?: boolean
  },
): { erasedWatchIds: string[]; suppressedCandidateIds: string[] } {
  const hasRadar = chatDreamRadarSchemaAvailable(db)
  const hasObs = memoryObservationsSchemaAvailable(db)
  if (!hasRadar && !hasObs) return { erasedWatchIds: [], suppressedCandidateIds: [] }
  if (params.skipTextGuard) {
    saveState(db, chatRadarLockedForgetRevKey, String(params.revision))
  }
  if (!hasRadar) {
    cascadeForgetMemoryObservationsSync(db, {
      forgottenItemIds: params.forgottenItemIds,
      forgottenMessageIds: params.forgottenMessageIds,
      guardTexts: params.guardTexts,
      now: params.now,
      matchesGuardIdentity: exactGuardIdentityMatches,
    })
    return { erasedWatchIds: [], suppressedCandidateIds: [] }
  }
  deleteState(db, chatRecallForgetSweepCursorRevKey)
  deleteState(db, chatRecallForgetSweepCursorOrderKey)
  const msgSet = new Set(params.forgottenMessageIds)
  const sourceVariants = new Set<string>()
  for (const msgId of msgSet) {
    sourceVariants.add(msgId)
    sourceVariants.add(`chat_msg:${msgId}`)
    sourceVariants.add(`msg:${msgId}`)
    sourceVariants.add(`message:${msgId}`)
  }

  const erasedWatchIds: string[] = []
  const erasedExchangeMsgIds = new Set<string>(params.forgottenMessageIds)
  const chatWatches = db.prepare(`
    SELECT w.id, w.source_object_id, w.title, w.entity_kind, w.entity_id, w.public_search_query
    FROM watch_items w
    JOIN ambient_source_grants g ON g.id = w.source_grant_id
    WHERE g.connector_kind = 'chat' AND w.forgotten_at_ms IS NULL
  `).all() as Array<{
    id: string
    source_object_id: string
    title: string
    entity_kind: string
    entity_id: string
    public_search_query: string | null
  }>

  const watchSourcesStmt = db.prepare('SELECT source_object_id FROM watch_sources WHERE watch_id = ?')
  for (const w of chatWatches) {
    const srcIds = watchSourcesStmt.all(w.id).map((r) => String(r.source_object_id))
    const linkedMsgHit = sourceVariants.has(w.source_object_id) || srcIds.some((s) => sourceVariants.has(s))
    const identityHit = params.guardTexts.length > 0 && (
      exactGuardIdentityMatches(w.public_search_query, params.guardTexts)
      || exactGuardIdentityMatches(w.entity_id, params.guardTexts)
      || exactGuardIdentityMatches(w.title, params.guardTexts)
    )
    if (linkedMsgHit || identityHit) {
      for (const id of collectWatchExchangeMessageIds(w.source_object_id, srcIds)) {
        erasedExchangeMsgIds.add(id)
      }
      recordForgottenWatchSuppression(db, w, params.now)
      eraseForgottenWatchRow(db, w.id, params.now)
      erasedWatchIds.push(w.id)
    }
  }

  if (params.guardTexts.length > 0) {
    const archivedRows = db.prepare('SELECT user_message_id, user_excerpt, assistant_excerpt FROM archived_exchanges').all() as Array<{
      user_message_id: string
      user_excerpt: string
      assistant_excerpt: string
    }>
    for (const row of archivedRows) {
      if (
        exactGuardIdentityMatches(row.user_excerpt, params.guardTexts)
        || exactGuardIdentityMatches(row.assistant_excerpt, params.guardTexts)
      ) {
        erasedExchangeMsgIds.add(String(row.user_message_id))
      }
    }

    const dismissRows = db.prepare("SELECT id, fingerprint, entity_key, title_hint FROM chat_radar_suppressions WHERE kind = 'dismiss'")
      .all() as Array<{ id: string; fingerprint: string; entity_key: string | null; title_hint: string }>
    const delDismiss = db.prepare("DELETE FROM chat_radar_suppressions WHERE id = ? AND kind = 'dismiss'")
    for (const row of dismissRows) {
      if (
        exactGuardIdentityMatches(row.fingerprint, params.guardTexts)
        || exactGuardIdentityMatches(row.entity_key, params.guardTexts)
        || exactGuardIdentityMatches(row.title_hint, params.guardTexts)
      ) {
        delDismiss.run(row.id)
      }
    }
  }

  const suppressedCandidateIds: string[] = []
  const suppressedLinkedObsIds: string[] = []
  const candidates = db.prepare(`
    SELECT id, title, entity_id, public_search_query, evidence_message_ids_json
    FROM chat_interest_candidates
    WHERE status <> 'suppressed'
  `).all() as Array<{
    id: string
    title: string
    entity_id: string | null
    public_search_query: string | null
    evidence_message_ids_json: string
  }>
  for (const cand of candidates) {
    const evIds = parseStringArray(cand.evidence_message_ids_json)
    const msgHit = evIds.some((id) => erasedExchangeMsgIds.has(id))
    const identityHit = params.guardTexts.length > 0 && (
      exactGuardIdentityMatches(cand.public_search_query, params.guardTexts)
      || exactGuardIdentityMatches(cand.entity_id, params.guardTexts)
      || exactGuardIdentityMatches(cand.title, params.guardTexts)
    )
    if (msgHit || identityHit) {
      const linkedObsId = suppressCandidateRow(db, cand.id, params.revision, params.now, hasObs)
      if (linkedObsId) suppressedLinkedObsIds.push(linkedObsId)
      suppressedCandidateIds.push(cand.id)
    }
  }

  suppressArchivedExchangesSync(db, erasedExchangeMsgIds, params.now)
  if (hasObs) {
    cascadeForgetMemoryObservationsSync(db, {
      forgottenItemIds: params.forgottenItemIds,
      forgottenMessageIds: [...erasedExchangeMsgIds],
      guardTexts: params.guardTexts,
      now: params.now,
      matchesGuardIdentity: exactGuardIdentityMatches,
    })
    if (suppressedLinkedObsIds.length > 0) {
      eraseObservationsByIdsInTx(db, suppressedLinkedObsIds, params.now, 'forgotten')
    }
  }
  sweepForgottenChatFastRadarJobs(db, params.now)

  return { erasedWatchIds, suppressedCandidateIds }
}
