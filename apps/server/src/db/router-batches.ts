import type { DatabaseSync } from 'node:sqlite'
import { attachmentIdsSchema } from '@hachimi/protocol'
import type { TurnV2 } from '@hachimi/protocol'
import { transaction } from './database.ts'
import { isMessageForgottenOrSuppressed, isReplyDetailContaminated } from './context-suppression.ts'
import { getAttachment } from './attachments.ts'
import { memorySnapshot, userFactEnvelope } from '../memory-format.ts'
import { routerSeedMemory } from '../router-seed-memory.ts'
import { workerMemoryAt } from './memory-items.ts'
import { routerControlsVersion } from './migration-router-controls.ts'
import { frozenControlTargetsSchema, frozenReplySchema, routerBatchAdmissionSchema } from './frozen-task-context.ts'
import type { z } from 'zod'
import { turnV2From } from './rows.ts'

const windowMs = 1_000
const memberLimit = 4
// Fixed Router sections are individually capped. Leave room for their envelopes
// and metadata, including all four reference blocks and the thread directory.
const routerContextBytes = 64 * 1024

export type RouterBatchAdmission = z.infer<typeof routerBatchAdmissionSchema>

export function routerBatchSchemaAvailable(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= routerControlsVersion
}

export function findRouterBatch(db: DatabaseSync, sessionId: string, messageId: string) {
  if (!routerBatchSchemaAvailable(db)) return
  const row = db.prepare(`
    SELECT b.*, t.user_message_id AS root_id,
      (SELECT count(*) FROM router_batch_members WHERE leader_id = b.leader_id) AS member_count
    FROM router_batch_members m JOIN router_batches b USING (leader_id)
    JOIN turns t ON t.id = b.leader_id WHERE m.message_id = ? AND t.session_id = ?
  `).get(messageId, sessionId)
  if (!row) return
  return { leaderId: String(row.leader_id), rootId: String(row.root_id), highSeq: Number(row.high_seq),
    maxSettledOrder: Number(row.max_settled_order), started: row.prompt_started === 1,
    replyId: typeof row.reply_id === 'string' ? row.reply_id : undefined, count: Number(row.member_count) }
}

export function routerBatchSources(db: DatabaseSync, sessionId: string, messageId: string) {
  if (!routerBatchSchemaAvailable(db)) return []
  return db.prepare(`
    SELECT m.id AS message_id, m.seq, m.text, m.reply_to_message_id, i.attachment_ids,
      json_extract(i.context, '$.replyTo') AS reply, json_extract(i.context, '$.controlTargets') AS control_targets
    FROM router_batch_members source JOIN router_batch_members member USING (leader_id)
    JOIN messages m ON m.id = member.message_id JOIN turn_inputs i ON i.turn_id = member.turn_id
    WHERE source.message_id = ? AND m.session_id = ? AND m.role = 'user' ORDER BY member.seq
  `).all(messageId, sessionId).map((row) => ({ messageId: String(row.message_id), seq: Number(row.seq), text: String(row.text),
      replyToMessageId: typeof row.reply_to_message_id === 'string' && !isMessageForgottenOrSuppressed(db, row.reply_to_message_id)
        ? row.reply_to_message_id
        : null,
      replyTo: parseReply(db, sessionId, row.reply),
      controlTargets: typeof row.control_targets === 'string' ? frozenControlTargetsSchema.parse(JSON.parse(row.control_targets)) : undefined,
      attachmentIds: attachmentIdsSchema.parse(JSON.parse(String(row.attachment_ids))) }))
}

function parseReply(db: DatabaseSync, sessionId: string, value: unknown) {
  if (typeof value !== 'string') return undefined
  const parsed = frozenReplySchema.parse(JSON.parse(value))
  if (isMessageForgottenOrSuppressed(db, parsed.id)) return undefined
  if (isReplyDetailContaminated(db, sessionId, parsed.id)) return { ...parsed, detail: '', settledWorker: undefined }
  return parsed
}

type Candidate = NonNullable<ReturnType<typeof firstQueuedRouter>>
type BatchMember = { id: string; messageId: string; seq: number; maxSettledOrder: number; revision: number }
type RouterQueue = { head: Candidate; members: BatchMember[]; dueAt?: number }

function firstQueuedRouter(db: DatabaseSync, sessionId: string) {
  return db.prepare(`
    SELECT t.id, t.memory_revision, m.seq, m.created_at_ms
    FROM turns t LEFT JOIN messages m ON m.id = t.user_message_id
    WHERE t.session_id = ? AND t.source = 'router' AND t.execution_status = 'queued'
    ORDER BY coalesce(m.seq, t.input_watermark_seq), t.rowid LIMIT 1
  `).get(sessionId)
}

function eligibleInput(db: DatabaseSync, id: string) {
  return db.prepare(`
    SELECT i.attachment_ids, i.allow_desktop, i.allow_workbench_tools, i.routing_mode, i.pinned_model,
      i.pinned_thought_level, i.complexity_score, json_extract(i.context, '$.routerBatch') AS admission,
      json_extract(i.context, '$.replyTo') AS reply, json_extract(i.context, '$.maxSettledOrder') AS settled_order
    FROM turns t JOIN turn_inputs i ON i.turn_id = t.id
    LEFT JOIN router_decisions d ON d.router_turn_id = t.id
    WHERE t.id = ? AND t.source = 'router' AND t.execution_status = 'queued'
      AND t.parent_turn_id IS NULL AND t.heartbeat_at_ms IS NULL AND t.ended_at_ms IS NULL AND t.generation = 1
      AND i.desktop = 0 AND json_type(i.context, '$.routerBatch') = 'object'
      AND (d.router_turn_id IS NULL OR (d.phase = 'pending' AND d.committed_action IS NULL
        AND d.action_result_json IS NULL AND d.target_turn_id IS NULL))
      AND NOT EXISTS (SELECT 1 FROM router_checks WHERE router_turn_id = t.id)
      AND NOT EXISTS (SELECT 1 FROM worker_dispatches WHERE router_turn_id = t.id)
      AND NOT EXISTS (SELECT 1 FROM router_batch_members WHERE turn_id = t.id)
      AND NOT EXISTS (SELECT 1 FROM turns WHERE parent_turn_id = t.id)
      AND NOT EXISTS (SELECT 1 FROM messages WHERE turn_id = t.id AND role <> 'user')
  `).get(id)
}

function routingKey(input: NonNullable<ReturnType<typeof eligibleInput>>, admission: RouterBatchAdmission) {
  return JSON.stringify([input.allow_desktop, input.allow_workbench_tools,
    input.routing_mode, input.pinned_model, input.pinned_thought_level, input.complexity_score, admission.maxPromptBytes, admission.canDispatch])
}

function attachmentWireBytes(db: DatabaseSync, ids: readonly string[]) {
  return ids.reduce((bytes, id) => {
    const file = getAttachment(db, id)?.file
    if (!file) return bytes + 1024 // Missing reference images produce a fixed notice.
    const size = file.mediaType.startsWith('image/') || file.mediaType === 'application/pdf'
      ? 4 * Math.ceil(file.byteSize / 3) : 6 * file.byteSize + 1024
    return bytes + size + 1024 // Block structure and escaped filename.
  }, 0)
}

function routerSeedBytes(db: DatabaseSync, revision: number) {
  const { memory, memoryIndex, budgets } = routerSeedMemory(workerMemoryAt(db, revision))
  const inlineBytes = Buffer.byteLength(JSON.stringify(userFactEnvelope(memorySnapshot(memory, budgets))))
  return routerContextBytes + inlineBytes + 6 * Buffer.byteLength(JSON.stringify(memoryIndex)) + 512
}

export function inspectRouterQueue(db: DatabaseSync, sessionId: string, now: number): RouterQueue | undefined {
  const head = firstQueuedRouter(db, sessionId)
  if (!head) return
  const headId = String(head.id)
  const first = routerBatchSchemaAvailable(db) && eligibleInput(db, headId)
  if (!first || typeof head.seq !== 'number' || typeof head.created_at_ms !== 'number') return { head, members: [] }
  const admission = routerBatchAdmissionSchema.parse(JSON.parse(String(first.admission)))
  const key = routingKey(first, admission)
  const origins = db.prepare(`
    SELECT t.id, t.user_message_id, t.input_watermark_seq, t.memory_revision, m.id AS message_id, m.seq, m.created_at_ms, m.text, m.reply_to_message_id
    FROM messages m LEFT JOIN turns t ON t.id = m.turn_id
    WHERE m.session_id = ? AND m.role = 'user' AND m.seq >= ? ORDER BY m.seq LIMIT ?
  `).all(sessionId, head.seq, memberLimit)
  const members: BatchMember[] = []
  const allIds = new Set<string>()
  let maxRevision = 0
  let bytes = 0
  let reference: string | undefined
  for (const row of origins) {
    const id = String(row.id)
    const elapsed = Number(row.created_at_ms) - head.created_at_ms
    if (elapsed < 0 || elapsed > windowMs || row.user_message_id !== row.message_id || row.input_watermark_seq !== row.seq) break
    const input = id === headId ? first : eligibleInput(db, id)
    if (!input) break
    const policy = id === headId ? admission : routerBatchAdmissionSchema.parse(JSON.parse(String(input.admission)))
    if ((members.length && policy.splitBefore) || key !== routingKey(input, policy)) break
    const reply = parseReply(db, sessionId, input.reply)
    const replyTargetId = typeof row.reply_to_message_id === 'string' && !isMessageForgottenOrSuppressed(db, row.reply_to_message_id)
      ? row.reply_to_message_id
      : null
    const replyKey = replyTargetId && JSON.stringify([replyTargetId, reply])
    if (replyKey && reference && replyKey !== reference) break
    const ids = [...attachmentIdsSchema.parse(JSON.parse(String(input.attachment_ids))), ...(reply?.imageIds ?? [])]
    const union = new Set([...allIds, ...ids])
    const promptBytes = Buffer.byteLength(JSON.stringify(String(row.text))) + 1024 + attachmentWireBytes(db, ids)
    maxRevision = Math.max(maxRevision, Number(row.memory_revision))
    if (members.length && (union.size > 3 || routerSeedBytes(db, maxRevision) + bytes + promptBytes > admission.maxPromptBytes)) break
    members.push({ id, revision: Number(row.memory_revision), messageId: String(row.message_id), seq: Number(row.seq), maxSettledOrder: Number(input.settled_order) })
    if (replyKey) reference = replyKey
    bytes += promptBytes
    for (const attachment of ids) allIds.add(attachment)
  }
  if (!members.length) return { head, members }
  const activeRouter = Boolean(db.prepare(
    "SELECT 1 FROM turns WHERE session_id = ? AND source = 'router' AND execution_status IN ('running', 'cancelling') LIMIT 1",
  ).get(sessionId))
  if (!activeRouter && members.length === 1) return { head, members }
  const deadline = head.created_at_ms + windowMs + 1
  return { head, members, ...(members.length < memberLimit && now < deadline && { dueAt: deadline }) }
}

// claimScheduledTask holds BEGIN IMMEDIATE, so the max-revision prompt budget
// check and the leader/follower updates see the same member set.
export function claimRouterQueue(db: DatabaseSync, sessionId: string, epoch: string, now: number) {
  const queue = inspectRouterQueue(db, sessionId, now)
  if (!queue) return
  if (queue.dueAt !== undefined) return
  const leader = queue.members.at(-1)
  const revision = Math.max(Number(queue.head.memory_revision), ...queue.members.map(m => m.revision))
  const running = db.prepare(`
    UPDATE turns SET memory_revision = ?, execution_status = 'running', run_epoch = ?, started_at_ms = max(queued_at_ms, ?), heartbeat_at_ms = ?
    WHERE id = ? AND execution_status = 'queued' RETURNING *
  `).get(revision, epoch, now, now, leader?.id ?? queue.head.id!)
  if (!running) return
  const followers: TurnV2[] = []
  if (leader) {
    if (leader.revision !== revision) db.prepare(`UPDATE turn_inputs SET context=json_set(context,
      '$.routerBatch.originalMemoryRevision',?) WHERE turn_id=?`).run(leader.revision, leader.id)
    db.prepare('INSERT INTO router_batches (leader_id, high_seq, max_settled_order) VALUES (?, ?, ?)')
      .run(leader.id, leader.seq, leader.maxSettledOrder)
    for (const member of queue.members) {
      db.prepare('INSERT INTO router_batch_members VALUES (?, ?, ?, ?)').run(member.id, member.messageId, leader.id, member.seq)
      if (member.id === leader.id) continue
      const follower = db.prepare(`
        UPDATE turns SET execution_status = 'completed', run_epoch = ?, ended_at_ms = max(started_at_ms, ?)
        WHERE id = ? AND execution_status = 'queued' AND heartbeat_at_ms IS NULL RETURNING *
      `).get(epoch, now, member.id)
      if (!follower) throw new Error('Router 批次成员已变更')
      db.prepare("DELETE FROM router_decisions WHERE router_turn_id = ? AND phase = 'pending'").run(member.id)
      followers.push(turnV2From(follower))
    }
  }
  return { task: turnV2From(running), followers }
}

export function startRouterBatchPrompt(db: DatabaseSync, task: TurnV2) {
  const batch = findRouterBatch(db, task.sessionId, task.userMessageId)
  if (!batch || batch.leaderId !== task.id) return true
  return db.prepare(`
    UPDATE router_batches SET prompt_started = 1 WHERE leader_id = ? AND prompt_started = 0
      AND EXISTS (SELECT 1 FROM turns WHERE id = ? AND run_epoch = ? AND generation = ? AND execution_status = 'running')
  `).run(task.id, task.id, task.runEpoch, task.generation).changes === 1
}

// The exact serialized prompt is checked before granting any model call. If
// runtime context exceeds the estimate, persist a boundary and requeue the
// untouched turns in their original order.
export function splitUnstartedRouterBatch(db: DatabaseSync, task: TurnV2, now: number) {
  return transaction(db, () => {
    const batch = findRouterBatch(db, task.sessionId, task.userMessageId)
    if (!batch || batch.leaderId !== task.id || batch.started || batch.count < 2) return []
    const live = db.prepare(`
      SELECT 1 FROM turns t JOIN router_decisions d ON d.router_turn_id = t.id
      WHERE t.id = ? AND t.run_epoch = ? AND t.generation = ? AND t.execution_status = 'running'
        AND d.phase = 'pending' AND NOT EXISTS (SELECT 1 FROM router_checks WHERE router_turn_id = t.id)
    `).get(task.id, task.runEpoch, task.generation)
    if (!live) return []
    const rows = db.prepare('SELECT * FROM router_batch_members WHERE leader_id = ? ORDER BY seq').all(task.id)
    db.prepare(`UPDATE turn_inputs SET context = json_set(context, '$.routerBatch.splitBefore', json('true')) WHERE turn_id = ?`).run(task.id)
    db.prepare('DELETE FROM router_batch_members WHERE leader_id = ?').run(task.id)
    db.prepare('DELETE FROM router_batches WHERE leader_id = ?').run(task.id)
    return rows.map((row) => {
      const id = String(row.turn_id)
      const updated = db.prepare(`
        UPDATE turns SET memory_revision=coalesce((SELECT json_extract(context,'$.routerBatch.originalMemoryRevision') FROM turn_inputs WHERE turn_id=turns.id),memory_revision),
          execution_status = 'queued', heartbeat_at_ms = NULL, ended_at_ms = NULL, started_at_ms = queued_at_ms
        WHERE id = ? AND execution_status = ? RETURNING *
      `).get(id, id === task.id ? 'running' : 'completed')
      if (!updated) throw new Error('Router 批次拆分时成员已变更')
      db.prepare(`
        INSERT INTO router_decisions (router_turn_id, origin_user_message_id, allow_fallback_dispatch, updated_at_ms)
        SELECT turn_id, ?, json_extract(context, '$.replyTo.activeWorker') IS NULL
          AND coalesce(json_array_length(context, '$.controlTargets'), 0) = 0, ? FROM turn_inputs WHERE turn_id = ?
        ON CONFLICT(router_turn_id) DO NOTHING
      `).run(String(row.message_id), now, id)
      return turnV2From(updated)
    })
  })
}
