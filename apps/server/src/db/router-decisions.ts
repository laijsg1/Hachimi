import { deliveryExternallyForgotten } from './memory-privacy.ts'
import { settleRouterDelivery } from './router-sessions.ts'
import { replyPreviewLimit } from '@hachimi/protocol'
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AttachmentV2, MessageCard, MessageCardState, MessageV2, TaskThread, TurnV2 } from '@hachimi/protocol'
import type { ModelTierDiagnostic, ResolvedModelTier, RouterFailureCause } from '../observability-types.ts'
import { transaction } from './database.ts'
import { failDecision, liveRouter, readRouterDecision, recordDecision } from './router-owner.ts'
import { hasControlContext, readRouterIntentInputInTransaction } from './router-intent-input.ts'
import type { RouterIntentInput } from './router-intent-input.ts'
import { hasActiveRouterCheck, readRouterCheck, registerRouterFallbackInTransaction } from './router-checks.ts'
import type { AppendAddition } from '../router-control.ts'
import { intentForAction, resolveAppendAdditions, validateTarget } from '../router-control.ts'

import { readFrozenContext } from './primary-read.ts'
import { openingText } from './opening-text.ts'
import { appendOpening, findTask, readTurnInput, terminalTask } from './primary-tasks.ts'
import { cancelTaskInTransaction, workerStopWatermark } from './task-cancellation.ts'
import { admitTaskThreadMessageInTransaction, createTaskThreadInTransaction } from './task-thread-admission.ts'
import { findTaskThread, resolveRecommendedThreadConfig } from './task-threads.ts'
import type { ResolvedCheckinsEvent } from './subsession-supervisor.ts'
import { findRouterBatch, routerBatchSources } from './router-batches.ts'
import { readRouterHandback } from './worker-handbacks.ts'
import { dispatchInTransaction } from './worker-dispatches.ts'
import type { DispatchInput } from './worker-dispatches.ts'

export { insertRouterDecision, liveRouter, readRouterDecision } from './router-owner.ts'

type Dispatch = { action: 'dispatch_worker' | 'fallback_dispatch'; callId: string; input: DispatchInput; opening: string }
type OpenThread = {
  action: 'open_task_thread'
  callId: string
  title: string
  initialBrief: string
  cwd?: string
  model?: string
  effort?: 'low' | 'medium' | 'high' | 'max'
  complexityScore?: number
}
type ReplyThread = { action: 'reply_task_thread'; callId: string; sessionId: string; message: string; reason?: string }
type ControlMutation = {
  action: 'stop_worker' | 'steer_worker' | 'append_worker'
  callId: string
  turnId: string
  generation: number
  instruction?: string
  sourceMessageId?: string
  additions?: readonly AppendAddition[]
}
type Mutation = Dispatch | ControlMutation | OpenThread | ReplyThread
type ThreadOptions = {
  directory: (cwd: string) => { cwd: string; branchLabel: string | null }
  desktopEnabled: boolean
  maxPromptBytes: number
  allowDispatch?: boolean
}
type DispatchOptions = ThreadOptions | { allowDispatch?: boolean }
type ToolResult =
  | {
    sessionId: string
    anchorMessageId: string
    launchState?: 'pending' | 'started'
    recommendedModel?: string
    recommendedEffort?: string
  }
  | { sessionId: string; turnId: string; messageId: string; status: 'forwarded' }
  | { workerTurnId: string }
  | { turnId: string; generation: number; status: 'cancelling' }
type Recorded = { callId: string; dispatchKey?: string; digest: string; result: ToolResult; sourceMessageId?: string }
type Effects = {
  result: ToolResult
  thread?: { result: 'created'; taskThread: TaskThread; anchor: MessageV2; turn: TurnV2 | null; message: MessageV2 | null }
  replyThread?: {
    sessionId: string
    title: string
    turn: TurnV2
    message: MessageV2
    cancellation?: NonNullable<ReturnType<typeof cancelTaskInTransaction>>
    waitsSuperseded?: boolean
    resolvedCheckins?: ResolvedCheckinsEvent
    staleCards?: Array<{ sessionId: string; messageId: string; cardStates: MessageCardState[] }>
  }
  worker?: TurnV2
  receipt?: NonNullable<ReturnType<typeof appendOpening>>
  cancellation?: NonNullable<ReturnType<typeof cancelTaskInTransaction>>
}

export const clarification = '请引用要操作的任务消息，或确认任务 ID、代次和具体改向指令后重试。'
export const droppedStopNotice = '停止没有执行，请用停止按钮'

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

export function clarifyRouterDecisionInTransaction(db: DatabaseSync, task: TurnV2, now: number, reply?: string) {
  if (!liveRouter(db, task) || hasActiveRouterCheck(db, task.id) || readRouterDecision(db, task.id)?.phase !== 'pending') return
  db.prepare('UPDATE router_decisions SET allow_fallback_dispatch = 0 WHERE router_turn_id = ?').run(task.id)
  recordDecision(db, task, 'ask_clarification', now, undefined, reply ? { reply } : undefined)
}

function parseActionResult(json: unknown): Record<string, unknown> | undefined {
  if (typeof json !== 'string') return
  try {
    const parsed: unknown = JSON.parse(json)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined
  } catch { return }
}

export function noteDroppedStopAfterDispatch(db: DatabaseSync, task: TurnV2, now: number) {
  return transaction(db, () => {
    if (!liveRouter(db, task)) return false
    const decision = readRouterDecision(db, task.id)
    if (decision?.origin_user_message_id !== task.userMessageId || decision.phase !== 'committed') return false
    if (decision.committed_action !== 'dispatch_worker' && decision.committed_action !== 'open_task_thread' && decision.committed_action !== 'reply_task_thread') return false
    const current = parseActionResult(decision.action_result_json) ?? {}
    if (current.droppedStop === true) return true
    db.prepare("UPDATE router_decisions SET action_result_json = ?, updated_at_ms = ? WHERE router_turn_id = ? AND phase = 'committed'")
      .run(JSON.stringify({ ...current, droppedStop: true }), now, task.id)
    return true
  })
}

export function mutationKey(mutation: Mutation) {
  const { action, callId } = mutation
  const dispatchKey = action === 'open_task_thread' || action === 'reply_task_thread'
    ? action
    : 'input' in mutation ? mutation.input.dispatchKey : undefined
  const parameters: unknown[] = mutation.action === 'open_task_thread'
    ? [mutation.title, mutation.initialBrief, mutation.cwd ?? null, mutation.model ?? null, mutation.effort ?? null, mutation.complexityScore ?? null]
    : mutation.action === 'reply_task_thread'
      ? [mutation.sessionId, mutation.message]
      : 'input' in mutation
        ? [mutation.input.title, mutation.input.instruction, mutation.input.attachmentIds ?? null, mutation.input.desktop ?? null,
          mutation.input.chainId ?? null, mutation.input.continueTurnId ?? null]
        : [mutation.turnId, mutation.generation, mutation.instruction ?? null]
  if ('additions' in mutation && mutation.additions) parameters.push(mutation.additions.map(({ sourceMessageId, instruction }) => [sourceMessageId, instruction]))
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
    const recommended = resolveRecommendedThreadConfig(db, {
      model: mutation.model,
      effort: mutation.effort,
      complexityScore: mutation.complexityScore,
    })
    const entry = createTaskThreadInTransaction(db, live.sessionId, {
      title: mutation.title, localId: live.id, cwd: mutation.cwd, fromMessageId: live.userMessageId,
    }, { now, runEpoch: live.runEpoch, desktopEnabled: threads.desktopEnabled, maxPromptBytes: threads.maxPromptBytes, deferStart: true }, {
      key: 'router:' + live.id, brief: mutation.initialBrief, watermark: live.inputWatermarkSeq,
      branchLabel: project ? project.branchLabel : undefined,
    }, project ? project.cwd : undefined)
    if (entry.result !== 'created' && entry.result !== 'existing') return
    const { sessionId, anchorMessageId } = entry.taskThread
    const result = {
      sessionId,
      anchorMessageId,
      launchState: 'pending' as const,
      ...(recommended.model && { recommendedModel: recommended.model }),
      ...(recommended.thoughtLevel && { recommendedEffort: recommended.thoughtLevel }),
    }
    recordDecision(db, live, mutation.action, now, undefined, { ...key, result, title: mutation.title })
    return { result, ...(entry.result === 'created' && { thread: entry }) }
  }
  if (mutation.action === 'reply_task_thread') {
    if (!threads || options?.allowDispatch === false) return
    const thread = findTaskThread(db, mutation.sessionId, live.sessionId, now)
    if (!thread || thread.launchState === 'cancelled') return
    const admitted = admitTaskThreadMessageInTransaction(db, mutation.sessionId, {
      localId: 'router:' + live.id + ':' + mutation.callId,
      text: mutation.message,
      interrupt: true,
    }, {
      now,
      runEpoch: live.runEpoch,
      desktopEnabled: threads.desktopEnabled,
      maxPromptBytes: threads.maxPromptBytes,
      skipMemoryDistillation: true,
      routerForward: { primaryMessageId: live.userMessageId, routerTurnId: live.id },
    })
    if (admitted.result !== 'created') return
    const result = {
      sessionId: mutation.sessionId,
      turnId: admitted.turn.id,
      messageId: admitted.message.id,
      status: 'forwarded' as const,
    }
    recordDecision(db, live, mutation.action, now, admitted.turn, { ...key, result, title: thread.title })
    return {
      result,
      replyThread: {
        sessionId: mutation.sessionId,
        title: thread.title,
        turn: admitted.turn,
        message: admitted.message,
        ...('cancellation' in admitted && admitted.cancellation && { cancellation: admitted.cancellation }),
        ...('waitsSuperseded' in admitted && admitted.waitsSuperseded && { waitsSuperseded: true }),
        ...('resolvedCheckins' in admitted && admitted.resolvedCheckins && { resolvedCheckins: admitted.resolvedCheckins }),
        ...('staleCards' in admitted && admitted.staleCards?.length && { staleCards: admitted.staleCards }),
      },
    }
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
  if (mutation.action === 'stop_worker' ? mutation.instruction !== undefined : !mutation.instruction?.trim()) return
  if (readRouterHandback(db, live.id)) return
  const target = findTask(db, mutation.turnId)
  const allowedStatuses = ['queued', 'running', 'cancelling']
  if (!target || target.sessionId !== live.sessionId || target.source !== 'worker' || target.runEpoch !== live.runEpoch || !allowedStatuses.includes(target.executionStatus)) return
  const cancellation = cancelForControl(db, live, mutation, now)
  if (!cancellation) return
  const result = { turnId: cancellation.task.id, generation: cancellation.task.generation, status: 'cancelling' as const }
  recordDecision(db, live, mutation.action, now, cancellation.task, { ...key, result, sourceMessageId: mutation.sourceMessageId })
  return { result, cancellation }
}

function cancelForControl(db: DatabaseSync, live: TurnV2, mutation: ControlMutation, now: number) {
  if (mutation.additions !== undefined) {
    const input = readRouterIntentInputInTransaction(db, live)
    const rows = input && resolveAppendAdditions(input, { ...mutation, intent: intentForAction(mutation.action) })
    if (!rows) return
    let first: ReturnType<typeof cancelTaskInTransaction>
    for (const { seq, instruction } of rows) {
      const cancellation = cancelTaskInTransaction(db, live.sessionId, mutation.turnId, mutation.generation, now,
        { instruction, kind: 'append', sourceMessageSeq: seq, workerOnly: true })
      if (!cancellation) throw new Error('未能完整提交批次追加信息')
      first ??= cancellation
    }
    return first
  }
  if (mutation.sourceMessageId) {
    const input = readRouterIntentInputInTransaction(db, live)
    if (!input || validateTarget(input, { ...mutation, intent: intentForAction(mutation.action) }) === 'blocked') return
    const sourceId = input.version === 2 ? mutation.sourceMessageId : live.userMessageId
    const source = db.prepare("SELECT seq FROM messages WHERE id=? AND session_id=? AND role='user'")
      .get(sourceId, live.sessionId)
    if (!source) return
    return cancelTaskInTransaction(db, live.sessionId, mutation.turnId, mutation.generation, now,
      { sourceMessageSeq: Number(source.seq), instruction: mutation.instruction, kind: mutation.action === 'append_worker' ? 'append' : 'steer', workerOnly: true })
  }
  const batch = findRouterBatch(db, live.sessionId, live.userMessageId)
  let sourceMessageSeq: number
  if (batch && batch.count > 1) {
    const sources = routerBatchSources(db, live.sessionId, live.userMessageId)
    if (!sources.length) return
    const references = sources.flatMap((member) => member.replyTo?.activeWorker ? [member.replyTo.activeWorker] : [])
    if (references.some((reference) => reference.id !== mutation.turnId || reference.generation !== mutation.generation)) return
    const watermark = workerStopWatermark(db, mutation.turnId)
    if (mutation.instruction !== undefined && sources.some((member) => member.seq <= watermark)) return
    sourceMessageSeq = Math.max(...sources.map((member) => member.seq))
  } else {
    const reference = readFrozenContext(db, live.id).replyTo?.activeWorker
    if (reference && (reference.id !== mutation.turnId || reference.generation !== mutation.generation)) return
    const source = db.prepare("SELECT seq FROM messages WHERE id=? AND session_id=? AND role='user'")
      .get(live.userMessageId, live.sessionId)
    if (!source) return
    sourceMessageSeq = Number(source.seq)
  }
  return cancelTaskInTransaction(db, live.sessionId, mutation.turnId, mutation.generation, now,
    { sourceMessageSeq, instruction: mutation.instruction, kind: mutation.action === 'append_worker' ? 'append' : 'steer', workerOnly: true })
}

export function commitRouterMutation(db: DatabaseSync, task: TurnV2, mutation: Mutation, now: number, options?: DispatchOptions, ownsGrant?: () => boolean) {
  return transaction(db, () => {
    if (ownsGrant?.() === false) return
    return commitRouterMutationInTransaction(db, task, mutation, now, options)
  })
}

const controlReceipts: Readonly<Record<string, string>> = {
  stop_worker: '已提交停止请求。',
  steer_worker: '已提交改向请求。',
  append_worker: '已提交追加信息请求。',
  ask_clarification: clarification,
}

export function finishCommitted(db: DatabaseSync, task: TurnV2, action: unknown, now: number, text: string, actionResultJson?: unknown,
  attachments: AttachmentV2[] = [], cards?: MessageCard[]) {
  const metadata = parseActionResult(actionResultJson)
  const stopNotice = metadata?.droppedStop === true ? droppedStopNotice : ''
  const customClarification = typeof metadata?.reply === 'string' && metadata.reply ? metadata.reply : undefined
  const isControl = action === 'stop_worker' || action === 'steer_worker' || action === 'append_worker'
  const reply = action === 'ask_clarification' ? (customClarification ?? clarification)
    : isControl ? [text.trim() || controlReceipts[action]!, stopNotice].filter(Boolean).join('\n')
    : action === 'open_task_thread' ? [text.trim(), stopNotice].filter(Boolean).join('\n')
    : action === 'reply_task_thread'
      ? [text.trim() || `已转告「${typeof metadata?.title === 'string' && metadata.title ? metadata.title : '子会话'}」子会话继续处理。`, stopNotice].filter(Boolean).join('\n')
    : stopNotice
  return terminalTask(db, task, 'completed', now, null, reply ? { text: reply, attachments, ...(cards?.length && { cards }) } : undefined)
}

type FinishOptions = {
  status: 'completed' | 'cancelled' | 'failed' | 'interrupted_unknown'
  text: string
  fallback: boolean
  timedOut: boolean
  unavailable?: boolean
  directAdmission?: boolean
  attachments?: AttachmentV2[]
  cards?: MessageCard[]
  failureCause?: RouterFailureCause
  failureDetail?: string
  acpDiagnostic?: ModelTierDiagnostic
  resolvedModel?: string | null
  resolvedTier?: ResolvedModelTier | null
  resolvedThoughtLevel?: string | null
}

function mergeCommittedMetadata(db: DatabaseSync, task: TurnV2, now: number, metadata: Record<string, unknown>) {
  if (Object.keys(metadata).length === 0) return
  const row = readRouterDecision(db, task.id)
  if (row?.phase !== 'committed') return
  const current = parseActionResult(row.action_result_json) ?? {}
  db.prepare("UPDATE router_decisions SET action_result_json = ?, updated_at_ms = ? WHERE router_turn_id = ? AND phase = 'committed'")
    .run(JSON.stringify({ ...current, ...metadata }), now, task.id)
}

function canCommitFallback(db: DatabaseSync, task: TurnV2, allowed: unknown) {
  if (allowed !== 1 || hasAssistantMessage(db, task)) return false
  const check = readRouterCheck(db, task)
  if (check) return check.state === 'done' && check.cause === 'fallback' && check.verdict === 'unrelated'
  const input = readRouterIntentInputInTransaction(db, task, [], true)
  return input && !hasControlContext(input)
}

export function finishRouterDecision(db: DatabaseSync, task: TurnV2, now: number, options: FinishOptions) {
  return transaction(db, () => {
    const result = finishRouterDecisionInTransaction(db, task, now, options)
    if (result?.settlement) settleRouterDelivery(db, task, result.settlement.task.executionStatus === 'completed' ? 'completed' : 'invalid')
    return result
  })
}

export function finishRouterDecisionInTransaction(db: DatabaseSync, task: TurnV2, now: number, options: FinishOptions) {
  if (!liveRouter(db, task) || hasActiveRouterCheck(db, task.id)) return
  const executionMeta: Record<string, unknown> = {
    ...(options.resolvedModel !== undefined && { resolvedModel: options.resolvedModel }),
    ...(options.resolvedTier !== undefined && { resolvedTier: options.resolvedTier }),
    ...(options.resolvedThoughtLevel !== undefined && { resolvedThoughtLevel: options.resolvedThoughtLevel }),
  }
  const hasExecutionMeta = Object.keys(executionMeta).length > 0
  if (deliveryExternallyForgotten(db, task)) {
    failDecision(db, task, now, {
      failureCause: options.failureCause ?? 'unknown',
      failureDetail: options.failureDetail ?? 'delivery_externally_forgotten',
      ...(options.acpDiagnostic !== undefined && { acpDiagnostic: options.acpDiagnostic }),
      ...executionMeta,
    })
    return { settlement: terminalTask(db, task, 'interrupted_unknown', now, null) }
  }
  const decision = readRouterDecision(db, task.id)
  if (decision?.phase === 'committed') {
    if (hasExecutionMeta) mergeCommittedMetadata(db, task, now, executionMeta)
    return { settlement: finishCommitted(db, task, decision.committed_action, now, options.text, decision.action_result_json, options.attachments, options.cards) }
  }
  if (decision?.phase === 'pending' && options.status === 'completed' && (options.text.trim() || options.cards?.length)) {
    recordDecision(db, task, 'direct_reply', now, undefined, hasExecutionMeta ? executionMeta : undefined)
    return { settlement: terminalTask(db, task, 'completed', now, null, {
      text: options.text,
      attachments: options.attachments ?? [],
      ...(options.cards?.length && { cards: options.cards }),
    }) }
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
    if (dispatch?.worker) {
      const fallbackMeta: Record<string, unknown> = {
        ...executionMeta,
        ...(options.failureCause !== undefined && { failureCause: options.failureCause }),
        ...(options.failureDetail !== undefined && { failureDetail: options.failureDetail }),
        ...(options.acpDiagnostic !== undefined && { acpDiagnostic: options.acpDiagnostic }),
      }
      if (Object.keys(fallbackMeta).length > 0) mergeCommittedMetadata(db, task, now, fallbackMeta)
      return { dispatch, settlement: terminalTask(db, task, 'completed', now, null) }
    }
  }
  const resolvedFailureCause: RouterFailureCause = options.failureCause
    ?? (options.timedOut
      ? 'watchdog_timeout'
      : decision?.allow_fallback_dispatch === 0 || !options.fallback
        ? 'fallback_disabled'
        : 'unknown')
  failDecision(db, task, now, {
    failureCause: resolvedFailureCause,
    ...(options.failureDetail !== undefined && { failureDetail: options.failureDetail }),
    ...(options.acpDiagnostic !== undefined && { acpDiagnostic: options.acpDiagnostic }),
    ...executionMeta,
  })
  const reason = options.unavailable ? 'Router 暂不可用，请重试。' : decision?.allow_fallback_dispatch === 0 ? clarification
    : options.timedOut ? '协调超时，请重试。' : '协调未能完成，请重试。'
  return { settlement: terminalTask(db, task, options.status === 'cancelled' && !options.timedOut ? 'cancelled' : 'failed', now, reason) }
}

export function finishRouterFault(db: DatabaseSync, task: TurnV2, now: number, options: FinishOptions,
  observed: RouterIntentInput | undefined, released: boolean) {
  return transaction(db, () => {
    const result = finishRouterFaultInTransaction(db, task, now, options, observed, released)
    if (!result.verify) settleRouterDelivery(db, task, released ? 'invalid' : 'unknown')
    return result
  })
}

export function finishRouterFaultInTransaction(db: DatabaseSync, task: TurnV2, now: number, options: FinishOptions,
  observed: RouterIntentInput | undefined, released: boolean) {
  if (deliveryExternallyForgotten(db, task) || !liveRouter(db, task) || readRouterDecision(db, task.id)?.phase !== 'pending') {
    return { result: finishRouterDecisionInTransaction(db, task, now, options) }
  }
  if (hasActiveRouterCheck(db, task.id)) return { verify: true }
  const source = readRouterIntentInputInTransaction(db, task, observed?.activeWorkers, true)
  if (source && hasControlContext(source) && registerRouterFallbackInTransaction(db, task, source, now)) return { verify: true }
  return {
    result: finishRouterDecisionInTransaction(db, task, now, {
      ...options,
      fallback: released && options.fallback,
      ...(!released && options.failureCause === undefined && { failureCause: 'unreleased_delivery' as const }),
    }),
  }
}
