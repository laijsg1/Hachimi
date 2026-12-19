import type { DatabaseSync } from 'node:sqlite'
import type { WatchItem } from '@hachimi/protocol'
import type { CapturedAmbientPrivacy } from './ambient-patrol-context.ts'
import { isCandidateTopicKeySuppressed, normalizeChatSuppressionFingerprint } from './ambient-watch-chat.ts'
import { canonicalCrossSourceEntityKey } from './ambient-watch-links.ts'
import {
  computeSessionEpisodeKeys,
  hasForgetSuppression,
  parseStringArray,
  type ChatInterestCandidateRecord,
} from './chat-dream-corpus.ts'
import type { ChatDreamBasis } from './chat-dream-promotion.ts'
import { formatTopicHashSuppression, parseMergedTopicHashes } from './chat-dream-topic-hash.ts'
import { isMessageForgottenOrSuppressedSql } from './context-suppression.ts'
import { ambientV5SchemaAvailable } from './migration-ambient-v5.ts'
import { chatDreamIdentitySchemaAvailable } from './migration-chat-dream-identity.ts'
import { chatDreamRadarSchemaAvailable } from './migration-chat-dream-radar.ts'
import { memoryObservationsSchemaAvailable } from './migration-memory-observations.ts'
import { watchLifecycleBoundarySchemaAvailable } from './migration-watch-lifecycle-boundary.ts'
import type { WatchAnchorRewriteCas, WatchQueryIdentity } from './watch-anchor-merge.ts'

export const nonBlankWTitleSql = "trim(replace(w.title, char(12288), ' ')) <> ''"

export type ResolvedChatWatchPlan = Pick<
  WatchItem, 'kind' | 'title' | 'entityKind' | 'entityId' | 'queryTemplate' | 'resolvedPublicQuery' | 'publicSearchQuery'
> & {
  userContextAnchor: string; checkFirstPoll?: boolean; mergeIntoWatchId?: string
  targetWatchIdentity?: WatchQueryIdentity; expectedGrantGeneration?: number
  capturedPrivacy?: CapturedAmbientPrivacy
  anchorRewrite?: WatchAnchorRewriteCas; linkToWatchId?: string; linkReason?: string
}

export type ChatWatchResolution = { watchId: string; basis: 'explicit_resolution'; evidenceMessageIds: string[] }

export type BatchCandidateState = {
  id: string; topicKey: string; status: ChatInterestCandidateRecord['status']
  title?: string; entityKind?: string | null; entityId?: string | null; publicSearchQuery?: string | null
  evidenceIds: string[]; episodeKeys: string[]; mergedTopicHashes: string[]
  firstEvidenceAtMs: number; lastEvidenceAtMs: number; expiresAtMs: number
  guardCheckedForgetRevision: number; linkedObservationId: string | null
}

export type CandidateDbRow = {
  id: string; topic_key: string; title: string; anchor: string
  entity_kind: string | null; entity_id: string | null; public_search_query: string | null
  evidence_message_ids_json: string; episode_keys_json: string; merged_topic_hashes_json?: string
  first_evidence_at_ms: number; last_evidence_at_ms: number; expires_at_ms: number
  guard_checked_forget_revision: number; linked_observation_id?: string | null
  status: string; updated_at_ms: number
}

export type ExpectedLinkedObservationSnapshot = {
  id: string; draftFact: string; scopeNote: string | null; updatedAtMs?: number
}

export type ResolutionBoundaryInfo = { boundaryMs: number; qualifyingBoundaryMsgIds: Set<string> }

export type ExpiredCandidatePreResolutionState = {
  preStatus: 'active' | 'promoted_watch'; preUpdatedAtMs: number; preExpiresAtMs: number
}

export type ApplyChatWatchResolutionsResult = {
  resolvedCount: number
  resolutionBoundaryByWatchId: Map<string, ResolutionBoundaryInfo>
  expiredInThisBatch: Map<string, ExpiredCandidatePreResolutionState>
}

export type TopicLifecycleBoundary = {
  resolvedBoundaryMs: number | undefined
  qualifyingSameBatchBoundaryMsgIds: Set<string>
  endedSourceMsgIds: Set<string>
}

const cleanWatchTitleLocal = (title: string) => title.replace(/[\s\u3000]+/gu, ' ').trim()

export function isActiveChatWatchTarget(
  db: DatabaseSync, watchId: string | undefined, grantId: string, grantGeneration: number, forgetRevision: number, now: number,
): boolean {
  if (!watchId) return false
  return Boolean(db.prepare(`
    SELECT 1 FROM watch_items WHERE id = ? AND source_grant_id = ? AND grant_generation = ?
      AND status IN ('watching', 'notified') AND expires_at_ms > ? AND forgotten_at_ms IS NULL
      AND guard_checked_forget_revision >= ? AND trim(replace(title, char(12288), ' ')) <> ''
  `).get(watchId, grantId, grantGeneration, now, forgetRevision))
}

export function findMatchingActiveChatWatch(
  db: DatabaseSync, grantId: string, grantGeneration: number, plan: ResolvedChatWatchPlan, forgetRevision: number, now: number,
): string | undefined {
  if (isActiveChatWatchTarget(db, plan.mergeIntoWatchId, grantId, grantGeneration, forgetRevision, now)) {
    return plan.mergeIntoWatchId
  }
  const activeRows = db.prepare(`
    SELECT id, entity_kind, entity_id, public_search_query, title FROM watch_items
    WHERE source_grant_id = ? AND grant_generation = ? AND status IN ('watching', 'notified') AND expires_at_ms > ?
      AND forgotten_at_ms IS NULL AND guard_checked_forget_revision >= ? AND trim(replace(title, char(12288), ' ')) <> ''
    ORDER BY created_at_ms ASC, id ASC
  `).all(grantId, grantGeneration, now, forgetRevision) as Array<{
    id: string; entity_kind: string; entity_id: string; public_search_query: string | null; title: string
  }>
  const normEntity = normalizeChatSuppressionFingerprint(plan.entityId)
  const normQuery = normalizeChatSuppressionFingerprint(plan.publicSearchQuery ?? '')
  const planCanonical = plan.entityKind !== 'discussion' ? canonicalCrossSourceEntityKey(plan.entityKind, plan.entityId) : undefined
  for (const row of activeRows) {
    if (row.entity_kind === plan.entityKind && normalizeChatSuppressionFingerprint(row.entity_id) === normEntity) return row.id
    if (planCanonical?.id && row.entity_kind !== 'discussion') {
      const rowCanonical = canonicalCrossSourceEntityKey(row.entity_kind, row.entity_id)
      if (rowCanonical.group === planCanonical.group && rowCanonical.id === planCanonical.id) return row.id
    }
    if (normQuery && row.public_search_query && normalizeChatSuppressionFingerprint(row.public_search_query) === normQuery) return row.id
  }
  return undefined
}

export function hasContaminatedRadarEvidence(db: DatabaseSync, messageIds: readonly string[]): boolean {
  const unique = [...new Set(messageIds.map((id) => id.trim()).filter(Boolean))]
  if (unique.length === 0) return false
  const json = JSON.stringify(unique)
  const forgottenPred = isMessageForgottenOrSuppressedSql(db, 'je.value')
  if (forgottenPred === '1 = 1') return true
  if (db.prepare(`SELECT 1 FROM json_each(?) je WHERE ${forgottenPred} LIMIT 1`).get(json)) return true
  if (
    chatDreamRadarSchemaAvailable(db)
    && db.prepare(`
      SELECT 1 FROM json_each(?) je JOIN watch_items w
        ON w.forgotten_at_ms IS NOT NULL
        AND w.source_object_id IN (je.value, 'chat_msg:' || je.value, 'msg:' || je.value, 'message:' || je.value)
      LIMIT 1
    `).get(json)
  ) {
    return true
  }
  return false
}

export function hasForgottenWatchId(db: DatabaseSync, watchIds: readonly (string | undefined)[]): boolean {
  const ids = [...new Set(watchIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))]
  if (ids.length === 0 || !chatDreamRadarSchemaAvailable(db)) return false
  return Boolean(db.prepare(`
    SELECT 1 FROM watch_items WHERE id IN (SELECT value FROM json_each(?)) AND forgotten_at_ms IS NOT NULL LIMIT 1
  `).get(JSON.stringify(ids)))
}

export function isCandidateForgetOrSuppressBlocked(
  db: DatabaseSync,
  input: {
    existingStatus?: string; title: string; anchor?: string | null
    entityKind?: string | null; entityId?: string | null; publicSearchQuery?: string | null
    extraTexts?: ReadonlyArray<string | null | undefined>
  },
): boolean {
  if (input.existingStatus === 'suppressed') return true
  const entityKey = input.entityId ? `${input.entityKind ?? 'topic'}:${input.entityId}` : null
  for (const text of [input.title, input.anchor, input.entityId, input.publicSearchQuery, ...(input.extraTexts ?? [])]) {
    if (typeof text === 'string' && text.trim().length > 0 && hasForgetSuppression(db, text, entityKey)) return true
  }
  return false
}

export function isExistingCandidateTainted(
  db: DatabaseSync, row: CandidateDbRow, forgetRevision: number, hasIdentity: boolean,
): boolean {
  if (row.status === 'suppressed') return true
  if (Number(row.guard_checked_forget_revision) < forgetRevision) return true
  if (isCandidateTopicKeySuppressed(db, String(row.topic_key))) return true
  const aliases = hasIdentity ? parseMergedTopicHashes(row.merged_topic_hashes_json) : []
  if (aliases.some((h) => hasForgetSuppression(db, formatTopicHashSuppression(h, true)))) return true
  if (hasContaminatedRadarEvidence(db, parseStringArray(row.evidence_message_ids_json))) return true
  return isCandidateForgetOrSuppressBlocked(db, {
    existingStatus: row.status,
    title: String(row.title ?? ''),
    anchor: row.anchor ? String(row.anchor) : null,
    entityKind: row.entity_kind,
    entityId: row.entity_id,
    publicSearchQuery: row.public_search_query,
  })
}

export function resolveEvidenceEpisodeMap(
  db: DatabaseSync,
  ids: readonly string[],
  currentByMsgId: ReadonlyMap<string, { episodeKey: string }>,
  priorEpisodeKeys: readonly string[],
  sessionCache: Map<string, Map<string, { episodeKey: string; date: string }>>,
  semanticTimeZone?: string,
): Map<string, string> {
  const episodeByMessageId = new Map<string, string>()
  const sessionStmt = db.prepare('SELECT session_id FROM messages WHERE id = ?')
  for (const id of ids) {
    const current = currentByMsgId.get(id)
    if (current) {
      episodeByMessageId.set(id, current.episodeKey)
      continue
    }
    const msgRow = sessionStmt.get(id) as { session_id?: string } | undefined
    if (msgRow?.session_id) {
      let epMap = sessionCache.get(msgRow.session_id)
      if (!epMap) {
        epMap = computeSessionEpisodeKeys(db, msgRow.session_id, semanticTimeZone)
        sessionCache.set(msgRow.session_id, epMap)
      }
      const ep = epMap.get(id)
      if (ep) {
        episodeByMessageId.set(id, ep.episodeKey)
        continue
      }
    }
    if (priorEpisodeKeys.length === 1) {
      episodeByMessageId.set(id, priorEpisodeKeys[0]!)
    }
  }
  return episodeByMessageId
}

/** Resolves explicit chat watch resolutions with boundary tracking, P1-A pre-resolution CAS state, and P1-B live-watch preservation. */
export function applyChatWatchResolutionsWithMeta(
  db: DatabaseSync,
  grantId: string,
  resolutions: readonly ChatWatchResolution[],
  now: number,
): ApplyChatWatchResolutionsResult {
  let resolvedCount = 0
  const resolutionBoundaryByWatchId = new Map<string, ResolutionBoundaryInfo>()
  const expiredInThisBatch = new Map<string, ExpiredCandidatePreResolutionState>()
  const hasBoundaryCol = watchLifecycleBoundarySchemaAvailable(db)
  const hasObs = memoryObservationsSchemaAvailable(db)

  for (const res of resolutions) {
    if (res.basis !== 'explicit_resolution') continue
    const row = db.prepare(`
      SELECT id, title, entity_id, public_search_query, grant_generation, last_evidence_at_ms
      FROM watch_items
      WHERE id = ? AND source_grant_id = ? AND status IN ('watching', 'notified') AND forgotten_at_ms IS NULL
    `).get(res.watchId, grantId) as {
      id: string; title: string; entity_id: string; public_search_query: string | null
      grant_generation: number; last_evidence_at_ms: number | null
    } | undefined
    if (!row) continue

    const evIds = [...new Set(res.evidenceMessageIds.map((id) => id.trim()).filter(Boolean))]
    const msgRows = evIds.length > 0
      ? (db.prepare('SELECT id, created_at_ms FROM messages WHERE id IN (SELECT value FROM json_each(?))')
        .all(JSON.stringify(evIds)) as Array<{ id: string; created_at_ms: number }>)
      : []
    const resMsgMaxMs = msgRows.length > 0 ? Math.max(...msgRows.map((m) => Number(m.created_at_ms))) : undefined
    const resolvedBoundaryMs = Math.min(now, Math.max(Number(row.last_evidence_at_ms ?? 0), resMsgMaxMs ?? now))
    const qualifyingBoundaryMsgIds = new Set(
      msgRows.filter((m) => Number(m.created_at_ms) === resolvedBoundaryMs).map((m) => String(m.id)),
    )

    const updated = hasBoundaryCol
      ? db.prepare(`
          UPDATE watch_items
          SET status = 'resolved', claim_token = NULL, claim_until_ms = NULL, updated_at_ms = ?, resolved_boundary_ms = ?
          WHERE id = ? AND status IN ('watching', 'notified')
        `).run(now, resolvedBoundaryMs, row.id)
      : db.prepare(`
          UPDATE watch_items
          SET status = 'resolved', claim_token = NULL, claim_until_ms = NULL, updated_at_ms = ?
          WHERE id = ? AND status IN ('watching', 'notified')
        `).run(now, row.id)
    if (updated.changes !== 1) continue

    resolvedCount++
    resolutionBoundaryByWatchId.set(row.id, { boundaryMs: resolvedBoundaryMs, qualifyingBoundaryMsgIds })
    if (ambientV5SchemaAvailable(db)) {
      db.prepare('DELETE FROM watch_links WHERE from_watch_id = ? OR to_watch_id = ?').run(row.id, row.id)
    }

    const resolvedSourceRows = db.prepare('SELECT source_object_id FROM watch_sources WHERE watch_id = ?')
      .all(row.id) as Array<{ source_object_id: string }>
    const resolvedWatchMsgIds = new Set<string>()
    for (const sr of resolvedSourceRows) {
      const objId = String(sr.source_object_id)
      if (objId.startsWith('chat_msg:')) resolvedWatchMsgIds.add(objId.slice('chat_msg:'.length))
    }

    const normEntity = normalizeChatSuppressionFingerprint(row.entity_id)
    const normQuery = normalizeChatSuppressionFingerprint(row.public_search_query ?? '')
    const candidates = db.prepare(`
      SELECT id, status, entity_id, public_search_query, evidence_message_ids_json, updated_at_ms, expires_at_ms${hasObs ? ', linked_observation_id' : ''}
      FROM chat_interest_candidates WHERE status IN ('active', 'promoted_watch')
    `).all() as Array<{
      id: string; status: string; entity_id: string | null; public_search_query: string | null
      evidence_message_ids_json: string; updated_at_ms: number; expires_at_ms: number; linked_observation_id?: string | null
    }>

    for (const c of candidates) {
      if (c.status === 'promoted_watch' && hasObs && c.linked_observation_id != null) continue
      const matchEntity = Boolean(normEntity && c.entity_id && normalizeChatSuppressionFingerprint(c.entity_id) === normEntity)
      const matchQuery = Boolean(normQuery && c.public_search_query && normalizeChatSuppressionFingerprint(c.public_search_query) === normQuery)
      const candEvIds = parseStringArray(c.evidence_message_ids_json)
      const matchSource = c.status === 'promoted_watch' && candEvIds.some((id) => resolvedWatchMsgIds.has(id))
      if (!matchEntity && !matchQuery && !matchSource) continue

      if (candEvIds.length > 0) {
        const sourceObjIds = candEvIds.map((id) => `chat_msg:${id}`)
        const otherLiveRows = db.prepare(`
          SELECT DISTINCT ws.source_object_id
          FROM watch_sources ws
          JOIN watch_items w ON w.id = ws.watch_id
          WHERE ws.source_grant_id = ? AND ws.grant_generation = ?
            AND ws.source_object_id IN (SELECT value FROM json_each(?))
            AND w.id <> ? AND w.source_grant_id = ? AND w.grant_generation = ?
            AND w.status IN ('watching', 'notified') AND w.expires_at_ms > ?
            AND w.forgotten_at_ms IS NULL AND ${nonBlankWTitleSql}
        `).all(
          grantId, Number(row.grant_generation), JSON.stringify(sourceObjIds),
          row.id, grantId, Number(row.grant_generation), now,
        ) as Array<{ source_object_id: string }>
        const hasOtherLiveExclusive = otherLiveRows.some((r) => {
          const objId = String(r.source_object_id)
          const msgId = objId.startsWith('chat_msg:') ? objId.slice('chat_msg:'.length) : ''
          return Boolean(msgId) && !resolvedWatchMsgIds.has(msgId)
        })
        if (hasOtherLiveExclusive) continue
      }

      db.prepare(`
        UPDATE chat_interest_candidates
        SET status = 'expired', updated_at_ms = ?
        WHERE id = ?
      `).run(now, c.id)
      expiredInThisBatch.set(c.id, {
        preStatus: c.status as 'active' | 'promoted_watch',
        preUpdatedAtMs: Number(c.updated_at_ms),
        preExpiresAtMs: Number(c.expires_at_ms),
      })
    }
  }
  return { resolvedCount, resolutionBoundaryByWatchId, expiredInThisBatch }
}

export function applyChatWatchResolutions(
  db: DatabaseSync, grantId: string, resolutions: readonly ChatWatchResolution[], now: number,
): number {
  return applyChatWatchResolutionsWithMeta(db, grantId, resolutions, now).resolvedCount
}

/** Returns the sole unambiguously-owned active watch for a `promoted_watch` candidate, or `undefined`. */
export function findOwnedActiveWatchForPromotedCandidate(
  db: DatabaseSync,
  params: {
    grantId: string; grantGeneration: number; priorEvidenceIds: readonly string[]
    effectiveWatchPlan?: ResolvedChatWatchPlan; forgetRevision: number; now: number
  },
): string | undefined {
  const evIds = [...new Set(params.priorEvidenceIds.map((id) => id.trim()).filter(Boolean))]
  if (evIds.length === 0) return undefined
  const sourceObjIds = evIds.map((id) => `chat_msg:${id}`)
  const rows = db.prepare(`
    SELECT w.id, w.status, w.expires_at_ms, w.guard_checked_forget_revision, w.title, ws.source_object_id
    FROM watch_sources ws
    JOIN watch_items w ON w.id = ws.watch_id
    WHERE ws.source_grant_id = ? AND ws.grant_generation = ?
      AND ws.source_object_id IN (SELECT value FROM json_each(?))
      AND w.source_grant_id = ? AND w.grant_generation = ? AND w.forgotten_at_ms IS NULL
  `).all(
    params.grantId, params.grantGeneration, JSON.stringify(sourceObjIds),
    params.grantId, params.grantGeneration,
  ) as Array<{
    id: string; status: string; expires_at_ms: number; guard_checked_forget_revision: number
    title: string; source_object_id: string
  }>

  const activeByWatchId = new Map<string, Set<string>>()
  const endedByWatchId = new Map<string, Set<string>>()
  for (const r of rows) {
    const objId = String(r.source_object_id)
    const msgId = objId.startsWith('chat_msg:') ? objId.slice('chat_msg:'.length) : ''
    if (!msgId) continue
    const isActive = (r.status === 'watching' || r.status === 'notified')
      && Number(r.expires_at_ms) > params.now
      && Number(r.guard_checked_forget_revision) >= params.forgetRevision
      && cleanWatchTitleLocal(String(r.title ?? '')) !== ''
    const targetMap = isActive ? activeByWatchId : endedByWatchId
    let set = targetMap.get(r.id)
    if (!set) {
      set = new Set<string>()
      targetMap.set(r.id, set)
    }
    set.add(msgId)
  }

  if (activeByWatchId.size !== 1) return undefined
  const soleActiveWatchId = [...activeByWatchId.keys()][0]!
  if (params.effectiveWatchPlan) {
    const matched = findMatchingActiveChatWatch(
      db, params.grantId, params.grantGeneration, params.effectiveWatchPlan, params.forgetRevision, params.now,
    )
    if (matched !== soleActiveWatchId) return undefined
  }
  const activeMsgSet = activeByWatchId.get(soleActiveWatchId)!
  const endedMsgUnion = new Set<string>()
  for (const msgSet of endedByWatchId.values()) {
    for (const msgId of msgSet) {
      if (!activeMsgSet.has(msgId)) return undefined
      endedMsgUnion.add(msgId)
    }
  }
  if (endedByWatchId.size > 0) {
    const hasExclusiveActive = [...activeMsgSet].some((msgId) => !endedMsgUnion.has(msgId))
    if (!hasExclusiveActive) return undefined
  }
  return soleActiveWatchId
}

/** Resolves the monotonic lifecycle boundary & ended source message IDs for a topic/candidate/watch-plan. */
export function resolveTopicLifecycleBoundary(
  db: DatabaseSync,
  params: {
    grantId: string; grantGeneration: number; now: number
    titles?: readonly (string | null | undefined)[]
    entities?: ReadonlyArray<{ entityKind?: string | null; entityId?: string | null }>
    publicSearchQueries?: readonly (string | null | undefined)[]
    mergeIntoWatchId?: string
    resolutionBoundaryByWatchId?: ReadonlyMap<string, ResolutionBoundaryInfo>
  },
): TopicLifecycleBoundary {
  const hasBoundaryCol = watchLifecycleBoundarySchemaAvailable(db)
  const endedRows = db.prepare(`
    SELECT id, status, entity_kind, entity_id, public_search_query, title, last_evidence_at_ms, updated_at_ms, expires_at_ms${hasBoundaryCol ? ', resolved_boundary_ms' : ''}
    FROM watch_items
    WHERE source_grant_id = ? AND grant_generation = ? AND forgotten_at_ms IS NULL
      AND (status IN ('resolved', 'dismissed') OR expires_at_ms <= ?)
  `).all(params.grantId, params.grantGeneration, params.now) as Array<{
    id: string; status: string; entity_kind: string; entity_id: string; public_search_query: string | null
    title: string; last_evidence_at_ms: number | null; updated_at_ms: number; expires_at_ms: number; resolved_boundary_ms?: number | null
  }>

  const normTitles = new Set((params.titles ?? []).map((t) => normalizeChatSuppressionFingerprint(t ?? '')).filter(Boolean))
  const normQueries = new Set((params.publicSearchQueries ?? []).map((q) => normalizeChatSuppressionFingerprint(q ?? '')).filter(Boolean))
  const entityTargets = (params.entities ?? [])
    .filter((e): e is { entityKind?: string | null; entityId: string } => Boolean(e.entityId && e.entityId.trim()))
    .map((e) => ({
      kind: e.entityKind ?? 'topic',
      normId: normalizeChatSuppressionFingerprint(e.entityId),
      canonical: e.entityKind !== 'discussion' ? canonicalCrossSourceEntityKey(e.entityKind ?? 'topic', e.entityId) : undefined,
    }))

  const matchedWatchIds: string[] = []
  let resolvedBoundaryMs: number | undefined
  let maxPriorCommitBoundaryMs: number | undefined
  const sameBatchSources: Array<{ boundaryMs: number; msgIds: Set<string> }> = []

  for (const w of endedRows) {
    const wNormEntity = normalizeChatSuppressionFingerprint(w.entity_id)
    const wNormQuery = normalizeChatSuppressionFingerprint(w.public_search_query ?? '')
    const wNormTitle = normalizeChatSuppressionFingerprint(w.title)
    const wCanonical = w.entity_kind !== 'discussion' ? canonicalCrossSourceEntityKey(w.entity_kind, w.entity_id) : undefined

    const matches = (params.mergeIntoWatchId && w.id === params.mergeIntoWatchId)
      || (wNormQuery && normQueries.has(wNormQuery))
      || (wNormTitle && normTitles.has(wNormTitle))
      || entityTargets.some((et) =>
        (w.entity_kind === et.kind && wNormEntity === et.normId)
        || Boolean(et.canonical?.id && wCanonical?.id && et.canonical.group === wCanonical.group && et.canonical.id === wCanonical.id))
    if (!matches) continue

    matchedWatchIds.push(w.id)
    if (w.status === 'resolved' || w.status === 'dismissed') {
      const sameBatch = params.resolutionBoundaryByWatchId?.get(w.id)
      let wBoundaryMs: number
      if (sameBatch) {
        wBoundaryMs = sameBatch.boundaryMs
        sameBatchSources.push({ boundaryMs: wBoundaryMs, msgIds: sameBatch.qualifyingBoundaryMsgIds })
      } else if (w.resolved_boundary_ms != null) {
        wBoundaryMs = Number(w.resolved_boundary_ms)
        maxPriorCommitBoundaryMs = maxPriorCommitBoundaryMs === undefined ? wBoundaryMs : Math.max(maxPriorCommitBoundaryMs, wBoundaryMs)
      } else {
        wBoundaryMs = Math.max(Number(w.last_evidence_at_ms ?? 0), Number(w.updated_at_ms))
        maxPriorCommitBoundaryMs = maxPriorCommitBoundaryMs === undefined ? wBoundaryMs : Math.max(maxPriorCommitBoundaryMs, wBoundaryMs)
      }
      resolvedBoundaryMs = resolvedBoundaryMs === undefined ? wBoundaryMs : Math.max(resolvedBoundaryMs, wBoundaryMs)
    }
  }

  const endedSourceMsgIds = new Set<string>()
  if (matchedWatchIds.length > 0) {
    const srcRows = db.prepare(`
      SELECT source_object_id FROM watch_sources
      WHERE source_grant_id = ? AND grant_generation = ? AND watch_id IN (SELECT value FROM json_each(?))
    `).all(params.grantId, params.grantGeneration, JSON.stringify(matchedWatchIds)) as Array<{ source_object_id: string }>
    for (const r of srcRows) {
      const objId = String(r.source_object_id)
      if (objId.startsWith('chat_msg:')) endedSourceMsgIds.add(objId.slice('chat_msg:'.length))
    }
  }

  const qualifyingSameBatchBoundaryMsgIds = new Set<string>()
  if (resolvedBoundaryMs !== undefined && (maxPriorCommitBoundaryMs === undefined || maxPriorCommitBoundaryMs < resolvedBoundaryMs)) {
    for (const src of sameBatchSources) {
      if (src.boundaryMs === resolvedBoundaryMs) {
        for (const id of src.msgIds) qualifyingSameBatchBoundaryMsgIds.add(id)
      }
    }
  }

  return { resolvedBoundaryMs, qualifyingSameBatchBoundaryMsgIds, endedSourceMsgIds }
}

/** Filters evidence IDs to strictly post-lifecycle watch evidence (with exact same-batch boundary exception for explicit re-tracks). */
export function filterPostLifecycleWatchIds(
  db: DatabaseSync,
  ids: readonly string[],
  msgCreatedAtById: ReadonlyMap<string, number>,
  basis: ChatDreamBasis,
  boundary: TopicLifecycleBoundary,
): string[] {
  const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))]
  if (unique.length === 0) return []
  const missing = unique.filter((id) => !msgCreatedAtById.has(id))
  const fetched = new Map<string, number>()
  if (missing.length > 0) {
    const rows = db.prepare('SELECT id, created_at_ms FROM messages WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(missing)) as Array<{ id: string; created_at_ms: number }>
    for (const r of rows) fetched.set(String(r.id), Number(r.created_at_ms))
  }
  const out: string[] = []
  for (const id of unique) {
    if (boundary.endedSourceMsgIds.has(id)) continue
    if (boundary.resolvedBoundaryMs === undefined) {
      out.push(id)
      continue
    }
    const createdAtMs = msgCreatedAtById.get(id) ?? fetched.get(id)
    if (createdAtMs === undefined) continue
    if (createdAtMs > boundary.resolvedBoundaryMs) {
      out.push(id)
      continue
    }
    if (basis === 'explicit_tracking_request' && boundary.qualifyingSameBatchBoundaryMsgIds.has(id)) {
      out.push(id)
    }
  }
  return out
}

/** Persists a `chat_interest_candidates` row after a Fast watch upsert/merge, respecting pre-write ownership & lifecycle boundaries. */
export function resolveFastWatchCandidateUpdate(
  db: DatabaseSync,
  params: {
    existing: CandidateDbRow | undefined; normTopicKey: string; candidateId: string
    plan: ResolvedChatWatchPlan; freshWatchIds: readonly string[]; freshEpisodeKeys: readonly string[]
    freshFirstAtMs: number; freshLastAtMs: number; outcome: { watchId: string; created: boolean }
    preWriteOwnedWatchId: string | undefined; boundary: TopicLifecycleBoundary; basis: ChatDreamBasis
    forgetRevision: number; now: number; chatCandidateTtlMs: number; semanticTimeZone?: string
  },
): { inserted: boolean; updatedCandidateId: string } {
  const { existing, normTopicKey, candidateId, plan, freshWatchIds, freshEpisodeKeys, freshFirstAtMs, freshLastAtMs, outcome } = params
  if (!existing) {
    db.prepare(`
      INSERT INTO chat_interest_candidates (
        id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
        evidence_message_ids_json, episode_keys_json, first_evidence_at_ms, last_evidence_at_ms,
        expires_at_ms, guard_checked_forget_revision, status, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'promoted_watch', ?)
    `).run(
      candidateId, normTopicKey, plan.title, plan.userContextAnchor, plan.entityKind, plan.entityId,
      plan.publicSearchQuery ?? null, JSON.stringify([...new Set(freshWatchIds)]), JSON.stringify([...new Set(freshEpisodeKeys)]),
      freshFirstAtMs, freshLastAtMs, freshLastAtMs + params.chatCandidateTtlMs, params.forgetRevision, params.now,
    )
    return { inserted: true, updatedCandidateId: candidateId }
  }

  const carryExisting = existing.status === 'active'
    || (existing.status === 'promoted_memory' && Number(existing.expires_at_ms) > params.now)
    || (existing.status === 'promoted_watch' && !outcome.created && params.preWriteOwnedWatchId === outcome.watchId
      && Number(existing.expires_at_ms) > params.now)

  let filteredPriorIds: string[] = []
  let filteredPriorEps: string[] = []
  let priorFirstAt: number | undefined
  let priorLastAt: number | undefined
  if (carryExisting) {
    const rawPriorIds = parseStringArray(existing.evidence_message_ids_json)
    filteredPriorIds = filterPostLifecycleWatchIds(db, rawPriorIds, new Map(), params.basis, params.boundary)
    if (filteredPriorIds.length === rawPriorIds.length && rawPriorIds.length > 0) {
      filteredPriorEps = parseStringArray(existing.episode_keys_json)
      priorFirstAt = Number(existing.first_evidence_at_ms)
      priorLastAt = Number(existing.last_evidence_at_ms)
    } else if (filteredPriorIds.length > 0) {
      const epMap = resolveEvidenceEpisodeMap(db, filteredPriorIds, new Map(), [], new Map(), params.semanticTimeZone)
      filteredPriorEps = [...new Set([...epMap.values()])]
      const tsRows = db.prepare('SELECT created_at_ms FROM messages WHERE id IN (SELECT value FROM json_each(?))')
        .all(JSON.stringify(filteredPriorIds)) as Array<{ created_at_ms: number }>
      if (tsRows.length > 0) {
        priorFirstAt = Math.min(...tsRows.map((r) => Number(r.created_at_ms)))
        priorLastAt = Math.max(...tsRows.map((r) => Number(r.created_at_ms)))
      }
    }
  }

  const mergedIds = [...new Set([...filteredPriorIds, ...freshWatchIds])]
  const mergedEps = [...new Set([...filteredPriorEps, ...freshEpisodeKeys])]
  const firstAt = priorFirstAt !== undefined ? Math.min(priorFirstAt, freshFirstAtMs) : freshFirstAtMs
  const lastAt = priorLastAt !== undefined ? Math.max(priorLastAt, freshLastAtMs) : freshLastAtMs
  const guardCheckedRev = Math.min(Number(existing.guard_checked_forget_revision), params.forgetRevision)
  const resetAliasesSql = !carryExisting && chatDreamIdentitySchemaAvailable(db)
    ? "merged_topic_hashes_json = '[]',"
    : ''
  db.prepare(`
    UPDATE chat_interest_candidates
    SET title = ?, anchor = ?, entity_kind = ?, entity_id = ?, public_search_query = ?,
        evidence_message_ids_json = ?, episode_keys_json = ?,
        ${resetAliasesSql}
        first_evidence_at_ms = ?, last_evidence_at_ms = ?, expires_at_ms = ?,
        guard_checked_forget_revision = ?, status = 'promoted_watch', updated_at_ms = ?
    WHERE id = ?
  `).run(
    plan.title, plan.userContextAnchor, plan.entityKind, plan.entityId, plan.publicSearchQuery ?? null,
    JSON.stringify(mergedIds), JSON.stringify(mergedEps), firstAt, lastAt,
    lastAt + params.chatCandidateTtlMs, guardCheckedRev, params.now, existing.id,
  )
  return { inserted: false, updatedCandidateId: existing.id }
}
