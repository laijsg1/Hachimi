import { createHash } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { transaction } from './database.ts'
import { limitBytes } from './context-text.ts'
import { replyPreview, taskThreadSchema } from '@hachimi/protocol'

const activeWindowMs = 7 * 86_400_000
type Row = Record<string, SQLOutputValue>
const fields = `tt.*, CASE
  WHEN EXISTS (
    SELECT 1 FROM permission_requests p JOIN turns t ON t.id = p.turn_id
    WHERE p.session_id = tt.session_id AND p.status = 'pending' AND p.expires_at_ms > ?
      AND p.run_epoch = t.run_epoch AND t.execution_status = 'running'
  ) THEN 'awaiting_permission'
  WHEN EXISTS (SELECT 1 FROM turns WHERE session_id = tt.session_id AND execution_status IN ('running','cancelling')) THEN 'running'
  WHEN EXISTS (SELECT 1 FROM turns WHERE session_id = tt.session_id AND execution_status = 'queued') THEN 'queued'
  ELSE coalesce((SELECT execution_status FROM turns WHERE session_id = tt.session_id ORDER BY rowid DESC LIMIT 1), 'idle')
END AS status`

function extractLatestPreview(raw: unknown) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const lines: string[] = []
  for (const rawLine of raw.split(/\r?\n/u)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (/^(?:正在|请稍等)/u.test(trimmed)) continue
    if (/^(?:[-*+]\s+)?(?:查看|完整|详细)?报告(?:[：:]\s*)?\[[^\]]*\]\([^)]+\)$/u.test(trimmed)) continue
    if (/^(?:[-*+]\s+)?\[[^\]]+\]\(reports\/[^)]+\)$/iu.test(trimmed)) continue
    const cleaned = replyPreview(trimmed)
    if (!cleaned || /^(?:正在|请稍等)/u.test(cleaned)) continue
    lines.push(cleaned)
    if (lines.length >= 3) break
  }
  if (!lines.length) return null
  // taskThreadSchema caps latestPreview at 160 chars; keep 2-3 clean lines within the protocol limit.
  return lines.join('\n').slice(0, 160).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() || null
}

function taskThread(row: Row) {
  return taskThreadSchema.parse({
    sessionId: row.session_id, anchorMessageId: row.anchor_message_id, title: row.title, cwd: row.cwd,
    branchLabel: row.branch_label, statusLabel: row.status_label, status: row.status === 'interrupted' ? 'interrupted_unknown' : row.status,
    version: row.version, lastActiveAtMs: row.last_active_at_ms, createdAtMs: row.created_at_ms, updatedAtMs: row.updated_at_ms,
    latestPreview: extractLatestPreview(row.latest_preview),
  })
}

export function findTaskThread(db: DatabaseSync, sessionId: string, primarySessionId?: string, now = Date.now()) {
  const row = db.prepare('SELECT ' + fields + ' FROM task_threads tt WHERE session_id = ?'
    + (primarySessionId === undefined ? '' : ' AND primary_session_id = ?'))
    .get(now, sessionId, ...(primarySessionId === undefined ? [] : [primarySessionId]))
  return row && taskThread(row)
}

export function anchorMetadata(db: DatabaseSync, anchorMessageId: string) {
  const row = db.prepare('SELECT ' + fields + ' FROM task_threads tt WHERE anchor_message_id = ?').get(Date.now(), anchorMessageId)
  if (!row) return
  const { anchorMessageId: _anchor, createdAtMs: _created, updatedAtMs: _updated, ...metadata } = taskThread(row)
  return metadata
}

export function listTaskThreads(db: DatabaseSync, primarySessionId: string, now = Date.now()) {
  return db.prepare(`
    SELECT * FROM (SELECT ${fields} FROM task_threads tt WHERE primary_session_id = ?)
    WHERE last_active_at_ms > ? OR status IN ('awaiting_permission','running','queued')
    ORDER BY CASE status WHEN 'awaiting_permission' THEN 0 WHEN 'running' THEN 1 ELSE 2 END,
      last_active_at_ms DESC, session_id
  `).all(now, primarySessionId, now - activeWindowMs).map(taskThread)
}

export function recentTaskDirectories(db: DatabaseSync, primarySessionId: string) {
  return db.prepare(`
    SELECT cwd FROM task_threads WHERE primary_session_id = ? AND cwd IS NOT NULL
    GROUP BY cwd ORDER BY max(last_active_at_ms) DESC, max(rowid) DESC LIMIT 20
  `).all(primarySessionId).map(({ cwd }) => String(cwd))
}

export function renameTaskThread(db: DatabaseSync, sessionId: string, title: string, statusLabel: string | null, now: number) {
  return transaction(db, () => {
    const result = db.prepare(`
      UPDATE task_threads SET title = ?, status_label = ?, needs_title = 0, version = version + 1, updated_at_ms = max(updated_at_ms, ?)
      WHERE session_id = ? AND needs_title = 1
    `).run(title, statusLabel, now, sessionId)
    if (result.changes) db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(title, sessionId)
    return Boolean(result.changes)
  })
}

export function pendingTaskThreadTitles(db: DatabaseSync, primaryId: string) {
  return db.prepare(`
    SELECT tt.session_id, m.text, tt.inherited_context FROM task_threads tt JOIN turns t ON t.id = tt.initial_turn_id
    JOIN messages m ON m.id = t.user_message_id
    WHERE tt.primary_session_id = ? AND tt.needs_title = 1 ORDER BY tt.created_at_ms DESC LIMIT 50
  `).all(primaryId).map(({ session_id, text, inherited_context }) => ({
    id: String(session_id), text: [inherited_context, text].filter(Boolean).join('\n'),
  }))
}

export function setTaskThreadDirectory(db: DatabaseSync, sessionId: string, cwd: string, branchLabel: string | null, now: number) {
  return Boolean(db.prepare(`
    UPDATE task_threads SET cwd = ?, branch_label = ?, version = version + 1, updated_at_ms = max(updated_at_ms, ?)
    WHERE session_id = ? AND (cwd IS NOT ? OR branch_label IS NOT ?)
  `).run(cwd, branchLabel, now, sessionId, cwd, branchLabel).changes)
}

export function setTaskThreadStatusLabel(db: DatabaseSync, sessionId: string, statusLabel: string | null, now: number) {
  const normalized = statusLabel ? replyPreview(statusLabel).slice(0, 80).replace(/[\uD800-\uDBFF]$/u, '').trim() || null : null
  return Boolean(db.prepare(`
    UPDATE task_threads SET status_label = ?, version = version + 1,
      last_active_at_ms = max(last_active_at_ms, ?), updated_at_ms = max(updated_at_ms, ?)
    WHERE session_id = ? AND status_label IS NOT ?
  `).run(normalized, now, now, sessionId, normalized).changes)
}

export function recordTaskThreadOutput(db: DatabaseSync, sessionId: string, now: number, text?: string) {
  return Boolean(db.prepare(`
    UPDATE task_threads SET latest_preview = coalesce(?, latest_preview), version = version + 1,
      last_active_at_ms = max(last_active_at_ms, ?), updated_at_ms = max(updated_at_ms, ?)
    WHERE session_id = ? AND (? IS NOT NULL OR last_active_at_ms < ?)
  `).run(text?.slice(0, 1024) ?? null, now, now, sessionId, text ?? null, now).changes)
}

export function threadTranscript(db: DatabaseSync, sessionId: string, limit: number, watermark?: number, full = false) {
  const thread = db.prepare('SELECT creation_key, initial_turn_id, source_message_id FROM task_threads WHERE session_id = ?').get(sessionId)
  return db.prepare(`
    SELECT id, seq, role, ${full ? 'text' : 'substr(text, 1, 16384)'} AS text, kind, turn_id, reply_to_message_id FROM messages
    WHERE session_id = ? AND seq <= ? ORDER BY seq DESC LIMIT ?
  `).all(sessionId, watermark ?? Number.MAX_SAFE_INTEGER, limit).reverse().map((row) => ({
    id: String(row.id), sessionId, seq: Number(row.seq), role: String(row.role), text: String(row.text),
    kind: row.kind, turnId: row.turn_id, replyToMessageId: row.reply_to_message_id,
    provenance: row.role === 'user' ? 'authenticated_user' : row.role === 'assistant' ? 'assistant_output'
      : thread && row.turn_id === thread.initial_turn_id
        ? String(thread.creation_key).startsWith('router:') ? 'router_brief' : 'primary_inheritance'
        : 'system',
    ...(thread && row.turn_id === thread.initial_turn_id && thread.source_message_id && { sourceMessageId: String(thread.source_message_id) }),
  }))
}

export function readThreadForRouter(db: DatabaseSync, sessionId: string, limit: number, watermark?: number, pointers = false) {
  const rows = threadTranscript(db, sessionId, limit, watermark, pointers)
  const messages: ((typeof rows)[number] & { pointer?: object; truncated?: true })[] = []
  const page = { dataOnly: true, source: 'task_thread', sessionId, watermarkSeq: rows.at(-1)?.seq ?? 0, messages }
  for (const row of rows.reverse()) {
    const preview = pointers && Buffer.byteLength(row.text) > 2304 ? {
      ...row, text: limitBytes(row.text, 2304), truncated: true as const,
      pointer: { kind: 'message', sessionId, id: row.id, seq: row.seq, version: createHash('sha256').update(JSON.stringify(row.text)).digest('hex') },
    } : row
    if (Buffer.byteLength(JSON.stringify({ ...page, messages: [preview, ...messages] })) > 16 * 1024) {
      if (!messages.length) messages.unshift({ ...row, text: limitBytes(row.text, 2304) })
      break
    }
    messages.unshift(preview)
  }
  return page
}
