import type { ContentBlock } from '@agentclientprotocol/sdk'
import { z } from 'zod'
import { attachmentIdsSchema, cancelTurnRequestSchema, steerRequestSchema } from '@hachimi/protocol'
import type { TurnV2 } from '@hachimi/protocol'
import type { AgentExecutor } from '../acp/agent-executor.ts'
import { dispatchWorker } from '../db/primary-admission.ts'
import { readTaskContext } from '../db/primary-read.ts'
import { findTask, listTasks } from '../db/primary-tasks.ts'
import type { openDatabase } from '../db/database.ts'

import type { AttachmentStore } from './attachments.ts'
import type { McpBroker } from './mcp-broker.ts'
import { routerPrompt } from './primary-context.ts'

const dispatchInput = z.strictObject({
  dispatchKey: z.string().min(1).max(160), title: z.string().trim().min(1).max(160),
  instruction: z.string().trim().min(1).max(32768), attachmentIds: attachmentIdsSchema.optional(),
})
const emptyInput = z.strictObject({})
const toolNames = ['dispatch_worker', 'list_workers', 'stop_worker', 'steer_worker', 'recall_context'] as const
const callSchema = z.strictObject({ name: z.enum(toolNames), callId: z.string().min(1).max(160), input: z.unknown() })

export type RouterModel = (input: {
  userText: string
  attachmentIds: readonly string[]
  context?: { blocks: readonly ContentBlock[] }
  signal: AbortSignal
  text: (text: string) => void
  tool: (call: unknown) => unknown
}) => Promise<'completed' | 'cancelled' | 'failed' | 'interrupted_unknown'>

type Intent = { action: 'stop' | 'steer'; id: string; generation: number; instruction?: string }
function readIntent(text: string, referenced?: { id: string; generation: number }): Intent | undefined {
  if (referenced && /^\/stop\s*$/u.test(text)) return { ...referenced, action: 'stop' }
  const quotedSteer = referenced && /^\/steer\s+([\s\S]+)$/u.exec(text)
  if (referenced && quotedSteer?.[1]?.trim() && !/^\/steer\s+\S+\s+\d+\s/u.test(text)) {
    return { ...referenced, action: 'steer', instruction: quotedSteer[1].trim() }
  }
  const stop = /^\/stop\s+(\S+)\s+(\d+)\s*$/u.exec(text)
  if (stop?.[1]) return { action: 'stop', id: stop[1], generation: Number(stop[2]) }
  const steer = /^\/steer\s+(\S+)\s+(\d+)\s+([\s\S]+)$/u.exec(text)
  if (steer?.[1] && steer[3]?.trim()) return { action: 'steer', id: steer[1], generation: Number(steer[2]), instruction: steer[3].trim() }
}

export function createRouterChannel(db: ReturnType<typeof openDatabase>, model: RouterModel | undefined, hooks: {
  attachments?: AttachmentStore
  recall?: McpBroker['readRecall']
  publish: (task: TurnV2) => void
  cancel: (turnId: string, generation: number, instruction?: string) => unknown
}) {
  return {
    enabled: Boolean(model),
    async execute(task: TurnV2, input: { instruction: string; attachmentIds: string[]; desktop: boolean },
      signal: AbortSignal, text: (text: string) => void, dispatched: () => void) {
      if (!model) return 'failed' as const
      const snapshot = readTaskContext(db, task)
      const userText = snapshot.originText
      const intent = readIntent(userText, snapshot.replyTo?.activeWorker)
      const blocks = await routerPrompt(snapshot, hooks.attachments, input.attachmentIds, userText, Boolean(hooks.recall))
      signal.throwIfAborted()
      let mutationAllowed = Boolean(userText.trim())
      return model({
        userText, attachmentIds: input.attachmentIds, signal, text, context: { blocks },
        tool(call) {
          if (signal.aborted) return { error: '任务已取消' }
          const parsed = callSchema.safeParse(call)
          if (!parsed.success) return { error: '工具调用无效' }
          const { name, callId, input: args } = parsed.data
          if (name === 'recall_context') {
            const current = findTask(db, task.id)
            if (!hooks.recall || current?.executionStatus !== 'running' || current.generation !== task.generation
              || current.runEpoch !== task.runEpoch) return { error: '召回不可用' }
            mutationAllowed = false
            try {
              return hooks.recall({ sessionId: task.sessionId, watermarkSeq: task.inputWatermarkSeq,
                maxSettledOrder: snapshot.maxSettledOrder }, args)
            } catch { return { error: '召回失败或参数无效' } }
          }
          if (name === 'list_workers') {
            if (!emptyInput.safeParse(args).success) return { error: '查询参数无效' }
            mutationAllowed = false
            const { tasks } = listTasks(db, task.sessionId, 20, 0, true, true)
            return tasks.map((worker) => ({
              turnId: worker.id, title: worker.title.replace(/[\u0000-\u001f\u007f]/gu, ' '), status: worker.executionStatus,
              elapsedMs: Math.max(0, (worker.endedAtMs ?? Date.now()) - worker.startedAtMs),
              hasPendingApproval: worker.hasPendingApproval, generation: worker.generation,
            }))
          }
          const current = findTask(db, task.id)
          if (!mutationAllowed || current?.executionStatus !== 'running' || current.generation !== task.generation
            || current.runEpoch !== task.runEpoch || current.userMessageId !== task.userMessageId) {
            return { error: '此输入没有待执行的用户操作' }
          }
          if (name === 'dispatch_worker') {
            const dispatch = dispatchInput.safeParse(args)
            if (intent || !dispatch.success) return { error: '派发参数或用户意图无效' }
            const result = dispatchWorker(db, task.id, task.userMessageId, callId, dispatch.data, Date.now(), input.desktop)
            if (!result) return { error: '派发参数或附件不属于此用户消息' }
            dispatched()
            if (result.created) hooks.publish(result.task)
            return { workerTurnId: result.task.id }
          }
          const action = name === 'stop_worker' ? 'stop' : 'steer'
          const parsedTarget = action === 'stop' ? cancelTurnRequestSchema.safeParse(args) : steerRequestSchema.safeParse(args)
          if (!parsedTarget.success) return { error: '操作参数无效' }
          const target = parsedTarget.data
          const instruction = 'instruction' in target && typeof target.instruction === 'string' ? target.instruction : undefined
          if (!intent || intent.action !== action || intent.id !== target.expectedTurnId || intent.generation !== target.expectedGeneration
            || intent.instruction !== instruction) return { error: '请在工作台确认要操作的具体任务与代次' }
          return hooks.cancel(target.expectedTurnId, target.expectedGeneration, instruction) ?? { error: '目标任务已变更' }
        },
      })
    },
  }
}

export function fakeRouterModel(executor: AgentExecutor): RouterModel {
  return ({ userText, signal, text, tool, context }) => executor.execute({
    sessionId: 'router', text: userText, signal, isolated: true,
    blocks: context ? [...context.blocks] : [{ type: 'text', text: userText, _meta: { 'hachimi/context': 'router' } }],
    onUpdate(update) {
      if (update.type === 'agent_message_chunk') text(update.text)
      if (update.type === 'hachimi_router_tool') tool({ name: update.name, callId: update.callId, input: update.input })
    },
    async onPermission() { return { outcome: 'cancelled' } },
  })
}
