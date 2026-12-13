import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { MessageV2, WatchItem } from '@hachimi/protocol'
import { watchItemSchema } from '@hachimi/protocol'
import { z } from 'zod'
import { recordAmbientAlertInTransaction } from './ambient-alerts.ts'
import type { AmbientAlertCandidate } from './ambient-alerts.ts'
import { currentAmbientGrant, getAmbientGrant } from './ambient.ts'
import type { AmbientGrant } from './ambient.ts'
import type { BackfillState } from './ambient-backfill.ts'
import { ingestLeaseGrant, releaseAmbientIngest } from './ambient-lease.ts'
import type { AmbientIngestLease } from './ambient-lease.ts'
import { limitBytes } from './context-text.ts'
import { settleContextEntry } from './context-archive.ts'
import { transaction } from './database.ts'
import { ambientV5SchemaAvailable } from './migration-ambient-v5.ts'
import { insertOutbox } from './outbox.ts'
import { insertMessage } from './sessions.ts'

export const watchInterval = 1_800_000
const watchLifetime = 30 * 86_400_000
const claimLifetime = 60_000
export const watchLimitPerGrant = 8
export const watchLimitTotal = 20
export const pendingWatchLimitPerGrant = 5

export function cleanWatchTitle(title: string) {
  return title.replace(/[\s\u3000]+/gu, ' ').trim()
}

const nonBlankTitleSql = "trim(replace(title, char(12288), ' ')) <> ''"
const nonBlankWTitleSql = "trim(replace(w.title, char(12288), ' ')) <> ''"

type Question = Pick<WatchItem, 'kind' | 'title' | 'entityKind' | 'entityId' | 'queryTemplate' | 'resolvedPublicQuery' | 'publicSearchQuery' | 'approvalStatus'>
  & { userContextAnchor: string }
export type AmbientObject = {
  id: string; version: string; summary: string; evidenceAt?: number | null; timeUnknown?: boolean; legacyObjectId?: string; question?: Question
  mergeIntoWatchId?: string; batchClusterKey?: string
  linkToWatchId?: string; linkReason?: string
}
export type AmbientPage = {
  cursor: string
  objects: AmbientObject[]
  alerts?: AmbientAlertCandidate[]
  radarBudgetExceeded?: boolean
}
type SeenNewsItem = { key: string; seenAtMs: number }
type Snapshot = { version: string; text: string; fingerprint?: string; seenItems?: SeenNewsItem[] }
const anchorSchema = z.union([z.string(), z.array(z.string()).transform((questions) => questions.join('\n'))])

function watchView(row: Record<string, unknown>) {
  return watchItemSchema.parse({
    id: row.id, sourceGrantId: row.source_grant_id, title: row.title, kind: row.kind, entityKind: row.entity_kind,
    entityId: row.entity_id, queryTemplate: row.query_template, resolvedPublicQuery: row.resolved_public_query,
    ...(typeof row.public_search_query === 'string' && { publicSearchQuery: row.public_search_query }),
    approvalStatus: row.approval_status, status: row.status, expiresAtMs: row.expires_at_ms,
    nextCheckAtMs: row.next_check_at_ms, lastCheckedAtMs: row.last_checked_at_ms,
  })
}

export function ambientWatches(db: DatabaseSync, now: number) {
  return db.prepare(`
    SELECT w.* FROM watch_items w JOIN ambient_source_grants g ON g.id = w.source_grant_id
      AND g.grant_generation = w.grant_generation WHERE w.status NOT IN ('resolved','dismissed') AND w.expires_at_ms > ?
      AND ${nonBlankWTitleSql}
    ORDER BY w.created_at_ms DESC, w.id
  `).all(now).map(watchView).filter((watch) => cleanWatchTitle(watch.title) !== '')
}

export function ambientCrossSourcePublicQueries(db: DatabaseSync, excludeGrantId: string, now: number) {
  return db.prepare(`
    SELECT w.id AS watch_id, w.entity_kind, w.entity_id, w.public_search_query
    FROM watch_items w JOIN ambient_source_grants g ON g.id = w.source_grant_id
      AND g.grant_generation = w.grant_generation
    WHERE w.source_grant_id <> ? AND g.enabled = 1 AND g.last_status NOT IN ('paused','revoked','stale')
      AND w.approval_status = 'approved' AND w.status IN ('watching','notified') AND w.expires_at_ms > ?
      AND w.public_search_query IS NOT NULL AND ${nonBlankWTitleSql}
    ORDER BY w.last_evidence_at_ms DESC, w.id
    LIMIT 24
  `).all(excludeGrantId, now).map((row) => ({
    watchId: String(row.watch_id),
    entityKind: String(row.entity_kind),
    entityId: String(row.entity_id),
    publicSearchQuery: String(row.public_search_query),
  }))
}

function writeSourceMapping(db: DatabaseSync, grant: AmbientGrant, object: Pick<AmbientObject, 'id' | 'version'>, watchId: string, now: number) {
  return db.prepare(`
    INSERT INTO watch_sources VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(source_grant_id, source_object_id, watch_id) DO UPDATE SET
      source_object_version = excluded.source_object_version, grant_generation = excluded.grant_generation, updated_at_ms = excluded.updated_at_ms
  `).run(grant.id, object.id, watchId, object.version, grant.grantGeneration, now)
}

type LinkedWatch = {
  id: string
  status: string
  source_object_id: string
  version: string
  user_context_anchor: string
  entity_kind: string
  entity_id: string
  public_search_query: string | null
  title: string
  expires_at_ms: number
}

function matchingWatches(db: DatabaseSync, grant: AmbientGrant, objectId: string) {
  return db.prepare(`
    SELECT w.id, w.status, w.source_object_id, s.source_object_version AS version, w.user_context_anchor,
      w.entity_kind, w.entity_id, w.public_search_query, w.title, w.expires_at_ms
    FROM watch_sources s
    JOIN watch_items w ON w.id = s.watch_id WHERE s.source_grant_id = ? AND s.source_object_id = ? AND s.grant_generation = ?
    ORDER BY w.created_at_ms ASC, w.id ASC
  `).all(grant.id, objectId, grant.grantGeneration) as LinkedWatch[]
}

export function ambientClusters(db: DatabaseSync, grant: AmbientGrant, now: number, limit = 64) {
  return db.prepare(`
    SELECT id, title, user_context_anchor, entity_kind, entity_id, public_search_query FROM watch_items WHERE source_grant_id = ? AND grant_generation = ?
      AND status IN ('watching','notified') AND expires_at_ms > ? AND ${nonBlankTitleSql} ORDER BY last_evidence_at_ms DESC, id LIMIT ?
  `).all(grant.id, grant.grantGeneration, now, Math.max(1, Math.min(limit, 128))).map((row) => ({
    id: String(row.id),
    title: String(row.title),
    anchor: anchorSchema.parse(JSON.parse(String(row.user_context_anchor))),
    entityKind: String(row.entity_kind),
    entityId: String(row.entity_id),
    ...(typeof row.public_search_query === 'string' && { publicSearchQuery: row.public_search_query }),
  }))
}

export function ambientObjectSeen(db: DatabaseSync, grant: AmbientGrant, id: string, version: string) {
  const known = matchingWatches(db, grant, id)
  if (known.length > 0) {
    return known.some((row) => row.version === version) || known.every((row) => row.status === 'dismissed')
  }
  return Boolean(db.prepare(`
    SELECT 1 FROM watch_items WHERE source_grant_id = ? AND source_object_id = ? AND grant_generation = ? AND status = 'dismissed' LIMIT 1
  `).get(grant.id, id, grant.grantGeneration))
}

function mergeWatch(db: DatabaseSync, grant: AmbientGrant, object: AmbientObject, now: number, id: string) {
  const target = db.prepare(`
    SELECT user_context_anchor FROM watch_items WHERE id = ? AND source_grant_id = ? AND grant_generation = ?
      AND status IN ('watching','notified') AND expires_at_ms > ?
  `).get(id, grant.id, grant.grantGeneration, now)
  if (!target || !object.question) return false
  const prior = anchorSchema.parse(JSON.parse(String(target.user_context_anchor)))
  const evidence = object.question.userContextAnchor
  const anchor = prior.includes(evidence) ? prior : evidence + '\n' + prior
  db.prepare('UPDATE watch_items SET user_context_anchor = ?, last_evidence_at_ms = ?, expires_at_ms = ?, updated_at_ms = ? WHERE id = ?')
    .run(JSON.stringify(limitBytes(anchor, 2048)), now, now + watchLifetime, now, id)
  writeSourceMapping(db, grant, object, id, now)
  return true
}

const insertWatchItem = `
    INSERT INTO watch_items (id, source_grant_id, source_object_id, source_object_version, grant_generation, kind, title,
      user_context_anchor, entity_kind, entity_id, query_template, resolved_public_query, public_search_query, approval_status, check_interval_ms,
      next_check_at_ms, status, expires_at_ms, created_at_ms, updated_at_ms, last_evidence_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'watching', ?, ?, ?, ?)
`

function spillSummaryPayload(object: AmbientObject) {
  if (object.timeUnknown || object.evidenceAt === null) {
    return JSON.stringify({ text: object.summary, evidenceAt: null, timeUnknown: true })
  }
  return object.evidenceAt === undefined ? object.summary : JSON.stringify({ text: object.summary, evidenceAt: object.evidenceAt })
}

function activeApprovedCounts(db: DatabaseSync, grantId: string, grantGeneration: number, now: number) {
  const grantApproved = Number(db.prepare(`
    SELECT count(*) AS count FROM watch_items
    WHERE source_grant_id = ? AND grant_generation = ? AND approval_status = 'approved'
      AND status IN ('watching','notified') AND expires_at_ms > ? AND ${nonBlankTitleSql}
  `).get(grantId, grantGeneration, now)?.count ?? 0)
  const totalApproved = Number(db.prepare(`
    SELECT count(*) AS count FROM watch_items w JOIN ambient_source_grants g ON g.id = w.source_grant_id
      AND g.grant_generation = w.grant_generation
    WHERE w.approval_status = 'approved' AND w.status IN ('watching','notified') AND w.expires_at_ms > ? AND ${nonBlankWTitleSql}
  `).get(now)?.count ?? 0)
  const grantPending = Number(db.prepare(`
    SELECT count(*) AS count FROM watch_items
    WHERE source_grant_id = ? AND grant_generation = ? AND approval_status = 'pending_approval'
      AND status IN ('watching','notified') AND expires_at_ms > ? AND ${nonBlankTitleSql}
  `).get(grantId, grantGeneration, now)?.count ?? 0)
  return { grantApproved, totalApproved, grantPending }
}

function pruneInactiveWatchLinks(db: DatabaseSync) {
  if (!ambientV5SchemaAvailable(db)) return
  db.prepare(`
    DELETE FROM watch_links
    WHERE from_watch_id IN (SELECT id FROM watch_items WHERE status IN ('resolved','dismissed'))
       OR to_watch_id IN (SELECT id FROM watch_items WHERE status IN ('resolved','dismissed'))
  `).run()
}

function dismissPendingOverflow(db: DatabaseSync, grantId: string, grantGeneration: number, now: number, maxPending: number) {
  const active = "status IN ('watching','notified') AND approval_status = 'pending_approval' AND expires_at_ms > ?"
  db.prepare(`
    UPDATE watch_items SET status = 'dismissed', title = '', user_context_anchor = '[]', public_snapshot_json = NULL,
      claim_token = NULL, claim_until_ms = NULL, updated_at_ms = ? WHERE id IN (
      SELECT id FROM watch_items WHERE ${active} AND source_grant_id = ? AND grant_generation = ?
        AND (claim_token IS NULL OR coalesce(claim_until_ms, 0) <= ?)
      ORDER BY last_evidence_at_ms, rowid LIMIT max(0, (SELECT count(*) FROM watch_items WHERE ${active} AND source_grant_id = ? AND grant_generation = ?) - ?)
    )
  `).run(now, now, grantId, grantGeneration, now, now, grantId, grantGeneration, maxPending)
  pruneInactiveWatchLinks(db)
}

type CrossSourceTarget = { id: string; grantId: string; grantGeneration: number }

function cleanLinkReason(reason: string | undefined, fallback: string) {
  const cleaned = (reason ?? '').replace(/[\r\n\t]+/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 240)
  return cleaned || fallback
}

function findCrossSourceWatchById(db: DatabaseSync, grantId: string, targetWatchId: string, now: number): CrossSourceTarget | undefined {
  const row = db.prepare(`
    SELECT w.id, w.source_grant_id, w.grant_generation
    FROM watch_items w JOIN ambient_source_grants g ON g.id = w.source_grant_id
      AND g.grant_generation = w.grant_generation
    WHERE w.id = ? AND w.source_grant_id <> ? AND g.enabled = 1 AND g.last_status NOT IN ('paused','revoked','stale')
      AND w.approval_status = 'approved' AND w.status IN ('watching','notified') AND w.expires_at_ms > ?
      AND ${nonBlankWTitleSql}
  `).get(targetWatchId, grantId, now)
  if (!row) return undefined
  return { id: String(row.id), grantId: String(row.source_grant_id), grantGeneration: Number(row.grant_generation) }
}

function findCrossSourceEntityTargets(db: DatabaseSync, grantId: string, question: Question, now: number): CrossSourceTarget[] {
  if (question.entityKind === 'discussion') return []
  return db.prepare(`
    SELECT w.id, w.source_grant_id, w.grant_generation
    FROM watch_items w JOIN ambient_source_grants g ON g.id = w.source_grant_id
      AND g.grant_generation = w.grant_generation
    WHERE w.source_grant_id <> ? AND g.enabled = 1 AND g.last_status NOT IN ('paused','revoked','stale')
      AND w.approval_status = 'approved' AND w.status IN ('watching','notified') AND w.expires_at_ms > ?
      AND w.entity_kind = ? AND w.entity_id = ? AND ${nonBlankWTitleSql}
    ORDER BY w.created_at_ms ASC, w.id ASC
    LIMIT 8
  `).all(grantId, now, question.entityKind, question.entityId).map((row) => ({
    id: String(row.id),
    grantId: String(row.source_grant_id),
    grantGeneration: Number(row.grant_generation),
  }))
}

function recordCrossSourceLinks(
  db: DatabaseSync,
  grant: AmbientGrant,
  watchId: string,
  question: Question,
  object: Pick<AmbientObject, 'linkToWatchId' | 'linkReason'>,
  now: number,
) {
  if (!ambientV5SchemaAvailable(db)) return
  const targets = new Map<string, { target: CrossSourceTarget; reason: string }>()
  if (object.linkToWatchId) {
    const explicit = findCrossSourceWatchById(db, grant.id, object.linkToWatchId, now)
    if (explicit && explicit.id !== watchId && explicit.grantId !== grant.id) {
      targets.set(explicit.id, { target: explicit, reason: cleanLinkReason(object.linkReason, 'model_linked') })
    }
  }
  for (const matched of findCrossSourceEntityTargets(db, grant.id, question, now)) {
    if (matched.id === watchId || matched.grantId === grant.id || targets.has(matched.id)) continue
    targets.set(matched.id, { target: matched, reason: cleanLinkReason(object.linkReason, 'same_entity') })
  }
  if (targets.size === 0) return
  const upsert = db.prepare(`
    INSERT INTO watch_links (
      from_watch_id, to_watch_id, from_grant_id, from_grant_generation,
      to_grant_id, to_grant_generation, reason, created_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(from_watch_id, to_watch_id) DO UPDATE SET
      from_grant_generation = excluded.from_grant_generation,
      to_grant_generation = excluded.to_grant_generation,
      reason = excluded.reason
  `)
  for (const { target, reason } of targets.values()) {
    upsert.run(watchId, target.id, grant.id, grant.grantGeneration, target.grantId, target.grantGeneration, reason, now)
  }
}

type PageWriteContext = {
  batchWatches: Map<string, string>
  seenBeforePage: ReadonlySet<string>
  priorLinkedWatches: ReadonlyMap<string, readonly LinkedWatch[]>
  claimedLinkedWatchIds: Map<string, Set<string>>
  pageEntityWatches: Map<string, string>
  questionCounts: ReadonlyMap<string, number>
  createdInPage: Set<string>
}

function objectKey(id: string, version: string) {
  return JSON.stringify([id, version])
}

function normalizeMatchText(text: string | null | undefined) {
  return (text ?? '').normalize('NFKC').toLowerCase().replace(/[\s\u3000]+/gu, ' ').trim()
}

function sameEntity(watch: Pick<LinkedWatch, 'entity_kind' | 'entity_id'>, question: Pick<Question, 'entityKind' | 'entityId'>) {
  return watch.entity_kind === question.entityKind
    && normalizeMatchText(watch.entity_id) === normalizeMatchText(question.entityId)
}

function findReconciledWatch(
  activeLinked: readonly LinkedWatch[],
  question: Question,
  claimed: ReadonlySet<string>,
  isSingleQuestionForObject: boolean,
): string | undefined {
  if (activeLinked.length === 0) return undefined
  const exactEntity = activeLinked.find((watch) => sameEntity(watch, question))
  if (exactEntity) return exactEntity.id

  const unclaimed = activeLinked.filter((watch) => !claimed.has(watch.id))
  const normQuery = normalizeMatchText(question.publicSearchQuery)
  if (normQuery) {
    const queryMatch = unclaimed.find((watch) => normalizeMatchText(watch.public_search_query) === normQuery)
    if (queryMatch) return queryMatch.id
  }

  const normTitle = normalizeMatchText(question.title)
  if (normTitle) {
    const titleMatch = unclaimed.find((watch) => normalizeMatchText(watch.title) === normTitle)
    if (titleMatch) return titleMatch.id
  }

  if (isSingleQuestionForObject && activeLinked.length === 1) return activeLinked[0]!.id
  return undefined
}

function cursorHasToken(cursorJson: string) {
  try {
    const parsed = z.object({ token: z.string().min(1).optional() }).safeParse(JSON.parse(cursorJson))
    return Boolean(parsed.success && parsed.data.token)
  } catch {
    return false
  }
}

function writeObject(db: DatabaseSync, grant: AmbientGrant, object: AmbientObject, now: number, ctx: PageWriteContext) {
  if (ctx.seenBeforePage.has(objectKey(object.id, object.version))
    || (object.legacyObjectId && ctx.seenBeforePage.has(objectKey(object.legacyObjectId, object.version)))) return
  db.prepare(`
    INSERT INTO ambient_spill VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(source_grant_id, source_object_id) DO UPDATE SET source_object_version = excluded.source_object_version,
      grant_generation = excluded.grant_generation, summary = excluded.summary, updated_at_ms = excluded.updated_at_ms
    WHERE ambient_spill.source_object_version <> excluded.source_object_version
  `).run(grant.id, object.id, object.version, grant.grantGeneration, spillSummaryPayload(object), now)
  const { question } = object
  if (!question) {
    db.prepare(`
      UPDATE watch_items SET status = 'resolved', claim_token = NULL, claim_until_ms = NULL, updated_at_ms = ?
      WHERE source_grant_id = ? AND source_object_id = ? AND grant_generation = ?
        AND source_object_version <> ? AND status IN ('watching','notified')
        AND NOT EXISTS (SELECT 1 FROM watch_sources s WHERE s.watch_id = watch_items.id AND s.source_object_id <> ?)
    `).run(now, grant.id, object.id, grant.grantGeneration, object.version, object.id)
    pruneInactiveWatchLinks(db)
    return
  }
  const cleanTitle = cleanWatchTitle(question.title)
  if (!cleanTitle) return
  const normalizedQuestion = { ...question, title: cleanTitle }
  const isSingleQuestionForObject = (ctx.questionCounts.get(object.id) ?? 0) <= 1
  const priorLinked = ctx.priorLinkedWatches.get(object.id)
    ?? (object.legacyObjectId ? ctx.priorLinkedWatches.get(object.legacyObjectId) : undefined)
    ?? []
  const priorActive = priorLinked.filter((watch) => (watch.status === 'watching' || watch.status === 'notified') && watch.expires_at_ms > now)
  const priorDismissed = priorLinked.filter((watch) => watch.status === 'dismissed')
  let claimed = ctx.claimedLinkedWatchIds.get(object.id)
  if (!claimed) {
    claimed = new Set<string>()
    ctx.claimedLinkedWatchIds.set(object.id, claimed)
  }
  const batchTarget = object.batchClusterKey ? ctx.batchWatches.get(object.batchClusterKey) : undefined
  const entityKey = JSON.stringify([object.id, normalizedQuestion.entityKind, normalizeMatchText(normalizedQuestion.entityId)])
  const pageEntityTarget = ctx.pageEntityWatches.get(entityKey)
  const reconciledTarget = findReconciledWatch(priorActive, normalizedQuestion, claimed, isSingleQuestionForObject)
  const target = object.mergeIntoWatchId ?? batchTarget ?? reconciledTarget ?? pageEntityTarget
  if (target && mergeWatch(db, grant, { ...object, question: normalizedQuestion }, now, target)) {
    recordCrossSourceLinks(db, grant, target, normalizedQuestion, object, now)
    claimed.add(target)
    if (!ctx.pageEntityWatches.has(entityKey)) ctx.pageEntityWatches.set(entityKey, target)
    if (object.batchClusterKey && !ctx.batchWatches.has(object.batchClusterKey)) ctx.batchWatches.set(object.batchClusterKey, target)
    return { id: target, created: false }
  }
  if (object.mergeIntoWatchId) return
  if (priorDismissed.some((watch) => sameEntity(watch, normalizedQuestion))) return

  const priorRows = isSingleQuestionForObject
    ? db.prepare(`
      SELECT id, grant_generation, source_object_version, status FROM watch_items
      WHERE source_grant_id = ? AND source_object_id = ? ORDER BY created_at_ms ASC, id ASC
    `).all(grant.id, object.id) as { id: string; grant_generation: number; source_object_version: string; status: string }[]
    : []
  const replaceable = priorRows.length === 1 && !ctx.createdInPage.has(priorRows[0]!.id) ? priorRows[0]! : undefined
  const isReplaceSameGen = replaceable?.grant_generation === grant.grantGeneration
  if (replaceable && isReplaceSameGen) {
    if (replaceable.source_object_version === object.version || replaceable.status === 'dismissed') return
  }
  if (!isReplaceSameGen) {
    const counts = activeApprovedCounts(db, grant.id, grant.grantGeneration, now)
    if (normalizedQuestion.approvalStatus === 'approved') {
      if (counts.grantApproved >= watchLimitPerGrant || counts.totalApproved >= watchLimitTotal) return
    } else if (counts.grantPending >= pendingWatchLimitPerGrant) {
      dismissPendingOverflow(db, grant.id, grant.grantGeneration, now, pendingWatchLimitPerGrant - 1)
    }
  }

  let watchId: string | undefined
  if (replaceable) {
    const updated = db.prepare(`
      UPDATE watch_items SET
        source_object_version = ?, grant_generation = ?,
        kind = ?, title = ?, user_context_anchor = ?,
        entity_kind = ?, entity_id = ?, query_template = ?,
        resolved_public_query = ?, public_search_query = ?,
        approval_status = ?, status = 'watching',
        last_fingerprint = NULL, public_snapshot_json = NULL, claim_token = NULL, claim_until_ms = NULL,
        last_checked_at_ms = NULL, next_check_at_ms = ?,
        expires_at_ms = ?, updated_at_ms = ?, last_evidence_at_ms = ?
      WHERE id = ?
    `).run(object.version, grant.grantGeneration, normalizedQuestion.kind, normalizedQuestion.title,
      JSON.stringify(normalizedQuestion.userContextAnchor), normalizedQuestion.entityKind, normalizedQuestion.entityId,
      normalizedQuestion.queryTemplate, normalizedQuestion.resolvedPublicQuery, normalizedQuestion.publicSearchQuery ?? null,
      normalizedQuestion.approvalStatus, now, now + watchLifetime, now, now, replaceable.id)
    if (updated.changes === 1) {
      watchId = replaceable.id
      if (ambientV5SchemaAvailable(db)) {
        db.prepare('DELETE FROM watch_links WHERE from_watch_id = ?').run(watchId)
      }
    }
  } else {
    const row = db.prepare(insertWatchItem + ' RETURNING id').get(
      randomUUID(), grant.id, object.id, object.version, grant.grantGeneration, normalizedQuestion.kind, normalizedQuestion.title,
      JSON.stringify(normalizedQuestion.userContextAnchor), normalizedQuestion.entityKind, normalizedQuestion.entityId,
      normalizedQuestion.queryTemplate, normalizedQuestion.resolvedPublicQuery, normalizedQuestion.publicSearchQuery ?? null,
      normalizedQuestion.approvalStatus, watchInterval, now, now + watchLifetime, now, now, now,
    )
    if (typeof row?.id === 'string') {
      watchId = row.id
      ctx.createdInPage.add(watchId)
    }
  }
  if (!watchId) return
  writeSourceMapping(db, grant, object, watchId, now)
  recordCrossSourceLinks(db, grant, watchId, normalizedQuestion, object, now)
  claimed.add(watchId)
  if (!ctx.pageEntityWatches.has(entityKey)) ctx.pageEntityWatches.set(entityKey, watchId)
  if (object.batchClusterKey && !ctx.batchWatches.has(object.batchClusterKey)) ctx.batchWatches.set(object.batchClusterKey, watchId)
  return { id: watchId, created: !isReplaceSameGen }
}

function capWatches(db: DatabaseSync, grant: AmbientGrant, now: number) {
  dismissPendingOverflow(db, grant.id, grant.grantGeneration, now, pendingWatchLimitPerGrant)
}

function writePage(db: DatabaseSync, grant: AmbientGrant, objects: AmbientObject[], now: number, state?: BackfillState) {
  const changes = new Map<string, boolean>()
  const seenBeforePage = new Set<string>()
  const priorLinkedWatches = new Map<string, readonly LinkedWatch[]>()
  const questionCounts = new Map<string, number>()
  for (const object of objects) {
    if (object.question) questionCounts.set(object.id, (questionCounts.get(object.id) ?? 0) + 1)
    for (const candidateId of object.legacyObjectId ? [object.id, object.legacyObjectId] : [object.id]) {
      const key = objectKey(candidateId, object.version)
      if (!seenBeforePage.has(key) && ambientObjectSeen(db, grant, candidateId, object.version)) {
        seenBeforePage.add(key)
      }
      if (!priorLinkedWatches.has(candidateId)) {
        priorLinkedWatches.set(candidateId, matchingWatches(db, grant, candidateId))
      }
    }
  }
  const ctx: PageWriteContext = {
    batchWatches: new Map(),
    seenBeforePage,
    priorLinkedWatches,
    claimedLinkedWatchIds: new Map(),
    pageEntityWatches: new Map(),
    questionCounts,
    createdInPage: new Set(),
  }
  for (const object of objects) {
    const result = writeObject(db, grant, object, now, ctx)
    if (!result) continue
    if (!changes.has(result.id)) changes.set(result.id, result.created)
    if (state && object.question && object.question.approvalStatus !== 'pending_approval' && state.themes.length < 5) {
      const title = String(db.prepare('SELECT title FROM watch_items WHERE id = ?').get(result.id)?.title ?? object.question.title)
      const theme = limitBytes(title + ' · ' + object.question.userContextAnchor.replace(/\s+/gu, ' '), 320)
      if (!state.themes.some((existing) => existing.startsWith(title + ' · '))) state.themes.push(theme)
    }
  }
  if (objects.length) capWatches(db, grant, now)
  if (state) for (const [id, created] of changes) {
    const counted = state.countedWatchIds ??= []
    if (counted.includes(id)) continue
    counted.push(id)
    if (created) state.stats.newWatches++
    else state.stats.updatedWatches++
  }
}

export function commitAmbientPageWithAlerts(
  db: DatabaseSync,
  grant: AmbientGrant,
  page: AmbientPage,
  now: number,
  lease?: AmbientIngestLease,
  interval = grant.intervalMs,
  alertOptions?: {
    sessionId: string
    sourceLabel: string
    format: (alerts: readonly AmbientAlertCandidate[]) => string
    cooldownMs?: number
    maxPerGrantPerDay?: number
    maxGlobalPerHour?: number
    maxGlobalPerDay?: number
  },
  continueImmediately = true,
): { committed: boolean; message?: MessageV2 } {
  return transaction(db, () => {
    const live = lease ? ingestLeaseGrant(db, lease, now) : currentAmbientGrant(db, grant)
    if (!live || (!lease && live.ingestToken) || live.cursor !== grant.cursor || live.lastSyncAtMs !== grant.lastSyncAtMs) {
      return { committed: false }
    }
    writePage(db, grant, page.objects, now)
    let message: MessageV2 | undefined
    if (alertOptions && page.alerts?.length) {
      message = recordAmbientAlertInTransaction(db, {
        grant: live,
        sessionId: alertOptions.sessionId,
        items: page.alerts,
        formatText: alertOptions.format,
        now,
        sourceLabel: alertOptions.sourceLabel,
        cooldownMs: alertOptions.cooldownMs,
        maxPerGrantPerDay: alertOptions.maxPerGrantPerDay,
        maxGlobalPerHour: alertOptions.maxGlobalPerHour,
        maxGlobalPerDay: alertOptions.maxGlobalPerDay,
      })
    }
    const hasMore = continueImmediately && cursorHasToken(page.cursor)
    db.prepare(`
      UPDATE ambient_source_grants SET cursor_json = ?, last_sync_at_ms = ?, last_status = 'synced', updated_at_ms = ?,
        next_live_at_ms = ? WHERE id = ?
    `).run(page.cursor, now, now, hasMore ? now : now + interval, grant.id)
    if (lease) releaseAmbientIngest(db, lease)
    return { committed: true, message }
  })
}

export function commitAmbientPage(db: DatabaseSync, grant: AmbientGrant, page: AmbientPage, now: number,
  lease?: AmbientIngestLease, interval = grant.intervalMs,
) {
  return commitAmbientPageWithAlerts(db, grant, page, now, lease, interval).committed
}

export function commitAmbientBackfill(db: DatabaseSync, lease: AmbientIngestLease, now: number, objects: AmbientObject[],
  advance: (state: BackfillState) => void, summarize?: (grant: AmbientGrant, state: BackfillState, now: number) => MessageV2 | undefined,
) {
  return transaction(db, () => {
    const grant = ingestLeaseGrant(db, lease, now)
    const state = grant?.backfillState
    if (!state || !grant || lease.mode !== 'backfill') return
    advance(state)
    writePage(db, grant, objects, now, state)
    const message = summarize?.(grant, state, now)
    state.revision++
    db.prepare('UPDATE ambient_source_grants SET backfill_json = ?, next_backfill_at_ms = ?, updated_at_ms = ? WHERE id = ?')
      .run(JSON.stringify(state), state.status === 'running' ? now + 45_000 : null, now, grant.id)
    releaseAmbientIngest(db, lease)
    return { message }
  })
}

function liveWatchGrant(db: DatabaseSync, watchId: string, now: number, enabled = true) {
  const row = db.prepare(`
    SELECT w.source_grant_id FROM watch_items w JOIN ambient_source_grants g ON g.id = w.source_grant_id
      AND g.grant_generation = w.grant_generation
    WHERE w.id = ? AND w.status IN ('watching','notified') AND w.expires_at_ms > ? AND (g.enabled OR ? = 0)
  `).get(watchId, now, Number(enabled))
  if (typeof row?.source_grant_id === 'string') return getAmbientGrant(db, row.source_grant_id)
}

type WatchTarget = Pick<WatchItem, 'title' | 'entityKind' | 'entityId' | 'queryTemplate' | 'resolvedPublicQuery' | 'publicSearchQuery'>

export function createAmbientWatch(db: DatabaseSync, grant: AmbientGrant, target: WatchTarget, now: number) {
  return transaction(db, () => {
    const cleanTitle = cleanWatchTitle(target.title)
    if (!cleanTitle) return { status: 'invalid' } as const
    if (!currentAmbientGrant(db, grant)) return { status: 'stale' } as const
    const counts = activeApprovedCounts(db, grant.id, grant.grantGeneration, now)
    if (counts.totalApproved >= watchLimitTotal || counts.grantApproved >= watchLimitPerGrant) {
      return { status: 'limit' } as const
    }
    const id = randomUUID()
    const object = { id: 'workbench:' + id, version: 'manual' }
    const row = db.prepare(insertWatchItem + ' RETURNING *').get(id, grant.id, object.id, object.version, grant.grantGeneration,
      'unanswered_question', cleanTitle, JSON.stringify(cleanTitle), target.entityKind, target.entityId, target.queryTemplate,
      target.resolvedPublicQuery, target.publicSearchQuery ?? null, 'approved', watchInterval, now, now + watchLifetime, now, now, now)
    if (!row || writeSourceMapping(db, grant, object, id, now).changes !== 1) throw new Error('ambient_watch_insert_failed')
    return { status: 'created', watch: watchView(row) } as const
  })
}

function deleteManualSpill(db: DatabaseSync, watchId: string) {
  db.prepare(`
    DELETE FROM ambient_spill WHERE (source_grant_id, source_object_id, grant_generation) IN (
      SELECT source_grant_id, source_object_id, grant_generation FROM watch_items WHERE id = ? AND source_object_id GLOB 'workbench:*'
    )
  `).run(watchId)
}

function renamedAnchor(anchor: string, previous: string, title: string) {
  if (anchor === previous) return title
  // mergeWatch prepends newer evidence, so the original title can already have been clipped off.
  if (anchor.endsWith('\n' + previous)) return anchor.slice(0, -previous.length) + title
  if (anchor.startsWith(previous + '\n')) return title + anchor.slice(previous.length)
  return title + '\n' + anchor
}

export function updateAmbientWatch(db: DatabaseSync, id: string, now: number, title?: string, query?: Omit<WatchTarget, 'title'>) {
  return transaction(db, () => {
    let normalizedTitle: string | undefined
    if (title !== undefined) {
      normalizedTitle = cleanWatchTitle(title)
      if (!normalizedTitle) return { status: 'invalid' } as const
    }
    if (!liveWatchGrant(db, id, now)) return { status: 'stale' } as const
    const current = db.prepare('SELECT * FROM watch_items WHERE id = ?').get(id)
    if (!current) return { status: 'stale' } as const
    const watch = watchView(current)
    const requery = query && (query.entityKind !== watch.entityKind || query.entityId !== watch.entityId
      || query.queryTemplate !== watch.queryTemplate || query.resolvedPublicQuery !== watch.resolvedPublicQuery
      || query.publicSearchQuery !== watch.publicSearchQuery)
    let anchor: string | null = null
    if (normalizedTitle !== undefined && String(current.source_object_id).startsWith('workbench:')) {
      deleteManualSpill(db, id)
      anchor = JSON.stringify(renamedAnchor(anchorSchema.parse(JSON.parse(String(current.user_context_anchor))), watch.title, normalizedTitle))
    }
    if (requery) {
      db.prepare('DELETE FROM ambient_notices WHERE watch_id = ?').run(id)
      if (ambientV5SchemaAvailable(db)) {
        db.prepare('DELETE FROM watch_links WHERE from_watch_id = ? OR to_watch_id = ?').run(id, id)
      }
      db.prepare(`
        UPDATE watch_items SET entity_kind = ?, entity_id = ?, query_template = ?, resolved_public_query = ?,
          public_search_query = ?, status = 'watching', next_check_at_ms = ?, last_checked_at_ms = NULL,
          last_fingerprint = NULL, public_snapshot_json = NULL WHERE id = ?
      `).run(query.entityKind, query.entityId, query.queryTemplate, query.resolvedPublicQuery, query.publicSearchQuery ?? null, now, id)
    }
    const row = db.prepare(`
      UPDATE watch_items SET title = coalesce(?, title), user_context_anchor = coalesce(?, user_context_anchor),
        claim_token = NULL, claim_until_ms = NULL, updated_at_ms = ? WHERE id = ? RETURNING *
    `).get(normalizedTitle ?? null, anchor, now, id)
    if (!row) return { status: 'stale' } as const
    return { status: 'updated', watch: watchView(row) } as const
  })
}

export function approvalGrant(db: DatabaseSync, id: string, now: number) {
  return liveWatchGrant(db, id, now)
}

export function changeWatch(db: DatabaseSync, id: string, now: number, publicQuery?: string) {
  return transaction(db, () => {
    const grant = liveWatchGrant(db, id, now, publicQuery !== undefined)
    if (!grant) return false
    if (publicQuery === undefined) {
      deleteManualSpill(db, id)
      if (ambientV5SchemaAvailable(db)) {
        db.prepare('DELETE FROM watch_links WHERE from_watch_id = ? OR to_watch_id = ?').run(id, id)
      }
      return db.prepare(`
        UPDATE watch_items SET status = 'dismissed', title = '', user_context_anchor = '[]', public_snapshot_json = NULL, claim_token = NULL, claim_until_ms = NULL, updated_at_ms = ? WHERE id = ?
      `).run(now, id).changes === 1
    }
    const counts = activeApprovedCounts(db, grant.id, grant.grantGeneration, now)
    if (counts.grantApproved >= watchLimitPerGrant || counts.totalApproved >= watchLimitTotal) return false
    return db.prepare(`
      UPDATE watch_items SET approval_status = 'approved', next_check_at_ms = ?, updated_at_ms = ?
      WHERE id = ? AND approval_status = 'pending_approval' AND resolved_public_query = ? AND ${nonBlankTitleSql}
    `).run(now, now, id, publicQuery).changes === 1
  })
}

const due = `
  w.status IN ('watching','notified') AND w.approval_status = 'approved' AND g.enabled = 1
  AND g.grant_generation = w.grant_generation AND w.expires_at_ms > ?
  AND ${nonBlankWTitleSql}
  AND coalesce(w.claim_until_ms, 0) <= ? AND w.next_check_at_ms <= ?
  AND coalesce(w.last_checked_at_ms + w.check_interval_ms * ?, 0) <= ?
`

export function hasDueWatch(db: DatabaseSync, now: number) {
  return Boolean(db.prepare(`SELECT 1 FROM watch_items w JOIN ambient_source_grants g ON g.id = w.source_grant_id WHERE ${due} LIMIT 1`)
    .get(now, now, now, 1, now))
}

export function claimAmbientWatch(db: DatabaseSync, now: number, multiplier: number) {
  return transaction(db, () => {
    const row = db.prepare(`
      SELECT w.* FROM watch_items w JOIN ambient_source_grants g ON g.id = w.source_grant_id WHERE ${due}
      ORDER BY w.next_check_at_ms, w.id LIMIT 1
    `).get(now, now, now, multiplier, now)
    if (!row) return
    const watch = watchView(row)
    if (!cleanWatchTitle(watch.title)) return
    const grant = getAmbientGrant(db, watch.sourceGrantId)!
    const token = randomUUID()
    db.prepare('UPDATE watch_items SET claim_token = ?, claim_until_ms = ? WHERE id = ?').run(token, now + claimLifetime, watch.id)
    return { watch, grant, token, priorFingerprint: typeof row.last_fingerprint === 'string' ? row.last_fingerprint : null,
      interval: z.int().parse(row.check_interval_ms),
      userContextAnchor: anchorSchema.parse(JSON.parse(String(row.user_context_anchor))),
      priorSnapshot: typeof row.public_snapshot_json === 'string' ? z.object({
        version: z.string(),
        text: z.string(),
        fingerprint: z.string().optional(),
        seenItems: z.array(z.object({ key: z.string(), seenAtMs: z.number() })).max(80).optional(),
      }).parse(JSON.parse(row.public_snapshot_json)) : undefined }
  })
}

export type AmbientClaim = NonNullable<ReturnType<typeof claimAmbientWatch>>

export function ambientClaimLive(db: DatabaseSync, claim: AmbientClaim, now: number) {
  return Boolean(currentAmbientGrant(db, claim.grant) && db.prepare(`
    SELECT 1 FROM watch_items WHERE id = ? AND claim_token = ? AND claim_until_ms > ? AND expires_at_ms > ?
      AND approval_status = 'approved' AND status IN ('watching','notified') AND last_fingerprint IS ?
      AND query_template = ? AND entity_kind = ? AND entity_id = ? AND resolved_public_query = ? AND public_search_query IS ?
  `).get(claim.watch.id, claim.token, now, now, claim.priorFingerprint, claim.watch.queryTemplate, claim.watch.entityKind,
    claim.watch.entityId, claim.watch.resolvedPublicQuery, claim.watch.publicSearchQuery ?? null))
}

export function releaseAmbientClaim(db: DatabaseSync, claim: AmbientClaim, retryAt: number) {
  db.prepare(`
    UPDATE watch_items SET next_check_at_ms = ?, claim_token = NULL, claim_until_ms = NULL WHERE id = ? AND claim_token = ?
  `).run(retryAt, claim.watch.id, claim.token)
}

export function commitAmbientCheck(db: DatabaseSync, claim: AmbientClaim, now: number, sessionId: string,
  result?: { snapshot: Snapshot; fingerprint: string; text?: string },
) {
  return transaction(db, () => {
    if (!ambientClaimLive(db, claim, now)) return
    const { watch, grant } = claim
    const fingerprint = result?.fingerprint ?? claim.priorFingerprint
    const text = result?.text
    const publish = Boolean(claim.priorSnapshot && text && fingerprint && fingerprint !== claim.priorFingerprint && !db.prepare(`
      SELECT 1 FROM ambient_notices WHERE watch_id = ? AND fingerprint = ?
    `).get(watch.id, fingerprint))
    const updated = db.prepare(`
      UPDATE watch_items SET last_fingerprint = ?, public_snapshot_json = coalesce(?, public_snapshot_json),
        claim_token = NULL, claim_until_ms = NULL, status = CASE WHEN ? THEN 'notified' ELSE status END,
        last_checked_at_ms = ?, next_check_at_ms = ?, updated_at_ms = ?
      WHERE id = ? AND claim_token = ? AND last_fingerprint IS ?
    `).run(fingerprint, result ? JSON.stringify(result.snapshot) : null, Number(publish), now, now + claim.interval, now,
      watch.id, claim.token, claim.priorFingerprint)
    if (!updated.changes) return
    if (!publish || !text || !fingerprint) return {}
    const message = insertMessage(db, {
      id: randomUUID(), sessionId, turnId: null, localId: null, role: 'assistant', text, attachments: [], createdAtMs: now,
    })
    settleContextEntry(db, sessionId, message.id, now, 'heartbeat')
    db.prepare('INSERT INTO ambient_notices VALUES (?, ?, ?, ?)').run(message.id, watch.id, grant.grantGeneration, fingerprint)
    insertOutbox(db, { kind: 'ambient', sessionId, dedupeKey: message.id, now, payload: { messageId: message.id } })
    return { message }
  })
}

export function ambientNoticeGrant(db: DatabaseSync, messageId: string, now: number) {
  const row = db.prepare(`
    SELECT w.id FROM ambient_notices n JOIN watch_items w ON w.id = n.watch_id
    WHERE n.message_id = ? AND n.grant_generation = w.grant_generation AND w.approval_status = 'approved'
  `).get(messageId)
  if (typeof row?.id === 'string') return liveWatchGrant(db, row.id, now)
  const alert = db.prepare(`
    SELECT a.source_grant_id FROM ambient_alerts a
    JOIN ambient_source_grants g ON g.id = a.source_grant_id
    WHERE a.message_id = ? AND a.grant_generation = g.grant_generation AND g.enabled = 1 AND a.created_at_ms >= ?
    LIMIT 1
  `).get(messageId, now - 12 * 3_600_000)
  if (typeof alert?.source_grant_id === 'string') return getAmbientGrant(db, alert.source_grant_id)
}

export type LiveAmbientWatchEvidence = {
  id: string
  grantId: string
  grantGeneration: number
  connectorKind: string
  entityKind: string
  entityId: string
  publicSearchQuery?: string
  title: string
  anchor: string
  progress?: string
  lastEvidenceAtMs: number
  expiresAtMs: number
  permission: {
    watch: string
    grant: string
    generation: number
    tools: string
    scope: string
    account: string
  }
}

export type LinkedAmbientWatchEvidence = LiveAmbientWatchEvidence & {
  linkReason: string
  linkedAtMs: number
}

export type AmbientWatchWithLinks = {
  watch: LiveAmbientWatchEvidence
  linked: LinkedAmbientWatchEvidence[]
}

function parseWatchEvidenceRow(row: Record<string, unknown>): LiveAmbientWatchEvidence {
  const snapshot = typeof row.public_snapshot_json === 'string'
    ? z.object({ text: z.string() }).safeParse(JSON.parse(row.public_snapshot_json)).data
    : undefined
  const id = String(row.id)
  const grantId = String(row.source_grant_id)
  const grantGeneration = Number(row.grant_generation)
  return {
    id,
    grantId,
    grantGeneration,
    connectorKind: String(row.connector_kind),
    entityKind: String(row.entity_kind),
    entityId: String(row.entity_id),
    ...(typeof row.public_search_query === 'string' && { publicSearchQuery: row.public_search_query }),
    title: String(row.title),
    anchor: anchorSchema.parse(JSON.parse(String(row.user_context_anchor))),
    ...(snapshot && { progress: snapshot.text }),
    lastEvidenceAtMs: Number(row.last_evidence_at_ms),
    expiresAtMs: Number(row.expires_at_ms),
    permission: {
      watch: id,
      grant: grantId,
      generation: grantGeneration,
      tools: String(row.tool_versions_json),
      scope: String(row.allowed_scope_json),
      account: String(row.connected_account_id),
    },
  }
}

export function readAmbientWatchWithLinks(db: DatabaseSync, watchId: string, now: number): AmbientWatchWithLinks | undefined {
  const primaryRow = db.prepare(`
    SELECT w.id, w.source_grant_id, w.grant_generation, w.title, w.user_context_anchor,
      w.entity_kind, w.entity_id, w.public_search_query, w.public_snapshot_json,
      w.last_evidence_at_ms, w.expires_at_ms,
      g.connector_kind, g.tool_versions_json, g.allowed_scope_json, g.connected_account_id
    FROM watch_items w
    JOIN ambient_source_grants g ON g.id = w.source_grant_id AND g.grant_generation = w.grant_generation
    WHERE w.id = ?
      AND g.enabled = 1 AND g.last_status NOT IN ('paused','revoked','stale')
      AND w.approval_status = 'approved' AND w.status IN ('watching','notified')
      AND w.expires_at_ms > ? AND ${nonBlankWTitleSql}
  `).get(watchId, now) as Record<string, unknown> | undefined
  if (!primaryRow) return undefined
  const watch = parseWatchEvidenceRow(primaryRow)
  if (!ambientV5SchemaAvailable(db)) return { watch, linked: [] }

  const linkedRows = db.prepare(`
    SELECT
      l.reason AS link_reason, l.created_at_ms AS linked_at_ms,
      lw.id, lw.source_grant_id, lw.grant_generation, lw.title, lw.user_context_anchor,
      lw.entity_kind, lw.entity_id, lw.public_search_query, lw.public_snapshot_json,
      lw.last_evidence_at_ms, lw.expires_at_ms,
      lg.connector_kind, lg.tool_versions_json, lg.allowed_scope_json, lg.connected_account_id
    FROM watch_links l
    JOIN watch_items fw ON fw.id = l.from_watch_id
      AND fw.source_grant_id = l.from_grant_id AND fw.grant_generation = l.from_grant_generation
    JOIN ambient_source_grants fg ON fg.id = fw.source_grant_id AND fg.grant_generation = fw.grant_generation
    JOIN watch_items tw ON tw.id = l.to_watch_id
      AND tw.source_grant_id = l.to_grant_id AND tw.grant_generation = l.to_grant_generation
    JOIN ambient_source_grants tg ON tg.id = tw.source_grant_id AND tg.grant_generation = tw.grant_generation
    JOIN watch_items lw ON lw.id = CASE WHEN l.from_watch_id = ? THEN l.to_watch_id ELSE l.from_watch_id END
    JOIN ambient_source_grants lg ON lg.id = lw.source_grant_id AND lg.grant_generation = lw.grant_generation
    WHERE (l.from_watch_id = ? OR l.to_watch_id = ?)
      AND fg.enabled = 1 AND fg.last_status NOT IN ('paused','revoked','stale')
      AND fw.approval_status = 'approved' AND fw.status IN ('watching','notified') AND fw.expires_at_ms > ?
      AND tg.enabled = 1 AND tg.last_status NOT IN ('paused','revoked','stale')
      AND tw.approval_status = 'approved' AND tw.status IN ('watching','notified') AND tw.expires_at_ms > ?
      AND trim(replace(lw.title, char(12288), ' ')) <> ''
    ORDER BY lw.last_evidence_at_ms DESC, lw.id ASC
    LIMIT 16
  `).all(watchId, watchId, watchId, now, now) as Record<string, unknown>[]

  const seen = new Set<string>([watch.id])
  const linked: LinkedAmbientWatchEvidence[] = []
  for (const row of linkedRows) {
    const entry = parseWatchEvidenceRow(row)
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    linked.push({
      ...entry,
      linkReason: String(row.link_reason),
      linkedAtMs: Number(row.linked_at_ms),
    })
  }
  return { watch, linked }
}

export function summarizeLiveWatchLinks(db: DatabaseSync, watchIds: readonly string[], now: number): {
  secondaryWatchIds: Set<string>
  linkedCountByWatchId: Map<string, number>
} {
  const secondaryWatchIds = new Set<string>()
  const linkedCountByWatchId = new Map<string, number>()
  if (!ambientV5SchemaAvailable(db) || watchIds.length === 0) {
    return { secondaryWatchIds, linkedCountByWatchId }
  }
  const present = new Set(watchIds)
  const edges = db.prepare(`
    SELECT l.from_watch_id, l.to_watch_id
    FROM watch_links l
    JOIN watch_items fw ON fw.id = l.from_watch_id
      AND fw.source_grant_id = l.from_grant_id AND fw.grant_generation = l.from_grant_generation
    JOIN ambient_source_grants fg ON fg.id = fw.source_grant_id AND fg.grant_generation = fw.grant_generation
    JOIN watch_items tw ON tw.id = l.to_watch_id
      AND tw.source_grant_id = l.to_grant_id AND tw.grant_generation = l.to_grant_generation
    JOIN ambient_source_grants tg ON tg.id = tw.source_grant_id AND tg.grant_generation = tw.grant_generation
    WHERE fg.enabled = 1 AND fg.last_status NOT IN ('paused','revoked','stale')
      AND fw.approval_status = 'approved' AND fw.status IN ('watching','notified') AND fw.expires_at_ms > ?
      AND trim(replace(fw.title, char(12288), ' ')) <> ''
      AND tg.enabled = 1 AND tg.last_status NOT IN ('paused','revoked','stale')
      AND tw.approval_status = 'approved' AND tw.status IN ('watching','notified') AND tw.expires_at_ms > ?
      AND trim(replace(tw.title, char(12288), ' ')) <> ''
    ORDER BY l.created_at_ms ASC, l.from_watch_id ASC, l.to_watch_id ASC
  `).all(now, now) as Array<{ from_watch_id: string; to_watch_id: string }>

  const neighbors = new Map<string, Set<string>>()
  for (const edge of edges) {
    const fromId = String(edge.from_watch_id)
    const toId = String(edge.to_watch_id)
    if (present.has(fromId)) {
      let set = neighbors.get(fromId)
      if (!set) { set = new Set(); neighbors.set(fromId, set) }
      set.add(toId)
    }
    if (present.has(toId)) {
      let set = neighbors.get(toId)
      if (!set) { set = new Set(); neighbors.set(toId, set) }
      set.add(fromId)
    }
    // Collapse secondary cross-source watch from top-level Router radar projection only when its target is already present
    // (breaking any symmetric cycle so the earlier/primary target stays visible for on-demand recall_context lookup).
    if (present.has(fromId) && present.has(toId) && !secondaryWatchIds.has(toId)) {
      secondaryWatchIds.add(fromId)
    }
  }
  for (const [watchId, set] of neighbors) {
    if (set.size > 0) linkedCountByWatchId.set(watchId, set.size)
  }
  return { secondaryWatchIds, linkedCountByWatchId }
}
