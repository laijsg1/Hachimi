import type { McpServer } from '@agentclientprotocol/sdk'
import type { TurnV2 } from '@hachimi/protocol'
import { z } from 'zod'
import type { openDatabase } from '../db/database.ts'
import { checkHandbackEligibility, handbackEnabled } from '../db/worker-handbacks.ts'
import type { HandbackInput } from '../db/worker-handbacks.ts'
import type { BrokerGrant, createBrokerGrants, HandbackBinding } from './broker-grants.ts'
import { BrokerError } from './broker-http.ts'
import type { BrokerRpc } from './broker-http.ts'
import { brokerServerName } from './broker-recall.ts'
import type { TurnProgress } from './turn-progress.ts'

export type HandbackPayload = HandbackInput
export type HandbackContext = {
  hasExternalCall: () => boolean
  hasAccepted: () => boolean
  onAccepted: (handback: HandbackPayload) => void
}

export const handbackFields = z.strictObject({
  reason: z.enum(['wrong_chain', 'wrong_scope', 'missing_context', 'misrouted_control']),
  summary: z.string().trim().min(1).max(1000),
  suggestedAction: z.enum(['direct_reply', 'new_chain', 'open_task_thread', 'clarify', 'other_chain']).optional(),
  suggestedChainId: z.uuid().optional(),
})

const handbackCall = z.strictObject({
  name: z.literal('handback_to_router'),
  arguments: z.unknown().optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
})

const { $schema: _, ...handbackInputSchema } = z.toJSONSchema(handbackFields, { io: 'input' })

export const handbackDefinition = {
  name: 'handback_to_router',
  description: '在尚未执行任何外部写入前，将错链、越界、缺上下文或误派控制类请求退回给 Router 重新决策。',
  inputSchema: handbackInputSchema,
}

export function mountHandback(
  db: ReturnType<typeof openDatabase>,
  grants: ReturnType<typeof createBrokerGrants>,
  url: string,
  task: TurnV2,
  progress: TurnProgress,
  signal: AbortSignal,
  index: number,
  context: Partial<HandbackContext> = {},
) {
  if (!handbackEnabled(db, task)) return
  const fullContext: HandbackContext = {
    hasExternalCall: context.hasExternalCall ?? (() => false),
    hasAccepted: context.hasAccepted ?? (() => false),
    onAccepted: context.onAccepted ?? (() => {}),
  }
  const grant = grants.issue({
    turnId: task.id, runEpoch: task.runEpoch, executionGeneration: task.generation,
    handback: true, context: fullContext,
  }, task, progress, signal)
  const server = {
    type: 'http', name: brokerServerName(index), url,
    headers: [{ name: 'Authorization', value: 'Bearer ' + grant.token }],
  } satisfies McpServer
  return {
    server,
    revoke() {
      grant.revoke()
      return grant.drain()
    },
  }
}

function handbackResponse(payload: object, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...(isError && { isError: true }),
  }
}

export function dispatchHandback(
  db: ReturnType<typeof openDatabase>,
  grants: ReturnType<typeof createBrokerGrants>,
  grant: BrokerGrant,
  binding: HandbackBinding,
  { method, params }: BrokerRpc,
) {
  if (method === 'tools/list') return { tools: [handbackDefinition] }
  if (method !== 'tools/call') throw new BrokerError(400, 'broker_method_unknown')
  const parsed = handbackCall.safeParse(params)
  if (!parsed.success) throw new BrokerError(400, 'broker_params_invalid')
  const args = handbackFields.safeParse(parsed.data.arguments ?? {})
  if (!args.success) return handbackResponse({ ok: false, error: 'invalid_handback_arguments' }, true)
  if (binding.context.hasAccepted()) return handbackResponse({ ok: false, error: 'handback_already_accepted' }, true)
  if (binding.context.hasExternalCall()) return handbackResponse({ ok: false, error: 'external_call_already_started' }, true)
  const eligibility = checkHandbackEligibility(db, grant.task)
  if (!eligibility.ok) return handbackResponse(eligibility, true)
  if (binding.context.hasExternalCall()) return handbackResponse({ ok: false, error: 'external_call_already_started' }, true)
  grants.revokeTurnGrants(grant.task.id, grant.id)
  binding.context.onAccepted(args.data)
  return handbackResponse({
    ok: true,
    accepted: true,
    message: 'Handback accepted. End your turn cleanly without replying to the user.',
  })
}
