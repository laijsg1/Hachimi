import type { UsageContext } from '../model-usage-types.ts'
import type { ContentBlock } from '@agentclientprotocol/sdk'
import type { ReplyToSummary, TurnV2 } from '@hachimi/protocol'
import type { AgentExecutor } from '../acp/agent-executor.ts'
import { clarifyRouterDecision } from '../db/router-decisions.ts'
import { listTaskThreads } from '../db/task-threads.ts'
import type { TaskThreadHooks } from './task-thread-orchestrator.ts'
import { readTaskContext } from '../db/primary-read.ts'
import type { readTurnInput } from '../db/primary-tasks.ts'
import type { openDatabase } from '../db/database.ts'
import type { AttachmentStore } from './attachments.ts'
import type { McpBroker } from './mcp-broker.ts'
import type { PrimaryAmbient } from './primary-context.ts'
import { routerPrompt } from './primary-context.ts'
import type { RouterCoordServer } from './router-coord-server.ts'
import type { RouterIntentDecision } from './router-intent-guard.ts'
import { createRouterTools } from './router-tools.ts'
import type { RouterTool } from './router-tools.ts'

type Reference = ReplyToSummary & { activeWorker?: { id: string; generation: number } }
type RouterStatus = Awaited<ReturnType<AgentExecutor['execute']>>

export type RouterModel = (input: {
  usage: UsageContext
  userText: string
  attachmentIds: readonly string[]
  context?: { blocks: readonly ContentBlock[]; replyTo?: Reference }
  coordination?: ReturnType<RouterCoordServer['issue']>['server']
  signal: AbortSignal
  onDisconnected?: () => void
  text: (text: string) => void
  tool: RouterTool
}) => Promise<RouterStatus>

export function createRouterChannel(db: ReturnType<typeof openDatabase>, model: RouterModel | undefined, hooks: {
  ambient?: PrimaryAmbient
  attachments?: AttachmentStore
  recall?: McpBroker['readRecall']
  coord?: RouterCoordServer
  available?: () => boolean
  threads?: TaskThreadHooks
}) {
  return {
    get enabled() { return Boolean(model && (hooks.available?.() ?? true)) },
    async execute(task: TurnV2, input: ReturnType<typeof readTurnInput>, outer: AbortSignal, decision: RouterIntentDecision,
      handlers: Pick<Parameters<typeof createRouterTools>[2], 'opening' | 'onMutation'> & { text: (delta: string) => void }) {
      const round = new AbortController()
      const signal = AbortSignal.any([outer, round.signal])
      const snapshot = readTaskContext(db, task)
      const userText = snapshot.originText
      const ref = snapshot.replyTo
      const replyTo = ref && { id: ref.id, role: ref.role, turnId: ref.turnId, previewText: ref.previewText, activeWorker: ref.activeWorker }
      const tools = createRouterTools(db, task, {
        ...handlers, signal, threads: hooks.threads, maxSettledOrder: snapshot.maxSettledOrder, recall: hooks.recall, control: typeof decision === 'object' ? decision : undefined,
      })
      if (signal.aborted) return 'cancelled' as const
      if (decision === 'blocked') {
        clarifyRouterDecision(db, task, Date.now())
        return 'completed' as const
      }
      if (!model || hooks.available?.() === false || input.desktop) {
        if (typeof decision === 'object') {
          await tools.tool({
            name: decision.intent === 'stop' ? 'stop_worker' : 'steer_worker',
            callId: 'verified-control',
            input: { expectedTurnId: decision.turnId, expectedGeneration: decision.generation, ...(decision.instruction !== undefined && { instruction: decision.instruction }) },
          })
          return 'completed' as const
        }
        if (decision === 'ambiguous') clarifyRouterDecision(db, task, Date.now())
        return 'failed' as const
      }
      const issued = hooks.coord?.issue(task, signal, tools.live, tools.tool, () => round.abort())
      try {
        const blocks = await routerPrompt(snapshot, hooks.attachments, input.attachmentIds, userText, Boolean(hooks.recall),
          typeof decision === 'object' ? decision : undefined, listTaskThreads(db, task.sessionId), hooks.ambient?.(task.sessionId))
        signal.throwIfAborted()
        return await model({
          usage: { role: 'router', origin: 'router_coord', productSessionId: task.sessionId, turnId: task.id, turnGeneration: task.generation },
          userText, attachmentIds: input.attachmentIds, signal, context: { blocks, replyTo },
          coordination: issued?.server, onDisconnected: () => round.abort(), tool: tools.tool, text: (delta) => { if (tools.live()) handlers.text(delta) },
        })
      } finally {
        round.abort()
        issued?.revoke()
      }
    },
  }
}
