import { z } from 'zod'
import type { mountMcp, mcpCall } from './mcp.ts'

const identity = z.object({ turnId: z.string(), generation: z.number() })
const source = z.strictObject({
  sourceMessageId: z.string(), replyToMessageId: z.string().nullable(),
  originUserText: z.string(), referencedWorker: identity.nullable(),
})
const activeWorkers = z.array(identity.extend({ originUserText: z.string() }))
const intentInput = z.discriminatedUnion('version', [
  source.extend({ version: z.literal(1), activeWorkers }),
  z.strictObject({ version: z.literal(2), messages: z.array(source.extend({ seq: z.number() })), activeWorkers }),
])

export function readIntentPrompt(text: string) {
  const start = 'Classify the current authenticated user message about active workers.'
  if (!text.startsWith(start)) return
  return intentInput.parse(JSON.parse(text.slice(text.indexOf('\n') + 1)))
}

export function intentReply(input: ReturnType<typeof readIntentPrompt>, step?: {
  intent: 'none' | 'stop' | 'steer' | 'append' | 'ambiguous'; target?: string; instruction?: string; source?: string
}) {
  if (!step || step.intent === 'none' || step.intent === 'ambiguous') return { intent: step?.intent ?? 'none' }
  const source = input?.version === 1 ? input : input?.messages.find((message) => message.originUserText === step.source)
  const target = step.target
    ? input?.activeWorkers.find(({ originUserText }) => originUserText === step.target) : source?.referencedWorker ?? input?.activeWorkers[0]
  return { intent: step.intent, targetTurnId: target?.turnId, instruction: step.instruction, ...(input?.version === 2 && { sourceMessageId: source?.sourceMessageId }) }
}

export function visibleControlTarget(blocks: { type: string; text?: string; _meta?: Record<string, unknown> }[]) {
  const text = blocks.find((block) => block.type === 'text' && block._meta?.['hachimi/context'] === 'control-targets')?.text
  const target = text && z.array(identity).nonempty().parse(JSON.parse(text))[0]
  if (!target) throw new Error('Missing visible Worker target')
  return { expectedTurnId: target.turnId, expectedGeneration: target.generation }
}

export async function coordCall(mcp: Awaited<ReturnType<typeof mountMcp>>, call: z.output<typeof mcpCall>,
  toolCallId: string, update: (value: object) => void, signal: AbortSignal) {
  update({ sessionUpdate: 'tool_call', toolCallId, title: call.name, name: 'mcp_hachimi_coord_' + call.name, status: 'in_progress' })
  const result = await mcp.call(call, signal)
  update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' })
  return result
}
