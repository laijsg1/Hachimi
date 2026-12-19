import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { insertTimelineMessage } from './sessions.ts'
import { findTaskThread, threadRoutingInput } from './task-threads.ts'
import { freezeModelRouting } from './model-routing-input.ts'
import { transaction } from './database.ts'
import { commandWaitVersion, newerChainTurn } from './command-wait-ops.ts'
import { ensureTaskChain, taskChainId } from './task-chains.ts'
import { findTask, insertTask, readTurnInput, storeTurnInput } from './primary-tasks.ts'
import { findRouterBatch } from './router-batches.ts'
import { deliveryExternallyForgotten } from './memory-privacy.ts'

export function hasCommandWaitSchema(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= commandWaitVersion
    && Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='command_waits'").get())
}

export function activeCommandWaits(db: DatabaseSync) {
  if (!hasCommandWaitSchema(db)) return []
  return db.prepare(`SELECT * FROM command_waits WHERE status='waiting' ORDER BY created_at_ms`).all().map(row => ({
    id: String(row.id), sessionId: String(row.session_id), turnId: String(row.turn_id), chainId: String(row.chain_id),
    generation: Number(row.source_generation), jobId: typeof row.job_id === 'string' ? row.job_id : undefined,
    message: String(row.message), expiresAtMs: Number(row.expires_at_ms),
  }))
}

export function waitSource(db: DatabaseSync, turnId: string) {
  if (!hasCommandWaitSchema(db)) return
  const row = db.prepare("SELECT * FROM command_waits WHERE resumed_turn_id=? AND status='resumed'").get(turnId)
  if (row) return {
    jobId: typeof row.job_id === 'string' ? row.job_id : undefined, chainId: String(row.chain_id),
    event: String(row.event), sessionId: String(row.session_id), message: String(row.message),
  }
}

export function resolveCommandWait(db: DatabaseSync, wait: ReturnType<typeof activeCommandWaits>[number],
  event: string | undefined, epoch: string, now: number) {
  return transaction(db, () => {
    if (!db.prepare("SELECT 1 FROM command_waits WHERE id=? AND status='waiting'").get(wait.id)) return 'gone' as const
    const paused = findTask(db, wait.turnId)
    if (event === 'cancelled' || !paused || paused.executionStatus !== 'completed' || paused.generation !== wait.generation
        || paused.sessionId !== wait.sessionId || taskChainId(db, paused.id) !== wait.chainId
        || newerChainTurn(db, wait.chainId, paused.id) || deliveryExternallyForgotten(db, paused)
        || db.prepare(`SELECT 1 FROM session_deliveries d JOIN session_bindings b USING(home_scope)
          WHERE d.turn_id=? AND d.generation=? AND b.status='invalid' AND b.invalidation_reason IN
          ('memory_forgotten','worker_self_forget','worker_privacy_changed','worker_account_changed',
           'worker_permissions_changed','agy_auth_changed','key_loss','backup_restore')`).get(wait.turnId, wait.generation)) {
      db.prepare('UPDATE command_waits SET status=? WHERE id=?').run(event === 'cancelled' ? 'cancelled' : 'superseded', wait.id)
      return 'gone' as const
    }
    if (!event || db.prepare("SELECT 1 FROM session_bindings WHERE chain_id=? AND status IN ('busy','draining')").get(wait.chainId)) {
      return 'pending' as const
    }
    // A lost process has no trustworthy result. Do not re-present the old command to a
    // worker as a new task, even when the original user asked to retry on failure.
    if (event === 'interrupted') {
      db.prepare("UPDATE command_waits SET status='interrupted',event='interrupted' WHERE id=?").run(wait.id)
      return { notice: insertTimelineMessage(db, {
        id: randomUUID(), sessionId: wait.sessionId, turnId: wait.turnId, role: 'system', kind: 'system_notice',
        text: wait.message + '。等待进程已中断，执行结果未知。请先核实实际状态，原命令未自动重跑。',
        localId: null, createdAtMs: now, attachments: [],
      }) }
    }
    const next = insertTask(db, {
      sessionId: paused.sessionId, userMessageId: paused.userMessageId, parentTurnId: paused.id,
      generation: paused.generation + 1, source: 'worker', title: paused.title, inputWatermarkSeq: paused.inputWatermarkSeq,
      memoryRevision: paused.memoryRevision, runEpoch: epoch, now,
    })
    const input = readTurnInput(db, paused.id)
    const thread = findTaskThread(db, paused.sessionId)
    const routing = thread?.config ? threadRoutingInput(thread.config) : freezeModelRouting(db)
    storeTurnInput(db, next, { ...input, routing: { ...routing, complexityScore: input.routing.complexityScore } })
    ensureTaskChain(db, next, paused.id)
    const claimed = db.prepare(`UPDATE command_waits SET status='resumed',resumed_turn_id=?,event=?
      WHERE id=? AND status='waiting'`).run(next.id, event, wait.id)
    if (claimed.changes !== 1) throw new Error('command_wait_conflict')
    const batch = findRouterBatch(db, paused.sessionId, paused.userMessageId)
    if (batch) {
      db.prepare('DELETE FROM archived_exchanges WHERE user_message_id IN (SELECT message_id FROM router_batch_members WHERE leader_id=?)').run(batch.leaderId)
      db.prepare('UPDATE router_batches SET reply_id = NULL WHERE leader_id = ?').run(batch.leaderId)
    } else db.prepare('DELETE FROM archived_exchanges WHERE user_message_id = ?').run(paused.userMessageId)
    return next
  })
}
