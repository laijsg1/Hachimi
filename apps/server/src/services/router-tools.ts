import { z } from 'zod'
import { attachmentIdsSchema, cancelTurnRequestSchema, idSchema, projectDirectorySchema } from '@hachimi/protocol'
import type { TurnV2 } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { readTransaction } from '../db/database.ts'
import { findTaskThread, readThreadForRouter } from '../db/task-threads.ts'
import { listTasks } from '../db/primary-tasks.ts'
import {
  clarification, clarifyRouterDecision, commitRouterMutation, liveRouter,
} from '../db/router-decisions.ts'
import { maxPromptBytes } from './attachments.ts'
import { WorkbenchError } from './workbench-error.ts'
import type { TaskThreadHooks } from './task-thread-orchestrator.ts'
import { recallFields } from './broker-recall.ts'
import type { McpBroker } from './mcp-broker.ts'
import { normalizeSteerInstruction } from './router-intent-guard.ts'
import type { RouterControl } from './router-intent-guard.ts'

const dispatchInput = z.strictObject({
  dispatchKey: z.string().min(1).max(160), title: z.string().min(1).max(160).refine((value) => Boolean(value.trim())),
  instruction: z.string().min(1).max(32768).refine((value) => Boolean(value.trim())),
  attachmentIds: attachmentIdsSchema.optional(), desktop: z.boolean().optional(),
  complexityScore: z.number().min(0).max(1).describe([
    '内部复杂度，仅供工具调用。按推理、调研、编码、核验的深度及相互依赖的步骤和工具操作量评分，字数不参与判断。',
    '极简单的单文件小脚本、机械整理取 0.10–0.30；方法明确、步骤有限的例行对照取 0.40–0.55。',
    '短句证明/推导、代码编写/核查/审计与验证、深度调研、架构对比或步骤很多的长调查取 0.75–0.95。',
  ].join('')).optional(),
})
const steerInput = cancelTurnRequestSchema.extend({
  instruction: z.string().min(1).max(32768).refine((value) => Boolean(value.trim())),
})
const openThreadInput = z.strictObject({
  title: z.string().trim().min(1).max(160),
  initialBrief: z.string().trim().min(1).max(32768),
  cwd: projectDirectorySchema.optional(),
})
const readThreadInput = z.strictObject({ sessionId: idSchema, limit: z.int().min(1).max(30).optional() })
export const routerToolSchemas = {
  list_workers: z.strictObject({}),
  recall_context: recallFields,
  dispatch_worker: dispatchInput,
  stop_worker: cancelTurnRequestSchema,
  steer_worker: steerInput,
  open_task_thread: openThreadInput,
  read_task_thread: readThreadInput,
}
export const routerToolNames = ['list_workers', 'recall_context', 'dispatch_worker', 'stop_worker', 'steer_worker', 'open_task_thread', 'read_task_thread'] as const
const callSchema = z.strictObject({
  name: z.enum(routerToolNames), callId: z.string().min(1).max(160), input: z.unknown(),
})

type MutationEffects = NonNullable<ReturnType<typeof commitRouterMutation>>
export type RouterTool = (call: unknown) => Promise<unknown> | unknown

export function createRouterTools(db: ReturnType<typeof openDatabase>, task: TurnV2, options: {
  maxSettledOrder: number
  recall?: McpBroker['readRecall']
  control?: RouterControl
  threads?: TaskThreadHooks
  signal: AbortSignal
  opening: () => string
  onMutation: (result: MutationEffects) => void
}) {
  const { signal } = options
  let calls = 0
  let threadRead = false
  const live = () => !signal.aborted && Boolean(liveRouter(db, task))

  function clarify() {
    if (live()) clarifyRouterDecision(db, task, Date.now())
    return { error: clarification }
  }

  function denyControl() {
    return threadRead ? { error: clarification } : clarify()
  }

  function read(name: 'list_workers' | 'recall_context' | 'read_task_thread', args: unknown) {
    return readTransaction(db, () => {
      if (!live()) return { error: '任务已取消或代次已更新' }
      if (name === 'read_task_thread') {
        const parsed = readThreadInput.safeParse(args)
        if (!parsed.success) return { error: '查询参数无效' }
        const { sessionId, limit = 12 } = parsed.data
        if (!findTaskThread(db, sessionId, task.sessionId)) return { error: '子任务会话不存在' }
        threadRead = true
        return readThreadForRouter(db, sessionId, limit)
      }
      if (name === 'recall_context') {
        if (!options.recall) return { error: '召回不可用' }
        try {
          return options.recall({ sessionId: task.sessionId, watermarkSeq: task.inputWatermarkSeq,
            maxSettledOrder: options.maxSettledOrder }, args)
        } catch { return { error: '召回失败或参数无效' } }
      }
      if (!routerToolSchemas.list_workers.safeParse(args).success) return { error: '查询参数无效' }
      const { tasks } = listTasks(db, task.sessionId, 20, 0, true, true)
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
      if (call && typeof call === 'object' && 'name' in call && (call.name === 'stop_worker' || call.name === 'steer_worker')) {
        return denyControl()
      }
      return { error: '工具调用无效' }
    }
    const { name, callId, input: args } = parsed.data
    if (name === 'list_workers' || name === 'recall_context' || name === 'read_task_thread') return read(name, args)
    if (name === 'open_task_thread') {
      const request = openThreadInput.safeParse(args)
      if (!request.success || !options.threads?.workerEnabled) return { error: '子任务参数无效或执行不可用' }
      try {
        const threadOptions = { ...options.threads, maxPromptBytes, allowDispatch: !options.control }
        const result = commitRouterMutation(db, task, { action: name, callId, ...request.data }, Date.now(), threadOptions)
        if (!result) return { error: '子任务创建未获授权或参数冲突' }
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
        Date.now(), { allowDispatch: !options.control })
      if (!result) return { error: '派发未获授权、参数冲突或附件不属于本次请求' }
      if (result.worker) options.onMutation(result)
      return result.result
    }
    const target = routerToolSchemas[name].safeParse(args)
    if (!target.success) return denyControl()
    const { expectedTurnId, expectedGeneration } = target.data
    const instruction = 'instruction' in target.data && typeof target.data.instruction === 'string' ? target.data.instruction : undefined
    const { control } = options
    if (!control || control.intent !== (name === 'stop_worker' ? 'stop' : 'steer')
      || control.turnId !== expectedTurnId || control.generation !== expectedGeneration
      || normalizeSteerInstruction(control.instruction ?? '') !== normalizeSteerInstruction(instruction ?? '')) return denyControl()
    const result = commitRouterMutation(db, task, { action: name, callId, turnId: expectedTurnId,
      generation: expectedGeneration, instruction: control.instruction }, Date.now())
    if (!result) return clarify()
    if (result.cancellation) options.onMutation(result)
    return result.result
  }

  return { live, tool }
}
