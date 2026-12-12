import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { MemoryCategory } from '@hachimi/protocol'
import { openReadOnlyDatabase } from './database.ts'

export const INNER_EXPORT_TEMP_PREFIX = 'hachimi-inner-export-'

export const FORBIDDEN_INNER_EXPORT_TABLES = new Set([
  'vault_entries',
  'vault_state',
  'broker_accounts',
  'app_connectors',
  'pairing_codes',
  'push_tokens',
  'device_tokens',
  'oauth_transactions',
  'kv_state',
  'vault_operation_templates',
  'broker_approvals',
])

export const ALLOWED_INNER_EXPORT_TABLES = new Set([
  'sessions',
  'messages',
  'turns',
  'router_decisions',
  'steer_queue',
  'task_threads',
  'task_thread_supervisor_jobs',
  'task_thread_checkins',
  'task_thread_auto_replies',
  'task_thread_router_forwards',
  'memory_items',
  'ambient_source_grants',
  'watch_items',
  'ambient_alerts',
  'ambient_notices',
])

export type PainPointFlag =
  | 'short_corrective_followup'
  | 'manual_subsession_forwarding'
  | 'steer_event'
  | 'stop_event'
  | 'worker_failed_or_interrupted'

export type ExportedMessageRow = {
  id: string
  sessionId: string
  turnId: string | null
  seq: number
  role: 'user' | 'assistant' | 'system'
  text: string
  createdAtMs: number
  kind: string | null
  replyToMessageId: string | null
}

export type ExportedTurnRow = {
  id: string
  sessionId: string
  userMessageId: string
  executionStatus: string
  startedAtMs: number
  endedAtMs: number | null
  reason: string | null
  parentTurnId: string | null
  source: string
  title: string
  generation: number
  queuedAtMs: number
}

export type ExportedRouterDecisionRow = {
  routerTurnId: string
  originUserMessageId: string
  phase: string
  committedAction: string | null
  targetTurnId: string | null
  targetGeneration: number | null
  allowFallbackDispatch: boolean
  updatedAtMs: number
}

export type ExportedSteerRow = {
  id: string
  targetTurnId: string
  expectedGeneration: number
  instruction: string
  kind: 'steer' | 'append'
  status: string
  successorTurnId: string | null
  sourceMessageId: string | null
  createdAtMs: number
  updatedAtMs: number
}

export type ExportedTaskThreadRow = {
  sessionId: string
  primarySessionId: string
  anchorMessageId: string
  title: string
  branchLabel: string | null
  statusLabel: string | null
  latestPreview: string | null
  lastActiveAtMs: number
  createdAtMs: number
  updatedAtMs: number
  sourceMessageId: string | null
  initialTurnId: string | null
  launchState: string
  routingMode: string
  consecutiveAutoReplies: number
}

export type ExportedSupervisorJobRow = {
  sourceTurnId: string
  primarySessionId: string
  threadSessionId: string
  sourceStatus: string
  status: string
  sourceReason: string | null
  createdAtMs: number
  updatedAtMs: number
  completedAtMs: number | null
}

export type ExportedCheckinRow = {
  messageId: string
  primarySessionId: string
  threadSessionId: string
  sourceTurnId: string
  category: string
  summary: string
  resolvedAtMs: number | null
  resolvedReason: string | null
  createdAtMs: number
}

export type ExportedAutoReplyRow = {
  messageId: string
  sessionId: string
  sourceTurnId: string
  targetTurnId: string
  reason: string
  createdAtMs: number
}

export type ExportedRouterForwardRow = {
  messageId: string
  sessionId: string
  primaryMessageId: string
  routerTurnId: string
  createdAtMs: number
}

export type ExportedMemoryItemRow = {
  id: string
  category: MemoryCategory
  factKey: string
  content: string
  createdAtMs: number
  updatedAtMs: number
}

export type ExportedAmbientGrantMeta = {
  id: string
  connectorKind: string
  accountId: string
  label: string
  grantedReadTools: string[]
  allowedScope: string
  scopeHint: string
  grantGeneration: number
  intervalMs: number
  enabled: boolean
  lastSyncAtMs: number | null
  lastStatus: string
  createdAtMs: number
  updatedAtMs: number
}

export type ExportedWatchMeta = {
  id: string
  sourceGrantId: string
  kind: string
  title: string
  entityKind: string
  entityId: string
  queryTemplate: string
  resolvedPublicQuery: string
  publicSearchQuery: string | null
  approvalStatus: string
  status: string
  createdAtMs: number
  updatedAtMs: number
  lastEvidenceAtMs: number
}

export type ExportedAmbientAlertMeta = {
  sourceGrantId: string
  sourceObjectId: string
  grantGeneration: number
  messageId: string
  createdAtMs: number
  urgency: string | null
  itemOrder: number | null
  title: string | null
  summary: string | null
  sender: string | null
  subject: string | null
  receivedAtMs: number | null
  sourceLabel: string | null
}

export type ExportedAmbientNoticeMeta = {
  messageId: string
  watchId: string
  grantGeneration: number
  fingerprint: string
}

export type ExportedConversationSlice = {
  sessionId: string
  title: string
  sessionKind: 'primary' | 'task_thread'
  primarySessionId: string | null
  createdAtMs: number
  updatedAtMs: number
  painPointFlags: PainPointFlag[]
  messages: ExportedMessageRow[]
  turns: ExportedTurnRow[]
  routerDecisions: ExportedRouterDecisionRow[]
  steers: ExportedSteerRow[]
  taskThread: ExportedTaskThreadRow | null
  supervisorJobs: ExportedSupervisorJobRow[]
  checkins: ExportedCheckinRow[]
  autoReplies: ExportedAutoReplyRow[]
  routerForwards: ExportedRouterForwardRow[]
}

export type WhitelistedInnerSlice = {
  windowDays: number
  cutoffMs: number
  nowMs: number
  conversations: ExportedConversationSlice[]
  memoryItems: ExportedMemoryItemRow[]
  ambient: {
    grants: ExportedAmbientGrantMeta[]
    watches: ExportedWatchMeta[]
    alerts: ExportedAmbientAlertMeta[]
    notices: ExportedAmbientNoticeMeta[]
  }
}

export type OnlineSnapshot = {
  snapshotPath: string
  cleanup: () => Promise<void>
}

export function assertInnerExportTableAllowed(tableName: string): void {
  if (FORBIDDEN_INNER_EXPORT_TABLES.has(tableName)) {
    throw new Error(`Forbidden table access rejected by inner export policy: ${tableName}`)
  }
  if (!ALLOWED_INNER_EXPORT_TABLES.has(tableName)) {
    throw new Error(`Non-whitelisted table access rejected by inner export policy: ${tableName}`)
  }
}

export function openSnapshotReadOnly(snapshotPath: string): DatabaseSync {
  return openReadOnlyDatabase(snapshotPath)
}

export type LiveGrantChecker = {
  isGrantActive: (expected: {
    id: string
    grantGeneration: number
    accountId: string
    connectedAccountId: string
    scope: string
  }) => boolean
  close: () => void
}

export function openLiveGrantChecker(sourceDbPath: string): LiveGrantChecker {
  assertInnerExportTableAllowed('ambient_source_grants')
  const db = openReadOnlyDatabase(resolve(sourceDbPath))
  const stmt = db.prepare(`
    SELECT enabled, grant_generation, account_id, connected_account_id, allowed_scope_json
    FROM ambient_source_grants
    WHERE id = ?
  `)
  return {
    isGrantActive(expected) {
      const row = stmt.get(expected.id) as Record<string, unknown> | undefined
      if (!row) return false
      return (
        Number(row.enabled) === 1
        && Number(row.grant_generation) === expected.grantGeneration
        && String(row.account_id) === expected.accountId
        && String(row.connected_account_id) === expected.connectedAccountId
        && parseJsonString(row.allowed_scope_json) === expected.scope
      )
    },
    close() {
      db.close()
    },
  }
}

const STALE_UNLOCKED_SNAPSHOT_MS = 10 * 60_000

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false
    if (error instanceof Error && 'code' in error && error.code === 'EPERM') return true
    throw error
  }
}

async function shouldRemoveStaleSnapshotDir(candidateDir: string, nowMs: number): Promise<boolean> {
  const lockPath = join(candidateDir, '.lock')
  try {
    const raw = await readFile(lockPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && 'pid' in parsed && typeof parsed.pid === 'number') {
      const pid = parsed.pid
      if (Number.isInteger(pid) && pid > 0) {
        return !isProcessAlive(pid)
      }
    }
  } catch {
    // Missing or unreadable lock file falls through to mtime age check.
  }
  try {
    const info = await lstat(candidateDir)
    return nowMs - info.mtimeMs > STALE_UNLOCKED_SNAPSHOT_MS
  } catch {
    return false
  }
}

export async function createOnlineSnapshot(sourceDbPath: string, tempParentDir?: string): Promise<OnlineSnapshot> {
  if (!sourceDbPath || !sourceDbPath.trim()) {
    throw new Error('sourceDbPath is required for inner export snapshot')
  }
  const resolvedSource = resolve(sourceDbPath)
  const systemTmp = resolve(tmpdir())
  const parent = resolve(tempParentDir ?? join(systemTmp, 'hachimi-inner-export-staging'))
  const shouldSecureParent = tempParentDir === undefined || parent !== systemTmp

  if (shouldSecureParent) {
    await mkdir(parent, { recursive: true, mode: 0o700 })
    await chmod(parent, 0o700)
  }

  const parentStat = await lstat(parent)
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error(`Snapshot temp parent must be a real directory: ${parent}`)
  }

  const nowMs = Date.now()
  const staleEntries = await readdir(parent, { withFileTypes: true })
  for (const entry of staleEntries) {
    if (!entry.name.startsWith(INNER_EXPORT_TEMP_PREFIX) || !entry.isDirectory()) continue
    const candidateDir = join(parent, entry.name)
    if (await shouldRemoveStaleSnapshotDir(candidateDir, nowMs)) {
      await rm(candidateDir, { recursive: true, force: true })
    }
  }

  const workDir = await mkdtemp(join(parent, INNER_EXPORT_TEMP_PREFIX))
  await chmod(workDir, 0o700)
  const snapshotPath = join(workDir, 'snapshot.sqlite')

  try {
    await writeFile(
      join(workDir, '.lock'),
      JSON.stringify({ pid: process.pid, createdAtMs: Date.now() }),
      { encoding: 'utf8', mode: 0o600 },
    )
    const sourceDb = openReadOnlyDatabase(resolvedSource)
    try {
      sourceDb.exec(`VACUUM INTO '${snapshotPath.replaceAll("'", "''")}'`)
    } finally {
      sourceDb.close()
    }
    await chmod(snapshotPath, 0o600)
  } catch (error) {
    await rm(workDir, { recursive: true, force: true })
    throw error
  }

  return {
    snapshotPath,
    async cleanup() {
      await rm(workDir, { recursive: true, force: true })
    },
  }
}

const CORRECTIVE_CUE_RE = /^(?:不对|不是|错了|重新|改成|别|不要|停|等等|wait\b|no\b|not\b|wrong\b|fix\b|retry\b|actually\b|instead\b|again\b|stop\b)/iu

function detectPainPointFlags(input: {
  sessionKind: 'primary' | 'task_thread'
  messages: readonly ExportedMessageRow[]
  turns: readonly ExportedTurnRow[]
  routerDecisions: readonly ExportedRouterDecisionRow[]
  steers: readonly ExportedSteerRow[]
  routerForwards: readonly ExportedRouterForwardRow[]
}): PainPointFlag[] {
  const flags = new Set<PainPointFlag>()

  for (let index = 1; index < input.messages.length; index++) {
    const prev = input.messages[index - 1]!
    const curr = input.messages[index]!
    if (prev.role === 'assistant' && curr.role === 'user') {
      const trimmed = curr.text.trim()
      const deltaMs = curr.createdAtMs - prev.createdAtMs
      if (trimmed.length > 0 && trimmed.length <= 120) {
        if (CORRECTIVE_CUE_RE.test(trimmed) || (trimmed.length <= 40 && deltaMs >= 0 && deltaMs <= 120_000)) {
          flags.add('short_corrective_followup')
          break
        }
      }
    }
  }

  if (input.sessionKind === 'task_thread') {
    const userMsgCount = input.messages.filter((m) => m.role === 'user').length
    if (input.routerForwards.length >= 2 || userMsgCount >= 2) {
      flags.add('manual_subsession_forwarding')
    }
  } else {
    const replyThreadDecisions = input.routerDecisions.filter((d) => d.committedAction === 'reply_task_thread').length
    if (input.routerForwards.length >= 2 || replyThreadDecisions >= 2) {
      flags.add('manual_subsession_forwarding')
    }
  }

  if (
    input.steers.some((s) => s.kind === 'steer')
    || input.routerDecisions.some((d) => d.committedAction === 'steer_worker')
  ) {
    flags.add('steer_event')
  }

  if (
    input.routerDecisions.some((d) => d.committedAction === 'stop_worker')
    || input.turns.some((t) => t.executionStatus === 'cancelled')
  ) {
    flags.add('stop_event')
  }

  if (input.turns.some((t) => t.executionStatus === 'failed' || t.executionStatus === 'interrupted' || t.executionStatus === 'interrupted_unknown')) {
    flags.add('worker_failed_or_interrupted')
  }

  return [...flags]
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

function parseJsonString(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'string' ? parsed : raw
  } catch {
    return raw
  }
}

function nullableStr(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function nullableNum(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function readWhitelistedInnerSlice(
  snapshotPath: string,
  options: { days: number; nowMs?: number },
): WhitelistedInnerSlice {
  if (!Number.isFinite(options.days) || options.days <= 0) {
    throw new Error(`Invalid days parameter: ${options.days}`)
  }
  const nowMs = options.nowMs ?? Date.now()
  const cutoffMs = nowMs - options.days * 86_400_000

  const db = openReadOnlyDatabase(snapshotPath)
  try {
    const existingTables = new Set(
      db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row) => String(row.name)),
    )

    const queryTable = (tables: readonly string[], sql: string, ...params: (string | number)[]) => {
      for (const table of tables) assertInnerExportTableAllowed(table)
      if (!tables.every((table) => existingTables.has(table))) return [] as Record<string, unknown>[]
      return db.prepare(sql).all(...params) as Record<string, unknown>[]
    }

    const sessionRows = queryTable(
      ['sessions', 'messages'],
      `SELECT DISTINCT s.id, s.title, s.created_at_ms, s.updated_at_ms
       FROM sessions s
       LEFT JOIN messages m ON m.session_id = s.id AND m.created_at_ms >= ?
       WHERE s.updated_at_ms >= ? OR m.id IS NOT NULL
       ORDER BY s.created_at_ms ASC, s.id ASC`,
      cutoffMs,
      cutoffMs,
    )

    const activeSessionIds = new Set(sessionRows.map((row) => String(row.id)))

    const messageRows = queryTable(
      ['messages'],
      `SELECT id, session_id, turn_id, seq, role, text, created_at_ms, kind, reply_to_message_id
       FROM messages
       WHERE created_at_ms >= ?
       ORDER BY session_id ASC, seq ASC`,
      cutoffMs,
    )

    for (const row of messageRows) {
      activeSessionIds.add(String(row.session_id))
    }

    const turnRows = queryTable(
      ['turns'],
      `SELECT id, session_id, user_message_id, execution_status, started_at_ms, ended_at_ms,
              reason, parent_turn_id, source, title, generation, queued_at_ms
       FROM turns
       WHERE started_at_ms >= ? OR queued_at_ms >= ?
       ORDER BY started_at_ms ASC, id ASC`,
      cutoffMs,
      cutoffMs,
    )

    const routerDecisionRows = queryTable(
      ['router_decisions'],
      `SELECT router_turn_id, origin_user_message_id, phase, committed_action,
              target_turn_id, target_generation, allow_fallback_dispatch, updated_at_ms
       FROM router_decisions
       WHERE updated_at_ms >= ?
       ORDER BY updated_at_ms ASC, router_turn_id ASC`,
      cutoffMs,
    )

    const steerRows = queryTable(
      ['steer_queue'],
      `SELECT id, target_turn_id, expected_generation, instruction, kind, status,
              successor_turn_id, source_message_id, created_at_ms, updated_at_ms
       FROM steer_queue
       WHERE created_at_ms >= ?
       ORDER BY created_at_ms ASC, id ASC`,
      cutoffMs,
    )

    const taskThreadColumns = existingTables.has('task_threads')
      ? new Set(db.prepare("SELECT name FROM pragma_table_info('task_threads')").all().map((row) => String(row.name)))
      : new Set<string>()
    const hasConsecutiveAutoReplies = taskThreadColumns.has('consecutive_auto_replies')
    const hasLaunchState = taskThreadColumns.has('launch_state')

    const taskThreadRows = queryTable(
      ['task_threads'],
      `SELECT session_id, primary_session_id, anchor_message_id, title, branch_label, status_label,
              latest_preview, last_active_at_ms, created_at_ms, updated_at_ms, source_message_id, initial_turn_id,
              ${hasLaunchState ? 'launch_state' : "'started' AS launch_state"},
              ${taskThreadColumns.has('routing_mode') ? 'routing_mode' : "'auto' AS routing_mode"},
              ${hasConsecutiveAutoReplies ? 'consecutive_auto_replies' : '0 AS consecutive_auto_replies'}
       FROM task_threads
       WHERE last_active_at_ms >= ? OR updated_at_ms >= ?
       ORDER BY created_at_ms ASC, session_id ASC`,
      cutoffMs,
      cutoffMs,
    )

    const supervisorJobRows = queryTable(
      ['task_thread_supervisor_jobs'],
      `SELECT source_turn_id, primary_session_id, thread_session_id, source_status, status,
              source_reason, created_at_ms, updated_at_ms, completed_at_ms
       FROM task_thread_supervisor_jobs
       WHERE created_at_ms >= ?
       ORDER BY created_at_ms ASC, source_turn_id ASC`,
      cutoffMs,
    )

    const checkinRows = queryTable(
      ['task_thread_checkins'],
      `SELECT message_id, primary_session_id, thread_session_id, source_turn_id, category,
              summary, resolved_at_ms, resolved_reason, created_at_ms
       FROM task_thread_checkins
       WHERE created_at_ms >= ?
       ORDER BY created_at_ms ASC, message_id ASC`,
      cutoffMs,
    )

    const autoReplyRows = queryTable(
      ['task_thread_auto_replies'],
      `SELECT message_id, session_id, source_turn_id, target_turn_id, reason, created_at_ms
       FROM task_thread_auto_replies
       WHERE created_at_ms >= ?
       ORDER BY created_at_ms ASC, message_id ASC`,
      cutoffMs,
    )

    const routerForwardRows = queryTable(
      ['task_thread_router_forwards'],
      `SELECT message_id, session_id, primary_message_id, router_turn_id, created_at_ms
       FROM task_thread_router_forwards
       WHERE created_at_ms >= ?
       ORDER BY created_at_ms ASC, message_id ASC`,
      cutoffMs,
    )

    const memoryRows = queryTable(
      ['memory_items'],
      `SELECT id, category, fact_key, content, created_at_ms, updated_at_ms
       FROM memory_items
       WHERE status = 'active' AND content <> '[forgotten]'
       ORDER BY category ASC, fact_key ASC, id ASC`,
    )

    const grantRows = queryTable(
      ['ambient_source_grants'],
      `SELECT id, connector_kind, account_id, label, granted_read_tools, allowed_scope_json,
              scope_hint, grant_generation, interval_ms, enabled, last_sync_at_ms, last_status,
              created_at_ms, updated_at_ms
       FROM ambient_source_grants
       ORDER BY created_at_ms ASC, id ASC`,
    )

    const watchRows = queryTable(
      ['watch_items'],
      `SELECT id, source_grant_id, kind, title, entity_kind, entity_id, query_template,
              resolved_public_query, public_search_query, approval_status, status,
              created_at_ms, updated_at_ms, last_evidence_at_ms
       FROM watch_items
       WHERE updated_at_ms >= ?
       ORDER BY created_at_ms ASC, id ASC`,
      cutoffMs,
    )

    const alertColumns = existingTables.has('ambient_alerts')
      ? new Set(db.prepare("SELECT name FROM pragma_table_info('ambient_alerts')").all().map((row) => String(row.name)))
      : new Set<string>()
    const optAlertCol = (col: string) => (alertColumns.has(col) ? col : `NULL AS ${col}`)
    const alertRows = queryTable(
      ['ambient_alerts'],
      `SELECT source_grant_id, source_object_id, grant_generation, message_id, created_at_ms,
              ${optAlertCol('urgency')}, ${optAlertCol('item_order')}, ${optAlertCol('title')},
              ${optAlertCol('summary')}, ${optAlertCol('sender')}, ${optAlertCol('subject')},
              ${optAlertCol('received_at_ms')}, ${optAlertCol('source_label')}
       FROM ambient_alerts
       WHERE created_at_ms >= ?
       ORDER BY created_at_ms ASC, source_grant_id ASC, source_object_id ASC`,
      cutoffMs,
    )

    const noticeRows = queryTable(
      ['ambient_notices', 'messages'],
      `SELECT n.message_id, n.watch_id, n.grant_generation, n.fingerprint
       FROM ambient_notices n
       JOIN messages m ON m.id = n.message_id
       WHERE m.created_at_ms >= ?
       ORDER BY m.created_at_ms ASC, n.message_id ASC`,
      cutoffMs,
    )

    const sessionsById = new Map<string, { id: string; title: string; createdAtMs: number; updatedAtMs: number }>()
    for (const row of sessionRows) {
      const id = String(row.id)
      sessionsById.set(id, {
        id,
        title: String(row.title),
        createdAtMs: Number(row.created_at_ms),
        updatedAtMs: Number(row.updated_at_ms),
      })
    }

    const messagesBySession = new Map<string, ExportedMessageRow[]>()
    for (const row of messageRows) {
      const sessionId = String(row.session_id)
      const list = messagesBySession.get(sessionId) ?? []
      list.push({
        id: String(row.id),
        sessionId,
        turnId: nullableStr(row.turn_id),
        seq: Number(row.seq),
        role: String(row.role) as ExportedMessageRow['role'],
        text: String(row.text),
        createdAtMs: Number(row.created_at_ms),
        kind: nullableStr(row.kind),
        replyToMessageId: nullableStr(row.reply_to_message_id),
      })
      messagesBySession.set(sessionId, list)
    }

    const turnsBySession = new Map<string, ExportedTurnRow[]>()
    const sessionByTurnId = new Map<string, string>()
    for (const row of turnRows) {
      const id = String(row.id)
      const sessionId = String(row.session_id)
      sessionByTurnId.set(id, sessionId)
      const list = turnsBySession.get(sessionId) ?? []
      list.push({
        id,
        sessionId,
        userMessageId: String(row.user_message_id),
        executionStatus: String(row.execution_status),
        startedAtMs: Number(row.started_at_ms),
        endedAtMs: nullableNum(row.ended_at_ms),
        reason: nullableStr(row.reason),
        parentTurnId: nullableStr(row.parent_turn_id),
        source: String(row.source),
        title: String(row.title),
        generation: Number(row.generation),
        queuedAtMs: Number(row.queued_at_ms),
      })
      turnsBySession.set(sessionId, list)
    }

    const decisionsBySession = new Map<string, ExportedRouterDecisionRow[]>()
    for (const row of routerDecisionRows) {
      const routerTurnId = String(row.router_turn_id)
      const targetTurnId = nullableStr(row.target_turn_id)
      const sessionId = sessionByTurnId.get(routerTurnId) ?? (targetTurnId ? sessionByTurnId.get(targetTurnId) : undefined)
      if (!sessionId) continue
      const list = decisionsBySession.get(sessionId) ?? []
      list.push({
        routerTurnId,
        originUserMessageId: String(row.origin_user_message_id),
        phase: String(row.phase),
        committedAction: nullableStr(row.committed_action),
        targetTurnId,
        targetGeneration: nullableNum(row.target_generation),
        allowFallbackDispatch: Number(row.allow_fallback_dispatch) === 1,
        updatedAtMs: Number(row.updated_at_ms),
      })
      decisionsBySession.set(sessionId, list)
    }

    const steersBySession = new Map<string, ExportedSteerRow[]>()
    for (const row of steerRows) {
      const targetTurnId = String(row.target_turn_id)
      const sessionId = sessionByTurnId.get(targetTurnId)
      if (!sessionId) continue
      const list = steersBySession.get(sessionId) ?? []
      list.push({
        id: String(row.id),
        targetTurnId,
        expectedGeneration: Number(row.expected_generation),
        instruction: String(row.instruction),
        kind: row.kind === 'append' ? 'append' : 'steer',
        status: String(row.status),
        successorTurnId: nullableStr(row.successor_turn_id),
        sourceMessageId: nullableStr(row.source_message_id),
        createdAtMs: Number(row.created_at_ms),
        updatedAtMs: Number(row.updated_at_ms),
      })
      steersBySession.set(sessionId, list)
    }

    const taskThreadBySession = new Map<string, ExportedTaskThreadRow>()
    for (const row of taskThreadRows) {
      const thread: ExportedTaskThreadRow = {
        sessionId: String(row.session_id),
        primarySessionId: String(row.primary_session_id),
        anchorMessageId: String(row.anchor_message_id),
        title: String(row.title),
        branchLabel: nullableStr(row.branch_label),
        statusLabel: nullableStr(row.status_label),
        latestPreview: nullableStr(row.latest_preview),
        lastActiveAtMs: Number(row.last_active_at_ms),
        createdAtMs: Number(row.created_at_ms),
        updatedAtMs: Number(row.updated_at_ms),
        sourceMessageId: nullableStr(row.source_message_id),
        initialTurnId: nullableStr(row.initial_turn_id),
        launchState: String(row.launch_state),
        routingMode: String(row.routing_mode),
        consecutiveAutoReplies: Number(row.consecutive_auto_replies),
      }
      taskThreadBySession.set(thread.sessionId, thread)
    }

    const jobsByThread = new Map<string, ExportedSupervisorJobRow[]>()
    for (const row of supervisorJobRows) {
      const threadSessionId = String(row.thread_session_id)
      const list = jobsByThread.get(threadSessionId) ?? []
      list.push({
        sourceTurnId: String(row.source_turn_id),
        primarySessionId: String(row.primary_session_id),
        threadSessionId,
        sourceStatus: String(row.source_status),
        status: String(row.status),
        sourceReason: nullableStr(row.source_reason),
        createdAtMs: Number(row.created_at_ms),
        updatedAtMs: Number(row.updated_at_ms),
        completedAtMs: nullableNum(row.completed_at_ms),
      })
      jobsByThread.set(threadSessionId, list)
    }

    const checkinsByThread = new Map<string, ExportedCheckinRow[]>()
    for (const row of checkinRows) {
      const threadSessionId = String(row.thread_session_id)
      const list = checkinsByThread.get(threadSessionId) ?? []
      list.push({
        messageId: String(row.message_id),
        primarySessionId: String(row.primary_session_id),
        threadSessionId,
        sourceTurnId: String(row.source_turn_id),
        category: String(row.category),
        summary: String(row.summary),
        resolvedAtMs: nullableNum(row.resolved_at_ms),
        resolvedReason: nullableStr(row.resolved_reason),
        createdAtMs: Number(row.created_at_ms),
      })
      checkinsByThread.set(threadSessionId, list)
    }

    const autoRepliesBySession = new Map<string, ExportedAutoReplyRow[]>()
    for (const row of autoReplyRows) {
      const sessionId = String(row.session_id)
      const list = autoRepliesBySession.get(sessionId) ?? []
      list.push({
        messageId: String(row.message_id),
        sessionId,
        sourceTurnId: String(row.source_turn_id),
        targetTurnId: String(row.target_turn_id),
        reason: String(row.reason),
        createdAtMs: Number(row.created_at_ms),
      })
      autoRepliesBySession.set(sessionId, list)
    }

    const forwardsBySession = new Map<string, ExportedRouterForwardRow[]>()
    for (const row of routerForwardRows) {
      const sessionId = String(row.session_id)
      const list = forwardsBySession.get(sessionId) ?? []
      list.push({
        messageId: String(row.message_id),
        sessionId,
        primaryMessageId: String(row.primary_message_id),
        routerTurnId: String(row.router_turn_id),
        createdAtMs: Number(row.created_at_ms),
      })
      forwardsBySession.set(sessionId, list)
    }

    const conversations: ExportedConversationSlice[] = []
    for (const sessionId of activeSessionIds) {
      const session = sessionsById.get(sessionId)
      if (!session) continue
      const taskThread = taskThreadBySession.get(sessionId) ?? null
      const sessionKind: 'primary' | 'task_thread' = taskThread ? 'task_thread' : 'primary'
      const messages = messagesBySession.get(sessionId) ?? []
      const turns = turnsBySession.get(sessionId) ?? []
      const routerDecisions = decisionsBySession.get(sessionId) ?? []
      const steers = steersBySession.get(sessionId) ?? []
      const routerForwards = forwardsBySession.get(sessionId) ?? []

      const painPointFlags = detectPainPointFlags({
        sessionKind,
        messages,
        turns,
        routerDecisions,
        steers,
        routerForwards,
      })

      conversations.push({
        sessionId: session.id,
        title: session.title,
        sessionKind,
        primarySessionId: taskThread ? taskThread.primarySessionId : null,
        createdAtMs: session.createdAtMs,
        updatedAtMs: session.updatedAtMs,
        painPointFlags,
        messages,
        turns,
        routerDecisions,
        steers,
        taskThread,
        supervisorJobs: jobsByThread.get(sessionId) ?? [],
        checkins: checkinsByThread.get(sessionId) ?? [],
        autoReplies: autoRepliesBySession.get(sessionId) ?? [],
        routerForwards,
      })
    }

    const memoryItems: ExportedMemoryItemRow[] = memoryRows.map((row) => ({
      id: String(row.id),
      category: String(row.category) as MemoryCategory,
      factKey: String(row.fact_key),
      content: String(row.content),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    }))

    const grants: ExportedAmbientGrantMeta[] = grantRows.map((row) => ({
      id: String(row.id),
      connectorKind: String(row.connector_kind),
      accountId: String(row.account_id),
      label: String(row.label),
      grantedReadTools: parseJsonStringArray(row.granted_read_tools),
      allowedScope: parseJsonString(row.allowed_scope_json),
      scopeHint: String(row.scope_hint),
      grantGeneration: Number(row.grant_generation),
      intervalMs: Number(row.interval_ms),
      enabled: Number(row.enabled) === 1,
      lastSyncAtMs: nullableNum(row.last_sync_at_ms),
      lastStatus: String(row.last_status),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    }))

    const watches: ExportedWatchMeta[] = watchRows.map((row) => ({
      id: String(row.id),
      sourceGrantId: String(row.source_grant_id),
      kind: String(row.kind),
      title: String(row.title),
      entityKind: String(row.entity_kind),
      entityId: String(row.entity_id),
      queryTemplate: String(row.query_template),
      resolvedPublicQuery: String(row.resolved_public_query),
      publicSearchQuery: nullableStr(row.public_search_query),
      approvalStatus: String(row.approval_status),
      status: String(row.status),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
      lastEvidenceAtMs: Number(row.last_evidence_at_ms),
    }))

    const alerts: ExportedAmbientAlertMeta[] = alertRows.map((row) => ({
      sourceGrantId: String(row.source_grant_id),
      sourceObjectId: String(row.source_object_id),
      grantGeneration: Number(row.grant_generation),
      messageId: String(row.message_id),
      createdAtMs: Number(row.created_at_ms),
      urgency: nullableStr(row.urgency),
      itemOrder: nullableNum(row.item_order),
      title: nullableStr(row.title),
      summary: nullableStr(row.summary),
      sender: nullableStr(row.sender),
      subject: nullableStr(row.subject),
      receivedAtMs: nullableNum(row.received_at_ms),
      sourceLabel: nullableStr(row.source_label),
    }))

    const notices: ExportedAmbientNoticeMeta[] = noticeRows.map((row) => ({
      messageId: String(row.message_id),
      watchId: String(row.watch_id),
      grantGeneration: Number(row.grant_generation),
      fingerprint: String(row.fingerprint),
    }))

    return {
      windowDays: options.days,
      cutoffMs,
      nowMs,
      conversations,
      memoryItems,
      ambient: { grants, watches, alerts, notices },
    }
  } finally {
    db.close()
  }
}
