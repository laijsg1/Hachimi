import { replyPreviewLimit } from '@hachimi/protocol'
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { transaction } from './database.ts'
import { readFrozenContext } from './primary-read.ts'
import { openingText } from './opening-text.ts'
import { appendOpening, findTask, readTurnInput, terminalTask } from './primary-tasks.ts'
import { cancelTaskInTransaction } from './task-cancellation.ts'
import { createTaskThreadInTransaction } from './task-thread-admission.ts'
import { dispatchInTransaction } from './worker-dispatches.ts'
import type { DispatchInput } from './worker-dispatches.ts'

type Dispatch = { action: 'dispatch_worker' | 'fallback_dispatch'; callId: string; input: DispatchInput; opening: string }
type Control = { action: 'stop_worker' | 'steer_worker'; callId: string; turnId: string; generation: number; instruction?: string }
type OpenThread = { action: 'open_task_thread'; callId: string; title: string; initialBrief: string; cwd?: string }
type Mutation = Dispatch | Control | OpenThread
type ThreadOptions = {
  directory: (cwd: string) => { cwd: string; branchLabel: string | null }
  desktopEnabled: boolean
  maxPromptBytes: number
  allowDispatch?: boolean
}
type DispatchOptions = ThreadOptions | { allowDispatch?: boolean }
type Action = Mutation['action'] | 'ask_clarification' | 'direct_reply'
type ToolResult = { sessionId: string; anchorMessageId: string } | { workerTurnId: string } | { turnId: string; generation: number; status: 'cancelling' }
type Recorded = { callId: string; dispatchKey?: string; digest: string; result: ToolResult }
type Effects = {
  result: ToolResult
  thread?: Extract<ReturnType<typeof createTaskThreadInTransaction>, { result: 'created' }>
  worker?: TurnV2
  receipt?: NonNullable<ReturnType<typeof appendOpening>>
  cancellation?: NonNullable<ReturnType<typeof cancelTaskInTransaction>>
}

export const clarification = '请引用要操作的任务消息，或确认任务 ID、代次和具体改向指令后重试。'

export function readRouterDecision(db: DatabaseSync, routerId: string) {
  return db.prepare('SELECT * FROM router_decisions WHERE router_turn_id = ?').get(routerId)
}

export function liveRouter(db: DatabaseSync, task: TurnV2) {
  const live = findTask(db, task.id)
  return live?.source === 'router' && live.executionStatus === 'running' && live.sessionId === task.sessionId
    && live.userMessageId === task.userMessageId && live.generation === task.generation && live.runEpoch === task.runEpoch
    ? live : undefined
}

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
    if (!liveRouter(db, task)) return
    db.prepare("UPDATE router_decisions SET allow_fallback_dispatch = ?, updated_at_ms = ? WHERE router_turn_id = ? AND origin_user_message_id = ? AND phase = 'pending'")
      .run(Number(allowed), now, task.id, task.userMessageId)
  })
}

export function clarifyRouterDecision(db: DatabaseSync, task: TurnV2, now: number) {
  return transaction(db, () => {
    if (!liveRouter(db, task) || readRouterDecision(db, task.id)?.phase !== 'pending') return
    db.prepare('UPDATE router_decisions SET allow_fallback_dispatch = 0 WHERE router_turn_id = ?').run(task.id)
    recordDecision(db, task, 'ask_clarification', now)
  })
}

function mutationKey(mutation: Mutation) {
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

function commitMutation(db: DatabaseSync, task: TurnV2, mutation: Mutation, now: number, options?: DispatchOptions): Effects | undefined {
  const live = liveRouter(db, task)
  if (!live) return
  const decision = readRouterDecision(db, task.id)
  if (decision?.phase !== 'pending') return replay(decision, mutation)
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
    if (mutation.action === 'fallback_dispatch' && (decision.allow_fallback_dispatch !== 1 || hasAssistantMessage(db, task))) return
    const worker = dispatchInTransaction(db, live, mutation.callId, mutation.input, now)
    if (!worker) return
    const opening = Array.from(mutation.opening.trim()).slice(0, replyPreviewLimit).join('')
    const receipt = appendOpening(db, live, opening || openingText(readTurnInput(db, live.id)), now)
    const result = { workerTurnId: worker.id }
    recordDecision(db, live, mutation.action, now, worker, { ...key, result })
    return { result, worker, receipt }
  }
  if ((mutation.action === 'steer_worker') !== Boolean(mutation.instruction?.trim())) return
  const target = findTask(db, mutation.turnId)
  if (!target || target.runEpoch !== live.runEpoch || !['queued', 'running'].includes(target.executionStatus)) return
  const reference = readFrozenContext(db, live.id).replyTo?.activeWorker
  if (reference && (reference.id !== mutation.turnId || reference.generation !== mutation.generation)) return
  const cancellation = cancelTaskInTransaction(db, live.sessionId, mutation.turnId, mutation.generation, now,
    { instruction: mutation.instruction, workerOnly: true })
  if (!cancellation) return
  const result = { turnId: cancellation.task.id, generation: cancellation.task.generation, status: 'cancelling' as const }
  recordDecision(db, live, mutation.action, now, cancellation.task, { ...key, result })
  return { result, cancellation }
}

export function commitRouterMutation(db: DatabaseSync, task: TurnV2, mutation: Mutation, now: number, options?: DispatchOptions) {
  return transaction(db, () => commitMutation(db, task, mutation, now, options))
}

function finishCommitted(db: DatabaseSync, task: TurnV2, action: unknown, now: number, text: string) {
  const reply = action === 'stop_worker' ? text.trim() || '已提交停止请求。'
    : action === 'steer_worker' ? text.trim() || '已提交改向请求。'
      : action === 'ask_clarification' ? clarification : action === 'open_task_thread' ? text.trim() : ''
  return terminalTask(db, task, 'completed', now, null, reply ? { text: reply, attachments: [] } : undefined)
}

export function finishRouterDecision(db: DatabaseSync, task: TurnV2, now: number, options: {
  status: 'completed' | 'cancelled' | 'failed' | 'interrupted_unknown'; text: string; fallback: boolean; timedOut: boolean
}) {
  return transaction(db, () => {
    if (!liveRouter(db, task)) return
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
      const dispatch = commitMutation(db, task, {
        action: 'fallback_dispatch', callId: 'fallback', opening: '',
        input: { dispatchKey: 'fallback', title: '后台任务', instruction, attachmentIds },
      }, now)
      if (dispatch?.worker) return { dispatch, settlement: terminalTask(db, task, 'completed', now, null) }
    }
    failDecision(db, task, now)
    const reason = decision?.allow_fallback_dispatch === 0 ? clarification
      : options.timedOut ? '协调超时，请重试。' : '协调未能完成，请重试。'
    return { settlement: terminalTask(db, task, options.status === 'cancelled' && !options.timedOut ? 'cancelled' : 'failed', now, reason) }
  })
}

export function finishCommittedRouter(db: DatabaseSync, task: TurnV2, now: number) {
  const decision = readRouterDecision(db, task.id)
  if (decision?.phase === 'committed') return finishCommitted(db, task, decision.committed_action, now, '')
}

export function recoverRouterDecision(db: DatabaseSync, task: TurnV2, now: number) {
  const decision = readRouterDecision(db, task.id)
  if (decision?.phase === 'pending' && decision.allow_fallback_dispatch === 0) {
    if (task.executionStatus === 'queued') db.prepare("UPDATE turns SET execution_status = 'running' WHERE id = ?").run(task.id)
    failDecision(db, task, now)
    terminalTask(db, task, 'failed', now, clarification)
  } else if (task.executionStatus === 'running') {
    if (!decision && db.prepare('SELECT 1 FROM worker_dispatches WHERE router_turn_id = ?').get(task.id)) {
      terminalTask(db, task, 'completed', now, null)
    } else db.prepare("UPDATE turns SET execution_status = 'queued' WHERE id = ?").run(task.id)
  }
}

export function cancelRouterDecision(db: DatabaseSync, task: TurnV2, now: number) {
  failDecision(db, task, now)
}
