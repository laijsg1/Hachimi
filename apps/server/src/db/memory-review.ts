import type { DatabaseSync } from 'node:sqlite'
import type { MemoryItem } from '@hachimi/protocol'
import type { MemoryTier, TieredMemoryBudgets } from '../memory-format.ts'
import {
  createAttemptTelemetryBuffer,
  dropHandler,
  mergeAttemptTelemetryBuffer,
  recordMemoriesReinforced,
  recordTelemetryDrop,
} from '../memory-pipeline-telemetry.ts'
import type { AttemptTelemetryBuffer } from '../memory-pipeline-telemetry.ts'
import {
  anyForgottenSessionMessageIds,
  batchHasForgottenOrSuppressedMemberSql,
  contaminatedSteerRootSql,
  isSharedBatchAssistantSuppressed,
  suppressedMessageFilter,
} from './context-suppression.ts'
import { enqueueChatFastRadarJob } from './chat-fast-radar-jobs.ts'
import { exactGuardIdentityMatches } from './chat-dream-forget.ts'
import { transaction } from './database.ts'
import { latestForgetRevision, suppressedSessionMessageIds } from './memory-forget-chain.ts'
import { readTieredMemory } from './memory-items.ts'
import {
  markMemoryPressureReliefNeeded,
  preserveBudgetBlockedAddsInTx,
} from './memory-tier-helpers.ts'
import type { DeferredBudgetAddCandidate } from './memory-tier-helpers.ts'
import {
  applyObservationCommitOps,
  expireStaleMemoryObservations,
  forgetMemoryObservationInTx,
  listVisibleMemoryObservations,
  maxVisibleObservationsForNeon,
  verifyObservationPromotionsBeforeNonForgetEdits,
} from './memory-observations.ts'
import type { MemoryObservationRecord, ObservationCommitOp, ObservationPromoteSnapshot } from './memory-observations.ts'
import { applyMemoryEdits } from './memory-write.ts'
import type { BeforeForgetCascadeContext, BeforeNonForgetEditsContext, MemoryEdit } from './memory-write.ts'

const live = "('queued','running','cancelling')"
const ledger = 'messages m JOIN memory_distillation q ON q.source_user_message_id=m.id'
const leaseMs = 5 * 60_000
export const windowBytes = 32 * 1024
export const defaultReviewWindowMessages = 10
export const legacyReviewWindowMessages = 30
// Context-budget allocation threshold ONLY (not semantic filtering): short confirmations/corrections get wider assistant disambiguation budgets.
export const shortHumanByteThreshold = 180
export const defaultPrecedingAssistantBytes = 800
export const shortHumanPrecedingAssistantBytes = 1600
export const defaultReplyAssistantBytes = 1024
export const shortHumanReplyAssistantBytes = 1536
export const maxReadOnlyPriorTurns = 3
export const maxPriorContextHumanBytes = 512
export const maxPriorContextAssistantBytes = 800
export const maxPriorContextTotalBytes = 4096

type Trigger = 'idle' | 'turns' | 'compact' | 'consolidate'
type Job = { trigger_reason: Trigger; id: number; session_id: string; from_seq: number; to_seq: number; lease_token: number; invalid_replies: number }
type Entry = {
  id: string
  seq: number
  created_at_ms: number
  text: string
  turn_id: string | null
  root_id: string
  batch_leader_id: string | null
  suppressed: number
  busy: number
  preceding_id: string | null
  preceding_text: string | null
  reply_id: string | null
  reply_text: string | null
}

export type PriorReviewContextTurn = {
  seq: number
  createdAtMs: number
  human: string
  assistant: string
}

export type ReviewMessage = {
  id: string
  seq: number
  createdAtMs: number
  text: string
  reply: string
  suppressed: number
  replyBytes: number
  precedingAssistant?: string
  precedingAssistantBytes?: number
  precedingAssistantId?: string | null
  replyAssistant?: string
  replyAssistantId?: string | null
}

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

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table))
}

function nonAmbientAssistantFilter(db: DatabaseSync, alias = 'a'): string {
  const clauses: string[] = []
  if (tableExists(db, 'ambient_notices')) {
    clauses.push(`NOT EXISTS (SELECT 1 FROM ambient_notices n WHERE n.message_id = ${alias}.id)`)
  }
  if (tableExists(db, 'ambient_alerts')) {
    clauses.push(`NOT EXISTS (SELECT 1 FROM ambient_alerts al WHERE al.message_id = ${alias}.id)`)
  }
  return clauses.length ? `\n  AND ${clauses.join('\n  AND ')}` : ''
}

function isMessageTaintedForUnattachedReply(
  db: DatabaseSync,
  messageId: string,
  strictForgottenIds: ReadonlySet<string>,
): boolean {
  if (strictForgottenIds.has(messageId)) return true
  const steerPred = contaminatedSteerRootSql(db, '?')
  const batchPred = batchHasForgottenOrSuppressedMemberSql(db, '?')
  if (steerPred === '1 = 1' || batchPred === '1 = 1') return true
  const parts: string[] = []
  const args: string[] = []
  if (steerPred !== '0 = 1') {
    parts.push(steerPred)
    args.push(messageId)
  }
  if (batchPred !== '0 = 1') {
    parts.push(batchPred)
    args.push(messageId)
  }
  if (!parts.length) return false
  return Boolean(db.prepare(`SELECT 1 WHERE ${parts.join(' OR ')}`).get(...args))
}

function findPrecedingAssistant(
  db: DatabaseSync,
  session: string,
  seq: number,
  strictForgottenIds: ReadonlySet<string>,
  nonAmbient: string,
): { id: string | null; text: string } {
  const prev = db.prepare(`
    SELECT a.id, a.seq, a.text, a.turn_id
    FROM messages a
    WHERE a.session_id = ?
      AND a.seq < ?
      AND a.role = 'assistant'
      AND coalesce(a.kind, '') <> 'receipt'
      ${nonAmbient}
    ORDER BY a.seq DESC
    LIMIT 1
  `).get(session, seq) as { id: string; seq: number; text: string; turn_id: string | null } | undefined
  if (!prev) return { id: null, text: '' }
  if (isSharedBatchAssistantSuppressed(db, String(prev.id))) return { id: null, text: '' }
  if (prev.turn_id === null) {
    const prevUser = db.prepare(`
      SELECT m.id
      FROM messages m
      WHERE m.session_id = ? AND m.seq < ? AND m.role = 'user'
      ORDER BY m.seq DESC
      LIMIT 1
    `).get(session, Number(prev.seq)) as { id?: string } | undefined
    if (prevUser?.id && isMessageTaintedForUnattachedReply(db, String(prevUser.id), strictForgottenIds)) {
      return { id: null, text: '' }
    }
  }
  return { id: String(prev.id), text: String(prev.text) }
}

function findReplyAssistant(
  db: DatabaseSync,
  session: string,
  messageId: string,
  seq: number,
  turnId: string | null,
  rootId: string,
  batchLeaderId: string | null,
  strictForgottenIds: ReadonlySet<string>,
  nonAmbient: string,
  hasRouterBatches: boolean,
): { id: string | null; text: string } {
  if (strictForgottenIds.has(messageId)) return { id: null, text: '' }
  const nextUser = db.prepare(`
    SELECT min(m.seq) AS next_seq
    FROM messages m
    WHERE m.session_id = ? AND m.role = 'user' AND m.seq > ?
  `).get(session, seq) as { next_seq?: number | null } | undefined
  const upperSeq = typeof nextUser?.next_seq === 'number' ? nextUser.next_seq : Number.MAX_SAFE_INTEGER
  const batchReplyClause = hasRouterBatches && batchLeaderId
    ? 'OR EXISTS (SELECT 1 FROM router_batches rb WHERE rb.leader_id = ? AND rb.reply_id = a.id)'
    : ''
  const sql = `
    SELECT a.id, a.text, a.turn_id
    FROM messages a
    LEFT JOIN turns t ON t.id = a.turn_id
    WHERE a.session_id = ?
      AND a.role = 'assistant'
      AND coalesce(a.kind, '') <> 'receipt'
      ${nonAmbient}
      AND a.seq > ?
      AND (
        (a.turn_id IS NOT NULL AND (t.user_message_id = ? OR t.user_message_id = ? OR a.turn_id = ? OR a.turn_id = ?))
        OR (a.turn_id IS NULL AND a.seq < ?)
        ${batchReplyClause}
      )
    ORDER BY a.seq DESC
    LIMIT 1
  `
  const params: (string | number | null)[] = [
    session,
    seq,
    rootId,
    messageId,
    turnId,
    batchLeaderId,
    upperSeq,
    ...(hasRouterBatches && batchLeaderId ? [batchLeaderId] : []),
  ]
  const replyRow = db.prepare(sql).get(...params) as { id: string; text: string; turn_id: string | null } | undefined
  if (!replyRow) return { id: null, text: '' }
  if (isSharedBatchAssistantSuppressed(db, String(replyRow.id))) return { id: null, text: '' }
  if (replyRow.turn_id === null && isMessageTaintedForUnattachedReply(db, messageId, strictForgottenIds)) {
    return { id: null, text: '' }
  }
  return { id: String(replyRow.id), text: String(replyRow.text) }
}

function windowEntries(
  db: DatabaseSync,
  session: string,
  from: number,
  to: number,
  limit = defaultReviewWindowMessages,
): Entry[] {
  const suppressedIds = suppressedSessionMessageIds(db, session)
  const strictForgottenIds = anyForgottenSessionMessageIds(db, session)
  const nonAmbient = nonAmbientAssistantFilter(db, 'a')
  const hasRouterBatches = tableExists(db, 'router_batches')
  // Batch followers and dispatched Workers share the leader's originating user message.
  const root = 'coalesce((SELECT user_message_id FROM turns WHERE id=b.leader_id),m.id)'
  const rows = db.prepare(`WITH suppressed_messages(message_id) AS (
    SELECT value FROM json_each(?)
  ) SELECT m.id,m.seq,m.created_at_ms AS created_at_ms,CASE WHEN f.message_id IS NULL THEN m.text ELSE '' END AS text,
    m.turn_id, ${root} AS root_id, b.leader_id AS batch_leader_id,
    f.message_id IS NOT NULL AS suppressed,
    EXISTS (SELECT 1 FROM turns t WHERE t.session_id=m.session_id AND
      (t.user_message_id=${root} OR t.id=m.turn_id OR t.user_message_id=m.id) AND t.execution_status IN ${live}) AS busy
    FROM ${ledger} LEFT JOIN router_batch_members b ON b.message_id=m.id
    LEFT JOIN suppressed_messages f ON f.message_id=m.id
    WHERE m.session_id=? AND m.seq>? AND m.seq<=? ORDER BY m.seq LIMIT ?`).all(
    JSON.stringify(suppressedIds),
    session,
    from,
    to,
    limit,
  ) as Array<{
    id: string
    seq: number
    created_at_ms: number
    text: string
    turn_id: string | null
    root_id: string
    batch_leader_id: string | null
    suppressed: number
    busy: number
  }>

  return rows.map((row) => {
    if (row.suppressed || row.busy) {
      return {
        ...row,
        preceding_id: null,
        preceding_text: null,
        reply_id: null,
        reply_text: null,
      }
    }
    const preceding = findPrecedingAssistant(db, session, Number(row.seq), strictForgottenIds, nonAmbient)
    const reply = findReplyAssistant(
      db,
      session,
      String(row.id),
      Number(row.seq),
      row.turn_id,
      String(row.root_id),
      row.batch_leader_id,
      strictForgottenIds,
      nonAmbient,
      hasRouterBatches,
    )
    return {
      ...row,
      preceding_id: preceding.id,
      preceding_text: preceding.text,
      reply_id: reply.id,
      reply_text: reply.text,
    }
  })
}

function shrinkAllocationsToBudget(targets: readonly number[], budget: number): number[] {
  const total = targets.reduce((sum, n) => sum + n, 0)
  if (total <= budget) return [...targets]
  if (budget <= 0) return targets.map(() => 0)
  const scaled = targets.map(t => Math.floor((t * budget) / total))
  let remainder = budget - scaled.reduce((sum, n) => sum + n, 0)
  for (let i = 0; i < scaled.length && remainder > 0; i++) {
    if (scaled[i]! < targets[i]!) {
      scaled[i] = scaled[i]! + 1
      remainder--
    }
  }
  return scaled
}

function buildReviewMessage(
  row: Entry,
  replyBytes: number,
  precedingAssistantBytes: number,
): ReviewMessage {
  const reply = row.suppressed ? '' : (row.reply_text ?? '')
  const preceding = row.suppressed ? '' : (row.preceding_text ?? '')
  // Preserve full strings until redaction so a byte cutoff never exposes part of a credential.
  return {
    id: row.id,
    seq: row.seq,
    createdAtMs: Number(row.created_at_ms),
    text: row.text,
    reply,
    suppressed: row.suppressed,
    replyBytes,
    precedingAssistant: preceding,
    precedingAssistantBytes,
    precedingAssistantId: row.suppressed ? null : row.preceding_id,
    replyAssistant: reply,
    replyAssistantId: row.suppressed ? null : row.reply_id,
  }
}

function pack(rows: Entry[], options?: { pinAllRows?: boolean }): { messages: ReviewMessage[]; remainingAuxBudget: number } {
  const nonBusyRows: Entry[] = []
  for (const row of rows) {
    if (row.busy) break
    nonBusyRows.push(row)
  }
  if (!nonBusyRows.length) {
    return { messages: [], remainingAuxBudget: options?.pinAllRows ? windowBytes : maxPriorContextTotalBytes }
  }

  if (options?.pinAllRows) {
    // P0 #6: Pin every human message in an existing open job first, then adaptively shrink auxiliary context.
    const totalHumanBytes = nonBusyRows.reduce((sum, row) => sum + Buffer.byteLength(row.text), 0)
    let auxBudget = Math.max(0, windowBytes - totalHumanBytes)
    const baseReplyTargets = nonBusyRows.map(row =>
      row.suppressed ? 0 : Math.min(defaultReplyAssistantBytes, Buffer.byteLength(row.reply_text ?? '')),
    )
    const baseReplyAllocs = shrinkAllocationsToBudget(baseReplyTargets, auxBudget)
    auxBudget -= baseReplyAllocs.reduce((sum, n) => sum + n, 0)

    const shortReplyExtras = nonBusyRows.map((row, i) => {
      if (row.suppressed || Buffer.byteLength(row.text) > shortHumanByteThreshold) return 0
      const cap = Math.min(shortHumanReplyAssistantBytes, Buffer.byteLength(row.reply_text ?? ''))
      return Math.max(0, cap - baseReplyAllocs[i]!)
    })
    const extraReplyAllocs = shrinkAllocationsToBudget(shortReplyExtras, auxBudget)
    auxBudget -= extraReplyAllocs.reduce((sum, n) => sum + n, 0)
    const replyAllocs = baseReplyAllocs.map((base, i) => base + extraReplyAllocs[i]!)

    const precedingTargets = nonBusyRows.map((row) => {
      if (row.suppressed) return 0
      const isShort = Buffer.byteLength(row.text) <= shortHumanByteThreshold
      const maxPrec = isShort ? shortHumanPrecedingAssistantBytes : defaultPrecedingAssistantBytes
      return Math.min(maxPrec, Buffer.byteLength(row.preceding_text ?? ''))
    })
    const precedingAllocs = shrinkAllocationsToBudget(precedingTargets, auxBudget)
    auxBudget -= precedingAllocs.reduce((sum, n) => sum + n, 0)

    return {
      messages: nonBusyRows.map((row, i) => buildReviewMessage(row, replyAllocs[i]!, precedingAllocs[i]!)),
      remainingAuxBudget: auxBudget,
    }
  }

  let bytes = 0
  const messages: ReviewMessage[] = []
  for (const row of nonBusyRows) {
    const textSize = Buffer.byteLength(row.text)
    if (messages.length && bytes + textSize > windowBytes) break
    const isShortHuman = !row.suppressed && textSize <= shortHumanByteThreshold
    const maxReply = row.suppressed ? 0 : (isShortHuman ? shortHumanReplyAssistantBytes : defaultReplyAssistantBytes)
    const maxPreceding = row.suppressed ? 0 : (isShortHuman ? shortHumanPrecedingAssistantBytes : defaultPrecedingAssistantBytes)
    const replyTarget = Math.min(maxReply, Buffer.byteLength(row.reply_text ?? ''))
    const precedingTarget = Math.min(maxPreceding, Buffer.byteLength(row.preceding_text ?? ''))
    const remaining = Math.max(0, windowBytes - bytes - textSize)
    const replyBytes = Math.min(replyTarget, remaining)
    const precedingAssistantBytes = Math.min(precedingTarget, Math.max(0, remaining - replyBytes))
    messages.push(buildReviewMessage(row, replyBytes, precedingAssistantBytes))
    bytes += textSize + replyBytes + precedingAssistantBytes
  }
  return { messages, remainingAuxBudget: maxPriorContextTotalBytes }
}

function readOnlyPriorContext(
  db: DatabaseSync,
  session: string,
  beforeOrAtSeq: number,
  maxTotalBytes: number,
): PriorReviewContextTurn[] {
  if (beforeOrAtSeq <= 0 || maxTotalBytes <= 0) return []
  const strictForgottenIds = anyForgottenSessionMessageIds(db, session)
  const msgFilter = suppressedMessageFilter(db, 'm')
  const steerFilter = contaminatedSteerRootSql(db, 'm.id')
  const nonAmbient = nonAmbientAssistantFilter(db, 'a')
  const hasRouterBatches = tableExists(db, 'router_batches')
  const root = 'coalesce((SELECT user_message_id FROM turns WHERE id=b.leader_id),m.id)'
  const rows = db.prepare(`
    SELECT m.id, m.seq, m.created_at_ms, m.text, m.turn_id, ${root} AS root_id, b.leader_id AS batch_leader_id
    FROM ${ledger}
    LEFT JOIN router_batch_members b ON b.message_id = m.id
    WHERE m.session_id = ?
      AND m.seq <= ?
      AND m.id NOT IN (SELECT value FROM json_each(?))
      ${msgFilter}
      AND NOT (${steerFilter})
      AND NOT EXISTS (
        SELECT 1 FROM turns t WHERE t.session_id = m.session_id
          AND (t.user_message_id = ${root} OR t.id = m.turn_id OR t.user_message_id = m.id)
          AND t.execution_status IN ${live}
      )
    ORDER BY m.seq DESC
    LIMIT ?
  `).all(
    session,
    beforeOrAtSeq,
    JSON.stringify([...strictForgottenIds]),
    maxReadOnlyPriorTurns,
  ) as Array<{
    id: string
    seq: number
    created_at_ms: number
    text: string
    turn_id: string | null
    root_id: string
    batch_leader_id: string | null
  }>

  const turns: PriorReviewContextTurn[] = []
  let usedBytes = 0
  for (const row of rows) {
    const reply = findReplyAssistant(
      db,
      session,
      String(row.id),
      Number(row.seq),
      row.turn_id,
      String(row.root_id),
      row.batch_leader_id,
      strictForgottenIds,
      nonAmbient,
      hasRouterBatches,
    )
    const estimatedBytes = Math.min(maxPriorContextHumanBytes, Buffer.byteLength(row.text))
      + Math.min(maxPriorContextAssistantBytes, Buffer.byteLength(reply.text))
    if (usedBytes + estimatedBytes > maxTotalBytes) break
    usedBytes += estimatedBytes
    // Intentionally omit `id` so prior turns can NEVER be cited in sourceMessageIds.
    turns.push({
      seq: Number(row.seq),
      createdAtMs: Number(row.created_at_ms),
      human: row.text,
      assistant: reply.text,
    })
  }
  return turns.reverse()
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
  pinAllRows = false,
) {
  const { messages, remainingAuxBudget } = pack(windowEntries(db, session, from, upper, limit), { pinAllRows })
  const last = messages.at(-1)?.seq
  if (!last) return
  // Include the completed reply in the timeline boundary, never jump over another ledger entry.
  const boundary = db.prepare(`SELECT coalesce((SELECT min(m.seq)-1 FROM ${ledger} WHERE m.session_id=? AND m.seq>?),
    (SELECT max(seq) FROM messages WHERE session_id=?)) AS seq`).get(session, last, session)
  return { to: Math.min(upper, Number(boundary?.seq)), messages, remainingAuxBudget }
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
      Boolean(open),
    )
    if (!range || (open && range.to !== open.to_seq)) return
    const { to, messages, remainingAuxBudget } = range
    if (!open) enqueueWindow(db, session, from, to, reason!, now)
    const job = db.prepare(`UPDATE memory_review_jobs SET status='running',lease_token=lease_token+1,
      attempts=attempts+1,lease_until_ms=?,updated_at_ms=? WHERE session_id=? AND status IN ('running','pending') RETURNING *`)
      .get(now + leaseMs, now, session) as Job
    const thread = db.prepare('SELECT title,cwd FROM task_threads WHERE session_id=?').get(session)
    const events = db.prepare(`SELECT e.op,i.handle,s.handle AS successor,e.bucket,e.author_kind FROM memory_events e JOIN memory_items i ON i.id=e.item_id
      LEFT JOIN memory_items s ON s.id=e.successor_id
      JOIN turns t ON t.id=e.author_turn_id JOIN messages m ON m.id=t.user_message_id
      WHERE e.session_id=? AND m.seq>? AND m.seq<=? ORDER BY e.id`).all(session, from, to)
    const priorContextBudget = open ? Math.min(maxPriorContextTotalBytes, remainingAuxBudget) : maxPriorContextTotalBytes
    const priorContext = readOnlyPriorContext(db, session, from, priorContextBudget)
    expireStaleMemoryObservations(db, now)
    const provisionalObservations = listVisibleMemoryObservations(db, now, {
      limit: maxVisibleObservationsForNeon,
      preferSessionId: session,
    })
    return {
      job,
      messages: messages.filter(m => !m.suppressed),
      priorContext,
      thread,
      events,
      memory: readTieredMemory(db),
      forgetRevision: latestForgetRevision(db),
      provisionalObservations,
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
  return edits.flatMap((edit): MemoryEdit[] => {
    if (edit.op !== 'add' && edit.op !== 'replace' && edit.op !== 'reinforce') return [edit]
    if (edit.trustedFullSources) return [edit]
    const rawNonEmpty = [...new Set([
      ...(edit.rawSourceMessageIds ?? []),
      ...(edit.sourceMessageIds ?? []),
    ].map(id => id.trim()).filter(Boolean))]
    if (edit.op === 'reinforce') {
      const valid = [...new Set(edit.sourceMessageIds.map(id => id.trim()).filter(id => validIds.has(id)))]
      if (!valid.length) {
        recordTelemetryDrop(telemetry, 'review_invalid_source_ids')
        return []
      }
      return [{
        ...edit,
        sourceMessageIds: valid,
        ...(rawNonEmpty.length > 0 && { rawSourceMessageIds: rawNonEmpty }),
      }]
    }
    if (edit.sourceMessageIds?.length) {
      const valid = [...new Set(edit.sourceMessageIds.map(id => id.trim()).filter(id => validIds.has(id)))]
      if (!valid.length) {
        recordTelemetryDrop(telemetry, 'review_invalid_source_ids')
        return []
      }
      return [{
        ...edit,
        sourceMessageIds: valid,
        ...(rawNonEmpty.length > 0 && { rawSourceMessageIds: rawNonEmpty }),
        relearnOverride: undefined,
      }]
    }
    if (edit.op === 'add' && singleMessageId) {
      return [{
        ...edit,
        sourceMessageIds: [singleMessageId],
        ...(rawNonEmpty.length > 0 && { rawSourceMessageIds: rawNonEmpty }),
        relearnOverride: undefined,
      }]
    }
    return [{
      ...edit,
      sourceMessageIds: [] as string[],
      ...(rawNonEmpty.length > 0 && { rawSourceMessageIds: rawNonEmpty }),
      relearnOverride: undefined,
    }]
  })
}

function synthesizePromoteSnapshots(
  observationOps: readonly ObservationCommitOp[],
  provisionalObservations: readonly MemoryObservationRecord[] | undefined,
  provided?: ReadonlyMap<string, ObservationPromoteSnapshot>,
): ReadonlyMap<string, ObservationPromoteSnapshot> {
  if (provided) return provided
  const promoteOps = observationOps.filter((op): op is Extract<ObservationCommitOp, { op: 'promote' }> => op.op === 'promote')
  if (!promoteOps.length) return new Map()
  const obsById = new Map((provisionalObservations ?? []).map(o => [o.id, o]))
  const map = new Map<string, ObservationPromoteSnapshot>()
  for (const op of promoteOps) {
    const obs = obsById.get(op.observationId)
    if (!obs) {
      map.set(op.memoryOperationId, {
        observationId: op.observationId,
        expectedDraftFact: '',
        expectedScopeNote: null,
        expectedUpdatedAtMs: -1,
        newSourceMessageIds: op.combinedSourceMessageIds,
        rawNewSourceMessageIds: op.rawSourceMessageIds,
      })
      continue
    }
    const obsSources = new Set(obs.sourceMessageIds)
    map.set(op.memoryOperationId, {
      observationId: obs.id,
      expectedDraftFact: obs.draftFact,
      expectedScopeNote: obs.scopeNote,
      expectedUpdatedAtMs: obs.updatedAtMs,
      newSourceMessageIds: op.combinedSourceMessageIds.filter(id => !obsSources.has(id)),
      rawNewSourceMessageIds: op.rawSourceMessageIds.filter(id => !obsSources.has(id)),
    })
  }
  return map
}

export type Review = Omit<NonNullable<ReturnType<typeof claimReview>>, 'messages' | 'priorContext' | 'provisionalObservations' | 'memory'> & {
  memory: Omit<NonNullable<ReturnType<typeof claimReview>>['memory'], 'items' | 'budgets'> & {
    items: Array<MemoryItem & { tier?: MemoryTier }>
    budgets?: {
      user: { usedBytes: number; limitBytes: number }
      memory: { usedBytes: number; limitBytes: number }
      archival?: TieredMemoryBudgets['archival']
    }
  }
  messages: ReviewMessage[]
  priorContext?: PriorReviewContextTurn[]
  provisionalObservations?: MemoryObservationRecord[]
}
export function finishReview(
  db: DatabaseSync,
  window: Review,
  edits: readonly MemoryEdit[] | 'invalid',
  now: number,
  redact: (text: string) => string,
  telemetry?: AttemptTelemetryBuffer,
  options?: {
    manual?: boolean
    observationOps?: readonly ObservationCommitOp[]
    forgetObservationIds?: readonly string[]
    promoteSnapshots?: ReadonlyMap<string, ObservationPromoteSnapshot>
    semanticTimeZone?: string
  },
) {
  const { job } = window
  const validIds = new Set(window.messages.map(m => m.id))
  const singleMessageId = window.messages.length === 1 ? window.messages[0]!.id : undefined
  const txBuffer = createAttemptTelemetryBuffer()
  const boundEdits = edits === 'invalid' ? [] : bindReviewSources(edits, validIds, singleMessageId, txBuffer)
  return transaction(db, () => {
    if (!db.prepare(`SELECT 1 FROM memory_review_jobs WHERE id=? AND lease_token=? AND status='running'
      AND lease_until_ms>?`).get(job.id, job.lease_token, now)) return 'lost'
    const observationOps = edits === 'invalid' ? [] : (options?.observationOps ?? [])
    const forgetObservationIds = edits === 'invalid' ? [] : (options?.forgetObservationIds ?? [])
    const promoteSnapshots = synthesizePromoteSnapshots(observationOps, window.provisionalObservations, options?.promoteSnapshots)
    const cancelledObsIds = new Set<string>()
    let sameBatchDigests = new Set<string>()
    let sameBatchForgottenMsgs = new Set<string>()
    const sameBatchGuardTexts: string[] = []
    const beforeForgetCascade = edits !== 'invalid' && forgetObservationIds.length > 0
      ? (ctx: BeforeForgetCascadeContext) => {
          sameBatchDigests = ctx.sameBatchForgetDigests
          sameBatchForgottenMsgs = ctx.sameBatchForgottenMessageIds
          let obsForgetApplied = 0
          const forgottenItemIds: string[] = []
          const forgottenMsgIds: string[] = []
          const guardTexts: string[] = []
          for (const obsId of forgetObservationIds) {
            const res = forgetMemoryObservationInTx(db, {
              observationId: obsId,
              revision: ctx.revision,
              now,
              author: { kind: 'reviewer', sessionId: job.session_id },
              redact,
            })
            if (res.forgotten) obsForgetApplied++
            for (const d of res.digests) ctx.sameBatchForgetDigests.add(d)
            for (const m of res.forgottenMessageIds) {
              ctx.sameBatchForgottenMessageIds.add(m)
              forgottenMsgIds.push(m)
            }
            for (const id of res.forgottenItemIds) forgottenItemIds.push(id)
            for (const g of res.guardTexts) {
              sameBatchGuardTexts.push(g)
              guardTexts.push(g)
            }
          }
          return {
            applied: obsForgetApplied,
            forgottenItemIds,
            forgottenMessageIds: forgottenMsgIds,
            guardTexts,
          }
        }
      : undefined
    const needsBeforeHook = edits !== 'invalid' && (promoteSnapshots.size > 0 || observationOps.length > 0)
    const beforeNonForgetEdits = needsBeforeHook
      ? (ctx: BeforeNonForgetEditsContext) => {
          sameBatchDigests = ctx.sameBatchForgetDigests
          sameBatchForgottenMsgs = ctx.sameBatchForgottenMessageIds
          const cas = verifyObservationPromotionsBeforeNonForgetEdits(db, {
            nonForgetEdits: ctx.nonForgetEdits,
            promoteSnapshots,
            forgetFence: ctx.forgetFence,
            sameBatchForgetDigests: ctx.sameBatchForgetDigests,
            sameBatchForgottenMessageIds: ctx.sameBatchForgottenMessageIds,
            sameBatchGuardTexts,
            matchesGuardIdentity: exactGuardIdentityMatches,
            now,
            redact,
            semanticTimeZone: options?.semanticTimeZone,
          })
          for (const id of cas.cancelledObservationIds) cancelledObsIds.add(id)
          return {
            applied: 0,
            cancelledOperationIds: cas.cancelledOperationIds,
            cancelledReasons: cas.cancelledReasons,
            updatedEdits: cas.updatedEdits,
          }
        }
      : undefined
    const result = applyMemoryEdits(db, boundEdits, {
      snapshotRevision: window.memory.revision,
      guardForgetRevision: window.forgetRevision,
      now,
      redact,
      author: { kind: 'reviewer', sessionId: job.session_id },
      onDrop: dropHandler(txBuffer),
      ...(beforeForgetCascade && { beforeForgetCascade }),
      ...(beforeNonForgetEdits && { beforeNonForgetEdits }),
    })
    if (result.status === 'forgotten' || edits === 'invalid') {
      const invalid = edits === 'invalid' && result.status !== 'forgotten' ? job.invalid_replies + 1 : 0
      db.prepare('UPDATE memory_review_jobs SET invalid_replies=? WHERE id=?').run(invalid, job.id)
      if (invalid < 2) {
        releaseReview(db, job, now)
        return 'retry'
      }
    }
    if (edits !== 'invalid' && observationOps.length > 0) {
      applyObservationCommitOps(db, {
        ops: observationOps,
        dispositions: result.dispositions,
        visibleObservationIds: new Set((window.provisionalObservations ?? []).map(o => o.id)),
        cancelledObservationIds: cancelledObsIds,
        snapshotForgetRevision: window.forgetRevision,
        sameBatchForgottenMessageIds: sameBatchForgottenMsgs,
        sameBatchForgetDigests: sameBatchDigests,
        sameBatchGuardTexts,
        matchesGuardIdentity: exactGuardIdentityMatches,
        now,
        redact,
        semanticTimeZone: options?.semanticTimeZone,
        telemetry: txBuffer,
      })
    }
    if (edits !== 'invalid') {
      const blockedAdds: DeferredBudgetAddCandidate[] = []
      let hasMemoryBudgetExceeded = false
      for (let i = 0; i < boundEdits.length; i++) {
        const edit = boundEdits[i]!
        const disp = result.dispositions[i]
        if (disp?.status !== 'budget_exceeded') continue
        if (disp.resultingBucket === 'memory') hasMemoryBudgetExceeded = true
        if (edit.op === 'add' && !edit.operationId?.startsWith('obs_promote:')) {
          blockedAdds.push({
            operationId: disp.operationId,
            origin: 'review',
            category: edit.category ?? (edit.bucket === 'user' ? 'preference' : 'ongoing_fact'),
            bucket: edit.bucket,
            content: edit.content,
            sourceMessageIds: edit.sourceMessageIds ?? [],
            rawSourceMessageIds: edit.rawSourceMessageIds ?? edit.sourceMessageIds ?? [],
          })
        }
      }
      if (blockedAdds.length > 0) {
        preserveBudgetBlockedAddsInTx(db, {
          candidates: blockedAdds,
          forgetRevision: window.forgetRevision,
          now,
          redact,
          sameBatchForgottenMessageIds: sameBatchForgottenMsgs,
          sameBatchForgetDigests: sameBatchDigests,
          semanticTimeZone: options?.semanticTimeZone,
          telemetry: txBuffer,
        })
      } else if (hasMemoryBudgetExceeded) {
        markMemoryPressureReliefNeeded(db)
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
    if (!options?.manual && job.trigger_reason !== 'consolidate' && window.messages.length > 0) {
      enqueueChatFastRadarJob(db, {
        sessionId: job.session_id,
        seqStart: job.from_seq,
        seqEnd: job.to_seq,
        now,
      })
    }
    if (Number(changed.changes) > 0) txBuffer.watermarksAdvanced += 1
    if (result.reinforced > 0) recordMemoriesReinforced(txBuffer, result.reinforced)
    if (telemetry) mergeAttemptTelemetryBuffer(telemetry, txBuffer)
    return result.applied
  })
}
