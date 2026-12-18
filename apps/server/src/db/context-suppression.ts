import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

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
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 43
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
    clauses.push(`EXISTS (
      SELECT 1 FROM ambient_notices n
      WHERE n.suppressed_at_ms IS NOT NULL AND n.message_id = ${messageIdExpr}
    )`)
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
