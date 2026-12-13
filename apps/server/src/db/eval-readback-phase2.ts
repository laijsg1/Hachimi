import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { ModelUsageQuery, ModelUsageSummary } from '@hachimi/protocol'
import { openReadOnlyDatabase } from './database.ts'
import { readModelUsageSummary } from './model-usage-summary.ts'

export type EvaluationBrokerApprovalRecord = {
  permissionId: string
  turnId: string
  generation: number
  accountId: string
  connectionId: string | null
  accountLabel: string | null
  toolName: string
  canonicalParamsHash: string
  credentialVersion: number
  grantId: string
  consumedAtMs: number | null
  toolCallId: string | null
  permissionStatus: string | null
  selectedOptionId: string | null
  action: string | null
  targetSummary: string | null
  permissionCreatedAtMs: number | null
  permissionResolvedAtMs: number | null
  permissionExpiresAtMs: number | null
}

export type EvaluationPermissionAuditRecord = {
  id: string
  sessionId: string
  turnId: string
  toolCallId: string
  action: string | null
  targetSummary: string | null
  status: string
  selectedOptionId: string | null
  createdAtMs: number
  resolvedAtMs: number | null
  expiresAtMs: number
  runEpoch: string
}

export type EvaluationOperationReceiptRecord = {
  id: string
  turnId: string
  generation: number
  toolCallId: string
  targetSummary: string | null
  status: string
  permissionClaimed: boolean
  createdAtMs: number
  updatedAtMs: number
}

export type EvaluationBrokerAudit = {
  approvals: EvaluationBrokerApprovalRecord[]
  permissions: EvaluationPermissionAuditRecord[]
  receipts: EvaluationOperationReceiptRecord[]
}

export type EvaluationSupervisorDecisionOutcome =
  | 'auto_replied'
  | 'asked_user'
  | 'notified_milestone'
  | 'silent'
  | 'suppressed'
  | 'pending'

export type EvaluationSupervisorDecisionEvent = {
  sourceTurnId: string
  threadSessionId: string
  threadTitle: string | null
  primarySessionId: string
  sourceStatus: string
  status: string
  outcome: EvaluationSupervisorDecisionOutcome
  sourceReason: string | null
  autoReplyCount: number
  threadAutoReplyCount: number
  consecutiveAutoReplies: number
  autoReplyMessageId: string | null
  autoReplyTargetTurnId: string | null
  autoReplyReason: string | null
  checkinMessageId: string | null
  checkinCategory: string | null
  checkinSummary: string | null
  checkinResolvedReason: string | null
  createdAtMs: number
  updatedAtMs: number
  completedAtMs: number | null
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  if (!tableExists(db, table)) return false
  const rows = db.prepare(`PRAGMA table_info(${table})`).all()
  return rows.some((row) => row.name === column)
}

function optString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function optNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function readEvaluationBrokerAuditFromDb(db: DatabaseSync): EvaluationBrokerAudit {
  const hasAccounts = tableExists(db, 'broker_accounts')
  const hasPermissions = tableExists(db, 'permission_requests')

  const approvals: EvaluationBrokerApprovalRecord[] = tableExists(db, 'broker_approvals')
    ? db.prepare(`
      SELECT
        a.permission_id,
        a.turn_id,
        a.generation,
        a.account_id,
        ${hasAccounts ? 'ba.connection_id' : 'NULL'} AS connection_id,
        ${hasAccounts ? 'ba.label' : 'NULL'} AS account_label,
        a.tool_name,
        a.canonical_params_hash,
        a.credential_version,
        a.grant_id,
        a.consumed_at_ms,
        ${hasPermissions ? 'p.tool_call_id' : 'NULL'} AS tool_call_id,
        ${hasPermissions ? 'p.status' : 'NULL'} AS permission_status,
        ${hasPermissions ? 'p.selected_option_id' : 'NULL'} AS selected_option_id,
        ${hasPermissions ? 'p.action' : 'NULL'} AS action,
        ${hasPermissions ? 'p.target_summary' : 'NULL'} AS target_summary,
        ${hasPermissions ? 'p.created_at_ms' : 'NULL'} AS permission_created_at_ms,
        ${hasPermissions ? 'p.resolved_at_ms' : 'NULL'} AS permission_resolved_at_ms,
        ${hasPermissions ? 'p.expires_at_ms' : 'NULL'} AS permission_expires_at_ms
      FROM broker_approvals a
      ${hasAccounts ? 'LEFT JOIN broker_accounts ba ON ba.id = a.account_id' : ''}
      ${hasPermissions ? 'LEFT JOIN permission_requests p ON p.id = a.permission_id' : ''}
      ORDER BY a.rowid ASC
    `).all().map((row) => ({
      permissionId: String(row.permission_id),
      turnId: String(row.turn_id),
      generation: Number(row.generation),
      accountId: String(row.account_id),
      connectionId: optString(row.connection_id),
      accountLabel: optString(row.account_label),
      toolName: String(row.tool_name),
      canonicalParamsHash: String(row.canonical_params_hash),
      credentialVersion: Number(row.credential_version),
      grantId: String(row.grant_id),
      consumedAtMs: optNumber(row.consumed_at_ms),
      toolCallId: optString(row.tool_call_id),
      permissionStatus: optString(row.permission_status),
      selectedOptionId: optString(row.selected_option_id),
      action: optString(row.action),
      targetSummary: optString(row.target_summary),
      permissionCreatedAtMs: optNumber(row.permission_created_at_ms),
      permissionResolvedAtMs: optNumber(row.permission_resolved_at_ms),
      permissionExpiresAtMs: optNumber(row.permission_expires_at_ms),
    }))
    : []

  const permissions: EvaluationPermissionAuditRecord[] = hasPermissions
    ? db.prepare(`
      SELECT
        id,
        session_id,
        turn_id,
        tool_call_id,
        action,
        target_summary,
        status,
        selected_option_id,
        created_at_ms,
        resolved_at_ms,
        expires_at_ms,
        run_epoch
      FROM permission_requests
      ORDER BY created_at_ms ASC, rowid ASC
    `).all().map((row) => ({
      id: String(row.id),
      sessionId: String(row.session_id),
      turnId: String(row.turn_id),
      toolCallId: String(row.tool_call_id),
      action: optString(row.action),
      targetSummary: optString(row.target_summary),
      status: String(row.status),
      selectedOptionId: optString(row.selected_option_id),
      createdAtMs: Number(row.created_at_ms),
      resolvedAtMs: optNumber(row.resolved_at_ms),
      expiresAtMs: Number(row.expires_at_ms),
      runEpoch: String(row.run_epoch),
    }))
    : []

  const hasReceipts = tableExists(db, 'operation_receipts')
  const hasPermissionClaimed = columnExists(db, 'operation_receipts', 'permission_claimed')
  const receipts: EvaluationOperationReceiptRecord[] = hasReceipts
    ? db.prepare(`
      SELECT
        id,
        turn_id,
        generation,
        tool_call_id,
        target_summary,
        status,
        ${hasPermissionClaimed ? 'permission_claimed' : '0'} AS permission_claimed,
        created_at_ms,
        updated_at_ms
      FROM operation_receipts
      ORDER BY created_at_ms ASC, rowid ASC
    `).all().map((row) => ({
      id: String(row.id),
      turnId: String(row.turn_id),
      generation: Number(row.generation),
      toolCallId: String(row.tool_call_id),
      targetSummary: optString(row.target_summary),
      status: String(row.status),
      permissionClaimed: Number(row.permission_claimed ?? 0) === 1,
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    }))
    : []

  return { approvals, permissions, receipts }
}

function withEvalReadbackDb<T>(dbPath: string, fn: (db: DatabaseSync) => T): T {
  let db: DatabaseSync
  try {
    db = openReadOnlyDatabase(dbPath)
  } catch (readOnlyError) {
    // After SIGKILL in WAL mode, SQLite may require crash recovery before reads can proceed.
    // Retry read-write recovery ONLY when the database file already exists so we never create empty files.
    if (!existsSync(dbPath)) throw readOnlyError
    try {
      db = new DatabaseSync(dbPath)
      db.exec('PRAGMA busy_timeout = 5000;')
    } catch {
      throw readOnlyError
    }
  }
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

export function readEvaluationBrokerAudit(dbPath: string): EvaluationBrokerAudit {
  return withEvalReadbackDb(dbPath, (db) => readEvaluationBrokerAuditFromDb(db))
}

function deriveSupervisorOutcome(
  status: string,
  checkinCategory: string | null,
): EvaluationSupervisorDecisionOutcome {
  if (status === 'auto_replied') return 'auto_replied'
  if (status === 'silent') return 'silent'
  if (status === 'suppressed') return 'suppressed'
  if (status === 'notified_user') {
    return checkinCategory === 'milestone' ? 'notified_milestone' : 'asked_user'
  }
  return 'pending'
}

export function readEvaluationSupervisorDecisionsFromDb(db: DatabaseSync): EvaluationSupervisorDecisionEvent[] {
  if (!tableExists(db, 'task_thread_supervisor_jobs')) return []
  const hasAutoReplies = tableExists(db, 'task_thread_auto_replies')
  const hasCheckins = tableExists(db, 'task_thread_checkins')
  const hasTaskThreads = tableExists(db, 'task_threads')
  const hasSessions = tableExists(db, 'sessions')
  const hasConsecutive = columnExists(db, 'task_threads', 'consecutive_auto_replies')
  const hasThreadTitle = columnExists(db, 'task_threads', 'title')
  const hasSessionTitle = columnExists(db, 'sessions', 'title')
  const threadTitleExpr = hasThreadTitle && hasSessionTitle
    ? 'coalesce(tt.title, s.title)'
    : hasThreadTitle
      ? 'tt.title'
      : hasSessionTitle
        ? 's.title'
        : 'NULL'

  const rows = db.prepare(`
    SELECT
      j.source_turn_id,
      j.primary_session_id,
      j.thread_session_id,
      ${threadTitleExpr} AS thread_title,
      j.source_status,
      j.status,
      j.source_reason,
      j.created_at_ms,
      j.updated_at_ms,
      j.completed_at_ms,
      ${hasConsecutive ? 'coalesce(tt.consecutive_auto_replies, 0)' : '0'} AS consecutive_auto_replies,
      ${hasAutoReplies ? 'ar.message_id' : 'NULL'} AS auto_reply_message_id,
      ${hasAutoReplies ? 'ar.target_turn_id' : 'NULL'} AS auto_reply_target_turn_id,
      ${hasAutoReplies ? 'ar.reason' : 'NULL'} AS auto_reply_reason,
      ${hasAutoReplies ? '(SELECT count(*) FROM task_thread_auto_replies ar2 WHERE ar2.source_turn_id = j.source_turn_id)' : '0'} AS auto_reply_count,
      ${hasAutoReplies ? '(SELECT count(*) FROM task_thread_auto_replies ar3 WHERE ar3.session_id = j.thread_session_id AND ar3.created_at_ms <= coalesce(j.completed_at_ms, j.updated_at_ms))' : '0'} AS thread_auto_reply_count,
      ${hasCheckins ? 'c.message_id' : 'NULL'} AS checkin_message_id,
      ${hasCheckins ? 'c.category' : 'NULL'} AS checkin_category,
      ${hasCheckins ? 'c.summary' : 'NULL'} AS checkin_summary,
      ${hasCheckins ? 'c.resolved_reason' : 'NULL'} AS checkin_resolved_reason
    FROM task_thread_supervisor_jobs j
    ${hasTaskThreads ? 'LEFT JOIN task_threads tt ON tt.session_id = j.thread_session_id' : ''}
    ${hasSessions ? 'LEFT JOIN sessions s ON s.id = j.thread_session_id' : ''}
    ${hasAutoReplies ? 'LEFT JOIN task_thread_auto_replies ar ON ar.source_turn_id = j.source_turn_id' : ''}
    ${hasCheckins ? 'LEFT JOIN task_thread_checkins c ON c.source_turn_id = j.source_turn_id' : ''}
    ORDER BY j.created_at_ms ASC, j.rowid ASC
  `).all()

  return rows.map((row) => {
    const status = String(row.status)
    const checkinCategory = optString(row.checkin_category)
    return {
      sourceTurnId: String(row.source_turn_id),
      threadSessionId: String(row.thread_session_id),
      threadTitle: optString(row.thread_title),
      primarySessionId: String(row.primary_session_id),
      sourceStatus: String(row.source_status),
      status,
      outcome: deriveSupervisorOutcome(status, checkinCategory),
      sourceReason: optString(row.source_reason),
      autoReplyCount: Number(row.auto_reply_count ?? 0),
      threadAutoReplyCount: Number(row.thread_auto_reply_count ?? 0),
      consecutiveAutoReplies: Number(row.consecutive_auto_replies ?? 0),
      autoReplyMessageId: optString(row.auto_reply_message_id),
      autoReplyTargetTurnId: optString(row.auto_reply_target_turn_id),
      autoReplyReason: optString(row.auto_reply_reason),
      checkinMessageId: optString(row.checkin_message_id),
      checkinCategory,
      checkinSummary: optString(row.checkin_summary),
      checkinResolvedReason: optString(row.checkin_resolved_reason),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
      completedAtMs: optNumber(row.completed_at_ms),
    }
  })
}

export function readEvaluationSupervisorDecisions(dbPath: string): EvaluationSupervisorDecisionEvent[] {
  return withEvalReadbackDb(dbPath, (db) => readEvaluationSupervisorDecisionsFromDb(db))
}

export function readEvaluationModelUsageSummaryFromDb(
  db: DatabaseSync,
  query: Partial<ModelUsageQuery> = {},
): ModelUsageSummary {
  const resolved: ModelUsageQuery = {
    fromMs: query.fromMs ?? 0,
    toMs: query.toMs ?? Number.MAX_SAFE_INTEGER,
    groupBy: query.groupBy ?? 'role',
    ...(query.role !== undefined && { role: query.role }),
    ...(query.origin !== undefined && { origin: query.origin }),
    ...(query.model !== undefined && { model: query.model }),
  }
  if (!tableExists(db, 'usage_attempts') || !tableExists(db, 'usage_calls')) {
    return {
      scope: {
        fromMs: resolved.fromMs,
        toMs: resolved.toMs,
        role: resolved.role ?? null,
        origin: resolved.origin ?? null,
        model: resolved.model ?? null,
        groupBy: resolved.groupBy,
        attemptsBeforeModelFilter: true,
        attempts: 0,
        knownCountAttempts: 0,
        unknownCountAttempts: 0,
        pendingAttempts: 0,
        attemptCountCoverage: null,
        knownExpectedCalls: 0,
        expectedCalls: 0,
        overallPairCoverage: null,
      },
      groups: [],
    }
  }
  return readModelUsageSummary(db, resolved)
}

export function readEvaluationModelUsageSummary(
  dbPath: string,
  query: Partial<ModelUsageQuery> = {},
): ModelUsageSummary {
  return withEvalReadbackDb(dbPath, (db) => readEvaluationModelUsageSummaryFromDb(db, query))
}
