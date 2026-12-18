import { z } from 'zod'

function parseTrailingJson(text: string): unknown {
  const trimmed = text.trimEnd()
  const lastNewline = trimmed.lastIndexOf('\n')
  const tail = lastNewline === -1 ? trimmed : trimmed.slice(lastNewline + 1)
  try {
    return JSON.parse(tail) as unknown
  } catch {
    const lines = trimmed.split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i]!.trimStart().startsWith('{')) continue
      try {
        return JSON.parse(lines.slice(i).join('\n')) as unknown
      } catch {
        // Keep scanning upwards for the outer '{' of a multi-line trailing JSON payload.
      }
    }
    throw new Error('Invalid trailing JSON payload in prompt')
  }
}

const chatRadarCandidateSchema = z.looseObject({
  candidateId: z.string().optional(),
  topicKey: z.string().optional(),
  status: z.string().optional(),
})

const chatRadarMemorySchema = z.looseObject({
  handle: z.string().optional(),
  bucket: z.enum(['user', 'memory']).optional(),
  category: z.string(),
  content: z.string(),
})

const chatRadarSessionSchema = z.looseObject({
  sessionId: z.string().optional(),
  messages: z.array(z.looseObject({ human: z.string() })).optional(),
})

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
      messages: z.array(z.looseObject({
        id: z.string().optional(),
        date: z.string().optional(),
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
  if (text.startsWith('CHAT_RADAR_DREAM')) {
    const input = z.looseObject({
      date: z.string().optional(),
      sessions: z.array(chatRadarSessionSchema).default([]),
      activeCandidates: z.array(chatRadarCandidateSchema).default([]),
      candidates: z.array(chatRadarCandidateSchema).optional(),
      existingWatches: z.array(z.unknown()).default([]),
      activeMemory: z.array(chatRadarMemorySchema).default([]),
      recentDismissals: z.array(z.unknown()).default([]),
    }).parse(parseTrailingJson(text))
    const humanTexts = input.sessions.flatMap(session => session.messages?.map(m => m.human) ?? [])
    const userText = humanTexts.length > 0 ? humanTexts.join('\n') : JSON.stringify(input.sessions)
    return { channel: 'chat_radar_dream', userText, snapshot: '', ...input } as const
  }
}

export const memoryReplyStep = z.strictObject({
  type: z.literal('memory_reply'), decision: z.enum(['skip', 'distill']).optional(),
  operations: z.array(z.object({
    op: z.enum(['add', 'replace', 'reinforce', 'forget', 'retire']),
    bucket: z.enum(['user', 'memory']).optional(),
    targets: z.array(z.string()).optional(),
    category: z.string().optional(),
    factKey: z.string().optional(),
    content: z.string().optional(),
    sourceMessageIds: z.array(z.string()).optional(),
  })).optional(),
  candidateUpserts: z.array(z.record(z.string(), z.unknown())).optional(),
  resolutions: z.array(z.record(z.string(), z.unknown())).optional(),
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
  if (input.channel === 'chat_radar_dream') {
    return {
      candidateUpserts: step?.candidateUpserts ?? [],
      resolutions: step?.resolutions ?? [],
    }
  }
  return { operations: step?.operations ?? [] }
}
