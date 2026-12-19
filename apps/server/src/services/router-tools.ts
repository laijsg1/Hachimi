import { memoryToolInput } from './memory-tool.ts'
import { z } from 'zod'
import { attachmentIdsSchema, cancelTurnRequestSchema, idSchema, messageCardInputSchema, projectDirectorySchema } from '@hachimi/protocol'
import type { MessageCard, TurnV2 } from '@hachimi/protocol'
import { maxCardsPerTurn, normalizeShowCardInput } from './card-normalization.ts'
import type { openDatabase } from '../db/database.ts'
import { readTransaction } from '../db/database.ts'
import { findTaskThread, readThreadForRouter } from '../db/task-threads.ts'
import { listTasks } from '../db/primary-tasks.ts'
import {
  clarification, commitRouterMutation, droppedStopNotice, liveRouter, noteDroppedStopAfterDispatch, readRouterDecision,
} from '../db/router-decisions.ts'
import type { AttachmentStore } from './attachments.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { createRouterReadback, routerMemoryLookup, routerReadbackInput } from './router-readback.ts'
import type { RouterReadbackRetrievedCallback } from './router-readback.ts'
import { createStatelessAmbientTracker } from './router-projection.ts'
import type { StatelessAmbientExposureTracker } from './router-projection.ts'
import { maxPromptBytes } from './attachments.ts'
import { WorkbenchError } from './workbench-error.ts'
import type { TaskThreadHooks } from './task-thread-orchestrator.ts'
import { recallFields } from './broker-recall.ts'
import type { McpBroker } from './mcp-broker.ts'
import { classifyRecallPayload, observeRecall } from '../observability-types.ts'
import type { RecallObservation, RecallObserver, RecallRetrievedRef } from '../observability-types.ts'
import { readRouterHandback } from '../db/worker-handbacks.ts'
import type { RouterIntentInput } from '../db/router-intent-input.ts'

const dispatchInput = z.strictObject({
  dispatchKey: z.string().min(1).max(160), title: z.string().min(1).max(160).refine((value) => Boolean(value.trim())),
  instruction: z.string().min(1).max(32768).refine((value) => Boolean(value.trim())),
  attachmentIds: attachmentIdsSchema.optional(), desktop: z.boolean().optional(),
  chainId: z.uuid().optional(),
  continueTurnId: idSchema.optional(),
  complexityScore: z.number().min(0).max(1).describe([
    '内部复杂度，仅供工具调用。按推理深度和步骤间的依赖评分，字数不参与判断。',
    '直接事实问答、简单计算、机械抽取或 JSON 格式整理（含长日志和表格）、极简单的单文件脚本取 0.10–0.30。',
    '范围明确的常规分析、常规跨应用查询与可预期的单次多步流程、按规范或清单逐项核对、直接读码比较、局部单文件修改、按已知流程追踪取 0.40–0.55。',
    '组合全局优化或易陷入局部最优的多约束搜索、不确定条件下含冲突约束的多源跨应用核对/分诊与相互依赖的多步操作决策、结合多源交错线索诊断并发或分布式或事务故障、形式化数学或算法证明推导、深入的跨文件架构或安全审计、步骤复杂且相互依赖的调查取 0.75–0.95。',
  ].join('')).optional(),
})
const steerInput = cancelTurnRequestSchema.extend({
  instruction: z.string().min(1).max(32768).refine((value) => Boolean(value.trim())),
})
const openThreadInput = z.strictObject({
  title: z.string().trim().min(1).max(160),
  initialBrief: z.string().trim().min(1).max(32768),
  cwd: projectDirectorySchema.optional(),
  model: z.string().trim().min(1).max(160).describe(
    '可选：当用户明确指定了具体模型名时传入，由服务端对照当前可用模型目录校验并作为自适应优先建议（不会硬锁定，限流时仍可自动回退）；未明确指定时省略以保持完全自适应。',
  ).optional(),
  effort: z.enum(['low', 'medium', 'high', 'max']).describe(
    '可选：配合明确指定的 model 推荐思考档位（low/medium/high/max）；未指定 model 时可省略，交由自适应路由自动决定。',
  ).optional(),
  complexityScore: z.number().min(0).max(1).describe(
    '可选：0 到 1 的内部复杂度评分。',
  ).optional(),
})
const readThreadInput = z.strictObject({
  sessionId: idSchema,
  limit: z.int().min(1).max(30).optional(),
  beforeSeq: z.int().positive().optional(),
})
const evidenceIdsSchema = z.array(z.string().trim().min(1).max(200)).max(16)
const replyThreadInput = z.strictObject({
  sessionId: idSchema,
  message: z.string().trim().min(1).max(16384),
  reason: z.string().trim().min(1).max(240).optional(),
  evidenceIds: evidenceIdsSchema.optional(),
})
const settleCheckinInput = z.strictObject({
  decision: z.enum(['notify_milestone', 'ask_user', 'silent']),
  kind: z.enum(['milestone', 'decision', 'question', 'blocker']).optional(),
  summary: z.string().trim().min(1).max(4000).optional(),
  missingInfo: z.string().trim().min(1).max(1000).optional(),
  evidenceIds: evidenceIdsSchema.optional(),
})
export const routerToolSchemas = {
  memory: memoryToolInput,
  list_workers: z.strictObject({}),
  recall_context: recallFields.extend(routerReadbackInput.partial().shape).extend(routerMemoryLookup.partial().shape),
  dispatch_worker: dispatchInput,
  stop_worker: cancelTurnRequestSchema,
  steer_worker: steerInput,
  append_worker: steerInput,
  open_task_thread: openThreadInput,
  read_task_thread: readThreadInput,
  reply_task_thread: replyThreadInput,
  settle_task_thread_checkin: settleCheckinInput,
  show_card: messageCardInputSchema,
}
export const routerToolNames = [
  'list_workers', 'recall_context', 'dispatch_worker', 'stop_worker', 'steer_worker',
  'append_worker', 'open_task_thread', 'read_task_thread', 'reply_task_thread', 'settle_task_thread_checkin', 'memory', 'show_card',
] as const
const callSchema = z.strictObject({
  name: z.enum(routerToolNames), callId: z.string().min(1).max(160), input: z.unknown(),
})

type MutationEffects = NonNullable<ReturnType<typeof commitRouterMutation>>
export type RouterTool = (call: unknown) => Promise<unknown> | unknown
export type RouterEventScope = {
  allowedThreadIds: ReadonlySet<string>
  redact?: (text: string) => string
  onCard?: (card: MessageCard) => boolean | void
  resetCards?: () => void
  onAutoReply: (args: { sessionId: string; message: string; reason?: string; evidenceIds?: string[] }) =>
    | { ok: true; sessionId: string; turnId: string; messageId: string; status: 'auto_replied' }
    | { ok: false; error: string }
  onSettleCheckin?: (args: {
    decision: 'notify_milestone' | 'ask_user' | 'silent'
    kind?: 'milestone' | 'decision' | 'question' | 'blocker'
    summary?: string
    missingInfo?: string
    evidenceIds?: string[]
  }) =>
    | { ok: true; decision: 'silent'; status: 'silent' }
    | { ok: true; decision: 'notify_milestone' | 'ask_user'; kind: 'milestone' | 'decision' | 'question' | 'blocker'; status: 'recorded' }
    | { ok: false; error: string }
}
export type RouterToolTarget = TurnV2 | {
  kind: 'event'
  ownerTurnId: string
  sessionId: string
  memoryRevision: number
  inputWatermarkSeq: number
}

const mutationConflict = '本轮已提交其他操作，请勿重复调用控制或派发工具'
const handbackControlRejected = '当前回合由 Worker 退回，禁止控制其他活跃 Worker。'

export function createRouterTools(db: ReturnType<typeof openDatabase>, target: RouterToolTarget, options: {
  maxSettledOrder: number
  memoryRevision?: number
  valid?: () => boolean
  attachments?: AttachmentStore
  writeMemory?: McpBroker['writeRouterMemory']
  recall?: McpBroker['readRecall']
  recallObserver?: RecallObserver
  semanticTimeZone?: string
  source?: RouterIntentInput
  threads?: TaskThreadHooks
  eventScope?: RouterEventScope
  redact?: (text: string) => string
  onCard?: (card: MessageCard) => boolean | void
  homeScope?: string
  ambientTracker?: StatelessAmbientExposureTracker
  vault?: VaultStore
  credentials?: readonly string[]
  signal: AbortSignal
  opening: () => string
  onMutation: (result: MutationEffects) => void
}) {
  const { signal, eventScope } = options
  const eventTarget = 'kind' in target ? target : undefined
  const task = eventTarget ? undefined : target as TurnV2
  const sessionId = target.sessionId
  const turnId = eventTarget ? eventTarget.ownerTurnId : task!.id
  const sourceThreadId = eventScope && eventScope.allowedThreadIds.size === 1
    ? [...eventScope.allowedThreadIds][0]
    : undefined
  let calls = 0
  let emittedCards = 0
  const ambientTracker = !options.homeScope
    ? (options.ambientTracker ?? (options.vault ? createStatelessAmbientTracker(db, options.vault) : undefined))
    : undefined
  const live = () => !signal.aborted
    && (options.valid?.() ?? true)
    && (!ambientTracker || !ambientTracker.isRevoked())
    && (task
      ? Boolean(liveRouter(db, task))
      : Boolean(db.prepare("SELECT 1 FROM task_thread_supervisor_jobs WHERE source_turn_id = ? AND status IN ('running', 'auto_replied', 'silent')").get(turnId)))
  const recallCredentials = options.recall && 'credentials' in options.recall
    ? (options.recall as { credentials?: readonly string[] }).credentials
    : undefined
  const effectiveCredentials = options.credentials && recallCredentials
    ? [...new Set([...options.credentials, ...recallCredentials])]
    : (options.credentials ?? recallCredentials)
  const effectiveMemoryRevision = options.memoryRevision ?? target.memoryRevision
  const boundary = { memoryRevision: effectiveMemoryRevision, sessionId, watermarkSeq: target.inputWatermarkSeq, maxSettledOrder: options.maxSettledOrder }
  const readback = createRouterReadback(db, boundary, live, options.attachments, turnId, eventScope?.allowedThreadIds, {
    homeScope: options.homeScope,
    ambientTracker,
    vault: options.vault,
    credentials: effectiveCredentials,
    semanticTimeZone: options.semanticTimeZone,
  })

  function read(
    name: 'list_workers' | 'recall_context' | 'read_task_thread',
    args: unknown,
    onRetrieved?: RouterReadbackRetrievedCallback,
  ) {
    return readTransaction(db, () => {
      if (!live()) return { error: '任务已取消或代次已更新' }
      if (name === 'read_task_thread') {
        const parsed = readThreadInput.safeParse(args)
        if (!parsed.success) return { error: '查询参数无效' }
        const { sessionId: threadSessionId, limit = 12, beforeSeq } = parsed.data
        if (!readback.threads.has(threadSessionId) || !findTaskThread(db, threadSessionId, sessionId)) return { error: '子任务会话不存在' }
        const page = readThreadForRouter(db, threadSessionId, limit, readback.threads.get(threadSessionId), !eventScope, beforeSeq)
        if (eventScope?.redact) {
          return {
            ...page,
            messages: page.messages.map((message) => ({ ...message, text: eventScope.redact!(message.text) })),
          }
        }
        return page
      }
      if (name === 'recall_context') {
        if (!options.recall) return { error: '召回不可用' }
        try {
          const result = effectiveCredentials !== undefined
            ? options.recall(boundary, args, true, options.semanticTimeZone, onRetrieved, effectiveCredentials)
            : options.semanticTimeZone !== undefined
              ? options.recall(boundary, args, true, options.semanticTimeZone, onRetrieved)
              : options.recall(boundary, args, true, undefined, onRetrieved)
          return live() ? result : { error: '任务已取消或代次已更新' }
        } catch { return { error: '召回失败或参数无效' } }
      }
      if (!routerToolSchemas.list_workers.safeParse(args).success) return { error: '查询参数无效' }
      const { tasks } = listTasks(db, sessionId, 20, 0, true, true)
      return tasks.map((worker) => ({
        turnId: worker.id, title: worker.title.replace(/[\u0000-\u001f\u007f]/gu, ' '), status: worker.executionStatus,
        elapsedMs: Math.max(0, (worker.endedAtMs ?? Date.now()) - worker.startedAtMs),
        hasPendingApproval: worker.hasPendingApproval, generation: worker.generation,
      }))
    })
  }

  async function tool(call: unknown) {
    if (!live()) return { error: '任务已取消或代次已更新' }
    if (++calls > 32) return { error: '已达到本轮工具调用上限' }
    const parsed = callSchema.safeParse(call)
    if (!parsed.success) {
      if (call && typeof call === 'object' && 'name' in call && (call.name === 'stop_worker' || call.name === 'steer_worker' || call.name === 'append_worker')) {
        if (task) {
          if (readRouterHandback(db, task.id)) return { error: handbackControlRejected }
          if (call.name === 'stop_worker' && noteDroppedStopAfterDispatch(db, task, Date.now())) return { error: droppedStopNotice }
          if (readRouterDecision(db, task.id)?.phase === 'committed') return { error: mutationConflict }
        }
        return { error: clarification }
      }
      return { error: '工具调用无效' }
    }
    const { name, callId, input: args } = parsed.data
    if (name === 'show_card') {
      const collector = eventScope?.onCard ?? options.onCard
      if (!collector) return { error: '卡片展示当前不可用' }
      if (emittedCards >= maxCardsPerTurn) return { error: `本轮最多展示 ${maxCardsPerTurn} 张卡片` }
      const redact = eventScope?.redact ?? options.redact ?? ((value: string) => value)
      const normalized = normalizeShowCardInput(db, sessionId, args, redact)
      if (!normalized.ok) return { error: normalized.error }
      if (collector(normalized.card) === false) return { error: `本轮最多展示 ${maxCardsPerTurn} 张卡片` }
      emittedCards += 1
      return { ok: true, cardId: normalized.card.id, count: emittedCards }
    }
    if (name === 'memory') {
      if (eventScope || !task) return { ok: false, error: 'memory_unavailable' }
      return options.writeMemory?.(task, callId, args) ?? { ok: false, error: 'memory_unavailable' }
    }
    if (name === 'recall_context') {
      const started = performance.now()
      const hasMemoryShorthand = Boolean(args && typeof args === 'object' && ('category' in args || 'factKey' in args))
      const hasPointer = Boolean(args && typeof args === 'object' && 'pointer' in args)
      const mode: 'query' | 'pointer' = hasMemoryShorthand || hasPointer ? 'pointer' : 'query'
      let collectedRefs: RecallRetrievedRef[] = []
      let candidateCount: number | undefined
      let memoryRefUnavailable = false
      let retrievedMemoryHandles: string[] | undefined
      const onRetrieved: RouterReadbackRetrievedCallback = (info) => {
        collectedRefs = info.retrievedIds
        candidateCount = info.candidateCount
        memoryRefUnavailable = Boolean(info.memoryRefUnavailable)
        retrievedMemoryHandles = info.retrievedMemoryHandles
      }
      const record = (payload: unknown) => {
        const classified = classifyRecallPayload(payload)
        const isLiveSuccess = classified.outcome !== 'error' && live()
        const observation: RecallObservation & { retrievedMemoryHandles?: string[] } = {
          caller: 'router',
          toolName: 'recall_context',
          mode,
          outcome: classified.outcome,
          resultCount: classified.resultCount,
          latencyMs: Math.max(0, Math.round(performance.now() - started)),
          sessionId,
          ownerTurnId: turnId,
          ...(sourceThreadId !== undefined && { sourceThreadId }),
          ...(isLiveSuccess && {
            ...(candidateCount !== undefined && { candidateCount }),
            retrievedIds: collectedRefs,
            ...(memoryRefUnavailable && { memoryRefUnavailable: true }),
            ...(retrievedMemoryHandles?.length && { retrievedMemoryHandles }),
          }),
        }
        observeRecall(options.recallObserver, observation)
        return payload
      }
      try {
        if (hasMemoryShorthand) {
          const request = routerMemoryLookup.safeParse(args)
          if (!request.success) return record({ error: '读取参数无效' })
          const { cursor, category, factKey } = request.data
          const result = await readback.read({ pointer: { kind: 'memory', category, factKey }, cursor }, onRetrieved)
          return record(live() ? result : { error: '任务已取消或代次已更新' })
        }
        if (hasPointer) {
          const request = routerReadbackInput.safeParse(args)
          if (!request.success) return record({ error: '读取参数无效' })
          if (request.data.pointer.kind !== 'worker' && request.data.pointer.kind !== 'exchange') {
            const result = await readback.read(request.data, onRetrieved)
            return record(live() ? result : { error: '任务已取消或代次已更新' })
          }
        }
        return record(read('recall_context', args, onRetrieved))
      } catch (error) {
        observeRecall(options.recallObserver, {
          caller: 'router',
          toolName: 'recall_context',
          mode,
          outcome: 'error',
          resultCount: 0,
          latencyMs: Math.max(0, Math.round(performance.now() - started)),
          sessionId,
          ownerTurnId: turnId,
          ...(sourceThreadId !== undefined && { sourceThreadId }),
        })
        throw error
      }
    }
    if (name === 'list_workers' || name === 'read_task_thread') return read(name, args)
    if (eventScope) {
      if (name === 'settle_task_thread_checkin') {
        const request = settleCheckinInput.safeParse(args)
        if (!request.success) return { error: '子任务汇报结算参数无效' }
        if (!eventScope.onSettleCheckin) return { error: '当前轮次不支持结算汇报决策' }
        const outcome = eventScope.onSettleCheckin(request.data)
        if (!outcome.ok) return { error: outcome.error }
        return outcome
      }
      if (name !== 'reply_task_thread') {
        return { error: '后台子会话唤醒轮次仅允许查阅上下文、结算汇报决策或向当前触发的子会话回复' }
      }
      const request = replyThreadInput.safeParse(args)
      if (!request.success) return { error: '子任务回复参数无效' }
      if (!eventScope.allowedThreadIds.has(request.data.sessionId)) {
        return { error: '后台子会话唤醒轮次仅允许向当前触发的子会话回复' }
      }
      const outcome = eventScope.onAutoReply(request.data)
      if (!outcome.ok) return { error: outcome.error }
      return {
        sessionId: outcome.sessionId,
        turnId: outcome.turnId,
        messageId: outcome.messageId,
        status: outcome.status,
      }
    }
    if (name === 'settle_task_thread_checkin') {
      return { error: '仅后台子会话唤醒轮次可调用 settle_task_thread_checkin' }
    }
    if (!task) return { error: '任务上下文无效' }
    if (name === 'reply_task_thread') {
      const request = replyThreadInput.safeParse(args)
      if (!request.success || !options.threads?.workerEnabled) return { error: '子任务回复参数无效或执行不可用' }
      try {
        const threadOptions = { ...options.threads, maxPromptBytes }
        const result = commitRouterMutation(db, task, {
          action: name,
          callId,
          sessionId: request.data.sessionId,
          message: request.data.message,
          ...(request.data.reason !== undefined && { reason: request.data.reason }),
        }, Date.now(), threadOptions, live)
        if (!result) {
          return { error: readRouterDecision(db, task.id)?.phase === 'committed' ? mutationConflict : '子任务回复未获授权或子会话不可用' }
        }
        if (result.replyThread) options.onMutation(result)
        return result.result
      } catch (error) {
        if (error instanceof WorkbenchError) return { error: error.message }
        throw error
      }
    }
    if (name === 'open_task_thread') {
      const request = openThreadInput.safeParse(args)
      if (!request.success || !options.threads?.workerEnabled) return { error: '子任务参数无效或执行不可用' }
      try {
        const threadOptions = { ...options.threads, maxPromptBytes }
        const result = commitRouterMutation(db, task, { action: name, callId, ...request.data }, Date.now(), threadOptions, live)
        if (!result) {
          return { error: readRouterDecision(db, task.id)?.phase === 'committed' ? mutationConflict : '子任务创建未获授权或参数冲突' }
        }
        if (result.thread) options.onMutation(result)
        return result.result
      } catch (error) {
        if (error instanceof WorkbenchError) return { error: error.message }
        throw error
      }
    }
    if (name === 'dispatch_worker') {
      const dispatch = dispatchInput.safeParse(args)
      if (!dispatch.success) return { error: '派发参数无效' }
      const result = commitRouterMutation(db, task, { action: name, callId, input: dispatch.data, opening: options.opening() },
        Date.now(), undefined, live)
      if (!result) {
        return {
          error: readRouterDecision(db, task.id)?.phase === 'committed'
            ? mutationConflict
            : '派发未获授权、目标任务链不可续接、参数冲突或附件不属于本次请求',
        }
      }
      if (result.worker) options.onMutation(result)
      return result.result
    }
    if (readRouterHandback(db, task.id)) return { error: handbackControlRejected }
    const now = Date.now()
    const target = routerToolSchemas[name].safeParse(args)
    if (!target.success) {
      if (name === 'stop_worker' && noteDroppedStopAfterDispatch(db, task, now)) return { error: droppedStopNotice }
      if (readRouterDecision(db, task.id)?.phase === 'committed') return { error: mutationConflict }
      return { error: clarification }
    }
    if (name === 'stop_worker' && noteDroppedStopAfterDispatch(db, task, now)) return { error: droppedStopNotice }
    const { expectedTurnId, expectedGeneration } = target.data
    const instruction = 'instruction' in target.data && typeof target.data.instruction === 'string' ? target.data.instruction : undefined
    if (!options.source?.activeWorkers.some((worker) => worker.turnId === expectedTurnId && worker.generation === expectedGeneration)) {
      if (readRouterDecision(db, task.id)?.phase === 'committed') return { error: mutationConflict }
      return { error: clarification }
    }
    const result = commitRouterMutation(db, task, {
      action: name, callId, turnId: expectedTurnId, generation: expectedGeneration, instruction,
    }, now, undefined, live)
    if (!result) {
      if (readRouterDecision(db, task.id)?.phase === 'committed') return { error: mutationConflict }
      return { error: clarification }
    }
    if (result.cancellation) options.onMutation(result)
    return result.result
  }

  return { live, tool }
}
