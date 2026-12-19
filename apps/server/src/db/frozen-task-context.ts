import type { DatabaseSync } from 'node:sqlite'
import { replyToSummarySchema, taskThreadItemQuoteSchema } from '@hachimi/protocol'
import { z } from 'zod'
import {
  archivedExchangeExclusionSql,
  batchHasForgottenOrSuppressedMemberSql,
  isMessageForgottenOrSuppressed,
  isMessageForgottenOrSuppressedSql,
  isReplyDetailContaminated,
  suppressedAmbientNoticeFilter,
  suppressedMessageFilter,
} from './context-suppression.ts'
import { limitBytes, limitBytesHeadTail } from './context-text.ts'
import { supervisorSchemaAvailable } from './migration-subsession-supervisor.ts'
import { readValidTaskThreadCompaction, threadTranscript } from './task-threads.ts'

export const frozenQuotedItemSchema = taskThreadItemQuoteSchema.extend({
  detail: z.string().nullable(),
})

export const frozenReplySchema = replyToSummarySchema.extend({
  text: z.string(), detail: z.string(), imageIds: z.array(z.string()),
  activeWorker: z.object({ id: z.string(), generation: z.int() }).optional(),
  settledWorker: z.object({ turnId: z.string(), chainId: z.string(), status: z.string() }).optional(),
  threadCheckin: z.object({ threadSessionId: z.string(), threadTitle: z.string() }).optional(),
})
export const frozenControlTargetsSchema = z.array(z.object({ turnId: z.string(), generation: z.int().positive() }))
export const routerBatchAdmissionSchema = z.object({ maxPromptBytes: z.int().positive(), canDispatch: z.boolean(), splitBefore: z.boolean().optional() })

const legacyContext = z.object({
  checkpoint: z.string(),
  history: z.array(z.object({ role: z.string(), text: z.string() })),
})
const currentContext = legacyContext.extend({
  version: z.literal(2),
  maxSettledOrder: z.int().nonnegative(),
  routerBatch: routerBatchAdmissionSchema.optional(),
  controlTargets: frozenControlTargetsSchema.optional(),
  recentWorkers: z.array(z.object({ id: z.string(), generation: z.int(), status: z.string(), title: z.string() })),
  replyTo: frozenReplySchema.optional(),
  quotedItem: frozenQuotedItemSchema.optional(),
})

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table))
}

function hasForgottenBeforeWatermark(db: DatabaseSync, sessionId: string, watermark: number): boolean {
  if (!sessionId) return false
  const predicate = isMessageForgottenOrSuppressedSql(db, 'm.id')
  if (predicate === '1 = 1') return false
  if (db.prepare(`
    SELECT 1 FROM messages m
    WHERE m.session_id = ? AND m.seq <= ?
      AND (${predicate})
    LIMIT 1
  `).get(sessionId, watermark)) return true
  if (tableExists(db, 'task_thread_router_forwards')) {
    const fwdPred = isMessageForgottenOrSuppressedSql(db, 'rf.primary_message_id')
    const fwdBatch = batchHasForgottenOrSuppressedMemberSql(db, 'rf.primary_message_id')
    if (fwdPred === '1 = 1' || fwdBatch === '1 = 1') return true
    if (db.prepare(`
      SELECT 1
      FROM task_thread_router_forwards rf
      JOIN messages fm ON fm.id = rf.message_id
      WHERE rf.session_id = ?
        AND fm.seq <= ?
        AND ((${fwdPred}) OR (${fwdBatch}))
      LIMIT 1
    `).get(sessionId, watermark)) return true
  }
  return false
}

function revalidateCheckpoint(db: DatabaseSync, sessionId: string, watermark: number, checkpoint: string): string {
  if (!checkpoint || !hasForgottenBeforeWatermark(db, sessionId, watermark)) return checkpoint
  const row = tableExists(db, 'context_checkpoints')
    ? db.prepare('SELECT summary FROM context_checkpoints WHERE session_id = ?').get(sessionId) as { summary?: string } | undefined
    : undefined
  return row?.summary === checkpoint ? checkpoint : ''
}

function revalidateHistory(
  db: DatabaseSync,
  sessionId: string,
  userMessageId: string,
  watermark: number,
  maxSettledOrder: number,
  frozenHistory: Array<{ role: string; text: string }>,
): Array<{ role: string; text: string }> {
  if (frozenHistory.length === 0 || !hasForgottenBeforeWatermark(db, sessionId, watermark)) return frozenHistory
  const isThread = tableExists(db, 'task_threads')
    && Boolean(db.prepare('SELECT 1 FROM task_threads WHERE session_id = ?').get(sessionId))
  if (isThread) {
    const compaction = readValidTaskThreadCompaction(db, sessionId, watermark - 1)
    const hasForwards = tableExists(db, 'task_thread_router_forwards')
    const fwdStmt = hasForwards
      ? db.prepare(`
        SELECT f.primary_message_id, m.session_id AS primary_session_id, m.text
        FROM task_thread_router_forwards f
        JOIN messages m ON m.id = f.primary_message_id
        WHERE f.message_id = ?
      `)
      : undefined
    return threadTranscript(db, sessionId, 16, watermark - 1, false, true)
      .flatMap(({ id, seq, role, kind, provenance, text }) => {
        if (seq <= (compaction?.watermarkSeq ?? 0)
          || (role === 'system' && provenance !== 'auto_reply')
          || kind === 'receipt'
          || isMessageForgottenOrSuppressed(db, id)) {
          return []
        }
        if (provenance === 'auto_reply') return [{ role: 'primary_assistant_reply', text: limitBytes(text, 1024) }]
        if (provenance === 'router_forward' && fwdStmt) {
          const fwd = fwdStmt.get(id) as { primary_message_id?: string; primary_session_id?: string; text?: string } | undefined
          if (fwd?.primary_message_id) {
            if (isMessageForgottenOrSuppressed(db, String(fwd.primary_message_id))
              || (fwd.primary_session_id && isReplyDetailContaminated(db, String(fwd.primary_session_id), String(fwd.primary_message_id)))) {
              return []
            }
            if (fwd.text) return [{ role: 'user', text: limitBytes(String(fwd.text), 1024) }]
          }
          return [{ role: 'primary_assistant_reply', text: limitBytes(text, 1024) }]
        }
        return [{ role, text: limitBytes(text, 1024) }]
      })
  }
  const hasArchive = tableExists(db, 'archived_exchanges')
    && Boolean(db.prepare('SELECT 1 FROM archived_exchanges WHERE session_id = ? LIMIT 1').get(sessionId))
  if (!hasArchive) {
    const pred = isMessageForgottenOrSuppressedSql(db, 'm.id')
    const badTexts = pred !== '1 = 1'
      ? (db.prepare(`SELECT m.text FROM messages m WHERE m.session_id = ? AND m.seq <= ? AND (${pred})`).all(sessionId, watermark) as Array<{ text?: string }>)
        .map((r) => String(r.text ?? '').trim())
        .filter((t) => t.length >= 6)
      : []
    if (badTexts.length === 0) return frozenHistory
    return frozenHistory.filter((entry) => !badTexts.some((bad) => entry.text.includes(bad) || bad.includes(entry.text)))
  }
  const exchangeExcl = archivedExchangeExclusionSql(db, 'e')
  if (exchangeExcl === 'AND 1 = 0') return []
  const batchContamExpr = batchHasForgottenOrSuppressedMemberSql(db, 'e.user_message_id')
  const columns = `e.settled_seq, e.entry_kind, e.user_excerpt, e.assistant_excerpt, e.attachment_summary, (${batchContamExpr}) AS batch_contaminated`
  const scope = 'e.session_id = $session AND e.settled_seq <= $seq AND e.settled_order <= $settled AND e.user_message_id <> $origin AND e.folded_in_checkpoint = 0'
  const hasBatches = tableExists(db, 'router_batch_members')
  const bindings = { session: sessionId, seq: watermark, settled: maxSettledOrder, origin: userMessageId, limit: 12 }
  const entries = (hasBatches
    ? db.prepare(`
      WITH tail AS (
        SELECT e.user_message_id, b.leader_id FROM archived_exchanges e LEFT JOIN router_batch_members b ON b.message_id = e.user_message_id
        WHERE ${scope} ${exchangeExcl} ORDER BY e.user_seq DESC LIMIT $limit
      ), roots AS (
        SELECT user_message_id FROM tail
        UNION SELECT m.message_id FROM router_batch_members m WHERE m.leader_id IN (SELECT leader_id FROM tail)
      )
      SELECT ${columns} FROM archived_exchanges e WHERE e.user_message_id IN (SELECT user_message_id FROM roots)
        AND ${scope} ${exchangeExcl} ORDER BY e.user_seq
    `).all(bindings)
    : db.prepare(`
      SELECT ${columns} FROM archived_exchanges e WHERE ${scope} ${exchangeExcl} ORDER BY e.user_seq DESC LIMIT $limit
    `).all(bindings).reverse()) as Array<{
      settled_seq: number
      entry_kind: string
      user_excerpt: string
      assistant_excerpt: string
      attachment_summary: string
      batch_contaminated: number
    }>
  const msgFilter = `${suppressedAmbientNoticeFilter(db, 'm')}${suppressedMessageFilter(db, 'm')}`
  const briefings = supervisorSchemaAvailable(db)
    ? (db.prepare(`
      SELECT m.id, m.seq, m.text, c.thread_session_id, tt.title
      FROM messages m
      LEFT JOIN task_thread_checkins c ON c.message_id = m.id
      LEFT JOIN task_threads tt ON tt.session_id = c.thread_session_id
      WHERE m.session_id = ? AND m.role = 'assistant' AND m.turn_id IS NULL AND m.kind IS NULL
        AND m.seq <= ? AND m.id <> ? ${msgFilter}
      ORDER BY m.seq DESC LIMIT 4
    `).all(sessionId, watermark, userMessageId) as Array<{ id: string; seq: number; text: string; thread_session_id: string | null; title: string | null }>)
      .reverse()
      .filter((row) => !isMessageForgottenOrSuppressed(db, String(row.id)))
    : []
  const timelineItems: Array<{ seq: number; items: Array<{ role: string; text: string }> }> = [
    ...entries.map((entry) => {
      const stripped = Number(entry.batch_contaminated) === 1
      const user = stripped ? String(entry.user_excerpt ?? '') : [entry.user_excerpt, entry.attachment_summary].filter(Boolean).join(' ')
      const answer = stripped ? '' : String(entry.assistant_excerpt ?? '')
      return {
        seq: Number(entry.settled_seq),
        items: [
          ...(user ? [{ role: entry.user_excerpt ? 'user' : 'attachment', text: limitBytes(user, 640) }] : []),
          ...(answer ? [{ role: String(entry.entry_kind === 'exchange' || entry.entry_kind === 'legacy' ? 'assistant' : entry.entry_kind),
            text: limitBytes(answer, 640) }] : []),
        ],
      }
    }),
    ...briefings.map((row) => {
      const prefix = typeof row.thread_session_id === 'string' && typeof row.title === 'string'
        ? `[子会话 ${row.thread_session_id}（${row.title}）汇报] `
        : ''
      return {
        seq: Number(row.seq),
        items: [{ role: 'assistant', text: prefix + limitBytesHeadTail(String(row.text), 640) }],
      }
    }),
  ].sort((a, b) => a.seq - b.seq)
  return timelineItems.flatMap((entry) => entry.items)
}

export function readFrozenContext(db: DatabaseSync, turnId: string) {
  const row = db.prepare('SELECT context FROM turn_inputs WHERE turn_id = ?').get(turnId)
  const stored: unknown = typeof row?.context === 'string' ? JSON.parse(row.context) : null
  if (stored && typeof stored === 'object' && 'version' in stored) {
    const parsed = currentContext.parse(stored)
    const turnRow = db.prepare('SELECT session_id, user_message_id, input_watermark_seq FROM turns WHERE id = ?').get(turnId) as {
      session_id?: string
      user_message_id?: string
      input_watermark_seq?: number
    } | undefined
    const sessionId = typeof turnRow?.session_id === 'string' ? turnRow.session_id : ''
    const userMessageId = typeof turnRow?.user_message_id === 'string' ? turnRow.user_message_id : ''
    const watermark = typeof turnRow?.input_watermark_seq === 'number' ? turnRow.input_watermark_seq : Number.MAX_SAFE_INTEGER
    const checkpoint = revalidateCheckpoint(db, sessionId, watermark, parsed.checkpoint)
    const history = revalidateHistory(db, sessionId, userMessageId, watermark, parsed.maxSettledOrder, parsed.history)
    let replyTo = parsed.replyTo
    if (replyTo) {
      if (isMessageForgottenOrSuppressed(db, replyTo.id)) {
        replyTo = undefined
      } else if (sessionId && isReplyDetailContaminated(db, sessionId, replyTo.id)) {
        replyTo = { ...replyTo, detail: '', settledWorker: undefined }
      }
    }
    return { ...parsed, checkpoint, history, replyTo }
  }
  return { ...(stored ? legacyContext.parse(stored) : { checkpoint: '', history: [] }),
    maxSettledOrder: 0, recentWorkers: [], routerBatch: undefined, replyTo: undefined, quotedItem: undefined, controlTargets: undefined }
}

