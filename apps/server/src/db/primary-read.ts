import type { DatabaseSync } from 'node:sqlite'
import type { PrimaryBootstrap, TurnV2 } from '@hachimi/protocol'
import { replyToSummarySchema } from '@hachimi/protocol'
import { z } from 'zod'
import { readTransaction } from './database.ts'
import { listTasks } from './primary-tasks.ts'
import { operationReceiptFrom } from './rows.ts'
import { getSession, listMessagesV2, pendingForSession } from './sessions.ts'
import { memoryAt, memoryRevision } from './memory-items.ts'
import { listTaskThreads, recentTaskDirectories } from './task-threads.ts'
import { readSessionConfig } from './workbench-state.ts'

export function bootstrapPrimary(db: DatabaseSync, sessionId: string, epoch: string, limit: number, taskLimit: number, now: number, taskThreads = false): PrimaryBootstrap {
  return readTransaction(db, () => {
    const session = getSession(db, sessionId)
    if (!session) throw new Error('主会话不存在')
    const tailMessages = listMessagesV2(db, sessionId, { limit })
    const { tasks, total } = listTasks(db, sessionId, taskLimit, 0, false, false, now)
    const pendingReceipts = db.prepare(`
      SELECT r.* FROM operation_receipts r JOIN turns t ON t.id = r.turn_id
      WHERE t.session_id = ? AND r.status = 'dispatched_unknown'
      ORDER BY r.updated_at_ms DESC, r.id DESC LIMIT 20
    `).all(sessionId).map(operationReceiptFrom)
    return {
      session, tailMessages, syncedSeq: tailMessages.at(-1)?.seq ?? 0, oldestLoadedSeq: tailMessages[0]?.seq ?? 0,
      activeTasks: tasks, activeTasksTotal: total, pendingPermissions: pendingForSession(db, sessionId, now, epoch),
      pendingReceipts, memoryRevision: memoryRevision(db), config: readSessionConfig(db),
      ...(taskThreads && { taskThreads: listTaskThreads(db, sessionId, now), recentDirectories: recentTaskDirectories(db, sessionId) }),
    }
  })
}

const legacyContext = z.object({
  checkpoint: z.string(),
  history: z.array(z.object({ role: z.string(), text: z.string() })),
})
const currentContext = legacyContext.extend({
  version: z.literal(2),
  maxSettledOrder: z.int().nonnegative(),
  controlTargets: z.array(z.object({ turnId: z.string(), generation: z.int().positive() })).optional(),
  recentWorkers: z.array(z.object({ id: z.string(), generation: z.int(), status: z.string(), title: z.string() })),
  replyTo: replyToSummarySchema.extend({
    text: z.string(), detail: z.string(), imageIds: z.array(z.string()),
    activeWorker: z.object({ id: z.string(), generation: z.int() }).optional(),
  }).optional(),
})

export function readFrozenContext(db: DatabaseSync, turnId: string) {
  const row = db.prepare('SELECT context FROM turn_inputs WHERE turn_id = ?').get(turnId)
  const stored: unknown = typeof row?.context === 'string' ? JSON.parse(row.context) : null
  if (stored && typeof stored === 'object' && 'version' in stored) return currentContext.parse(stored)
  return { ...(stored ? legacyContext.parse(stored) : { checkpoint: '', history: [] }),
    maxSettledOrder: 0, recentWorkers: [], replyTo: undefined, controlTargets: undefined }
}

export function readTaskContext(db: DatabaseSync, task: TurnV2) {
  return readTransaction(db, () => {
    const snapshot = readFrozenContext(db, task.id)
    const origin = db.prepare(`
      SELECT m.role, m.text FROM messages m WHERE m.id = ? AND m.session_id = ? AND m.seq <= ?
    `).get(task.userMessageId, task.sessionId, task.inputWatermarkSeq)
    const steering = db.prepare(`
      WITH RECURSIVE chain(id, depth) AS (
        SELECT ?, 0 UNION ALL
        SELECT t.parent_turn_id, c.depth + 1 FROM turns t JOIN chain c ON c.id = t.id WHERE c.depth < 8
      )
      SELECT s.instruction, s.target_turn_id, s.expected_generation, c.depth FROM chain c JOIN steer_queue s ON s.successor_turn_id = c.id
      WHERE s.status = 'consumed' ORDER BY c.depth DESC
    `).all(task.id)
    const thread = db.prepare('SELECT inherited_context FROM task_threads WHERE session_id = ?').get(task.sessionId)
    const originText = origin?.role === 'user' ? String(origin.text) : ''
    const currentSteer = steering.at(-1)?.depth === 0 ? steering.at(-1) : undefined
    const steer = currentSteer ? String(currentSteer.instruction) : undefined
    const confirmedOperations = currentSteer ? db.prepare(`
      SELECT tool_call_id AS id, target_summary AS target FROM operation_receipts
      WHERE turn_id = ? AND generation = ? AND status = 'succeeded' ORDER BY rowid LIMIT 32
    `).all(currentSteer.target_turn_id ?? null, currentSteer.expected_generation ?? null) : []
    const previousSteers = steering.filter(({ depth }) => depth !== 0).map(({ instruction }) => String(instruction))
    return { ...snapshot, originText,
      threadBrief: thread && origin?.role === 'system' ? String(origin.text) : undefined,
      threadInheritance: typeof thread?.inherited_context === 'string' ? thread.inherited_context : undefined, parentInput: [originText, ...previousSteers].filter(Boolean).join('\n\n'),
      previousSteers, steer, confirmedOperations, memory: memoryAt(db, task.memoryRevision) }
  })
}


const radarRow = z.object({
  title: z.string(), user_context_anchor: z.string(), evidence_at_ms: z.int(), granted_read_tools: z.string(),
  public_snapshot_json: z.string().nullable(),
})
const radarAnchor = z.union([z.string(), z.array(z.string()).transform((parts) => parts.join(' '))])

export function readAmbientRadar(db: DatabaseSync, now: number) {
  return db.prepare(`
    SELECT w.title, w.user_context_anchor, g.granted_read_tools, w.public_snapshot_json,
      coalesce((SELECT max(CASE WHEN json_valid(p.summary) THEN json_extract(p.summary, '$.evidenceAt') END)
        FROM watch_sources s JOIN ambient_spill p ON p.source_grant_id = s.source_grant_id AND p.source_object_id = s.source_object_id
        WHERE s.watch_id = w.id AND s.grant_generation = w.grant_generation), w.last_evidence_at_ms) AS evidence_at_ms
    FROM watch_items w JOIN ambient_source_grants g ON g.id = w.source_grant_id AND g.grant_generation = w.grant_generation
    WHERE g.enabled = 1 AND w.status IN ('watching','notified') AND w.expires_at_ms > ?
    ORDER BY w.last_evidence_at_ms DESC, w.id LIMIT 12
  `).all(now).map((row) => {
    const value = radarRow.parse(row)
    const snapshot = value.public_snapshot_json && z.object({ text: z.string() }).safeParse(JSON.parse(value.public_snapshot_json)).data
    return { title: value.title, anchor: radarAnchor.parse(JSON.parse(value.user_context_anchor)), evidenceAt: value.evidence_at_ms,
      tools: z.array(z.string()).parse(JSON.parse(value.granted_read_tools)), progress: snapshot ? snapshot.text : undefined }
  })
}
