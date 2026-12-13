import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { MemoryState } from '@hachimi/protocol'
import { z } from 'zod'
import { maxSettledOrder, settleContextEntry } from './context-archive.ts'
import { recallContext } from './context-recall.ts'
import { readTransaction, transaction } from './database.ts'
import { memoryRevision, readMemory, recordHumanMemoryMessage } from './memory-items.ts'
import { insertTask } from './primary-tasks.ts'
import { readState, saveState } from './runtime-state.ts'
import { getSession, insertTimelineMessage, touchSession } from './sessions.ts'
import { initializePrimary } from './workbench-state.ts'

export const IMPORT_PROVENANCE = 'imported' as const
export const DEFAULT_MIN_LEAD_BEFORE_NOW_MS = 900_000
export const DEFAULT_TURN_STEP_MS = 1_000
export const DEFAULT_SESSION_GAP_MS = 3_600_000

const IMPORT_INDEX_KEY = 'conversation_import_ids'
const IMPORT_RECORD_PREFIX = 'conversation_import:'

export const importedMessageSchema = z.strictObject({
  role: z.enum(['user', 'assistant']),
  content: z.string(),
  timestampMs: z.number().finite().optional(),
})

export const importedSessionSchema = z.strictObject({
  externalSessionId: z.string().min(1).max(256).optional(),
  title: z.string().max(256).optional(),
  timestampMs: z.number().finite().optional(),
  messages: z.array(importedMessageSchema),
})

export const conversationImportRequestSchema = z.strictObject({
  sessionId: z.string().min(1).optional(),
  importId: z.string().min(1).max(160).optional(),
  sourceLabel: z.string().max(256).optional(),
  sessions: z.array(importedSessionSchema).min(1),
  referenceNowMs: z.number().finite().optional(),
  anchorTimestampMs: z.number().finite().optional(),
  shiftTimestamps: z.boolean().optional(),
  minLeadBeforeNowMs: z.number().int().nonnegative().optional(),
  defaultTurnStepMs: z.number().int().positive().optional(),
  defaultSessionGapMs: z.number().int().positive().optional(),
})

export type ImportedMessageInput = z.infer<typeof importedMessageSchema>
export type ImportedSessionInput = z.infer<typeof importedSessionSchema>
export type ConversationImportRequest = z.infer<typeof conversationImportRequestSchema>

export type ResolvedImportedMessage = {
  sessionIndex: number
  externalSessionId?: string
  sessionTitle?: string
  messageIndexInSession: number
  role: 'user' | 'assistant'
  content: string
  rawTimestampMs: number
  shiftedTimestampMs: number
}

export type ShiftedTimeline = {
  messages: ResolvedImportedMessage[]
  skippedEmptyMessages: number
  offsetMs: number
  rawMinTimestampMs: number | null
  rawMaxTimestampMs: number | null
  shiftedMinTimestampMs: number | null
  shiftedMaxTimestampMs: number | null
  shiftedAnchorTimestampMs: number | null
}

export type ConversationImportRecord = {
  status: 'imported' | 'already_imported'
  provenance: typeof IMPORT_PROVENANCE
  importId: string
  sessionId: string
  sourceLabel: string | null
  importedAtMs: number
  sessionCount: number
  turnCount: number
  userMessageCount: number
  assistantMessageCount: number
  skippedEmptyMessages: number
  archivedExchangeCount: number
  distillationCount: number
  firstSeq: number | null
  lastSeq: number | null
  offsetMs: number
  rawMinTimestampMs: number | null
  rawMaxTimestampMs: number | null
  shiftedMinTimestampMs: number | null
  shiftedMaxTimestampMs: number | null
  shiftedAnchorTimestampMs: number | null
  userMessageIds: string[]
  assistantMessageIds: string[]
}

export type SessionConsolidationStatus = {
  sessionId: string
  maxMessageSeq: number
  maxDistillationSeq: number
  reviewedThroughSeq: number
  dreamedThroughSeq: number
  pendingReviewMessages: number
  pendingDreamMessages: number
  openReviewJobStatus: 'pending' | 'running' | null
  completedReviewJobs: number
  skippedReviewJobs: number
  lastReviewedAtMs: number
  lastDreamedAtMs: number
}

export type MemoryUsageTelemetry = {
  triageCalls: number
  reviewerExtractCalls: number
  dreamExtractCalls: number
  hydrogenSkipped: number
  hydrogenSkipRate: number | null
  totalInputTokens: number
  totalCacheReadTokens: number
  totalOutputTokens: number
  recallContextSteps: number
}

export type MemoryConsolidationStatus = {
  sessions: SessionConsolidationStatus[]
  allReviewed: boolean
  allDreamed: boolean
  totalPendingReviewMessages: number
  totalPendingDreamMessages: number
  totalSkippedReviewJobs: number
  memory: MemoryState
  telemetry: MemoryUsageTelemetry
}

/**
 * Resolves chronological timestamps across imported sessions and optionally shifts
 * historical timestamps relative to `referenceNowMs` while preserving exact relative intervals.
 */
export function computeShiftedTimeline(input: {
  sessions: readonly ImportedSessionInput[]
  referenceNowMs?: number
  anchorTimestampMs?: number
  shiftTimestamps?: boolean
  minLeadBeforeNowMs?: number
  defaultTurnStepMs?: number
  defaultSessionGapMs?: number
}): ShiftedTimeline {
  const referenceNowMs = Math.trunc(input.referenceNowMs ?? Date.now())
  const shiftTimestamps = input.shiftTimestamps !== false
  const minLeadBeforeNowMs = input.minLeadBeforeNowMs ?? DEFAULT_MIN_LEAD_BEFORE_NOW_MS
  const turnStepMs = input.defaultTurnStepMs ?? DEFAULT_TURN_STEP_MS
  const sessionGapMs = input.defaultSessionGapMs ?? DEFAULT_SESSION_GAP_MS

  const filtered: Array<{
    sessionIndex: number
    externalSessionId?: string
    sessionTitle?: string
    messageIndexInSession: number
    role: 'user' | 'assistant'
    content: string
    explicitMessageTs?: number
    explicitSessionTs?: number
  }> = []

  let skippedEmptyMessages = 0
  let hasAnyExplicitTimestamp = input.anchorTimestampMs !== undefined && Number.isFinite(input.anchorTimestampMs)

  for (let sessionIndex = 0; sessionIndex < input.sessions.length; sessionIndex++) {
    const session = input.sessions[sessionIndex]!
    if (session.timestampMs !== undefined && Number.isFinite(session.timestampMs)) {
      hasAnyExplicitTimestamp = true
    }
    let keptIndex = 0
    for (const msg of session.messages) {
      if (!msg.content.trim()) {
        skippedEmptyMessages += 1
        continue
      }
      if (msg.timestampMs !== undefined && Number.isFinite(msg.timestampMs)) {
        hasAnyExplicitTimestamp = true
      }
      filtered.push({
        sessionIndex,
        externalSessionId: session.externalSessionId,
        sessionTitle: session.title,
        messageIndexInSession: keptIndex,
        role: msg.role,
        content: msg.content,
        explicitMessageTs: msg.timestampMs !== undefined && Number.isFinite(msg.timestampMs)
          ? Math.trunc(msg.timestampMs)
          : undefined,
        explicitSessionTs: session.timestampMs !== undefined && Number.isFinite(session.timestampMs)
          ? Math.trunc(session.timestampMs)
          : undefined,
      })
      keptIndex += 1
    }
  }

  if (filtered.length === 0) {
    const shiftedAnchor = input.anchorTimestampMs !== undefined && Number.isFinite(input.anchorTimestampMs)
      ? (shiftTimestamps ? referenceNowMs : Math.trunc(input.anchorTimestampMs))
      : null
    return {
      messages: [],
      skippedEmptyMessages,
      offsetMs: 0,
      rawMinTimestampMs: null,
      rawMaxTimestampMs: null,
      shiftedMinTimestampMs: null,
      shiftedMaxTimestampMs: null,
      shiftedAnchorTimestampMs: shiftedAnchor,
    }
  }

  // Build monotonic raw timestamps preserving session-level and message-level timestamps.
  const rawTimestamps: number[] = []
  let prevTs: number | undefined
  let prevSessionIndex = -1

  // If no explicit timestamps exist anywhere, synthesize backwards so the last message lands at
  // referenceNowMs - minLeadBeforeNowMs without unnecessary large offsets.
  let syntheticBaseTs = referenceNowMs - minLeadBeforeNowMs
  if (!hasAnyExplicitTimestamp) {
    const distinctSessions = new Set(filtered.map((m) => m.sessionIndex)).size
    const spanMs = Math.max(0, distinctSessions - 1) * sessionGapMs + filtered.length * turnStepMs
    syntheticBaseTs = Math.max(1_000, referenceNowMs - minLeadBeforeNowMs - spanMs)
  }

  for (const item of filtered) {
    const isNewSession = item.sessionIndex !== prevSessionIndex
    let ts: number
    if (item.explicitMessageTs !== undefined) {
      ts = item.explicitMessageTs
    } else if (item.explicitSessionTs !== undefined) {
      ts = item.explicitSessionTs + item.messageIndexInSession * turnStepMs
    } else if (prevTs === undefined) {
      ts = syntheticBaseTs
    } else if (isNewSession) {
      ts = prevTs + sessionGapMs
    } else {
      ts = prevTs + turnStepMs
    }

    if (prevTs !== undefined && ts <= prevTs) {
      ts = prevTs + 1
    }
    rawTimestamps.push(ts)
    prevTs = ts
    prevSessionIndex = item.sessionIndex
  }

  const rawMinTimestampMs = rawTimestamps[0]!
  const rawMaxTimestampMs = rawTimestamps[rawTimestamps.length - 1]!
  const rawAnchor = input.anchorTimestampMs !== undefined && Number.isFinite(input.anchorTimestampMs)
    ? Math.trunc(input.anchorTimestampMs)
    : undefined

  let offsetMs = 0
  if (shiftTimestamps) {
    if (rawAnchor !== undefined) {
      offsetMs = referenceNowMs - rawAnchor
      // Ensure all imported history strictly precedes referenceNowMs.
      if (rawMaxTimestampMs + offsetMs > referenceNowMs - 1_000) {
        offsetMs = (referenceNowMs - minLeadBeforeNowMs) - rawMaxTimestampMs
      }
    } else {
      offsetMs = (referenceNowMs - minLeadBeforeNowMs) - rawMaxTimestampMs
    }
  }

  const messages: ResolvedImportedMessage[] = filtered.map((item, index) => {
    const rawTimestampMs = rawTimestamps[index]!
    const shiftedTimestampMs = Math.max(1, rawTimestampMs + offsetMs)
    return {
      sessionIndex: item.sessionIndex,
      ...(item.externalSessionId !== undefined && { externalSessionId: item.externalSessionId }),
      ...(item.sessionTitle !== undefined && { sessionTitle: item.sessionTitle }),
      messageIndexInSession: item.messageIndexInSession,
      role: item.role,
      content: item.content,
      rawTimestampMs,
      shiftedTimestampMs,
    }
  })

  // Guarantee strict monotonic shifted timestamps even if clamped at 1.
  for (let i = 1; i < messages.length; i++) {
    if (messages[i]!.shiftedTimestampMs <= messages[i - 1]!.shiftedTimestampMs) {
      messages[i]!.shiftedTimestampMs = messages[i - 1]!.shiftedTimestampMs + 1
    }
  }

  const shiftedMinTimestampMs = messages[0]!.shiftedTimestampMs
  const shiftedMaxTimestampMs = messages[messages.length - 1]!.shiftedTimestampMs
  const shiftedAnchorTimestampMs = rawAnchor !== undefined ? Math.max(shiftedMaxTimestampMs + 1, rawAnchor + offsetMs) : null

  return {
    messages,
    skippedEmptyMessages,
    offsetMs,
    rawMinTimestampMs,
    rawMaxTimestampMs,
    shiftedMinTimestampMs,
    shiftedMaxTimestampMs,
    shiftedAnchorTimestampMs,
  }
}

type GroupedExchange =
  | {
    kind: 'exchange'
    sessionIndex: number
    title: string
    user: ResolvedImportedMessage
    assistants: ResolvedImportedMessage[]
  }
  | {
    kind: 'standalone_assistant'
    sessionIndex: number
    assistant: ResolvedImportedMessage
  }

function groupChronologicalExchanges(messages: readonly ResolvedImportedMessage[]): GroupedExchange[] {
  const groups: GroupedExchange[] = []
  let currentExchange: Extract<GroupedExchange, { kind: 'exchange' }> | undefined

  for (const message of messages) {
    // Never merge turns across imported session boundaries.
    if (currentExchange && currentExchange.sessionIndex !== message.sessionIndex) {
      currentExchange = undefined
    }
    if (message.role === 'user') {
      currentExchange = {
        kind: 'exchange',
        sessionIndex: message.sessionIndex,
        title: message.sessionTitle?.trim() || '导入对话',
        user: message,
        assistants: [],
      }
      groups.push(currentExchange)
    } else if (currentExchange) {
      currentExchange.assistants.push(message)
    } else {
      groups.push({
        kind: 'standalone_assistant',
        sessionIndex: message.sessionIndex,
        assistant: message,
      })
    }
  }
  return groups
}

function payloadHashFor(importId: string, role: 'user' | 'assistant', content: string, index: number): string {
  return createHash('sha256')
    .update(JSON.stringify([IMPORT_PROVENANCE, importId, index, role, content]))
    .digest('hex')
}

function readStoredImportRecord(db: DatabaseSync, importId: string): ConversationImportRecord | undefined {
  const raw = readState(db, IMPORT_RECORD_PREFIX + importId)
  if (typeof raw !== 'string') return undefined
  return JSON.parse(raw) as ConversationImportRecord
}

/**
 * Authentically imports historical conversation turns into SQLite using the exact same
 * production `turns` + `messages` + `memory_distillation` + `settleContextEntry` (`archived_exchanges` / `recall_fts` / `context_checkpoints`)
 * transaction path. Preserves exact chronological `(user -> assistant)` order and turn grouping.
 */
export function importConversationHistoryInDb(
  db: DatabaseSync,
  rawRequest: ConversationImportRequest,
): ConversationImportRecord {
  const request = conversationImportRequestSchema.parse(rawRequest)
  const importId = request.importId ?? randomUUID()
  const importedAtMs = Math.trunc(request.referenceNowMs ?? Date.now())

  const timeline = computeShiftedTimeline({
    sessions: request.sessions,
    referenceNowMs: importedAtMs,
    anchorTimestampMs: request.anchorTimestampMs,
    shiftTimestamps: request.shiftTimestamps,
    minLeadBeforeNowMs: request.minLeadBeforeNowMs,
    defaultTurnStepMs: request.defaultTurnStepMs,
    defaultSessionGapMs: request.defaultSessionGapMs,
  })

  // `initializePrimary` opens its own transaction when creating the primary session,
  // so ensure the primary session exists before starting the atomic import transaction.
  const sessionInitMs = timeline.shiftedMinTimestampMs ?? importedAtMs
  const resolvedSessionId = request.sessionId ?? initializePrimary(db, sessionInitMs)

  return transaction(db, () => {
    const existing = readStoredImportRecord(db, importId)
    if (existing) {
      return { ...existing, status: 'already_imported' }
    }

    if (!getSession(db, resolvedSessionId)) {
      throw new Error('conversation_import_session_not_found:' + resolvedSessionId)
    }
    const sessionId = resolvedSessionId

    const groups = groupChronologicalExchanges(timeline.messages)
    const runEpoch = `${IMPORT_PROVENANCE}:${importId}`
    const memRev = memoryRevision(db)

    const userMessageIds: string[] = []
    const assistantMessageIds: string[] = []
    let globalMessageIndex = 0
    let turnCount = 0
    let archivedExchangeCount = 0
    let distillationCount = 0
    let firstSeq: number | null = null
    let lastSeq: number | null = null

    const completeImportedTurn = db.prepare(`
      UPDATE turns
      SET execution_status = 'completed', started_at_ms = ?, ended_at_ms = ?, heartbeat_at_ms = ?
      WHERE id = ?
    `)

    const nextWatermarkStmt = db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?')

    for (const group of groups) {
      if (group.kind === 'standalone_assistant') {
        const msgId = randomUUID()
        const ts = group.assistant.shiftedTimestampMs
        const inserted = insertTimelineMessage(
          db,
          {
            id: msgId,
            sessionId,
            turnId: null,
            localId: `${IMPORT_PROVENANCE}:${importId}:m${globalMessageIndex}`,
            role: 'assistant',
            text: group.assistant.content,
            attachments: [],
            createdAtMs: ts,
          },
          payloadHashFor(importId, 'assistant', group.assistant.content, globalMessageIndex),
        )
        globalMessageIndex += 1
        assistantMessageIds.push(msgId)
        firstSeq ??= inserted.seq
        lastSeq = inserted.seq
        settleContextEntry(db, sessionId, msgId, ts, 'legacy')
        archivedExchangeCount += 1
        continue
      }

      const turnId = randomUUID()
      const userMessageId = randomUUID()
      const userTs = group.user.shiftedTimestampMs
      const watermark = Number(nextWatermarkStmt.get(sessionId)?.seq ?? 0) + 1

      insertTask(db, {
        id: turnId,
        sessionId,
        userMessageId,
        dispatchKey: `${IMPORT_PROVENANCE}:${importId}:t${turnCount}`,
        source: 'router',
        title: group.title,
        inputWatermarkSeq: watermark,
        memoryRevision: memRev,
        runEpoch,
        now: userTs,
      })

      const insertedUser = insertTimelineMessage(
        db,
        {
          id: userMessageId,
          turnId,
          sessionId,
          localId: `${IMPORT_PROVENANCE}:${importId}:m${globalMessageIndex}`,
          role: 'user',
          text: group.user.content,
          attachments: [],
          createdAtMs: userTs,
        },
        payloadHashFor(importId, 'user', group.user.content, globalMessageIndex),
      )
      globalMessageIndex += 1
      userMessageIds.push(userMessageId)
      firstSeq ??= insertedUser.seq
      lastSeq = insertedUser.seq

      recordHumanMemoryMessage(db, userMessageId)
      distillationCount += 1

      let lastTs = userTs
      for (const assistant of group.assistants) {
        const assistantId = randomUUID()
        const assistantTs = Math.max(lastTs, assistant.shiftedTimestampMs)
        const insertedAssistant = insertTimelineMessage(
          db,
          {
            id: assistantId,
            turnId,
            sessionId,
            localId: `${IMPORT_PROVENANCE}:${importId}:m${globalMessageIndex}`,
            role: 'assistant',
            text: assistant.content,
            attachments: [],
            createdAtMs: assistantTs,
          },
          payloadHashFor(importId, 'assistant', assistant.content, globalMessageIndex),
        )
        globalMessageIndex += 1
        assistantMessageIds.push(assistantId)
        lastSeq = insertedAssistant.seq
        lastTs = assistantTs
      }

      completeImportedTurn.run(userTs, lastTs, lastTs, turnId)
      settleContextEntry(db, sessionId, userMessageId, lastTs, 'exchange')
      touchSession(db, sessionId, lastTs)
      archivedExchangeCount += 1
      turnCount += 1
    }

    const record: ConversationImportRecord = {
      status: 'imported',
      provenance: IMPORT_PROVENANCE,
      importId,
      sessionId,
      sourceLabel: request.sourceLabel ?? null,
      importedAtMs,
      sessionCount: request.sessions.length,
      turnCount,
      userMessageCount: userMessageIds.length,
      assistantMessageCount: assistantMessageIds.length,
      skippedEmptyMessages: timeline.skippedEmptyMessages,
      archivedExchangeCount,
      distillationCount,
      firstSeq,
      lastSeq,
      offsetMs: timeline.offsetMs,
      rawMinTimestampMs: timeline.rawMinTimestampMs,
      rawMaxTimestampMs: timeline.rawMaxTimestampMs,
      shiftedMinTimestampMs: timeline.shiftedMinTimestampMs,
      shiftedMaxTimestampMs: timeline.shiftedMaxTimestampMs,
      shiftedAnchorTimestampMs: timeline.shiftedAnchorTimestampMs,
      userMessageIds,
      assistantMessageIds,
    }

    saveState(db, IMPORT_RECORD_PREFIX + importId, JSON.stringify(record))
    const rawIndex = readState(db, IMPORT_INDEX_KEY)
    const existingIds = typeof rawIndex === 'string' ? (JSON.parse(rawIndex) as string[]) : []
    if (!existingIds.includes(importId)) {
      existingIds.push(importId)
      saveState(db, IMPORT_INDEX_KEY, JSON.stringify(existingIds))
    }

    return record
  })
}

export function listConversationImportsFromDb(db: DatabaseSync): ConversationImportRecord[] {
  return readTransaction(db, () => {
    const rawIndex = readState(db, IMPORT_INDEX_KEY)
    if (typeof rawIndex !== 'string') return []
    const ids = JSON.parse(rawIndex) as string[]
    const records: ConversationImportRecord[] = []
    for (const id of ids) {
      const record = readStoredImportRecord(db, id)
      if (record) records.push(record)
    }
    return records
  })
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

function readMemoryUsageTelemetryFromDb(db: DatabaseSync): MemoryUsageTelemetry {
  let triageCalls = 0
  let reviewerExtractCalls = 0
  let dreamExtractCalls = 0
  let totalInputTokens = 0
  let totalCacheReadTokens = 0
  let totalOutputTokens = 0

  if (tableExists(db, 'usage_attempts')) {
    const rows = db.prepare(`
      SELECT origin, product_session_id IS NOT NULL AS has_session, count(*) AS cnt
      FROM usage_attempts
      WHERE origin IN ('memory_triage', 'memory_extract') AND outcome = 'completed'
      GROUP BY origin, has_session
    `).all()
    for (const row of rows) {
      const cnt = Number(row.cnt ?? 0)
      if (row.origin === 'memory_triage') {
        triageCalls += cnt
      } else if (row.origin === 'memory_extract') {
        if (Number(row.has_session) === 1) reviewerExtractCalls += cnt
        else dreamExtractCalls += cnt
      }
    }

    if (tableExists(db, 'usage_calls')) {
      const callTotals = db.prepare(`
        SELECT
          coalesce(sum(c.input_total), 0) AS input_tokens,
          coalesce(sum(c.cache_read), 0) AS cache_read_tokens,
          coalesce(sum(c.output_tokens), 0) AS output_tokens
        FROM usage_calls c
      `).get()
      totalInputTokens = Number(callTotals?.input_tokens ?? 0)
      totalCacheReadTokens = Number(callTotals?.cache_read_tokens ?? 0)
      totalOutputTokens = Number(callTotals?.output_tokens ?? 0)
    }

    if (totalInputTokens === 0 && totalOutputTokens === 0) {
      const attemptTotals = db.prepare(`
        SELECT
          coalesce(sum(acp_input), 0) AS input_tokens,
          coalesce(sum(acp_read), 0) AS cache_read_tokens,
          coalesce(sum(acp_output), 0) AS output_tokens
        FROM usage_attempts
      `).get()
      totalInputTokens = Number(attemptTotals?.input_tokens ?? 0)
      totalCacheReadTokens = Number(attemptTotals?.cache_read_tokens ?? 0)
      totalOutputTokens = Number(attemptTotals?.output_tokens ?? 0)
    }
  }

  let recallContextSteps = 0
  if (tableExists(db, 'messages')) {
    const stepRows = db.prepare(`
      SELECT steps_json FROM messages WHERE steps_json IS NOT NULL AND steps_json LIKE '%recall_context%'
    `).all()
    for (const row of stepRows) {
      if (typeof row.steps_json !== 'string') continue
      const matches = row.steps_json.match(/recall_context/gu)
      if (matches) recallContextSteps += matches.length
    }
  }

  const hydrogenSkipped = Math.max(0, triageCalls - reviewerExtractCalls)
  const hydrogenSkipRate = triageCalls > 0 ? hydrogenSkipped / triageCalls : null

  return {
    triageCalls,
    reviewerExtractCalls,
    dreamExtractCalls,
    hydrogenSkipped,
    hydrogenSkipRate,
    totalInputTokens,
    totalCacheReadTokens,
    totalOutputTokens,
    recallContextSteps,
  }
}

/**
 * Inspects exact Reviewer & Dream watermark progression, pending backlogs, skipped jobs,
 * L1 memory occupancy, and usage telemetry directly from SQLite.
 */
export function readMemoryConsolidationStatusFromDb(
  db: DatabaseSync,
  sessionId?: string,
): MemoryConsolidationStatus {
  return readTransaction(db, () => {
    const sessionRows = sessionId
      ? [{ session_id: sessionId }]
      : db.prepare(`
          SELECT session_id FROM memory_review_watermarks
          UNION
          SELECT DISTINCT m.session_id
          FROM messages m
          JOIN memory_distillation q ON q.source_user_message_id = m.id
          ORDER BY session_id
        `).all()

    const sessions: SessionConsolidationStatus[] = sessionRows.map((row) => {
      const sid = String(row.session_id)
      const wm = db.prepare(`
        SELECT reviewed_through_seq, dreamed_through_seq, last_reviewed_at_ms, last_dreamed_at_ms
        FROM memory_review_watermarks
        WHERE session_id = ?
      `).get(sid)
      const reviewedThroughSeq = Number(wm?.reviewed_through_seq ?? 0)
      const dreamedThroughSeq = Number(wm?.dreamed_through_seq ?? 0)
      const lastReviewedAtMs = Number(wm?.last_reviewed_at_ms ?? 0)
      const lastDreamedAtMs = Number(wm?.last_dreamed_at_ms ?? 0)

      const maxMessageSeq = Number(
        db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?').get(sid)?.seq ?? 0,
      )
      const maxDistillationSeq = Number(
        db.prepare(`
          SELECT coalesce(max(m.seq), 0) AS seq
          FROM messages m
          JOIN memory_distillation q ON q.source_user_message_id = m.id
          WHERE m.session_id = ?
        `).get(sid)?.seq ?? 0,
      )
      const pendingReviewMessages = Number(
        db.prepare(`
          SELECT count(*) AS cnt
          FROM messages m
          JOIN memory_distillation q ON q.source_user_message_id = m.id
          WHERE m.session_id = ? AND m.seq > ?
        `).get(sid, reviewedThroughSeq)?.cnt ?? 0,
      )
      const pendingDreamMessages = Number(
        db.prepare(`
          SELECT count(*) AS cnt
          FROM messages m
          JOIN memory_distillation q ON q.source_user_message_id = m.id
          WHERE m.session_id = ? AND m.seq > ? AND m.seq <= ?
        `).get(sid, dreamedThroughSeq, reviewedThroughSeq)?.cnt ?? 0,
      )

      const openJob = db.prepare(`
        SELECT status FROM memory_review_jobs
        WHERE session_id = ? AND status IN ('pending', 'running')
        ORDER BY id DESC LIMIT 1
      `).get(sid)
      const openReviewJobStatus = openJob?.status === 'pending' || openJob?.status === 'running'
        ? openJob.status
        : null

      const jobCounts = db.prepare(`
        SELECT
          coalesce(sum(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS completed,
          coalesce(sum(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END), 0) AS skipped
        FROM memory_review_jobs
        WHERE session_id = ?
      `).get(sid)

      return {
        sessionId: sid,
        maxMessageSeq,
        maxDistillationSeq,
        reviewedThroughSeq,
        dreamedThroughSeq,
        pendingReviewMessages,
        pendingDreamMessages,
        openReviewJobStatus,
        completedReviewJobs: Number(jobCounts?.completed ?? 0),
        skippedReviewJobs: Number(jobCounts?.skipped ?? 0),
        lastReviewedAtMs,
        lastDreamedAtMs,
      }
    })

    const totalPendingReviewMessages = sessions.reduce((sum, s) => sum + s.pendingReviewMessages, 0)
    const totalPendingDreamMessages = sessions.reduce((sum, s) => sum + s.pendingDreamMessages, 0)
    const totalSkippedReviewJobs = sessions.reduce((sum, s) => sum + s.skippedReviewJobs, 0)
    const allReviewed = totalPendingReviewMessages === 0 && sessions.every((s) => s.openReviewJobStatus === null)
    const allDreamed = allReviewed && totalPendingDreamMessages === 0

    return {
      sessions,
      allReviewed,
      allDreamed,
      totalPendingReviewMessages,
      totalPendingDreamMessages,
      totalSkippedReviewJobs,
      memory: readMemory(db),
      telemetry: readMemoryUsageTelemetryFromDb(db),
    }
  })
}

/**
 * Produces a transactionally consistent standalone SQLite snapshot using `VACUUM INTO ?`.
 * Safe even while the source database is in WAL mode; target file must not already exist.
 */
export function backupDatabaseToFileInDb(db: DatabaseSync, targetDbPath: string): void {
  if (!targetDbPath || targetDbPath.includes('\0')) {
    throw new Error('invalid_snapshot_target_path')
  }
  db.prepare('VACUUM INTO ?').run(targetDbPath)
}

/**
 * Queries L3 `recall_context` using the exact production visibility watermark boundary
 * (`maxMessageSeq`, `maxSettledOrder`) on `sessionId`.
 */
export function probeRecallContextFromDb(
  db: DatabaseSync,
  sessionId: string,
  input: { query?: string; aroundSeq?: number; workerTurnId?: string },
) {
  return readTransaction(db, () => {
    const watermarkSeq = Number(
      db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?').get(sessionId)?.seq ?? 0,
    )
    const settled = maxSettledOrder(db)
    return {
      boundary: { sessionId, watermarkSeq, maxSettledOrder: settled },
      rows: recallContext(db, { sessionId, watermarkSeq, maxSettledOrder: settled }, input),
    }
  })
}
