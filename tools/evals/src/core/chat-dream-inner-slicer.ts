import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import {
  defaultInnerDir,
  ensureOutsideRepoDir,
  parseScrubbedCandidatesFile,
} from './inner-scrub-privacy.ts'
import type {
  ScrubbedCandidate,
  ScrubbedConversationReplay,
} from './inner-scrub-privacy.ts'
import { putJSON } from './storage.ts'

export const SIX_HOURS_MS = 6 * 60 * 60 * 1000
const DEFAULT_ASSISTANT_EXCERPT_CHARS = 240
const DEFAULT_MAX_EPISODES_PER_WINDOW = 5

export const chatDreamCategories = [
  'both',
  'memory_only',
  'radar_only',
  'ignore',
  'uncertain',
] as const

export type ChatDreamCategory = typeof chatDreamCategories[number]

export const chatDreamCategorySchema = z.enum(chatDreamCategories)

export const chatDreamMemoryEntrySchema = z.strictObject({
  interest: z.string().trim().min(1),
  category: z.string().trim().min(1).optional(),
  rationale: z.string().trim().min(1).optional(),
})

export const chatDreamRadarEntrySchema = z.strictObject({
  title: z.string().trim().min(1),
  queries: z.array(z.string().trim().min(1)).default([]),
  interruptCriteria: z.string().trim().min(1).optional(),
})

export const prelabelProposalSchema = z.strictObject({
  model: z.string().trim().min(1),
  category: chatDreamCategorySchema,
  memories: z.array(chatDreamMemoryEntrySchema).default([]),
  radars: z.array(chatDreamRadarEntrySchema).default([]),
  reason: z.string().trim().min(1),
  confidence: z.enum(['high', 'medium', 'low']).optional(),
})

export const chatDreamTurnSchema = z.strictObject({
  messageRef: z.string().trim().min(1),
  timestamp: z.string().trim().min(1),
  user: z.string(),
  assistantExcerpt: z.string().optional(),
})

export const chatDreamEpisodeSchema = z.strictObject({
  episodeKey: z.string().trim().min(1),
  sessionLabel: z.string().trim().min(1),
  date: z.string().trim().min(1),
  turns: z.array(chatDreamTurnSchema).min(1),
})

export const chatDreamExistingContextSchema = z.strictObject({
  activeMemories: z.array(z.strictObject({
    id: z.string().optional(),
    category: z.string().optional(),
    factKey: z.string(),
    content: z.string(),
  })).optional(),
  existingWatches: z.array(z.strictObject({
    title: z.string(),
    queries: z.array(z.string()).optional(),
  })).optional(),
  notes: z.string().optional(),
})

export const chatDreamCalibrationItemSchema = z.strictObject({
  itemId: z.string().regex(/^[a-z0-9][a-z0-9_.:-]+$/iu),
  source: z.enum(['inner', 'dev_synthetic']),
  title: z.string().trim().min(1),
  episodes: z.array(chatDreamEpisodeSchema).min(1),
  existingContext: chatDreamExistingContextSchema.optional(),
  modelPrelabels: z.strictObject({
    neon: prelabelProposalSchema.optional(),
    opus: prelabelProposalSchema.optional(),
  }).optional(),
  disagreementScore: z.number().min(0).max(100).optional(),
  scenarioTag: z.string().trim().min(1).optional(),
  candidateId: z.string().trim().min(1).optional(),
  pseudonyms: z.array(z.string()).optional(),
})

export const chatDreamCalibrationQueueFileSchema = z.strictObject({
  version: z.literal(1),
  createdAt: z.string(),
  items: z.array(chatDreamCalibrationItemSchema),
})

export type ChatDreamMemoryEntry = z.infer<typeof chatDreamMemoryEntrySchema>
export type ChatDreamRadarEntry = z.infer<typeof chatDreamRadarEntrySchema>
export type PrelabelProposal = z.infer<typeof prelabelProposalSchema>
export type ChatDreamTurn = z.infer<typeof chatDreamTurnSchema>
export type ChatDreamEpisode = z.infer<typeof chatDreamEpisodeSchema>
export type ChatDreamExistingContext = z.infer<typeof chatDreamExistingContextSchema>
export type ChatDreamCalibrationItem = z.infer<typeof chatDreamCalibrationItemSchema>
export type ChatDreamCalibrationQueueFile = z.infer<typeof chatDreamCalibrationQueueFileSchema>

export type ConversationTurnInput = {
  role: 'user' | 'assistant' | 'tool' | 'subsession'
  text: string
  timestamp?: string
  sessionLabel?: string
}

export type SliceScrubbedConversationsOptions = {
  candidates: readonly ScrubbedCandidate[]
  syntheticDevCases?: readonly ChatDreamCalibrationItem[]
  prelabelsByItemId?: Record<string, { neon?: PrelabelProposal; opus?: PrelabelProposal }>
  maxEpisodesPerWindow?: number
  episodeGapMs?: number
  assistantExcerptMaxChars?: number
  targetCount?: number
  minSyntheticCount?: number
}

function collapseWhitespace(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
}

function truncateExcerpt(text: string, maxChars: number): string {
  const clean = collapseWhitespace(text)
  if (clean.length <= maxChars) return clean
  return clean.slice(0, Math.max(1, maxChars - 1)).trimEnd() + '…'
}

export function extractCalendarDate(timestamp?: string, fallbackIso?: string): string {
  for (const candidate of [timestamp, fallbackIso]) {
    if (!candidate) continue
    const trimmed = candidate.trim()
    const isoDate = /^(\d{4}-\d{2}-\d{2})(?:[T\s]|$)/u.exec(trimmed)
    if (isoDate?.[1]) return isoDate[1]
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString().slice(0, 10)
    }
  }
  return 'unknown-date'
}

function parseTimestampMs(timestamp?: string): number | null {
  if (!timestamp) return null
  const ms = Date.parse(timestamp)
  return Number.isFinite(ms) ? ms : null
}

function deriveTitle(episodes: readonly ChatDreamEpisode[], fallbackId: string): string {
  const firstUser = episodes[0]?.turns[0]?.user ?? ''
  const singleLine = firstUser.replace(/\s+/g, ' ').trim()
  if (!singleLine) return fallbackId
  if (singleLine.length <= 44) return singleLine
  return singleLine.slice(0, 43).trimEnd() + '…'
}

type RawUserPacket = {
  messageRef: string
  timestamp: string
  parsedMs: number | null
  date: string
  sessionLabel: string
  user: string
  assistantChunks: string[]
}

/**
 * Slices a scrubbed `conversation_replay` candidate into multi-episode windows
 * by detecting session changes, >= 6h time gaps, or calendar day changes.
 */
export function sliceConversationReplayIntoEpisodes(
  candidate: Pick<ScrubbedConversationReplay, 'candidateId' | 'batchId' | 'createdAt'> & {
    turns: readonly ConversationTurnInput[]
  },
  options: {
    episodeGapMs?: number
    assistantExcerptMaxChars?: number
  } = {},
): ChatDreamEpisode[] {
  const episodeGapMs = options.episodeGapMs ?? SIX_HOURS_MS
  const excerptMaxChars = options.assistantExcerptMaxChars ?? DEFAULT_ASSISTANT_EXCERPT_CHARS

  const packets: RawUserPacket[] = []
  let currentPacket: RawUserPacket | null = null

  for (let idx = 0; idx < candidate.turns.length; idx++) {
    const turn = candidate.turns[idx]!
    const turnText = collapseWhitespace(turn.text)
    if (!turnText) continue

    if (turn.role === 'user') {
      const ts = turn.timestamp?.trim() || candidate.createdAt
      const parsedMs = parseTimestampMs(turn.timestamp) ?? parseTimestampMs(candidate.createdAt)
      const date = extractCalendarDate(turn.timestamp, candidate.createdAt)
      const sessionLabel = turn.sessionLabel?.trim() || candidate.batchId || candidate.candidateId
      currentPacket = {
        messageRef: `${candidate.candidateId}#t${idx}`,
        timestamp: ts,
        parsedMs,
        date,
        sessionLabel,
        user: turnText,
        assistantChunks: [],
      }
      packets.push(currentPacket)
    } else if ((turn.role === 'assistant' || turn.role === 'subsession') && currentPacket) {
      currentPacket.assistantChunks.push(turnText)
    }
  }

  if (packets.length === 0) return []

  const episodes: ChatDreamEpisode[] = []
  let currentTurns: ChatDreamTurn[] = []
  let currentSession = packets[0]!.sessionLabel
  let currentDate = packets[0]!.date
  let prevMs = packets[0]!.parsedMs

  const flushEpisode = () => {
    if (currentTurns.length === 0) return
    const episodeIdx = episodes.length + 1
    episodes.push({
      episodeKey: `${candidate.candidateId}-ep${episodeIdx}`,
      sessionLabel: currentSession,
      date: currentDate,
      turns: currentTurns,
    })
    currentTurns = []
  }

  for (const packet of packets) {
    const sessionChanged = currentTurns.length > 0 && packet.sessionLabel !== currentSession
    const dateChanged = currentTurns.length > 0 && packet.date !== currentDate
    const gapExceeded =
      currentTurns.length > 0
      && prevMs !== null
      && packet.parsedMs !== null
      && packet.parsedMs - prevMs >= episodeGapMs

    if (sessionChanged || dateChanged || gapExceeded) {
      flushEpisode()
      currentSession = packet.sessionLabel
      currentDate = packet.date
    }

    const assistantText = packet.assistantChunks.join('\n')
    const turnEntry: ChatDreamTurn = {
      messageRef: packet.messageRef,
      timestamp: packet.timestamp,
      user: packet.user,
      ...(assistantText ? { assistantExcerpt: truncateExcerpt(assistantText, excerptMaxChars) } : {}),
    }
    currentTurns.push(turnEntry)
    if (packet.parsedMs !== null) prevMs = packet.parsedMs
  }

  flushEpisode()
  return episodes
}

function tokenizeForSimilarity(texts: readonly string[]): Set<string> {
  const tokens = new Set<string>()
  for (const raw of texts) {
    const norm = raw.normalize('NFKC').toLowerCase().trim()
    if (!norm) continue
    for (const word of norm.split(/[\s,.;:!?/\\|()[\]{}<>"'，。；：！？、]+/u)) {
      if (!word) continue
      tokens.add(word)
      if (/[\p{Script=Han}]/u.test(word) && word.length >= 2) {
        for (let i = 0; i <= word.length - 2; i++) {
          tokens.add(word.slice(i, i + 2))
        }
      }
    }
  }
  return tokens
}

function jaccardDistance(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) return 0
  if (a.length === 0 || b.length === 0) return 1
  const setA = tokenizeForSimilarity(a)
  const setB = tokenizeForSimilarity(b)
  if (setA.size === 0 && setB.size === 0) return 0
  if (setA.size === 0 || setB.size === 0) return 1
  let intersection = 0
  for (const token of setA) {
    if (setB.has(token)) intersection++
  }
  const union = setA.size + setB.size - intersection
  return union === 0 ? 0 : 1 - intersection / union
}

function categoryConflictScore(a: ChatDreamCategory, b: ChatDreamCategory): number {
  if (a === b) return 0
  const hasMemA = a === 'both' || a === 'memory_only'
  const hasMemB = b === 'both' || b === 'memory_only'
  const hasRadA = a === 'both' || a === 'radar_only'
  const hasRadB = b === 'both' || b === 'radar_only'
  if (a === 'uncertain' || b === 'uncertain') return 35
  if ((a === 'ignore') !== (b === 'ignore')) return 60
  if (hasMemA !== hasMemB && hasRadA !== hasRadB) return 50
  return 32
}

/**
 * Computes a deterministic 0..100 disagreement score between Neon and Opus pre-labels.
 */
export function computePrelabelDisagreementScore(prelabels?: {
  neon?: PrelabelProposal
  opus?: PrelabelProposal
}): number {
  const neon = prelabels?.neon
  const opus = prelabels?.opus
  if (!neon || !opus) return 0

  const catScore = categoryConflictScore(neon.category, opus.category)
  const memTextsA = neon.memories.map((m) => m.interest)
  const memTextsB = opus.memories.map((m) => m.interest)
  const memScore = Math.round(20 * jaccardDistance(memTextsA, memTextsB))

  const radarTextsA = neon.radars.flatMap((r) => [r.title, ...r.queries, r.interruptCriteria ?? ''])
  const radarTextsB = opus.radars.flatMap((r) => [r.title, ...r.queries, r.interruptCriteria ?? ''])
  const radarScore = Math.round(20 * jaccardDistance(radarTextsA, radarTextsB))

  return Math.min(100, Math.max(0, catScore + memScore + radarScore))
}

function chunkEpisodes(episodes: readonly ChatDreamEpisode[], maxPerWindow: number): ChatDreamEpisode[][] {
  if (episodes.length <= maxPerWindow) return [episodes.slice()]
  const windows: ChatDreamEpisode[][] = []
  for (let i = 0; i < episodes.length; i += maxPerWindow) {
    windows.push(episodes.slice(i, i + maxPerWindow))
  }
  return windows
}

function itemPrimaryScenarioBucket(item: ChatDreamCalibrationItem): string {
  if (item.scenarioTag) return item.scenarioTag
  const neonCat = item.modelPrelabels?.neon?.category
  const opusCat = item.modelPrelabels?.opus?.category
  if (neonCat && opusCat && neonCat !== opusCat) return `conflict:${neonCat}_vs_${opusCat}`
  return neonCat ?? opusCat ?? item.source
}

function selectBalancedQueue(
  ranked: readonly ChatDreamCalibrationItem[],
  targetCount: number,
  minSyntheticCount: number,
): ChatDreamCalibrationItem[] {
  if (ranked.length <= targetCount) return ranked.slice()

  const selectedIds = new Set<string>()
  const selected: ChatDreamCalibrationItem[] = []
  const tryPick = (item: ChatDreamCalibrationItem) => {
    if (selectedIds.has(item.itemId) || selected.length >= targetCount) return false
    selectedIds.add(item.itemId)
    selected.push(item)
    return true
  }

  // 1. Ensure synthetic boundary representation first (highest disagreement synthetic items)
  const syntheticRanked = ranked.filter((item) => item.source === 'dev_synthetic')
  for (const item of syntheticRanked.slice(0, minSyntheticCount)) {
    tryPick(item)
  }

  // 2. Pick top item per scenario/disagreement bucket for balanced mix
  const seenBuckets = new Set<string>()
  for (const item of ranked) {
    if (selected.length >= targetCount) break
    const bucket = itemPrimaryScenarioBucket(item)
    if (seenBuckets.has(bucket)) continue
    seenBuckets.add(bucket)
    tryPick(item)
  }

  // 3. Fill remaining slots strictly by highest disagreement score (preserving ranked order)
  for (const item of ranked) {
    if (selected.length >= targetCount) break
    tryPick(item)
  }

  return selected.sort((a, b) => {
    const scoreDiff = (b.disagreementScore ?? 0) - (a.disagreementScore ?? 0)
    if (scoreDiff !== 0) return scoreDiff
    return a.itemId.localeCompare(b.itemId)
  })
}

/**
 * Slices scrubbed `conversation_replay` candidates into multi-episode calibration items,
 * merges synthetic `dev` cases, scores Neon vs Opus disagreement, and ranks the queue.
 */
export function sliceScrubbedConversations(
  options: SliceScrubbedConversationsOptions,
): ChatDreamCalibrationItem[] {
  const maxEpisodesPerWindow = Math.max(1, options.maxEpisodesPerWindow ?? DEFAULT_MAX_EPISODES_PER_WINDOW)
  const items: ChatDreamCalibrationItem[] = []

  for (const candidate of options.candidates) {
    if (candidate.kind !== 'conversation_replay') continue
    const episodes = sliceConversationReplayIntoEpisodes(candidate, {
      episodeGapMs: options.episodeGapMs,
      assistantExcerptMaxChars: options.assistantExcerptMaxChars,
    })
    if (episodes.length === 0) continue

    const windows = chunkEpisodes(episodes, maxEpisodesPerWindow)
    const existingContext = candidate.activeMemory.length > 0
      ? { activeMemories: candidate.activeMemory }
      : undefined

    for (let wIdx = 0; wIdx < windows.length; wIdx++) {
      const windowEpisodes = windows[wIdx]!
      const itemId = windows.length === 1 ? candidate.candidateId : `${candidate.candidateId}-w${wIdx + 1}`
      const prelabels = options.prelabelsByItemId?.[itemId] ?? options.prelabelsByItemId?.[candidate.candidateId]
      const disagreementScore = prelabels
        ? computePrelabelDisagreementScore(prelabels)
        : 0

      items.push({
        itemId,
        source: 'inner',
        title: deriveTitle(windowEpisodes, itemId),
        episodes: windowEpisodes,
        ...(existingContext ? { existingContext } : {}),
        ...(prelabels ? { modelPrelabels: prelabels } : {}),
        disagreementScore,
        candidateId: candidate.candidateId,
        ...(candidate.pseudonyms.length > 0 ? { pseudonyms: candidate.pseudonyms } : {}),
      })
    }
  }

  for (const devCase of options.syntheticDevCases ?? []) {
    const mergedPrelabels = options.prelabelsByItemId?.[devCase.itemId] ?? devCase.modelPrelabels
    const disagreementScore = mergedPrelabels
      ? computePrelabelDisagreementScore(mergedPrelabels)
      : (devCase.disagreementScore ?? 0)
    items.push({
      ...devCase,
      source: 'dev_synthetic',
      ...(mergedPrelabels ? { modelPrelabels: mergedPrelabels } : {}),
      disagreementScore,
    })
  }

  const ranked = items.sort((a, b) => {
    const scoreDiff = (b.disagreementScore ?? 0) - (a.disagreementScore ?? 0)
    if (scoreDiff !== 0) return scoreDiff
    if (a.episodes.length !== b.episodes.length) return b.episodes.length - a.episodes.length
    return a.itemId.localeCompare(b.itemId)
  })

  if (options.targetCount !== undefined) {
    return selectBalancedQueue(
      ranked,
      Math.max(1, options.targetCount),
      Math.max(0, options.minSyntheticCount ?? Math.floor(options.targetCount / 3)),
    )
  }

  return ranked
}

export async function loadScrubbedAndBuildCalibrationQueue(options: {
  scrubbedPath?: string
  outputPath?: string
  syntheticDevCases?: readonly ChatDreamCalibrationItem[]
  prelabelsByItemId?: Record<string, { neon?: PrelabelProposal; opus?: PrelabelProposal }>
  targetCount?: number
  minSyntheticCount?: number
  maxEpisodesPerWindow?: number
  episodeGapMs?: number
} = {}): Promise<ChatDreamCalibrationQueueFile> {
  const scrubbedPath = options.scrubbedPath ?? join(defaultInnerDir(), 'candidates.scrubbed.json')
  await ensureOutsideRepoDir(dirname(scrubbedPath))
  const raw = JSON.parse(await readFile(scrubbedPath, 'utf8'))
  const parsed = parseScrubbedCandidatesFile(raw)
  const items = sliceScrubbedConversations({
    candidates: parsed.candidates,
    syntheticDevCases: options.syntheticDevCases,
    prelabelsByItemId: options.prelabelsByItemId,
    targetCount: options.targetCount,
    minSyntheticCount: options.minSyntheticCount,
    maxEpisodesPerWindow: options.maxEpisodesPerWindow,
    episodeGapMs: options.episodeGapMs,
  })
  const queueFile: ChatDreamCalibrationQueueFile = {
    version: 1,
    createdAt: new Date().toISOString(),
    items,
  }
  if (options.outputPath) {
    await ensureOutsideRepoDir(dirname(options.outputPath))
    await putJSON(options.outputPath, queueFile)
  }
  return queueFile
}
