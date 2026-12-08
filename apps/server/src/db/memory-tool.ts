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

export function commitToolMemory(db: DatabaseSync, task: TurnV2, kind: 'router' | 'thread', toolCallId: string,
  input: MemoryEdit, oldText: string | undefined, redact: (text: string) => string) {
  const target = input.bucket
  return transaction(db, () => {
    if (kind === 'thread' && (!brokerTurnIsLive(db, task) || !threadMayWriteMemory(db, task))) {
      return { ok: false, error: 'memory_write_not_allowed_in_automated_turn' }
    }
    if (kind === 'router' && !liveRouter(db, task)) return { ok: false, error: 'memory_turn_inactive' }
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
    const edit = { ...input, targets: refs }
    const now = Date.now()
    const scope = String(delivery.home_scope)
    const outcome = applyMemoryEdits(db, [edit], { now, snapshotRevision: memoryRevision(db), redact,
      author: { kind, scope, sessionId: task.sessionId, turnId: task.id, toolCallId, sourceMessageId: task.userMessageId,
        sourceMessageIds: [...new Set([task.userMessageId, ...db.prepare(
          'SELECT message_id FROM router_batch_members WHERE leader_id=?').all(task.id).map(row => String(row.message_id))])],
        deliveryId: Number(delivery.rowid) } })
    if (!outcome.applied) {
      return { ok: false, error: ('error' in outcome && outcome.error) || 'memory_edit_not_applied', budget: usage(),
        hint: '核对短句柄与已有内容。空间不足时缩短内容，或用 replace 合并已有条目。' }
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
