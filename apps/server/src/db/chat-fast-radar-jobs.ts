import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { getAmbientGrant } from './ambient.ts'
import { readChatRadarResumedAtMs } from './chat-dream-corpus.ts'
import { anyForgottenSessionMessageIds, suppressedMessageFilter } from './context-suppression.ts'
import { transaction } from './database.ts'
import { CHAT_AMBIENT_GRANT_ID } from './migration-chat-dream-radar.ts'
import { chatFastRadarSchemaAvailable } from './migration-chat-fast-radar.ts'

export const chatFastRadarLeaseMs = 5 * 60_000
export const chatFastRadarRetryBackoffMs = 60_000
export const chatFastRadarMaxRetries = 5
export const chatFastRadarStaleTtlMs = 24 * 3_600_000
export const chatFastRadarTerminalRetentionMs = 7 * 86_400_000

export type ChatFastRadarJob = {
  id: string
  sessionId: string
  seqStart: number
  seqEnd: number
  retryCount: number
  leaseToken: string
  leaseUntilMs: number
}

export type ChatFastRadarWindowMessage = {
  id: string
  seq: number
  createdAtMs: number
  text: string
}

function readRadarDreamedThroughSeq(db: DatabaseSync, sessionId: string): number {
  const row = db.prepare('SELECT radar_dreamed_through_seq FROM memory_review_watermarks WHERE session_id = ?')
    .get(sessionId) as { radar_dreamed_through_seq?: number } | undefined
  return Number(row?.radar_dreamed_through_seq ?? 0)
}

function listEligibleFastHumanRows(
  db: DatabaseSync,
  sessionId: string,
  seqStart: number,
  seqEnd: number,
  resumedAtMs: number,
  strictForgotten: ReadonlySet<string>,
): ChatFastRadarWindowMessage[] {
  if (seqEnd <= seqStart) return []
  const msgFilter = suppressedMessageFilter(db, 'm')
  const rows = db.prepare(`
    SELECT m.id, m.seq, m.created_at_ms, m.text
    FROM messages m
    JOIN memory_distillation q ON q.source_user_message_id = m.id
    WHERE m.session_id = ?
      AND m.seq > ?
      AND m.seq <= ?
      AND (? <= 0 OR m.created_at_ms >= ?)
      ${msgFilter}
    ORDER BY m.seq ASC
  `).all(sessionId, seqStart, seqEnd, resumedAtMs, resumedAtMs) as Array<{
    id: string
    seq: number
    created_at_ms: number
    text: string
  }>
  return rows
    .filter((row) => !strictForgotten.has(String(row.id)))
    .map((row) => ({
      id: String(row.id),
      seq: Number(row.seq),
      createdAtMs: Number(row.created_at_ms),
      text: String(row.text),
    }))
}

function hasEligibleFastHumanMessages(
  db: DatabaseSync,
  sessionId: string,
  seqStart: number,
  seqEnd: number,
  resumedAtMs: number,
  strictForgotten: ReadonlySet<string>,
): boolean {
  if (seqEnd <= seqStart) return false
  const msgFilter = suppressedMessageFilter(db, 'm')
  const rows = db.prepare(`
    SELECT m.id
    FROM messages m
    JOIN memory_distillation q ON q.source_user_message_id = m.id
    WHERE m.session_id = ?
      AND m.seq > ?
      AND m.seq <= ?
      AND (? <= 0 OR m.created_at_ms >= ?)
      ${msgFilter}
    ORDER BY m.seq ASC
  `).all(sessionId, seqStart, seqEnd, resumedAtMs, resumedAtMs) as Array<{ id: string }>
  return rows.some((row) => !strictForgotten.has(String(row.id)))
}

export function enqueueChatFastRadarJob(
  db: DatabaseSync,
  params: { sessionId: string; seqStart: number; seqEnd: number; now: number },
): boolean {
  if (!chatFastRadarSchemaAvailable(db)) return false
  if (params.seqStart < 0 || params.seqEnd <= params.seqStart) return false
  if (!getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)?.enabled) return false

  const radarDreamedSeq = readRadarDreamedThroughSeq(db, params.sessionId)
  const effectiveStart = Math.max(params.seqStart, radarDreamedSeq)
  if (params.seqEnd <= effectiveStart) return false

  const resumedAtMs = readChatRadarResumedAtMs(db)
  const strictForgotten = anyForgottenSessionMessageIds(db, params.sessionId)
  if (!hasEligibleFastHumanMessages(db, params.sessionId, effectiveStart, params.seqEnd, resumedAtMs, strictForgotten)) {
    return false
  }

  const inserted = db.prepare(`
    INSERT OR IGNORE INTO chat_fast_radar_jobs (
      id, session_id, seq_start, seq_end, status, retry_count,
      lease_token, lease_until_ms, next_attempt_at_ms, created_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, 'pending', 0, NULL, NULL, 0, ?, ?)
  `).run(randomUUID(), params.sessionId, effectiveStart, params.seqEnd, params.now, params.now)
  return Number(inserted.changes ?? 0) > 0
}

export function hasPendingChatFastRadarJobs(db: DatabaseSync, now: number): boolean {
  if (!chatFastRadarSchemaAvailable(db)) return false
  if (!getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)?.enabled) return false
  return Boolean(db.prepare(`
    SELECT 1 FROM chat_fast_radar_jobs
    WHERE (status = 'pending' AND next_attempt_at_ms <= ?)
       OR (status = 'running' AND lease_until_ms <= ?)
    LIMIT 1
  `).get(now, now))
}

export function claimChatFastRadarJob(db: DatabaseSync, now: number): ChatFastRadarJob | undefined {
  if (!chatFastRadarSchemaAvailable(db)) return undefined
  return transaction(db, () => {
    if (!getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)?.enabled) return undefined

    db.prepare(`
      UPDATE chat_fast_radar_jobs
      SET status = 'superseded', lease_token = NULL, lease_until_ms = NULL, updated_at_ms = ?
      WHERE status IN ('pending', 'running') AND created_at_ms <= ?
    `).run(now, now - chatFastRadarStaleTtlMs)

    db.prepare(`
      UPDATE chat_fast_radar_jobs
      SET status = 'superseded', lease_token = NULL, lease_until_ms = NULL, updated_at_ms = ?
      WHERE status IN ('pending', 'running')
        AND EXISTS (
          SELECT 1 FROM memory_review_watermarks w
          WHERE w.session_id = chat_fast_radar_jobs.session_id
            AND chat_fast_radar_jobs.seq_end <= w.radar_dreamed_through_seq
        )
    `).run(now)

    db.prepare(`
      DELETE FROM chat_fast_radar_jobs
      WHERE status IN ('completed', 'superseded', 'failed') AND updated_at_ms <= ?
    `).run(now - chatFastRadarTerminalRetentionMs)

    const candidate = db.prepare(`
      SELECT id, session_id, seq_start, seq_end, retry_count
      FROM chat_fast_radar_jobs
      WHERE (status = 'pending' AND next_attempt_at_ms <= ?)
         OR (status = 'running' AND lease_until_ms <= ?)
      ORDER BY created_at_ms ASC, id ASC
      LIMIT 1
    `).get(now, now) as {
      id: string
      session_id: string
      seq_start: number
      seq_end: number
      retry_count: number
    } | undefined
    if (!candidate) return undefined

    const leaseToken = randomUUID()
    const leaseUntilMs = now + chatFastRadarLeaseMs
    const claimed = db.prepare(`
      UPDATE chat_fast_radar_jobs
      SET status = 'running',
          lease_token = ?,
          lease_until_ms = ?,
          updated_at_ms = ?
      WHERE id = ?
        AND ((status = 'pending' AND next_attempt_at_ms <= ?) OR (status = 'running' AND lease_until_ms <= ?))
    `).run(leaseToken, leaseUntilMs, now, candidate.id, now, now)
    if (Number(claimed.changes ?? 0) !== 1) return undefined

    return {
      id: String(candidate.id),
      sessionId: String(candidate.session_id),
      seqStart: Number(candidate.seq_start),
      seqEnd: Number(candidate.seq_end),
      retryCount: Number(candidate.retry_count),
      leaseToken,
      leaseUntilMs,
    }
  })
}

export function loadChatFastRadarJobWindow(
  db: DatabaseSync,
  job: Pick<ChatFastRadarJob, 'sessionId' | 'seqStart' | 'seqEnd'>,
): { grantEnabled: boolean; messages: ChatFastRadarWindowMessage[] } {
  if (!getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)?.enabled) {
    return { grantEnabled: false, messages: [] }
  }
  const radarDreamedSeq = readRadarDreamedThroughSeq(db, job.sessionId)
  const effectiveStart = Math.max(job.seqStart, radarDreamedSeq)
  if (job.seqEnd <= effectiveStart) {
    return { grantEnabled: true, messages: [] }
  }
  const resumedAtMs = readChatRadarResumedAtMs(db)
  const strictForgotten = anyForgottenSessionMessageIds(db, job.sessionId)
  const messages = listEligibleFastHumanRows(db, job.sessionId, effectiveStart, job.seqEnd, resumedAtMs, strictForgotten)
  return { grantEnabled: true, messages }
}

export function completeChatFastRadarJob(
  db: DatabaseSync,
  job: Pick<ChatFastRadarJob, 'id' | 'leaseToken'>,
  status: 'completed' | 'superseded',
  now: number,
): boolean {
  if (!chatFastRadarSchemaAvailable(db)) return false
  const res = db.prepare(`
    UPDATE chat_fast_radar_jobs
    SET status = ?, lease_token = NULL, lease_until_ms = NULL, updated_at_ms = ?
    WHERE id = ? AND status = 'running' AND lease_token = ? AND lease_until_ms > ?
  `).run(status, now, job.id, job.leaseToken, now)
  return Number(res.changes ?? 0) === 1
}

export function releaseChatFastRadarJob(
  db: DatabaseSync,
  job: Pick<ChatFastRadarJob, 'id' | 'leaseToken'>,
  now: number,
  nextAttemptAtMs = now,
): boolean {
  if (!chatFastRadarSchemaAvailable(db)) return false
  const res = db.prepare(`
    UPDATE chat_fast_radar_jobs
    SET status = 'pending', lease_token = NULL, lease_until_ms = NULL, next_attempt_at_ms = ?, updated_at_ms = ?
    WHERE id = ? AND status = 'running' AND lease_token = ? AND lease_until_ms > ?
  `).run(nextAttemptAtMs, now, job.id, job.leaseToken, now)
  return Number(res.changes ?? 0) === 1
}

export function failOrRetryChatFastRadarJob(
  db: DatabaseSync,
  job: Pick<ChatFastRadarJob, 'id' | 'leaseToken' | 'retryCount'>,
  now: number,
  options?: { backoffMs?: number; maxRetries?: number },
): 'retried' | 'failed' | 'lost' {
  if (!chatFastRadarSchemaAvailable(db)) return 'lost'
  const maxRetries = options?.maxRetries ?? chatFastRadarMaxRetries
  const nextRetry = job.retryCount + 1
  if (nextRetry > maxRetries) {
    const res = db.prepare(`
      UPDATE chat_fast_radar_jobs
      SET status = 'failed', retry_count = ?, lease_token = NULL, lease_until_ms = NULL, updated_at_ms = ?
      WHERE id = ? AND status = 'running' AND lease_token = ? AND lease_until_ms > ?
    `).run(nextRetry, now, job.id, job.leaseToken, now)
    return Number(res.changes ?? 0) === 1 ? 'failed' : 'lost'
  }
  const backoffMs = options?.backoffMs ?? chatFastRadarRetryBackoffMs
  const res = db.prepare(`
    UPDATE chat_fast_radar_jobs
    SET status = 'pending', retry_count = ?, lease_token = NULL, lease_until_ms = NULL,
        next_attempt_at_ms = ?, updated_at_ms = ?
    WHERE id = ? AND status = 'running' AND lease_token = ? AND lease_until_ms > ?
  `).run(nextRetry, now + backoffMs, now, job.id, job.leaseToken, now)
  return Number(res.changes ?? 0) === 1 ? 'retried' : 'lost'
}

export function reconcileChatFastRadarJobsThroughSeq(
  db: DatabaseSync,
  sessionId: string,
  toSeq: number,
  now: number,
): void {
  if (!chatFastRadarSchemaAvailable(db)) return

  db.prepare(`
    UPDATE chat_fast_radar_jobs
    SET status = 'superseded', lease_token = NULL, lease_until_ms = NULL, updated_at_ms = ?
    WHERE session_id = ? AND status IN ('pending', 'running') AND seq_end <= ?
  `).run(now, sessionId, toSeq)

  const partials = db.prepare(`
    SELECT id, seq_start, seq_end
    FROM chat_fast_radar_jobs
    WHERE session_id = ? AND status IN ('pending', 'running') AND seq_start < ? AND seq_end > ?
    ORDER BY seq_start ASC, seq_end ASC, id ASC
  `).all(sessionId, toSeq, toSeq) as Array<{ id: string; seq_start: number; seq_end: number }>

  if (partials.length === 0) return

  const resumedAtMs = readChatRadarResumedAtMs(db)
  const strictForgotten = anyForgottenSessionMessageIds(db, sessionId)
  const supersedeStmt = db.prepare(`
    UPDATE chat_fast_radar_jobs
    SET status = 'superseded', lease_token = NULL, lease_until_ms = NULL, updated_at_ms = ?
    WHERE id = ?
  `)
  const duplicateActiveStmt = db.prepare(`
    SELECT 1 FROM chat_fast_radar_jobs
    WHERE session_id = ? AND seq_start = ? AND seq_end = ? AND status IN ('pending', 'running') AND id <> ?
    LIMIT 1
  `)
  const trimStmt = db.prepare(`
    UPDATE chat_fast_radar_jobs
    SET seq_start = ?, status = 'pending', lease_token = NULL, lease_until_ms = NULL, updated_at_ms = ?
    WHERE id = ?
  `)

  for (const job of partials) {
    const seqEnd = Number(job.seq_end)
    if (!hasEligibleFastHumanMessages(db, sessionId, toSeq, seqEnd, resumedAtMs, strictForgotten)) {
      supersedeStmt.run(now, job.id)
      continue
    }
    if (duplicateActiveStmt.get(sessionId, toSeq, seqEnd, job.id)) {
      supersedeStmt.run(now, job.id)
      continue
    }
    trimStmt.run(toSeq, now, job.id)
  }
}

export function sweepForgottenChatFastRadarJobs(db: DatabaseSync, now: number): void {
  if (!chatFastRadarSchemaAvailable(db)) return

  db.prepare(`
    UPDATE chat_fast_radar_jobs
    SET status = 'pending', lease_token = NULL, lease_until_ms = NULL, updated_at_ms = ?
    WHERE status = 'running'
  `).run(now)

  const pending = db.prepare(`
    SELECT id, session_id, seq_start, seq_end
    FROM chat_fast_radar_jobs
    WHERE status = 'pending'
  `).all() as Array<{ id: string; session_id: string; seq_start: number; seq_end: number }>

  if (pending.length === 0) return

  const resumedAtMs = readChatRadarResumedAtMs(db)
  const forgottenBySession = new Map<string, Set<string>>()
  const watermarkBySession = new Map<string, number>()
  const deleteStmt = db.prepare('DELETE FROM chat_fast_radar_jobs WHERE id = ?')

  for (const row of pending) {
    const sessionId = String(row.session_id)
    let strictForgotten = forgottenBySession.get(sessionId)
    if (!strictForgotten) {
      strictForgotten = anyForgottenSessionMessageIds(db, sessionId)
      forgottenBySession.set(sessionId, strictForgotten)
    }
    let radarSeq = watermarkBySession.get(sessionId)
    if (radarSeq === undefined) {
      radarSeq = readRadarDreamedThroughSeq(db, sessionId)
      watermarkBySession.set(sessionId, radarSeq)
    }
    const effectiveStart = Math.max(Number(row.seq_start), radarSeq)
    if (!hasEligibleFastHumanMessages(db, sessionId, effectiveStart, Number(row.seq_end), resumedAtMs, strictForgotten)) {
      deleteStmt.run(row.id)
    }
  }
}
