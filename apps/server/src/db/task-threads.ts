import { createHash } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { transaction } from './database.ts'
import { sanitizeInheritedContext } from './context-suppression.ts'
import { limitBytes, limitBytesHeadTail } from './context-text.ts'
import { interactiveSubsessionVersion } from './migration-interactive-subsession.ts'
import { subsessionRouterSchemaAvailable } from './migration-subsession-router.ts'
import { taskThreadsV2Version } from './migration-task-threads-v2.ts'
import { supervisorSchemaAvailable } from './migration-subsession-supervisor.ts'
import { listModelCapabilities, readModelCapability } from './model-capabilities.ts'
import { isOrchestratorModel } from '../model-catalog.ts'
import { workerMemoryPrivacyRevision } from './memory-items.ts'
import type { RoutingInput } from './model-routing-input.ts'
import { readSessionConfig } from './workbench-state.ts'
import { replyPreview, taskThreadSchema, turnStepSchema } from '@hachimi/protocol'
import type { SessionConfigPatch, TaskThreadModelConfig } from '@hachimi/protocol'
import { z } from 'zod'

const activeWindowMs = 7 * 86_400_000
type Row = Record<string, SQLOutputValue>
const legacyFields = `tt.*, CASE
  WHEN EXISTS (
    SELECT 1 FROM permission_requests p JOIN turns t ON t.id = p.turn_id
    WHERE p.session_id = tt.session_id AND p.status = 'pending' AND p.expires_at_ms > ?
      AND p.run_epoch = t.run_epoch AND t.execution_status = 'running'
  ) THEN 'awaiting_permission'
  WHEN EXISTS (SELECT 1 FROM turns WHERE session_id = tt.session_id AND execution_status IN ('running','cancelling')) THEN 'running'
  WHEN EXISTS (SELECT 1 FROM turns WHERE session_id = tt.session_id AND execution_status = 'queued') THEN 'queued'
  ELSE coalesce((SELECT execution_status FROM turns WHERE session_id = tt.session_id ORDER BY rowid DESC LIMIT 1), 'idle')
END AS status`
const fields = `tt.*, CASE
  WHEN tt.launch_state = 'pending' THEN 'pending_start'
  WHEN tt.launch_state = 'cancelled' THEN 'cancelled'
  WHEN EXISTS (
    SELECT 1 FROM permission_requests p JOIN turns t ON t.id = p.turn_id
    WHERE p.session_id = tt.session_id AND p.status = 'pending' AND p.expires_at_ms > ?
      AND p.run_epoch = t.run_epoch AND t.execution_status = 'running'
  ) THEN 'awaiting_permission'
  WHEN EXISTS (SELECT 1 FROM turns WHERE session_id = tt.session_id AND execution_status IN ('running','cancelling')) THEN 'running'
  WHEN EXISTS (SELECT 1 FROM turns WHERE session_id = tt.session_id AND execution_status = 'queued') THEN 'queued'
  ELSE coalesce((SELECT execution_status FROM turns WHERE session_id = tt.session_id ORDER BY rowid DESC LIMIT 1), 'idle')
END AS status`

function threadFields(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= taskThreadsV2Version ? fields : legacyFields
}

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
    launchState: typeof row.launch_state === 'string' ? row.launch_state : 'started',
    config: {
      routingMode: row.routing_mode === 'pinned' ? 'pinned' : 'auto',
      model: row.pinned_model ?? null,
      thoughtLevel: row.pinned_thought_level ?? null,
    },
    version: row.version, lastActiveAtMs: row.last_active_at_ms, createdAtMs: row.created_at_ms, updatedAtMs: row.updated_at_ms,
    latestPreview: extractLatestPreview(row.latest_preview),
  })
}

export function findTaskThread(db: DatabaseSync, sessionId: string, primarySessionId?: string, now = Date.now()) {
  const row = db.prepare('SELECT ' + threadFields(db) + ' FROM task_threads tt WHERE session_id = ?'
    + (primarySessionId === undefined ? '' : ' AND primary_session_id = ?'))
    .get(now, sessionId, ...(primarySessionId === undefined ? [] : [primarySessionId]))
  return row && taskThread(row)
}

export function anchorMetadata(db: DatabaseSync, anchorMessageId: string) {
  const row = db.prepare('SELECT ' + threadFields(db) + ' FROM task_threads tt WHERE anchor_message_id = ?').get(Date.now(), anchorMessageId)
  if (!row) return
  const { anchorMessageId: _anchor, createdAtMs: _created, updatedAtMs: _updated, ...metadata } = taskThread(row)
  return metadata
}

export function listTaskThreads(db: DatabaseSync, primarySessionId: string, now = Date.now()) {
  return db.prepare(`
    SELECT * FROM (SELECT ${threadFields(db)} FROM task_threads tt WHERE primary_session_id = ?)
    WHERE last_active_at_ms > ? OR status IN ('pending_start','awaiting_permission','running','queued')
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
    id: String(session_id),
    text: [
      sanitizeInheritedContext(db, typeof inherited_context === 'string' ? inherited_context : undefined),
      text,
    ].filter(Boolean).join('\n'),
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

export function setTaskThreadMaintenanceStatusLabel(db: DatabaseSync, sessionId: string, label: string | null) {
  return Boolean(db.prepare(`UPDATE task_threads SET status_label=?, version=version+1 WHERE session_id=?
    AND status_label IS NOT ? AND (? IS NOT NULL OR status_label='正在自动压缩上下文…')`).run(label, sessionId, label, label).changes)
}

// A thread shares one cache chain across independent requests. Only the consuming turn establishes membership.
function settledThreadMessage(db: DatabaseSync) {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < interactiveSubsessionVersion) return `(m.turn_id IS NULL OR EXISTS (
    SELECT 1 FROM turns t WHERE t.id=m.turn_id AND t.execution_status='completed'))`
  const userOrAutoReply = supervisorSchemaAvailable(db)
    ? `(m.role='user' OR (m.role='system' AND m.kind IS NULL AND EXISTS (SELECT 1 FROM task_thread_auto_replies ar WHERE ar.message_id=m.id)))`
    : `m.role='user'`
  return `(m.turn_id IS NULL OR EXISTS (
    SELECT 1 FROM turns t JOIN turn_inputs i ON i.turn_id=t.id WHERE t.session_id=m.session_id AND t.source='worker'
      AND t.execution_status='completed' AND coalesce(i.operation_kind,'message')='message'
      AND ((${userOrAutoReply} AND t.user_message_id=m.id) OR (m.role='assistant' AND t.id=m.turn_id))
    ) OR (m.role='user' AND EXISTS (SELECT 1 FROM steer_queue q WHERE q.source_message_id=m.id AND q.status='consumed')))`
}

export function threadTranscript(db: DatabaseSync, sessionId: string, limit: number, watermark?: number, full = false, settledOnly = false, beforeSeq?: number) {
  const thread = db.prepare('SELECT creation_key, initial_turn_id, source_message_id FROM task_threads WHERE session_id = ?').get(sessionId)
  const hasSupervisor = supervisorSchemaAvailable(db)
  const hasRouterForwards = subsessionRouterSchemaAvailable(db)
  const autoReplyExpr = hasSupervisor
    ? 'EXISTS (SELECT 1 FROM task_thread_auto_replies ar WHERE ar.message_id = m.id)' : '0'
  const routerForwardExpr = hasRouterForwards
    ? 'EXISTS (SELECT 1 FROM task_thread_router_forwards rf WHERE rf.message_id = m.id)' : '0'
  return db.prepare(`
    SELECT id, seq, role, ${full ? 'text' : 'substr(text, 1, 16384)'} AS text, kind, turn_id, reply_to_message_id,
      ${autoReplyExpr} AS is_auto_reply, ${routerForwardExpr} AS is_router_forward
    FROM messages m
    WHERE session_id = ? AND seq <= ?
      ${beforeSeq !== undefined ? 'AND seq < ?' : ''}
      ${settledOnly ? `AND (m.role <> 'system' OR ${autoReplyExpr}) AND m.kind IS NOT 'receipt' AND ` + settledThreadMessage(db) : ''}
    ORDER BY seq DESC LIMIT ?
  `).all(sessionId, watermark ?? Number.MAX_SAFE_INTEGER, ...(beforeSeq !== undefined ? [beforeSeq] : []), limit).reverse().map((row) => ({
    id: String(row.id), sessionId, seq: Number(row.seq), role: String(row.role), text: String(row.text),
    kind: row.kind, turnId: row.turn_id, replyToMessageId: row.reply_to_message_id,
    provenance: row.is_router_forward === 1 ? 'router_forward'
      : row.role === 'user' ? 'authenticated_user' : row.role === 'assistant' ? 'assistant_output'
      : row.is_auto_reply === 1 ? 'auto_reply'
      : thread && row.turn_id === thread.initial_turn_id
        ? String(thread.creation_key).startsWith('router:') ? 'router_brief' : 'primary_inheritance'
        : 'system',
    ...(thread && row.turn_id === thread.initial_turn_id && thread.source_message_id && { sourceMessageId: String(thread.source_message_id) }),
  }))
}

export function readThreadForRouter(db: DatabaseSync, sessionId: string, limit: number, watermark?: number, pointers = false, beforeSeq?: number) {
  const rows = threadTranscript(db, sessionId, limit + 1, watermark, pointers, false, beforeSeq)
  const hasMoreByLimit = rows.length > limit
  const pageRows = hasMoreByLimit ? rows.slice(rows.length - limit) : rows
  const messages: ((typeof rows)[number] & { pointer?: object; truncated?: true })[] = []
  const page: {
    dataOnly: true
    source: string
    sessionId: string
    watermarkSeq: number
    oldestSeq: number | null
    hasMore: boolean
    messages: typeof messages
  } = {
    dataOnly: true,
    source: 'task_thread',
    sessionId,
    watermarkSeq: pageRows.at(-1)?.seq ?? 0,
    oldestSeq: null,
    hasMore: false,
    messages,
  }
  for (const row of [...pageRows].reverse()) {
    const preview = pointers && Buffer.byteLength(row.text) > 2304 ? {
      ...row, text: limitBytesHeadTail(row.text, 2304), truncated: true as const,
      pointer: { kind: 'message', sessionId, id: row.id, seq: row.seq, version: createHash('sha256').update(JSON.stringify(row.text)).digest('hex') },
    } : row
    if (Buffer.byteLength(JSON.stringify({ ...page, messages: [preview, ...messages], oldestSeq: row.seq, hasMore: true })) > 16 * 1024) {
      if (!messages.length) {
        messages.unshift(pointers ? {
          ...row, text: limitBytesHeadTail(row.text, 2304), truncated: true as const,
          pointer: { kind: 'message', sessionId, id: row.id, seq: row.seq, version: createHash('sha256').update(JSON.stringify(row.text)).digest('hex') },
        } : { ...row, text: limitBytesHeadTail(row.text, 2304) })
      }
      break
    }
    messages.unshift(preview)
  }
  page.oldestSeq = messages[0]?.seq ?? null
  page.hasMore = hasMoreByLimit || messages.length < pageRows.length
  return page
}

export type RecommendedThreadArm = {
  model: string | null
  thoughtLevel: string | null
}

export function readRecommendedThreadArm(
  db: DatabaseSync,
  creationKey: unknown,
): RecommendedThreadArm | undefined {
  if (typeof creationKey !== 'string' || !creationKey.startsWith('router:')) return
  const routerTurnId = creationKey.slice('router:'.length)
  if (!routerTurnId) return
  const row = db.prepare('SELECT action_result_json FROM router_decisions WHERE router_turn_id = ?').get(routerTurnId)
  if (typeof row?.action_result_json !== 'string') return
  try {
    const parsed = JSON.parse(row.action_result_json) as {
      result?: { recommendedModel?: unknown; recommendedEffort?: unknown }
    }
    const model = typeof parsed.result?.recommendedModel === 'string' && parsed.result.recommendedModel
      ? parsed.result.recommendedModel
      : null
    const thoughtLevel = typeof parsed.result?.recommendedEffort === 'string' && parsed.result.recommendedEffort
      ? parsed.result.recommendedEffort
      : null
    if (!model && !thoughtLevel) return
    return { model, thoughtLevel }
  } catch {
    return
  }
}

export function threadRoutingInput(config: TaskThreadModelConfig, recommendedArm?: RecommendedThreadArm): RoutingInput {
  const preferredModel = config.routingMode === 'auto' ? (config.model ?? recommendedArm?.model ?? null) : null
  const preferredThoughtLevel = config.routingMode === 'auto'
    ? (config.model ? config.thoughtLevel : (config.thoughtLevel ?? recommendedArm?.thoughtLevel ?? null))
    : null
  return {
    routingMode: config.routingMode,
    pinnedModel: config.routingMode === 'pinned' ? config.model : null,
    pinnedThoughtLevel: config.routingMode === 'pinned' ? config.thoughtLevel : null,
    ...(preferredModel && {
      preferredModel,
      preferredThoughtLevel,
    }),
    ...(!preferredModel && preferredThoughtLevel && {
      preferredThoughtLevel,
    }),
  }
}

export function resolveThreadModelConfig(
  db: DatabaseSync,
  current: TaskThreadModelConfig,
  patch: SessionConfigPatch,
): { result: 'ok'; config: TaskThreadModelConfig } | { result: 'invalid_config' | 'invalid_model' | 'invalid_thought' } {
  const selecting = Boolean(patch.model || patch.thoughtLevel)
  if (patch.routingMode === 'auto' && selecting) return { result: 'invalid_config' }
  const globalConfig = readSessionConfig(db)
  const { modelConfig } = globalConfig
  const modelKnown = (id: string) => modelConfig
    ? modelConfig.options.some(({ value }) => value === id)
    : Boolean(readModelCapability(db, globalConfig.providerVersion, id))
  if (patch.model && !modelKnown(patch.model)) return { result: 'invalid_model' }
  const routingMode = selecting ? 'pinned' : patch.routingMode ?? current.routingMode
  if (routingMode === 'auto') return { result: 'ok', config: { routingMode: 'auto', model: null, thoughtLevel: null } }

  const defaultModel = modelConfig?.currentValue ?? globalConfig.model ?? null
  const model = patch.model ?? current.model ?? defaultModel
  if (!model || (modelConfig && !modelKnown(model))) return { result: 'invalid_model' }

  const capability = readModelCapability(db, globalConfig.providerVersion, model)
  const fallbackOptions = model === (globalConfig.model ?? defaultModel) ? globalConfig.thoughtLevelConfig : null
  const thoughtOptions = capability ? capability.thoughtOptions : fallbackOptions
  if (patch.thoughtLevel !== undefined) {
    if (!thoughtOptions?.options.some(({ value }) => value === patch.thoughtLevel)) return { result: 'invalid_thought' }
    return { result: 'ok', config: { routingMode: 'pinned', model, thoughtLevel: patch.thoughtLevel } }
  }
  const inheritedThought = current.routingMode === 'pinned' ? current.thoughtLevel : null
  const thoughtLevel = inheritedThought && thoughtOptions?.options.some(({ value }) => value === inheritedThought)
    ? inheritedThought : null
  return { result: 'ok', config: { routingMode: 'pinned', model, thoughtLevel } }
}

export type RecommendedThreadConfigInput = {
  model?: string
  effort?: 'low' | 'medium' | 'high' | 'max'
  complexityScore?: number
}

const effortFallbackOrder: Record<'low' | 'medium' | 'high' | 'max', readonly string[]> = {
  low: ['low', 'minimal', 'medium'],
  medium: ['medium', 'high', 'low'],
  high: ['high', 'deep', 'max', 'medium'],
  max: ['max', 'xhigh', 'high', 'deep', 'medium'],
}

export function resolveRecommendedThreadConfig(
  db: DatabaseSync,
  recommendation?: RecommendedThreadConfigInput,
): TaskThreadModelConfig {
  const auto: TaskThreadModelConfig = { routingMode: 'auto', model: null, thoughtLevel: null }
  if (!recommendation) return auto
  const { model: rawModel, effort } = recommendation
  const modelHint = rawModel?.trim() || undefined
  const autoWithEffort: TaskThreadModelConfig = { routingMode: 'auto', model: null, thoughtLevel: effort ?? null }
  // Passing only effort (or an unrecognized model) never silently selects or pins a model;
  // preserve effort as an adaptive preferredThoughtLevel hint so AdaptiveModelRouter selects the best arm live.
  if (!modelHint) return autoWithEffort

  const globalConfig = readSessionConfig(db)
  const { modelConfig } = globalConfig
  const catalogOptions = (modelConfig
    ? modelConfig.options.map((opt) => ({ value: opt.value, name: opt.name }))
    : Object.keys(listModelCapabilities(db, globalConfig.providerVersion)).map((value) => ({ value, name: value })))
    .filter(({ value }) => !isOrchestratorModel(value))
  if (!catalogOptions.length) return autoWithEffort

  const lower = modelHint.toLowerCase()
  const exact = catalogOptions.find(({ value, name }) => value.toLowerCase() === lower || name.toLowerCase() === lower)
  let selectedModel = exact?.value
  if (!selectedModel) {
    const matches = catalogOptions.filter(({ value, name }) =>
      value.toLowerCase().includes(lower) || name.toLowerCase().includes(lower),
    )
    if (matches.length === 1) selectedModel = matches[0]!.value
  }
  if (!selectedModel) return autoWithEffort

  const defaultModel = modelConfig?.currentValue ?? globalConfig.model ?? null
  const capability = readModelCapability(db, globalConfig.providerVersion, selectedModel)
  const fallbackOptions = selectedModel === (globalConfig.model ?? defaultModel) ? globalConfig.thoughtLevelConfig : null
  const thoughtOptions = capability ? capability.thoughtOptions : fallbackOptions
  let thoughtLevel: string | null = null
  if (effort && thoughtOptions?.options.length) {
    for (const candidate of effortFallbackOrder[effort]) {
      const matched = thoughtOptions.options.find(({ value }) => value.trim().toLowerCase() === candidate)
      if (matched) {
        thoughtLevel = matched.value
        break
      }
    }
  }
  // Keep routingMode = 'auto' so Router recommendations act as adaptive preferredArm hints
  // rather than permanent pinned locks (only explicit user ConfigPills overrides set 'pinned').
  return { routingMode: 'auto', model: selectedModel, thoughtLevel }
}

export function patchTaskThreadConfig(
  db: DatabaseSync,
  sessionId: string,
  primarySessionId: string,
  patch: SessionConfigPatch,
  now: number,
) {
  return transaction(db, () => {
    const current = findTaskThread(db, sessionId, primarySessionId, now)
    if (!current) return { result: 'missing' } as const
    if (current.launchState === 'cancelled') return { result: 'cancelled' } as const
    const resolved = resolveThreadModelConfig(db, current.config, patch)
    if (resolved.result !== 'ok') return resolved
    const { config } = resolved
    if (JSON.stringify(current.config) === JSON.stringify(config)) {
      return { result: 'unchanged', taskThread: current } as const
    }
    db.prepare(`
      UPDATE task_threads
      SET routing_mode = ?, pinned_model = ?, pinned_thought_level = ?, version = version + 1, updated_at_ms = max(updated_at_ms, ?)
      WHERE session_id = ? AND primary_session_id = ?
    `).run(config.routingMode, config.model, config.thoughtLevel, now, sessionId, primarySessionId)
    const taskThread = findTaskThread(db, sessionId, primarySessionId, now)
    if (!taskThread) throw new Error('子任务会话配置更新失败')
    return { result: 'updated', taskThread } as const
  })
}

export function dismissTaskThreadInTransaction(db: DatabaseSync, primarySessionId: string, sessionId: string, now: number) {
  return transaction(db, () => {
    const raw = db.prepare('SELECT launch_state FROM task_threads WHERE session_id = ? AND primary_session_id = ?')
      .get(sessionId, primarySessionId)
    if (!raw) return { result: 'missing' } as const
    if (raw.launch_state === 'started') return { result: 'started' } as const
    if (raw.launch_state === 'cancelled') {
      const taskThread = findTaskThread(db, sessionId, primarySessionId, now)
      if (!taskThread) throw new Error('子任务会话不存在')
      return { result: 'existing', taskThread } as const
    }
    db.prepare(`
      UPDATE task_threads SET launch_state = 'cancelled', version = version + 1, updated_at_ms = max(updated_at_ms, ?)
      WHERE session_id = ? AND primary_session_id = ? AND launch_state = 'pending'
    `).run(now, sessionId, primarySessionId)
    const taskThread = findTaskThread(db, sessionId, primarySessionId, now)
    if (!taskThread) throw new Error('子任务会话取消失败')
    return { result: 'dismissed', taskThread } as const
  })
}

export function readValidTaskThreadCompaction(db: DatabaseSync, sessionId: string, watermarkSeq = Number.MAX_SAFE_INTEGER) {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < taskThreadsV2Version) return
  const row = db.prepare(`
    SELECT summary, watermark_seq, privacy_revision FROM task_thread_compactions
    WHERE session_id = ? AND watermark_seq <= ?
  `).get(sessionId, watermarkSeq)
  if (!row || typeof row.summary !== 'string') return
  if (Number(row.privacy_revision) !== workerMemoryPrivacyRevision(db)) return
  return { summary: row.summary, watermarkSeq: Number(row.watermark_seq), privacyRevision: Number(row.privacy_revision) }
}

export function saveTaskThreadCompaction(
  db: DatabaseSync,
  sessionId: string,
  summary: string,
  watermarkSeq: number,
  expectedPrivacyRevision: number,
  now: number,
) {
  return transaction(db, () => {
    const privacy = workerMemoryPrivacyRevision(db)
    if (privacy !== expectedPrivacyRevision) return false
    db.prepare(`
      INSERT INTO task_thread_compactions (session_id, summary, watermark_seq, privacy_revision, created_at_ms)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        summary = excluded.summary,
        watermark_seq = excluded.watermark_seq,
        privacy_revision = excluded.privacy_revision,
        created_at_ms = excluded.created_at_ms
    `).run(sessionId, summary, watermarkSeq, privacy, now)
    return true
  })
}

export function clearTaskThreadCompaction(db: DatabaseSync, sessionId: string) {
  db.prepare('DELETE FROM task_thread_compactions WHERE session_id = ?').run(sessionId)
}

function combineCompactText(role: string, text: string, rawSteps: SQLOutputValue | undefined) {
  if (role !== 'assistant' || typeof rawSteps !== 'string' || !rawSteps) return text
  try {
    const parsed = z.array(turnStepSchema).safeParse(JSON.parse(rawSteps))
    if (!parsed.success || !parsed.data.length) return text
    const combined = [...parsed.data.map((step) => step.text.trim()).filter(Boolean), text.trim()].filter(Boolean).join('\n\n')
    return combined || text
  } catch {
    return text
  }
}

export function readThreadCompactHistory(db: DatabaseSync, sessionId: string, watermarkSeq: number) {
  const prior = readValidTaskThreadCompaction(db, sessionId, watermarkSeq - 1)
  const afterSeq = prior?.watermarkSeq ?? 0
  const hasSteps = Number(db.prepare('PRAGMA user_version').get()?.user_version) >= interactiveSubsessionVersion
  const autoReplyFilter = supervisorSchemaAvailable(db)
    ? `OR (m.role = 'system' AND m.kind IS NULL AND EXISTS (SELECT 1 FROM task_thread_auto_replies ar WHERE ar.message_id = m.id))`
    : ''
  const hasRouterForwards = subsessionRouterSchemaAvailable(db)
  const forwardJoin = hasRouterForwards
    ? 'LEFT JOIN task_thread_router_forwards rf ON rf.message_id = m.id LEFT JOIN messages pm ON pm.id = rf.primary_message_id'
    : ''
  const forwardSelect = hasRouterForwards ? ', rf.primary_message_id AS forward_primary_id, pm.text AS forward_primary_text' : ''
  const rows = db.prepare(`
    SELECT m.seq, m.role, m.text${hasSteps ? ', m.steps_json' : ''}${forwardSelect} FROM messages m
    ${forwardJoin}
    WHERE m.session_id = ? AND m.seq > ? AND m.seq < ?
      AND (m.role IN ('user', 'assistant') ${autoReplyFilter})
      AND (m.kind IS NULL OR m.kind IN ('worker_result', 'scheduled_reminder'))
      AND ${settledThreadMessage(db)}
    ORDER BY m.seq
  `).all(sessionId, afterSeq, watermarkSeq)
  const messages = rows.map((row) => {
    const isForward = hasRouterForwards && typeof row.forward_primary_id === 'string'
    const forwardPrimaryText = isForward && typeof row.forward_primary_text === 'string' ? row.forward_primary_text : undefined
    return {
      seq: Number(row.seq),
      role: row.role === 'system'
        ? ('primary_assistant_reply' as const)
        : isForward && !forwardPrimaryText
          ? ('primary_assistant_reply' as const)
          : (String(row.role) as 'user' | 'assistant'),
      text: isForward && forwardPrimaryText
        ? forwardPrimaryText
        : combineCompactText(String(row.role), String(row.text), hasSteps ? row.steps_json : undefined),
    }
  })
  const maxSeq = Math.max(afterSeq, messages.at(-1)?.seq ?? 0)
  return { previousSummary: prior?.summary, previousWatermarkSeq: afterSeq, messages, maxSeq }
}
