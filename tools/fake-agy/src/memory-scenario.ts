import { z } from 'zod'

export function readMemoryPrompt(text: string) {
  const payload = () => JSON.parse(text.slice(text.indexOf('\n') + 1)) as unknown
  if (text.startsWith('Triage this window of authenticated human messages')) {
    const parsed = z.union([
      z.array(z.string()),
      z.object({
        readOnlyPriorContext: z.array(z.object({ human: z.string(), assistant: z.string().optional() })).optional(),
        messages: z.array(z.object({ human: z.string(), precedingAssistant: z.string().optional() })),
      }),
    ]).parse(payload())
    const userText = Array.isArray(parsed) ? parsed.join('\n') : parsed.messages.map(m => m.human).join('\n')
    return { channel: 'memory_triage', userText, ...(Array.isArray(parsed) ? {} : parsed), snapshot: '' } as const
  }
  if (text.startsWith('Review this completed conversation window.')) {
    const input = z.object({
      readOnlyPriorContext: z.array(z.object({
        date: z.string().optional(),
        human: z.string(),
        assistant: z.string().optional(),
      })).optional(),
      messages: z.array(z.object({
        human: z.string(),
        assistant: z.string().optional(),
        precedingAssistant: z.string().optional(),
        replyAssistant: z.string().optional(),
      })),
      snapshot: z.string(),
    }).parse(payload())
    return { channel: 'memory_extract', userText: input.messages.map(m => m.human).join('\n'), ...input } as const
  }
  if (text.startsWith('You are a backend memory unlearning safety verifier.')) {
    const input = z.object({
      bucket: z.enum(['user', 'memory']),
      guards: z.array(z.object({ id: z.string(), text: z.string() })),
      candidates: z.array(z.object({ index: z.number().int().nonnegative(), content: z.string() })),
    }).parse(payload())
    return { channel: 'memory_guard', userText: input.candidates.map(c => c.content).join('\n'), snapshot: '', ...input } as const
  }
  if (text.startsWith('Orient: inspect both memory buckets')) {
    const input = z.object({ sessions: z.array(z.unknown()), snapshot: z.string() }).parse(payload())
    return { channel: 'memory_dream', userText: JSON.stringify(input.sessions), ...input } as const
  }
}

export const memoryReplyStep = z.strictObject({
  type: z.literal('memory_reply'), decision: z.enum(['skip', 'distill']).optional(),
  operations: z.array(z.object({ op: z.enum(['add', 'replace', 'forget', 'retire']), bucket: z.enum(['user', 'memory']),
    targets: z.array(z.string()).optional(), category: z.string().optional(), factKey: z.string().optional(), content: z.string().optional() })).optional(),
  contains: z.array(z.string()).optional(), excludes: z.array(z.string()).optional(),
})

export function memoryReply(input: NonNullable<ReturnType<typeof readMemoryPrompt>>, step?: z.infer<typeof memoryReplyStep>) {
  const serialized = JSON.stringify(input)
  if (step?.contains?.some(text => !serialized.includes(text)) || step?.excludes?.some(text => serialized.includes(text))) {
    throw new Error('Unexpected memory prompt')
  }
  if (input.channel === 'memory_triage') return { decision: step?.decision ?? 'skip' }
  if (input.channel === 'memory_guard') {
    return {
      results: input.candidates.map(c => ({
        index: c.index,
        matchedGuardIds: input.guards
          .filter(g => c.content.toLowerCase().includes(g.text.toLowerCase()) || g.text.toLowerCase().includes(c.content.toLowerCase()))
          .map(g => g.id),
      })),
    }
  }
  return { operations: step?.operations ?? [] }
}
