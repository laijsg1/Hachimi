import type { DatabaseSync } from 'node:sqlite'
import {
  archivedExchangeExclusionSql,
  batchHasForgottenOrSuppressedMemberSql,
  forgottenSourceExclusionSql,
  isWorkerHandoffContaminated,
  workerHandoffExclusionSql,
} from './context-suppression.ts'
import { readState } from './runtime-state.ts'

export type RecallBoundary = {
  sessionId: string
  watermarkSeq: number
  maxSettledOrder: number
  memoryRevision?: number
}
export type RecallInput = { workerTurnId?: string; aroundSeq?: number; query?: string }

const shortScanLimit = 4096
const maxRecallResults = 8
const phase2PoolLimit = 64

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table))
}

export function isRecallSession(db: DatabaseSync, sessionId: string) {
  const primary = readState(db, 'primary_session_id')
  return sessionId === primary || Boolean(primary && db.prepare(
    'SELECT 1 FROM task_threads WHERE session_id = ? AND primary_session_id = ?',
  ).get(sessionId, primary))
}

export function indexRecall(db: DatabaseSync, kind: 'exchange' | 'worker', id: string, sessionId: string, seq: number,
  title: string, body: string) {
  db.prepare('DELETE FROM recall_fts WHERE doc_kind = ? AND doc_id = ?').run(kind, id)
  db.prepare('INSERT INTO recall_fts VALUES (?, ?, ?, ?, ?, ?)').run(kind, id, sessionId, seq, title, body)
}

const scopes = `
  SELECT $session AS session_id, $seq AS watermark, $settled AS max_settled
  UNION ALL
  SELECT t.primary_session_id,
    CASE
      WHEN t.source_message_id IS NULL THEN coalesce(
        CASE
          WHEN json_valid(t.inherited_context) AND json_type(t.inherited_context, '$.watermark') = 'integer'
            THEN CAST(json_extract(t.inherited_context, '$.watermark') AS INTEGER)
        END,
        anchor.seq - 1
      )
      ELSE CAST(json_extract(t.inherited_context, '$.watermark') AS INTEGER)
    END,
    $settled
  FROM task_threads t JOIN messages anchor ON anchor.id = t.anchor_message_id
  WHERE t.session_id = $session
    AND (
      t.source_message_id IS NULL
      OR (json_valid(t.inherited_context) AND json_type(t.inherited_context, '$.watermark') = 'integer')
    )
  UNION ALL
  SELECT t.session_id, 9223372036854775807, $settled
  FROM task_threads t JOIN messages anchor ON anchor.id = t.anchor_message_id
  WHERE t.primary_session_id = $session AND anchor.seq <= $seq
    AND NOT EXISTS (SELECT 1 FROM turns w WHERE w.session_id = t.session_id
      AND w.execution_status IN ('queued','running','cancelling'))
    AND NOT EXISTS (SELECT 1 FROM steer_queue s JOIN turns w ON w.id = s.target_turn_id
      WHERE w.session_id = t.session_id AND s.status IN ('pending','dispatching'))
  UNION ALL
  SELECT sib.session_id,
    9223372036854775807,
    min($settled, proved.fork_settled)
  FROM task_threads self
  JOIN messages self_anchor ON self_anchor.id = self.anchor_message_id
  JOIN (
    SELECT self_in.session_id,
      coalesce(
        CASE
          WHEN json_valid(self_in.inherited_context) AND json_type(self_in.inherited_context, '$.forkSettledOrder') = 'integer'
            THEN CAST(json_extract(self_in.inherited_context, '$.forkSettledOrder') AS INTEGER)
        END,
        (SELECT CAST(json_extract(ti.context, '$.maxSettledOrder') AS INTEGER)
         FROM messages sm
         JOIN turns st ON st.session_id = self_in.primary_session_id
           AND (st.id = sm.turn_id OR st.user_message_id = sm.id)
         JOIN turn_inputs ti ON ti.turn_id = st.id
         WHERE sm.id = self_in.source_message_id
           AND json_valid(ti.context)
           AND json_type(ti.context, '$.maxSettledOrder') = 'integer'
         ORDER BY st.rowid ASC
         LIMIT 1)
      ) AS fork_settled
    FROM task_threads self_in
    WHERE self_in.session_id = $session AND self_in.source_message_id IS NOT NULL
  ) proved ON proved.session_id = self.session_id AND proved.fork_settled IS NOT NULL
  JOIN task_threads sib ON sib.primary_session_id = self.primary_session_id
  JOIN messages sib_anchor ON sib_anchor.id = sib.anchor_message_id
  WHERE self.session_id = $session
    AND sib.session_id <> self.session_id
    AND json_valid(self.inherited_context)
    AND json_type(self.inherited_context, '$.watermark') = 'integer'
    AND sib_anchor.seq <= CAST(json_extract(self.inherited_context, '$.watermark') AS INTEGER)
    AND NOT EXISTS (SELECT 1 FROM turns w WHERE w.session_id = sib.session_id
      AND w.execution_status IN ('queued','running','cancelling'))
    AND NOT EXISTS (SELECT 1 FROM steer_queue s JOIN turns w ON w.id = s.target_turn_id
      WHERE w.session_id = sib.session_id AND s.status IN ('pending','dispatching'))
  UNION ALL
  SELECT sib.session_id,
    9223372036854775807,
    min($settled, CAST(json_extract(init_ti.context, '$.maxSettledOrder') AS INTEGER))
  FROM task_threads self
  JOIN messages self_anchor ON self_anchor.id = self.anchor_message_id
  JOIN turn_inputs init_ti ON init_ti.turn_id = self.initial_turn_id
    AND json_valid(init_ti.context)
    AND json_type(init_ti.context, '$.maxSettledOrder') = 'integer'
  JOIN task_threads sib ON sib.primary_session_id = self.primary_session_id
  JOIN messages sib_anchor ON sib_anchor.id = sib.anchor_message_id
  WHERE self.session_id = $session
    AND self.source_message_id IS NULL
    AND sib.session_id <> self.session_id
    AND sib_anchor.seq <= self_anchor.seq - 1
    AND NOT EXISTS (SELECT 1 FROM turns w WHERE w.session_id = sib.session_id
      AND w.execution_status IN ('queued','running','cancelling'))
    AND NOT EXISTS (SELECT 1 FROM steer_queue s JOIN turns w ON w.id = s.target_turn_id
      WHERE w.session_id = sib.session_id AND s.status IN ('pending','dispatching'))
`

const exchangeScope = `
  e.session_id = scope.session_id AND m.session_id = scope.session_id AND m.seq <= scope.watermark
    AND e.settled_seq <= scope.watermark AND e.settled_order <= scope.max_settled
`

const workerFields = `
  0 AS batch_contaminated, h.session_id AS session_id,
  'worker' AS kind, h.worker_turn_id AS id, h.settled_seq AS seq, h.settled_order,
  coalesce(h.created_at_ms, m.created_at_ms) AS occurred_at_ms,
  h.status AS category, h.headline AS title, h.key_facts AS body,
  '' AS attachments, h.report_manifest AS reports, h.report_extract AS extract,
  NULL AS batch_root, NULL AS worker_turn_id
`

function exchangesSql(db: DatabaseSync) {
  const exclusion = archivedExchangeExclusionSql(db, 'e', 'm')
  const batchContaminated = batchHasForgottenOrSuppressedMemberSql(db, 'e.user_message_id')
  const batchRootExpr = `CASE WHEN (${batchContaminated}) THEN NULL ELSE (
    SELECT leader.user_message_id FROM router_batch_members b JOIN turns leader ON leader.id = b.leader_id
    WHERE b.message_id = e.user_message_id AND EXISTS (
      SELECT 1 FROM router_batch_members other WHERE other.leader_id = b.leader_id AND other.message_id <> b.message_id
    )
  ) END`
  const fields = `
    (${batchContaminated}) AS batch_contaminated, e.session_id AS session_id,
    'exchange' AS kind, e.user_message_id AS id, e.user_seq AS seq, e.settled_order,
    m.created_at_ms AS occurred_at_ms,
    e.entry_kind AS category, e.user_excerpt AS title,
    CASE WHEN (${batchContaminated}) THEN '' ELSE e.assistant_excerpt END AS body,
    CASE WHEN (${batchContaminated}) THEN '' ELSE e.attachment_summary END AS attachments,
    CASE WHEN (${batchContaminated}) THEN '[]' ELSE e.report_names END AS reports,
    '' AS extract,
    ${batchRootExpr} AS batch_root,
    CASE WHEN (${batchContaminated}) THEN NULL ELSE e.worker_turn_id END AS worker_turn_id
  `
  const source = 'FROM archived_exchanges e JOIN messages m ON m.id = e.user_message_id JOIN scope ON scope.session_id = e.session_id'
  if (exclusion === 'AND 1 = 0') return `SELECT ${fields} ${source} WHERE 1 = 0`
  return `SELECT ${fields} ${source} WHERE ${exchangeScope}${exclusion}`
}

function workersSql(db: DatabaseSync) {
  const exchangeExclusion = archivedExchangeExclusionSql(db, 'e', 'm')
  const workerExclusion = workerHandoffExclusionSql(db, 'h.origin_user_message_id', 'h.worker_turn_id')
  const source = `
    FROM worker_handoffs h JOIN archived_exchanges e ON e.user_message_id = h.origin_user_message_id
    JOIN messages m ON m.id = e.user_message_id JOIN scope ON scope.session_id = e.session_id
  `
  if (exchangeExclusion === 'AND 1 = 0' || workerExclusion === 'AND 1 = 0') {
    return `SELECT ${workerFields} ${source} WHERE 1 = 0`
  }
  const batchContaminated = batchHasForgottenOrSuppressedMemberSql(db, 'e.user_message_id')
  return `
    SELECT ${workerFields}
    ${source}
    WHERE ${exchangeScope}${exchangeExclusion}${workerExclusion}
      AND NOT (${batchContaminated})
      AND h.session_id = scope.session_id AND h.settled_seq <= scope.watermark AND h.settled_order <= scope.max_settled
  `
}

function likeToken(token: string) {
  return '%' + token.replace(/[\\%_]/gu, '\\$&') + '%'
}

function ftsToken(token: string) {
  return '"' + token.replaceAll('"', '""') + '"'
}

export function recallQueryTokens(query: string) {
  return query.split(/[\s\p{Cc}]+/u).filter(Boolean)
}

function visibleTextSql(alias = 'd') {
  return `CASE WHEN ${alias}.batch_contaminated = 1 THEN ${alias}.title ELSE (${alias}.title || char(10) || ${alias}.body || char(10) || ${alias}.attachments || char(10) || ${alias}.extract || char(10) || coalesce((SELECT group_concat(CASE WHEN r.type = 'text' THEN r.value ELSE json_extract(r.value, '$.name') END, char(10)) FROM json_each(${alias}.reports) r), '')) END`
}

function visibleRowText(row: Record<string, unknown>, redact: (text: string) => string = (text) => text): string {
  const title = redact(String(row.title ?? ''))
  if (Number(row.batch_contaminated) === 1) return title
  let reportText = ''
  try {
    const parsed: unknown = JSON.parse(String(row.reports ?? '[]'))
    if (Array.isArray(parsed)) {
      reportText = parsed
        .map((entry) => (typeof entry === 'string' ? redact(entry) : entry && typeof entry === 'object' && 'name' in entry ? redact(String(entry.name)) : ''))
        .filter(Boolean)
        .join('\n')
    }
  } catch {
    // Ignore malformed reports JSON.
  }
  return [title, redact(String(row.body ?? '')), redact(String(row.attachments ?? '')), redact(String(row.extract ?? '')), reportText].join('\n')
}

function memorySchemaReady(db: DatabaseSync, memoryRevision: number | undefined): memoryRevision is number {
  if (typeof memoryRevision !== 'number' || !Number.isSafeInteger(memoryRevision) || memoryRevision < 0) return false
  if (!tableExists(db, 'memory_items') || !tableExists(db, 'memory_item_sources')) return false
  const cutover = Number(readState(db, 'memory_items_start_revision') ?? 0)
  return memoryRevision >= cutover
}

export function recallMemorySourceExchanges(
  db: DatabaseSync,
  boundary: RecallBoundary,
  input: { category?: string; factKey?: string; tokens?: readonly string[]; limit?: number },
  redact: (text: string) => string = (text) => text,
): Record<string, unknown>[] {
  if (!memorySchemaReady(db, boundary.memoryRevision)) return []
  const rev = boundary.memoryRevision
  const bindings = { session: boundary.sessionId, seq: boundary.watermarkSeq, settled: boundary.maxSettledOrder }
  const exchanges = exchangesSql(db)
  const sourceExclusion = forgottenSourceExclusionSql(db, 'src.message_id')
  if (sourceExclusion === 'AND 1 = 0') return []

  if (input.category !== undefined && input.factKey !== undefined) {
    const limit = Math.max(1, Math.min(16, input.limit ?? 3))
    const rows = db.prepare(`
      WITH RECURSIVE forgotten(id) AS (
        SELECT id FROM memory_items WHERE status = 'forgotten'
        UNION SELECT m.id FROM memory_items m JOIN forgotten f ON m.superseded_by_id = f.id
      ),
      target AS (
        SELECT mi.id, mi.source_user_message_id
        FROM memory_items mi
        WHERE mi.category = $category
          AND mi.fact_key = $factKey
          AND mi.id NOT IN (SELECT id FROM forgotten)
          AND mi.created_revision <= $rev
          AND (mi.retired_revision IS NULL OR mi.retired_revision > $rev)
          AND mi.status <> 'forgotten'
      ),
      target_sources AS (
        SELECT mis.message_id AS message_id
        FROM target
        JOIN memory_item_sources mis ON mis.item_id = target.id
        UNION
        SELECT target.source_user_message_id AS message_id
        FROM target
        WHERE target.source_user_message_id IS NOT NULL
      ),
      scope AS (${scopes})
      SELECT ex.*
      FROM (${exchanges}) ex
      WHERE ex.id IN (
        SELECT src.message_id FROM target_sources src
        WHERE 1 = 1 ${sourceExclusion}
      )
      ORDER BY ex.settled_order DESC
      LIMIT $limit
    `).all({ ...bindings, category: input.category, factKey: input.factKey, rev, limit }) as Record<string, unknown>[]
    return rows.map(({ batch_contaminated: _bc, batch_root: _br, worker_turn_id: _wt, ...rest }) => rest)
  }

  const tokens = [...new Set((input.tokens ?? []).filter(Boolean))]
  if (!tokens.length) return []
  const tokensLower = tokens.map((token) => token.toLowerCase())
  const limit = Math.max(1, Math.min(shortScanLimit, input.limit ?? 16))
  const candidates = db.prepare(`
    WITH RECURSIVE forgotten(id) AS (
      SELECT id FROM memory_items WHERE status = 'forgotten'
      UNION SELECT m.id FROM memory_items m JOIN forgotten f ON m.superseded_by_id = f.id
    )
    SELECT mi.id, mi.fact_key, mi.content
    FROM memory_items mi
    WHERE mi.id NOT IN (SELECT id FROM forgotten)
      AND mi.created_revision <= $rev
      AND (mi.retired_revision IS NULL OR mi.retired_revision > $rev)
      AND mi.status <> 'forgotten'
  `).all({ rev }) as Array<{ id: string; fact_key: string; content: string }>

  const bridgeByItemId = new Map<string, string>()
  for (const item of candidates) {
    const redactedKey = redact(item.fact_key)
    const redactedContent = redact(item.content)
    const redactedBridge = `${redactedKey}\n${redactedContent}`
    const lower = redactedBridge.toLowerCase()
    if (!tokensLower.some((token) => lower.includes(token))) continue
    bridgeByItemId.set(item.id, redactedBridge)
  }
  if (!bridgeByItemId.size) return []

  const itemIds = JSON.stringify([...bridgeByItemId.keys()])
  const sourceLinks = db.prepare(`
    WITH src_links AS (
      SELECT mis.item_id, mis.message_id
      FROM memory_item_sources mis
      WHERE mis.item_id IN (SELECT value FROM json_each($itemIds))
      UNION
      SELECT mi.id AS item_id, mi.source_user_message_id AS message_id
      FROM memory_items mi
      WHERE mi.id IN (SELECT value FROM json_each($itemIds))
        AND mi.source_user_message_id IS NOT NULL
    )
    SELECT src.item_id, src.message_id
    FROM src_links src
    WHERE 1 = 1 ${sourceExclusion}
  `).all({ itemIds }) as Array<{ item_id: string; message_id: string }>

  const bridgeByMessageId = new Map<string, string[]>()
  for (const link of sourceLinks) {
    const bridge = bridgeByItemId.get(link.item_id)
    if (!bridge) continue
    const list = bridgeByMessageId.get(link.message_id) ?? []
    list.push(bridge)
    bridgeByMessageId.set(link.message_id, list)
  }
  if (!bridgeByMessageId.size) return []

  const msgIds = JSON.stringify([...bridgeByMessageId.keys()])
  const exchangeRows = db.prepare(`
    WITH scope AS (${scopes})
    SELECT ex.*
    FROM (${exchanges}) ex
    WHERE ex.id IN (SELECT value FROM json_each($msgIds))
    ORDER BY ex.settled_order DESC
  `).all({ ...bindings, msgIds }) as Record<string, unknown>[]

  return exchangeRows
    .map((row): Record<string, unknown> => ({
      ...row,
      bridge_text: (bridgeByMessageId.get(String(row.id)) ?? []).join('\n'),
    }))
    .sort((a, b) => {
      const aLower = String(a.bridge_text ?? '').toLowerCase()
      const bLower = String(b.bridge_text ?? '').toLowerCase()
      const aHits = tokensLower.filter((token) => aLower.includes(token)).length
      const bHits = tokensLower.filter((token) => bLower.includes(token)).length
      return bHits - aHits || Number(b.settled_order) - Number(a.settled_order)
    })
    .slice(0, limit)
}

function countTokenOccurrences(haystack: string, token: string): number {
  if (!token) return 0
  let count = 0
  let idx = 0
  while ((idx = haystack.indexOf(token, idx)) !== -1) {
    count++
    idx += token.length
  }
  return count
}

function redactedCandidateMetrics(
  row: Record<string, unknown>,
  tokensLower: readonly string[],
  directMatch: boolean,
  bridgeText: string,
  redact: (text: string) => string,
) {
  const titleLower = redact(String(row.title ?? '')).toLowerCase()
  const batchContaminated = Number(row.batch_contaminated) === 1
  const visLower = batchContaminated ? titleLower : visibleRowText(row, redact).toLowerCase()
  const bridgeLower = bridgeText.toLowerCase()
  const matchedCount = tokensLower.filter((t) => visLower.includes(t) || (!directMatch && bridgeLower.includes(t))).length
  const titleHits = tokensLower.filter((t) => titleLower.includes(t)).length
  let redactedScore = 0
  for (const t of tokensLower) {
    const titleOcc = countTokenOccurrences(titleLower, t)
    const visOcc = batchContaminated ? titleOcc : countTokenOccurrences(visLower, t)
    const bridgeOcc = !directMatch ? countTokenOccurrences(bridgeLower, t) : 0
    redactedScore += titleOcc * 2 + Math.max(0, visOcc - titleOcc) + bridgeOcc
  }
  return {
    matchedCount,
    titleHits,
    redactedScore,
    settledOrder: Number(row.settled_order),
    id: String(row.id ?? ''),
  }
}

function queryMatches(
  db: DatabaseSync,
  boundary: RecallBoundary,
  query: string,
  redact: (text: string) => string = (text) => text,
): Record<string, unknown>[] {
  const deduped = new Map<string, string>()
  for (const token of recallQueryTokens(query)) {
    const key = token.toLowerCase()
    if (!deduped.has(key)) deduped.set(key, token)
  }
  const tokens = [...deduped.values()]
  if (!tokens.length) return []

  const bindings = { session: boundary.sessionId, seq: boundary.watermarkSeq, settled: boundary.maxSettledOrder }
  const exchanges = exchangesSql(db)
  const workers = workersSql(db)
  const ftsTokens = tokens.filter((token) => Array.from(token).length >= 3)
  const shortTokens = tokens.filter((token) => Array.from(token).length < 3)
  const allPatterns = JSON.stringify(tokens.map(likeToken))
  const shortPatterns = JSON.stringify(shortTokens.map(likeToken))
  const tokensLower = tokens.map((token) => token.toLowerCase())

  // Phase 1: Full AND match (untruncated SQL pool, filtered & ranked strictly on redacted fields)
  let phase1Rows: Record<string, unknown>[]
  if (ftsTokens.length > 0) {
    const shortClause = shortTokens.length > 0
      ? `AND NOT EXISTS (
        SELECT 1 FROM json_each($shortPatterns) p
        WHERE (${visibleTextSql('d')}) NOT LIKE p.value ESCAPE '\\'
      )`
      : ''
    phase1Rows = db.prepare(`
      WITH scope AS (${scopes}),
      hits AS (
        SELECT recall_fts.doc_kind, recall_fts.doc_id
        FROM recall_fts
        JOIN scope ON scope.session_id = recall_fts.session_id
        WHERE recall_fts MATCH $query AND recall_fts.seq <= scope.watermark
      ),
      candidates AS (
        SELECT d.*
        FROM (${exchanges}) d
        JOIN hits h ON h.doc_kind = 'exchange' AND h.doc_id = d.id
        UNION ALL
        SELECT d.*
        FROM (${workers}) d
        JOIN hits h ON h.doc_kind = 'worker' AND h.doc_id = d.id
      )
      SELECT * FROM candidates d
      WHERE (
        d.batch_contaminated = 0
        OR NOT EXISTS (
          SELECT 1 FROM json_each($allPatterns) p
          WHERE d.title NOT LIKE p.value ESCAPE '\\'
        )
      )
      ${shortClause}
    `).all({
      ...bindings,
      query: ftsTokens.map(ftsToken).join(' AND '),
      allPatterns,
      ...(shortTokens.length > 0 && { shortPatterns }),
    }) as Record<string, unknown>[]
  } else {
    phase1Rows = db.prepare(`
      WITH scope AS (${scopes}),
      recent_exchanges AS (${exchanges} ORDER BY e.settled_order DESC LIMIT ${shortScanLimit}),
      recent_workers AS (${workers} ORDER BY h.settled_order DESC LIMIT ${shortScanLimit}),
      candidates AS (SELECT * FROM recent_exchanges UNION ALL SELECT * FROM recent_workers)
      SELECT d.*
      FROM candidates d
      WHERE NOT EXISTS (
        SELECT 1 FROM json_each($shortPatterns) p
        WHERE (${visibleTextSql('d')}) NOT LIKE p.value ESCAPE '\\'
      )
    `).all({ ...bindings, shortPatterns }) as Record<string, unknown>[]
  }

  const verifiedPhase1 = phase1Rows
    .map((row) => ({ row, ...redactedCandidateMetrics(row, tokensLower, true, '', redact) }))
    .filter((entry) => entry.matchedCount === tokensLower.length)
    .sort((a, b) =>
      b.titleHits - a.titleHits
      || b.redactedScore - a.redactedScore
      || b.settledOrder - a.settledOrder
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, maxRecallResults)
    .map(({ row }) => row)
  if (verifiedPhase1.length > 0) return verifiedPhase1

  // Phase 2: Partial OR fallback (when tokens.length > 1) + memory lexical bridge
  const merged = new Map<string, {
    row: Record<string, unknown>
    directMatch: boolean
    bridgeText: string
  }>()

  const addCandidate = (row: Record<string, unknown>, directMatch: boolean, bridgeText = '') => {
    const key = String(row.kind) + ':' + String(row.id)
    const prev = merged.get(key)
    if (!prev) {
      merged.set(key, { row, directMatch, bridgeText })
      return
    }
    if (directMatch && !prev.directMatch) {
      merged.set(key, { row, directMatch: true, bridgeText: prev.bridgeText || bridgeText })
    }
    if (bridgeText && !prev.bridgeText) prev.bridgeText = bridgeText
  }

  const meaningfulTokens = tokens.filter((token) => !/^[\x00-\x7F]$/u.test(token))
  const phase2Tokens = meaningfulTokens.length > 0 ? meaningfulTokens : tokens
  const phase2ShortTokens = phase2Tokens.filter((token) => Array.from(token).length < 3)
  const phase2ShortPatterns = JSON.stringify(phase2ShortTokens.map(likeToken))
  const phase2TokensLower = phase2Tokens.map((token) => token.toLowerCase())

  if (tokens.length > 1) {
    const rawDirectByKey = new Map<string, Record<string, unknown>>()
    if (ftsTokens.length > 0) {
      const ftsOrRows = db.prepare(`
        WITH scope AS (${scopes}),
        hits AS (
          SELECT recall_fts.doc_kind, recall_fts.doc_id
          FROM recall_fts
          JOIN scope ON scope.session_id = recall_fts.session_id
          WHERE recall_fts MATCH $query AND recall_fts.seq <= scope.watermark
        ),
        candidates AS (
          SELECT d.*
          FROM (${exchanges}) d
          JOIN hits h ON h.doc_kind = 'exchange' AND h.doc_id = d.id
          UNION ALL
          SELECT d.*
          FROM (${workers}) d
          JOIN hits h ON h.doc_kind = 'worker' AND h.doc_id = d.id
        )
        SELECT * FROM candidates d
        WHERE (
          d.batch_contaminated = 0
          OR EXISTS (
            SELECT 1 FROM json_each($allPatterns) p
            WHERE d.title LIKE p.value ESCAPE '\\'
          )
        )
      `).all({
        ...bindings,
        query: ftsTokens.map(ftsToken).join(' OR '),
        allPatterns,
      }) as Record<string, unknown>[]
      for (const row of ftsOrRows) {
        const key = String(row.kind) + ':' + String(row.id)
        if (!rawDirectByKey.has(key)) rawDirectByKey.set(key, row)
      }
    }
    if (phase2ShortTokens.length > 0) {
      const shortOrRows = db.prepare(`
        WITH scope AS (${scopes}),
        recent_exchanges AS (${exchanges} ORDER BY e.settled_order DESC LIMIT ${shortScanLimit}),
        recent_workers AS (${workers} ORDER BY h.settled_order DESC LIMIT ${shortScanLimit}),
        candidates AS (SELECT * FROM recent_exchanges UNION ALL SELECT * FROM recent_workers)
        SELECT d.*
        FROM candidates d
        WHERE EXISTS (
          SELECT 1 FROM json_each($shortPatterns) p
          WHERE (${visibleTextSql('d')}) LIKE p.value ESCAPE '\\'
        )
      `).all({ ...bindings, shortPatterns: phase2ShortPatterns }) as Record<string, unknown>[]
      for (const row of shortOrRows) {
        const key = String(row.kind) + ':' + String(row.id)
        if (!rawDirectByKey.has(key)) rawDirectByKey.set(key, row)
      }
    }
    const redactedDirectMatches = [...rawDirectByKey.values()].filter((row) =>
      redactedCandidateMetrics(row, phase2TokensLower, true, '', redact).matchedCount > 0)
    for (const row of redactedDirectMatches) addCandidate(row, true)
  }

  for (const row of recallMemorySourceExchanges(db, boundary, { tokens: phase2Tokens, limit: shortScanLimit }, redact)) {
    const bridgeText = typeof row.bridge_text === 'string' ? row.bridge_text : ''
    addCandidate(row, false, bridgeText)
  }

  const ranked = [...merged.values()]
    .map(({ row, directMatch, bridgeText }) => {
      const metrics = redactedCandidateMetrics(row, phase2TokensLower, directMatch, bridgeText, redact)
      if (metrics.matchedCount === 0) return undefined
      return {
        row,
        ...metrics,
        directFlag: directMatch ? 1 : 0,
      }
    })
    .filter((item): item is NonNullable<typeof item> => item !== undefined)
    .sort((a, b) =>
      b.matchedCount - a.matchedCount
      || b.directFlag - a.directFlag
      || b.titleHits - a.titleHits
      || b.redactedScore - a.redactedScore
      || b.settledOrder - a.settledOrder
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, maxRecallResults)

  return ranked.map(({ row }) => row)
}

export function recallContext(
  db: DatabaseSync,
  boundary: RecallBoundary,
  input: RecallInput,
  redact: (text: string) => string = (text) => text,
) {
  const bindings = { session: boundary.sessionId, seq: boundary.watermarkSeq, settled: boundary.maxSettledOrder }
  const exchanges = exchangesSql(db)
  const workers = workersSql(db)
  const results = new Map<string, Record<string, unknown>>()
  function add(rows: Record<string, unknown>[]) {
    for (const row of rows) results.set(String(row.kind) + ':' + String(row.id), row)
  }
  if (input.workerTurnId && !isWorkerHandoffContaminated(db, input.workerTurnId)) {
    add(db.prepare(`WITH scope AS (${scopes}) ${workers} AND h.worker_turn_id = $id LIMIT 1`)
      .all({ ...bindings, id: input.workerTurnId }) as Record<string, unknown>[])
  }
  if (input.query) add(queryMatches(db, boundary, input.query, redact))
  if (input.aroundSeq !== undefined) {
    add(db.prepare(`
      WITH scope AS (${scopes})
      SELECT * FROM (${exchanges} UNION ALL ${workers})
      ORDER BY abs(seq - $around), seq DESC, settled_order DESC LIMIT ${maxRecallResults}
    `).all({ ...bindings, around: input.aroundSeq }) as Record<string, unknown>[])
  }
  const rows = [...results.values()].slice(0, maxRecallResults)
  const rootsInResults = new Set(rows.map(({ id }) => id))
  const answeredWorkers = new Set<unknown>()
  const leaderStmt = db.prepare(`
    WITH scope AS (${scopes})
    SELECT id, seq, body, reports
    FROM (${exchanges})
    WHERE id = $batchRoot AND batch_contaminated = 0
    LIMIT 1
  `)
  const replyIdStmt = db.prepare(`
    SELECT b.reply_id
    FROM router_batch_members m JOIN router_batches b USING (leader_id)
    WHERE m.message_id = ?
    LIMIT 1
  `)
  const projected = rows.map(({
    batch_root,
    worker_turn_id,
    batch_contaminated,
    rank_score: _rank,
    title_hits: _titleHits,
    session_id: _sessionId,
    bridge_text: _bridgeText,
    ...row
  }) => {
    if (Number(batch_contaminated) === 1 || typeof batch_root !== 'string') return row
    const leader = leaderStmt.get({ ...bindings, batchRoot: batch_root }) as
      | { id: string; seq: number; body: string; reports: string }
      | undefined
    if (!leader) return row
    const replyRow = replyIdStmt.get(batch_root) as { reply_id?: unknown } | undefined
    const includeReply = !rootsInResults.has(batch_root)
    if ((includeReply || row.id === batch_root) && leader.body) answeredWorkers.add(worker_turn_id)
    rootsInResults.add(batch_root)
    return {
      ...row,
      ...(includeReply && { body: leader.body, reports: leader.reports }),
      ...(row.id !== batch_root && { batchLeaderSeq: leader.seq }),
      ...(typeof replyRow?.reply_id === 'string' && { replyId: replyRow.reply_id }),
      ...(typeof worker_turn_id === 'string' && { workerTurnId: worker_turn_id }),
    }
  })
  return projected.map((row) => row.kind === 'worker' && row.id !== input.workerTurnId && answeredWorkers.has(row.id)
    ? { ...row, title: '', body: '' } : row)
}

export function recallSource(db: DatabaseSync, boundary: RecallBoundary, kind: 'worker' | 'exchange', id: string) {
  if (kind === 'worker' && isWorkerHandoffContaminated(db, id)) return undefined
  const origin = kind === 'worker' ? 'h.worker_turn_id' : 'e.user_message_id'
  const row = db.prepare(`
    WITH scope AS (${scopes})
    ${kind === 'worker' ? workersSql(db) : exchangesSql(db)} AND ${origin} = $id
    LIMIT 1
  `).get({ session: boundary.sessionId, seq: boundary.watermarkSeq, settled: boundary.maxSettledOrder, id }) as
    | Record<string, unknown>
    | undefined
  if (!row) return undefined
  const { batch_contaminated: _bc, ...rest } = row
  return rest
}
