import { deliveryExternallyForgotten } from './memory-privacy.ts'
import { attachmentIdsForMessage } from './attachments.ts'
import { memoryRevision } from './memory-items.ts'
import { settleCancelledRouter } from './router-sessions.ts'
import type { RouterCancellationProof } from './router-sessions.ts'
import { ensureTaskChain, taskChainSchemaAvailable } from './task-chains.ts'
import { supersedeTakeoverWaits } from './desktop-takeover.ts'
import { workerDeliveryUnknown } from './session-bindings.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { transaction } from './database.ts'
import { cancelTaskInTransaction } from './task-cancellation.ts'
import { interactiveSubsessionVersion } from './migration-interactive-subsession.ts'
import { taskThreadsV2Version } from './migration-task-threads-v2.ts'
import { reconcileModelFeedback } from './model-arm-stats.ts'
import { freezeModelRouting } from './model-routing-input.ts'
import type { RoutingInput } from './model-routing-input.ts'
import { findTask, insertTask, readTurnInput, storeTurnInput, terminalTask } from './primary-tasks.ts'
import { cancelRouterDecision, finishCommittedRouter, finishInterruptedRouterCheckInTransaction, recoverRouterDecision } from './router-verification-commit.ts'
import { routerCheckWatchdogGraceMs } from './router-checks.ts'
import { continueRoutineRun } from './routines.ts'
import { operationReceiptFrom, turnV2From } from './rows.ts'
import { insertTimelineMessage } from './sessions.ts'
import { recordRouterBatchReply } from './context-batch-archive.ts'
import { settleContextEntry } from './context-archive.ts'

export function beginCancellation(db: DatabaseSync, sessionId: string, id: string, generation: number, now: number, instruction?: string, watchdogReason?: string) {
  return transaction(db, () => cancelTaskInTransaction(db, sessionId, id, generation, now, { instruction, watchdogReason }))
}

export function recordOperation(db: DatabaseSync, task: TurnV2, toolCallId: string, target: string | null,
  status: 'dispatched_unknown' | 'succeeded' | 'failed', now: number,
  { confirmObserved = false, claimPermission = false, allowCancelling = false }: {
    confirmObserved?: boolean; claimPermission?: boolean; allowCancelling?: boolean
  } = {}) {
  const row = status === 'dispatched_unknown' ? db.prepare(`
    INSERT OR IGNORE INTO operation_receipts (id, turn_id, generation, tool_call_id, target_summary, status, permission_claimed, created_at_ms, updated_at_ms)
    SELECT ?, id, generation, ?, ?, ?, ?, ?, ? FROM turns WHERE id = ? AND generation = ?
      AND run_epoch = ? AND (execution_status = 'running' OR (? AND execution_status = 'cancelling'))
    ON CONFLICT(turn_id, generation, tool_call_id) DO UPDATE SET
      target_summary = coalesce(excluded.target_summary, operation_receipts.target_summary),
      permission_claimed = 1,
      updated_at_ms = excluded.updated_at_ms
    WHERE ? AND operation_receipts.status = 'dispatched_unknown'
      AND operation_receipts.permission_claimed = 0
    RETURNING *
  `).get(
    randomUUID(), toolCallId, target, status, Number(claimPermission), now, now,
    task.id, task.generation, task.runEpoch, Number(allowCancelling), Number(claimPermission && confirmObserved),
  ) : db.prepare(`
    UPDATE operation_receipts SET status = ?, updated_at_ms = ? WHERE turn_id = ? AND generation = ?
      AND tool_call_id = ? AND status = 'dispatched_unknown'
      AND EXISTS (SELECT 1 FROM turns WHERE id = operation_receipts.turn_id AND run_epoch = ?) RETURNING *
  `).get(status, now, task.id, task.generation, toolCallId, task.runEpoch)
  return row && operationReceiptFrom(row)
}

export function deleteProvisionalOperation(db: DatabaseSync, task: TurnV2, receiptId: string, toolCallId: string) {
  const row = db.prepare(`
    DELETE FROM operation_receipts
    WHERE id = ? AND turn_id = ? AND generation = ? AND tool_call_id = ?
      AND status = 'dispatched_unknown' AND permission_claimed = 0
      AND EXISTS (
        SELECT 1 FROM turns WHERE id = operation_receipts.turn_id
          AND generation = operation_receipts.generation
          AND run_epoch = ?
          AND execution_status IN ('running', 'cancelling')
      )
    RETURNING *
  `).get(receiptId, task.id, task.generation, toolCallId, task.runEpoch)
  return row && operationReceiptFrom(row)
}

export function hasOperation(db: DatabaseSync, task: TurnV2) {
  return Boolean(db.prepare('SELECT 1 FROM operation_receipts WHERE turn_id = ?').get(task.id))
}

export function hasUnknownOperation(db: DatabaseSync, task: TurnV2) {
  return Boolean(db.prepare(`
    SELECT 1 FROM operation_receipts WHERE turn_id = ? AND generation = ? AND status = 'dispatched_unknown'
  `).get(task.id, task.generation))
}

export function countUnknownOperations(db: DatabaseSync, task: TurnV2) {
  return Number(db.prepare(`
    SELECT count(*) AS count FROM operation_receipts WHERE turn_id = ? AND generation = ? AND status = 'dispatched_unknown'
  `).get(task.id, task.generation)?.count)
}

function continueSteer(db: DatabaseSync, task: TurnV2, now: number, epoch: string) {
  const rows = db.prepare(`
    SELECT rowid, id, instruction, kind FROM steer_queue
    WHERE target_turn_id = ? AND expected_generation = ? AND status = 'pending'
    ORDER BY COALESCE(source_message_seq, 9223372036854775807) ASC, created_at_ms ASC, rowid ASC
  `).all(task.id, task.generation).filter((row) => typeof row.instruction === 'string')
  if (!rows.length) return
  if (task.source === 'routine' && db.prepare(`
    SELECT 1 FROM routine_runs old JOIN routine_runs active ON active.routine_id=old.routine_id
    WHERE old.turn_id=? AND active.id<>old.id AND active.status IN ('queued','running')
  `).get(task.id)) {
    holdPendingSteers(db, task, now, undefined, '该例程已有其他执行中的任务')
    return
  }
  db.prepare(`
    UPDATE steer_queue SET status = 'dispatching', updated_at_ms = ?
    WHERE target_turn_id = ? AND expected_generation = ? AND status = 'pending'
  `).run(now, task.id, task.generation)
  const input = readTurnInput(db, task.id)
  const lastSteer = rows.filter((row) => row.kind !== 'append').at(-1)
  const isCompactSource = input.operationKind === 'compact'
  const nextInstruction = lastSteer
    ? String(lastSteer.instruction)
    : isCompactSource
      ? rows.map((row) => String(row.instruction)).join('\n')
      : input.instruction
  const successor = insertTask(db, {
    sessionId: task.sessionId, userMessageId: task.userMessageId, parentTurnId: task.id, generation: task.generation + 1,
    source: task.source, title: task.title, inputWatermarkSeq: task.inputWatermarkSeq,
    memoryRevision: task.memoryRevision, runEpoch: epoch, now,
  })
  const thread = Number(db.prepare('PRAGMA user_version').get()?.user_version) >= taskThreadsV2Version
    ? db.prepare('SELECT routing_mode, pinned_model, pinned_thought_level FROM task_threads WHERE session_id = ?').get(task.sessionId)
    : undefined
  const routing: RoutingInput = thread ? {
    routingMode: thread.routing_mode === 'pinned' ? 'pinned' : 'auto',
    pinnedModel: typeof thread.pinned_model === 'string' ? thread.pinned_model : null,
    pinnedThoughtLevel: typeof thread.pinned_thought_level === 'string' ? thread.pinned_thought_level : null,
  } : freezeModelRouting(db)
  storeTurnInput(db, successor, {
    ...input,
    routing,
    instruction: nextInstruction,
    ...(isCompactSource && { operationKind: 'message' as const }),
  })
  const consume = db.prepare("UPDATE steer_queue SET status = 'consumed', successor_turn_id = ?, updated_at_ms = ? WHERE id = ?")
  // If the predecessor never sent its delta, the preserved HOME still needs those messages.
  // Transfer their delivery to the new successor so the next hot delta contains each upload once.
  if (thread && Number(db.prepare('PRAGMA user_version').get()?.user_version) >= interactiveSubsessionVersion
    && db.prepare(`SELECT 1 FROM session_bindings b JOIN task_chain_turns c ON c.chain_id=b.chain_id
      WHERE c.turn_id=? AND b.status='ready'`).get(task.id)
    && !db.prepare(`SELECT 1 FROM session_deliveries
    WHERE turn_id=? AND state IN ('sending','committed','unknown')`).get(task.id)) {
    db.prepare(`UPDATE steer_queue SET successor_turn_id=?, updated_at_ms=? WHERE successor_turn_id=?
      AND kind='append' AND source_message_id IS NOT NULL AND status='consumed'`).run(successor.id, now, task.id)
  }
  for (const row of rows) consume.run(successor.id, now, row.id ?? null)
  const chainId = ensureTaskChain(db, successor, task.id)
  const waitsSuperseded = chainId ? supersedeTakeoverWaits(db, { chainId }, now) > 0 : false
  if (task.source === 'routine') continueRoutineRun(db, task.id, successor.id)
  return { successor, waitsSuperseded }
}

type WorkerReply = NonNullable<Parameters<typeof terminalTask>[5]>

export function canCompleteAppendedWorker(db: DatabaseSync, task: TurnV2, reply: WorkerReply) {
  if (!reply.endTurn || !(reply.text.trim() || reply.attachments.length || reply.cards?.length) || task.source !== 'worker') return false
  const pending = db.prepare(`SELECT kind, source_message_id FROM steer_queue
    WHERE target_turn_id=? AND expected_generation=? AND status='pending'`).all(task.id, task.generation)
  return pending.length > 0 && pending.every(row => row.kind === 'append' && typeof row.source_message_id === 'string')
}

export function completeAppendedWorker(db: DatabaseSync, task: TurnV2, now: number, reply: WorkerReply) {
  return transaction(db, () => {
    if (!canCompleteAppendedWorker(db, task, reply)) return
    const result = terminalTask(db, task, 'completed', now, null, reply, true)
    if (!result) return
    const first = db.prepare(`SELECT m.* FROM steer_queue q JOIN messages m ON m.id=q.source_message_id
      WHERE q.target_turn_id=? AND q.expected_generation=? AND q.status='pending' ORDER BY m.seq LIMIT 1`).get(task.id, task.generation)!
    const userMessageId = String(first.id)
    const successor = insertTask(db, { sessionId: task.sessionId, userMessageId, source: 'worker', title: task.title,
      inputWatermarkSeq: result.message!.seq + 1, memoryRevision: memoryRevision(db), runEpoch: task.runEpoch, now })
    const input = readTurnInput(db, task.id)
    storeTurnInput(db, successor, { ...input, instruction: String(first.text), attachmentIds: attachmentIdsForMessage(db, userMessageId),
      replyToMessageId: typeof first.reply_to_message_id === 'string' ? first.reply_to_message_id : undefined })
    db.prepare(`UPDATE steer_queue SET status='consumed', successor_turn_id=?, updated_at_ms=?
      WHERE target_turn_id=? AND expected_generation=? AND status='pending'`).run(successor.id, now, task.id, task.generation)
    ensureTaskChain(db, successor)
    settleContextEntry(db, task.sessionId, task.userMessageId, now)
    return { ...result, successor }
  })
}

export function canCompleteAutoDeliveredWorker(db: DatabaseSync, task: TurnV2, reply: WorkerReply, intentAllowed = true) {
  if (!intentAllowed) return false
  if (task.source !== 'worker' || reply.autoDeliverReason !== 'stale_background_after_text') return false
  if (!(reply.text.trim() || reply.attachments.length || reply.cards?.length)) return false
  const current = findTask(db, task.id)
  if (!current || current.executionStatus !== 'cancelling' || current.generation !== task.generation || current.runEpoch !== task.runEpoch) {
    return false
  }
  if (deliveryExternallyForgotten(db, task)) return false
  if (hasUnknownOperation(db, task)) return false
  const pendingSteer = db.prepare(`
    SELECT 1 FROM steer_queue WHERE target_turn_id = ? AND expected_generation = ? AND status = 'pending' LIMIT 1
  `).get(task.id, task.generation)
  return !pendingSteer
}

export function completeAutoDeliveredWorker(db: DatabaseSync, task: TurnV2, now: number, reply: WorkerReply, intentAllowed = true) {
  return transaction(db, () => {
    if (!canCompleteAutoDeliveredWorker(db, task, reply, intentAllowed)) return
    const result = terminalTask(db, task, 'completed', now, null, reply, true)
    if (!result) return
    settleContextEntry(db, task.sessionId, task.userMessageId, now)
    return { ...result, successor: undefined }
  })
}

const knownOperationTargets = new Set([
  '后台命令',
  '工作区文件',
  '删除文件或目录',
  '移动文件或目录',
  '切换执行器模式',
  '执行器工具',
  '子代理协作任务（self）',
  '子代理协作任务',
  '子代理协作消息',
  '保险库登录提交',
])

export function projectNoticeTarget(raw: string): string {
  if (knownOperationTargets.has(raw)) return raw
  if (raw.includes(' · 参数 SHA-256 ') || / · v\d+ · /u.test(raw)) return '外部服务写入'
  return '外部操作'
}

export function summarizeUnknownOperations(db: DatabaseSync, task: TurnV2) {
  const rows = db.prepare(`
    SELECT target_summary FROM operation_receipts
    WHERE turn_id = ? AND generation = ? AND status = 'dispatched_unknown'
    ORDER BY created_at_ms ASC, rowid ASC
  `).all(task.id, task.generation) as Array<{ target_summary: string | null }>
  const labels: string[] = []
  const seen = new Set<string>()
  for (const { target_summary } of rows) {
    if (typeof target_summary !== 'string' || !target_summary) continue
    const label = projectNoticeTarget(target_summary)
    if (!seen.has(label)) {
      seen.add(label)
      labels.push(label)
    }
  }
  return { total: rows.length, labels }
}

export function formatTargetSuffix(labels: readonly string[]) {
  if (!labels.length) return ''
  return labels.length <= 3
    ? `（${labels.join('、')}）`
    : `（${labels.slice(0, 3).join('、')} 等）`
}

export function formatUncertainReason({ total, labels }: { total: number; labels: readonly string[] }) {
  if (total === 0) return '执行已中断，无法确认上一轮是否完成'
  if (total === 1 && labels.length === 1) return `执行已隔离，有操作结果待核对（${labels[0]}）`
  return `执行已隔离，有 ${total} 项操作结果待核对${formatTargetSuffix(labels)}`
}

function formatSteerExcerpt(instruction: string) {
  const clean = instruction.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim()
  return clean.length > 200 ? clean.slice(0, 200) + '…' : clean
}

function heldSteerNotices(items: readonly { instruction: string; kind: 'steer' | 'append' }[], reason: string) {
  if (items.length === 1) {
    const [{ instruction, kind }] = items as [{ instruction: string; kind: 'steer' | 'append' }]
    const label = kind === 'append' ? '追加信息指令' : '改向指令'
    return `由于${reason}，你的${label}「${formatSteerExcerpt(instruction)}」已暂缓自动执行；核对后若仍需继续，可直接重发或确认。`
  }
  const details = items.map(({ instruction, kind }, index) => {
    const label = kind === 'append' ? '追加信息指令' : '改向指令'
    return `${index + 1}. ${label}「${formatSteerExcerpt(instruction)}」`
  }).join('；')
  return `由于${reason}，你提交的以下指令已暂缓自动执行：${details}；核对后若仍需继续，可直接重发或确认。`
}

function holdPendingSteers(db: DatabaseSync, task: TurnV2, now: number, message?: { id: string; text: string },
  reason?: string) {
  const rows = db.prepare(`
    SELECT instruction, kind FROM steer_queue
    WHERE target_turn_id = ? AND status = 'pending'
    ORDER BY COALESCE(source_message_seq, 9223372036854775807) ASC, created_at_ms ASC, rowid ASC
  `).all(task.id)
  if (rows.length) {
    db.prepare(`
      UPDATE steer_queue SET status = 'needs_review', updated_at_ms = ?
      WHERE target_turn_id = ? AND status = 'pending'
    `).run(now, task.id)
  }
  const items = rows.flatMap((row) => {
    const instruction = typeof row.instruction === 'string' ? row.instruction.trim() : ''
    return instruction ? [{ instruction, kind: row.kind === 'append' ? 'append' as const : 'steer' as const }] : []
  })
  if (!items.length) return
  const summary = reason === undefined ? summarizeUnknownOperations(db, task) : undefined
  const resolvedReason = reason ?? (message
    ? (summary!.total > 0 ? '上一轮存在结果待核对的操作' : '无法确认上一轮是否完成')
    : (summary!.total > 0
      ? `上一轮存在结果待核对的操作${formatTargetSuffix(summary!.labels)}`
      : '无法确认上一轮是否完成'))
  const notice = heldSteerNotices(items, resolvedReason)
  if (message) {
    const combined = `${message.text}\n${notice}`
    db.prepare('UPDATE messages SET text = ? WHERE id = ?').run(combined, message.id)
    message.text = combined
  } else {
    const noticeMessage = insertTimelineMessage(db, {
      id: randomUUID(), sessionId: task.sessionId, turnId: task.id, role: 'system', kind: 'system_notice',
      localId: null, createdAtMs: now, attachments: [], text: `${task.title}：${notice}`,
    })
    recordRouterBatchReply(db, task.sessionId, task.userMessageId, noticeMessage.id)
  }
  return items.length === 1 ? items[0]!.instruction : items.map(({ instruction }) => instruction).join('\n\n')
}

export function settleCancellation(db: DatabaseSync, task: TurnV2, now: number, epoch: string, drained: boolean, proof?: RouterCancellationProof) {
  return transaction(db, () => {
    const committed = task.source === 'router' && finishCommittedRouter(db, task, now)
    if (committed) return { ...committed, successor: undefined }
    const uncertain = !drained || hasUnknownOperation(db, task)
    const watchdogReason = findTask(db, task.id)?.reason
    if (task.source === 'router' && watchdogReason) {
      const checked = finishInterruptedRouterCheckInTransaction(db, task, now, true)
      if (checked) return { ...checked, successor: undefined }
    }
    if (watchdogReason) reconcileModelFeedback(db, task.id, 'failed', now)
    const uncertainReason = uncertain ? formatUncertainReason(summarizeUnknownOperations(db, task)) : undefined
    const reason = watchdogReason && uncertainReason
      ? `${watchdogReason}；${uncertainReason}`
      : (uncertainReason ?? watchdogReason ?? null)
    const result = terminalTask(db, task, uncertain ? 'interrupted_unknown' : watchdogReason ? 'failed' : 'cancelled',
      now, reason, undefined, true)
    if (!result) return
    if (task.source === 'router') {
      if (proof) settleCancelledRouter(db, task, proof, !uncertain && !watchdogReason)
      cancelRouterDecision(db, task, now)
    }
    const heldSteerInstruction = uncertain ? holdPendingSteers(db, task, now, result.message) : undefined
    const steered = uncertain ? undefined : continueSteer(db, task, now, epoch)
    settleContextEntry(db, task.sessionId, task.userMessageId, now)
    return {
      ...result,
      successor: steered?.successor,
      ...(steered?.waitsSuperseded && { waitsSuperseded: true }),
      ...(heldSteerInstruction !== undefined && { heldSteerInstruction }),
    }
  })
}

export function recoverPrimaryTasks(db: DatabaseSync, now: number, epoch: string) {
  transaction(db, () => {
    const abandoned = db.prepare(`
      UPDATE steer_queue SET status = 'needs_review', updated_at_ms = ? WHERE status = 'dispatching'
      RETURNING target_turn_id
    `).all(now)
    const stale = db.prepare(`
      SELECT t.* FROM turns t WHERE t.run_epoch <> ? AND t.source IN ('worker','router','routine')
        AND (t.execution_status IN ('running','cancelling') OR (t.source = 'router' AND t.execution_status = 'queued'))
      ORDER BY t.rowid
    `).all(epoch)
    for (const row of stale) {
      const task = turnV2From(row)
      if (task.source === 'router' && recoverRouterDecision(db, task, now)) continue
      if (task.executionStatus === 'cancelling' && row.heartbeat_at_ms === null && !workerDeliveryUnknown(db, task) && !hasUnknownOperation(db, task)) {
        terminalTask(db, task, 'cancelled', now, null, undefined, true)
        if (task.source === 'router') cancelRouterDecision(db, task, now)
        continueSteer(db, task, now, epoch)
        settleContextEntry(db, task.sessionId, task.userMessageId, now)
        continue
      }
      const reason = formatUncertainReason(summarizeUnknownOperations(db, task))
      const result = terminalTask(db, task, 'interrupted_unknown', now, reason, undefined, true)
      if (task.source === 'router') cancelRouterDecision(db, task, now)
      holdPendingSteers(db, task, now, result?.message)
      settleContextEntry(db, task.sessionId, task.userMessageId, now)
    }
    const confirmed = db.prepare(`
      SELECT DISTINCT t.* FROM turns t JOIN steer_queue s ON t.id = s.target_turn_id
      WHERE s.expected_generation = t.generation AND s.status = 'pending' AND t.execution_status = 'cancelled'
    `).all().map(turnV2From)
    for (const task of confirmed) {
      if (hasUnknownOperation(db, task) || workerDeliveryUnknown(db, task)) holdPendingSteers(db, task, now)
      else continueSteer(db, task, now, epoch)
      settleContextEntry(db, task.sessionId, task.userMessageId, now)
    }
    for (const row of abandoned) {
      const task = findTask(db, String(row.target_turn_id))
      if (task) settleContextEntry(db, task.sessionId, task.userMessageId, now)
    }
    if (taskChainSchemaAvailable(db)) {
      const staleRouterBindings = db.prepare(`
        SELECT b.home_scope, b.version FROM session_bindings b
        WHERE b.router_id IS NOT NULL AND b.status IN ('busy', 'draining')
          AND NOT EXISTS (
            SELECT 1 FROM turns t
            WHERE t.id = b.owner_turn_id AND t.source = 'router'
              AND t.generation = b.owner_generation AND t.run_epoch = b.owner_epoch
              AND t.execution_status = 'running'
          )
      `).all()
      for (const binding of staleRouterBindings) {
        const homeScope = String(binding.home_scope)
        db.prepare(`
          UPDATE session_deliveries
          SET state = CASE state WHEN 'sending' THEN 'unknown' ELSE 'abandoned' END
          WHERE home_scope = ? AND state IN ('prepared', 'sending')
        `).run(homeScope)
        db.prepare(`
          UPDATE session_bindings
          SET status = 'invalid', invalidation_reason = coalesce(invalidation_reason, 'router_interrupted'),
            version = version + 1, owner_turn_id = NULL, owner_generation = NULL, owner_epoch = NULL
          WHERE home_scope = ? AND version = ?
        `).run(homeScope, Number(binding.version))
      }
    }
  })
}

export const routerWatchdogTimeoutMs = 180_000
export const workerWatchdogTimeoutMs = 15 * 60 * 1000
export const workerExtendedSilenceTimeoutMs = 60 * 60 * 1000
export const workerStaleAfterTextGraceMs = 3 * 60 * 1000

export function hasExpiredPermission(db: DatabaseSync, turnId: string, now: number) {
  return Boolean(db.prepare(`
    SELECT 1 FROM permission_requests p
    WHERE p.turn_id = ? AND (p.status = 'expired' OR (p.status = 'pending' AND p.expires_at_ms <= ?))
    LIMIT 1
  `).get(turnId, now))
}

export function hasActivePendingPermission(db: DatabaseSync, turnId: string, now: number) {
  return Boolean(db.prepare(`
    SELECT 1 FROM permission_requests p
    WHERE p.turn_id = ? AND p.status = 'pending' AND p.expires_at_ms > ?
    LIMIT 1
  `).get(turnId, now))
}

export function stalledTasks(db: DatabaseSync, sessionId: string, now: number, cutoff: number, preparationMs = 0) {
  return db.prepare(`
    SELECT t.* FROM turns t WHERE (t.session_id = ? OR EXISTS (
      SELECT 1 FROM task_threads WHERE session_id = t.session_id AND primary_session_id = ?
    )) AND t.source IN ('worker','routine','router') AND t.execution_status = 'running'
      AND CASE WHEN t.source = 'router' THEN coalesce((
        SELECT c.deadline_ms + ? FROM router_checks c WHERE c.router_turn_id = t.id AND c.state <> 'done'
      ), t.started_at_ms + ? + ?) <= ?
      ELSE t.heartbeat_at_ms <= ? OR EXISTS (
        SELECT 1 FROM permission_requests p WHERE p.turn_id = t.id
        AND p.status IN ('pending','expired') AND p.expires_at_ms <= ?
      ) END
  `).all(sessionId, sessionId, routerCheckWatchdogGraceMs, routerWatchdogTimeoutMs, preparationMs, now, cutoff, now).map(turnV2From)
}
