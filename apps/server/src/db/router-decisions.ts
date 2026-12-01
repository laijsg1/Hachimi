import { replyPreviewLimit } from '@hachimi/protocol'
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { transaction } from './database.ts'
import { liveRouter, readRouterDecision } from './router-owner.ts'
import { hasControlContext, intentSources, readRouterIntentInputInTransaction } from './router-intent-input.ts'
import type { RouterIntentInput } from './router-intent-input.ts'
import { closeRouterCheckInTransaction, hasActiveRouterCheck, readCheckInput, readRouterCheck, registerRouterFallbackInTransaction } from './router-checks.ts'
import type { CheckVerdict, RouterProposal } from './router-checks.ts'
import { matchesWorker, normalizeSteerInstruction, validateTarget } from '../router-control.ts'
import type { RouterControl } from '../router-control.ts'

import { readFrozenContext } from './primary-read.ts'
import { openingText } from './opening-text.ts'
import { appendOpening, findTask, readTurnInput, terminalTask } from './primary-tasks.ts'
import { cancelTaskInTransaction } from './task-cancellation.ts'
import { createTaskThreadInTransaction } from './task-thread-admission.ts'
import { findRouterBatch } from './router-batches.ts'
import { dispatchInTransaction } from './worker-dispatches.ts'
import type { DispatchInput } from './worker-dispatches.ts'

export { liveRouter, readRouterDecision } from './router-owner.ts'

type Dispatch = { action: 'dispatch_worker' | 'fallback_dispatch'; callId: string; input: DispatchInput; opening: string }
type OpenThread = { action: 'open_task_thread'; callId: string; title: string; initialBrief: string; cwd?: string }
type Mutation = Dispatch | (RouterProposal & { sourceMessageId?: string }) | OpenThread
type ThreadOptions = {
  directory: (cwd: string) => { cwd: string; branchLabel: string | null }
  desktopEnabled: boolean
  maxPromptBytes: number
  allowDispatch?: boolean
}
type DispatchOptions = ThreadOptions | { allowDispatch?: boolean }
type Action = Mutation['action'] | 'ask_clarification' | 'direct_reply'
type ToolResult = { sessionId: string; anchorMessageId: string } | { workerTurnId: string } | { turnId: string; generation: number; status: 'cancelling' }
type Recorded = { callId: string; dispatchKey?: string; digest: string; result: ToolResult; sourceMessageId?: string }
type Effects = {
  result: ToolResult
  thread?: Extract<ReturnType<typeof createTaskThreadInTransaction>, { result: 'created' }>
  worker?: TurnV2
  receipt?: NonNullable<ReturnType<typeof appendOpening>>
  cancellation?: NonNullable<ReturnType<typeof cancelTaskInTransaction>>
}

export const clarification = '请引用要操作的任务消息，或确认任务 ID、代次和具体改向指令后重试。'

export function insertRouterDecision(db: DatabaseSync, task: TurnV2, allowFallback: boolean, now: number) {
  db.prepare(`
    INSERT INTO router_decisions (router_turn_id, origin_user_message_id, allow_fallback_dispatch, updated_at_ms)
    VALUES (?, ?, ?, ?) ON CONFLICT(router_turn_id) DO NOTHING
  `).run(task.id, task.userMessageId, Number(allowFallback), now)
}

function recordDecision(db: DatabaseSync, task: TurnV2, action: Action, now: number, target?: TurnV2, result?: Recorded) {
  const { changes } = db.prepare(`
    UPDATE router_decisions SET phase = 'committed', committed_action = ?, target_turn_id = ?,
      target_generation = ?, action_result_json = ?, updated_at_ms = ?
    WHERE router_turn_id = ? AND origin_user_message_id = ? AND phase = 'pending'
  `).run(action, target?.id ?? null, target?.generation ?? null, result ? JSON.stringify(result) : null,
    now, task.id, task.userMessageId)
  if (changes !== 1) throw new Error('Router 决策已变更')
}

function failDecision(db: DatabaseSync, task: TurnV2, now: number) {
  db.prepare("UPDATE router_decisions SET phase = 'failed', updated_at_ms = ? WHERE router_turn_id = ? AND phase = 'pending'")
    .run(now, task.id)
}

export function setRouterDispatch(db: DatabaseSync, task: TurnV2, allowed: boolean, now: number) {
  return transaction(db, () => {
    if (!liveRouter(db, task) || hasActiveRouterCheck(db, task.id)) return
    db.prepare("UPDATE router_decisions SET allow_fallback_dispatch = ?, updated_at_ms = ? WHERE router_turn_id = ? AND origin_user_message_id = ? AND phase = 'pending'")
      .run(Number(allowed), now, task.id, task.userMessageId)
  })
}

export function clarifyRouterDecision(db: DatabaseSync, task: TurnV2, now: number) {
  return transaction(db, () => clarifyRouterDecisionInTransaction(db, task, now))
}

export function clarifyRouterDecisionInTransaction(db: DatabaseSync, task: TurnV2, now: number) {
  if (!liveRouter(db, task) || hasActiveRouterCheck(db, task.id) || readRouterDecision(db, task.id)?.phase !== 'pending') return
  db.prepare('UPDATE router_decisions SET allow_fallback_dispatch = 0 WHERE router_turn_id = ?').run(task.id)
  recordDecision(db, task, 'ask_clarification', now)
}

export function mutationKey(mutation: Mutation) {
  const { action, callId } = mutation
  const dispatchKey = action === 'open_task_thread' ? action : 'input' in mutation ? mutation.input.dispatchKey : undefined
  const parameters = mutation.action === 'open_task_thread' ? [mutation.title, mutation.initialBrief, mutation.cwd ?? null] : 'input' in mutation
    ? [mutation.input.title, mutation.input.instruction, mutation.input.attachmentIds ?? null, mutation.input.desktop ?? null]
    : [mutation.turnId, mutation.generation, mutation.instruction ?? null]
  const digest = createHash('sha256').update(JSON.stringify([action, dispatchKey, parameters])).digest('hex')
  return { callId, dispatchKey, digest }
}

function replay(row: ReturnType<typeof readRouterDecision>, mutation: Mutation): Effects | undefined {
  if (row?.phase !== 'committed' || typeof row.action_result_json !== 'string') return
  const previous = JSON.parse(row.action_result_json) as Recorded
  const key = mutationKey(mutation)
  if (previous.callId !== key.callId && (!key.dispatchKey || previous.dispatchKey !== key.dispatchKey)) return
  if (previous.digest !== key.digest) return
  return { result: previous.result }
}

function hasAssistantMessage(db: DatabaseSync, task: TurnV2) {
  return Boolean(db.prepare("SELECT 1 FROM messages WHERE turn_id = ? AND role = 'assistant'").get(task.id))
}

export function commitRouterMutationInTransaction(db: DatabaseSync, task: TurnV2, mutation: Mutation, now: number, options?: DispatchOptions): Effects | undefined {
  const live = liveRouter(db, task)
  if (!live || hasActiveRouterCheck(db, task.id)) return
  const decision = readRouterDecision(db, task.id)
  if (decision?.origin_user_message_id !== live.userMessageId) return
  if (decision.phase !== 'pending') return replay(decision, mutation)
  const key = mutationKey(mutation)
  const threads = options && 'directory' in options ? options : undefined
  if (mutation.action === 'open_task_thread') {
    if (!threads || options?.allowDispatch === false) return
    const project = mutation.cwd && threads.directory(mutation.cwd)
    const entry = createTaskThreadInTransaction(db, live.sessionId, {
      title: mutation.title, localId: live.id, cwd: mutation.cwd, fromMessageId: live.userMessageId,
    }, { now, runEpoch: live.runEpoch, desktopEnabled: threads.desktopEnabled, maxPromptBytes: threads.maxPromptBytes }, {
      key: 'router:' + live.id, brief: mutation.initialBrief, watermark: live.inputWatermarkSeq,
      branchLabel: project ? project.branchLabel : undefined,
    }, project ? project.cwd : undefined)
    if (entry.result !== 'created' && entry.result !== 'existing') return
    const { sessionId, anchorMessageId } = entry.taskThread
    const result = { sessionId, anchorMessageId }
    recordDecision(db, live, mutation.action, now, entry.turn, { ...key, result })
    return { result, ...(entry.result === 'created' && { thread: entry }) }
  }
  if ('input' in mutation) {
    if (options?.allowDispatch === false) return
    if (mutation.action === 'fallback_dispatch' && !canCommitFallback(db, task, decision.allow_fallback_dispatch)) return
    const worker = dispatchInTransaction(db, live, mutation.callId, mutation.input, now)
    if (!worker) return
    const opening = Array.from(mutation.opening.trim()).slice(0, replyPreviewLimit).join('')
    const batch = findRouterBatch(db, live.sessionId, live.userMessageId)
    const receipt = (batch?.count ?? 0) > 1 ? undefined : appendOpening(db, live, opening || openingText(readTurnInput(db, live.id)), now)
    const result = { workerTurnId: worker.id }
    recordDecision(db, live, mutation.action, now, worker, { ...key, result })
    return { result, worker, receipt }
  }
  if (mutation.action === 'steer_worker' ? !mutation.instruction?.trim() : mutation.instruction !== undefined) return
  const target = findTask(db, mutation.turnId)
  if (!target || target.runEpoch !== live.runEpoch || !['queued', 'running'].includes(target.executionStatus)) return
  if (mutation.sourceMessageId) {
    const input = readRouterIntentInputInTransaction(db, live)
    if (!input || validateTarget(input, { ...mutation, intent: mutation.action === 'stop_worker' ? 'stop' : 'steer' }) === 'blocked') return
  } else {
    const reference = readFrozenContext(db, live.id).replyTo?.activeWorker
    if (reference && (reference.id !== mutation.turnId || reference.generation !== mutation.generation)) return
    if ((findRouterBatch(db, live.sessionId, live.userMessageId)?.count ?? 0) > 1) return
  }
  const cancellation = cancelTaskInTransaction(db, live.sessionId, mutation.turnId, mutation.generation, now,
    { instruction: mutation.instruction, workerOnly: true })
  if (!cancellation) return
  const result = { turnId: cancellation.task.id, generation: cancellation.task.generation, status: 'cancelling' as const }
  recordDecision(db, live, mutation.action, now, cancellation.task, { ...key, result, sourceMessageId: mutation.sourceMessageId })
  return { result, cancellation }
}

export function commitRouterMutation(db: DatabaseSync, task: TurnV2, mutation: Mutation, now: number, options?: DispatchOptions) {
  return transaction(db, () => commitRouterMutationInTransaction(db, task, mutation, now, options))
}

function finishCommitted(db: DatabaseSync, task: TurnV2, action: unknown, now: number, text: string) {
  const reply = action === 'stop_worker' ? '已提交停止请求。'
    : action === 'steer_worker' ? '已提交改向请求。'
      : action === 'ask_clarification' ? clarification : action === 'open_task_thread' ? text.trim() : ''
  return terminalTask(db, task, 'completed', now, null, reply ? { text: reply, attachments: [] } : undefined)
}

type FinishOptions = {
  status: 'completed' | 'cancelled' | 'failed' | 'interrupted_unknown'; text: string; fallback: boolean; timedOut: boolean
  directAdmission?: boolean
}
const verifiedFinish: FinishOptions = { status: 'failed', text: '', fallback: false, timedOut: false }

function canCommitFallback(db: DatabaseSync, task: TurnV2, allowed: unknown) {
  if (allowed !== 1 || hasAssistantMessage(db, task)) return false
  const check = readRouterCheck(db, task)
  if (check) return check.state === 'done' && check.cause === 'fallback' && check.verdict === 'unrelated'
  const input = readRouterIntentInputInTransaction(db, task, [], true)
  return input && !hasControlContext(input)
}

export function finishRouterDecision(db: DatabaseSync, task: TurnV2, now: number, options: FinishOptions) {
  return transaction(db, () => finishRouterDecisionInTransaction(db, task, now, options))
}

export function finishRouterDecisionInTransaction(db: DatabaseSync, task: TurnV2, now: number, options: FinishOptions) {
  if (!liveRouter(db, task) || hasActiveRouterCheck(db, task.id)) return
  const decision = readRouterDecision(db, task.id)
  if (decision?.phase === 'committed') {
    return { settlement: finishCommitted(db, task, decision.committed_action, now, options.text) }
  }
  if (decision?.phase === 'pending' && options.status === 'completed' && options.text.trim()) {
    recordDecision(db, task, 'direct_reply', now)
    return { settlement: terminalTask(db, task, 'completed', now, null, { text: options.text, attachments: [] }) }
  }
  if (decision?.phase === 'pending' && options.fallback && decision.allow_fallback_dispatch === 1) {
    const { instruction, attachmentIds } = readTurnInput(db, task.id)
    const key = options.directAdmission ? 'direct' : 'fallback'
    const batch = findRouterBatch(db, task.sessionId, task.userMessageId)
    const brief = (batch?.count ?? 0) > 1 ? '按顺序处理本轮全部认证用户消息和各自附件。' : instruction
    const dispatch = commitRouterMutationInTransaction(db, task, {
      action: 'fallback_dispatch', callId: key, opening: '',
      input: { dispatchKey: key, title: '后台任务', instruction: brief, attachmentIds },
    }, now)
    if (dispatch?.worker) return { dispatch, settlement: terminalTask(db, task, 'completed', now, null) }
  }
  failDecision(db, task, now)
  const reason = decision?.allow_fallback_dispatch === 0 ? clarification
    : options.timedOut ? '协调超时，请重试。' : '协调未能完成，请重试。'
  return { settlement: terminalTask(db, task, options.status === 'cancelled' && !options.timedOut ? 'cancelled' : 'failed', now, reason) }
}

export function finishRouterFault(db: DatabaseSync, task: TurnV2, now: number, options: FinishOptions,
  observed: RouterIntentInput | undefined, released: boolean) {
  return transaction(db, () => finishRouterFaultInTransaction(db, task, now, options, observed, released))
}

export function finishRouterFaultInTransaction(db: DatabaseSync, task: TurnV2, now: number, options: FinishOptions,
  observed: RouterIntentInput | undefined, released: boolean) {
  if (!liveRouter(db, task) || readRouterDecision(db, task.id)?.phase !== 'pending') {
    return { result: finishRouterDecisionInTransaction(db, task, now, options) }
  }
  if (hasActiveRouterCheck(db, task.id)) return { verify: true }
  const source = readRouterIntentInputInTransaction(db, task, observed?.activeWorkers, true)
  if (source && hasControlContext(source) && registerRouterFallbackInTransaction(db, task, source, now)) return { verify: true }
  return { result: finishRouterDecisionInTransaction(db, task, now, { ...options, fallback: released && options.fallback }) }
}

type VerificationResult = { outcome: 'control'; control: RouterControl } | { outcome: Exclude<CheckVerdict, 'stop' | 'steer' | 'cancelled'> }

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
    const source = clean && control && intentSources(clean).find((source) => clean.version === 1 || source.sourceMessageId === control.sourceMessageId)
    const action = control?.intent === 'stop' ? 'stop_worker' : 'steer_worker'
    if (verdict === 'stop' || verdict === 'steer') {
      if (!control || !current || !clean || !clean.activeWorkers.some((worker) => matchesWorker(worker, control))
        || validateTarget(current, control) === 'blocked'
        || (control.intent === 'steer' && (!control.instruction || !source?.originUserText.includes(control.instruction)))
        || (row.cause === 'proposal' && (row.action !== action || row.target_id !== control.turnId
          || row.target_gen !== control.generation
          || normalizeSteerInstruction(row.instruction ?? '') !== normalizeSteerInstruction(control.instruction ?? '')))) verdict = 'blocked'
    }
    if (verdict === 'unrelated' && row.cause === 'fallback' && current?.activeWorkers.some((worker) =>
      !clean?.activeWorkers.some((previous) => matchesWorker(previous, worker)))) verdict = 'blocked'
    if (!closeRouterCheckInTransaction(db, task, verdict, now, options.lease)) return
    if (control && (verdict === 'stop' || verdict === 'steer')) {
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
    clarifyRouterDecisionInTransaction(db, task, now)
    return { result: finishRouterDecisionInTransaction(db, task, now, verifiedFinish) }
  })
}

export function finishCommittedRouter(db: DatabaseSync, task: TurnV2, now: number) {
  const decision = readRouterDecision(db, task.id)
  if (decision?.phase === 'committed') {
    closeRouterCheckInTransaction(db, task, 'cancelled', now)
    return finishCommitted(db, task, decision.committed_action, now, '')
  }
}

export function recoverRouterDecision(db: DatabaseSync, task: TurnV2, now: number) {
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
  if (batch?.started) {
    failDecision(db, task, now)
    terminalTask(db, task, 'failed', now, '协调中断，请重试。')
    return true
  }
  if (batch || (task.executionStatus === 'queued' && readFrozenContext(db, task.id).routerBatch && !db.prepare(
    'SELECT 1 FROM turns WHERE id = ? AND heartbeat_at_ms IS NOT NULL',
  ).get(task.id))) {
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
  return finishCommitted(db, task, 'ask_clarification', now, '')
}

export function finishInterruptedRouterCheck(db: DatabaseSync, task: TurnV2, now: number) {
  return transaction(db, () => finishInterruptedRouterCheckInTransaction(db, task, now))
}

export function cancelRouterDecision(db: DatabaseSync, task: TurnV2, now: number) {
  closeRouterCheckInTransaction(db, task, 'cancelled', now)
  failDecision(db, task, now)
}
