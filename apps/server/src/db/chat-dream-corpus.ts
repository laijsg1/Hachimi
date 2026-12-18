import type { DatabaseSync } from 'node:sqlite'
import { formatSemanticCalendarDate } from '../observability-types.ts'
import { getAmbientGrant } from './ambient.ts'
import { chatWatchVisibility, normalizeChatSuppressionFingerprint } from './ambient-watch-chat.ts'
import {
  formatTopicHashSuppression,
  normalizeChatTopicKey,
  parseMergedTopicHashes,
} from './chat-dream-topic-hash.ts'
import {
  anyForgottenSessionMessageIds,
  isMessageForgottenOrSuppressedSql,
  suppressedMessageFilter,
  suppressedSharedBatchReplyFilter,
} from './context-suppression.ts'
import { limitBytes, limitBytesHeadTail } from './context-text.ts'
import { isMessageWhollyForgotten, latestForgetRevision } from './memory-forget-chain.ts'
import { readMemory } from './memory-items.ts'
import { chatDreamIdentitySchemaAvailable } from './migration-chat-dream-identity.ts'
import { CHAT_AMBIENT_GRANT_ID, chatDreamRadarSchemaAvailable } from './migration-chat-dream-radar.ts'
import { memoryObservationsSchemaAvailable } from './migration-memory-observations.ts'
import { readState } from './runtime-state.ts'

export const chatDreamCorpusLimit = 32 * 1024
export const chatDreamHumanClipBytes = 8192
export const chatEpisodeGapMs = 6 * 3_600_000
export const chatDismissalLookbackMs = 90 * 86_400_000
export const chatMaxVisibleCandidatesForDream = 24

const nonBlankWTitleSql = "trim(replace(w.title, char(12288), ' ')) <> ''"

export type ChatDreamCorpusMessage = {
  id: string
  seq: number
  createdAtMs: number
  date: string
  episodeKey: string
  human: string
  precedingAssistant: string
  replyAssistant: string
}

export type ChatDreamCorpusGroup = {
  sessionId: string
  title: string | null
  cwd: string | null
  fromSeq: number
  toSeq: number
  messages: ChatDreamCorpusMessage[]
}

export type ChatInterestCandidateRecord = {
  id: string
  topicKey: string
  title: string
  anchor: string
  entityKind: string | null
  entityId: string | null
  publicSearchQuery: string | null
  evidenceMessageIds: string[]
  episodeKeys: string[]
  firstEvidenceAtMs: number
  lastEvidenceAtMs: number
  expiresAtMs: number
  guardCheckedForgetRevision: number
  linkedObservationId: string | null
  status: 'active' | 'promoted_memory' | 'promoted_watch' | 'suppressed' | 'expired'
  updatedAtMs: number
}

export type ChatVisibleCandidateRecord = ChatInterestCandidateRecord & {
  candidateId: string
  mergedTopicHashes: string[]
}

export type ExistingChatDreamWatch = {
  id: string
  sourceGrantId: string
  connectorKind: string
  origin: string
  title: string
  entityKind: string
  entityId: string
  publicSearchQuery: string | null
  anchor: string
  lastEvidenceAtMs: number
}

export type ChatDismissalRecord = {
  id: string
  fingerprint: string
  entityKey: string | null
  titleHint: string
  createdAtMs: number
}

export function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string' && v.length > 0) : []
  } catch {
    return []
  }
}

export function parseAnchorText(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'string') return parsed
    if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === 'string').join('\n')
  } catch {
    return raw
  }
  return ''
}

export function computeEpisodeKey(params: {
  sessionId: string
  createdAtMs: number
  previousCreatedAtMs?: number | null
  previousEpisodeIndex?: number
  previousDate?: string
  semanticTimeZone?: string
  derivedAnchor?: {
    anchorCreatedAtMs: number
    anchorEpisodeKey: string
  } | null
}): { episodeKey: string; date: string; episodeIndex: number } {
  const date = formatSemanticCalendarDate(params.createdAtMs, params.semanticTimeZone)
  if (
    params.derivedAnchor
    && Math.abs(params.createdAtMs - params.derivedAnchor.anchorCreatedAtMs) < chatEpisodeGapMs
  ) {
    return { episodeKey: params.derivedAnchor.anchorEpisodeKey, date, episodeIndex: 0 }
  }
  let episodeIndex = params.previousEpisodeIndex ?? 0
  if (params.previousCreatedAtMs != null) {
    const dayChanged = params.previousDate !== undefined && params.previousDate !== date
    const gapExceeded = params.createdAtMs - params.previousCreatedAtMs >= chatEpisodeGapMs
    if (dayChanged || gapExceeded) {
      episodeIndex += 1
    }
  }
  return {
    episodeKey: `${params.sessionId}:${date}:${episodeIndex}`,
    date,
    episodeIndex,
  }
}

function resolveDerivedAnchorForSession(
  db: DatabaseSync,
  sessionId: string,
  semanticTimeZone?: string,
): { anchorCreatedAtMs: number; anchorEpisodeKey: string } | null {
  const thread = db.prepare(`
    SELECT tt.primary_session_id, tt.source_message_id, m.seq AS anchor_seq, m.created_at_ms AS anchor_created_at_ms
    FROM task_threads tt
    JOIN messages m ON m.id = tt.source_message_id AND m.session_id = tt.primary_session_id
    WHERE tt.session_id = ?
  `).get(sessionId) as {
    primary_session_id?: string
    source_message_id?: string
    anchor_seq?: number
    anchor_created_at_ms?: number
  } | undefined
  if (!thread?.primary_session_id || !thread.source_message_id || typeof thread.anchor_created_at_ms !== 'number') {
    return null
  }
  const primaryMessages = db.prepare(`
    SELECT m.id, m.seq, m.created_at_ms
    FROM messages m
    JOIN memory_distillation q ON q.source_user_message_id = m.id
    WHERE m.session_id = ? AND m.seq <= ?
    ORDER BY m.seq ASC
  `).all(thread.primary_session_id, Number(thread.anchor_seq ?? 0)) as Array<{
    id: string
    seq: number
    created_at_ms: number
  }>
  let prevTs: number | null = null
  let prevIdx = 0
  let prevDate: string | undefined
  let anchorEpisodeKey: string | undefined
  for (const row of primaryMessages) {
    const ep = computeEpisodeKey({
      sessionId: thread.primary_session_id,
      createdAtMs: Number(row.created_at_ms),
      previousCreatedAtMs: prevTs,
      previousEpisodeIndex: prevIdx,
      previousDate: prevDate,
      semanticTimeZone,
    })
    prevTs = Number(row.created_at_ms)
    prevIdx = ep.episodeIndex
    prevDate = ep.date
    if (row.id === thread.source_message_id) {
      anchorEpisodeKey = ep.episodeKey
    }
  }
  if (!anchorEpisodeKey) {
    const ep = computeEpisodeKey({
      sessionId: thread.primary_session_id,
      createdAtMs: thread.anchor_created_at_ms,
      semanticTimeZone,
    })
    anchorEpisodeKey = ep.episodeKey
  }
  return { anchorCreatedAtMs: thread.anchor_created_at_ms, anchorEpisodeKey }
}

export function computeSessionEpisodeKeys(
  db: DatabaseSync,
  sessionId: string,
  semanticTimeZone?: string,
): Map<string, { episodeKey: string; date: string }> {
  const derivedAnchor = resolveDerivedAnchorForSession(db, sessionId, semanticTimeZone)
  const rows = db.prepare(`
    SELECT m.id, m.seq, m.created_at_ms
    FROM messages m
    JOIN memory_distillation q ON q.source_user_message_id = m.id
    WHERE m.session_id = ?
    ORDER BY m.seq ASC
  `).all(sessionId) as Array<{ id: string; seq: number; created_at_ms: number }>
  const result = new Map<string, { episodeKey: string; date: string }>()
  let prevTs: number | null = null
  let prevIdx = 0
  let prevDate: string | undefined
  for (const row of rows) {
    const createdAtMs = Number(row.created_at_ms)
    const ep = computeEpisodeKey({
      sessionId,
      createdAtMs,
      previousCreatedAtMs: prevTs,
      previousEpisodeIndex: prevIdx,
      previousDate: prevDate,
      semanticTimeZone,
      derivedAnchor,
    })
    result.set(String(row.id), { episodeKey: ep.episodeKey, date: ep.date })
    prevTs = createdAtMs
    prevIdx = ep.episodeIndex
    prevDate = ep.date
  }
  return result
}

export function readAssistantDisambiguationContext(
  db: DatabaseSync,
  sessionId: string,
  messageId: string,
  seq: number,
  turnId: string | null,
): { precedingAssistant: string; replyAssistant: string } {
  const resumedAtMs = readChatRadarResumedAtMs(db)
  const strictForgottenIds = anyForgottenSessionMessageIds(db, sessionId)
  const msgFilter = suppressedMessageFilter(db, 'a')
  const batchFilter = suppressedSharedBatchReplyFilter(db, 'a')
  const precedingRow = db.prepare(`
    SELECT a.id, a.text, t.user_message_id AS turn_user_id
    FROM messages a
    LEFT JOIN turns t ON t.id = a.turn_id
    WHERE a.session_id = ?
      AND a.seq < ?
      AND a.role = 'assistant'
      AND coalesce(a.kind, '') <> 'receipt'
      AND (? <= 0 OR a.created_at_ms >= ?)
      AND NOT EXISTS (SELECT 1 FROM ambient_notices n WHERE n.message_id = a.id)
      AND NOT EXISTS (SELECT 1 FROM ambient_alerts al WHERE al.message_id = a.id)
      ${msgFilter}
      ${batchFilter}
    ORDER BY a.seq DESC
    LIMIT 1
  `).get(sessionId, seq, resumedAtMs, resumedAtMs) as { id?: string; text?: string; turn_user_id?: string | null } | undefined

  let precedingAssistant = ''
  if (
    precedingRow?.text
    && !(precedingRow.id && strictForgottenIds.has(String(precedingRow.id)))
    && !(precedingRow.turn_user_id && strictForgottenIds.has(String(precedingRow.turn_user_id)))
  ) {
    precedingAssistant = precedingRow.text
  }

  const nextUser = db.prepare(`
    SELECT min(m.seq) AS next_seq
    FROM messages m
    JOIN memory_distillation q ON q.source_user_message_id = m.id
    WHERE m.session_id = ? AND m.seq > ?
  `).get(sessionId, seq) as { next_seq?: number | null } | undefined
  const upperSeq = typeof nextUser?.next_seq === 'number' ? nextUser.next_seq : Number.MAX_SAFE_INTEGER

  const replyRow = db.prepare(`
    SELECT a.id, a.text, t.user_message_id AS turn_user_id
    FROM messages a
    LEFT JOIN turns t ON t.id = a.turn_id
    WHERE a.session_id = ?
      AND a.role = 'assistant'
      AND coalesce(a.kind, '') <> 'receipt'
      AND (? <= 0 OR a.created_at_ms >= ?)
      AND NOT EXISTS (SELECT 1 FROM ambient_notices n WHERE n.message_id = a.id)
      AND NOT EXISTS (SELECT 1 FROM ambient_alerts al WHERE al.message_id = a.id)
      ${msgFilter}
      ${batchFilter}
      AND (
        (a.turn_id IS NOT NULL AND (t.user_message_id = ? OR a.turn_id = ?))
        OR (a.turn_id IS NULL AND a.seq > ? AND a.seq < ?)
      )
      AND a.seq > ?
    ORDER BY a.seq DESC
    LIMIT 1
  `).get(sessionId, resumedAtMs, resumedAtMs, messageId, turnId, seq, upperSeq, seq) as {
    id?: string
    text?: string
    turn_user_id?: string | null
  } | undefined

  const replyAllowed = Boolean(replyRow?.text)
    && !(replyRow?.id && strictForgottenIds.has(String(replyRow.id)))
    && !(replyRow?.turn_user_id && strictForgottenIds.has(String(replyRow.turn_user_id)))

  return {
    precedingAssistant,
    replyAssistant: replyAllowed ? String(replyRow!.text) : '',
  }
}

export function listFastWindowContext(
  db: DatabaseSync,
  sessionId: string,
  messages: readonly { id: string; seq: number; createdAtMs: number }[],
  semanticTimeZone?: string,
): Map<string, { episodeKey: string; date: string; precedingAssistant: string; replyAssistant: string }> {
  const episodeMap = computeSessionEpisodeKeys(db, sessionId, semanticTimeZone)
  const turnRowStmt = db.prepare('SELECT turn_id FROM messages WHERE id = ?')
  const result = new Map<string, { episodeKey: string; date: string; precedingAssistant: string; replyAssistant: string }>()
  for (const m of messages) {
    const ep = episodeMap.get(m.id) ?? computeEpisodeKey({
      sessionId,
      createdAtMs: m.createdAtMs,
      semanticTimeZone,
    })
    const turnId = (turnRowStmt.get(m.id) as { turn_id?: string | null } | undefined)?.turn_id ?? null
    const ctx = readAssistantDisambiguationContext(db, sessionId, m.id, m.seq, turnId)
    result.set(m.id, {
      episodeKey: ep.episodeKey,
      date: ep.date,
      precedingAssistant: ctx.precedingAssistant,
      replyAssistant: ctx.replyAssistant,
    })
  }
  return result
}

export function expireStaleChatCandidates(db: DatabaseSync, now: number): number {
  if (!chatDreamRadarSchemaAvailable(db)) return 0
  const clearAliases = chatDreamIdentitySchemaAvailable(db) ? ", merged_topic_hashes_json = '[]'" : ''
  return Number(db.prepare(`
    UPDATE chat_interest_candidates
    SET status = 'expired'${clearAliases}, updated_at_ms = ?
    WHERE status IN ('active', 'promoted_memory') AND expires_at_ms <= ?
  `).run(now, now).changes ?? 0)
}

export function readChatRadarResumedAtMs(db: DatabaseSync): number {
  return Number(readState(db, 'chat_radar_resumed_at_ms') ?? 0)
}

export function chatRadarDreamDue(db: DatabaseSync, now: number): boolean {
  if (!chatDreamRadarSchemaAvailable(db)) return false
  if (!getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)?.enabled) return false
  const last = readState(db, 'chat_radar_dream_last_run_at_ms')
  if (last && now - Number(last) < 86_400_000) return false
  const activity = db.prepare("SELECT max(created_at_ms) AS at FROM messages WHERE role='user'").get() as { at?: number | null } | undefined
  if (now - Number(activity?.at) < 900_000) return false
  if (!hasChatRadarPendingCorpus(db)) return false
  const resumedAtMs = readChatRadarResumedAtMs(db)
  const counts = db.prepare(`
    SELECT count(*) AS messages, count(DISTINCT m.session_id) AS sessions
    FROM memory_review_watermarks w
    JOIN messages m ON m.session_id = w.session_id
      AND m.seq > w.radar_dreamed_through_seq
      AND m.seq <= w.reviewed_through_seq
    JOIN memory_distillation q ON q.source_user_message_id = m.id
    WHERE (? <= 0 OR m.created_at_ms >= ?)
  `).get(resumedAtMs, resumedAtMs) as { messages?: number; sessions?: number } | undefined
  if (Number(counts?.messages ?? 0) >= 15 || Number(counts?.sessions ?? 0) >= 3) return true
  const memoryDreamLast = Number(readState(db, 'memory_dream_last_run_at_ms') ?? 0)
  return memoryDreamLast > Number(last ?? 0)
}

export function hasChatRadarPendingCorpus(db: DatabaseSync): boolean {
  if (!chatDreamRadarSchemaAvailable(db)) return false
  const resumedAtMs = readChatRadarResumedAtMs(db)
  const rows = db.prepare(`
    SELECT m.id, m.text, m.created_at_ms
    FROM memory_review_watermarks w
    JOIN messages m ON m.session_id = w.session_id
      AND m.seq > w.radar_dreamed_through_seq
      AND m.seq <= w.reviewed_through_seq
    JOIN memory_distillation q ON q.source_user_message_id = m.id
    WHERE (? <= 0 OR m.created_at_ms >= ?)
    ORDER BY m.seq ASC
    LIMIT 64
  `).all(resumedAtMs, resumedAtMs) as Array<{ id: string; text: string; created_at_ms: number }>
  return rows.some((row) => !isMessageWhollyForgotten(db, String(row.id), String(row.text)))
}

export function collectChatDreamCorpus(
  db: DatabaseSync,
  _now: number,
  semanticTimeZone?: string,
): ChatDreamCorpusGroup[] {
  if (!chatDreamRadarSchemaAvailable(db)) return []
  const resumedAtMs = readChatRadarResumedAtMs(db)
  const watermarkRows = db.prepare(`
    SELECT w.session_id AS sessionId, t.title, t.cwd, w.radar_dreamed_through_seq AS fromSeq, w.reviewed_through_seq AS reviewedSeq
    FROM memory_review_watermarks w
    LEFT JOIN task_threads t ON t.session_id = w.session_id
    WHERE w.reviewed_through_seq > w.radar_dreamed_through_seq
    ORDER BY w.last_radar_dreamed_at_ms ASC, w.session_id ASC
  `).all() as Array<{
    sessionId: string
    title: string | null
    cwd: string | null
    fromSeq: number
    reviewedSeq: number
  }>

  const groups = watermarkRows.map((row) => ({
    sessionId: String(row.sessionId),
    title: row.title === null ? null : String(row.title),
    cwd: row.cwd === null ? null : String(row.cwd),
    fromSeq: Number(row.fromSeq),
    toSeq: Number(row.fromSeq),
    reviewedSeq: Number(row.reviewedSeq),
    episodeMap: computeSessionEpisodeKeys(db, String(row.sessionId), semanticTimeZone),
    messages: [] as ChatDreamCorpusMessage[],
  }))

  const nextStmt = db.prepare(`
    SELECT m.id, m.seq, m.text, m.created_at_ms, m.turn_id
    FROM messages m
    JOIN memory_distillation q ON q.source_user_message_id = m.id
    WHERE m.session_id = ? AND m.seq > ? AND m.seq <= ?
    ORDER BY m.seq ASC
    LIMIT 1
  `)

  let available = groups
  let remaining = chatDreamCorpusLimit
  while (available.length > 0) {
    const more: typeof groups = []
    for (const group of available) {
      const row = nextStmt.get(group.sessionId, group.toSeq, group.reviewedSeq) as {
        id: string
        seq: number
        text: string
        created_at_ms: number
        turn_id: string | null
      } | undefined
      if (!row) continue
      const messageId = String(row.id)
      const seq = Number(row.seq)
      const text = String(row.text)
      const createdAtMs = Number(row.created_at_ms)
      if ((resumedAtMs > 0 && createdAtMs < resumedAtMs) || isMessageWhollyForgotten(db, messageId, text)) {
        group.toSeq = seq
        more.push(group)
        continue
      }
      const ep = group.episodeMap.get(messageId) ?? computeEpisodeKey({
        sessionId: group.sessionId,
        createdAtMs,
        semanticTimeZone,
      })
      const ctx = readAssistantDisambiguationContext(db, group.sessionId, messageId, seq, row.turn_id ?? null)
      const clippedHumanPreview = limitBytesHeadTail(text, chatDreamHumanClipBytes, 0.5)
      const previewCost = Buffer.byteLength(JSON.stringify({
        id: messageId,
        date: ep.date,
        episodeKey: ep.episodeKey,
        human: clippedHumanPreview,
        ...(ctx.precedingAssistant && { precedingAssistant: limitBytes(ctx.precedingAssistant, 800) }),
        ...(ctx.replyAssistant && { replyAssistant: limitBytes(ctx.replyAssistant, 400) }),
      }))
      const cost = previewCost + (group.messages.length ? 1 : Buffer.byteLength(JSON.stringify({
        sessionId: group.sessionId,
        kind: group.title === null ? 'primary' : 'thread',
        title: group.title ?? '',
        messages: [],
      })))
      if (cost > remaining && remaining !== chatDreamCorpusLimit) continue
      group.messages.push({
        id: messageId,
        seq,
        createdAtMs,
        date: ep.date,
        episodeKey: ep.episodeKey,
        human: text,
        precedingAssistant: ctx.precedingAssistant,
        replyAssistant: ctx.replyAssistant,
      })
      group.toSeq = seq
      remaining -= cost
      more.push(group)
    }
    available = remaining > 0 ? more : []
  }

  return groups
    .filter((g) => g.toSeq > g.fromSeq)
    .map(({ sessionId, title, cwd, fromSeq, toSeq, messages }) => ({
      sessionId,
      title,
      cwd,
      fromSeq,
      toSeq,
      messages,
    }))
}

export function listActiveChatCandidates(db: DatabaseSync, now: number): ChatInterestCandidateRecord[] {
  if (!chatDreamRadarSchemaAvailable(db)) return []
  const forgetRev = latestForgetRevision(db)
  return db.prepare(`
    SELECT * FROM chat_interest_candidates
    WHERE status = 'active'
      AND expires_at_ms > ?
      AND guard_checked_forget_revision >= ?
    ORDER BY last_evidence_at_ms DESC, id ASC
  `).all(now, forgetRev).map((row) => ({
    id: String(row.id),
    topicKey: String(row.topic_key),
    title: String(row.title),
    anchor: String(row.anchor),
    entityKind: typeof row.entity_kind === 'string' ? row.entity_kind : null,
    entityId: typeof row.entity_id === 'string' ? row.entity_id : null,
    publicSearchQuery: typeof row.public_search_query === 'string' ? row.public_search_query : null,
    evidenceMessageIds: parseStringArray(row.evidence_message_ids_json),
    episodeKeys: parseStringArray(row.episode_keys_json),
    firstEvidenceAtMs: Number(row.first_evidence_at_ms),
    lastEvidenceAtMs: Number(row.last_evidence_at_ms),
    expiresAtMs: Number(row.expires_at_ms),
    guardCheckedForgetRevision: Number(row.guard_checked_forget_revision),
    linkedObservationId: typeof row.linked_observation_id === 'string' ? row.linked_observation_id : null,
    status: String(row.status) as ChatInterestCandidateRecord['status'],
    updatedAtMs: Number(row.updated_at_ms),
  }))
}

export function listVisibleChatCandidatesForDream(
  db: DatabaseSync,
  now: number,
  limit = chatMaxVisibleCandidatesForDream,
): ChatVisibleCandidateRecord[] {
  if (!chatDreamRadarSchemaAvailable(db) || limit <= 0) return []
  const cappedLimit = Math.max(1, Math.floor(limit))
  const forgetRev = latestForgetRevision(db)
  const hasIdentity = chatDreamIdentitySchemaAvailable(db)
  const rows = db.prepare(`
    SELECT * FROM chat_interest_candidates
    WHERE status IN ('active', 'promoted_memory')
      AND expires_at_ms > ?
      AND guard_checked_forget_revision >= ?
    ORDER BY updated_at_ms DESC, id ASC
    LIMIT ?
  `).all(now, forgetRev, cappedLimit * 3) as Array<Record<string, unknown>>
  if (rows.length === 0) return []

  const allMsgIds = new Set<string>()
  const parsed = rows.map((row) => {
    const evidenceMessageIds = parseStringArray(row.evidence_message_ids_json)
    for (const id of evidenceMessageIds) allMsgIds.add(id)
    return {
      row,
      evidenceMessageIds,
      episodeKeys: parseStringArray(row.episode_keys_json),
      mergedTopicHashes: hasIdentity ? parseMergedTopicHashes(row.merged_topic_hashes_json as string | null | undefined) : [],
    }
  })

  const taintedMsgIds = new Set<string>()
  if (allMsgIds.size > 0) {
    const msgIdsJson = JSON.stringify([...allMsgIds])
    const forgottenPredicate = isMessageForgottenOrSuppressedSql(db, 'j.value')
    const taintedRows = db.prepare(`
      SELECT DISTINCT j.value AS id
      FROM json_each(?) j
      WHERE ${forgottenPredicate}
    `).all(msgIdsJson) as Array<{ id: string }>
    for (const r of taintedRows) taintedMsgIds.add(String(r.id))

    const watchRows = db.prepare(`
      SELECT DISTINCT j.value AS id
      FROM json_each(?) j
      JOIN watch_items w
        ON w.forgotten_at_ms IS NOT NULL
        AND w.source_object_id IN (j.value, 'chat_msg:' || j.value, 'msg:' || j.value, 'message:' || j.value)
    `).all(msgIdsJson) as Array<{ id: string }>
    for (const r of watchRows) taintedMsgIds.add(String(r.id))
  }

  const visible: ChatVisibleCandidateRecord[] = []
  for (const entry of parsed) {
    if (visible.length >= cappedLimit) break
    if (entry.evidenceMessageIds.some((id) => taintedMsgIds.has(id))) continue
    const topicKey = String(entry.row.topic_key)
    if (hasForgetSuppression(db, topicKey)) continue
    if (entry.mergedTopicHashes.some((hash) => hasForgetSuppression(db, formatTopicHashSuppression(hash, true)))) continue
    const id = String(entry.row.id)
    visible.push({
      id,
      candidateId: id,
      topicKey,
      title: String(entry.row.title),
      anchor: String(entry.row.anchor),
      entityKind: typeof entry.row.entity_kind === 'string' ? entry.row.entity_kind : null,
      entityId: typeof entry.row.entity_id === 'string' ? entry.row.entity_id : null,
      publicSearchQuery: typeof entry.row.public_search_query === 'string' ? entry.row.public_search_query : null,
      evidenceMessageIds: entry.evidenceMessageIds,
      episodeKeys: entry.episodeKeys,
      mergedTopicHashes: entry.mergedTopicHashes,
      firstEvidenceAtMs: Number(entry.row.first_evidence_at_ms),
      lastEvidenceAtMs: Number(entry.row.last_evidence_at_ms),
      expiresAtMs: Number(entry.row.expires_at_ms),
      guardCheckedForgetRevision: Number(entry.row.guard_checked_forget_revision),
      linkedObservationId: typeof entry.row.linked_observation_id === 'string' ? entry.row.linked_observation_id : null,
      status: String(entry.row.status) as ChatInterestCandidateRecord['status'],
      updatedAtMs: Number(entry.row.updated_at_ms),
    })
  }
  return visible
}

export function listExistingWatchesForChatDream(db: DatabaseSync, now: number): ExistingChatDreamWatch[] {
  const vis = chatWatchVisibility(db, 'w', 'g')
  return db.prepare(`
    SELECT
      w.id, w.source_grant_id, g.connector_kind,
      ${chatDreamRadarSchemaAvailable(db) ? 'w.origin' : "'connector'"} AS origin,
      w.title, w.entity_kind, w.entity_id, w.public_search_query,
      w.user_context_anchor, w.last_evidence_at_ms
    FROM watch_items w
    JOIN ambient_source_grants g ON g.id = w.source_grant_id AND g.grant_generation = w.grant_generation
    WHERE g.enabled = 1
      AND g.last_status NOT IN ('paused', 'revoked', 'stale')
      AND w.approval_status = 'approved'
      AND w.status IN ('watching', 'notified')
      AND w.expires_at_ms > ?
      AND ${nonBlankWTitleSql}
      AND ${vis.sql}
    ORDER BY w.last_evidence_at_ms DESC, w.id ASC
  `).all(now, ...vis.params).map((row) => ({
    id: String(row.id),
    sourceGrantId: String(row.source_grant_id),
    connectorKind: String(row.connector_kind),
    origin: String(row.origin),
    title: String(row.title),
    entityKind: String(row.entity_kind),
    entityId: String(row.entity_id),
    publicSearchQuery: typeof row.public_search_query === 'string' ? row.public_search_query : null,
    anchor: parseAnchorText(row.user_context_anchor),
    lastEvidenceAtMs: Number(row.last_evidence_at_ms),
  }))
}

export function listRecentChatDismissals(
  db: DatabaseSync,
  now: number,
  lookbackMs = chatDismissalLookbackMs,
): ChatDismissalRecord[] {
  if (!chatDreamRadarSchemaAvailable(db)) return []
  const forgetKeys = new Set<string>()
  const forgetRows = db.prepare(`
    SELECT fingerprint, entity_key
    FROM chat_radar_suppressions
    WHERE kind = 'forget'
  `).all() as Array<{ fingerprint: string; entity_key: string | null }>
  for (const row of forgetRows) {
    const fp = normalizeChatSuppressionFingerprint(row.fingerprint)
    if (fp) forgetKeys.add(fp)
    if (row.entity_key) {
      const ek = normalizeChatSuppressionFingerprint(row.entity_key)
      if (ek) {
        forgetKeys.add(ek)
        const colonIdx = ek.indexOf(':')
        if (colonIdx > 0 && colonIdx + 1 < ek.length) {
          forgetKeys.add(ek.slice(colonIdx + 1))
        }
      }
    }
  }
  return db.prepare(`
    SELECT id, fingerprint, entity_key, title_hint, created_at_ms
    FROM chat_radar_suppressions
    WHERE kind = 'dismiss' AND created_at_ms >= ?
    ORDER BY created_at_ms DESC, id ASC
  `).all(now - lookbackMs).map((row) => ({
    id: String(row.id),
    fingerprint: String(row.fingerprint),
    entityKey: typeof row.entity_key === 'string' ? row.entity_key : null,
    titleHint: String(row.title_hint ?? ''),
    createdAtMs: Number(row.created_at_ms),
  })).filter((d) => {
    const fp = normalizeChatSuppressionFingerprint(d.fingerprint)
    const ek = d.entityKey ? normalizeChatSuppressionFingerprint(d.entityKey) : ''
    const ekSuffix = ek.includes(':') ? ek.slice(ek.indexOf(':') + 1) : ''
    const th = d.titleHint ? normalizeChatSuppressionFingerprint(d.titleHint) : ''
    if (fp && forgetKeys.has(fp)) return false
    if (ek && forgetKeys.has(ek)) return false
    if (ekSuffix && forgetKeys.has(ekSuffix)) return false
    if (th && forgetKeys.has(th)) return false
    return true
  })
}

export function listLinkedChatCandidateObservationMap(db: DatabaseSync): Map<string, {
  candidateId: string
  topicKey: string
  linkedObservationId: string
  evidenceMessageIds: string[]
}> {
  const out = new Map<string, {
    candidateId: string
    topicKey: string
    linkedObservationId: string
    evidenceMessageIds: string[]
  }>()
  if (!chatDreamRadarSchemaAvailable(db) || !memoryObservationsSchemaAvailable(db)) return out
  const rows = db.prepare(`
    SELECT id, topic_key, linked_observation_id, evidence_message_ids_json
    FROM chat_interest_candidates
    WHERE linked_observation_id IS NOT NULL
      AND status IN ('active', 'promoted_memory', 'promoted_watch')
  `).all() as Array<{
    id: string
    topic_key: string
    linked_observation_id: string
    evidence_message_ids_json: string
  }>
  for (const r of rows) {
    const norm = normalizeChatTopicKey(String(r.topic_key))
    if (!norm) continue
    out.set(norm, {
      candidateId: String(r.id),
      topicKey: String(r.topic_key),
      linkedObservationId: String(r.linked_observation_id),
      evidenceMessageIds: parseStringArray(r.evidence_message_ids_json),
    })
  }
  return out
}

export function listActiveMemoryItemsForChatRadar(db: DatabaseSync) {
  return readMemory(db)
}

export function hasForgetSuppression(db: DatabaseSync, fingerprint: string, entityKey?: string | null): boolean {
  if (!chatDreamRadarSchemaAvailable(db)) return false
  const normFp = normalizeChatSuppressionFingerprint(fingerprint)
  const normTopicFp = normalizeChatTopicKey(fingerprint)
  const normEntity = entityKey ? normalizeChatSuppressionFingerprint(entityKey) : ''
  const fpHash = normFp.startsWith('topic_hash:') ? normFp : formatTopicHashSuppression(fingerprint)
  const entityHash = normEntity
    ? (normEntity.startsWith('topic_hash:') ? normEntity : formatTopicHashSuppression(entityKey!))
    : ''
  if (!normFp && !normTopicFp && !normEntity && !fpHash && !entityHash) return false
  const rows = db.prepare(`
    SELECT fingerprint, entity_key
    FROM chat_radar_suppressions
    WHERE kind = 'forget'
  `).all() as Array<{ fingerprint: string; entity_key: string | null }>
  return rows.some((row) => {
    if (normFp && (row.fingerprint === normFp || row.entity_key === normFp)) return true
    if (normTopicFp && row.fingerprint === normTopicFp) return true
    if (fpHash && row.fingerprint === fpHash) return true
    if (normEntity && (row.fingerprint === normEntity || row.entity_key === normEntity)) return true
    if (entityHash && row.fingerprint === entityHash) return true
    return false
  })
}
