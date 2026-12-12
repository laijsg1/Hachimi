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
import { createRouterReadback, routerMemoryLookup, routerReadbackInput } from './router-readback.ts'
import { maxPromptBytes } from './attachments.ts'
import { WorkbenchError } from './workbench-error.ts'
import type { TaskThreadHooks } from './task-thread-orchestrator.ts'
import { recallFields } from './broker-recall.ts'
import type { McpBroker } from './mcp-broker.ts'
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
    '范围明确的常规分析、按规范或清单逐项核对、直接读码比较、局部单文件修改、按已知流程追踪取 0.40–0.55。',
    '组合全局优化或易陷入局部最优的多约束搜索、结合多源交错线索诊断并发或分布式或事务故障、形式化数学或算法证明推导、深入的跨文件架构或安全审计、步骤复杂且相互依赖的调查取 0.75–0.95。',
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
    '可选：推荐给该子任务的模型（如用户明确指定的模型名，或按任务难度推荐 strong/neon 或 fast/hydrogen；不填时按 complexityScore 或默认自适应）。',
  ).optional(),
  effort: z.enum(['low', 'medium', 'high', 'max']).describe(
    '可选：推荐给该子任务的思考档位（low 适合简单直接改动，medium 适合常规开发与平衡速度/质量，high/max 适合复杂调试、并发排查或跨文件架构重构）。',
  ).optional(),
  complexityScore: z.number().min(0).max(1).describe(
    '可选：0 到 1 的内部复杂度评分，用于未显式指定 model/effort 时自动预选最合适的模型与思考档位。',
  ).optional(),
})
const readThreadInput = z.strictObject({
  sessionId: idSchema,
  limit: z.int().min(1).max(30).optional(),
  beforeSeq: z.int().positive().optional(),
})
const replyThreadInput = z.strictObject({
  sessionId: idSchema,
  message: z.string().trim().min(1).max(16384),
  reason: z.string().trim().min(1).max(240).optional(),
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
  show_card: messageCardInputSchema,
}
export const routerToolNames = [
  'list_workers', 'recall_context', 'dispatch_worker', 'stop_worker', 'steer_worker',
  'append_worker', 'open_task_thread', 'read_task_thread', 'reply_task_thread', 'memory', 'show_card',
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
  onAutoReply: (args: { sessionId: string; message: string; reason?: string }) =>
    | { ok: true; sessionId: string; turnId: string; messageId: string; status: 'auto_replied' }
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
  valid?: () => boolean
  attachments?: AttachmentStore
  writeMemory?: McpBroker['writeRouterMemory']
  recall?: McpBroker['readRecall']
  source?: RouterIntentInput
  threads?: TaskThreadHooks
  eventScope?: RouterEventScope
  redact?: (text: string) => string
  onCard?: (card: MessageCard) => boolean | void
  signal: AbortSignal
  opening: () => string
  onMutation: (result: MutationEffects) => void
}) {
  const { signal, eventScope } = options
  const eventTarget = 'kind' in target ? target : undefined
  const task = eventTarget ? undefined : target as TurnV2
  const sessionId = target.sessionId
  const turnId = eventTarget ? eventTarget.ownerTurnId : task!.id
  let calls = 0
  let emittedCards = 0
  const live = () => !signal.aborted && (options.valid?.() ?? true) && (task
    ? Boolean(liveRouter(db, task))
    : Boolean(db.prepare("SELECT 1 FROM task_thread_supervisor_jobs WHERE source_turn_id = ? AND status = 'running'").get(turnId)))
  const boundary = { memoryRevision: target.memoryRevision, sessionId, watermarkSeq: target.inputWatermarkSeq, maxSettledOrder: options.maxSettledOrder }
  const readback = createRouterReadback(db, boundary, live, options.attachments, turnId, eventScope?.allowedThreadIds)

  function read(name: 'list_workers' | 'recall_context' | 'read_task_thread', args: unknown) {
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
          return options.recall(boundary, args, true)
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
    if (name === 'recall_context' && args && typeof args === 'object' && ('category' in args || 'factKey' in args)) {
      const request = routerMemoryLookup.safeParse(args)
      if (!request.success) return { error: '读取参数无效' }
      const { cursor, category, factKey } = request.data
      return readback.read({ pointer: { kind: 'memory', category, factKey }, cursor })
    }
    if (name === 'recall_context' && args && typeof args === 'object' && 'pointer' in args) {
      const request = routerReadbackInput.safeParse(args)
      if (!request.success) return { error: '读取参数无效' }
      if (request.data.pointer.kind !== 'worker' && request.data.pointer.kind !== 'exchange') return readback.read(request.data)
    }
    if (name === 'list_workers' || name === 'recall_context' || name === 'read_task_thread') return read(name, args)
    if (eventScope) {
      if (name !== 'reply_task_thread') {
        return { error: '后台子会话唤醒轮次仅允许查阅上下文或向当前触发的子会话回复' }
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
    if (!task) return { error: '任务上下文无效' }
    if (name === 'reply_task_thread') {
      const request = replyThreadInput.safeParse(args)
      if (!request.success || !options.threads?.workerEnabled) return { error: '子任务回复参数无效或执行不可用' }
      try {
        const threadOptions = { ...options.threads, maxPromptBytes }
        const result = commitRouterMutation(db, task, { action: name, callId, ...request.data }, Date.now(), threadOptions, live)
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
