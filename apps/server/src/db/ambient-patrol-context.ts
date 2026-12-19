import type { DatabaseSync } from 'node:sqlite'
import { isMessageForgottenOrSuppressed, suppressedAmbientNoticeFilter } from './context-suppression.ts'
import { limitBytes } from './context-text.ts'
import { latestForgetRevision } from './memory-forget-chain.ts'
import { workerMemoryPrivacyRevision } from './memory-items.ts'
import { readState } from './runtime-state.ts'
import type { FirstPollPolicy } from './watch-anchor-merge.ts'

export type { FirstPollPolicy }

export type CapturedAmbientPrivacy = {
  forgetRevision: number
  privacyRevision: number
  sweepPrivacyRevision: number
}

export type PatrolPrivacyRevisions = CapturedAmbientPrivacy
export type IngestPrivacySnapshot = CapturedAmbientPrivacy

export type PatrolPriorAlert = {
  date: string
  summary: string
  userFollowedUp: boolean
}

export type RawPatrolPriorAlert = {
  messageId: string
  rawText: string
  createdAtMs: number
  userFollowedUp: boolean
}

export type CompareAmbientContext = {
  priorAlerts?: readonly PatrolPriorAlert[]
  firstPollCheck?: boolean
}

export const patrolPriorAlertsLimit = 3
export const patrolPriorAlertSummaryMaxBytes = 240
export const retiredNoticeFingerprintPrefix = 'retired:'

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table))
}

function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  if (!tableExists(db, table)) return false
  return Boolean(db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column))
}

function readStateSafe(db: DatabaseSync, key: string): string | undefined {
  if (!tableExists(db, 'kv_state')) return undefined
  const value = readState(db, key)
  return typeof value === 'string' ? value : undefined
}

/** Captures the three current privacy/forget/sweep revision counters for fail-closed patrol & ingest fences. */
export function captureAmbientPrivacy(db: DatabaseSync): CapturedAmbientPrivacy {
  const forgetRevision = tableExists(db, 'memory_events') ? latestForgetRevision(db) : 0
  const privacyRevision = tableExists(db, 'memory_items')
    ? workerMemoryPrivacyRevision(db)
    : Number(readStateSafe(db, 'memory_privacy_revision') ?? 0)
  const sweepPrivacyRevision = Math.max(
    Number(readStateSafe(db, 'memory_privacy_revision') ?? 0),
    Number(readStateSafe(db, 'chat_forget_sweep_privacy_revision') ?? 0),
    Number(readStateSafe(db, 'chat_radar_sweep_privacy_revision') ?? 0),
  )
  return { forgetRevision, privacyRevision, sweepPrivacyRevision }
}

export const readPatrolPrivacyRevisions = captureAmbientPrivacy

/** Compares two captured ambient privacy snapshots for exact equality. */
export function samePatrolPrivacyRevisions(a: CapturedAmbientPrivacy, b: CapturedAmbientPrivacy): boolean {
  return a.forgetRevision === b.forgetRevision
    && a.privacyRevision === b.privacyRevision
    && a.sweepPrivacyRevision === b.sweepPrivacyRevision
}

/** Returns true iff all three privacy/forget/sweep revisions still match current database state. */
export function isAmbientPrivacyCurrent(db: DatabaseSync, captured: CapturedAmbientPrivacy): boolean {
  return samePatrolPrivacyRevisions(captureAmbientPrivacy(db), captured)
}

export const patrolPrivacyRevisionsMatch = isAmbientPrivacyCurrent

/** Validates that snapshot text contains non-whitespace content before committing a baseline or consuming first-poll. */
export function isNonBlankSnapshotText(text: unknown): boolean {
  return typeof text === 'string' && text.replace(/[\s\u3000]+/gu, ' ').trim().length > 0
}

/** Enforces structural non-chat & non-manual `workbench:*` invariants for effective `check_once` first-poll watches. */
export function isEffectiveFirstPollWatch(params: {
  connectorKind: string
  sourceObjectId: string
  rawFirstPollPolicy: FirstPollPolicy
}): boolean {
  return params.rawFirstPollPolicy === 'check_once'
    && params.connectorKind === 'chat'
    && !params.sourceObjectId.startsWith('workbench:')
}

/**
 * Redacts the COMPLETE original notice text BEFORE stripping the ambient notice prefix,
 * collapsing whitespace, and UTF-8 clamping to `maxBytes` (default 240 B).
 */
export function sanitizePriorAlertSummary(
  rawText: string,
  redact: (s: string) => string,
  projectText?: (s: string) => string,
  maxBytes = patrolPriorAlertSummaryMaxBytes,
): string {
  const redacted = redact(rawText)
  const projected = projectText ? projectText(redacted) : redacted
  const normalized = projected.replace(/^关注雷达\s*·\s*/u, '').replace(/[\s\u3000]+/gu, ' ').trim()
  return limitBytes(normalized, maxBytes)
}

/**
 * Reads up to `limit` (default 3) recent unsuppressed, non-retired prior alerts for `(watchId, grantGeneration)`
 * in chronological order (oldest first). Returns untruncated `rawText` so callers redact before truncating,
 * and computes `userFollowedUp` using complete forgotten-source predicates.
 */
export function readPatrolPriorAlerts(
  db: DatabaseSync,
  watchId: string,
  grantGeneration: number,
  limit = patrolPriorAlertsLimit,
): RawPatrolPriorAlert[] {
  if (limit <= 0 || !watchId || !tableExists(db, 'ambient_notices') || !tableExists(db, 'messages')) {
    return []
  }
  const hasSuppressedAt = columnExists(db, 'ambient_notices', 'suppressed_at_ms')
  const hasReplyTo = columnExists(db, 'messages', 'reply_to_message_id')
  const fetchLimit = Math.max(limit * 3, 12)
  const rows = db.prepare(`
    SELECT n.message_id, m.text, m.created_at_ms
    FROM ambient_notices n
    JOIN messages m ON m.id = n.message_id
    WHERE n.watch_id = ?
      AND n.grant_generation = ?
      AND n.fingerprint NOT LIKE 'retired:%'
      ${hasSuppressedAt ? 'AND n.suppressed_at_ms IS NULL' : ''}
      AND trim(replace(m.text, char(12288), ' ')) <> ''
      ${suppressedAmbientNoticeFilter(db, 'm')}
    ORDER BY m.created_at_ms DESC, m.seq DESC, n.message_id DESC
    LIMIT ?
  `).all(watchId, grantGeneration, fetchLimit) as Array<{
    message_id: string
    text: string
    created_at_ms: number
  }>

  const replyStmt = hasReplyTo
    ? db.prepare("SELECT r.id FROM messages r WHERE r.reply_to_message_id = ? AND r.role = 'user'")
    : undefined

  const cleanNewestFirst: RawPatrolPriorAlert[] = []
  for (const row of rows) {
    const messageId = String(row.message_id)
    if (isMessageForgottenOrSuppressed(db, messageId)) continue
    let userFollowedUp = false
    if (replyStmt) {
      const replies = replyStmt.all(messageId) as Array<{ id: string }>
      userFollowedUp = replies.some((reply) => !isMessageForgottenOrSuppressed(db, String(reply.id)))
    }
    cleanNewestFirst.push({
      messageId,
      rawText: String(row.text),
      createdAtMs: Number(row.created_at_ms),
      userFollowedUp,
    })
    if (cleanNewestFirst.length >= limit) break
  }

  return cleanNewestFirst.reverse()
}

/** Builds `CompareAmbientContext` (`firstPollCheck` + redacted chronological `priorAlerts`) for patrol comparison. */
export function buildPatrolCompareContext(
  db: DatabaseSync,
  params: {
    watchId: string
    grantGeneration: number
    connectorKind: string
    sourceObjectId: string
    rawFirstPollPolicy: FirstPollPolicy
    hasPriorSnapshot: boolean
    redact?: (s: string) => string
    projectText?: (s: string) => string
  },
): CompareAmbientContext {
  const firstPollCheck = !params.hasPriorSnapshot && isEffectiveFirstPollWatch({
    connectorKind: params.connectorKind,
    sourceObjectId: params.sourceObjectId,
    rawFirstPollPolicy: params.rawFirstPollPolicy,
  })
  const redact = params.redact ?? ((s: string) => s)
  const priorAlerts = readPatrolPriorAlerts(db, params.watchId, params.grantGeneration, patrolPriorAlertsLimit)
    .map((entry) => ({
      date: new Date(entry.createdAtMs).toISOString().slice(0, 10),
      summary: sanitizePriorAlertSummary(entry.rawText, redact, params.projectText),
      userFollowedUp: entry.userFollowedUp,
    }))
    .filter((entry) => entry.summary.length > 0)

  return {
    ...(firstPollCheck && { firstPollCheck: true }),
    ...(priorAlerts.length > 0 && { priorAlerts }),
  }
}

/**
 * Schema-neutral requery notice retirement:
 * skips any pending `delivery_outbox` rows for active (non-retired) notices of `watchId`,
 * then namespaces `ambient_notices.fingerprint` with `'retired:' || message_id || ':' || fingerprint`
 * so `UNIQUE(watch_id, grant_generation, fingerprint)` stays collision-free and `watch_id <-> message_id`
 * provenance remains intact for future forget cascades.
 */
export function retireWatchNoticesForRequery(db: DatabaseSync, watchId: string, _now?: number): number {
  if (!watchId || !tableExists(db, 'ambient_notices')) return 0
  if (tableExists(db, 'delivery_outbox')) {
    db.prepare(`
      UPDATE delivery_outbox
      SET status = 'skipped'
      WHERE kind = 'ambient'
        AND status = 'pending'
        AND dedupe_key IN (
          SELECT message_id
          FROM ambient_notices
          WHERE watch_id = ?
            AND fingerprint NOT LIKE 'retired:%'
        )
    `).run(watchId)
  }
  const result = db.prepare(`
    UPDATE ambient_notices
    SET fingerprint = 'retired:' || message_id || ':' || fingerprint
    WHERE watch_id = ?
      AND fingerprint NOT LIKE 'retired:%'
  `).run(watchId)
  return Number(result.changes ?? 0)
}
