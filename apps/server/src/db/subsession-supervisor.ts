import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  AttachmentV2,
  MessageCard,
  TaskThreadCheckinCategory,
  TaskThreadCheckinResolvedReason,
  TurnV2,
} from '@hachimi/protocol'
import { desktopTakeoverSchemaAvailable } from './desktop-takeover-ops.ts'
import { suppressedArchivedExchangeFilter } from './context-suppression.ts'
import { transaction } from './database.ts'
import { insertMessageCards, markThreadCardsStale } from './message-cards.ts'
import { memoryRevision, workerMemoryPrivacyRevision } from './memory-items.ts'
import { hasExternalForget } from './memory-privacy.ts'
import { memoryV2Version } from './migration-memory-v2.ts'
import { permissionNoticesSchemaAvailable } from './migration-permission-notices.ts'
import { supervisorSchemaAvailable } from './migration-subsession-supervisor.ts'
import { supervisorEvidenceSchemaAvailable } from './migration-supervisor-evidence.ts'
import { taskThreadsV2Version } from './migration-task-threads-v2.ts'
import { insertTask, storeTurnInput } from './primary-tasks.ts'
import { timelineMessageFrom, turnV2From } from './rows.ts'
import { insertMessageV2 } from './sessions.ts'
import { ensureTaskChain, taskChainSchemaAvailable } from './task-chains.ts'
import { findTaskThread, threadRoutingInput } from './task-threads.ts'

export const maxConsecutiveAutoReplies = 5

function normalizeEvidenceIds(evidenceIds?: readonly string[]): string[] | undefined {
  if (!evidenceIds?.length) return undefined
  const unique = [...new Set(evidenceIds.map((id) => id.trim()).filter(Boolean))]
  return unique.length > 0 ? unique : undefined
}

export function readSupervisorJobEvidenceIds(db: DatabaseSync, sourceTurnId: string): string[] {
  if (!supervisorEvidenceSchemaAvailable(db)) return []
  const row = db.prepare('SELECT evidence_ids_json FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(sourceTurnId)
  if (typeof row?.evidence_ids_json !== 'string' || !row.evidence_ids_json) return []
  try {
    const parsed: unknown = JSON.parse(row.evidence_ids_json)
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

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

export function claimNextCoalescedSupervisorJob(
  db: DatabaseSync,
  primarySessionId: string,
  now: number,
  excludeTurnIds?: ReadonlySet<string>,
): {
  job: SupervisorJobRow
  coalescedTurnIds: string[]
} | undefined {
  if (!supervisorSchemaAvailable(db)) return undefined
  return transaction(db, () => {
    let pendingRows: Record<string, unknown>[]
    if (excludeTurnIds && excludeTurnIds.size > 0) {
      const allPending = db.prepare(`
        SELECT source_turn_id, primary_session_id, thread_session_id, source_status, source_reason, created_at_ms
        FROM task_thread_supervisor_jobs
        WHERE primary_session_id = ? AND status = 'pending'
        ORDER BY created_at_ms ASC, rowid ASC
      `).all(primarySessionId)
      if (!allPending.length) return undefined
      const byThread = new Map<string, typeof allPending>()
      for (const row of allPending) {
        const tid = String(row.thread_session_id)
        let group = byThread.get(tid)
        if (!group) {
          group = []
          byThread.set(tid, group)
        }
        group.push(row)
      }
      let selected: typeof allPending | undefined
      for (const group of byThread.values()) {
        if (!excludeTurnIds.has(String(group.at(-1)!.source_turn_id))) {
          selected = group
          break
        }
      }
      if (!selected) return undefined
      pendingRows = selected
    } else {
      const first = db.prepare(`
        SELECT thread_session_id FROM task_thread_supervisor_jobs
        WHERE primary_session_id = ? AND status = 'pending'
        ORDER BY created_at_ms ASC, rowid ASC LIMIT 1
      `).get(primarySessionId)
      if (!first || typeof first.thread_session_id !== 'string') return undefined
      const threadSessionId = first.thread_session_id
      pendingRows = db.prepare(`
        SELECT source_turn_id, primary_session_id, thread_session_id, source_status, source_reason, created_at_ms
        FROM task_thread_supervisor_jobs
        WHERE primary_session_id = ? AND thread_session_id = ? AND status = 'pending'
        ORDER BY created_at_ms ASC, rowid ASC
      `).all(primarySessionId, threadSessionId)
      if (!pendingRows.length) return undefined
    }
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

export function validateSupervisorEvidenceIdsInTransaction(
  db: DatabaseSync,
  input: {
    primarySessionId: string
    threadSessionId: string
    primaryWatermarkSeq: number
    memoryRevision: number
    evidenceIds: readonly string[]
    vaultReady?: boolean
    now: number
  },
): { ok: true } | { ok: false; invalidIds: string[] } {
  const invalidIds: string[] = []
  const hasV2 = Number(db.prepare('PRAGMA user_version').get()?.user_version) >= memoryV2Version
  const checkMemory = db.prepare(`
    WITH RECURSIVE forgotten(id) AS (
      SELECT id FROM memory_items WHERE status = 'forgotten'
      UNION SELECT m.id FROM memory_items m JOIN forgotten f ON m.superseded_by_id = f.id
    )
    SELECT 1 FROM memory_items
    WHERE id NOT IN (SELECT id FROM forgotten)
      AND status = 'active'
      AND created_revision <= ?
      AND (retired_revision IS NULL OR retired_revision > ?)
      AND (id = ? OR fact_key = ? OR (category || ':' || fact_key) = ?${hasV2 ? ' OR handle = ?' : ''})
    LIMIT 1
  `)
  const checkMessage = db.prepare(`
    SELECT 1 FROM messages
    WHERE id = ? AND ((session_id = ? AND seq <= ?) OR session_id = ?)
    LIMIT 1
  `)
  const checkTurn = db.prepare(`
    SELECT 1 FROM turns
    WHERE id = ? AND session_id IN (?, ?)
    LIMIT 1
  `)
  const checkInitialBrief = db.prepare(`
    SELECT 1 FROM task_threads
    WHERE session_id = ? AND primary_session_id = ?
      AND initial_brief IS NOT NULL AND trim(initial_brief) <> ''
    LIMIT 1
  `)
  const checkAmbientWatch = db.prepare(`
    SELECT 1 FROM watch_items w
    JOIN ambient_source_grants g ON g.id = w.source_grant_id AND g.grant_generation = w.grant_generation
    WHERE w.id = ?
      AND g.enabled = 1 AND g.last_status NOT IN ('paused','revoked','stale')
      AND w.approval_status = 'approved' AND w.status IN ('watching','notified')
      AND w.expires_at_ms > ? AND trim(replace(w.title, char(12288), ' ')) <> ''
    LIMIT 1
  `)

  for (const rawRef of input.evidenceIds) {
    const ref = rawRef.trim()
    if (!ref) {
      invalidIds.push(rawRef)
      continue
    }
    const inMemory = Boolean(hasV2
      ? checkMemory.get(input.memoryRevision, input.memoryRevision, ref, ref, ref, ref)
      : checkMemory.get(input.memoryRevision, input.memoryRevision, ref, ref, ref))
    if (inMemory) continue
    if (checkMessage.get(ref, input.primarySessionId, input.primaryWatermarkSeq, input.threadSessionId)) continue
    if (checkTurn.get(ref, input.primarySessionId, input.threadSessionId)) continue
    if ((ref === input.threadSessionId || ref === 'initial_brief')
      && checkInitialBrief.get(input.threadSessionId, input.primarySessionId)) continue
    if (input.vaultReady !== false && checkAmbientWatch.get(ref, input.now)) continue
    invalidIds.push(rawRef)
  }

  return invalidIds.length === 0 ? { ok: true } : { ok: false, invalidIds }
}

export function commitSupervisorSilent(
  db: DatabaseSync,
  input: {
    sourceTurnId: string
    primarySessionId: string
    threadSessionId: string
    expectedPrivacyRevision: number
    evidenceIds?: readonly string[]
    primaryWatermarkSeq?: number
    memoryRevision?: number
    vaultReady?: boolean
    maxConsecutiveAutoReplies?: number
    now: number
  },
):
  | { committed: true }
  | {
    committed: false
    reason: 'not_running' | 'stale' | 'source_not_completed' | 'unknown_operation' | 'auto_reply_cap_reached' | 'privacy_changed' | 'invalid_evidence'
    invalidEvidenceIds?: string[]
  } {
  if (!supervisorSchemaAvailable(db)) return { committed: false, reason: 'not_running' }
  return transaction(db, () => {
    const job = db.prepare(`
      SELECT status, source_status FROM task_thread_supervisor_jobs
      WHERE source_turn_id = ? AND primary_session_id = ? AND thread_session_id = ?
    `).get(input.sourceTurnId, input.primarySessionId, input.threadSessionId)
    if (job?.status !== 'running') return { committed: false, reason: 'not_running' as const }
    if (job.source_status !== 'completed') return { committed: false, reason: 'source_not_completed' as const }
    if (!isThreadFreshForSupervisor(db, input.threadSessionId, input.sourceTurnId)) {
      return { committed: false, reason: 'stale' as const }
    }
    const unknownOp = Boolean(db.prepare(`
      SELECT 1 FROM operation_receipts WHERE turn_id = ? AND status = 'dispatched_unknown' LIMIT 1
    `).get(input.sourceTurnId))
    if (unknownOp) return { committed: false, reason: 'unknown_operation' as const }
    const countRow = db.prepare(`
      SELECT consecutive_auto_replies FROM task_threads WHERE session_id = ?
    `).get(input.threadSessionId)
    const consecutive = Number(countRow?.consecutive_auto_replies ?? 0)
    if (consecutive >= (input.maxConsecutiveAutoReplies ?? maxConsecutiveAutoReplies)) {
      return { committed: false, reason: 'auto_reply_cap_reached' as const }
    }
    if (workerMemoryPrivacyRevision(db) !== input.expectedPrivacyRevision) {
      return { committed: false, reason: 'privacy_changed' as const }
    }
    const normalizedEvidenceIds = normalizeEvidenceIds(input.evidenceIds)
    if (input.evidenceIds?.length) {
      const primaryWatermarkSeq = input.primaryWatermarkSeq ?? Number(
        db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?').get(input.primarySessionId)?.seq ?? 0,
      )
      const check = validateSupervisorEvidenceIdsInTransaction(db, {
        primarySessionId: input.primarySessionId,
        threadSessionId: input.threadSessionId,
        primaryWatermarkSeq,
        memoryRevision: input.memoryRevision ?? memoryRevision(db),
        evidenceIds: input.evidenceIds,
        vaultReady: input.vaultReady,
        now: input.now,
      })
      if (!check.ok) return { committed: false, reason: 'invalid_evidence' as const, invalidEvidenceIds: check.invalidIds }
    }
    if (!commitSupervisorNoop(db, input.sourceTurnId, 'silent', input.now, normalizedEvidenceIds)) {
      return { committed: false, reason: 'not_running' as const }
    }
    return { committed: true as const }
  })
}

export function commitSupervisorNoop(
  db: DatabaseSync,
  sourceTurnId: string,
  status: 'silent' | 'suppressed',
  now: number,
  evidenceIds?: readonly string[],
) {
  if (!supervisorSchemaAvailable(db)) return false
  const normalized = normalizeEvidenceIds(evidenceIds)
  const result = supervisorEvidenceSchemaAvailable(db)
    ? db.prepare(`
      UPDATE task_thread_supervisor_jobs
      SET status = ?, evidence_ids_json = ?, updated_at_ms = ?, completed_at_ms = ?
      WHERE source_turn_id = ? AND status IN ('pending', 'running')
    `).run(status, normalized ? JSON.stringify(normalized) : null, now, now, sourceTurnId)
    : db.prepare(`
      UPDATE task_thread_supervisor_jobs
      SET status = ?, updated_at_ms = ?, completed_at_ms = ?
      WHERE source_turn_id = ? AND status IN ('pending', 'running')
    `).run(status, now, now, sourceTurnId)
  return Boolean(result.changes)
}

export function suppressPendingViewedJobs(db: DatabaseSync, threadSessionId: string, now: number) {
  if (!supervisorSchemaAvailable(db)) return []
  return db.prepare(`
    UPDATE task_thread_supervisor_jobs
    SET status = 'suppressed', updated_at_ms = ?, completed_at_ms = ?
    WHERE thread_session_id = ? AND status = 'pending'
    RETURNING source_turn_id
  `).all(now, now, threadSessionId).map((row) => String(row.source_turn_id))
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

export function isOwnedTaskThread(db: DatabaseSync, threadSessionId: string, primarySessionId: string) {
  return Boolean(db.prepare(`
    SELECT 1 FROM task_threads WHERE session_id = ? AND primary_session_id = ?
  `).get(threadSessionId, primarySessionId))
}

export function readTaskThreadDisplayRaw(db: DatabaseSync, threadSessionId: string, primarySessionId: string) {
  const row = db.prepare(`
    SELECT title, cwd, branch_label FROM task_threads
    WHERE session_id = ? AND primary_session_id = ?
  `).get(threadSessionId, primarySessionId)
  if (!row) return undefined
  return {
    title: typeof row.title === 'string' ? row.title : '',
    cwd: typeof row.cwd === 'string' ? row.cwd : null,
    branchLabel: typeof row.branch_label === 'string' ? row.branch_label : null,
  }
}

export function commitPermissionNotice(
  db: DatabaseSync,
  input: {
    permissionId: string
    primarySessionId: string
    threadSessionId: string
    threadTitle: string
    repoName: string | null
    branchLabel: string | null
    summary: string
    plainText: string
    viewedAtMs: number | null
    now: number
  },
) {
  if (!permissionNoticesSchemaAvailable(db)) return undefined
  return transaction(db, () => {
    const thread = db.prepare(`
      SELECT 1 FROM task_threads
      WHERE session_id = ? AND primary_session_id = ? AND launch_state = 'started'
    `).get(input.threadSessionId, input.primarySessionId)
    if (!thread) return undefined

    const openPermission = db.prepare(`
      SELECT 1 FROM permission_requests p
      JOIN turns t ON t.id = p.turn_id
      WHERE p.id = ? AND p.session_id = ? AND p.status = 'pending'
        AND p.expires_at_ms > ? AND t.execution_status = 'running' AND t.run_epoch = p.run_epoch
    `).get(input.permissionId, input.threadSessionId, input.now)
    if (!openPermission) return undefined

    const existing = db.prepare(`
      SELECT 1 FROM task_thread_permission_notices WHERE permission_id = ?
    `).get(input.permissionId)
    if (existing) return undefined

    const messageId = randomUUID()
    const insertedRow = insertMessageV2(db, {
      id: messageId,
      sessionId: input.primarySessionId,
      turnId: null,
      localId: null,
      role: 'system',
      kind: 'system_notice',
      text: input.plainText,
      attachments: [],
      createdAtMs: input.now,
    })

    db.prepare(`
      INSERT INTO task_thread_permission_notices (
        message_id, permission_id, primary_session_id, thread_session_id,
        thread_title, repo_name, branch_label, summary, viewed_at_ms, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      messageId, input.permissionId, input.primarySessionId, input.threadSessionId,
      input.threadTitle, input.repoName, input.branchLabel, input.summary, input.viewedAtMs, input.now,
    )

    return { message: timelineMessageFrom(db, insertedRow) }
  })
}

export function markThreadPermissionNoticesViewed(
  db: DatabaseSync,
  threadSessionId: string,
  now: number,
): ResolvedCheckinsEvent | undefined {
  if (!permissionNoticesSchemaAvailable(db)) return undefined
  return transaction(db, () => {
    const rows = db.prepare(`
      UPDATE task_thread_permission_notices
      SET viewed_at_ms = ?
      WHERE thread_session_id = ?
        AND viewed_at_ms IS NULL
        AND EXISTS (
          SELECT 1 FROM permission_requests p
          WHERE p.id = permission_id AND p.status = 'pending' AND p.expires_at_ms > ?
        )
      RETURNING message_id, primary_session_id
    `).all(now, threadSessionId, now)
    if (!rows.length) return undefined
    const sorted = [...rows].sort((a, b) => String(a.message_id).localeCompare(String(b.message_id)))
    return {
      primarySessionId: String(sorted[0]!.primary_session_id),
      threadSessionId,
      messageIds: sorted.map((r) => String(r.message_id)),
      resolvedAtMs: now,
      resolvedReason: 'viewed',
    }
  })
}

export function readPermissionNoticeResolution(
  db: DatabaseSync,
  permissionId: string,
  now: number,
): ResolvedCheckinsEvent | undefined {
  if (!permissionNoticesSchemaAvailable(db)) return undefined
  const row = db.prepare(`
    SELECT n.message_id, n.primary_session_id, n.thread_session_id, p.status, p.resolved_at_ms
    FROM task_thread_permission_notices n
    JOIN permission_requests p ON p.id = n.permission_id
    WHERE n.permission_id = ? AND p.status <> 'pending'
  `).get(permissionId)
  if (!row) return undefined
  const status = String(row.status)
  const resolvedReason: TaskThreadCheckinResolvedReason = (status === 'approved' || status === 'rejected') ? 'replied' : 'cancelled'
  const resolvedAtMs = typeof row.resolved_at_ms === 'number' ? row.resolved_at_ms : now
  return {
    primarySessionId: String(row.primary_session_id),
    threadSessionId: String(row.thread_session_id),
    messageIds: [String(row.message_id)],
    resolvedAtMs,
    resolvedReason,
  }
}

function supervisorEventDeliveryPrivacyDrifted(db: DatabaseSync, sourceTurnId: string, primarySessionId: string): boolean {
  if (!taskChainSchemaAvailable(db)) return false
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < memoryV2Version) return false
  const row = db.prepare(`
    SELECT d.home_scope, d.target_json, b.invalidation_reason
    FROM session_deliveries d
    JOIN session_bindings b ON b.home_scope = d.home_scope
    WHERE d.turn_id = ? AND b.router_id = ?
    ORDER BY d.attempt_no DESC, d.rowid DESC
    LIMIT 1
  `).get(sourceTurnId, primarySessionId) as {
    home_scope?: unknown
    target_json?: unknown
    invalidation_reason?: unknown
  } | undefined
  if (!row || typeof row.home_scope !== 'string') return false
  if (row.invalidation_reason === 'router_privacy_changed') return true
  if (typeof row.target_json !== 'string') return false
  try {
    const parsed = JSON.parse(row.target_json) as { memory?: unknown; projection?: { privacy?: unknown } }
    const privacy = parsed.projection?.privacy
    const memory = parsed.memory
    if (typeof privacy === 'number' && typeof memory === 'number') {
      return hasExternalForget(db, privacy, row.home_scope, memory)
    }
  } catch {
    return true
  }
  return false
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
    attachments?: readonly AttachmentV2[]
    cards?: readonly MessageCard[]
    evidenceIds?: readonly string[]
    expectedPrivacyRevision?: number
    verifyPrivacy?: () => boolean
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
    if (
      (input.expectedPrivacyRevision !== undefined && workerMemoryPrivacyRevision(db) !== input.expectedPrivacyRevision)
      || (input.verifyPrivacy && !input.verifyPrivacy())
      || supervisorEventDeliveryPrivacyDrifted(db, input.sourceTurnId, input.primarySessionId)
    ) {
      commitSupervisorNoop(db, input.sourceTurnId, 'suppressed', input.now)
      return { suppressed: true as const }
    }

    const superseded = resolveThreadCheckinsInTransaction(db, input.threadSessionId, 'superseded', input.now)
    const staleCards = markThreadCardsStale(db, input.threadSessionId, input.now)
    const messageId = randomUUID()
    const insertedRow = insertMessageV2(db, {
      id: messageId,
      sessionId: input.primarySessionId,
      turnId: null,
      localId: null,
      role: 'assistant',
      text: input.plainText,
      attachments: [...(input.attachments ?? [])],
      createdAtMs: input.now,
    })

    if (input.cards?.length) {
      insertMessageCards(db, {
        messageId,
        sessionId: input.primarySessionId,
        cards: input.cards,
        targetThreadSessionId: input.threadSessionId,
        now: input.now,
      })
    }

    db.prepare(`
      INSERT INTO task_thread_checkins (
        message_id, primary_session_id, thread_session_id, source_turn_id, category, summary, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(messageId, input.primarySessionId, input.threadSessionId, input.sourceTurnId, input.category, input.summary, input.now)

    const normalizedEvidenceIds = normalizeEvidenceIds(input.evidenceIds)
    if (supervisorEvidenceSchemaAvailable(db)) {
      db.prepare(`
        UPDATE task_thread_supervisor_jobs
        SET status = 'notified_user', evidence_ids_json = ?, updated_at_ms = ?, completed_at_ms = ?
        WHERE source_turn_id = ?
      `).run(normalizedEvidenceIds ? JSON.stringify(normalizedEvidenceIds) : null, input.now, input.now, input.sourceTurnId)
    } else {
      db.prepare(`
        UPDATE task_thread_supervisor_jobs
        SET status = 'notified_user', updated_at_ms = ?, completed_at_ms = ?
        WHERE source_turn_id = ?
      `).run(input.now, input.now, input.sourceTurnId)
    }

    return {
      suppressed: false as const,
      message: timelineMessageFrom(db, insertedRow),
      superseded,
      staleCards,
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
    evidenceIds?: readonly string[]
    primaryWatermarkSeq?: number
    memoryRevision?: number
    vaultReady?: boolean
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

    const currentMemRevision = memoryRevision(db)
    const normalizedEvidenceIds = normalizeEvidenceIds(input.evidenceIds)
    if (input.evidenceIds?.length) {
      const primaryWatermarkSeq = input.primaryWatermarkSeq ?? Number(
        db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?').get(input.primarySessionId)?.seq ?? 0,
      )
      const check = validateSupervisorEvidenceIdsInTransaction(db, {
        primarySessionId: input.primarySessionId,
        threadSessionId: input.threadSessionId,
        primaryWatermarkSeq,
        memoryRevision: input.memoryRevision ?? currentMemRevision,
        evidenceIds: input.evidenceIds,
        vaultReady: input.vaultReady,
        now: input.now,
      })
      if (!check.ok) {
        return { declined: true as const, invalidEvidenceIds: check.invalidIds }
      }
    }

    const messageId = randomUUID()
    const targetTurnId = randomUUID()
    const watermark = Number(db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?')
      .get(input.threadSessionId)?.seq) + 1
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
    const staleCards = markThreadCardsStale(db, input.threadSessionId, input.now)

    if (supervisorEvidenceSchemaAvailable(db)) {
      db.prepare(`
        UPDATE task_thread_supervisor_jobs
        SET status = 'auto_replied', evidence_ids_json = ?, updated_at_ms = ?, completed_at_ms = ?
        WHERE source_turn_id = ?
      `).run(normalizedEvidenceIds ? JSON.stringify(normalizedEvidenceIds) : null, input.now, input.now, input.sourceTurnId)
    } else {
      db.prepare(`
        UPDATE task_thread_supervisor_jobs
        SET status = 'auto_replied', updated_at_ms = ?, completed_at_ms = ?
        WHERE source_turn_id = ?
      `).run(input.now, input.now, input.sourceTurnId)
    }

    return {
      declined: false as const,
      message: timelineMessageFrom(db, insertedRow),
      turn,
      resolvedCheckins,
      staleCards,
    }
  })
}

export function listThreadSupervisorDirectorySummary(
  db: DatabaseSync,
  primarySessionId: string,
  now = Date.now(),
): Map<string, ThreadSupervisorDirectoryDigest> {
  const map = new Map<string, ThreadSupervisorDirectoryDigest>()
  if (!supervisorSchemaAvailable(db)) return map

  if (permissionNoticesSchemaAvailable(db)) {
    const permissionNotices = db.prepare(`
      SELECT n.thread_session_id, n.summary, n.viewed_at_ms
      FROM permission_requests p
      CROSS JOIN task_thread_permission_notices n ON n.permission_id = p.id
      WHERE p.status = 'pending' AND p.expires_at_ms > ? AND n.primary_session_id = ?
      ORDER BY n.created_at_ms DESC, n.message_id DESC
    `).all(now, primarySessionId)
    for (const row of permissionNotices) {
      const threadSessionId = String(row.thread_session_id)
      if (map.get(threadSessionId)?.pendingCheckin) continue
      map.set(threadSessionId, {
        ...map.get(threadSessionId),
        pendingCheckin: {
          category: 'blocker',
          summary: String(row.summary),
          viewed: row.viewed_at_ms !== null,
        },
      })
    }
  }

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
  const filter = suppressedArchivedExchangeFilter(db, 'e')
  return db.prepare(`
    SELECT e.user_excerpt, e.assistant_excerpt, e.entry_kind
    FROM archived_exchanges e
    WHERE e.session_id = ? AND e.entry_kind IN ('exchange', 'legacy') ${filter}
    ORDER BY e.settled_order DESC
    LIMIT ?
  `).all(primarySessionId, limit).reverse().map((row) => ({
    userText: String(row.user_excerpt ?? ''),
    assistantText: String(row.assistant_excerpt ?? ''),
  }))
}
