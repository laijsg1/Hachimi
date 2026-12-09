import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  TaskThreadCheckinCategory,
  TaskThreadCheckinResolvedReason,
  TurnV2,
} from '@hachimi/protocol'
import { desktopTakeoverSchemaAvailable } from './desktop-takeover-ops.ts'
import { transaction } from './database.ts'
import { memoryRevision } from './memory-items.ts'
import { supervisorSchemaAvailable } from './migration-subsession-supervisor.ts'
import { taskThreadsV2Version } from './migration-task-threads-v2.ts'
import { insertTask, storeTurnInput } from './primary-tasks.ts'
import { timelineMessageFrom, turnV2From } from './rows.ts'
import { insertMessageV2 } from './sessions.ts'
import { ensureTaskChain } from './task-chains.ts'
import { findTaskThread, threadRoutingInput } from './task-threads.ts'
import { workerMemoryPrivacyRevision } from './memory-items.ts'

export const maxConsecutiveAutoReplies = 5

export type SupervisorJobRow = {
  sourceTurnId: string
  primarySessionId: string
  threadSessionId: string
  sourceStatus: 'completed' | 'failed' | 'interrupted_unknown'
  sourceReason: string | null
  createdAtMs: number
}

export type ResolvedCheckinsEvent = {
  primarySessionId: string
  threadSessionId: string
  messageIds: string[]
  resolvedAtMs: number
  resolvedReason: TaskThreadCheckinResolvedReason
}

export type ThreadSupervisorDirectoryDigest = {
  pendingCheckin?: {
    category: TaskThreadCheckinCategory
    summary: string
    viewed: boolean
  }
  recentAutoReply?: {
    count: number
    reason: string
  }
}

export function resetRunningSupervisorJobs(db: DatabaseSync, now: number) {
  if (!supervisorSchemaAvailable(db)) return 0
  return Number(db.prepare(`
    UPDATE task_thread_supervisor_jobs
    SET status = 'pending', updated_at_ms = ?
    WHERE status = 'running'
  `).run(now).changes)
}

export function claimNextSupervisorJob(db: DatabaseSync, primarySessionId: string, now: number): SupervisorJobRow | undefined {
  if (!supervisorSchemaAvailable(db)) return undefined
  const row = db.prepare(`
    UPDATE task_thread_supervisor_jobs
    SET status = 'running', updated_at_ms = ?
    WHERE source_turn_id = (
      SELECT source_turn_id FROM task_thread_supervisor_jobs
      WHERE primary_session_id = ? AND status = 'pending'
      ORDER BY created_at_ms ASC, rowid ASC LIMIT 1
    ) AND status = 'pending'
    RETURNING source_turn_id, primary_session_id, thread_session_id, source_status, source_reason, created_at_ms
  `).get(now, primarySessionId)
  if (!row) return undefined
  return {
    sourceTurnId: String(row.source_turn_id),
    primarySessionId: String(row.primary_session_id),
    threadSessionId: String(row.thread_session_id),
    sourceStatus: String(row.source_status) as SupervisorJobRow['sourceStatus'],
    sourceReason: typeof row.source_reason === 'string' ? row.source_reason : null,
    createdAtMs: Number(row.created_at_ms),
  }
}

export function claimNextCoalescedSupervisorJob(db: DatabaseSync, primarySessionId: string, now: number): {
  job: SupervisorJobRow
  coalescedTurnIds: string[]
} | undefined {
  if (!supervisorSchemaAvailable(db)) return undefined
  return transaction(db, () => {
    const first = db.prepare(`
      SELECT thread_session_id FROM task_thread_supervisor_jobs
      WHERE primary_session_id = ? AND status = 'pending'
      ORDER BY created_at_ms ASC, rowid ASC LIMIT 1
    `).get(primarySessionId)
    if (!first || typeof first.thread_session_id !== 'string') return undefined
    const threadSessionId = first.thread_session_id
    const pendingRows = db.prepare(`
      SELECT source_turn_id, primary_session_id, thread_session_id, source_status, source_reason, created_at_ms
      FROM task_thread_supervisor_jobs
      WHERE primary_session_id = ? AND thread_session_id = ? AND status = 'pending'
      ORDER BY created_at_ms ASC, rowid ASC
    `).all(primarySessionId, threadSessionId)
    if (!pendingRows.length) return undefined
    const latest = pendingRows.at(-1)!
    const coalescedTurnIds = pendingRows.slice(0, -1).map((r) => String(r.source_turn_id))
    for (const turnId of coalescedTurnIds) {
      db.prepare(`
        UPDATE task_thread_supervisor_jobs
        SET status = 'suppressed', updated_at_ms = ?, completed_at_ms = ?
        WHERE source_turn_id = ? AND status = 'pending'
      `).run(now, now, turnId)
    }
    db.prepare(`
      UPDATE task_thread_supervisor_jobs
      SET status = 'running', updated_at_ms = ?
      WHERE source_turn_id = ? AND status = 'pending'
    `).run(now, String(latest.source_turn_id))
    return {
      job: {
        sourceTurnId: String(latest.source_turn_id),
        primarySessionId: String(latest.primary_session_id),
        threadSessionId: String(latest.thread_session_id),
        sourceStatus: String(latest.source_status) as SupervisorJobRow['sourceStatus'],
        sourceReason: typeof latest.source_reason === 'string' ? latest.source_reason : null,
        createdAtMs: Number(latest.created_at_ms),
      },
      coalescedTurnIds,
    }
  })
}

export function isThreadFreshForSupervisor(db: DatabaseSync, threadSessionId: string, sourceTurnId: string) {
  const thread = db.prepare(`
    SELECT launch_state FROM task_threads WHERE session_id = ?
  `).get(threadSessionId)
  if (!thread || thread.launch_state !== 'started') return false

  const activeTurn = db.prepare(`
    SELECT 1 FROM turns WHERE session_id = ? AND execution_status IN ('queued', 'running', 'cancelling') LIMIT 1
  `).get(threadSessionId)
  if (activeTurn) return false
  if (desktopTakeoverSchemaAvailable(db) && db.prepare(
    "SELECT 1 FROM desktop_takeover_waits WHERE session_id = ? AND status = 'waiting' LIMIT 1",
  ).get(threadSessionId)) return false

  const sourceTurn = db.prepare(`
    SELECT rowid, user_message_id FROM turns WHERE id = ? AND session_id = ?
  `).get(sourceTurnId, threadSessionId)
  if (!sourceTurn) return false

  const hasCompact = Number(db.prepare('PRAGMA user_version').get()?.user_version) >= taskThreadsV2Version
  const newerTurn = db.prepare(`
    SELECT 1 FROM turns t
    ${hasCompact ? 'LEFT JOIN turn_inputs i ON i.turn_id = t.id' : ''}
    WHERE t.session_id = ? AND t.rowid > ?
      ${hasCompact ? "AND coalesce(i.operation_kind, 'message') <> 'compact'" : ''}
    LIMIT 1
  `).get(threadSessionId, Number(sourceTurn.rowid))
  if (newerTurn) return false

  const sourceMsg = db.prepare(`
    SELECT seq FROM messages WHERE id = ? AND session_id = ?
  `).get(String(sourceTurn.user_message_id), threadSessionId)
  const sourceSeq = typeof sourceMsg?.seq === 'number' ? sourceMsg.seq : 0
  const newerHumanMessage = db.prepare(`
    SELECT 1 FROM messages m WHERE m.session_id = ? AND m.role = 'user' AND m.seq > ?
      AND NOT EXISTS (SELECT 1 FROM steer_queue q WHERE q.source_message_id = m.id AND q.status = 'consumed')
    LIMIT 1
  `).get(threadSessionId, sourceSeq)
  if (newerHumanMessage) return false

  const pendingSteer = db.prepare(`
    SELECT 1 FROM steer_queue WHERE target_turn_id = ? AND status IN ('pending', 'dispatching', 'needs_review') LIMIT 1
  `).get(sourceTurnId)
  if (pendingSteer) return false

  return true
}

export function commitSupervisorNoop(
  db: DatabaseSync,
  sourceTurnId: string,
  status: 'silent' | 'suppressed',
  now: number,
) {
  if (!supervisorSchemaAvailable(db)) return false
  const result = db.prepare(`
    UPDATE task_thread_supervisor_jobs
    SET status = ?, updated_at_ms = ?, completed_at_ms = ?
    WHERE source_turn_id = ? AND status IN ('pending', 'running')
  `).run(status, now, now, sourceTurnId)
  return Boolean(result.changes)
}

export function resolveThreadCheckinsInTransaction(
  db: DatabaseSync,
  threadSessionId: string,
  reason: TaskThreadCheckinResolvedReason,
  now: number,
): ResolvedCheckinsEvent | undefined {
  if (!supervisorSchemaAvailable(db)) return undefined
  const rows = db.prepare(`
    UPDATE task_thread_checkins
    SET resolved_at_ms = ?, resolved_reason = ?
    WHERE thread_session_id = ? AND resolved_at_ms IS NULL
    RETURNING message_id, primary_session_id
  `).all(now, reason, threadSessionId)
  if (!rows.length) return undefined
  const sorted = [...rows].sort((a, b) => String(a.message_id).localeCompare(String(b.message_id)))
  return {
    primarySessionId: String(sorted[0]!.primary_session_id),
    threadSessionId,
    messageIds: sorted.map((r) => String(r.message_id)),
    resolvedAtMs: now,
    resolvedReason: reason,
  }
}

export function resolveThreadCheckins(
  db: DatabaseSync,
  threadSessionId: string,
  reason: TaskThreadCheckinResolvedReason,
  now: number,
) {
  return transaction(db, () => resolveThreadCheckinsInTransaction(db, threadSessionId, reason, now))
}

export function commitSupervisorCheckin(
  db: DatabaseSync,
  input: {
    sourceTurnId: string
    primarySessionId: string
    threadSessionId: string
    category: TaskThreadCheckinCategory
    summary: string
    plainText: string
    now: number
  },
) {
  if (!supervisorSchemaAvailable(db)) return undefined
  return transaction(db, () => {
    const job = db.prepare(`
      SELECT status FROM task_thread_supervisor_jobs WHERE source_turn_id = ?
    `).get(input.sourceTurnId)
    if (job?.status !== 'running') return undefined
    if (!isThreadFreshForSupervisor(db, input.threadSessionId, input.sourceTurnId)) {
      commitSupervisorNoop(db, input.sourceTurnId, 'suppressed', input.now)
      return { suppressed: true as const }
    }

    const superseded = resolveThreadCheckinsInTransaction(db, input.threadSessionId, 'superseded', input.now)
    const messageId = randomUUID()
    const insertedRow = insertMessageV2(db, {
      id: messageId,
      sessionId: input.primarySessionId,
      turnId: null,
      localId: null,
      role: 'assistant',
      text: input.plainText,
      attachments: [],
      createdAtMs: input.now,
    })

    db.prepare(`
      INSERT INTO task_thread_checkins (
        message_id, primary_session_id, thread_session_id, source_turn_id, category, summary, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(messageId, input.primarySessionId, input.threadSessionId, input.sourceTurnId, input.category, input.summary, input.now)

    db.prepare(`
      UPDATE task_thread_supervisor_jobs
      SET status = 'notified_user', updated_at_ms = ?, completed_at_ms = ?
      WHERE source_turn_id = ?
    `).run(input.now, input.now, input.sourceTurnId)

    return {
      suppressed: false as const,
      message: timelineMessageFrom(db, insertedRow),
      superseded,
    }
  })
}

export function commitSupervisorAutoReply(
  db: DatabaseSync,
  input: {
    sourceTurnId: string
    primarySessionId: string
    threadSessionId: string
    replyText: string
    reason: string
    expectedPrivacyRevision: number
    maxConsecutiveAutoReplies?: number
    now: number
  },
) {
  if (!supervisorSchemaAvailable(db)) return undefined
  return transaction(db, () => {
    const job = db.prepare(`
      SELECT status FROM task_thread_supervisor_jobs WHERE source_turn_id = ?
    `).get(input.sourceTurnId)
    if (job?.status !== 'running') return undefined

    const thread = findTaskThread(db, input.threadSessionId, input.primarySessionId, input.now)
    const countRow = db.prepare(`
      SELECT consecutive_auto_replies FROM task_threads WHERE session_id = ?
    `).get(input.threadSessionId)
    const consecutive = Number(countRow?.consecutive_auto_replies ?? 0)
    const unknownOp = Boolean(db.prepare(`
      SELECT 1 FROM operation_receipts WHERE turn_id = ? AND status = 'dispatched_unknown' LIMIT 1
    `).get(input.sourceTurnId))

    if (!thread
      || !isThreadFreshForSupervisor(db, input.threadSessionId, input.sourceTurnId)
      || consecutive >= (input.maxConsecutiveAutoReplies ?? maxConsecutiveAutoReplies)
      || unknownOp
      || workerMemoryPrivacyRevision(db) !== input.expectedPrivacyRevision) {
      return { declined: true as const }
    }

    const messageId = randomUUID()
    const targetTurnId = randomUUID()
    const watermark = Number(db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?')
      .get(input.threadSessionId)?.seq) + 1
    const currentMemRevision = memoryRevision(db)
    const sourceTurn = db.prepare('SELECT run_epoch FROM turns WHERE id = ?').get(input.sourceTurnId)
    const runEpoch = typeof sourceTurn?.run_epoch === 'string' ? sourceTurn.run_epoch : randomUUID()

    const turn: TurnV2 = insertTask(db, {
      id: targetTurnId,
      sessionId: input.threadSessionId,
      userMessageId: messageId,
      source: 'worker',
      title: thread.title,
      inputWatermarkSeq: watermark,
      memoryRevision: currentMemRevision,
      runEpoch,
      now: input.now,
    })

    const insertedRow = insertMessageV2(db, {
      id: messageId,
      sessionId: input.threadSessionId,
      turnId: targetTurnId,
      localId: null,
      role: 'system',
      text: input.replyText,
      attachments: [],
      createdAtMs: input.now,
    })

    storeTurnInput(db, turn, {
      instruction: input.replyText,
      attachmentIds: [],
      desktop: false,
      allowDesktop: false,
      allowWorkbenchTools: false,
      routing: threadRoutingInput(thread.config),
    })

    ensureTaskChain(db, turn)

    db.prepare(`
      INSERT INTO task_thread_auto_replies (
        message_id, session_id, source_turn_id, target_turn_id, reason, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(messageId, input.threadSessionId, input.sourceTurnId, targetTurnId, input.reason, input.now)

    db.prepare(`
      UPDATE task_threads
      SET consecutive_auto_replies = consecutive_auto_replies + 1,
        version = version + 1,
        last_active_at_ms = max(last_active_at_ms, ?),
        updated_at_ms = max(updated_at_ms, ?)
      WHERE session_id = ?
    `).run(input.now, input.now, input.threadSessionId)

    const resolvedCheckins = resolveThreadCheckinsInTransaction(db, input.threadSessionId, 'auto_replied', input.now)

    db.prepare(`
      UPDATE task_thread_supervisor_jobs
      SET status = 'auto_replied', updated_at_ms = ?, completed_at_ms = ?
      WHERE source_turn_id = ?
    `).run(input.now, input.now, input.sourceTurnId)

    return {
      declined: false as const,
      message: timelineMessageFrom(db, insertedRow),
      turn,
      resolvedCheckins,
    }
  })
}

export function listThreadSupervisorDirectorySummary(
  db: DatabaseSync,
  primarySessionId: string,
): Map<string, ThreadSupervisorDirectoryDigest> {
  const map = new Map<string, ThreadSupervisorDirectoryDigest>()
  if (!supervisorSchemaAvailable(db)) return map

  const openCheckins = db.prepare(`
    SELECT c.thread_session_id, c.category, c.summary, c.resolved_at_ms, c.resolved_reason
    FROM task_thread_checkins c
    WHERE c.primary_session_id = ?
      AND (c.resolved_at_ms IS NULL OR c.resolved_reason = 'viewed')
    ORDER BY c.created_at_ms DESC
  `).all(primarySessionId)
  for (const row of openCheckins) {
    const threadSessionId = String(row.thread_session_id)
    if (map.get(threadSessionId)?.pendingCheckin) continue
    map.set(threadSessionId, {
      ...map.get(threadSessionId),
      pendingCheckin: {
        category: String(row.category) as TaskThreadCheckinCategory,
        summary: String(row.summary),
        viewed: row.resolved_reason === 'viewed',
      },
    })
  }

  const autoReplies = db.prepare(`
    SELECT tt.session_id, tt.consecutive_auto_replies,
      (SELECT ar.reason FROM task_thread_auto_replies ar WHERE ar.session_id = tt.session_id ORDER BY ar.created_at_ms DESC LIMIT 1) AS latest_reason
    FROM task_threads tt
    WHERE tt.primary_session_id = ? AND tt.consecutive_auto_replies > 0
  `).all(primarySessionId)
  for (const row of autoReplies) {
    const threadSessionId = String(row.session_id)
    if (typeof row.latest_reason !== 'string') continue
    map.set(threadSessionId, {
      ...map.get(threadSessionId),
      recentAutoReply: {
        count: Number(row.consecutive_auto_replies),
        reason: row.latest_reason,
      },
    })
  }

  return map
}

export function readRecentPrimaryExchanges(db: DatabaseSync, primarySessionId: string, limit = 6) {
  return db.prepare(`
    SELECT user_excerpt, assistant_excerpt, entry_kind
    FROM archived_exchanges
    WHERE session_id = ? AND entry_kind IN ('exchange', 'legacy')
    ORDER BY settled_order DESC
    LIMIT ?
  `).all(primarySessionId, limit).reverse().map((row) => ({
    userText: String(row.user_excerpt ?? ''),
    assistantText: String(row.assistant_excerpt ?? ''),
  }))
}
