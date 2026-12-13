import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { transaction } from './database.ts'
import { activeMemoryItems, memoryRevision } from './memory-items.ts'
import { applyMemoryEdits } from './memory-write.ts'
import type { MemoryEdit } from './memory-write.ts'
import { deliveryExternallyForgotten } from './memory-privacy.ts'
import { isAutoReplyMessage } from './subsession-supervisor-meta.ts'
import { liveRouter } from './router-owner.ts'
import { brokerTurnIsLive } from './broker.ts'
import { recordOperation } from './steering.ts'
import { memoryBudgets } from '../memory-format.ts'

export function hasToolMemoryReceipt(db: DatabaseSync, turnId: string, toolCallId: string) {
  return Boolean(db.prepare('SELECT 1 FROM memory_events WHERE author_turn_id=? AND tool_call_id=? LIMIT 1').get(turnId, toolCallId))
}

export type ToolGuardOptions = {
  guardForgetRevision?: number
  clearGuardIds?: readonly string[]
}

export function commitToolMemory(db: DatabaseSync, task: TurnV2, kind: 'router' | 'thread', toolCallId: string,
  input: MemoryEdit, oldText: string | undefined, redact: (text: string) => string, guard?: ToolGuardOptions) {
  const target = input.bucket
  return transaction(db, () => {
    if (kind === 'thread' && (!brokerTurnIsLive(db, task) || !threadMayWriteMemory(db, task))) {
      return { ok: false, error: 'memory_write_not_allowed_in_automated_turn' }
    }
    if (kind === 'router' && !liveRouter(db, task)) return { ok: false, error: 'memory_turn_inactive' }
    if ('content' in input && input.relearnOverride === true && !db.prepare("SELECT 1 FROM messages WHERE id=? AND session_id=? AND role='user'")
      .get(task.userMessageId, task.sessionId)) {
      return { ok: false, error: 'memory_write_not_allowed_in_automated_turn' }
    }
    const delivery = db.prepare(`SELECT d.rowid,d.home_scope FROM session_deliveries d JOIN session_bindings b
      ON b.home_scope=d.home_scope AND b.version=d.fence AND b.status='busy'
      WHERE d.turn_id=? AND d.generation=? AND d.run_epoch=? AND d.state='sending'`).get(task.id, task.generation, task.runEpoch)
    if (deliveryExternallyForgotten(db, task)) return { ok: false, error: 'memory_privacy_changed' }
    if (!delivery) return { ok: false, error: 'memory_delivery_unavailable' }
    const receipt = () => db.prepare(`SELECT e.op,m.handle FROM memory_events e JOIN memory_items m
      ON m.id=coalesce(e.successor_id,e.item_id) WHERE author_turn_id=? AND tool_call_id=?`).get(task.id, toolCallId)
    const usage = () => {
      const budget = memoryBudgets(activeMemoryItems(db))[target]
      return { ...budget, percent: Math.round(100 * budget.usedBytes / budget.limitBytes) }
    }
    const prior = receipt()
    if (prior) return { ok: true, handle: prior.handle, duplicate: true, budget: usage() }
    let refs = input.targets ?? []
    if (oldText) {
      const needle = redact(oldText)
      const matches = activeMemoryItems(db).filter(f => f.bucket === target && f.content.includes(needle))
      if (matches.length !== 1) return { ok: false, error: matches.length ? 'memory_target_ambiguous' : 'memory_target_missing' }
      refs = [matches[0]!.id]
    }
    const sourceMessageIds = [...new Set([task.userMessageId, ...db.prepare(
      'SELECT message_id FROM router_batch_members WHERE leader_id=?').all(task.id).map(row => String(row.message_id))])]
    const edit: MemoryEdit = 'content' in input
      ? {
        ...input,
        targets: refs,
        sourceMessageIds,
      }
      : { ...input, targets: refs }
    const now = Date.now()
    const scope = String(delivery.home_scope)
    const outcome = applyMemoryEdits(db, [edit], {
      now,
      snapshotRevision: memoryRevision(db),
      guardForgetRevision: guard?.guardForgetRevision,
      relearnAfterRevision: task.memoryRevision,
      clearGuardIds: guard?.clearGuardIds,
      redact,
      author: {
        kind,
        scope,
        sessionId: task.sessionId,
        turnId: task.id,
        toolCallId,
        sourceMessageId: sourceMessageIds.length === 1 ? sourceMessageIds[0] : undefined,
        sourceMessageIds,
        deliveryId: Number(delivery.rowid),
      },
    })
    if (outcome.status === 'forgotten') {
      return { ok: false, error: 'memory_privacy_changed', budget: usage() }
    }
    if (!outcome.applied) {
      const error = ('error' in outcome && outcome.error) || 'memory_edit_not_applied'
      return {
        ok: false,
        error,
        budget: usage(),
        hint: error === 'memory_forgotten_guard_blocked'
          ? '该记忆曾被用户要求遗忘，禁止自动复写。仅当用户在本轮之后明确要求重新记住时，才可传入 relearnOverride: true。'
          : '核对短句柄与已有内容。空间不足时缩短内容，或用 replace 合并已有条目。',
      }
    }
    if (kind === 'thread') {
      recordOperation(db, task, toolCallId, 'memory', 'dispatched_unknown', now, { confirmObserved: true, claimPermission: true })
      recordOperation(db, task, toolCallId, 'memory', 'succeeded', now)
    }
    const min = edit.op === 'forget' && db.prepare("SELECT min_created_revision AS n FROM memory_events WHERE author_turn_id=? AND tool_call_id=?").get(task.id, toolCallId)
    const changed = { homeScope: scope, ...(min && { minCreatedRevision: Number(min.n) }) }
    return { ok: true, handle: receipt()?.handle, budget: usage(), changed }
  })
}

export function workerMemoryToolEnabled(db: DatabaseSync, task: TurnV2) {
  return task.source === 'worker' && Boolean(db.prepare('SELECT 1 FROM task_threads WHERE session_id=?').get(task.sessionId))
}

export function threadMayWriteMemory(db: DatabaseSync, task: TurnV2) {
  return workerMemoryToolEnabled(db, task) && !isAutoReplyMessage(db, task.userMessageId) && Boolean(db.prepare("SELECT 1 FROM messages WHERE id=? AND session_id=? AND seq<=? AND role='user'")
    .get(task.userMessageId, task.sessionId, task.inputWatermarkSeq))
}

export function readAuthenticatedTurnUserText(db: DatabaseSync, task: TurnV2): string | undefined {
  const parts: string[] = []
  const seen = new Set<string>()
  const addMessage = (id: string, text: string) => {
    if (seen.has(id) || isAutoReplyMessage(db, id)) return
    seen.add(id)
    const trimmed = text.trim()
    if (trimmed) parts.push(trimmed)
  }
  const batchRows = db.prepare(`
    SELECT m.id, m.text FROM router_batch_members b
    JOIN messages m ON m.id = b.message_id
    WHERE b.leader_id = ? AND m.session_id = ? AND m.role = 'user'
    ORDER BY m.seq ASC
  `).all(task.id, task.sessionId) as { id: string; text: string }[]
  if (batchRows.length > 0) {
    for (const row of batchRows) addMessage(String(row.id), String(row.text))
  } else {
    const origin = db.prepare(`
      SELECT id, text FROM messages
      WHERE id = ? AND session_id = ? AND seq <= ? AND role = 'user'
    `).get(task.userMessageId, task.sessionId, task.inputWatermarkSeq) as { id: string; text: string } | undefined
    if (origin) addMessage(String(origin.id), String(origin.text))
  }
  const hasSteerSource = Boolean(db.prepare("SELECT 1 FROM pragma_table_info('steer_queue') WHERE name = 'source_message_id'").get())
  if (hasSteerSource) {
    const steered = db.prepare(`
      SELECT m.id, m.text FROM steer_queue s
      JOIN messages m ON m.id = s.source_message_id
      WHERE s.successor_turn_id = ? AND s.status = 'consumed'
        AND m.session_id = ? AND m.seq <= ? AND m.role = 'user'
      ORDER BY m.seq ASC
    `).all(task.id, task.sessionId, task.inputWatermarkSeq) as { id: string; text: string }[]
    for (const row of steered) addMessage(String(row.id), String(row.text))
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined
}
