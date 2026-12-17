import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  eraseForgottenWatchRow,
  recordChatWatchSuppression,
} from './ambient-watch-chat.ts'
import { parseAnchorText, parseStringArray } from './chat-dream-corpus.ts'
import { limitBytes } from './context-text.ts'
import { transaction } from './database.ts'
import {
  buildForgottenGuardText,
  latestForgetRevision,
  listActiveForgottenGuards,
} from './memory-forget-chain.ts'
import { chatDreamRadarSchemaAvailable } from './migration-chat-dream-radar.ts'
import { readState, saveState } from './runtime-state.ts'

const chatRadarForgetSweepRevKey = 'chat_radar_forget_sweep_revision'
const chatRadarLockedForgetRevKey = 'chat_radar_locked_forget_revision'
const chatRecallForgetSweepRevKey = 'chat_recall_forget_sweep_revision'
const chatRecallForgetSweepBatchLimit = 64

export type PendingChatForgetSweep = {
  forgetRevision: number
  lockedForgetRevision: number
  recallSweepRevision: number
  forgetEventAtMs: number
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
  exchanges: Array<{
    userMessageId: string
    userExcerpt: string
    assistantExcerpt: string
    createdAtMs: number
  }>
}

export function listActiveGuardsForChatSweep(db: DatabaseSync) {
  return listActiveForgottenGuards(db)
}

export function readLockedForgetRevision(db: DatabaseSync): number {
  return Number(readState(db, chatRadarLockedForgetRevKey) ?? 0)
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

export function recordExchangeForgetSuppression(db: DatabaseSync, userMessageId: string, now: number): void {
  if (!chatDreamRadarSchemaAvailable(db) || !userMessageId) return
  const key = `exchange:${userMessageId}`
  db.prepare(`
    INSERT INTO chat_radar_suppressions (id, kind, fingerprint, entity_key, title_hint, created_at_ms)
    VALUES (?, 'forget', ?, ?, '', ?)
    ON CONFLICT(kind, fingerprint) DO UPDATE SET
      entity_key = excluded.entity_key,
      created_at_ms = excluded.created_at_ms
  `).run(randomUUID(), key, key, now)
}

function suppressArchivedExchangesSync(db: DatabaseSync, userMessageIds: Iterable<string>, now: number): void {
  const deleteFts = db.prepare("DELETE FROM recall_fts WHERE doc_kind = 'exchange' AND doc_id = ?")
  for (const userMessageId of userMessageIds) {
    if (!userMessageId) continue
    deleteFts.run(userMessageId)
    recordExchangeForgetSuppression(db, userMessageId, now)
  }
}

export function hasPendingChatForgetSweep(db: DatabaseSync): boolean {
  if (!chatDreamRadarSchemaAvailable(db)) return false
  const forgetRev = latestForgetRevision(db)
  if (forgetRev <= 0) return false
  const watchPending = db.prepare(`
    SELECT 1 FROM watch_items w
    JOIN ambient_source_grants g ON g.id = w.source_grant_id
    WHERE g.connector_kind = 'chat'
      AND w.forgotten_at_ms IS NULL
      AND w.guard_checked_forget_revision < ?
    LIMIT 1
  `).get(forgetRev)
  if (watchPending) return true
  const candPending = db.prepare(`
    SELECT 1 FROM chat_interest_candidates
    WHERE status <> 'suppressed'
      AND guard_checked_forget_revision < ?
    LIMIT 1
  `).get(forgetRev)
  if (candPending) return true
  const recallSweepRev = Number(readState(db, chatRecallForgetSweepRevKey) ?? 0)
  if (recallSweepRev < forgetRev) {
    const forgetEventAtMs = latestForgetEventAtMs(db)
    const exchangePending = db.prepare(`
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
  return false
}

export function readPendingChatForgetSweep(db: DatabaseSync): PendingChatForgetSweep | undefined {
  if (!chatDreamRadarSchemaAvailable(db)) return undefined
  const forgetRevision = latestForgetRevision(db)
  const lockedForgetRevision = readLockedForgetRevision(db)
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
  const exchanges = recallSweepRevision < forgetRevision
    ? db.prepare(`
        SELECT e.user_message_id, e.user_excerpt, e.assistant_excerpt, m.created_at_ms
        FROM archived_exchanges e
        JOIN messages m ON m.id = e.user_message_id
        WHERE m.created_at_ms <= ?
          AND NOT EXISTS (
            SELECT 1 FROM chat_radar_suppressions s
            WHERE s.kind = 'forget' AND s.entity_key = 'exchange:' || e.user_message_id
          )
        ORDER BY e.settled_order DESC
        LIMIT ?
      `).all(forgetEventAtMs, chatRecallForgetSweepBatchLimit).map((row) => ({
        userMessageId: String(row.user_message_id),
        userExcerpt: limitBytes(String(row.user_excerpt ?? ''), 600),
        assistantExcerpt: limitBytes(String(row.assistant_excerpt ?? ''), 600),
        createdAtMs: Number(row.created_at_ms),
      }))
    : []
  return { forgetRevision, lockedForgetRevision, recallSweepRevision, forgetEventAtMs, watches, candidates, exchanges }
}

function suppressCandidateRow(db: DatabaseSync, candidateId: string, forgetRevision: number, now: number) {
  db.prepare(`
    UPDATE chat_interest_candidates
    SET status = 'suppressed',
        title = '',
        anchor = '',
        entity_kind = NULL,
        entity_id = NULL,
        public_search_query = NULL,
        evidence_message_ids_json = '[]',
        episode_keys_json = '[]',
        guard_checked_forget_revision = ?,
        updated_at_ms = ?
    WHERE id = ?
  `).run(forgetRevision, now, candidateId)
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
}

export function commitChatForgetSweep(
  db: DatabaseSync,
  params: {
    expectedForgetRevision: number
    matchedWatchIds: readonly string[]
    matchedCandidateIds: readonly string[]
    matchedExchangeIds?: readonly string[]
    checkedWatchIds: readonly string[]
    checkedCandidateIds: readonly string[]
    checkedExchanges?: boolean
    forgetEventAtMs?: number
    now: number
  },
): 'stale' | 'applied' {
  return transaction(db, () => {
    if (latestForgetRevision(db) !== params.expectedForgetRevision) return 'stale'
    const matchedWatches = new Set(params.matchedWatchIds)
    const matchedCandidates = new Set(params.matchedCandidateIds)
    const matchedExchangeIds = new Set(params.matchedExchangeIds ?? [])
    const watchSourceStmt = db.prepare('SELECT source_object_id FROM watch_sources WHERE watch_id = ?')

    for (const watchId of matchedWatches) {
      const row = db.prepare('SELECT source_object_id, entity_kind, entity_id, public_search_query, title FROM watch_items WHERE id = ?')
        .get(watchId) as { source_object_id?: unknown; entity_kind?: unknown; entity_id?: unknown; public_search_query?: unknown; title?: unknown } | undefined
      if (row) {
        recordForgottenWatchSuppression(db, row, params.now)
        collectWatchExchangeMessageIds(
          typeof row.source_object_id === 'string' ? row.source_object_id : '',
          watchSourceStmt.all(watchId).map((r) => String(r.source_object_id)),
        ).forEach((msgId) => matchedExchangeIds.add(msgId))
      }
      eraseForgottenWatchRow(db, watchId, params.now)
    }
    for (const candId of matchedCandidates) {
      suppressCandidateRow(db, candId, params.expectedForgetRevision, params.now)
    }
    if (matchedExchangeIds.size > 0) {
      const maxCreatedAtMs = params.forgetEventAtMs ?? latestForgetEventAtMs(db)
      const historicalOnly: string[] = []
      const createdAtStmt = db.prepare('SELECT created_at_ms FROM messages WHERE id = ?')
      for (const userMsgId of matchedExchangeIds) {
        const msgRow = createdAtStmt.get(userMsgId) as { created_at_ms?: number } | undefined
        if (!msgRow || typeof msgRow.created_at_ms !== 'number' || msgRow.created_at_ms <= maxCreatedAtMs) {
          historicalOnly.push(userMsgId)
        }
      }
      suppressArchivedExchangesSync(db, historicalOnly, params.now)
    }

    const updateWatchRev = db.prepare(`
      UPDATE watch_items
      SET guard_checked_forget_revision = ?
      WHERE id = ? AND forgotten_at_ms IS NULL AND guard_checked_forget_revision < ?
    `)
    for (const watchId of params.checkedWatchIds) {
      if (!matchedWatches.has(watchId)) {
        updateWatchRev.run(params.expectedForgetRevision, watchId, params.expectedForgetRevision)
      }
    }
    const updateCandRev = db.prepare(`
      UPDATE chat_interest_candidates
      SET guard_checked_forget_revision = ?
      WHERE id = ? AND status <> 'suppressed' AND guard_checked_forget_revision < ?
    `)
    for (const candId of params.checkedCandidateIds) {
      if (!matchedCandidates.has(candId)) {
        updateCandRev.run(params.expectedForgetRevision, candId, params.expectedForgetRevision)
      }
    }

    saveState(db, chatRadarForgetSweepRevKey, String(params.expectedForgetRevision))
    if (params.checkedExchanges) {
      saveState(db, chatRecallForgetSweepRevKey, String(params.expectedForgetRevision))
    }
    return 'applied'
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

function normalizeGuardFingerprint(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\u3000]+/gu, ' ').trim()
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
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

export function directGuardTextMatches(candidateRaw: string | null | undefined, guardTexts: readonly string[]): boolean {
  if (!candidateRaw) return false
  const cand = normalizeGuardFingerprint(candidateRaw.replace(/\[已隐藏\]/gu, ' '))
  if (!cand || cand.length < 3) return false
  for (const rawGuard of guardTexts) {
    const guard = normalizeGuardFingerprint(rawGuard.replace(/\[已隐藏\]/gu, ' '))
    if (!guard || guard.length < 3) continue
    if (cand === guard) return true
    if (cand.length < 4 || guard.length < 4) continue
    const isCjkOrStructured = /[\p{Script=Han}/]/u.test(cand) || /[\p{Script=Han}/]/u.test(guard)
    if (isCjkOrStructured) {
      if (guard.includes(cand) || cand.includes(guard)) return true
    } else {
      const boundaryGuard = new RegExp(`(?:^|[^\\p{L}\\p{N}_-])${escapeRegExp(guard)}(?:$|[^\\p{L}\\p{N}_-])`, 'u')
      const boundaryCand = new RegExp(`(?:^|[^\\p{L}\\p{N}_-])${escapeRegExp(cand)}(?:$|[^\\p{L}\\p{N}_-])`, 'u')
      if (boundaryGuard.test(cand) || boundaryCand.test(guard)) return true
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
  if (!chatDreamRadarSchemaAvailable(db)) return { erasedWatchIds: [], suppressedCandidateIds: [] }
  if (params.skipTextGuard) {
    saveState(db, chatRadarLockedForgetRevKey, String(params.revision))
  }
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
    const textHit = params.guardTexts.length > 0 && (
      directGuardTextMatches(w.public_search_query, params.guardTexts)
      || directGuardTextMatches(w.entity_id, params.guardTexts)
      || directGuardTextMatches(w.title, params.guardTexts)
    )
    if (linkedMsgHit || textHit) {
      for (const id of collectWatchExchangeMessageIds(w.source_object_id, srcIds)) {
        erasedExchangeMsgIds.add(id)
      }
      recordForgottenWatchSuppression(db, w, params.now)
      eraseForgottenWatchRow(db, w.id, params.now)
      erasedWatchIds.push(w.id)
    }
  }

  const suppressedCandidateIds: string[] = []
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
    const msgHit = evIds.some((id) => msgSet.has(id))
    const textHit = params.guardTexts.length > 0 && (
      directGuardTextMatches(cand.public_search_query, params.guardTexts)
      || directGuardTextMatches(cand.entity_id, params.guardTexts)
      || directGuardTextMatches(cand.title, params.guardTexts)
    )
    if (msgHit || textHit) {
      suppressCandidateRow(db, cand.id, params.revision, params.now)
      suppressedCandidateIds.push(cand.id)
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
        directGuardTextMatches(row.user_excerpt, params.guardTexts)
        || directGuardTextMatches(row.assistant_excerpt, params.guardTexts)
      ) {
        erasedExchangeMsgIds.add(String(row.user_message_id))
      }
    }
  }

  suppressArchivedExchangesSync(db, erasedExchangeMsgIds, params.now)

  return { erasedWatchIds, suppressedCandidateIds }
}
