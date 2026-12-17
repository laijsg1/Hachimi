import type { DatabaseSync } from 'node:sqlite'
import { chatDreamRadarSchemaAvailable } from './migration-chat-dream-radar.ts'
import { readState } from './runtime-state.ts'

export type RecallBoundary = { sessionId: string; watermarkSeq: number; maxSettledOrder: number }
export type RecallInput = { workerTurnId?: string; aroundSeq?: number; query?: string }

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
  SELECT $session AS session_id, $seq AS watermark
  UNION ALL
  SELECT t.primary_session_id, coalesce(json_extract(t.inherited_context, '$.watermark'), anchor.seq - 1)
  FROM task_threads t JOIN messages anchor ON anchor.id = t.anchor_message_id
  WHERE t.session_id = $session
  UNION ALL
  SELECT t.session_id, 9223372036854775807
  FROM task_threads t JOIN messages anchor ON anchor.id = t.anchor_message_id
  WHERE t.primary_session_id = $session AND anchor.seq <= $seq
    AND NOT EXISTS (SELECT 1 FROM turns w WHERE w.session_id = t.session_id
      AND w.execution_status IN ('queued','running','cancelling'))
    AND NOT EXISTS (SELECT 1 FROM steer_queue s JOIN turns w ON w.id = s.target_turn_id
      WHERE w.session_id = t.session_id AND s.status IN ('pending','dispatching'))
`
const exchangeScope = `
  e.session_id = scope.session_id AND m.session_id = scope.session_id AND m.seq <= scope.watermark
    AND e.settled_seq <= scope.watermark AND e.settled_order <= $settled
`
const exchangeSuppressionFilter = `
  AND NOT EXISTS (
    SELECT 1 FROM chat_radar_suppressions s
    WHERE s.kind = 'forget'
      AND s.entity_key = 'exchange:' || e.user_message_id
  )
  AND NOT EXISTS (
    SELECT 1 FROM ambient_notices n
    WHERE n.suppressed_at_ms IS NOT NULL
      AND n.message_id = e.user_message_id
  )
  AND (
    m.turn_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM ambient_notices n
      JOIN messages nm ON nm.id = n.message_id
      WHERE n.suppressed_at_ms IS NOT NULL AND nm.turn_id = m.turn_id
    )
  )
`
const exchangeSource = 'FROM archived_exchanges e JOIN messages m ON m.id = e.user_message_id JOIN scope ON scope.session_id = e.session_id'
const exchangeFields = `
  'exchange' AS kind, e.user_message_id AS id, e.user_seq AS seq, e.settled_order,
  m.created_at_ms AS occurred_at_ms,
  e.entry_kind AS category, e.user_excerpt AS title, e.assistant_excerpt AS body,
  e.attachment_summary AS attachments, e.report_names AS reports, '' AS extract,
  (SELECT leader.user_message_id FROM router_batch_members b JOIN turns leader ON leader.id = b.leader_id
    WHERE b.message_id = e.user_message_id AND EXISTS (
      SELECT 1 FROM router_batch_members other WHERE other.leader_id = b.leader_id AND other.message_id <> b.message_id
    )) AS batch_root,
  e.worker_turn_id AS worker_turn_id
`
const workerFields = `
  'worker' AS kind, h.worker_turn_id AS id, h.settled_seq AS seq, h.settled_order,
  coalesce(h.created_at_ms, m.created_at_ms) AS occurred_at_ms,
  h.status AS category, h.headline AS title, h.key_facts AS body,
  '' AS attachments, h.report_manifest AS reports, h.report_extract AS extract,
  NULL AS batch_root, NULL AS worker_turn_id
`
function exchangesSql(db: DatabaseSync) {
  const filter = chatDreamRadarSchemaAvailable(db) ? exchangeSuppressionFilter : ''
  return 'SELECT ' + exchangeFields + exchangeSource + ' WHERE ' + exchangeScope + filter
}
function workersSql(db: DatabaseSync) {
  const filter = chatDreamRadarSchemaAvailable(db) ? exchangeSuppressionFilter : ''
  return `
  SELECT ${workerFields}
  FROM worker_handoffs h JOIN archived_exchanges e ON e.user_message_id = h.origin_user_message_id
  JOIN messages m ON m.id = e.user_message_id JOIN scope ON scope.session_id = e.session_id WHERE ${exchangeScope}${filter}
    AND h.session_id = scope.session_id AND h.settled_seq <= scope.watermark AND h.settled_order <= $settled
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

function queryMatches(db: DatabaseSync, bindings: { session: string; seq: number; settled: number }, query: string) {
  const tokens = recallQueryTokens(query)
  if (!tokens.length) return []
  const exchanges = exchangesSql(db)
  const workers = workersSql(db)
  if (tokens.every((token) => Array.from(token).length >= 3)) {
    return db.prepare(`
      WITH scope AS (${scopes}),
      hits AS (SELECT doc_kind, doc_id FROM recall_fts JOIN scope ON scope.session_id = recall_fts.session_id
        WHERE recall_fts MATCH $query AND recall_fts.seq <= scope.watermark)
      SELECT * FROM (
        ${exchanges} AND e.user_message_id IN (SELECT doc_id FROM hits WHERE doc_kind = 'exchange')
        UNION ALL
        ${workers} AND h.worker_turn_id IN (SELECT doc_id FROM hits WHERE doc_kind = 'worker')
      ) ORDER BY settled_order DESC LIMIT 8
    `).all({ ...bindings, query: tokens.map(ftsToken).join(' AND ') })
  }
  return db.prepare(`
    WITH scope AS (${scopes}),
    recent_exchanges AS (${exchanges} ORDER BY e.settled_order DESC LIMIT 256),
    recent_workers AS (${workers} ORDER BY h.settled_order DESC LIMIT 256),
    candidates AS (SELECT * FROM recent_exchanges UNION ALL SELECT * FROM recent_workers)
    SELECT * FROM candidates d WHERE NOT EXISTS (
      SELECT 1 FROM json_each($patterns) p
      WHERE (d.title || char(10) || d.body || char(10) || d.attachments || char(10) || d.extract || char(10)
        || coalesce((SELECT group_concat(CASE WHEN r.type = 'text' THEN r.value ELSE json_extract(r.value, '$.name') END, char(10))
          FROM json_each(d.reports) r), '')) NOT LIKE p.value ESCAPE '\\'
    ) ORDER BY settled_order DESC LIMIT 8
  `).all({ ...bindings, patterns: JSON.stringify(tokens.map(likeToken)) })
}

export function recallContext(db: DatabaseSync, boundary: RecallBoundary, input: RecallInput) {
  const bindings = { session: boundary.sessionId, seq: boundary.watermarkSeq, settled: boundary.maxSettledOrder }
  const exchanges = exchangesSql(db)
  const workers = workersSql(db)
  const results = new Map<string, Record<string, unknown>>()
  function add(rows: Record<string, unknown>[]) {
    for (const row of rows) results.set(String(row.kind) + ':' + String(row.id), row)
  }
  if (input.workerTurnId) add(db.prepare(`WITH scope AS (${scopes}) ${workers} AND h.worker_turn_id = $id LIMIT 1`)
    .all({ ...bindings, id: input.workerTurnId }))
  if (input.query) add(queryMatches(db, bindings, input.query))
  if (input.aroundSeq !== undefined) add(db.prepare(`
    WITH scope AS (${scopes})
    SELECT * FROM (${exchanges} UNION ALL ${workers})
    ORDER BY abs(seq - $around), seq DESC, settled_order DESC LIMIT 8
  `).all({ ...bindings, around: input.aroundSeq }))
  const rows = [...results.values()].slice(0, 8)
  const rootsInResults = new Set(rows.map(({ id }) => id))
  const answeredWorkers = new Set<unknown>()
  const projected = rows.map(({ batch_root, worker_turn_id, ...row }) => {
    if (typeof batch_root !== 'string') return row
    const batchSuppression = chatDreamRadarSchemaAvailable(db)
      ? "AND NOT EXISTS (SELECT 1 FROM chat_radar_suppressions s WHERE s.kind = 'forget' AND s.entity_key = 'exchange:' || e.user_message_id)"
      : ''
    const leader = db.prepare(`
      SELECT b.reply_id, e.user_seq, e.assistant_excerpt, e.report_names
      FROM router_batch_members m JOIN router_batches b USING (leader_id)
      JOIN archived_exchanges e ON e.user_message_id = m.message_id
      WHERE m.message_id = ? AND e.settled_order <= ? ${batchSuppression}
    `).get(batch_root, boundary.maxSettledOrder)
    if (!leader) return row
    const includeReply = !rootsInResults.has(batch_root)
    if ((includeReply || row.id === batch_root) && leader.assistant_excerpt) answeredWorkers.add(worker_turn_id)
    rootsInResults.add(batch_root)
    return { ...row, ...(includeReply && { body: leader.assistant_excerpt, reports: leader.report_names }),
      ...(row.id !== batch_root && { batchLeaderSeq: leader.user_seq }), ...(typeof leader.reply_id === 'string' && { replyId: leader.reply_id }),
      ...(typeof worker_turn_id === 'string' && { workerTurnId: worker_turn_id }) }
  })
  return projected.map((row) => row.kind === 'worker' && row.id !== input.workerTurnId && answeredWorkers.has(row.id)
    ? { ...row, title: '', body: '' } : row)
}

export function recallSource(db: DatabaseSync, boundary: RecallBoundary, kind: 'worker' | 'exchange', id: string) {
  const origin = kind === 'worker' ? 'h.worker_turn_id' : 'e.user_message_id'
  const session = kind === 'worker' ? 'h.session_id' : 'e.session_id'
  return db.prepare(`
    WITH scope AS (${scopes})
    SELECT item.*, source.session_id FROM (
      ${kind === 'worker' ? workersSql(db) : exchangesSql(db)} AND ${origin}=$id
    ) item JOIN (
      SELECT ${kind === 'worker' ? 'worker_turn_id' : 'user_message_id'} AS id, ${session} AS session_id
      FROM ${kind === 'worker' ? 'worker_handoffs h' : 'archived_exchanges e'} WHERE ${origin}=$id
    ) source USING(id)
  `).get({ session: boundary.sessionId, seq: boundary.watermarkSeq, settled: boundary.maxSettledOrder, id })
}
