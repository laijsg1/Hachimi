import type { ContentBlock } from '@agentclientprotocol/sdk'
import type { ReplyToSummary, TurnV2 } from '@hachimi/protocol'
import type { AgentExecutor } from '../acp/agent-executor.ts'
import { readTaskContext } from '../db/primary-read.ts'
import type { readTurnInput } from '../db/primary-tasks.ts'
import type { openDatabase } from '../db/database.ts'
import type { AttachmentStore } from './attachments.ts'
import type { McpBroker } from './mcp-broker.ts'
import { routerPrompt } from './primary-context.ts'
import type { RouterCoordServer } from './router-coord-server.ts'
import type { RouterIntentVerifier } from './router-intent-guard.ts'
import { createRouterTools } from './router-tools.ts'
import type { RouterTool } from './router-tools.ts'

type Reference = ReplyToSummary & { activeWorker?: { id: string; generation: number } }
type RouterStatus = Awaited<ReturnType<AgentExecutor['execute']>>

export type RouterModel = (input: {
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
  attachments?: AttachmentStore
  recall?: McpBroker['readRecall']
  coord?: RouterCoordServer
  verifier?: RouterIntentVerifier
  available?: () => boolean
}) {
  return {
    get enabled() { return Boolean(model && (hooks.available?.() ?? true)) },
    async execute(task: TurnV2, input: ReturnType<typeof readTurnInput>, outer: AbortSignal,
      handlers: Pick<Parameters<typeof createRouterTools>[2], 'opening' | 'onMutation'> & { text: (delta: string) => void }) {
      if (!model || hooks.available?.() === false) return 'failed' as const
      const round = new AbortController()
      const signal = AbortSignal.any([outer, round.signal])
      const snapshot = readTaskContext(db, task)
      const userText = snapshot.originText
      const ref = snapshot.replyTo
      const replyTo = ref && { id: ref.id, role: ref.role, turnId: ref.turnId, previewText: ref.previewText, activeWorker: ref.activeWorker }
      const tools = createRouterTools(db, task, {
        ...handlers, signal, maxSettledOrder: snapshot.maxSettledOrder, recall: hooks.recall, verifier: hooks.verifier,
      })
      const issued = hooks.coord?.issue(task, signal, tools.live, tools.tool, () => round.abort())
      try {
        const blocks = await routerPrompt(snapshot, hooks.attachments, input.attachmentIds, userText, Boolean(hooks.recall))
        signal.throwIfAborted()
        return await model({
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

export function fakeRouterModel(executor: AgentExecutor): RouterModel {
  return ({ userText, signal, text, tool, context, onDisconnected }) => executor.execute({
    sessionId: 'router', text: userText, signal, isolated: true, onDisconnected,
    blocks: context ? [...context.blocks] : [{ type: 'text', text: userText, _meta: { 'hachimi/context': 'router' } }],
    async onUpdate(update) {
      if (update.type === 'agent_message_chunk') text(update.text)
      if (update.type === 'hachimi_router_tool') await tool({ name: update.name, callId: update.callId, input: update.input })
    },
    async onPermission() { return { outcome: 'cancelled' } },
  })
}
