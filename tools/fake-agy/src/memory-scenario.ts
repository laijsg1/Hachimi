import { z } from 'zod'

const userText = z.strictObject({ userText: z.string(), adjacentAssistantText: z.string().default('') })
const extraction = userText.extend({
  activeItems: z.array(z.strictObject({ id: z.string(), category: z.string(), factKey: z.string(), content: z.string() })).max(120),
})

export function readMemoryPrompt(text: string) {
  if (text.startsWith('Triage authenticated user text for durable memory.')) {
    return { channel: 'memory_triage', ...userText.parse(JSON.parse(text.slice(text.indexOf('\n') + 1))) } as const
  }
  if (text.startsWith('Distill durable memory from authenticated user text.')) {
    return { channel: 'memory_extract', ...extraction.parse(JSON.parse(text.slice(text.indexOf('\n') + 1))) } as const
  }
}

export const memoryReplyStep = z.strictObject({
  type: z.literal('memory_reply'),
  decision: z.enum(['skip', 'distill']).optional(),
  operations: z.array(z.discriminatedUnion('op', [
    z.strictObject({ op: z.literal('upsert'), category: z.string(), factKey: z.string(), content: z.string(), replacesKey: z.string().optional() }),
    z.strictObject({ op: z.literal('forget'), targetKeys: z.array(z.string()) }),
  ])).optional(),
  contains: z.array(z.string()).optional(),
  excludes: z.array(z.string()).optional(),
})

export function memoryReply(input: NonNullable<ReturnType<typeof readMemoryPrompt>>, step?: z.infer<typeof memoryReplyStep>) {
  const serialized = JSON.stringify(input)
  if (step?.contains?.some((text) => !serialized.includes(text)) || step?.excludes?.some((text) => serialized.includes(text))) {
    throw new Error('Unexpected memory prompt')
  }
  if (input.channel === 'memory_triage') return { decision: step?.decision ?? 'skip' }
  const { activeItems } = input
  function getId(key: string) {
    const match = activeItems.find(({ factKey }) => factKey === key)
    if (!match) throw new Error('Missing memory target')
    return match.id
  }
  return { operations: (step?.operations ?? []).map((operation) => {
    if (operation.op === 'forget') return { op: operation.op, targetIds: operation.targetKeys.map(getId) }
    const { replacesKey, ...fact } = operation
    return replacesKey === undefined ? fact : { ...fact, replacesId: getId(replacesKey) }
  }) }
}
