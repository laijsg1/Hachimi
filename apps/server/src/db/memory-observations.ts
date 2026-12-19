import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { MemoryCategory } from '@hachimi/protocol'
import { memoryBucket } from '../memory-format.ts'
import type { MemoryBucket } from '../memory-format.ts'
import {
  isEffectiveRedactedGuardText,
  recordObservationsCorroborated,
  recordObservationsPromoted,
  recordObservationsProposed,
  recordTelemetryDrop,
} from '../memory-pipeline-telemetry.ts'
import type { AttemptTelemetryBuffer, MemoryPipelineDropReason } from '../memory-pipeline-telemetry.ts'
import { computeSessionEpisodeKeys, parseStringArray } from './chat-dream-corpus.ts'
import { isMessageForgottenOrSuppressedSql } from './context-suppression.ts'
import {
  activeGuardsForDigest,
  buildForgottenGuardText,
  collectForgetChainContents,
  forgetMemoryChain,
  hasLegacyForgottenDigest,
  latestForgetRevision,
  memoryContentDigest,
  redactMemoryBase,
} from './memory-forget-chain.ts'
import { memoryObservationsSchemaAvailable } from './migration-memory-observations.ts'
import { readState } from './runtime-state.ts'

export const memoryObservationTtlMs = 30 * 86_400_000
export const maxActiveMemoryObservations = 32
export const maxChatRadarObservations = 12
export const maxMemoryReviewDreamObservations = 20
export const maxVisibleObservationsForNeon = 16
export const maxVisibleObservationsForGate = 8
export const maxGateObservationsBytes = 2048
export const deferredBudgetScopeMarker = 'deferred:budget_exceeded'

export function stripDeferredBudgetMarker(scopeNote: string | null | undefined): string | null {
  if (typeof scopeNote !== 'string') return null
  const trimmed = scopeNote.trim()
  if (!trimmed) return null
  if (trimmed === deferredBudgetScopeMarker) return null
  if (trimmed.startsWith(`${deferredBudgetScopeMarker} | `)) {
    return trimmed.slice(`${deferredBudgetScopeMarker} | `.length).trim() || null
  }
  if (trimmed.startsWith(deferredBudgetScopeMarker)) {
    return trimmed.slice(deferredBudgetScopeMarker.length).replace(/^\s*\|\s*/u, '').trim() || null
  }
  return trimmed
}

export function formatDeferredBudgetScopeNote(existingOrIncomingScope?: string | null): string {
  const meaningful = stripDeferredBudgetMarker(existingOrIncomingScope)
  return meaningful ? `${deferredBudgetScopeMarker} | ${meaningful}` : deferredBudgetScopeMarker
}

const lockedForgetRevKey = 'chat_radar_locked_forget_revision'

export type MemoryObservationOrigin = 'review' | 'dream' | 'chat_radar'
export type MemoryObservationKind = 'preference' | 'user_profile' | 'response_style' | 'ongoing_fact' | 'habit'
export type MemoryObservationStatus = 'provisional' | 'promoted' | 'expired' | 'forgotten'

export type MemoryObservationRecord = {
  id: string; origin: MemoryObservationOrigin; kind: MemoryObservationKind; bucket: MemoryBucket
  draftFact: string; scopeNote: string | null
  sourceMessageIds: string[]; sessionIds: string[]; episodeKeys: string[]; sessionId: string
  status: MemoryObservationStatus; promotedItemId: string | null
  guardCheckedForgetRevision: number; createdAtMs: number; updatedAtMs: number; expiresAtMs: number
}

export type ObservationPromoteDisposition = {
  operationId: string; op: 'add' | 'replace' | 'reinforce' | 'retire' | 'forget'
  status: 'applied' | 'reinforced' | 'duplicate' | 'stale_target' | 'budget_exceeded' | 'guard_blocked' | 'invalid_evidence'
  itemId?: string; resultingBucket?: MemoryBucket
  duplicateKind?: 'exact_content' | 'fact_key_conflict' | 'already_linked'
}

export type ObservationPromoteSnapshot = {
  observationId: string; expectedDraftFact: string; expectedScopeNote: string | null
  expectedUpdatedAtMs?: number; newSourceMessageIds: readonly string[]; rawNewSourceMessageIds?: readonly string[]
}

export type ObservationCommitOp =
  | { op: 'propose'; opId: string; origin: 'review' | 'dream'; kind: MemoryObservationKind; bucket: MemoryBucket
      draftFact: string; scopeNote: string | null; sourceMessageIds: string[]; rawSourceMessageIds: string[] }
  | { op: 'corroborate'; opId: string; observationId: string; draftFact?: string; scopeNote?: string | null
      sourceMessageIds: string[]; rawSourceMessageIds: string[]
      expectedSnapshot?: { draftFact: string; scopeNote: string | null; updatedAtMs?: number } }
  | { op: 'promote'; opId: string; observationId: string; memoryOperationId: string
      combinedSourceMessageIds: string[]; rawSourceMessageIds: string[] }

export type PendingObservationForSweep = {
  id: string; bucket: MemoryBucket; kind: MemoryObservationKind
  draftFact: string; scopeNote: string | null; guardCheckedForgetRevision: number
}

export type PendingRadarObservationInput = {
  kind: 'ongoing_fact'; bucket: 'memory'; draftFact: string; scopeNote: string | null
}

export type GuardIdentityMatcher = (candidate: string | null | undefined, guardTexts: readonly string[]) => boolean

type ObservationDbRow = {
  id: string; origin: string; kind: string; bucket: string; draft_fact: string; scope_note: string | null
  source_message_ids_json: string; session_ids_json: string; episode_keys_json: string; session_id: string
  status: string; promoted_item_id: string | null; guard_checked_forget_revision: number
  created_at_ms: number; updated_at_ms: number; expires_at_ms: number
}

type VerifiedHumanMessage = { id: string; sessionId: string; createdAtMs: number; episodeKey: string }
type SessionEpCache = Map<string, Map<string, { episodeKey: string; date: string }>>
type GuardCheckOpts = { sameBatchForgetDigests?: ReadonlySet<string>; sameBatchGuardTexts?: readonly string[]; matchesGuardIdentity?: GuardIdentityMatcher }

const normalizedFact = (text: string) => text.normalize('NFKC').trim()
const hasTable = (db: DatabaseSync, table: string) =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table))
const hasColumn = (db: DatabaseSync, table: string, column: string) =>
  hasTable(db, table) && Boolean(db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column))
const mergeOrderedUnique = (existing: readonly string[], incoming: readonly string[]) => [...new Set([...existing, ...incoming])]

/** Maps an observation kind to its target memory bucket (`ongoing_fact` -> `memory`, all others -> `user`). */
export function observationBucketForKind(kind: MemoryObservationKind): MemoryBucket {
  return kind === 'ongoing_fact' ? 'memory' : 'user'
}

/** Reads the locked forget revision watermark from `kv_state` (0 when unset). */
export function readLockedForgetRevisionFromKv(db: DatabaseSync): number {
  return Number(readState(db, lockedForgetRevKey) ?? 0)
}

function rowToObservationRecord(row: ObservationDbRow): MemoryObservationRecord {
  return {
    id: String(row.id), origin: String(row.origin) as MemoryObservationOrigin,
    kind: String(row.kind) as MemoryObservationKind, bucket: String(row.bucket) as MemoryBucket,
    draftFact: String(row.draft_fact), scopeNote: typeof row.scope_note === 'string' ? row.scope_note : null,
    sourceMessageIds: parseStringArray(row.source_message_ids_json), sessionIds: parseStringArray(row.session_ids_json),
    episodeKeys: parseStringArray(row.episode_keys_json), sessionId: String(row.session_id),
    status: String(row.status) as MemoryObservationStatus,
    promotedItemId: typeof row.promoted_item_id === 'string' ? row.promoted_item_id : null,
    guardCheckedForgetRevision: Number(row.guard_checked_forget_revision),
    createdAtMs: Number(row.created_at_ms), updatedAtMs: Number(row.updated_at_ms), expiresAtMs: Number(row.expires_at_ms),
  }
}

function clearCandidateLinksForObservationIds(db: DatabaseSync, ids: readonly string[]): void {
  if (!ids.length || !hasColumn(db, 'chat_interest_candidates', 'linked_observation_id')) return
  db.prepare(`UPDATE chat_interest_candidates SET linked_observation_id = NULL
    WHERE linked_observation_id IN (SELECT value FROM json_each(?))`).run(JSON.stringify(ids))
}

function collectTaintedOrMissingSourceIds(
  db: DatabaseSync,
  messageIds: readonly string[],
  sameBatchForgottenMessageIds?: ReadonlySet<string>,
): Set<string> {
  const unique = [...new Set(messageIds.map((id) => id.trim()).filter(Boolean))]
  const tainted = new Set<string>(unique.filter((id) => sameBatchForgottenMessageIds?.has(id)))
  if (!unique.length) return tainted
  const json = JSON.stringify(unique)
  const predicate = isMessageForgottenOrSuppressedSql(db, 'je.value')
  if (predicate === '1 = 1') return new Set(unique)
  const addRows = (sql: string) => {
    for (const r of db.prepare(sql).all(json) as Array<{ id: string }>) tainted.add(String(r.id))
  }
  addRows(`SELECT DISTINCT je.value AS id FROM json_each(?) AS je WHERE ${predicate}`)
  if (hasColumn(db, 'watch_items', 'forgotten_at_ms')) {
    addRows(`SELECT DISTINCT je.value AS id FROM json_each(?) AS je JOIN watch_items w
      ON w.forgotten_at_ms IS NOT NULL AND w.source_object_id IN (je.value, 'chat_msg:' || je.value, 'msg:' || je.value, 'message:' || je.value)`)
    if (hasTable(db, 'watch_sources')) {
      addRows(`SELECT DISTINCT je.value AS id FROM json_each(?) AS je
        JOIN watch_sources ws ON ws.source_object_id IN (je.value, 'chat_msg:' || je.value, 'msg:' || je.value, 'message:' || je.value)
        JOIN watch_items w ON w.id = ws.watch_id AND w.forgotten_at_ms IS NOT NULL`)
    }
  }
  const existing = new Set((db.prepare("SELECT id FROM messages WHERE role = 'user' AND id IN (SELECT value FROM json_each(?))")
    .all(json) as Array<{ id: string }>).map((r) => String(r.id)))
  for (const id of unique) if (!existing.has(id)) tainted.add(id)
  return tainted
}

/** Returns true if any message ID is forgotten, suppressed, missing, or tied to a forgotten watch. */
export function hasContaminatedObservationSource(
  db: DatabaseSync,
  messageIds: readonly string[],
  sameBatchForgottenMessageIds?: ReadonlySet<string>,
): boolean {
  const unique = [...new Set(messageIds.map((id) => id.trim()).filter(Boolean))]
  return unique.length > 0 && collectTaintedOrMissingSourceIds(db, unique, sameBatchForgottenMessageIds).size > 0
}

function collectGuardDigestsAndTexts(
  texts: ReadonlyArray<string | null | undefined>,
  redact: ((text: string) => string) | undefined,
  skipTextGuard = false,
): { digests: string[]; guardTexts: string[] } {
  const digests = new Set<string>()
  const guardTexts = new Set<string>()
  for (const raw of texts) {
    if (!raw || !raw.trim() || raw === '[forgotten]') continue
    digests.add(memoryContentDigest(raw))
    const base = redactMemoryBase(raw, redact)
    if (base && base !== '[forgotten]') digests.add(memoryContentDigest(base))
    if (!skipTextGuard) {
      const guard = buildForgottenGuardText(raw, redact)
      if (guard) {
        digests.add(memoryContentDigest(guard))
        guardTexts.add(guard)
      }
    }
  }
  return { digests: [...digests], guardTexts: [...guardTexts] }
}

function textHitsForgetGuard(
  db: DatabaseSync,
  texts: ReadonlyArray<string | null | undefined>,
  redact: (text: string) => string,
  options?: GuardCheckOpts,
): boolean {
  const nonEmpty = texts.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
  if (!nonEmpty.length) return false
  const candidates = new Set<string>()
  for (const raw of nonEmpty) {
    candidates.add(raw)
    const red = redact(raw).trim()
    if (red) candidates.add(red)
    const guard = buildForgottenGuardText(raw, redact)
    if (guard) candidates.add(guard)
  }
  for (const c of candidates) {
    const digest = memoryContentDigest(c)
    if (activeGuardsForDigest(db, digest).length > 0 || hasLegacyForgottenDigest(db, digest) || options?.sameBatchForgetDigests?.has(digest)) {
      return true
    }
  }
  return Boolean(options?.sameBatchGuardTexts?.length && options.matchesGuardIdentity
    && [...candidates].some((c) => options.matchesGuardIdentity!(c, options.sameBatchGuardTexts!)))
}

function resolveVerifiedHumanMessages(
  db: DatabaseSync,
  messageIds: readonly string[],
  sessionCache: SessionEpCache,
  semanticTimeZone?: string,
): { valid: boolean; messages: VerifiedHumanMessage[] } {
  const unique = [...new Set(messageIds.map((id) => id.trim()).filter(Boolean))]
  if (!unique.length) return { valid: false, messages: [] }
  const rows = db.prepare(`SELECT id, session_id, created_at_ms FROM messages
    WHERE role = 'user' AND id IN (SELECT value FROM json_each(?)) ORDER BY created_at_ms ASC, id ASC`).all(JSON.stringify(unique)) as Array<{
    id: string; session_id: string; created_at_ms: number
  }>
  if (rows.length !== unique.length) return { valid: false, messages: [] }
  const messages = rows.map((row) => {
    const id = String(row.id)
    const sessionId = String(row.session_id)
    let epMap = sessionCache.get(sessionId)
    if (!epMap) {
      epMap = computeSessionEpisodeKeys(db, sessionId, semanticTimeZone)
      sessionCache.set(sessionId, epMap)
    }
    return { id, sessionId, createdAtMs: Number(row.created_at_ms), episodeKey: epMap.get(id)?.episodeKey ?? `${sessionId}:unknown:0` }
  })
  return { valid: true, messages }
}

function validateCleanDraft(rawDraft: string, rawScope: string | null | undefined, redact: (t: string) => string) {
  const draft = redact(rawDraft).trim()
  const scope = rawScope != null ? redact(rawScope).trim() || null : null
  const valid = Boolean(draft && draft !== '[forgotten]' && Array.from(draft).length <= 500 && isEffectiveRedactedGuardText(draft))
  return { valid, draft, scope }
}

function insertObservationRow(
  db: DatabaseSync,
  p: {
    id: string; origin: MemoryObservationOrigin; kind: MemoryObservationKind; bucket: MemoryBucket
    draftFact: string; scopeNote: string | null; sourceIds: readonly string[]; sessionIds: readonly string[]
    episodeKeys: readonly string[]; sessionId: string; guardCheckedForgetRevision: number; now: number
  },
): void {
  db.prepare(`INSERT INTO memory_observations (
    id, origin, kind, bucket, draft_fact, scope_note, source_message_ids_json, session_ids_json, episode_keys_json,
    session_id, status, promoted_item_id, guard_checked_forget_revision, created_at_ms, updated_at_ms, expires_at_ms
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'provisional', NULL, ?, ?, ?, ?)`).run(
    p.id, p.origin, p.kind, p.bucket, p.draftFact, p.scopeNote,
    JSON.stringify(p.sourceIds), JSON.stringify(p.sessionIds), JSON.stringify(p.episodeKeys),
    p.sessionId, p.guardCheckedForgetRevision, p.now, p.now, p.now + memoryObservationTtlMs,
  )
}

function mergeIntoExistingObservation(
  db: DatabaseSync,
  existing: ObservationDbRow,
  p: {
    nextDraft: string; nextScope: string | null; incomingIds: readonly string[]; incomingSessions: readonly string[]
    incomingEpisodes: readonly string[]; snapshotForgetRevision: number; now: number
  },
): void {
  const mergedSources = mergeOrderedUnique(parseStringArray(existing.source_message_ids_json), p.incomingIds)
  const mergedSessions = mergeOrderedUnique(parseStringArray(existing.session_ids_json), p.incomingSessions)
  const mergedEpisodes = mergeOrderedUnique(parseStringArray(existing.episode_keys_json), p.incomingEpisodes)
  const nextCheckedRev = Math.min(Number(existing.guard_checked_forget_revision), p.snapshotForgetRevision)
  const nextExpiresAt = Math.max(Number(existing.expires_at_ms), p.now + memoryObservationTtlMs)
  db.prepare(`UPDATE memory_observations
    SET draft_fact = ?, scope_note = ?, source_message_ids_json = ?, session_ids_json = ?, episode_keys_json = ?,
        guard_checked_forget_revision = ?, updated_at_ms = ?, expires_at_ms = ?
    WHERE id = ? AND status = 'provisional'`).run(
    p.nextDraft, p.nextScope, JSON.stringify(mergedSources), JSON.stringify(mergedSessions),
    JSON.stringify(mergedEpisodes), nextCheckedRev, p.now, nextExpiresAt, existing.id,
  )
}

function tryPromoteOnDisposition(
  db: DatabaseSync,
  obs: { id: string; bucket: string; source_message_ids_json: string },
  disp: ObservationPromoteDisposition,
  extraSourceIds: readonly string[],
  now: number,
  sameBatchForgottenMessageIds?: ReadonlySet<string>,
  telemetry?: AttemptTelemetryBuffer,
): boolean {
  if (disp.resultingBucket !== String(obs.bucket) || typeof disp.itemId !== 'string' || disp.itemId.length === 0) {
    return false
  }
  let promotedItemId: string | undefined
  if (disp.status === 'applied' || disp.status === 'reinforced') {
    promotedItemId = disp.itemId
  } else if (disp.status === 'duplicate' && disp.duplicateKind === 'exact_content') {
    const combinedIds = mergeOrderedUnique(parseStringArray(obs.source_message_ids_json), extraSourceIds)
    const activeItem = db.prepare("SELECT id FROM memory_items WHERE id = ? AND status = 'active'").get(disp.itemId)
    if (activeItem && !hasContaminatedObservationSource(db, combinedIds, sameBatchForgottenMessageIds)) {
      if (combinedIds.length > 0) {
        db.prepare(`INSERT OR IGNORE INTO memory_item_sources(item_id, message_id)
          SELECT ?, m.id FROM messages m WHERE m.role = 'user' AND m.id IN (SELECT value FROM json_each(?))`)
          .run(disp.itemId, JSON.stringify(combinedIds))
      }
      promotedItemId = disp.itemId
    }
  }
  if (promotedItemId === undefined) return false
  clearCandidateLinksForObservationIds(db, [obs.id])
  db.prepare(`UPDATE memory_observations
    SET status = 'promoted', promoted_item_id = ?, draft_fact = '', scope_note = NULL,
        source_message_ids_json = '[]', session_ids_json = '[]', episode_keys_json = '[]', updated_at_ms = ?
    WHERE id = ? AND status = 'provisional'`).run(promotedItemId, now, obs.id)
  recordObservationsPromoted(telemetry, 1)
  return true
}

/** Terminally erases observations by ID without bumping `guard_checked_forget_revision`. */
export function eraseObservationsByIdsInTx(
  db: DatabaseSync,
  observationIds: readonly string[],
  now: number,
  status: 'forgotten' | 'expired' = 'forgotten',
): number {
  const unique = [...new Set(observationIds.map((id) => id.trim()).filter(Boolean))]
  if (!unique.length || !memoryObservationsSchemaAvailable(db)) return 0
  clearCandidateLinksForObservationIds(db, unique)
  const res = db.prepare(`UPDATE memory_observations
    SET status = ?, draft_fact = '', scope_note = NULL, source_message_ids_json = '[]',
        session_ids_json = '[]', episode_keys_json = '[]', promoted_item_id = NULL, updated_at_ms = ?
    WHERE id IN (SELECT value FROM json_each(?)) AND status <> ?`).run(status, now, JSON.stringify(unique), status)
  return Number(res.changes ?? 0)
}

/** Erases all provisional observations citing any of `messageIds`, without bumping `guard_checked_forget_revision`. */
export function eraseObservationsByMessageIdsInTx(db: DatabaseSync, messageIds: readonly string[], now: number): string[] {
  const unique = [...new Set(messageIds.map((id) => id.trim()).filter(Boolean))]
  if (!unique.length || !memoryObservationsSchemaAvailable(db)) return []
  const rows = db.prepare(`SELECT id FROM memory_observations WHERE status = 'provisional'
    AND EXISTS (SELECT 1 FROM json_each(source_message_ids_json) WHERE value IN (SELECT value FROM json_each(?)))`)
    .all(JSON.stringify(unique)) as Array<{ id: string }>
  const ids = rows.map((r) => String(r.id))
  if (ids.length > 0) eraseObservationsByIdsInTx(db, ids, now, 'forgotten')
  return ids
}

/** Expires all provisional observations past `expires_at_ms <= now` and clears candidate FK links. */
export function expireStaleMemoryObservations(db: DatabaseSync, now: number): number {
  if (!memoryObservationsSchemaAvailable(db)) return 0
  const rows = db.prepare("SELECT id FROM memory_observations WHERE status = 'provisional' AND expires_at_ms <= ?").all(now) as Array<{ id: string }>
  return rows.length ? eraseObservationsByIdsInTx(db, rows.map((r) => String(r.id)), now, 'expired') : 0
}

/** Evicts oldest provisional observations exceeding pool quota (12 for `chat_radar`, 20 for `review_dream`). */
export function evictExcessMemoryObservations(
  db: DatabaseSync,
  pool: 'chat_radar' | 'review_dream',
  now: number,
  forgetRevision: number,
  protectedIds?: ReadonlySet<string>,
): number {
  if (!memoryObservationsSchemaAvailable(db)) return 0
  const limit = pool === 'chat_radar' ? maxChatRadarObservations : maxMemoryReviewDreamObservations
  const originFilter = pool === 'chat_radar' ? "origin = 'chat_radar'" : "origin IN ('review', 'dream')"
  const hasProtected = Boolean(protectedIds && protectedIds.size > 0)
  const protectedExpr = hasProtected ? 'CASE WHEN id IN (SELECT value FROM json_each(?)) THEN 1 ELSE 0 END ASC,' : ''
  const queryParams: Array<string | number> = hasProtected ? [forgetRevision, JSON.stringify([...protectedIds!])] : [forgetRevision]
  const rows = db.prepare(`SELECT id FROM memory_observations WHERE status = 'provisional' AND ${originFilter}
    ORDER BY CASE WHEN guard_checked_forget_revision < ? THEN 0 ELSE 1 END ASC, ${protectedExpr} updated_at_ms ASC, created_at_ms ASC, id ASC`)
    .all(...queryParams) as Array<{ id: string }>
  return rows.length > limit ? eraseObservationsByIdsInTx(db, rows.slice(0, rows.length - limit).map((r) => String(r.id)), now, 'expired') : 0
}

/** Lists visible provisional observations certified up to the current forget/lock revisions, excluding tainted sources. */
export function listVisibleMemoryObservations(db: DatabaseSync, now: number, options?: { limit?: number; preferSessionId?: string }): MemoryObservationRecord[] {
  if (!memoryObservationsSchemaAvailable(db)) return []
  const limit = Math.max(1, Math.floor(options?.limit ?? maxVisibleObservationsForNeon))
  const requiredRev = Math.max(latestForgetRevision(db), readLockedForgetRevisionFromKv(db))
  const preferSessionId = options?.preferSessionId
  const orderSql = preferSessionId ? 'CASE WHEN session_id = ? THEN 0 ELSE 1 END ASC, updated_at_ms DESC, id ASC' : 'updated_at_ms DESC, id ASC'
  const queryParams: Array<string | number> = [now, requiredRev, ...(preferSessionId ? [preferSessionId] : []), limit * 3]
  const rows = db.prepare(`SELECT * FROM memory_observations
    WHERE status = 'provisional' AND expires_at_ms > ? AND guard_checked_forget_revision >= ?
    ORDER BY ${orderSql} LIMIT ?`).all(...queryParams) as ObservationDbRow[]
  if (!rows.length) return []

  const allMsgIds = new Set<string>()
  const records = rows.map(rowToObservationRecord)
  for (const rec of records) for (const id of rec.sourceMessageIds) allMsgIds.add(id)
  const tainted = collectTaintedOrMissingSourceIds(db, [...allMsgIds])
  const visible: MemoryObservationRecord[] = []
  for (const rec of records) {
    if (visible.length >= limit) break
    if (rec.sourceMessageIds.length > 0 && !rec.sourceMessageIds.some((id) => tainted.has(id))) visible.push(rec)
  }
  return visible
}

/** Alias for `listVisibleMemoryObservations(db, now, { limit })`. */
export function listVisibleProvisionalObservations(db: DatabaseSync, now: number, limit = maxVisibleObservationsForNeon, preferSessionId?: string): MemoryObservationRecord[] {
  return listVisibleMemoryObservations(db, now, { limit, preferSessionId })
}

/** Lists compact `{ kind, draftFact }` observations for Gate dynamic suffix within strict count & UTF-8 byte bounds. */
export function listCompactGateObservations(
  db: DatabaseSync,
  sessionId: string,
  now: number,
  options?: { maxCount?: number; maxSerializedBytes?: number; redact?: (text: string) => string },
): Array<{ kind: MemoryObservationKind; draftFact: string }> {
  const maxCount = Math.max(1, Math.floor(options?.maxCount ?? maxVisibleObservationsForGate))
  const maxBytes = Math.max(1, Math.floor(options?.maxSerializedBytes ?? maxGateObservationsBytes))
  const redact = options?.redact ?? ((s: string) => s)
  const out: Array<{ kind: MemoryObservationKind; draftFact: string }> = []
  for (const obs of listVisibleMemoryObservations(db, now, { limit: maxCount * 2, preferSessionId: sessionId })) {
    if (out.length >= maxCount) break
    const clean = redact(obs.draftFact).trim()
    if (!clean || !isEffectiveRedactedGuardText(clean)) continue
    const nextItem = { kind: obs.kind, draftFact: clean }
    if (Buffer.byteLength(JSON.stringify([...out, nextItem])) > maxBytes) break
    out.push(nextItem)
  }
  return out
}

/** Lists read-only provisional observations for Chat Dream Radar ordered by global recency. */
export function listReadOnlyObservationsForRadar(db: DatabaseSync, now: number, limit = maxVisibleObservationsForNeon): MemoryObservationRecord[] {
  return listVisibleMemoryObservations(db, now, { limit })
}

function collectChainIdsLocal(db: DatabaseSync, rootItemId: string): string[] {
  return (db.prepare(`WITH RECURSIVE successors(id, next) AS (
      SELECT id, superseded_by_id FROM memory_items WHERE id = ?
      UNION SELECT m.id, m.superseded_by_id FROM memory_items m JOIN successors s ON m.id = s.next
    ), head(id) AS (SELECT id FROM successors WHERE next IS NULL),
    family(id) AS (SELECT id FROM head UNION SELECT m.id FROM memory_items m JOIN family f ON m.superseded_by_id = f.id)
    SELECT id FROM family`).all(rootItemId) as Array<{ id: string }>).map((r) => String(r.id))
}

function collectSourceIdsForItemsLocal(db: DatabaseSync, itemIds: readonly string[]): string[] {
  if (!itemIds.length) return []
  const json = JSON.stringify([...new Set(itemIds)])
  return (db.prepare(`SELECT DISTINCT message_id AS id FROM memory_item_sources WHERE item_id IN (SELECT value FROM json_each(?))
    UNION SELECT DISTINCT source_user_message_id AS id FROM memory_items
    WHERE id IN (SELECT value FROM json_each(?)) AND source_user_message_id IS NOT NULL`).all(json, json) as Array<{ id: string }>)
    .map((r) => String(r.id)).filter(Boolean)
}

function recordForgetEventLocal(
  db: DatabaseSync,
  revision: number,
  itemId: string,
  bucket: MemoryBucket,
  author: { kind: 'router' | 'thread' | 'reviewer' | 'dream' | 'user_ui' | 'migration'; sessionId?: string; scope?: string },
  now: number,
  minRevision: number | null,
): void {
  db.prepare(`INSERT INTO memory_events(revision, op, item_id, successor_id, bucket, author_kind, author_scope,
    author_delivery_id, author_turn_id, tool_call_id, min_created_revision, session_id, created_at_ms)
    VALUES (?, 'forget', ?, NULL, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)`)
    .run(revision, itemId, bucket, author.kind, author.scope ?? null, minRevision, author.sessionId ?? null, now)
}

/** Explicitly forgets a provisional or promoted observation in-transaction, creating tombstone + guards without raising terminal revision. */
export function forgetMemoryObservationInTx(
  db: DatabaseSync,
  params: {
    observationId: string; revision: number; now: number
    author: { kind: 'router' | 'thread' | 'reviewer' | 'dream' | 'user_ui' | 'migration'; sessionId?: string; scope?: string }
    redact?: (text: string) => string; skipTextGuard?: boolean
  },
): { forgotten: boolean; forgottenItemIds: string[]; forgottenMessageIds: string[]; digests: string[]; guardTexts: string[] } {
  const empty = { forgotten: false, forgottenItemIds: [] as string[], forgottenMessageIds: [] as string[], digests: [] as string[], guardTexts: [] as string[] }
  if (!memoryObservationsSchemaAvailable(db)) return empty
  const row = db.prepare('SELECT * FROM memory_observations WHERE id = ?').get(params.observationId) as ObservationDbRow | undefined
  if (!row || row.status === 'forgotten' || row.status === 'expired') return empty

  if (row.status === 'promoted') {
    const promotedId = typeof row.promoted_item_id === 'string' ? row.promoted_item_id : null
    if (!promotedId) {
      eraseObservationsByIdsInTx(db, [params.observationId], params.now, 'forgotten')
      return empty
    }
    const itemIds = collectChainIdsLocal(db, promotedId)
    const chainContents = collectForgetChainContents(db, promotedId)
    const forgottenMessageIds = collectSourceIdsForItemsLocal(db, itemIds)
    const { digests, guardTexts } = collectGuardDigestsAndTexts(chainContents.map((c) => c.content), params.redact, Boolean(params.skipTextGuard))
    const forgotten = forgetMemoryChain(db, promotedId, params.revision, params.now, undefined, params.redact, { skipTextGuard: params.skipTextGuard })
    if (forgotten) recordForgetEventLocal(db, params.revision, forgotten.headId, forgotten.bucket, params.author, params.now, forgotten.minRevision)
    eraseObservationsByIdsInTx(db, [params.observationId], params.now, 'forgotten')
    return { forgotten: Boolean(forgotten), forgottenItemIds: forgotten ? itemIds : [], forgottenMessageIds, digests, guardTexts }
  }

  if (!Number.isSafeInteger(params.revision) || params.revision < 2) throw new Error('observation_forget_revision_too_low')
  const draftFact = String(row.draft_fact)
  const scopeNote = typeof row.scope_note === 'string' ? row.scope_note : null
  const bucket = String(row.bucket) as MemoryBucket
  const kind = String(row.kind) as MemoryObservationKind
  const sourceIds = parseStringArray(row.source_message_ids_json)
  const category: MemoryCategory = kind === 'habit' ? 'preference' : kind

  const tombstoneId = randomUUID()
  const createdRevision = Math.max(0, params.revision - 1)
  const validSingleSource = sourceIds.length === 1
    ? (db.prepare('SELECT id FROM messages WHERE id = ?').get(sourceIds[0]!) as { id?: string } | undefined)?.id ?? null
    : null
  const tombstoneContent = draftFact && draftFact !== '[forgotten]' ? draftFact : 'forgotten observation'

  db.prepare(`INSERT INTO memory_items (id, handle, category, fact_key, content, status, source_user_message_id,
    created_revision, retired_revision, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?, ?, 'forgotten', ?, ?, ?, ?, ?)`)
    .run(tombstoneId, category, `forgotten_obs:${params.observationId}`, tombstoneContent, validSingleSource, createdRevision, params.revision, params.now, params.now)
  if (sourceIds.length > 0) {
    db.prepare(`INSERT OR IGNORE INTO memory_item_sources(item_id, message_id)
      SELECT ?, m.id FROM messages m WHERE m.id IN (SELECT value FROM json_each(?))`).run(tombstoneId, JSON.stringify(sourceIds))
  }

  const meaningfulScope = stripDeferredBudgetMarker(scopeNote)
  const extraGuardTexts = meaningfulScope ? [meaningfulScope] : []
  const forgotten = forgetMemoryChain(db, tombstoneId, params.revision, params.now, undefined, params.redact, {
    skipTextGuard: params.skipTextGuard, extraGuardTexts,
  })
  recordForgetEventLocal(db, params.revision, forgotten?.headId ?? tombstoneId, forgotten?.bucket ?? bucket, params.author, params.now, null)
  const { digests, guardTexts } = collectGuardDigestsAndTexts([draftFact, ...extraGuardTexts], params.redact, Boolean(params.skipTextGuard))
  eraseObservationsByIdsInTx(db, [params.observationId], params.now, 'forgotten')
  return { forgotten: true, forgottenItemIds: [tombstoneId], forgottenMessageIds: sourceIds, digests, guardTexts }
}

/** Synchronously cascades forget events to observations matching forgotten items, messages, digests, or guard identities. */
export function cascadeForgetMemoryObservationsSync(
  db: DatabaseSync,
  params: {
    forgottenItemIds: readonly string[]; forgottenMessageIds: readonly string[]
    guardTexts: readonly string[]; now: number; matchesGuardIdentity?: GuardIdentityMatcher
  },
): string[] {
  if (!memoryObservationsSchemaAvailable(db)) return []
  const forgottenItemSet = new Set(params.forgottenItemIds)
  const forgottenMsgSet = new Set(params.forgottenMessageIds)
  const guardDigestSet = new Set(collectGuardDigestsAndTexts(params.guardTexts, undefined, false).digests)
  const rows = db.prepare("SELECT id, status, draft_fact, scope_note, source_message_ids_json, promoted_item_id FROM memory_observations WHERE status <> 'forgotten'")
    .all() as Array<{ id: string; status: string; draft_fact: string; scope_note: string | null; source_message_ids_json: string; promoted_item_id: string | null }>

  const toErase: string[] = []
  for (const row of rows) {
    const id = String(row.id)
    if (row.promoted_item_id && forgottenItemSet.has(String(row.promoted_item_id))) { toErase.push(id); continue }
    if (row.status !== 'provisional') continue
    if (parseStringArray(row.source_message_ids_json).some((msgId) => forgottenMsgSet.has(msgId))) { toErase.push(id); continue }
    const strippedScope = stripDeferredBudgetMarker(row.scope_note)
    const texts = [row.draft_fact, ...(strippedScope ? [strippedScope] : [])]
    const identityHit = params.guardTexts.length > 0 && Boolean(params.matchesGuardIdentity)
      && texts.some((t) => params.matchesGuardIdentity!(t, params.guardTexts))
    const digestHit = texts.some((t) => {
      const digest = memoryContentDigest(t)
      return activeGuardsForDigest(db, digest).length > 0 || hasLegacyForgottenDigest(db, digest) || guardDigestSet.has(digest)
    })
    if (identityHit || digestHit) toErase.push(id)
  }
  if (toErase.length > 0) eraseObservationsByIdsInTx(db, toErase, params.now, 'forgotten')
  return toErase
}

type PromotionCasEdit = { op: 'add' | 'replace' | 'reinforce' | 'retire' | 'forget'; bucket: MemoryBucket; category?: MemoryCategory }

/** In-tx pre-write CAS verifier for `applyMemoryEdits`'s `beforeNonForgetEdits` hook. */
export function verifyObservationPromotionsBeforeNonForgetEdits<TEdit extends PromotionCasEdit>(
  db: DatabaseSync,
  params: {
    nonForgetEdits: ReadonlyArray<{ edit: TEdit; origIndex: number; operationId: string }>
    promoteSnapshots: ReadonlyMap<string, ObservationPromoteSnapshot>; forgetFence: number
    sameBatchForgetDigests: ReadonlySet<string>; sameBatchForgottenMessageIds: ReadonlySet<string>
    sameBatchGuardTexts?: readonly string[]; matchesGuardIdentity?: GuardIdentityMatcher
    now: number; redact: (text: string) => string; semanticTimeZone?: string
  },
) {
  const cancelledOperationIds = new Set<string>()
  const cancelledObservationIds = new Set<string>()
  const cancelledReasons = new Map<string, { status: 'stale_target' | 'guard_blocked' | 'invalid_evidence'; dropReason: MemoryPipelineDropReason }>()
  const updatedEdits = new Map<string, TEdit & { sourceMessageIds: string[]; rawSourceMessageIds: string[]; trustedFullSources: true }>()
  if (!params.promoteSnapshots.size || !memoryObservationsSchemaAvailable(db)) {
    return { cancelledOperationIds, cancelledObservationIds, cancelledReasons, updatedEdits }
  }

  const requiredRev = Math.max(params.forgetFence, readLockedForgetRevisionFromKv(db))
  const sessionCache: SessionEpCache = new Map()
  const selectObs = db.prepare('SELECT * FROM memory_observations WHERE id = ?')
  const cancel = (opId: string, obsId: string, status: 'stale_target' | 'guard_blocked' | 'invalid_evidence', dropReason: MemoryPipelineDropReason) => {
    cancelledOperationIds.add(opId)
    cancelledObservationIds.add(obsId)
    cancelledReasons.set(opId, { status, dropReason })
  }

  for (const { edit, operationId } of params.nonForgetEdits) {
    const snap = params.promoteSnapshots.get(operationId)
    if (!snap) continue
    if (edit.op !== 'add' && edit.op !== 'replace' && edit.op !== 'reinforce') {
      cancel(operationId, snap.observationId, 'stale_target', 'memory_write_invalid_or_stale_target'); continue
    }
    const row = selectObs.get(snap.observationId) as ObservationDbRow | undefined
    const obsScope = row && typeof row.scope_note === 'string' ? row.scope_note : null
    if (!row || row.status !== 'provisional' || Number(row.expires_at_ms) <= params.now
      || Number(row.guard_checked_forget_revision) < requiredRev
      || String(row.draft_fact) !== snap.expectedDraftFact || obsScope !== snap.expectedScopeNote
      || (snap.expectedUpdatedAtMs !== undefined && Number(row.updated_at_ms) !== snap.expectedUpdatedAtMs)) {
      cancel(operationId, snap.observationId, 'stale_target', 'memory_write_invalid_or_stale_target'); continue
    }
    const obsBucket = String(row.bucket) as MemoryBucket
    const obsKind = String(row.kind) as MemoryObservationKind
    if (obsBucket !== edit.bucket || (edit.category && memoryBucket(edit.category) !== obsBucket)) {
      cancel(operationId, snap.observationId, 'invalid_evidence', 'memory_write_invalid_content_or_category'); continue
    }

    const oldSourceIds = parseStringArray(row.source_message_ids_json)
    const newSourceIds = [...new Set(snap.newSourceMessageIds.map((id) => id.trim()).filter(Boolean))]
    const rawNewIds = [...new Set([...(snap.rawNewSourceMessageIds ?? []), ...newSourceIds].map((id) => id.trim()).filter(Boolean))]
    if (hasContaminatedObservationSource(db, oldSourceIds, params.sameBatchForgottenMessageIds)
      || hasContaminatedObservationSource(db, rawNewIds, params.sameBatchForgottenMessageIds)
      || textHitsForgetGuard(db, [row.draft_fact, stripDeferredBudgetMarker(obsScope)], params.redact, params)) {
      cancel(operationId, snap.observationId, 'guard_blocked', 'memory_write_guard_blocked'); continue
    }

    const mergedIds = mergeOrderedUnique(oldSourceIds, newSourceIds)
    const verified = resolveVerifiedHumanMessages(db, mergedIds, sessionCache, params.semanticTimeZone)
    const distinctSessions = new Set(verified.messages.map((m) => m.sessionId))
    const existingSet = new Set(oldSourceIds)
    const newFreshCount = newSourceIds.filter((id) => !existingSet.has(id)).length
    if (!verified.valid || (obsKind === 'habit' && distinctSessions.size < 2) || (newFreshCount === 0 && distinctSessions.size < 2)) {
      cancel(operationId, snap.observationId, 'invalid_evidence', 'review_invalid_source_ids'); continue
    }

    updatedEdits.set(operationId, { ...edit, sourceMessageIds: mergedIds, rawSourceMessageIds: mergeOrderedUnique(mergedIds, rawNewIds), trustedFullSources: true })
  }
  return { cancelledOperationIds, cancelledObservationIds, cancelledReasons, updatedEdits }
}

type ObsCommitCtx = {
  db: DatabaseSync; sessionCache: SessionEpCache; snapshotForgetRevision: number; requiredExistingRev: number
  sameBatchForgottenMessageIds: ReadonlySet<string>; sameBatchForgetDigests: ReadonlySet<string>
  sameBatchGuardTexts?: readonly string[]; matchesGuardIdentity?: GuardIdentityMatcher
  now: number; redact: (text: string) => string; semanticTimeZone?: string; telemetry?: AttemptTelemetryBuffer
}

function applyProposeOp(
  ctx: ObsCommitCtx,
  op: Extract<ObservationCommitOp, { op: 'propose' }>,
): { status: 'proposed' | 'corroborated' | 'noop'; observationId?: string } {
  const { db } = ctx
  const clean = validateCleanDraft(op.draftFact, op.scopeNote, ctx.redact)
  if (!clean.valid || observationBucketForKind(op.kind) !== op.bucket) {
    recordTelemetryDrop(ctx.telemetry, 'memory_fact_empty_or_redacted'); return { status: 'noop' }
  }
  if (hasContaminatedObservationSource(db, op.rawSourceMessageIds, ctx.sameBatchForgottenMessageIds)
    || hasContaminatedObservationSource(db, op.sourceMessageIds, ctx.sameBatchForgottenMessageIds)
    || textHitsForgetGuard(db, [op.draftFact, clean.draft, stripDeferredBudgetMarker(op.scopeNote), stripDeferredBudgetMarker(clean.scope)], ctx.redact, ctx)) {
    recordTelemetryDrop(ctx.telemetry, 'memory_write_guard_blocked'); return { status: 'noop' }
  }
  const verified = resolveVerifiedHumanMessages(db, op.sourceMessageIds, ctx.sessionCache, ctx.semanticTimeZone)
  if (!verified.valid) { recordTelemetryDrop(ctx.telemetry, 'review_invalid_source_ids'); return { status: 'noop' } }
  const incomingIds = verified.messages.map((m) => m.id)
  const incomingSessions = [...new Set(verified.messages.map((m) => m.sessionId))]
  const incomingEpisodes = [...new Set(verified.messages.map((m) => m.episodeKey))]
  const targetNorm = normalizedFact(clean.draft)
  const existingCandidates = db.prepare(`SELECT * FROM memory_observations
    WHERE status = 'provisional' AND bucket = ? AND expires_at_ms > ? AND guard_checked_forget_revision >= ?
    ORDER BY updated_at_ms DESC, id ASC`).all(op.bucket, ctx.now, ctx.requiredExistingRev) as ObservationDbRow[]
  const existingMatch = existingCandidates.find((r) => normalizedFact(ctx.redact(String(r.draft_fact))) === targetNorm)

  if (existingMatch) {
    const existingSources = parseStringArray(existingMatch.source_message_ids_json)
    if (hasContaminatedObservationSource(db, existingSources, ctx.sameBatchForgottenMessageIds)
      || textHitsForgetGuard(db, [existingMatch.draft_fact, stripDeferredBudgetMarker(existingMatch.scope_note)], ctx.redact, ctx)) {
      recordTelemetryDrop(ctx.telemetry, 'memory_write_guard_blocked'); return { status: 'noop' }
    }
    const existingSet = new Set(existingSources)
    if (!incomingIds.some((id) => !existingSet.has(id))) return { status: 'noop' }
    const existingScope = typeof existingMatch.scope_note === 'string' ? existingMatch.scope_note : null
    const hasDeferred = Boolean(existingScope?.startsWith(deferredBudgetScopeMarker) || clean.scope?.startsWith(deferredBudgetScopeMarker))
    const meaningfulScope = stripDeferredBudgetMarker(existingScope) ?? stripDeferredBudgetMarker(clean.scope)
    const nextScope = hasDeferred ? formatDeferredBudgetScopeNote(meaningfulScope) : existingScope
    mergeIntoExistingObservation(db, existingMatch, {
      nextDraft: String(existingMatch.draft_fact),
      nextScope,
      incomingIds, incomingSessions, incomingEpisodes,
      snapshotForgetRevision: ctx.snapshotForgetRevision, now: ctx.now,
    })
    recordObservationsCorroborated(ctx.telemetry, 1)
    return { status: 'corroborated', observationId: String(existingMatch.id) }
  }

  const newId = randomUUID()
  insertObservationRow(db, {
    id: newId, origin: op.origin, kind: op.kind, bucket: op.bucket, draftFact: clean.draft, scopeNote: clean.scope,
    sourceIds: incomingIds, sessionIds: incomingSessions, episodeKeys: incomingEpisodes,
    sessionId: verified.messages[verified.messages.length - 1]!.sessionId,
    guardCheckedForgetRevision: ctx.snapshotForgetRevision, now: ctx.now,
  })
  recordObservationsProposed(ctx.telemetry, 1)
  return { status: 'proposed', observationId: newId }
}

function applyCorroborateOp(ctx: ObsCommitCtx, op: Extract<ObservationCommitOp, { op: 'corroborate' }>): boolean {
  const { db } = ctx
  const existing = db.prepare('SELECT * FROM memory_observations WHERE id = ?').get(op.observationId) as ObservationDbRow | undefined
  const existingScope = existing && typeof existing.scope_note === 'string' ? existing.scope_note : null
  if (!existing || existing.status !== 'provisional' || Number(existing.expires_at_ms) <= ctx.now
    || Number(existing.guard_checked_forget_revision) < ctx.requiredExistingRev
    || (op.expectedSnapshot && (String(existing.draft_fact) !== op.expectedSnapshot.draftFact
      || existingScope !== op.expectedSnapshot.scopeNote
      || (op.expectedSnapshot.updatedAtMs !== undefined && Number(existing.updated_at_ms) !== op.expectedSnapshot.updatedAtMs)))) {
    return false
  }
  const existingSources = parseStringArray(existing.source_message_ids_json)
  if (hasContaminatedObservationSource(db, existingSources, ctx.sameBatchForgottenMessageIds)
    || hasContaminatedObservationSource(db, op.rawSourceMessageIds, ctx.sameBatchForgottenMessageIds)
    || hasContaminatedObservationSource(db, op.sourceMessageIds, ctx.sameBatchForgottenMessageIds)) {
    recordTelemetryDrop(ctx.telemetry, 'memory_write_guard_blocked'); return false
  }
  const verified = resolveVerifiedHumanMessages(db, op.sourceMessageIds, ctx.sessionCache, ctx.semanticTimeZone)
  const existingSet = new Set(existingSources)
  const incomingIds = verified.messages.map((m) => m.id)
  if (!verified.valid || incomingIds.every((id) => existingSet.has(id))) {
    recordTelemetryDrop(ctx.telemetry, 'review_invalid_source_ids'); return false
  }
  const clean = validateCleanDraft(op.draftFact ?? String(existing.draft_fact), op.scopeNote === undefined ? existingScope : op.scopeNote, ctx.redact)
  if (!clean.valid) { recordTelemetryDrop(ctx.telemetry, 'memory_fact_empty_or_redacted'); return false }
  if (textHitsForgetGuard(db, [existing.draft_fact, stripDeferredBudgetMarker(existingScope), op.draftFact, clean.draft, stripDeferredBudgetMarker(op.scopeNote), stripDeferredBudgetMarker(clean.scope)], ctx.redact, ctx)) {
    recordTelemetryDrop(ctx.telemetry, 'memory_write_guard_blocked'); return false
  }
  mergeIntoExistingObservation(db, existing, {
    nextDraft: clean.draft, nextScope: clean.scope, incomingIds,
    incomingSessions: verified.messages.map((m) => m.sessionId),
    incomingEpisodes: verified.messages.map((m) => m.episodeKey),
    snapshotForgetRevision: ctx.snapshotForgetRevision, now: ctx.now,
  })
  recordObservationsCorroborated(ctx.telemetry, 1)
  return true
}

/** Applies validated `propose`, `corroborate`, and `promote` observation ops inside the caller's write tx. */
export function applyObservationCommitOps(
  db: DatabaseSync,
  params: {
    ops: readonly ObservationCommitOp[]; dispositions: readonly ObservationPromoteDisposition[]
    visibleObservationIds: ReadonlySet<string>; cancelledObservationIds?: ReadonlySet<string>
    snapshotForgetRevision: number; sameBatchForgottenMessageIds: ReadonlySet<string>
    sameBatchForgetDigests: ReadonlySet<string>; sameBatchGuardTexts?: readonly string[]
    matchesGuardIdentity?: GuardIdentityMatcher; now: number; redact: (text: string) => string
    semanticTimeZone?: string; telemetry?: AttemptTelemetryBuffer
  },
): { proposed: number; corroborated: number; promoted: number } {
  if (!memoryObservationsSchemaAvailable(db)) return { proposed: 0, corroborated: 0, promoted: 0 }
  expireStaleMemoryObservations(db, params.now)
  const lockedRev = readLockedForgetRevisionFromKv(db)
  const canCertifyAtSnapshot = params.snapshotForgetRevision >= lockedRev
  const dispByOpId = new Map(params.dispositions.map((d) => [d.operationId, d]))
  const ctx: ObsCommitCtx = {
    db, sessionCache: new Map(), snapshotForgetRevision: params.snapshotForgetRevision,
    requiredExistingRev: Math.max(params.snapshotForgetRevision, lockedRev),
    sameBatchForgottenMessageIds: params.sameBatchForgottenMessageIds, sameBatchForgetDigests: params.sameBatchForgetDigests,
    sameBatchGuardTexts: params.sameBatchGuardTexts, matchesGuardIdentity: params.matchesGuardIdentity,
    now: params.now, redact: params.redact, semanticTimeZone: params.semanticTimeZone, telemetry: params.telemetry,
  }
  let proposed = 0
  let corroborated = 0
  let promoted = 0
  const protectedIds = new Set<string>()

  // 1. Finalize all promotions FIRST so they free review_dream pool slots before propose/corroborate eviction.
  for (const op of params.ops) {
    if (op.op !== 'promote' || params.cancelledObservationIds?.has(op.observationId)) continue
    const obs = db.prepare('SELECT * FROM memory_observations WHERE id = ?').get(op.observationId) as ObservationDbRow | undefined
    const disp = dispByOpId.get(op.memoryOperationId)
    if (!obs || obs.status !== 'provisional' || Number(obs.expires_at_ms) <= params.now || !disp) continue
    if (tryPromoteOnDisposition(db, obs, disp, op.combinedSourceMessageIds, params.now, params.sameBatchForgottenMessageIds, params.telemetry)) {
      promoted++
    } else if (disp.status === 'guard_blocked') {
      const obsSources = parseStringArray(obs.source_message_ids_json)
      if (hasContaminatedObservationSource(db, obsSources, params.sameBatchForgottenMessageIds)
        || textHitsForgetGuard(db, [obs.draft_fact, stripDeferredBudgetMarker(obs.scope_note)], params.redact, ctx)) {
        eraseObservationsByIdsInTx(db, [op.observationId], params.now, 'forgotten')
      }
    }
  }

  // 2. Apply corroborate and propose ops, then run pool eviction once with batch-protected IDs.
  for (const op of params.ops) {
    if (op.op === 'corroborate') {
      if (!canCertifyAtSnapshot || !params.visibleObservationIds.has(op.observationId) || params.cancelledObservationIds?.has(op.observationId)) continue
      if (applyCorroborateOp(ctx, op)) {
        corroborated++
        protectedIds.add(op.observationId)
      }
    } else if (op.op === 'propose') {
      if (!canCertifyAtSnapshot) continue
      const res = applyProposeOp(ctx, op)
      if (res.observationId) protectedIds.add(res.observationId)
      if (res.status === 'proposed') proposed++
      else if (res.status === 'corroborated') corroborated++
    }
  }

  if (proposed > 0) {
    evictExcessMemoryObservations(db, 'review_dream', params.now, params.snapshotForgetRevision, protectedIds)
  }
  return { proposed, corroborated, promoted }
}

/** Alias for `applyObservationCommitOps`. */
export const applyObservationOpsInTx = applyObservationCommitOps

/** Creates or updates a Radar-linked `ongoing_fact` observation inside `commitChatRadarDream`'s transaction. */
export function upsertChatRadarLinkedObservation(
  db: DatabaseSync,
  params: {
    priorLinkedObservationId: string | null; pending: PendingRadarObservationInput
    evidenceMessageIds: readonly string[]; rawEvidenceMessageIds: readonly string[]; episodeKeys: readonly string[]
    forgetRevision: number; now: number; redact: (text: string) => string
    sameBatchForgottenMessageIds?: ReadonlySet<string>; sameBatchForgetDigests?: ReadonlySet<string>
    sameBatchGuardTexts?: readonly string[]; matchesGuardIdentity?: GuardIdentityMatcher
    deferEviction?: boolean; semanticTimeZone?: string; telemetry?: AttemptTelemetryBuffer
  },
): string | null {
  if (!memoryObservationsSchemaAvailable(db)) return params.priorLinkedObservationId
  const lockedRev = readLockedForgetRevisionFromKv(db)
  if (params.forgetRevision < lockedRev) return params.priorLinkedObservationId
  const clean = validateCleanDraft(params.pending.draftFact, params.pending.scopeNote, params.redact)
  if (!clean.valid || hasContaminatedObservationSource(db, params.rawEvidenceMessageIds, params.sameBatchForgottenMessageIds)
    || hasContaminatedObservationSource(db, params.evidenceMessageIds, params.sameBatchForgottenMessageIds)
    || textHitsForgetGuard(db, [params.pending.draftFact, clean.draft, stripDeferredBudgetMarker(params.pending.scopeNote), stripDeferredBudgetMarker(clean.scope)], params.redact, params)) {
    return params.priorLinkedObservationId
  }

  const verified = resolveVerifiedHumanMessages(db, params.evidenceMessageIds, new Map(), params.semanticTimeZone)
  if (!verified.valid) return params.priorLinkedObservationId
  const incomingIds = verified.messages.map((m) => m.id)
  const incomingSessions = [...new Set(verified.messages.map((m) => m.sessionId))]
  const incomingEpisodes = mergeOrderedUnique(params.episodeKeys, verified.messages.map((m) => m.episodeKey))
  const requiredRev = Math.max(params.forgetRevision, lockedRev)

  if (params.priorLinkedObservationId) {
    const existing = db.prepare('SELECT * FROM memory_observations WHERE id = ?').get(params.priorLinkedObservationId) as ObservationDbRow | undefined
    if (existing && existing.status === 'provisional' && existing.origin === 'chat_radar'
      && Number(existing.expires_at_ms) > params.now && Number(existing.guard_checked_forget_revision) >= requiredRev) {
      const existingSources = parseStringArray(existing.source_message_ids_json)
      if (!hasContaminatedObservationSource(db, existingSources, params.sameBatchForgottenMessageIds)
        && !textHitsForgetGuard(db, [existing.draft_fact, stripDeferredBudgetMarker(existing.scope_note)], params.redact, params)) {
        const existingSet = new Set(existingSources)
        const existingScope = typeof existing.scope_note === 'string' ? existing.scope_note : null
        const isDeferred = Boolean(clean.scope?.startsWith(deferredBudgetScopeMarker) || existingScope?.startsWith(deferredBudgetScopeMarker))
        const meaningfulScope = stripDeferredBudgetMarker(clean.scope) ?? stripDeferredBudgetMarker(existingScope)
        const nextScope = isDeferred ? formatDeferredBudgetScopeNote(meaningfulScope) : clean.scope
        mergeIntoExistingObservation(db, existing, {
          nextDraft: clean.draft, nextScope, incomingIds, incomingSessions, incomingEpisodes,
          snapshotForgetRevision: params.forgetRevision, now: params.now,
        })
        if (incomingIds.some((id) => !existingSet.has(id))) recordObservationsCorroborated(params.telemetry, 1)
        return String(existing.id)
      }
    }
  }

  const newId = randomUUID()
  insertObservationRow(db, {
    id: newId, origin: 'chat_radar', kind: 'ongoing_fact', bucket: 'memory', draftFact: clean.draft, scopeNote: clean.scope,
    sourceIds: incomingIds, sessionIds: incomingSessions, episodeKeys: incomingEpisodes,
    sessionId: verified.messages[verified.messages.length - 1]!.sessionId,
    guardCheckedForgetRevision: params.forgetRevision, now: params.now,
  })
  if (!params.deferEviction) {
    evictExcessMemoryObservations(db, 'chat_radar', params.now, params.forgetRevision)
  }
  recordObservationsProposed(params.telemetry, 1)
  return newId
}

/** Alias for `upsertChatRadarLinkedObservation`. */
export const upsertRadarObservationInTx = upsertChatRadarLinkedObservation

/** Marks a Radar candidate's linked observation as `'promoted'` and clears plaintext on successful memory promotion. */
export function resolveChatRadarLinkedObservationOnMemoryDisposition(
  db: DatabaseSync,
  params: {
    linkedObservationId: string | null; disposition: ObservationPromoteDisposition | undefined
    evidenceMessageIds: readonly string[]; now: number
    sameBatchForgottenMessageIds?: ReadonlySet<string>; telemetry?: AttemptTelemetryBuffer
  },
): string | null {
  const obsId = params.linkedObservationId
  if (!obsId || !memoryObservationsSchemaAvailable(db) || !params.disposition) return obsId
  const obs = db.prepare('SELECT id, status, bucket, source_message_ids_json FROM memory_observations WHERE id = ?')
    .get(obsId) as { id: string; status: string; bucket: string; source_message_ids_json: string } | undefined
  if (!obs || obs.status !== 'provisional') return null
  return tryPromoteOnDisposition(db, obs, params.disposition, params.evidenceMessageIds, params.now, params.sameBatchForgottenMessageIds, params.telemetry)
    ? null : obsId
}

/** Checks if any provisional observations require async forget-sweep certification in `[minCertifiableRev, forgetRev)`. */
export function hasPendingObservationForgetSweep(db: DatabaseSync, minCertifiableRev: number, forgetRev: number): boolean {
  if (!memoryObservationsSchemaAvailable(db) || forgetRev <= 0) return false
  return Boolean(db.prepare(`SELECT 1 FROM memory_observations
    WHERE status = 'provisional' AND guard_checked_forget_revision >= ? AND guard_checked_forget_revision < ? LIMIT 1`)
    .get(minCertifiableRev, forgetRev))
}

/** Reads provisional observations needing async forget-sweep verification under `forgetRev`. */
export function readPendingObservationsForForgetSweep(db: DatabaseSync, forgetRev: number): PendingObservationForSweep[] {
  if (!memoryObservationsSchemaAvailable(db) || forgetRev <= 0) return []
  return db.prepare(`SELECT id, bucket, kind, draft_fact, scope_note, guard_checked_forget_revision
    FROM memory_observations WHERE status = 'provisional' AND guard_checked_forget_revision < ? ORDER BY created_at_ms ASC, id ASC`)
    .all(forgetRev).map((row) => ({
      id: String(row.id), bucket: String(row.bucket) as MemoryBucket, kind: String(row.kind) as MemoryObservationKind,
      draftFact: String(row.draft_fact), scopeNote: typeof row.scope_note === 'string' ? row.scope_note : null,
      guardCheckedForgetRevision: Number(row.guard_checked_forget_revision),
    }))
}

/** Alias for `readPendingObservationsForForgetSweep`. */
export const listPendingObservationForgetSweep = readPendingObservationsForForgetSweep

/** Applies async forget-sweep erasure and lock-bounded revision certification for observations inside the sweep tx. */
export function applyObservationForgetSweepInTx(
  db: DatabaseSync,
  params: {
    expectedForgetRevision: number; lockedForgetRevision: number
    matchedObservationIds: readonly string[]; checkedObservationIds: readonly string[]
    suppressedExchangeMsgIds: ReadonlySet<string>; suppressedLinkedObservationIds?: readonly string[]; now: number
  },
): { erasedCount: number; certifiedCount: number } {
  if (!memoryObservationsSchemaAvailable(db)) return { erasedCount: 0, certifiedCount: 0 }
  const erasedSet = new Set<string>(params.matchedObservationIds)
  for (const obsId of params.suppressedLinkedObservationIds ?? []) if (obsId) erasedSet.add(obsId)

  let erasedCount = erasedSet.size > 0 ? eraseObservationsByIdsInTx(db, [...erasedSet], params.now, 'forgotten') : 0
  if (params.suppressedExchangeMsgIds.size > 0) {
    const byMsg = eraseObservationsByMessageIdsInTx(db, [...params.suppressedExchangeMsgIds], params.now)
    for (const id of byMsg) erasedSet.add(id)
    erasedCount += byMsg.length
  }

  let certifiedCount = 0
  if (params.expectedForgetRevision >= params.lockedForgetRevision) {
    const updateRev = db.prepare(`UPDATE memory_observations SET guard_checked_forget_revision = ?
      WHERE id = ? AND status = 'provisional' AND guard_checked_forget_revision >= ? AND guard_checked_forget_revision < ?`)
    for (const obsId of params.checkedObservationIds) {
      if (erasedSet.has(obsId)) continue
      certifiedCount += Number(updateRev.run(params.expectedForgetRevision, obsId, params.lockedForgetRevision, params.expectedForgetRevision).changes ?? 0)
    }
  }
  return { erasedCount, certifiedCount }
}
