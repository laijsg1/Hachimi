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

const chatRadarWatchPromptSchema = z.looseObject({
  id: z.string(),
  title: z.string().optional(),
  entityId: z.string().optional(),
  publicSearchQuery: z.string().nullable().optional(),
  anchor: z.string().optional(),
})

const provisionalObservationPromptSchema = z.looseObject({
  id: z.string(),
  kind: z.string().optional(),
  bucket: z.string().optional(),
  draftFact: z.string().optional(),
  scopeNote: z.string().optional(),
})

const radarObservationPromptSchema = z.looseObject({
  kind: z.string().optional(),
  bucket: z.string().optional(),
  draftFact: z.string().optional(),
  scopeNote: z.string().optional(),
})

export function readMemoryPrompt(text: string) {
  const payload = () => parseTrailingJson(text)
  if (text.startsWith('Triage this window of authenticated human messages')) {
    const parsed = z.union([
      z.array(z.string()),
      z.object({
        readOnlyPriorContext: z.array(z.object({ human: z.string(), assistant: z.string().optional() })).optional(),
        messages: z.array(z.object({ human: z.string(), precedingAssistant: z.string().optional() })),
        pendingObservations: z.array(z.object({ kind: z.string(), draftFact: z.string() })).optional(),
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
      provisionalObservations: z.array(provisionalObservationPromptSchema).optional(),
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
    const input = z.object({
      sessions: z.array(z.unknown()),
      snapshot: z.string(),
      provisionalObservations: z.array(provisionalObservationPromptSchema).optional(),
    }).parse(payload())
    return { channel: 'memory_dream', userText: JSON.stringify(input.sessions), ...input } as const
  }
  if (text.startsWith('CHAT_RADAR_DREAM')) {
    const input = z.looseObject({
      date: z.string().optional(),
      sessions: z.array(chatRadarSessionSchema).default([]),
      activeCandidates: z.array(chatRadarCandidateSchema).default([]),
      candidates: z.array(chatRadarCandidateSchema).optional(),
      existingWatches: z.array(chatRadarWatchPromptSchema).default([]),
      activeMemory: z.array(chatRadarMemorySchema).default([]),
      provisionalObservations: z.array(radarObservationPromptSchema).optional(),
      recentDismissals: z.array(z.unknown()).default([]),
    }).parse(payload())
    const humanTexts = input.sessions.flatMap(session => session.messages?.map(m => m.human) ?? [])
    const userText = humanTexts.length > 0 ? humanTexts.join('\n') : JSON.stringify(input.sessions)
    return { channel: 'chat_radar_dream', userText, snapshot: '', ...input } as const
  }
  if (text.startsWith('CHAT_FAST_RADAR_GATE')) {
    const input = z.looseObject({
      messages: z.array(z.looseObject({ human: z.string() })).default([]),
      existingWatches: z.array(chatRadarWatchPromptSchema).default([]),
      recentDismissals: z.array(z.unknown()).default([]),
    }).parse(payload())
    return { channel: 'chat_fast_radar_gate', userText: input.messages.map((m) => m.human).join('\n'), snapshot: '', ...input } as const
  }
  if (text.startsWith('CHAT_FAST_RADAR_EXTRACT')) {
    const input = z.looseObject({
      messages: z.array(z.looseObject({ human: z.string() })).default([]),
      existingWatches: z.array(chatRadarWatchPromptSchema).default([]),
      recentDismissals: z.array(z.unknown()).default([]),
    }).parse(payload())
    return { channel: 'chat_fast_radar_extract', userText: input.messages.map((m) => m.human).join('\n'), snapshot: '', ...input } as const
  }
  if (text.startsWith('CHAT_FORGET_SWEEP')) {
    const input = z.looseObject({
      guards: z.array(z.object({ id: z.string(), text: z.string() })).default([]),
      watches: z.array(z.looseObject({ id: z.string() })).default([]),
      candidates: z.array(z.looseObject({ id: z.string() })).default([]),
      exchanges: z.array(z.looseObject({ id: z.string() })).default([]),
    }).parse(payload())
    const userText = [
      ...input.watches.map((w) => JSON.stringify(w)),
      ...input.candidates.map((c) => JSON.stringify(c)),
      ...input.exchanges.map((e) => JSON.stringify(e)),
    ].join('\n')
    return { channel: 'chat_forget_sweep', userText, snapshot: '', ...input } as const
  }
}

const observationStepOp = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('propose'),
    kind: z.enum(['preference', 'user_profile', 'response_style', 'ongoing_fact', 'habit']),
    draftFact: z.string(),
    scopeNote: z.string().optional(),
    sourceMessageIds: z.array(z.string()),
  }),
  z.strictObject({
    op: z.literal('corroborate'),
    observationId: z.string().optional(),
    observationMatch: z.string().optional(),
    observationIndex: z.number().int().nonnegative().optional(),
    draftFact: z.string().optional(),
    scopeNote: z.string().nullable().optional(),
    sourceMessageIds: z.array(z.string()),
  }),
  z.strictObject({
    op: z.literal('promote'),
    observationId: z.string().optional(),
    observationMatch: z.string().optional(),
    observationIndex: z.number().int().nonnegative().optional(),
    memoryOp: z.enum(['add', 'replace', 'reinforce']).optional(),
    targets: z.array(z.string()).optional(),
    content: z.string().optional(),
    category: z.string().optional(),
    factKey: z.string().optional(),
    sourceMessageIds: z.array(z.string()).optional(),
  }),
])

type ProvisionalObservationPromptEntry = z.infer<typeof provisionalObservationPromptSchema>

function resolveObservationIdFromPrompt(
  provisional: readonly ProvisionalObservationPromptEntry[] | undefined,
  opts: { id?: string; match?: string; index?: number },
): string {
  if (opts.id && !opts.id.startsWith('obs_match:') && !opts.id.startsWith('obs_index:')) {
    return opts.id
  }
  const matchSubstr = opts.id?.startsWith('obs_match:') ? opts.id.slice('obs_match:'.length) : opts.match
  if (matchSubstr !== undefined && provisional) {
    const found = provisional.find(
      (obs) => obs.draftFact?.includes(matchSubstr) || obs.scopeNote?.includes(matchSubstr),
    )
    if (found) return found.id
  }
  const idx = opts.id?.startsWith('obs_index:') ? Number(opts.id.slice('obs_index:'.length)) : opts.index
  if (idx !== undefined && Number.isInteger(idx) && idx >= 0 && provisional?.[idx]) {
    return provisional[idx]!.id
  }
  return opts.id ?? ''
}

type ChatRadarWatchPromptEntry = z.infer<typeof chatRadarWatchPromptSchema>

function resolveWatchIdFromPrompt(
  existingWatches: readonly ChatRadarWatchPromptEntry[] | undefined,
  rawId: string,
): string {
  if (!existingWatches?.length) return rawId
  if (rawId.startsWith('watch_match:')) {
    const needle = rawId.slice('watch_match:'.length)
    const found = existingWatches.find((watch) =>
      watch.title?.includes(needle)
      || watch.publicSearchQuery?.includes(needle)
      || watch.entityId?.includes(needle)
      || watch.anchor?.includes(needle),
    )
    return found?.id ?? rawId
  }
  if (rawId.startsWith('watch_index:')) {
    const idx = Number(rawId.slice('watch_index:'.length))
    if (Number.isInteger(idx) && idx >= 0 && existingWatches[idx]) return existingWatches[idx]!.id
  }
  return rawId
}

function resolveRadarWatchRefs(
  existingWatches: readonly ChatRadarWatchPromptEntry[] | undefined,
  entries: readonly Record<string, unknown>[] | undefined,
  fields: readonly string[],
): Record<string, unknown>[] {
  if (!entries?.length) return []
  return entries.map((entry) => {
    let updated: Record<string, unknown> | undefined
    for (const field of fields) {
      const value = entry[field]
      if (typeof value === 'string' && (value.startsWith('watch_match:') || value.startsWith('watch_index:'))) {
        const resolved = resolveWatchIdFromPrompt(existingWatches, value)
        if (resolved !== value) {
          updated ??= { ...entry }
          updated[field] = resolved
        }
      }
    }
    return updated ?? entry
  })
}

export const memoryReplyStep = z.strictObject({
  type: z.literal('memory_reply'), decision: z.enum(['skip', 'distill', 'extract']).optional(),
  operations: z.array(z.object({
    op: z.enum(['add', 'replace', 'reinforce', 'forget', 'retire']),
    bucket: z.enum(['user', 'memory']).optional(),
    targets: z.array(z.string()).optional(),
    category: z.string().optional(),
    factKey: z.string().optional(),
    content: z.string().optional(),
    tier: z.enum(['core', 'archival']).optional(),
    sourceMessageIds: z.array(z.string()).optional(),
  })).optional(),
  observations: z.array(observationStepOp).optional(),
  candidateUpserts: z.array(z.record(z.string(), z.unknown())).optional(),
  watches: z.array(z.record(z.string(), z.unknown())).optional(),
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
  if (input.channel === 'chat_fast_radar_gate') return { decision: step?.decision === 'extract' ? 'extract' : 'skip' }
  if (input.channel === 'chat_fast_radar_extract') {
    return {
      watches: resolveRadarWatchRefs(input.existingWatches, step?.watches, ['mergeIntoWatchId', 'linkToWatchId']),
      resolutions: resolveRadarWatchRefs(input.existingWatches, step?.resolutions, ['watchId']),
    }
  }
  if (input.channel === 'chat_radar_dream') {
    return {
      candidateUpserts: resolveRadarWatchRefs(input.existingWatches, step?.candidateUpserts, ['mergeIntoWatchId', 'linkToWatchId']),
      resolutions: resolveRadarWatchRefs(input.existingWatches, step?.resolutions, ['watchId']),
    }
  }
  if (input.channel === 'chat_forget_sweep') {
    const matchesGuards = (fields: unknown[]) => {
      const haystack = fields.filter((v): v is string => typeof v === 'string' && v.length > 0).join('\n').toLowerCase()
      if (!haystack) return false
      return input.guards.some((g) => {
        const needle = g.text.trim().toLowerCase()
        return needle.length > 0 && (haystack.includes(needle) || needle.includes(haystack))
      })
    }
    return {
      matchedWatchIds: input.watches
        .filter((w) => matchesGuards([w.title, w.anchor, w.entityId, w.publicSearchQuery]))
        .map((w) => w.id),
      matchedCandidateIds: input.candidates
        .filter((c) => matchesGuards([c.title, c.anchor, c.entityId, c.publicSearchQuery]))
        .map((c) => c.id),
      matchedExchangeIds: input.exchanges
        .filter((e) => matchesGuards([e.user, e.assistant]))
        .map((e) => e.id),
    }
  }
  const provisional = 'provisionalObservations' in input ? input.provisionalObservations : undefined
  const operations = (step?.operations ?? []).map((op) => {
    if (!op.targets?.length) return op
    return {
      ...op,
      targets: op.targets.map((target) => {
        if (target.startsWith('obs_match:') || target.startsWith('obs_index:')) {
          const resolved = resolveObservationIdFromPrompt(provisional, { id: target })
          return resolved || target
        }
        return target
      }),
    }
  })
  if (step?.observations === undefined) return { operations }
  const observations = step.observations.map((obs) => {
    if (obs.op === 'propose') return obs
    const { observationId, observationMatch, observationIndex, ...rest } = obs
    return {
      ...rest,
      observationId: resolveObservationIdFromPrompt(provisional, {
        id: observationId,
        match: observationMatch,
        index: observationIndex,
      }),
    }
  })
  return { operations, observations }
}
