import type { DatabaseSync } from 'node:sqlite'

export type RecallBoundary = { sessionId: string; watermarkSeq: number; maxSettledOrder: number }
export type RecallInput = { workerTurnId?: string; aroundSeq?: number; query?: string }

export function indexRecall(db: DatabaseSync, kind: 'exchange' | 'worker', id: string, sessionId: string, seq: number,
  title: string, body: string) {
  db.prepare('DELETE FROM recall_fts WHERE doc_kind = ? AND doc_id = ?').run(kind, id)
  db.prepare('INSERT INTO recall_fts VALUES (?, ?, ?, ?, ?, ?)').run(kind, id, sessionId, seq, title, body)
}

const exchangeScope = `
  e.session_id = $session AND m.session_id = $session AND m.seq <= $seq
    AND e.settled_seq <= $seq AND e.settled_order <= $settled
`
const exchangeSource = 'FROM archived_exchanges e JOIN messages m ON m.id = e.user_message_id'
const exchangeFields = `
  'exchange' AS kind, e.user_message_id AS id, e.user_seq AS seq, e.settled_order,
  e.entry_kind AS category, e.user_excerpt AS title, e.assistant_excerpt AS body,
  e.attachment_summary AS attachments, e.report_names AS reports, '' AS extract
`
const workerFields = `
  'worker' AS kind, h.worker_turn_id AS id, h.settled_seq AS seq, h.settled_order,
  h.status AS category, h.headline AS title, h.key_facts AS body,
  '' AS attachments, h.report_manifest AS reports, h.report_extract AS extract
`
const exchanges = 'SELECT ' + exchangeFields + exchangeSource + ' WHERE ' + exchangeScope
const workers = `
  SELECT ${workerFields}
  FROM worker_handoffs h JOIN archived_exchanges e ON e.user_message_id = h.origin_user_message_id
  JOIN messages m ON m.id = e.user_message_id WHERE ${exchangeScope}
    AND h.session_id = $session AND h.settled_seq <= $seq AND h.settled_order <= $settled
`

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
  if (tokens.every((token) => Array.from(token).length >= 3)) {
    return db.prepare(`
      WITH hits AS (SELECT doc_kind, doc_id FROM recall_fts
        WHERE recall_fts MATCH $query AND session_id = $session AND seq <= $seq)
      SELECT * FROM (
        ${exchanges} AND e.user_message_id IN (SELECT doc_id FROM hits WHERE doc_kind = 'exchange')
        UNION ALL
        ${workers} AND h.worker_turn_id IN (SELECT doc_id FROM hits WHERE doc_kind = 'worker')
      ) ORDER BY settled_order DESC LIMIT 8
    `).all({ ...bindings, query: tokens.map(ftsToken).join(' AND ') })
  }
  return db.prepare(`
    WITH recent_exchanges AS (${exchanges} ORDER BY e.settled_order DESC LIMIT 256),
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
  const results = new Map<string, Record<string, unknown>>()
  function add(rows: Record<string, unknown>[]) {
    for (const row of rows) results.set(String(row.kind) + ':' + String(row.id), row)
  }
  if (input.workerTurnId) add(db.prepare(workers + ' AND h.worker_turn_id = $id LIMIT 1')
    .all({ ...bindings, id: input.workerTurnId }))
  if (input.query) add(queryMatches(db, bindings, input.query))
  if (input.aroundSeq !== undefined) add(db.prepare(`
    SELECT * FROM (${exchanges} UNION ALL ${workers})
    ORDER BY abs(seq - $around), seq DESC, settled_order DESC LIMIT 8
  `).all({ ...bindings, around: input.aroundSeq }))
  return [...results.values()].slice(0, 8)
}
