import type { DatabaseSync } from 'node:sqlite'
import {
  createAttemptTelemetryBuffer,
  dropHandler,
  mergeAttemptTelemetryBuffer,
  recordTelemetryDrop,
} from '../memory-pipeline-telemetry.ts'
import type { AttemptTelemetryBuffer } from '../memory-pipeline-telemetry.ts'
import { transaction } from './database.ts'
import { latestForgetRevision, suppressedSessionMessageIds } from './memory-forget-chain.ts'
import { readMemory } from './memory-items.ts'
import { applyMemoryEdits } from './memory-write.ts'
import type { MemoryEdit } from './memory-write.ts'

const live = "('queued','running','cancelling')"
const ledger = 'messages m JOIN memory_distillation q ON q.source_user_message_id=m.id'
const leaseMs = 5 * 60_000
export const windowBytes = 32 * 1024
export const defaultReviewWindowMessages = 10
export const legacyReviewWindowMessages = 30
type Trigger = 'idle' | 'turns' | 'compact' | 'consolidate'
type Job = { trigger_reason: Trigger; id: number; session_id: string; from_seq: number; to_seq: number; lease_token: number; invalid_replies: number }
type Entry = { id: string; seq: number; created_at_ms: number; text: string; reply: string | null; busy: number; suppressed: number }

export function recoverReviewSessions(db: DatabaseSync) {
  db.exec(`INSERT OR IGNORE INTO memory_review_watermarks(session_id) SELECT DISTINCT m.session_id FROM ${ledger}`)
}

export function pendingReviewSessions(db: DatabaseSync) {
  return db.prepare(`SELECT w.session_id FROM memory_review_watermarks w WHERE EXISTS
    (SELECT 1 FROM ${ledger} WHERE m.session_id=w.session_id AND m.seq>w.reviewed_through_seq)
    ORDER BY w.last_reviewed_at_ms,w.session_id`).all().map(r => String(r.session_id))
}

export function hasReviewBacklog(db: DatabaseSync, session: string, after: number) {
  return !!db.prepare(`SELECT 1 FROM ${ledger} WHERE m.session_id=? AND m.seq>? LIMIT 1`).get(session, after)
}

function windowEntries(
  db: DatabaseSync,
  session: string,
  from: number,
  to: number,
  limit = defaultReviewWindowMessages,
) {
  const suppressedIds = suppressedSessionMessageIds(db, session)
  // Batch followers and dispatched Workers share the leader's originating user message.
  const root = 'coalesce((SELECT user_message_id FROM turns WHERE id=b.leader_id),m.id)'
  return db.prepare(`WITH suppressed_messages(message_id) AS (
    SELECT value FROM json_each(?)
  ), suppressed_turns(id) AS (
    SELECT t.id FROM turns t JOIN suppressed_messages f ON t.user_message_id=f.message_id
    UNION SELECT b.leader_id FROM router_batch_members b JOIN suppressed_messages f ON b.message_id=f.message_id
  ) SELECT m.id,m.seq,m.created_at_ms AS created_at_ms,CASE WHEN f.message_id IS NULL THEN m.text ELSE '' END AS text,
    f.message_id IS NOT NULL AS suppressed,
    EXISTS (SELECT 1 FROM turns t WHERE t.session_id=m.session_id AND
      (t.user_message_id=${root} OR t.id=m.turn_id OR t.user_message_id=m.id) AND t.execution_status IN ${live}) AS busy,
    CASE WHEN f.message_id IS NULL THEN coalesce((SELECT a.text FROM messages a JOIN turns t ON t.id=a.turn_id
      WHERE a.session_id=m.session_id AND a.role='assistant' AND coalesce(a.kind,'')<>'receipt'
        AND t.id NOT IN suppressed_turns
        AND (t.user_message_id=${root} OR t.id=m.turn_id) AND a.seq>m.seq ORDER BY a.seq DESC LIMIT 1),
      (SELECT CASE WHEN a.role='assistant' AND coalesce(a.kind,'')<>'receipt' AND (a.turn_id IS NULL OR a.turn_id NOT IN suppressed_turns) THEN a.text END
       FROM messages a WHERE a.session_id=m.session_id AND a.seq<m.seq ORDER BY a.seq DESC LIMIT 1)) END AS reply
    FROM ${ledger} LEFT JOIN router_batch_members b ON b.message_id=m.id
    LEFT JOIN suppressed_messages f ON f.message_id=m.id
    WHERE m.session_id=? AND m.seq>? AND m.seq<=? ORDER BY m.seq LIMIT ?`).all(JSON.stringify(suppressedIds), session, from, to, limit) as Entry[]
}

function pack(rows: Entry[]) {
  let bytes = 0
  const messages: { id: string; seq: number; createdAtMs: number; text: string; reply: string; suppressed: number; replyBytes: number }[] = []
  for (const row of rows) {
    if (row.busy) break
    const reply = row.reply ?? ''
    const textSize = Buffer.byteLength(row.text)
    const replySize = Math.min(1024, Buffer.byteLength(reply))
    if (messages.length && bytes + textSize + replySize > windowBytes) break
    const replyBytes = Math.max(0, Math.min(replySize, windowBytes - bytes - textSize))
    // Preserve full strings until redaction so a byte cutoff never exposes part of a credential.
    messages.push({ id: row.id, seq: row.seq, createdAtMs: Number(row.created_at_ms), text: row.text, reply, suppressed: row.suppressed, replyBytes })
    bytes += textSize + replyBytes
  }
  return messages
}

function idle(db: DatabaseSync, session: string, now: number) {
  return !db.prepare(`SELECT 1 FROM turns WHERE session_id=? AND execution_status IN ${live} LIMIT 1`).get(session)
    && Number(db.prepare(`SELECT max(coalesce((SELECT max(created_at_ms) FROM messages WHERE session_id=?),0),
      coalesce((SELECT max(ended_at_ms) FROM turns WHERE session_id=?),0),
      coalesce((SELECT last_active_at_ms FROM task_threads WHERE session_id=?),0)) AS at`).get(session, session, session)?.at) <= now - 600_000
}

function completedWindow(
  db: DatabaseSync,
  session: string,
  from: number,
  upper = Number.MAX_SAFE_INTEGER,
  limit = defaultReviewWindowMessages,
) {
  const messages = pack(windowEntries(db, session, from, upper, limit))
  const last = messages.at(-1)?.seq
  if (!last) return
  // Include the completed reply in the timeline boundary, never jump over another ledger entry.
  const boundary = db.prepare(`SELECT coalesce((SELECT min(m.seq)-1 FROM ${ledger} WHERE m.session_id=? AND m.seq>?),
    (SELECT max(seq) FROM messages WHERE session_id=?)) AS seq`).get(session, last, session)
  return { to: Math.min(upper, Number(boundary?.seq)), messages }
}

function enqueueWindow(db: DatabaseSync, session: string, from: number, to: number, reason: Trigger, now: number) {
  db.prepare(`INSERT INTO memory_review_jobs(session_id,from_seq,to_seq,trigger_reason,status,created_at_ms,updated_at_ms)
    VALUES(?,?,?,?,'pending',?,?)`).run(session, from, to, reason, now, now)
}

export function claimReview(db: DatabaseSync, session: string, now: number, requested?: 'compact' | 'consolidate' | 'turns') {
  return transaction(db, () => {
    const from = Number(db.prepare('SELECT reviewed_through_seq FROM memory_review_watermarks WHERE session_id=?').get(session)?.reviewed_through_seq)
    if (!Number.isSafeInteger(from)) return
    let open = db.prepare("SELECT * FROM memory_review_jobs WHERE session_id=? AND status IN ('pending','running')").get(session)
    if (open?.status === 'running' && Number(open.lease_until_ms) > now) return
    if (open && open.from_seq !== from) {
      db.prepare("UPDATE memory_review_jobs SET status='skipped',lease_until_ms=NULL,updated_at_ms=? WHERE id=?").run(now, open.id!)
      open = undefined
    }
    const threshold = !open && !requested && db.prepare(`SELECT 1 FROM ${ledger}
      WHERE m.session_id=? AND m.seq>? LIMIT 1 OFFSET ?`).get(session, from, defaultReviewWindowMessages - 1)
    const reason: Trigger | undefined = requested ?? (threshold ? 'turns' : !open && idle(db, session, now) ? 'idle' : undefined)
    if (!open && !reason) return
    const range = completedWindow(
      db,
      session,
      from,
      Number(open?.to_seq ?? Number.MAX_SAFE_INTEGER),
      open ? legacyReviewWindowMessages : defaultReviewWindowMessages,
    )
    if (!range || (open && range.to !== open.to_seq)) return
    const { to, messages } = range
    if (!open) enqueueWindow(db, session, from, to, reason!, now)
    const job = db.prepare(`UPDATE memory_review_jobs SET status='running',lease_token=lease_token+1,
      attempts=attempts+1,lease_until_ms=?,updated_at_ms=? WHERE session_id=? AND status IN ('running','pending') RETURNING *`)
      .get(now + leaseMs, now, session) as Job
    const thread = db.prepare('SELECT title,cwd FROM task_threads WHERE session_id=?').get(session)
    const events = db.prepare(`SELECT e.op,i.handle,s.handle AS successor,e.bucket,e.author_kind FROM memory_events e JOIN memory_items i ON i.id=e.item_id
      LEFT JOIN memory_items s ON s.id=e.successor_id
      JOIN turns t ON t.id=e.author_turn_id JOIN messages m ON m.id=t.user_message_id
      WHERE e.session_id=? AND m.seq>? AND m.seq<=? ORDER BY e.id`).all(session, from, to)
    return {
      job,
      messages: messages.filter(m => !m.suppressed),
      thread,
      events,
      memory: readMemory(db),
      forgetRevision: latestForgetRevision(db),
      backlog: hasReviewBacklog(db, session, to),
    }
  })
}

export function releaseReview(db: DatabaseSync, job: Job, now: number) {
  db.prepare(`UPDATE memory_review_jobs SET status='pending',lease_until_ms=NULL,updated_at_ms=?
    WHERE id=? AND lease_token=? AND status='running'`).run(now, job.id, job.lease_token)
}

function bindReviewSources(
  edits: readonly MemoryEdit[],
  validIds: ReadonlySet<string>,
  singleMessageId?: string,
  telemetry?: AttemptTelemetryBuffer,
): MemoryEdit[] {
  return edits.flatMap<MemoryEdit>(edit => {
    if (!('content' in edit)) return [edit]
    if (edit.sourceMessageIds?.length) {
      const valid = [...new Set(edit.sourceMessageIds.filter(id => validIds.has(id)))]
      if (!valid.length) {
        recordTelemetryDrop(telemetry, 'review_invalid_source_ids')
        return []
      }
      return [{ ...edit, sourceMessageIds: valid, relearnOverride: undefined }]
    }
    if (edit.op === 'add' && singleMessageId) {
      return [{ ...edit, sourceMessageIds: [singleMessageId], relearnOverride: undefined }]
    }
    return [{ ...edit, sourceMessageIds: [], relearnOverride: undefined }]
  })
}

export type Review = NonNullable<ReturnType<typeof claimReview>>
export function finishReview(db: DatabaseSync, window: Review, edits: readonly MemoryEdit[] | 'invalid',
  now: number, redact: (text: string) => string, telemetry?: AttemptTelemetryBuffer) {
  const { job } = window
  const validIds = new Set(window.messages.map(m => m.id))
  const singleMessageId = window.messages.length === 1 ? window.messages[0]!.id : undefined
  const txBuffer = createAttemptTelemetryBuffer()
  const boundEdits = edits === 'invalid' ? [] : bindReviewSources(edits, validIds, singleMessageId, txBuffer)
  return transaction(db, () => {
    if (!db.prepare(`SELECT 1 FROM memory_review_jobs WHERE id=? AND lease_token=? AND status='running'
      AND lease_until_ms>?`).get(job.id, job.lease_token, now)) return 'lost'
    const result = applyMemoryEdits(db, boundEdits, {
      snapshotRevision: window.memory.revision,
      guardForgetRevision: window.forgetRevision,
      now,
      redact,
      author: { kind: 'reviewer', sessionId: job.session_id },
      onDrop: dropHandler(txBuffer),
    })
    if (result.status === 'forgotten' || edits === 'invalid') {
      const invalid = edits === 'invalid' && result.status !== 'forgotten' ? job.invalid_replies + 1 : 0
      db.prepare('UPDATE memory_review_jobs SET invalid_replies=? WHERE id=?').run(invalid, job.id)
      if (invalid < 2) {
        releaseReview(db, job, now)
        return 'retry'
      }
    }
    const changed = db.prepare(`UPDATE memory_review_watermarks SET reviewed_through_seq=?,last_reviewed_at_ms=?
      WHERE session_id=? AND reviewed_through_seq=?`).run(job.to_seq, now, job.session_id, job.from_seq)
    if (!changed.changes) throw new Error('memory_review_watermark_conflict')
    db.prepare('UPDATE memory_review_jobs SET status=?,lease_until_ms=NULL,updated_at_ms=? WHERE id=?')
      .run(edits === 'invalid' ? 'skipped' : 'completed', now, job.id)
    if (window.backlog) {
      const next = completedWindow(db, job.session_id, job.to_seq)
      if (next) enqueueWindow(db, job.session_id, job.to_seq, next.to, job.trigger_reason, now)
    }
    if (edits === 'invalid') return 'skipped'
    if (Number(changed.changes) > 0) txBuffer.watermarksAdvanced += 1
    if (telemetry) mergeAttemptTelemetryBuffer(telemetry, txBuffer)
    return result.applied
  })
}
