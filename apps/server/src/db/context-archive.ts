import type { DatabaseSync } from 'node:sqlite'
import { archiveRouterBatch } from './context-batch-archive.ts'
import { findRouterBatch } from './router-batches.ts'
import { advanceCheckpointByExchange } from './context-checkpoint.ts'
import { indexRecall } from './context-recall.ts'
import { limitBytes } from './context-text.ts'
import { attachmentAnchors } from './message-references.ts'
import { interactiveSubsessionVersion } from './migration-interactive-subsession.ts'
import { readState } from './runtime-state.ts'

const settledOrderKey = 'exchange_settled_order'

export function maxSettledOrder(db: DatabaseSync) {
  return Number(readState(db, settledOrderKey) ?? 0)
}

function nextSettledOrder(db: DatabaseSync) {
  return Number(db.prepare(`
    INSERT INTO kv_state(key, value) VALUES (?, '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1 RETURNING value
  `).get(settledOrderKey)?.value)
}

type EntryKind = 'exchange' | 'reminder' | 'heartbeat' | 'routine' | 'legacy'

export function settleContextEntry(db: DatabaseSync, sessionId: string, rootId: string, now: number, kind?: EntryKind) {
  const batch = findRouterBatch(db, sessionId, rootId)
  const archived = batch ? archiveRouterBatch(db, batch, sessionId, now)
    : archiveEntry(db, sessionId, rootId, now, kind)
  if (archived) advanceCheckpointByExchange(db, sessionId, now)
}

export function archiveEntry(db: DatabaseSync, sessionId: string, rootId: string, now: number, kind?: EntryKind) {
  const root = db.prepare(`
    SELECT m.*, t.source FROM messages m LEFT JOIN turns t ON t.id = m.turn_id
    WHERE m.id = ? AND m.session_id = ?
      AND NOT EXISTS (SELECT 1 FROM archived_exchanges e WHERE e.user_message_id = m.id)
      AND NOT EXISTS (SELECT 1 FROM turns w WHERE w.user_message_id = m.id
        AND w.execution_status IN ('queued','running','cancelling'))
      AND NOT EXISTS (SELECT 1 FROM steer_queue s JOIN turns w ON w.id = s.target_turn_id
        WHERE w.user_message_id = m.id AND s.status IN ('pending','dispatching'))
  `).get(rootId, sessionId)
  if (!root) return
  const interactiveThread = Number(db.prepare('PRAGMA user_version').get()?.user_version) >= interactiveSubsessionVersion
    && db.prepare('SELECT 1 FROM task_threads WHERE session_id=?').get(sessionId)
  if (interactiveThread && (root.role === 'system' || (root.role === 'user' && !db.prepare(`SELECT 1 FROM turns
    WHERE user_message_id=? AND execution_status='completed' UNION ALL
    SELECT 1 FROM steer_queue WHERE source_message_id=? AND status='consumed' LIMIT 1`).get(rootId, rootId)))) return
  const entryKind = kind ?? (root.source === 'routine' ? 'routine' : root.source === 'heartbeat' ? 'heartbeat'
    : root.source === 'router' || root.source === 'worker' ? 'exchange' : 'legacy')
  const responses = db.prepare(`
    SELECT m.id, m.text, m.attachments FROM turns t JOIN messages m ON m.turn_id = t.id
    WHERE t.user_message_id = ? AND m.session_id = ? AND m.id <> ? AND m.role = 'assistant'
      AND (m.kind IS NULL OR m.kind IN ('worker_result','scheduled_reminder')) ORDER BY m.seq
  `).all(rootId, sessionId, rootId)
  const worker = db.prepare(`
    SELECT id FROM turns WHERE user_message_id = ? AND session_id = ? AND source = 'worker'
    ORDER BY generation DESC, rowid DESC LIMIT 1
  `).get(rootId, sessionId)
  const appended = interactiveThread ? db.prepare(`
    SELECT m.id,m.text,m.attachments FROM steer_queue q JOIN turns t ON t.id=q.successor_turn_id
    JOIN messages m ON m.id=q.source_message_id WHERE t.user_message_id=? AND m.session_id=? AND m.id<>?
      AND m.role='user' AND q.status='consumed' ORDER BY m.seq
  `).all(rootId, sessionId, rootId) : []
  const userText = [root.role === 'user' ? String(root.text) : '', ...appended.map(row => String(row.text))].filter(Boolean).join('\n')
  const assistant = responses.map(({ text }) => String(text)).join('\n')
    || (root.role === 'assistant' ? String(root.text) : '')
  const anchors = [root, ...appended, ...responses].map(({ id, attachments }) => attachmentAnchors(db, String(id), String(attachments)))
    .filter(Boolean).join(' ')
  const reportNames = responses.flatMap(({ attachments }) => manifest(String(attachments)).map(({ name }) => name))
  const settledSeq = Number(db.prepare(`
    SELECT max(seq) AS seq FROM messages WHERE session_id = ? AND (id = ? OR turn_id IN (
      SELECT id FROM turns WHERE user_message_id = ?
    ))
  `).get(sessionId, rootId, rootId)?.seq)
  const title = root.role === 'system' ? String(root.text) : ''
  writeArchiveEntry(db, { rootId, sessionId, userSeq: Number(root.seq), settledSeq, entryKind, now, title,
    userText, anchors, assistant: assistant || title, workerId: typeof worker?.id === 'string' ? worker.id : null, reportNames })
  return true
}

type ArchiveEntry = {
  rootId: string; sessionId: string; userSeq: number; settledSeq: number; entryKind: EntryKind; now: number
  title?: string; userText: string; anchors: string; assistant: string; workerId: string | null; reportNames: string[]
}

export function writeArchiveEntry(db: DatabaseSync, entry: ArchiveEntry) {
  const { rootId, sessionId, userSeq, settledSeq, entryKind, now, title, userText, anchors, assistant, workerId, reportNames } = entry
  db.prepare(`
    INSERT INTO archived_exchanges(user_message_id, session_id, user_seq, settled_seq, settled_order, entry_kind,
      user_excerpt, attachment_summary, assistant_excerpt, worker_turn_id, report_names, settled_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(rootId, sessionId, userSeq, settledSeq, nextSettledOrder(db), entryKind, userText, anchors,
    assistant, workerId, JSON.stringify(reportNames), now)
  indexRecall(db, 'exchange', rootId, sessionId, settledSeq, userText || title || '', [assistant, anchors].join('\n'))
}

export function manifest(json: string) {
  return (JSON.parse(json) as { name: string; mediaType: string }[]).map(({ name, mediaType }) => ({ name, mediaType }))
}

export function recordWorkerHandoff(db: DatabaseSync, turnId: string, now: number, reportExtract = '') {
  const task = db.prepare(`
    SELECT * FROM turns t WHERE id = ? AND source = 'worker' AND ended_at_ms IS NOT NULL
      AND coalesce(t.reason, '') <> 'handed_back_to_router'
      AND NOT EXISTS (SELECT 1 FROM worker_handoffs h WHERE h.worker_turn_id = t.id)
  `).get(turnId)
  if (!task) return
  const sessionId = String(task.session_id)
  const response = db.prepare(`
    SELECT id, text, attachments FROM messages WHERE session_id = ? AND turn_id = ? AND role = 'assistant'
      AND (kind IS NULL OR kind = 'worker_result') ORDER BY seq DESC LIMIT 1
  `).get(sessionId, turnId)
  const facts = String(response?.text ?? task.reason ?? '')
  const completionNotice = task.execution_status === 'completed' && typeof task.reason === 'string' ? task.reason : undefined
  const keyFacts = completionNotice && response ? `${completionNotice}\n${facts}` : facts
  const headline = facts.trim().split(/\r?\n/u, 1)[0] || String(task.title)
  const sealedPartial = !response ? db.prepare(`
    SELECT name, media_type AS mediaType FROM attachments
    WHERE turn_id = ? AND origin = 'report' AND stored = 1 ORDER BY rowid
  `).all(turnId).map(({ name, mediaType }) => ({ name: String(name), mediaType: String(mediaType) })) : []
  const reports = response ? manifest(String(response.attachments ?? '[]')) : sealedPartial
  const reportManifest = JSON.stringify(reports)
  const settledSeq = Number(db.prepare(`
    SELECT max(seq) AS seq FROM messages WHERE session_id = ? AND (id = ? OR turn_id = ?)
  `).get(sessionId, task.user_message_id ?? null, turnId)?.seq)
  const status = task.execution_status === 'interrupted' ? 'interrupted_unknown' : task.execution_status
  const extract = limitBytes(reportExtract, 16 * 1024)
  db.prepare(`
    INSERT INTO worker_handoffs(worker_turn_id, session_id, origin_user_message_id, settled_seq, settled_order,
      status, headline, key_facts, report_manifest, report_extract, created_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?)
  `).run(turnId, sessionId, task.user_message_id ?? null, settledSeq, nextSettledOrder(db), status ?? null,
    headline, keyFacts, reportManifest, extract, now)
  indexRecall(db, 'worker', turnId, sessionId, settledSeq, headline, [keyFacts, ...reports.map(({ name }) => name), extract].join('\n'))
}
