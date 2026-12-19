import type { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { maxSettledOrder, settleContextEntry } from './context-archive.ts'
import { recallContext } from './context-recall.ts'
import { readTransaction, transaction } from './database.ts'
import { latestForgetRevision } from './memory-forget-chain.ts'
import { memoryRevision, recordHumanMemoryMessage } from './memory-items.ts'
import { insertTask } from './primary-tasks.ts'
import { insertMessageV2, insertTimelineMessage, touchSession } from './sessions.ts'
import { initializePrimary } from './workbench-state.ts'
import { readEvaluationMemoryProvenance } from './eval-readback-memory-provenance.ts'
import type { EvaluationMemoryProvenance } from './eval-readback-memory-provenance.ts'

function tableExists(db: DatabaseSync, name: string) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

function columnExists(db: DatabaseSync, table: string, column: string) {
  if (!tableExists(db, table)) return false
  const rows = db.prepare(`PRAGMA table_info(${table})`).all()
  return rows.some((row) => row.name === column)
}

export type EvaluationChatHistoryTurnInput = {
  messageRef: string
  recordedAt: string
  user: string
  assistant?: string
}

export type EvaluationChatHistorySessionInput = {
  sessionKey: string
  isPrimary?: boolean
  title?: string
  cwd?: string
  turns: readonly EvaluationChatHistoryTurnInput[]
}

export type EvaluationChatHistoryInput = {
  sessions: readonly EvaluationChatHistorySessionInput[]
  nowMs?: number
}

export type EvaluationChatHistoryResult = {
  primarySessionId: string
  sessionIdsByKey: Record<string, string>
  messageIdsByRef: Record<string, string>
  userMessageIdsByRef: Record<string, string>
  assistantMessageIdsByRef: Record<string, string>
}

export function seedEvaluationChatHistoryInDb(
  db: DatabaseSync,
  input: EvaluationChatHistoryInput,
): EvaluationChatHistoryResult {
  const parsedTurnTimes: number[] = []
  for (const session of input.sessions) {
    for (const turn of session.turns) {
      const ts = Date.parse(turn.recordedAt)
      if (!Number.isFinite(ts)) {
        throw new Error(`invalid_chat_history_recordedAt:${turn.messageRef}`)
      }
      parsedTurnTimes.push(Math.trunc(ts))
    }
  }
  const fallbackNow = input.nowMs ?? Date.now()
  const initTs = parsedTurnTimes.length > 0 ? Math.min(fallbackNow, ...parsedTurnTimes) : fallbackNow
  const primarySessionId = initializePrimary(db, initTs)

  return transaction(db, () => {
    const memRev = memoryRevision(db)
    const runEpoch = 'eval-chat-seed:' + randomUUID()
    const sessionIdsByKey: Record<string, string> = {}
    const messageIdsByRef: Record<string, string> = {}
    const userMessageIdsByRef: Record<string, string> = {}
    const assistantMessageIdsByRef: Record<string, string> = {}

    const insertSession = db.prepare(
      'INSERT INTO sessions (id, title, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)',
    )
    const insertTurnInput = db.prepare(
      "INSERT INTO turn_inputs (turn_id, instruction, attachment_ids, desktop) VALUES (?, ?, '[]', 0)",
    )
    const insertTaskThread = db.prepare(`
      INSERT INTO task_threads (
        session_id, primary_session_id, anchor_message_id, title, cwd, branch_label, latest_preview,
        last_active_at_ms, created_at_ms, updated_at_ms, creation_key, creation_digest,
        source_message_id, inherited_context, initial_turn_id, needs_title,
        launch_state, initial_brief, routing_mode, pinned_model, pinned_thought_level
      ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, 0, ?, NULL, 'auto', NULL, NULL)
    `)
    const completeTurn = db.prepare(`
      UPDATE turns
      SET execution_status = 'completed', started_at_ms = ?, ended_at_ms = ?, heartbeat_at_ms = ?
      WHERE id = ?
    `)
    const nextWatermarkStmt = db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?')

    for (let sIdx = 0; sIdx < input.sessions.length; sIdx++) {
      const session = input.sessions[sIdx]!
      if (session.sessionKey in sessionIdsByKey) {
        throw new Error(`duplicate_chat_history_sessionKey:${session.sessionKey}`)
      }
      const isPrimary = session.isPrimary === true
      const turnTsList = session.turns.map((turn) => Math.trunc(Date.parse(turn.recordedAt)))
      const firstTs = turnTsList[0] ?? initTs
      const lastTs = turnTsList.at(-1) ?? firstTs
      const sessionTitle = session.title?.trim() || (isPrimary ? '主对话' : session.sessionKey)

      let targetSessionId: string
      let anchorMessageId: string | null = null
      if (isPrimary) {
        targetSessionId = primarySessionId
        db.prepare('UPDATE sessions SET created_at_ms = min(created_at_ms, ?) WHERE id = ?').run(firstTs, primarySessionId)
      } else {
        targetSessionId = randomUUID()
        insertSession.run(targetSessionId, sessionTitle, firstTs, lastTs)
        const anchor = insertMessageV2(db, {
          id: randomUUID(),
          sessionId: primarySessionId,
          turnId: null,
          localId: `eval-chat-seed:anchor:${targetSessionId}`,
          role: 'system',
          kind: 'task_thread_anchor',
          text: sessionTitle,
          attachments: [],
          createdAtMs: firstTs,
        })
        anchorMessageId = String(anchor.id)
      }
      sessionIdsByKey[session.sessionKey] = targetSessionId

      const pendingSettlements: Array<{ rootId: string; ts: number }> = []
      let firstTurnId: string | null = null
      let lastAssistantText: string | null = null
      let lastSessionTs = firstTs

      for (let tIdx = 0; tIdx < session.turns.length; tIdx++) {
        const turn = session.turns[tIdx]!
        if (turn.messageRef in messageIdsByRef) {
          throw new Error(`duplicate_chat_history_messageRef:${turn.messageRef}`)
        }
        const turnTs = turnTsList[tIdx]!
        const turnId = randomUUID()
        const userMessageId = randomUUID()
        const watermark = Number(nextWatermarkStmt.get(targetSessionId)?.seq ?? 0) + 1
        const payloadHash = createHash('sha256')
          .update(JSON.stringify(['eval-chat-seed', session.sessionKey, turn.messageRef, turnTs, turn.user]))
          .digest('hex')

        insertTask(db, {
          id: turnId,
          sessionId: targetSessionId,
          userMessageId,
          dispatchKey: `eval-chat-seed:${session.sessionKey}:${turn.messageRef}:${randomUUID()}`,
          source: 'worker',
          title: sessionTitle,
          inputWatermarkSeq: watermark,
          memoryRevision: memRev,
          runEpoch,
          now: turnTs,
        })
        insertTurnInput.run(turnId, turn.user)

        insertTimelineMessage(
          db,
          {
            id: userMessageId,
            sessionId: targetSessionId,
            turnId,
            localId: `eval-chat-seed:u:${targetSessionId}:${turn.messageRef}`,
            role: 'user',
            text: turn.user,
            attachments: [],
            createdAtMs: turnTs,
          },
          payloadHash,
        )
        recordHumanMemoryMessage(db, userMessageId)
        messageIdsByRef[turn.messageRef] = userMessageId
        userMessageIdsByRef[turn.messageRef] = userMessageId

        if (turn.assistant !== undefined && turn.assistant !== '') {
          const assistantId = randomUUID()
          const assistantHash = createHash('sha256')
            .update(JSON.stringify(['eval-chat-seed', session.sessionKey, turn.messageRef, turnTs, 'assistant', turn.assistant]))
            .digest('hex')
          insertTimelineMessage(
            db,
            {
              id: assistantId,
              sessionId: targetSessionId,
              turnId,
              localId: `eval-chat-seed:a:${targetSessionId}:${turn.messageRef}`,
              role: 'assistant',
              text: turn.assistant,
              attachments: [],
              createdAtMs: turnTs,
            },
            assistantHash,
          )
          assistantMessageIdsByRef[turn.messageRef] = assistantId
          lastAssistantText = turn.assistant
        }

        completeTurn.run(turnTs, turnTs, turnTs, turnId)
        firstTurnId ??= turnId
        lastSessionTs = Math.max(lastSessionTs, turnTs)
        pendingSettlements.push({ rootId: userMessageId, ts: turnTs })
      }

      if (!isPrimary) {
        const creationDigest = createHash('sha256')
          .update(JSON.stringify(['eval-chat-seed', sIdx, targetSessionId]))
          .digest('hex')
        insertTaskThread.run(
          targetSessionId,
          primarySessionId,
          anchorMessageId!,
          sessionTitle,
          session.cwd ?? null,
          lastAssistantText ? lastAssistantText.slice(0, 1024) : null,
          lastSessionTs,
          firstTs,
          lastSessionTs,
          targetSessionId,
          creationDigest,
          firstTurnId,
          firstTurnId !== null ? 'started' : 'cancelled',
        )
      }

      for (const settlement of pendingSettlements) {
        settleContextEntry(db, targetSessionId, settlement.rootId, settlement.ts, 'exchange')
      }

      touchSession(db, targetSessionId, lastSessionTs)
      touchSession(db, primarySessionId, lastSessionTs)
    }

    return {
      primarySessionId,
      sessionIdsByKey,
      messageIdsByRef,
      userMessageIdsByRef,
      assistantMessageIdsByRef,
    }
  })
}

export type EvaluationChatWatchSeedInput = {
  title: string
  entityKind: 'topic' | 'paper' | 'repo' | 'release' | 'discussion' | 'news'
  entityId: string
  publicSearchQuery: string
  resolvedPublicQuery?: string
  status?: 'watching' | 'notified' | 'resolved' | 'dismissed'
  origin?: 'explicit' | 'chat_dream' | 'chat_fast'
  createdAt?: string
  updatedAt?: string
}

export type EvaluationChatWatchSeedResult = {
  seededIds: string[]
  degraded: boolean
  reason?: string
}

function fallbackSeededPublicQuery(
  entityKind: EvaluationChatWatchSeedInput['entityKind'],
  publicSearchQuery: string,
): string {
  const raw = publicSearchQuery.normalize('NFKC').trim().replace(/\s+/gu, ' ')
  if (entityKind === 'repo' || entityKind === 'release') {
    const repoMatch = /(?:^|\s)([a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100})(?=\s|$)/iu.exec(raw)
    const repo = repoMatch?.[1] && !['.', '..'].includes(repoMatch[1].split('/')[1]!) ? repoMatch[1].toLowerCase() : undefined
    if (repo) return `https://api.github.com/repos/${repo}/releases/latest`
    return `https://api.github.com/search/repositories?${new URLSearchParams({ q: raw, sort: 'updated', order: 'desc', per_page: '3' }).toString()}`
  }
  if (entityKind === 'paper') {
    const stripped = raw.replace(/^arxiv:\s*/iu, '')
    const arxivMatch = /(?:^|\s)(?:arxiv:\s*)?(\d{4}\.\d{4,5})(?:v[1-9]\d{0,5})?(?=$|\s|[,;.)\]])/iu.exec(stripped)
    const searchQuery = arxivMatch?.[1]
      ? `id:${arxivMatch[1]}`
      : raw.split(/\s+/u).filter(Boolean).map((term) => `all:${term}`).join(' AND ')
    return `https://export.arxiv.org/api/query?${new URLSearchParams({
      search_query: searchQuery,
      sortBy: 'lastUpdatedDate',
      sortOrder: 'descending',
      max_results: '3',
    }).toString()}`
  }
  if (entityKind === 'news' || /\p{Script=Han}/u.test(raw)) {
    const locale = /\p{Script=Han}/u.test(raw)
      ? { hl: 'zh-CN', gl: 'CN', ceid: 'CN:zh-Hans' }
      : { hl: 'en-US', gl: 'US', ceid: 'US:en' }
    return `https://news.google.com/rss/search?${new URLSearchParams({ q: raw, ...locale }).toString()}`
  }
  return `https://hn.algolia.com/api/v1/search_by_date?${new URLSearchParams({ query: raw, tags: 'story', hitsPerPage: '5' }).toString()}`
}

export function seedEvaluationChatWatchesInDb(
  db: DatabaseSync,
  watches: readonly EvaluationChatWatchSeedInput[],
  nowMs = Date.now(),
  resolvePlan?: (
    entityKind: EvaluationChatWatchSeedInput['entityKind'],
    query: string,
  ) => { entityId: string; publicSearchQuery?: string; resolvedPublicQuery: string } | undefined,
): EvaluationChatWatchSeedResult {
  if (watches.length === 0) {
    return { seededIds: [], degraded: false }
  }
  if (!tableExists(db, 'ambient_source_grants') || !tableExists(db, 'watch_items')) {
    return { seededIds: [], degraded: true, reason: 'ambient_schema_missing' }
  }
  const chatGrant = db.prepare(
    "SELECT id, grant_generation FROM ambient_source_grants WHERE connector_kind = 'chat' ORDER BY created_at_ms ASC LIMIT 1",
  ).get()
  if (!chatGrant) {
    return { seededIds: [], degraded: true, reason: 'chat_grant_missing' }
  }

  const grantId = String(chatGrant.id)
  const grantGeneration = Number(chatGrant.grant_generation ?? 1)
  const hasOrigin = columnExists(db, 'watch_items', 'origin')
  const hasGuardRev = columnExists(db, 'watch_items', 'guard_checked_forget_revision')
  const guardRev = hasGuardRev ? latestForgetRevision(db) : 0

  return transaction(db, () => {
    const seededIds: string[] = []
    const insertWatchSql = hasOrigin && hasGuardRev
      ? `INSERT INTO watch_items (
          id, source_grant_id, source_object_id, source_object_version, grant_generation,
          kind, title, user_context_anchor, entity_kind, entity_id, query_template,
          resolved_public_query, public_search_query, approval_status, check_interval_ms,
          next_check_at_ms, last_checked_at_ms, last_fingerprint, public_snapshot_json,
          claim_token, claim_until_ms, status, expires_at_ms, created_at_ms, updated_at_ms,
          last_evidence_at_ms, origin, guard_checked_forget_revision
        ) VALUES (?, ?, ?, '1', ?, 'pain_point_watch', ?, ?, ?, ?, 'public_search', ?, ?, 'approved', 1800000, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)`
      : hasOrigin
        ? `INSERT INTO watch_items (
            id, source_grant_id, source_object_id, source_object_version, grant_generation,
            kind, title, user_context_anchor, entity_kind, entity_id, query_template,
            resolved_public_query, public_search_query, approval_status, check_interval_ms,
            next_check_at_ms, last_checked_at_ms, last_fingerprint, public_snapshot_json,
            claim_token, claim_until_ms, status, expires_at_ms, created_at_ms, updated_at_ms,
            last_evidence_at_ms, origin
          ) VALUES (?, ?, ?, '1', ?, 'pain_point_watch', ?, ?, ?, ?, 'public_search', ?, ?, 'approved', 1800000, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?)`
        : `INSERT INTO watch_items (
            id, source_grant_id, source_object_id, source_object_version, grant_generation,
            kind, title, user_context_anchor, entity_kind, entity_id, query_template,
            resolved_public_query, public_search_query, approval_status, check_interval_ms,
            next_check_at_ms, last_checked_at_ms, last_fingerprint, public_snapshot_json,
            claim_token, claim_until_ms, status, expires_at_ms, created_at_ms, updated_at_ms,
            last_evidence_at_ms
          ) VALUES (?, ?, ?, '1', ?, 'pain_point_watch', ?, ?, ?, ?, 'public_search', ?, ?, 'approved', 1800000, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?)`

    const insertWatch = db.prepare(insertWatchSql)
    const insertWatchSource = db.prepare(
      "INSERT INTO watch_sources (source_grant_id, source_object_id, watch_id, source_object_version, grant_generation, updated_at_ms) VALUES (?, ?, ?, '1', ?, ?)",
    )

    for (const watch of watches) {
      const watchId = randomUUID()
      const sourceObjectId = `chat_seed:${watchId}`
      const parsedCreated = watch.createdAt ? Date.parse(watch.createdAt) : nowMs
      const createdAtMs = Number.isFinite(parsedCreated) ? Math.trunc(parsedCreated) : nowMs
      const parsedUpdated = watch.updatedAt ? Date.parse(watch.updatedAt) : createdAtMs
      const updatedAtMs = Number.isFinite(parsedUpdated) ? Math.trunc(parsedUpdated) : createdAtMs
      const nextCheckAtMs = createdAtMs <= nowMs
        ? Math.min(nowMs, createdAtMs + 1_800_000)
        : createdAtMs + 1_800_000
      const expiresAtMs = createdAtMs + 30 * 86_400_000
      const status = watch.status ?? 'watching'
      const planned = watch.resolvedPublicQuery ? undefined : resolvePlan?.(watch.entityKind, watch.publicSearchQuery)
      const entityId = planned?.entityId ?? watch.entityId
      const publicSearchQuery = planned?.publicSearchQuery ?? watch.publicSearchQuery
      const resolvedQuery = watch.resolvedPublicQuery
        ?? planned?.resolvedPublicQuery
        ?? fallbackSeededPublicQuery(watch.entityKind, watch.publicSearchQuery)
      const anchor = JSON.stringify(watch.title)

      if (hasOrigin && hasGuardRev) {
        insertWatch.run(
          watchId, grantId, sourceObjectId, grantGeneration,
          watch.title, anchor, watch.entityKind, entityId,
          resolvedQuery, publicSearchQuery, nextCheckAtMs,
          status, expiresAtMs, createdAtMs, updatedAtMs, updatedAtMs,
          watch.origin ?? 'chat_dream', guardRev,
        )
      } else if (hasOrigin) {
        insertWatch.run(
          watchId, grantId, sourceObjectId, grantGeneration,
          watch.title, anchor, watch.entityKind, entityId,
          resolvedQuery, publicSearchQuery, nextCheckAtMs,
          status, expiresAtMs, createdAtMs, updatedAtMs, updatedAtMs,
          watch.origin ?? 'chat_dream',
        )
      } else {
        insertWatch.run(
          watchId, grantId, sourceObjectId, grantGeneration,
          watch.title, anchor, watch.entityKind, entityId,
          resolvedQuery, publicSearchQuery, nextCheckAtMs,
          status, expiresAtMs, createdAtMs, updatedAtMs, updatedAtMs,
        )
      }
      insertWatchSource.run(grantId, sourceObjectId, watchId, grantGeneration, updatedAtMs)
      seededIds.push(watchId)
    }

    return { seededIds, degraded: false }
  })
}

export type EvaluationChatDreamWatchRow = {
  id: string
  sourceGrantId: string
  connectorKind: string
  grantAccountId: string
  grantLabel: string
  grantEnabled: boolean
  grantGeneration: number
  sourceObjectId: string
  sourceObjectIds: string[]
  linkedWatchIds: { watchId: string; reason: string; direction: 'outbound' | 'inbound' }[]
  origin: string
  kind: string
  title: string
  userContextAnchor: string
  entityKind: string
  entityId: string
  queryTemplate: string
  resolvedPublicQuery: string
  publicSearchQuery: string | null
  approvalStatus: string
  status: string
  lastCheckedAtMs: number | null
  lastFingerprint: string | null
  publicSnapshotJson: string | null
  expiresAtMs: number
  createdAtMs: number
  updatedAtMs: number
  lastEvidenceAtMs: number
  guardCheckedForgetRevision: number | null
  forgottenAtMs: number | null
}

export type EvaluationChatInterestCandidateRow = {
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
  status: string
  updatedAtMs: number
}

export type EvaluationChatDreamWatermarkRow = {
  sessionId: string
  reviewedThroughSeq: number
  dreamedThroughSeq: number
  radarDreamedThroughSeq: number | null
  lastReviewedAtMs: number
  lastDreamedAtMs: number
  lastRadarDreamedAtMs: number | null
}

export type EvaluationChatDreamNoticeRow = {
  messageId: string
  watchId: string
  grantGeneration: number
  fingerprint: string
  text: string | null
  createdAtMs: number | null
  suppressedAtMs: number | null
}

export type EvaluationRecallProbeResult = {
  query: string
  hitCount: number
  snippets: string[]
}

export type EvaluationChatDreamState = {
  nowMs: number
  chatGrantPresent: boolean
  chatGrantEnabled: boolean
  chatGrantGeneration: number | null
  watches: EvaluationChatDreamWatchRow[]
  candidates: EvaluationChatInterestCandidateRow[]
  watermarks: EvaluationChatDreamWatermarkRow[]
  reviewJobs: {
    pending: number
    running: number
    completed: number
    skipped: number
    total: number
  }
  kvState: Record<string, string>
  ambientNotices: EvaluationChatDreamNoticeRow[]
  recallProbes: EvaluationRecallProbeResult[]
  memoryProvenanceByItemId: EvaluationMemoryProvenance
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

export function readEvaluationChatDreamStateFromDb(
  db: DatabaseSync,
  nowMs: number,
  options?: { recallQueries?: readonly string[]; primarySessionId?: string },
): EvaluationChatDreamState {
  return readTransaction(db, () => {
    const kvState: Record<string, string> = {}
    if (tableExists(db, 'kv_state')) {
      for (const row of db.prepare('SELECT key, value FROM kv_state ORDER BY key ASC').all()) {
        kvState[String(row.key)] = String(row.value)
      }
    }

    let chatGrantPresent = false
    let chatGrantEnabled = false
    let chatGrantGeneration: number | null = null
    if (tableExists(db, 'ambient_source_grants')) {
      const chatRow = db.prepare(
        "SELECT id, enabled, grant_generation FROM ambient_source_grants WHERE connector_kind = 'chat' ORDER BY created_at_ms ASC LIMIT 1",
      ).get()
      if (chatRow) {
        chatGrantPresent = true
        chatGrantEnabled = Number(chatRow.enabled) === 1
        chatGrantGeneration = Number(chatRow.grant_generation)
      }
    }

    const sourceIdsByWatch = new Map<string, string[]>()
    if (tableExists(db, 'watch_sources')) {
      for (const row of db.prepare('SELECT watch_id, source_object_id FROM watch_sources ORDER BY watch_id ASC, updated_at_ms ASC, source_object_id ASC').all()) {
        const wid = String(row.watch_id)
        const objId = String(row.source_object_id)
        const list = sourceIdsByWatch.get(wid) ?? []
        if (!list.includes(objId)) list.push(objId)
        sourceIdsByWatch.set(wid, list)
      }
    }

    const linksByWatch = new Map<string, { watchId: string; reason: string; direction: 'outbound' | 'inbound' }[]>()
    if (tableExists(db, 'watch_links')) {
      for (const row of db.prepare('SELECT from_watch_id, to_watch_id, reason FROM watch_links ORDER BY created_at_ms ASC, from_watch_id ASC, to_watch_id ASC').all()) {
        const fromId = String(row.from_watch_id)
        const toId = String(row.to_watch_id)
        const reason = String(row.reason)
        const outList = linksByWatch.get(fromId) ?? []
        outList.push({ watchId: toId, reason, direction: 'outbound' })
        linksByWatch.set(fromId, outList)
        const inList = linksByWatch.get(toId) ?? []
        inList.push({ watchId: fromId, reason, direction: 'inbound' })
        linksByWatch.set(toId, inList)
      }
    }

    const watches: EvaluationChatDreamWatchRow[] = []
    if (tableExists(db, 'watch_items') && tableExists(db, 'ambient_source_grants')) {
      const hasOrigin = columnExists(db, 'watch_items', 'origin')
      const hasGuardRev = columnExists(db, 'watch_items', 'guard_checked_forget_revision')
      const hasForgottenAt = columnExists(db, 'watch_items', 'forgotten_at_ms')
      const rows = db.prepare(`
        SELECT
          w.id, w.source_grant_id, w.source_object_id, w.grant_generation,
          w.kind, w.title, w.user_context_anchor, w.entity_kind, w.entity_id,
          w.query_template, w.resolved_public_query, w.public_search_query,
          w.approval_status, w.status, w.last_checked_at_ms, w.last_fingerprint,
          w.public_snapshot_json, w.expires_at_ms, w.created_at_ms, w.updated_at_ms,
          w.last_evidence_at_ms,
          ${hasOrigin ? 'w.origin' : "'connector'"} AS origin,
          ${hasGuardRev ? 'w.guard_checked_forget_revision' : 'NULL'} AS guard_checked_forget_revision,
          ${hasForgottenAt ? 'w.forgotten_at_ms' : 'NULL'} AS forgotten_at_ms,
          g.connector_kind, g.account_id, g.label, g.enabled AS grant_enabled
        FROM watch_items w
        LEFT JOIN ambient_source_grants g ON g.id = w.source_grant_id
        ORDER BY w.created_at_ms ASC, w.id ASC
      `).all()
      for (const row of rows) {
        const id = String(row.id)
        const fallbackSource = String(row.source_object_id)
        const sourceObjectIds = sourceIdsByWatch.get(id) ?? (fallbackSource ? [fallbackSource] : [])
        watches.push({
          id,
          sourceGrantId: String(row.source_grant_id),
          connectorKind: typeof row.connector_kind === 'string' ? row.connector_kind : 'unknown',
          grantAccountId: typeof row.account_id === 'string' ? row.account_id : '',
          grantLabel: typeof row.label === 'string' ? row.label : '',
          grantEnabled: Number(row.grant_enabled ?? 0) === 1,
          grantGeneration: Number(row.grant_generation ?? 0),
          sourceObjectId: fallbackSource,
          sourceObjectIds,
          linkedWatchIds: linksByWatch.get(id) ?? [],
          origin: typeof row.origin === 'string' ? row.origin : 'connector',
          kind: String(row.kind),
          title: String(row.title),
          userContextAnchor: String(row.user_context_anchor),
          entityKind: String(row.entity_kind),
          entityId: String(row.entity_id),
          queryTemplate: String(row.query_template),
          resolvedPublicQuery: String(row.resolved_public_query),
          publicSearchQuery: typeof row.public_search_query === 'string' ? row.public_search_query : null,
          approvalStatus: String(row.approval_status),
          status: String(row.status),
          lastCheckedAtMs: typeof row.last_checked_at_ms === 'number' ? row.last_checked_at_ms : null,
          lastFingerprint: typeof row.last_fingerprint === 'string' ? row.last_fingerprint : null,
          publicSnapshotJson: typeof row.public_snapshot_json === 'string' ? row.public_snapshot_json : null,
          expiresAtMs: Number(row.expires_at_ms),
          createdAtMs: Number(row.created_at_ms),
          updatedAtMs: Number(row.updated_at_ms),
          lastEvidenceAtMs: Number(row.last_evidence_at_ms ?? row.updated_at_ms),
          guardCheckedForgetRevision: typeof row.guard_checked_forget_revision === 'number' ? row.guard_checked_forget_revision : null,
          forgottenAtMs: typeof row.forgotten_at_ms === 'number' ? row.forgotten_at_ms : null,
        })
      }
    }

    const candidates: EvaluationChatInterestCandidateRow[] = []
    if (tableExists(db, 'chat_interest_candidates')) {
      const hasGuardRev = columnExists(db, 'chat_interest_candidates', 'guard_checked_forget_revision')
      const candidateRows = db.prepare(`
        SELECT id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
          evidence_message_ids_json, episode_keys_json, first_evidence_at_ms, last_evidence_at_ms,
          expires_at_ms, status, updated_at_ms,
          ${hasGuardRev ? 'guard_checked_forget_revision' : '0'} AS guard_checked_forget_revision
        FROM chat_interest_candidates
        ORDER BY updated_at_ms ASC, id ASC
      `).all()
      for (const row of candidateRows) {
        candidates.push({
          id: String(row.id),
          topicKey: String(row.topic_key),
          title: String(row.title),
          anchor: String(row.anchor),
          entityKind: typeof row.entity_kind === 'string' ? row.entity_kind : null,
          entityId: typeof row.entity_id === 'string' ? row.entity_id : null,
          publicSearchQuery: typeof row.public_search_query === 'string' ? row.public_search_query : null,
          evidenceMessageIds: parseJsonStringArray(row.evidence_message_ids_json),
          episodeKeys: parseJsonStringArray(row.episode_keys_json),
          firstEvidenceAtMs: Number(row.first_evidence_at_ms),
          lastEvidenceAtMs: Number(row.last_evidence_at_ms),
          expiresAtMs: Number(row.expires_at_ms),
          guardCheckedForgetRevision: Number(row.guard_checked_forget_revision ?? 0),
          status: String(row.status),
          updatedAtMs: Number(row.updated_at_ms),
        })
      }
    }

    const watermarks: EvaluationChatDreamWatermarkRow[] = []
    if (tableExists(db, 'memory_review_watermarks')) {
      const hasRadarSeq = columnExists(db, 'memory_review_watermarks', 'radar_dreamed_through_seq')
      const hasRadarAt = columnExists(db, 'memory_review_watermarks', 'last_radar_dreamed_at_ms')
      const wmRows = db.prepare(`
        SELECT session_id, reviewed_through_seq, dreamed_through_seq, last_reviewed_at_ms, last_dreamed_at_ms,
          ${hasRadarSeq ? 'radar_dreamed_through_seq' : 'NULL'} AS radar_dreamed_through_seq,
          ${hasRadarAt ? 'last_radar_dreamed_at_ms' : 'NULL'} AS last_radar_dreamed_at_ms
        FROM memory_review_watermarks
        ORDER BY session_id ASC
      `).all()
      for (const row of wmRows) {
        watermarks.push({
          sessionId: String(row.session_id),
          reviewedThroughSeq: Number(row.reviewed_through_seq ?? 0),
          dreamedThroughSeq: Number(row.dreamed_through_seq ?? 0),
          radarDreamedThroughSeq: typeof row.radar_dreamed_through_seq === 'number' ? row.radar_dreamed_through_seq : null,
          lastReviewedAtMs: Number(row.last_reviewed_at_ms ?? 0),
          lastDreamedAtMs: Number(row.last_dreamed_at_ms ?? 0),
          lastRadarDreamedAtMs: typeof row.last_radar_dreamed_at_ms === 'number' ? row.last_radar_dreamed_at_ms : null,
        })
      }
    }

    const reviewJobs = { pending: 0, running: 0, completed: 0, skipped: 0, total: 0 }
    if (tableExists(db, 'memory_review_jobs')) {
      for (const row of db.prepare('SELECT status, count(*) AS cnt FROM memory_review_jobs GROUP BY status').all()) {
        const cnt = Number(row.cnt ?? 0)
        const status = String(row.status)
        if (status === 'pending') reviewJobs.pending = cnt
        else if (status === 'running') reviewJobs.running = cnt
        else if (status === 'completed') reviewJobs.completed = cnt
        else if (status === 'skipped') reviewJobs.skipped = cnt
        reviewJobs.total += cnt
      }
    }

    const ambientNotices: EvaluationChatDreamNoticeRow[] = []
    if (tableExists(db, 'ambient_notices')) {
      const hasSuppressedAt = columnExists(db, 'ambient_notices', 'suppressed_at_ms')
      const noticeRows = db.prepare(`
        SELECT n.message_id, n.watch_id, n.grant_generation, n.fingerprint,
          ${hasSuppressedAt ? 'n.suppressed_at_ms' : 'NULL'} AS suppressed_at_ms,
          m.text, m.created_at_ms
        FROM ambient_notices n
        LEFT JOIN messages m ON m.id = n.message_id
        ORDER BY n.rowid ASC
      `).all()
      for (const row of noticeRows) {
        ambientNotices.push({
          messageId: String(row.message_id),
          watchId: String(row.watch_id),
          grantGeneration: Number(row.grant_generation),
          fingerprint: String(row.fingerprint),
          text: typeof row.text === 'string' ? row.text : null,
          createdAtMs: typeof row.created_at_ms === 'number' ? row.created_at_ms : null,
          suppressedAtMs: typeof row.suppressed_at_ms === 'number' ? row.suppressed_at_ms : null,
        })
      }
    }

    const recallProbes: EvaluationRecallProbeResult[] = []
    const queries = (options?.recallQueries ?? []).map((q) => q.trim()).filter(Boolean)
    const primarySessionId = options?.primarySessionId ?? kvState.primary_session_id
    if (queries.length > 0 && primarySessionId) {
      const watermarkSeq = Number(
        db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?').get(primarySessionId)?.seq ?? 0,
      )
      const settled = maxSettledOrder(db)
      const boundary = { sessionId: primarySessionId, watermarkSeq, maxSettledOrder: settled }
      for (const query of queries) {
        const rows = recallContext(db, boundary, { query })
        const snippets = rows.map((row) =>
          [row.title, row.body, row.user_text, row.assistant_excerpt]
            .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
            .join(' '),
        ).filter(Boolean)
        recallProbes.push({
          query,
          hitCount: rows.length,
          snippets,
        })
      }
    }

    const memoryProvenanceByItemId = readEvaluationMemoryProvenance(db)

    return {
      nowMs,
      chatGrantPresent,
      chatGrantEnabled,
      chatGrantGeneration,
      watches,
      candidates,
      watermarks,
      reviewJobs,
      kvState,
      ambientNotices,
      recallProbes,
      memoryProvenanceByItemId,
    }
  })
}
