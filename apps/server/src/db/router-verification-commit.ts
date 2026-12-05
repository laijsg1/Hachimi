import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { transaction } from './database.ts'
import { failDecision, liveRouter, readRouterDecision, recordDecision } from './router-owner.ts'
import { intentSources, readRouterIntentInputInTransaction } from './router-intent-input.ts'
import type { RouterIntentInput } from './router-intent-input.ts'
import { closeRouterCheckInTransaction, hasActiveRouterCheck, readCheckInput, readRouterCheck } from './router-checks.ts'
import type { CheckVerdict } from './router-checks.ts'
import { actionForIntent, matchesWorker, validateTarget } from '../router-control.ts'
import type { RouterControl } from '../router-control.ts'
import { routerDeliveryPossiblySent, settleRouterDelivery } from './router-sessions.ts'
import { readFrozenContext } from './primary-read.ts'
import { workerStopWatermark } from './task-cancellation.ts'
import { findTask, terminalTask } from './primary-tasks.ts'
import { findRouterBatch } from './router-batches.ts'
import {
  clarification, clarifyRouterDecisionInTransaction, commitRouterMutationInTransaction,
  finishCommitted, finishRouterDecisionInTransaction,
} from './router-decisions.ts'

const verifiedFinish = { status: 'failed', text: '', fallback: false, timedOut: false } as const
type VerificationResult = { outcome: 'control'; control: RouterControl } | { outcome: Exclude<CheckVerdict, 'stop' | 'steer' | 'append' | 'cancelled'> }

function instructionSources(clean: RouterIntentInput, control: RouterControl) {
  if (control.additions !== undefined) {
    if (validateTarget(clean, control) !== 'blocked') return control.additions.map(({ sourceMessageId }) => sourceMessageId)
    return
  }
  const source = intentSources(clean).find((item) => clean.version === 1 || item.sourceMessageId === control.sourceMessageId)
  if (control.instruction && source?.originUserText.includes(control.instruction)) return [source.sourceMessageId]
}

export function finishRouterVerification(db: DatabaseSync, task: TurnV2, now: number, options: {
  decision: VerificationResult; lease?: string; fallback: boolean
}) {
  return transaction(db, () => {
    if (!liveRouter(db, task) || readRouterDecision(db, task.id)?.phase !== 'pending') return
    const row = readRouterCheck(db, task)
    if (!row || (options.lease ? row.state !== 'verifying' || row.lease !== options.lease
      : row.state !== 'draining' || options.decision.outcome !== 'failed')) return
    const { decision } = options
    const clean = readCheckInput(row)
    const current = readRouterIntentInputInTransaction(db, task)
    const sameOrigin = clean && current && clean.version === current.version
      && JSON.stringify(intentSources(clean)) === JSON.stringify(intentSources(current))
    let verdict: CheckVerdict = !clean || (options.lease && now >= row.deadline_ms) ? 'failed'
      : !sameOrigin ? 'blocked' : decision.outcome === 'control' ? decision.control.intent : decision.outcome
    const control = decision.outcome === 'control' ? decision.control : undefined
    const action = control && actionForIntent(control.intent)
    if (verdict === 'stop' || verdict === 'steer' || verdict === 'append') {
      if (!control || !action || !current || !clean || !clean.activeWorkers.some((worker) => matchesWorker(worker, control))
        || validateTarget(current, control) === 'blocked'
        || (row.cause === 'proposal' && (row.action !== action || row.target_id !== control.turnId
          || row.target_gen !== control.generation))) verdict = 'blocked'
    }
    if ((verdict === 'steer' || verdict === 'append') && control && clean) {
      const sourceIds = instructionSources(clean, control)
      const watermark = workerStopWatermark(db, control.turnId)
      const lookup = db.prepare('SELECT seq FROM messages WHERE id=? AND session_id=?')
      if (!sourceIds?.every((id) => Number(lookup.get(id, task.sessionId)?.seq) > watermark)) verdict = 'blocked'
    }
    if (verdict === 'unrelated' && row.cause === 'fallback' && current?.activeWorkers.some((worker) =>
      !clean?.activeWorkers.some((previous) => matchesWorker(previous, worker)))) verdict = 'blocked'
    if (!closeRouterCheckInTransaction(db, task, verdict, now, options.lease)) return
    // D decides from a fresh, authenticated view. The earlier model history did not contain this verdict.
    settleRouterDelivery(db, task, verdict === 'failed' && !options.lease ? 'unknown' : 'invalid')
    if (control && action && (verdict === 'stop' || verdict === 'steer' || verdict === 'append')) {
      const committed = commitRouterMutationInTransaction(db, task, {
        action, callId: row.call_id ?? 'verified-control-fallback', ...control,
      }, now)
      if (committed?.cancellation) {
        return { cancellation: committed.cancellation, result: finishRouterDecisionInTransaction(db, task, now, verifiedFinish) }
      }
      throw new Error('已核验的 Router 控制提交失败')
    }
    if (row.cause === 'fallback' && verdict === 'unrelated' && options.fallback) {
      db.prepare('UPDATE router_decisions SET allow_fallback_dispatch = 1 WHERE router_turn_id = ?').run(task.id)
      return { result: finishRouterDecisionInTransaction(db, task, now, { ...verifiedFinish, fallback: true }) }
    }
    const clarificationReply = row.cause === 'fallback' && verdict === 'failed'
      ? '协调未能完成，请重试或使用停止按钮'
      : undefined
    clarifyRouterDecisionInTransaction(db, task, now, clarificationReply)
    return { result: finishRouterDecisionInTransaction(db, task, now, verifiedFinish) }
  })
}

export function finishCommittedRouter(db: DatabaseSync, task: TurnV2, now: number) {
  const decision = readRouterDecision(db, task.id)
  if (decision?.phase === 'committed') {
    closeRouterCheckInTransaction(db, task, 'cancelled', now)
    settleRouterDelivery(db, task, 'unknown')
    return finishCommitted(db, task, decision.committed_action, now, '', decision.action_result_json)
  }
}

export function recoverRouterDecision(db: DatabaseSync, task: TurnV2, now: number) {
  const possiblySent = routerDeliveryPossiblySent(db, task)
  settleRouterDelivery(db, task, 'unknown', true)
  if (finishCommittedRouter(db, task, now)) return true
  if (task.executionStatus === 'cancelling') {
    if (!hasActiveRouterCheck(db, task.id)) return false
    if (task.reason && finishInterruptedRouterCheckInTransaction(db, task, now, true)) return true
    cancelRouterDecision(db, task, now)
    terminalTask(db, task, 'cancelled', now, null)
    return true
  }
  if (finishInterruptedRouterCheckInTransaction(db, task, now)) return true
  const decision = readRouterDecision(db, task.id)
  const batch = findRouterBatch(db, task.sessionId, task.userMessageId)
  const ownBatch = batch?.leaderId === task.id ? batch : undefined
  if (possiblySent || ownBatch?.started) {
    failDecision(db, task, now)
    terminalTask(db, task, 'failed', now, '协调中断，请重试。')
    return true
  }
  if (ownBatch || (task.executionStatus === 'queued' && readFrozenContext(db, task.id).routerBatch && !db.prepare(
    'SELECT 1 FROM turns WHERE id = ? AND heartbeat_at_ms IS NOT NULL',
  ).get(task.id))) {
    if (task.executionStatus === 'running') db.prepare("UPDATE turns SET execution_status = 'queued' WHERE id = ?").run(task.id)
    return true
  }
  const isHandback = Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 21
    && Boolean(db.prepare('SELECT 1 FROM worker_handbacks WHERE router_turn_id = ?').get(task.id))
  if (isHandback) {
    if (task.executionStatus === 'running') db.prepare("UPDATE turns SET execution_status = 'queued' WHERE id = ?").run(task.id)
    return true
  }
  if (decision?.phase === 'pending' && decision.allow_fallback_dispatch === 0) {
    if (task.executionStatus === 'queued') db.prepare("UPDATE turns SET execution_status = 'running' WHERE id = ?").run(task.id)
    failDecision(db, task, now)
    terminalTask(db, task, 'failed', now, clarification)
  } else if (task.executionStatus === 'running') {
    if (!decision && db.prepare('SELECT 1 FROM worker_dispatches WHERE router_turn_id = ?').get(task.id)) {
      terminalTask(db, task, 'completed', now, null)
    } else db.prepare("UPDATE turns SET execution_status = 'queued' WHERE id = ?").run(task.id)
  }
  return true
}

export function finishInterruptedRouterCheckInTransaction(db: DatabaseSync, task: TurnV2, now: number, watchdog = false) {
  const owner = watchdog ? findTask(db, task.id) : liveRouter(db, task)
  if (!owner || owner.source !== 'router' || owner.sessionId !== task.sessionId || owner.userMessageId !== task.userMessageId
    || owner.generation !== task.generation || owner.runEpoch !== task.runEpoch
    || (watchdog && owner.executionStatus !== 'cancelling')) return
  if (!closeRouterCheckInTransaction(db, task, 'failed', now)) return
  recordDecision(db, task, 'ask_clarification', now)
  settleRouterDelivery(db, task, 'unknown')
  return finishCommitted(db, task, 'ask_clarification', now, '')
}

export function finishInterruptedRouterCheck(db: DatabaseSync, task: TurnV2, now: number) {
  return transaction(db, () => finishInterruptedRouterCheckInTransaction(db, task, now))
}

export function cancelRouterDecision(db: DatabaseSync, task: TurnV2, now: number) {
  settleRouterDelivery(db, task, 'unknown')
  closeRouterCheckInTransaction(db, task, 'cancelled', now)
  failDecision(db, task, now)
}
