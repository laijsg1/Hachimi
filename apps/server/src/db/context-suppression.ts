import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { limitBytes, limitBytesHeadTail } from './context-text.ts'
import { chatDreamRadarVersion } from './migration-chat-dream-radar.ts'

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table))
}

function relationExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?").get(name))
}

function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  if (!tableExists(db, table)) return false
  return Boolean(db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column))
}

function canVerifyForgottenSources(db: DatabaseSync): {
  verifiable: boolean
  hasView: boolean
  hasSourcesTable: boolean
  hasSourceUserMsgCol: boolean
} {
  if (!tableExists(db, 'memory_items')) {
    return { verifiable: false, hasView: false, hasSourcesTable: false, hasSourceUserMsgCol: false }
  }
  let hasView = relationExists(db, 'forgotten_memory_sources')
  const hasSourcesTable = tableExists(db, 'memory_item_sources')
  if (hasView) {
    try {
      db.prepare('SELECT message_id FROM forgotten_memory_sources LIMIT 0')
    } catch {
      hasView = false
    }
  }
  return {
    verifiable: hasView || hasSourcesTable,
    hasView,
    hasSourcesTable,
    hasSourceUserMsgCol: columnExists(db, 'memory_items', 'source_user_message_id'),
  }
}

function suppressionSchemaAvailable(db: DatabaseSync): boolean {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= chatDreamRadarVersion
    || (tableExists(db, 'chat_radar_suppressions') && columnExists(db, 'ambient_notices', 'suppressed_at_ms'))
}

export function suppressedArchivedExchangeFilter(
  db: DatabaseSync,
  exchangeAlias = 'e',
  msgAlias?: string,
): string {
  if (!suppressionSchemaAvailable(db)) return ''
  const msgTurnClause = msgAlias
    ? `
  AND (
    ${msgAlias}.turn_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM ambient_notices n
      JOIN messages nm ON nm.id = n.message_id
      WHERE n.suppressed_at_ms IS NOT NULL AND nm.turn_id = ${msgAlias}.turn_id
    )
  )`
    : ''
  return `
  AND NOT EXISTS (
    SELECT 1 FROM chat_radar_suppressions s
    WHERE s.kind = 'forget'
      AND s.entity_key = 'exchange:' || ${exchangeAlias}.user_message_id
  )
  AND NOT EXISTS (
    SELECT 1 FROM ambient_notices n
    WHERE n.suppressed_at_ms IS NOT NULL
      AND n.message_id = ${exchangeAlias}.user_message_id
  )${msgTurnClause}`
}

export function suppressedMessageFilter(db: DatabaseSync, msgAlias = 'm'): string {
  if (!suppressionSchemaAvailable(db)) return ''
  return `
  AND NOT EXISTS (
    SELECT 1 FROM chat_radar_suppressions s
    WHERE s.kind = 'forget'
      AND s.entity_key = 'exchange:' || ${msgAlias}.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM ambient_notices n
    WHERE n.suppressed_at_ms IS NOT NULL
      AND n.message_id = ${msgAlias}.id
  )
  AND (
    ${msgAlias}.turn_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM turns t
      JOIN chat_radar_suppressions s
        ON s.kind = 'forget' AND s.entity_key = 'exchange:' || t.user_message_id
      WHERE t.id = ${msgAlias}.turn_id
    )
  )
  AND (
    ${msgAlias}.turn_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM ambient_notices n
      JOIN messages nm ON nm.id = n.message_id
      WHERE n.suppressed_at_ms IS NOT NULL AND nm.turn_id = ${msgAlias}.turn_id
    )
  )`
}

export function filterUnsuppressedMessageIds(db: DatabaseSync, messageIds: readonly string[]): Set<string> {
  const unique = [...new Set(messageIds.filter(Boolean))]
  if (unique.length === 0) return new Set()
  const filter = suppressedMessageFilter(db, 'm')
  if (!filter) return new Set(unique)
  const rows = db.prepare(`
    SELECT m.id
    FROM messages m
    WHERE m.id IN (SELECT value FROM json_each(?))
    ${filter}
  `).all(JSON.stringify(unique)) as Array<{ id: string }>
  return new Set(rows.map((r) => String(r.id)))
}

export function recordExchangeForgetSuppression(db: DatabaseSync, userMessageId: string, now: number): void {
  if (!suppressionSchemaAvailable(db) || !userMessageId) return
  const key = `exchange:${userMessageId}`
  db.prepare(`
    INSERT INTO chat_radar_suppressions (id, kind, fingerprint, entity_key, title_hint, created_at_ms)
    VALUES (?, 'forget', ?, ?, '', ?)
    ON CONFLICT(kind, fingerprint) DO UPDATE SET
      entity_key = excluded.entity_key,
      created_at_ms = excluded.created_at_ms
  `).run(randomUUID(), key, key, now)
}

export function invalidateCheckpointsForSuppressedExchanges(db: DatabaseSync, userMessageIds: Iterable<string>): void {
  const ids = [...new Set([...userMessageIds].filter(Boolean))]
  if (ids.length === 0) return
  if (!tableExists(db, 'archived_exchanges') || !tableExists(db, 'context_checkpoints')) return
  const affected = db.prepare(`
    SELECT DISTINCT session_id
    FROM archived_exchanges
    WHERE user_message_id IN (SELECT value FROM json_each(?))
      AND folded_in_checkpoint = 1
  `).all(JSON.stringify(ids)) as Array<{ session_id: string }>
  if (affected.length === 0) return
  const filter = suppressedArchivedExchangeFilter(db, 'e')
  const deleteCheckpoint = db.prepare('DELETE FROM context_checkpoints WHERE session_id = ?')
  const resetUnfolded = db.prepare(`
    UPDATE archived_exchanges
    SET folded_in_checkpoint = 0
    WHERE session_id = ?
      AND folded_in_checkpoint = 1
      AND user_message_id IN (
        SELECT e.user_message_id
        FROM archived_exchanges e
        WHERE e.session_id = ? AND e.folded_in_checkpoint = 1 ${filter}
      )
  `)
  for (const row of affected) {
    const sessionId = String(row.session_id)
    deleteCheckpoint.run(sessionId)
    resetUnfolded.run(sessionId, sessionId)
  }
}

export function deleteRecallExchangeFts(db: DatabaseSync, userMessageIds: Iterable<string>): void {
  if (!tableExists(db, 'recall_fts')) return
  const stmt = db.prepare("DELETE FROM recall_fts WHERE doc_kind = 'exchange' AND doc_id = ?")
  for (const id of userMessageIds) {
    if (id) stmt.run(id)
  }
}

/**
 * Returns a SQL boolean expression that evaluates to true when `messageIdExpr`
 * has any forget or suppression record (partial or whole), or fail-closed `'1 = 1'`
 * when the underlying forget-provenance tables cannot be verified.
 */
export function isMessageForgottenOrSuppressedSql(db: DatabaseSync, messageIdExpr: string): string {
  const schema = canVerifyForgottenSources(db)
  if (!schema.verifiable) return '1 = 1'

  const clauses: string[] = []
  if (schema.hasView) {
    clauses.push(`EXISTS (SELECT 1 FROM forgotten_memory_sources fms WHERE fms.message_id = ${messageIdExpr})`)
  } else if (schema.hasSourcesTable) {
    clauses.push(`EXISTS (
      SELECT 1 FROM memory_item_sources mis
      JOIN memory_items mi ON mi.id = mis.item_id
      WHERE mis.message_id = ${messageIdExpr} AND mi.status = 'forgotten'
    )`)
  }
  if (schema.hasSourceUserMsgCol) {
    clauses.push(`EXISTS (
      SELECT 1 FROM memory_items mi
      WHERE mi.source_user_message_id = ${messageIdExpr} AND mi.status = 'forgotten'
    )`)
  }
  if (tableExists(db, 'chat_radar_suppressions')) {
    clauses.push(`EXISTS (
      SELECT 1 FROM chat_radar_suppressions s
      WHERE s.kind = 'forget' AND s.entity_key = 'exchange:' || ${messageIdExpr}
    )`)
  }
  if (tableExists(db, 'ambient_notices') && columnExists(db, 'ambient_notices', 'suppressed_at_ms')) {
    const hasForgottenWatch = columnExists(db, 'watch_items', 'forgotten_at_ms')
    clauses.push(
      hasForgottenWatch
        ? `EXISTS (
      SELECT 1 FROM ambient_notices n
      LEFT JOIN watch_items w ON w.id = n.watch_id
      WHERE n.message_id = ${messageIdExpr}
        AND (n.suppressed_at_ms IS NOT NULL OR w.forgotten_at_ms IS NOT NULL)
    )`
        : `EXISTS (
      SELECT 1 FROM ambient_notices n
      WHERE n.suppressed_at_ms IS NOT NULL AND n.message_id = ${messageIdExpr}
    )`,
    )
  }
  return `(${clauses.join('\n    OR ')})`
}

/**
 * Returns an `AND ...` SQL filter excluding any row whose `messageIdExpr`
 * has a forget or suppression record, or `'AND 1 = 0'` fail-closed if unverifiable.
 */
export function forgottenSourceExclusionSql(db: DatabaseSync, messageIdExpr: string): string {
  const predicate = isMessageForgottenOrSuppressedSql(db, messageIdExpr)
  if (predicate === '1 = 1') return 'AND 1 = 0'
  return `\n  AND NOT (${predicate})`
}

/**
 * Returns a SQL boolean expression that evaluates to true when `rootMessageIdExpr`
 * has any `consumed` steer appended human message that is forgotten or suppressed.
 */
export function contaminatedSteerRootSql(db: DatabaseSync, rootMessageIdExpr: string): string {
  const forgotten = isMessageForgottenOrSuppressedSql(db, 'sq.source_message_id')
  if (forgotten === '1 = 1') return '1 = 1'
  if (!tableExists(db, 'steer_queue') || !columnExists(db, 'steer_queue', 'source_message_id') || !tableExists(db, 'turns')) {
    return '0 = 1'
  }
  return `EXISTS (
    SELECT 1
    FROM steer_queue sq
    JOIN turns st ON (st.id = sq.successor_turn_id OR (sq.successor_turn_id IS NULL AND st.id = sq.target_turn_id))
    WHERE st.user_message_id = ${rootMessageIdExpr}
      AND sq.status = 'consumed'
      AND sq.source_message_id IS NOT NULL
      AND (${forgotten})
  )`
}

/**
 * Returns a SQL boolean expression that evaluates to true when `rootMessageIdExpr`
 * belongs to a router batch where any member (or its consumed steer) is forgotten or suppressed.
 */
export function batchHasForgottenOrSuppressedMemberSql(db: DatabaseSync, rootMessageIdExpr: string): string {
  const memberForgotten = isMessageForgottenOrSuppressedSql(db, 'b_other.message_id')
  if (memberForgotten === '1 = 1') return '1 = 1'
  if (!tableExists(db, 'router_batch_members')) return '0 = 1'
  const memberSteerContaminated = contaminatedSteerRootSql(db, 'b_other.message_id')
  return `EXISTS (
    SELECT 1
    FROM router_batch_members b_self
    JOIN router_batch_members b_other ON b_other.leader_id = b_self.leader_id
    WHERE b_self.message_id = ${rootMessageIdExpr}
      AND (
        (${memberForgotten})
        OR (${memberSteerContaminated})
      )
  )`
}

/**
 * Returns an `AND ...` SQL filter for assistant messages (`messages <msgAlias>`),
 * excluding replies tied to any forgotten/suppressed source, consumed steer, or
 * shared router batch member — including via `turns.user_message_id` when
 * `router_batches.reply_id` has been reset after desktop takeover recovery.
 */
export function suppressedSharedBatchReplyFilter(db: DatabaseSync, msgAlias = 'a'): string {
  if (!canVerifyForgottenSources(db).verifiable) return 'AND 1 = 0'
  const clauses: string[] = [isMessageForgottenOrSuppressedSql(db, `${msgAlias}.id`)]
  const turnChecks: string[] = []
  if (tableExists(db, 'turns')) {
    const turnPredicates = [
      isMessageForgottenOrSuppressedSql(db, 't.user_message_id'),
      contaminatedSteerRootSql(db, 't.user_message_id'),
      batchHasForgottenOrSuppressedMemberSql(db, 't.user_message_id'),
    ]
    turnChecks.push(`EXISTS (
      SELECT 1 FROM turns t
      WHERE t.id = ${msgAlias}.turn_id
        AND (${turnPredicates.join('\n          OR ')})
    )`)
  }
  if (suppressionSchemaAvailable(db) && tableExists(db, 'ambient_notices') && columnExists(db, 'ambient_notices', 'suppressed_at_ms')) {
    turnChecks.push(`EXISTS (
      SELECT 1 FROM ambient_notices n
      JOIN messages nm ON nm.id = n.message_id
      WHERE n.suppressed_at_ms IS NOT NULL AND nm.turn_id = ${msgAlias}.turn_id
    )`)
  }
  if (tableExists(db, 'router_batch_members')) {
    turnChecks.push(`EXISTS (
      SELECT 1 FROM router_batch_members b
      WHERE b.leader_id = ${msgAlias}.turn_id
        AND (
          (${isMessageForgottenOrSuppressedSql(db, 'b.message_id')})
          OR (${contaminatedSteerRootSql(db, 'b.message_id')})
        )
    )`)
  }
  if (turnChecks.length > 0) {
    clauses.push(`(${msgAlias}.turn_id IS NOT NULL AND (\n      ${turnChecks.join('\n      OR ')}\n    ))`)
  }
  if (tableExists(db, 'router_batches') && tableExists(db, 'router_batch_members')) {
    clauses.push(`EXISTS (
      SELECT 1 FROM router_batches rb
      JOIN router_batch_members b ON b.leader_id = rb.leader_id
      WHERE rb.reply_id = ${msgAlias}.id
        AND (
          (${isMessageForgottenOrSuppressedSql(db, 'b.message_id')})
          OR (${contaminatedSteerRootSql(db, 'b.message_id')})
        )
    )`)
  }
  return `\n  AND NOT (${clauses.join('\n    OR ')})`
}

/**
 * Checks whether an assistant message must be suppressed because of self-forget,
 * consumed steer contamination, or any forgotten/suppressed router batch member
 * (including via `turns.user_message_id` after `reply_id` reset).
 */
export function isSharedBatchAssistantSuppressed(db: DatabaseSync, assistantMessageId: string): boolean {
  if (!assistantMessageId || !tableExists(db, 'messages')) return true
  const filter = suppressedSharedBatchReplyFilter(db, 'a')
  if (filter === 'AND 1 = 0') return true
  const row = db.prepare(`
    SELECT 1
    FROM messages a
    WHERE a.id = ?
      ${filter}
    LIMIT 1
  `).get(assistantMessageId)
  return !row
}

/**
 * Returns the set of ALL message IDs in `sessionId` that have any forget or
 * suppression record (partial or whole), fail-closed when tables are missing.
 */
export function anyForgottenSessionMessageIds(db: DatabaseSync, sessionId: string): Set<string> {
  if (!sessionId || !tableExists(db, 'messages')) return new Set()
  const predicate = isMessageForgottenOrSuppressedSql(db, 'm.id')
  const rows = db.prepare(`
    SELECT m.id
    FROM messages m
    WHERE m.session_id = ?
      AND (${predicate})
  `).all(sessionId) as Array<{ id: string }>
  return new Set(rows.map((row) => String(row.id)))
}

/**
 * Composite `AND ...` SQL filter for `archived_exchanges` rows whose root message
 * or consumed steer is forgotten/suppressed (fail-closed `'AND 1 = 0'`).
 */
export function archivedExchangeExclusionSql(
  db: DatabaseSync,
  exchangeAlias = 'e',
  msgAlias?: string,
): string {
  if (!canVerifyForgottenSources(db).verifiable) return 'AND 1 = 0'
  const rootExpr = `${exchangeAlias}.user_message_id`
  return `${suppressedArchivedExchangeFilter(db, exchangeAlias, msgAlias)}${forgottenSourceExclusionSql(db, rootExpr)}
  AND NOT (${contaminatedSteerRootSql(db, rootExpr)})`
}

/**
 * Returns a SQL boolean expression that evaluates to true when a `worker_handoffs`
 * row is contaminated by a forgotten/suppressed origin, consumed steer, or batch sibling.
 */
export function contaminatedWorkerHandoffSql(
  db: DatabaseSync,
  originUserMessageIdExpr = 'h.origin_user_message_id',
  workerTurnIdExpr?: string,
): string {
  if (!canVerifyForgottenSources(db).verifiable) return '1 = 1'
  const clauses = [
    isMessageForgottenOrSuppressedSql(db, originUserMessageIdExpr),
    contaminatedSteerRootSql(db, originUserMessageIdExpr),
    batchHasForgottenOrSuppressedMemberSql(db, originUserMessageIdExpr),
  ]
  if (workerTurnIdExpr) {
    if (tableExists(db, 'turns')) {
      clauses.push(`EXISTS (
        SELECT 1 FROM turns wt
        WHERE wt.id = ${workerTurnIdExpr}
          AND (
            (${isMessageForgottenOrSuppressedSql(db, 'wt.user_message_id')})
            OR (${contaminatedSteerRootSql(db, 'wt.user_message_id')})
            OR (${batchHasForgottenOrSuppressedMemberSql(db, 'wt.user_message_id')})
          )
      )`)
    }
    if (tableExists(db, 'archived_exchanges')) {
      clauses.push(`EXISTS (
        SELECT 1 FROM archived_exchanges ae
        WHERE ae.worker_turn_id = ${workerTurnIdExpr}
          AND (
            (${isMessageForgottenOrSuppressedSql(db, 'ae.user_message_id')})
            OR (${contaminatedSteerRootSql(db, 'ae.user_message_id')})
            OR (${batchHasForgottenOrSuppressedMemberSql(db, 'ae.user_message_id')})
          )
      )`)
    }
  }
  return `(${clauses.join('\n    OR ')})`
}

/**
 * Composite `AND ...` SQL filter excluding any contaminated `worker_handoffs` row.
 */
export function workerHandoffExclusionSql(
  db: DatabaseSync,
  originUserMessageIdExpr = 'h.origin_user_message_id',
  workerTurnIdExpr = 'h.worker_turn_id',
): string {
  const predicate = contaminatedWorkerHandoffSql(db, originUserMessageIdExpr, workerTurnIdExpr)
  if (predicate === '1 = 1') return 'AND 1 = 0'
  return `\n  AND NOT (${predicate})`
}

export type ArchivedExchangeContamination = 'clean' | 'strip_batch' | 'exclude'

/**
 * Classifies an `archived_exchanges` row for W1 cold recall:
 * - `'exclude'`: root message or consumed steer is forgotten/suppressed (or unverifiable).
 * - `'strip_batch'`: root is clean, but a batch sibling is contaminated (must strip
 *   `assistant_excerpt`, `report_names`, `attachment_summary`, `worker_turn_id` and
 *   re-verify visible text before `LIMIT`).
 * - `'clean'`: safe to return in full.
 */
export function classifyArchivedExchangeContamination(
  db: DatabaseSync,
  userMessageId: string,
): ArchivedExchangeContamination {
  if (!userMessageId || !canVerifyForgottenSources(db).verifiable || !tableExists(db, 'archived_exchanges')) {
    return 'exclude'
  }
  const hasMessages = tableExists(db, 'messages')
  const exclusion = archivedExchangeExclusionSql(db, 'e', hasMessages ? 'm' : undefined)
  if (exclusion === 'AND 1 = 0') return 'exclude'
  const row = db.prepare(`
    SELECT (${batchHasForgottenOrSuppressedMemberSql(db, 'e.user_message_id')}) AS batch_contaminated
    FROM archived_exchanges e
    ${hasMessages ? 'LEFT JOIN messages m ON m.id = e.user_message_id' : ''}
    WHERE e.user_message_id = ?
      ${exclusion}
    LIMIT 1
  `).get(userMessageId) as { batch_contaminated?: number } | undefined
  if (!row) return 'exclude'
  return Number(row.batch_contaminated) === 1 ? 'strip_batch' : 'clean'
}

/**
 * Checks whether a `worker_handoffs` row must be completely excluded due to
 * forgotten/suppressed origin, consumed steer, or batch sibling contamination.
 */
export function isWorkerHandoffContaminated(db: DatabaseSync, workerTurnId: string): boolean {
  if (!workerTurnId || !canVerifyForgottenSources(db).verifiable || !tableExists(db, 'worker_handoffs')) {
    return true
  }
  const exclusion = workerHandoffExclusionSql(db, 'h.origin_user_message_id', 'h.worker_turn_id')
  if (exclusion === 'AND 1 = 0') return true
  const hasMessages = tableExists(db, 'messages')
  const hasNotices = suppressionSchemaAvailable(db) && tableExists(db, 'ambient_notices') && columnExists(db, 'ambient_notices', 'suppressed_at_ms')
  const turnNoticeClause = hasMessages && hasNotices
    ? `AND (
      m.turn_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM ambient_notices n
        JOIN messages nm ON nm.id = n.message_id
        WHERE n.suppressed_at_ms IS NOT NULL AND nm.turn_id = m.turn_id
      )
    )`
    : ''
  const row = db.prepare(`
    SELECT 1
    FROM worker_handoffs h
    ${hasMessages ? 'LEFT JOIN messages m ON m.id = h.origin_user_message_id' : ''}
    WHERE h.worker_turn_id = ?
      ${exclusion}
      ${turnNoticeClause}
    LIMIT 1
  `).get(workerTurnId)
  return !row
}

/**
 * Returns an `AND NOT EXISTS (...)` SQL filter excluding messages linked to a suppressed
 * `ambient_notices` row (`suppressed_at_ms IS NOT NULL`) or forgotten watch (`forgotten_at_ms IS NOT NULL`).
 */
export function suppressedAmbientNoticeFilter(alias?: string): string
export function suppressedAmbientNoticeFilter(db: DatabaseSync, msgAlias?: string): string
export function suppressedAmbientNoticeFilter(dbOrAlias: DatabaseSync | string = 'm', msgAlias = 'm'): string {
  if (typeof dbOrAlias === 'string') {
    const alias = dbOrAlias || 'm'
    return `
  AND NOT EXISTS (
    SELECT 1 FROM ambient_notices n
    LEFT JOIN watch_items w ON w.id = n.watch_id
    WHERE n.message_id = ${alias}.id
      AND (n.suppressed_at_ms IS NOT NULL OR w.forgotten_at_ms IS NOT NULL)
  )`
  }
  if (!suppressionSchemaAvailable(dbOrAlias)) return ''
  return `
  AND NOT EXISTS (
    SELECT 1 FROM ambient_notices n
    LEFT JOIN watch_items w ON w.id = n.watch_id
    WHERE n.message_id = ${msgAlias}.id
      AND (n.suppressed_at_ms IS NOT NULL OR w.forgotten_at_ms IS NOT NULL)
  )`
}

/** Checks whether `messageId` is linked to a suppressed or forgotten watch notice. */
export function isSuppressedAmbientNoticeId(db: DatabaseSync, messageId: string): boolean {
  if (!messageId || !suppressionSchemaAvailable(db)) return false
  return Boolean(db.prepare(`
    SELECT 1 FROM ambient_notices n
    LEFT JOIN watch_items w ON w.id = n.watch_id
    WHERE n.message_id = ?
      AND (n.suppressed_at_ms IS NOT NULL OR w.forgotten_at_ms IS NOT NULL)
    LIMIT 1
  `).get(messageId))
}

/**
 * Checks whether a message is forgotten or suppressed across all provenance paths
 * (partial/whole forget, suppressed watch notice, consumed steer, shared router batch),
 * while allowing ordinary unsettled non-forgotten messages (`false`).
 */
export function isMessageForgottenOrSuppressed(db: DatabaseSync, messageId: string): boolean {
  if (!messageId || !tableExists(db, 'messages')) return true
  if (isSuppressedAmbientNoticeId(db, messageId)) return true
  const row = db.prepare('SELECT id, role FROM messages WHERE id = ?').get(messageId) as { id?: string; role?: string } | undefined
  if (!row) return false
  if (!tableExists(db, 'memory_items')) return false
  if (!canVerifyForgottenSources(db).verifiable) return true
  if (row.role === 'assistant') {
    return isSharedBatchAssistantSuppressed(db, messageId)
  }
  const forgotten = isMessageForgottenOrSuppressedSql(db, 'm.id')
  const steer = contaminatedSteerRootSql(db, 'm.id')
  if (forgotten === '1 = 1' || steer === '1 = 1') return true
  const hit = db.prepare(`
    SELECT 1 FROM messages m
    WHERE m.id = ?
      AND ((${forgotten}) OR (${steer}))
    LIMIT 1
  `).get(messageId)
  return Boolean(hit)
}

/**
 * Checks whether `replyMessageId`'s reply detail (shared router batch, archived exchange,
 * or worker handoff) became contaminated after initial admission even if `replyMessageId`
 * itself was not directly forgotten.
 */
export function isReplyDetailContaminated(db: DatabaseSync, sessionId: string, replyMessageId: string): boolean {
  if (!sessionId || !replyMessageId || !tableExists(db, 'messages')) return true
  if (isMessageForgottenOrSuppressed(db, replyMessageId)) return true
  const target = db.prepare('SELECT id, role, turn_id FROM messages WHERE id = ? AND session_id = ?')
    .get(replyMessageId, sessionId) as { id?: string; role?: string; turn_id?: string | null } | undefined
  if (!target) return false
  if (!tableExists(db, 'memory_items')) return false
  if (!canVerifyForgottenSources(db).verifiable) return true

  let rootId = replyMessageId
  if (target.role !== 'user' && typeof target.turn_id === 'string' && tableExists(db, 'turns')) {
    const turnRow = db.prepare('SELECT user_message_id FROM turns WHERE id = ? AND session_id = ?')
      .get(target.turn_id, sessionId) as { user_message_id?: string } | undefined
    if (typeof turnRow?.user_message_id === 'string' && turnRow.user_message_id) {
      rootId = turnRow.user_message_id
    }
  }
  if (rootId !== replyMessageId && isMessageForgottenOrSuppressed(db, rootId)) return true

  const steerPred = contaminatedSteerRootSql(db, '?')
  const batchPred = batchHasForgottenOrSuppressedMemberSql(db, '?')
  if (steerPred === '1 = 1' || batchPred === '1 = 1') return true
  const rootCheck = db.prepare(`SELECT (${steerPred}) AS steer, (${batchPred}) AS batch`)
    .get(rootId, rootId) as { steer?: number; batch?: number } | undefined
  if (Number(rootCheck?.steer) === 1 || Number(rootCheck?.batch) === 1) return true

  if (tableExists(db, 'archived_exchanges')) {
    const exchange = db.prepare('SELECT user_message_id, worker_turn_id FROM archived_exchanges WHERE session_id = ? AND user_message_id = ? LIMIT 1')
      .get(sessionId, rootId) as { user_message_id?: string; worker_turn_id?: string | null } | undefined
    if (exchange) {
      const excl = archivedExchangeExclusionSql(db, 'e')
      if (excl === 'AND 1 = 0') return true
      const cleanExchange = db.prepare(`SELECT 1 FROM archived_exchanges e WHERE e.session_id = ? AND e.user_message_id = ? ${excl} LIMIT 1`)
        .get(sessionId, rootId)
      if (!cleanExchange) return true
      if (typeof exchange.worker_turn_id === 'string' && tableExists(db, 'worker_handoffs')) {
        const hasHandoff = db.prepare('SELECT 1 FROM worker_handoffs WHERE session_id = ? AND worker_turn_id = ? LIMIT 1')
          .get(sessionId, exchange.worker_turn_id)
        if (hasHandoff && isWorkerHandoffContaminated(db, exchange.worker_turn_id)) return true
      }
    }
  }

  if (tableExists(db, 'worker_handoffs')) {
    const handoffContam = contaminatedWorkerHandoffSql(db, 'h.origin_user_message_id', 'h.worker_turn_id')
    if (handoffContam === '1 = 1') return true
    const badHandoff = db.prepare(`
      SELECT 1 FROM worker_handoffs h
      WHERE h.session_id = ?
        AND (h.origin_user_message_id = ? OR h.worker_turn_id = ?)
        AND (${handoffContam})
      LIMIT 1
    `).get(sessionId, rootId, typeof target.turn_id === 'string' ? target.turn_id : '')
    if (badHandoff) return true
  }

  return false
}

function entryRefId(entry: unknown): string {
  if (!entry || typeof entry !== 'object') return ''
  const rec = entry as Record<string, unknown>
  if (typeof rec.id === 'string') return rec.id
  if (typeof rec.messageId === 'string') return rec.messageId
  return ''
}

function entryReplyToId(entry: unknown): string {
  if (!entry || typeof entry !== 'object') return ''
  const replyTo = (entry as Record<string, unknown>).replyTo
  return entryRefId(replyTo)
}

/** Revalidates persisted `task_threads.inherited_context` JSON, filtering forgotten/suppressed items. */
export function sanitizeInheritedContext(db: DatabaseSync, raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string' || !raw) return undefined
  let parsed: Record<string, unknown>
  try {
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return raw
    parsed = value as Record<string, unknown>
  } catch {
    return raw
  }

  let dirty = false
  const keepItem = (item: unknown): boolean => {
    const id = entryRefId(item)
    if (id && isMessageForgottenOrSuppressed(db, id)) return false
    const replyId = entryReplyToId(item)
    if (replyId && isMessageForgottenOrSuppressed(db, replyId)) return false
    return true
  }

  for (const key of ['selected', 'history'] as const) {
    const list = parsed[key]
    if (!Array.isArray(list)) continue
    const filtered = list.filter(keepItem)
    if (filtered.length !== list.length) {
      parsed[key] = filtered
      dirty = true
    }
  }

  return dirty ? JSON.stringify(parsed) : raw
}

function buildNoticeSnippets(text: string): Set<string> {
  const snippets = new Set<string>()
  const add = (value: string) => {
    const trimmed = value.trim()
    if (trimmed) snippets.add(trimmed)
  }
  const stripped = text.replace(/^关注雷达\s*·\s*/u, '').trim()
  for (const base of [text, stripped]) {
    add(base)
    add(limitBytes(base, 640))
    add(limitBytes(base, 384))
    add(limitBytesHeadTail(base, 640))
  }
  return snippets
}

function historyEntryMatchesSnippets(entry: unknown, snippets: ReadonlySet<string>): boolean {
  if (!entry || typeof entry !== 'object' || snippets.size === 0) return false
  const text = (entry as Record<string, unknown>).text
  if (typeof text !== 'string' || !text.trim()) return false
  const normalized = text.trim()
  for (const snippet of snippets) {
    if (normalized === snippet || (snippet.length >= 16 && normalized.includes(snippet))) {
      return true
    }
  }
  return false
}

/**
 * Sequence-preserving physical erasure of forgotten/suppressed ambient watch notices:
 * blanks `messages.text` without deleting rows or shifting `seq`, clears `archived_exchanges`
 * & `recall_fts`, skips pending `delivery_outbox`, deletes contaminated `context_checkpoints`
 * (`watermark_seq >= minNoticeSeq`), and deterministically scrubs `turn_inputs.context` and
 * `task_threads.inherited_context` by `(session_id, seq)` and message IDs.
 */
export function scrubForgottenNoticeDerivedData(db: DatabaseSync, noticeMessageIds: readonly string[]): void {
  const ids = [...new Set(noticeMessageIds.filter(Boolean))]
  if (ids.length === 0 || !tableExists(db, 'messages')) return
  const idsJson = JSON.stringify(ids)
  const idSet = new Set(ids)

  const noticeRows = db.prepare(`
    SELECT id, session_id, seq, text
    FROM messages
    WHERE id IN (SELECT value FROM json_each(?))
      AND role = 'assistant'
      AND turn_id IS NULL
  `).all(idsJson) as Array<{ id: string; session_id: string; seq: number; text: string }>

  const affectedSessions = new Map<string, { minSeq: number; snippets: Set<string> }>()
  for (const row of noticeRows) {
    const sessionId = String(row.session_id)
    const seq = Number(row.seq)
    const entry = affectedSessions.get(sessionId) ?? { minSeq: seq, snippets: new Set<string>() }
    entry.minSeq = Math.min(entry.minSeq, seq)
    for (const snippet of buildNoticeSnippets(String(row.text ?? ''))) {
      entry.snippets.add(snippet)
    }
    affectedSessions.set(sessionId, entry)
  }

  db.prepare(`
    UPDATE messages
    SET text = ''
    WHERE id IN (SELECT value FROM json_each(?))
      AND role = 'assistant'
      AND turn_id IS NULL
  `).run(idsJson)

  if (tableExists(db, 'archived_exchanges')) {
    db.prepare(`
      UPDATE archived_exchanges
      SET user_excerpt = '', assistant_excerpt = '', attachment_summary = ''
      WHERE user_message_id IN (SELECT value FROM json_each(?))
    `).run(idsJson)
  }
  invalidateCheckpointsForSuppressedExchanges(db, ids)
  deleteRecallExchangeFts(db, ids)

  if (tableExists(db, 'context_checkpoints')) {
    const delCheckpoint = db.prepare('DELETE FROM context_checkpoints WHERE session_id = ? AND watermark_seq >= ?')
    const filter = suppressedArchivedExchangeFilter(db, 'e')
    const resetUnfolded = tableExists(db, 'archived_exchanges')
      ? db.prepare(`
        UPDATE archived_exchanges
        SET folded_in_checkpoint = 0
        WHERE session_id = ?
          AND folded_in_checkpoint = 1
          AND user_message_id IN (
            SELECT e.user_message_id
            FROM archived_exchanges e
            WHERE e.session_id = ? AND e.folded_in_checkpoint = 1 ${filter}
          )
      `)
      : undefined
    for (const [sessionId, info] of affectedSessions) {
      const removed = delCheckpoint.run(sessionId, info.minSeq)
      if (Number(removed.changes ?? 0) > 0 && resetUnfolded) {
        resetUnfolded.run(sessionId, sessionId)
      }
    }
  }

  if (tableExists(db, 'delivery_outbox')) {
    db.prepare(`
      UPDATE delivery_outbox
      SET status = 'skipped'
      WHERE kind = 'ambient'
        AND dedupe_key IN (SELECT value FROM json_each(?))
        AND status = 'pending'
    `).run(idsJson)
  }

  if (tableExists(db, 'turn_inputs') && tableExists(db, 'turns')) {
    const sessionConditions: string[] = []
    const sessionParams: Array<string | number> = []
    for (const [sessionId, info] of affectedSessions) {
      sessionConditions.push('(t.session_id = ? AND t.input_watermark_seq >= ?)')
      sessionParams.push(sessionId, info.minSeq)
    }
    const turnRows = db.prepare(`
      SELECT i.turn_id, t.session_id, t.input_watermark_seq, i.context
      FROM turn_inputs i
      JOIN turns t ON t.id = i.turn_id
      WHERE json_valid(i.context)
        AND (
          json_extract(i.context, '$.replyTo.id') IN (SELECT value FROM json_each(?))
          OR json_extract(i.context, '$.replyTo.messageId') IN (SELECT value FROM json_each(?))
          ${sessionConditions.length > 0 ? `OR ${sessionConditions.join(' OR ')}` : ''}
        )
    `).all(idsJson, idsJson, ...sessionParams) as Array<{
      turn_id: string
      session_id: string
      input_watermark_seq: number
      context: string
    }>

    const updateTurnInput = db.prepare('UPDATE turn_inputs SET context = ? WHERE turn_id = ?')
    for (const row of turnRows) {
      let parsed: Record<string, unknown>
      try {
        const value: unknown = JSON.parse(row.context)
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue
        parsed = value as Record<string, unknown>
      } catch {
        continue
      }

      let dirty = false
      const replyId = entryRefId(parsed.replyTo)
      if (replyId && idSet.has(replyId)) {
        delete parsed.replyTo
        dirty = true
      }

      const sessionInfo = affectedSessions.get(String(row.session_id))
      const turnWatermark = Number(row.input_watermark_seq)
      if (sessionInfo && turnWatermark >= sessionInfo.minSeq) {
        if (typeof parsed.checkpoint === 'string' && parsed.checkpoint !== '') {
          parsed.checkpoint = ''
          dirty = true
        } else if (parsed.checkpoint && typeof parsed.checkpoint === 'object') {
          const cp = parsed.checkpoint as Record<string, unknown>
          const cpSeq = typeof cp.throughSeq === 'number'
            ? cp.throughSeq
            : typeof cp.watermarkSeq === 'number' ? cp.watermarkSeq : Infinity
          if (sessionInfo.minSeq <= cpSeq) {
            delete parsed.checkpoint
            dirty = true
          }
        }
      }

      if (Array.isArray(parsed.history)) {
        const filtered = parsed.history.filter((entry) => {
          const entryId = entryRefId(entry)
          if (entryId && idSet.has(entryId)) return false
          const entryReplyId = entryReplyToId(entry)
          if (entryReplyId && idSet.has(entryReplyId)) return false
          if (sessionInfo && turnWatermark >= sessionInfo.minSeq && historyEntryMatchesSnippets(entry, sessionInfo.snippets)) {
            return false
          }
          return true
        })
        if (filtered.length !== parsed.history.length) {
          parsed.history = filtered
          dirty = true
        }
      }

      if (dirty) {
        updateTurnInput.run(JSON.stringify(parsed), row.turn_id)
      }
    }
  }

  if (tableExists(db, 'task_threads') && affectedSessions.size > 0) {
    const selectThreads = db.prepare(`
      SELECT session_id, inherited_context
      FROM task_threads
      WHERE primary_session_id = ? AND inherited_context IS NOT NULL
    `)
    const updateThread = db.prepare('UPDATE task_threads SET inherited_context = ? WHERE session_id = ?')
    for (const [primarySessionId, sessionInfo] of affectedSessions) {
      const threads = selectThreads.all(primarySessionId) as Array<{ session_id: string; inherited_context: string }>
      for (const thread of threads) {
        let parsed: Record<string, unknown>
        try {
          const value: unknown = JSON.parse(thread.inherited_context)
          if (!value || typeof value !== 'object' || Array.isArray(value)) continue
          parsed = value as Record<string, unknown>
        } catch {
          continue
        }

        let dirty = false
        for (const key of ['selected', 'history'] as const) {
          const list = parsed[key]
          if (!Array.isArray(list)) continue
          const filtered = list.filter((item) => {
            const itemId = entryRefId(item)
            if (itemId && idSet.has(itemId)) return false
            const replyId = entryReplyToId(item)
            if (replyId && idSet.has(replyId)) return false
            return true
          })
          if (filtered.length !== list.length) {
            parsed[key] = filtered
            dirty = true
          }
        }
        if (parsed.checkpoint !== undefined) {
          const cp = parsed.checkpoint
          const cpSeq = cp && typeof cp === 'object'
            ? (typeof (cp as Record<string, unknown>).throughSeq === 'number'
              ? Number((cp as Record<string, unknown>).throughSeq)
              : typeof (cp as Record<string, unknown>).watermarkSeq === 'number'
                ? Number((cp as Record<string, unknown>).watermarkSeq)
                : Infinity)
            : (typeof parsed.watermark === 'number' ? parsed.watermark : Infinity)
          if (sessionInfo.minSeq <= cpSeq) {
            delete parsed.checkpoint
            dirty = true
          }
        }
        if (dirty) {
          updateThread.run(JSON.stringify(parsed), thread.session_id)
        }
      }
    }
  }
}
