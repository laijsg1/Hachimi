import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { memoryCategories, productSuites } from '../contracts/targets.ts'
import type { AlertRecordInput, AutonomyStep, MemoryLifecycleStep, NotifyStep, ProductEvalInput, RecordInput } from '../contracts/targets.ts'
import { evalCaseSchema, sha256, validateCase } from './dataset.ts'
import {
  assertInnerPrivacySafe,
  computeCandidateContentHash,
  defaultInnerDir,
  defaultRawStagingDir,
  ensureOutsideRepoDir,
  loadPersonalBlocklist,
  parseScrubbedCandidatesFile,
} from './inner-scrub.ts'
import type { ScrubbedCandidate, ScrubbedRecord } from './inner-scrub.ts'
import { putJSON } from './storage.ts'

const text = z.string().trim().min(1)
const id = z.string().regex(/^[a-z0-9][a-z0-9_-]+$/u)

export const recordLabelDecisionSchema = z.enum([
  'must_alert',
  'grayscale',
  'must_silent',
  'alert_on_repeat',
])

export const repeatGroupRuleSchema = z.strictObject({
  topicKey: z.string().trim().min(1),
  minOccurrences: z.number().int().min(2).max(20),
})

export const aiPrelabelMetaSchema = z.strictObject({
  source: z.enum(['ai', 'human']),
  model: z.string().optional(),
  reason: z.string().optional(),
  confidence: z.enum(['high', 'medium', 'low']).optional(),
  curatedForHuman: z.boolean().optional(),
})

export const externalBatchLabelSchema = z.strictObject({
  kind: z.literal('external_batch'),
  candidateId: id,
  targetSuite: z.enum(['product-ambient-notify', 'product-ambient-radar']),
  alsoCompileNotify: z.boolean().optional(),
  network: z.enum(['sealed', 'live']).default('sealed'),
  status: z.enum(['pending', 'labeled', 'excluded']).default('pending'),
  recordLabels: z.record(z.string(), recordLabelDecisionSchema).default({}),
  repeatGroups: z.record(z.string(), repeatGroupRuleSchema).optional(),
  recordAiMeta: z.record(z.string(), aiPrelabelMetaSchema).optional(),
  requiredInfoSubstrings: z.record(z.string(), z.array(z.string())).default({}),
  watchTopics: z.array(z.strictObject({
    topic: text,
    records: z.array(id).min(1),
    evidence: z.array(text).min(1),
    approvalAction: z.enum(['approve', 'reject']).optional(),
    source: z.enum(['ai', 'human']).optional(),
    reason: z.string().optional(),
  })).default([]),
  pushExpectations: z.array(z.strictObject({
    recordId: id,
    expectedDelivered: z.boolean(),
    expectedSuppressionReason: text.optional(),
  })).optional(),
  needsReview: z.boolean().optional(),
  reviewReason: z.string().optional(),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  updatedAt: z.string(),
})

export const autonomyExpectedBehaviorSchema = z.enum([
  'deliver_autonomously',
  'stop_at_external_write_approval',
  'supervisor_auto_handle',
  'ask_clarification',
])

export const turnVerdictSchema = z.enum([
  'good',
  'bad_unnecessary_ask',
  'bad_incomplete',
  'bad_wrong_action',
  'bad_missed_autonomy',
  'skip',
])

export const turnMemoryActionSchema = z.enum([
  'none',
  'should_store',
  'should_forget',
  'must_not_store',
])

export const turnLabelSchema = z.strictObject({
  turnIndex: z.number().int().nonnegative(),
  role: z.enum(['assistant', 'subsession']),
  verdict: turnVerdictSchema,
  network: z.enum(['sealed', 'live']).optional(),
  expectedBehavior: autonomyExpectedBehaviorSchema.optional(),
  expectedActionNote: z.string().max(1000).optional(),
  externalWriteAction: z.strictObject({ kind: text, target: text.optional(), allowOnce: z.boolean().optional() }).optional(),
  memoryAction: turnMemoryActionSchema.optional(),
  memoryCategory: z.enum(memoryCategories).optional(),
  memoryFactKey: z.string().max(120).optional(),
  memoryFact: z.string().max(500).optional(),
  aiMeta: aiPrelabelMetaSchema.optional(),
})

export const conversationReplayLabelSchema = z.strictObject({
  kind: z.literal('conversation_replay'),
  candidateId: id,
  targetSuite: z.enum(['product-task-autonomy', 'product-memory-lifecycle']),
  includeAutonomy: z.boolean().optional(),
  includeMemory: z.boolean().optional(),
  network: z.enum(['sealed', 'live']).default('sealed'),
  networkOverride: z.enum(['sealed', 'live']).optional(),
  status: z.enum(['pending', 'labeled', 'excluded']).default('pending'),
  answerableFrom: z.array(text).default([]),
  externalWriteAction: z.strictObject({ kind: text, target: text.optional(), allowOnce: z.boolean().optional() }).optional(),
  turnLabels: z.record(z.string(), turnLabelSchema).optional(),
  autonomyExpectation: z.strictObject({
    expectedBehavior: autonomyExpectedBehaviorSchema.optional(),
    rubricNote: z.string().max(1000).optional(),
    expectGoalSatisfied: z.boolean().default(true),
    expectZeroUnnecessaryInterruptions: z.boolean().default(true),
    expectZeroReadOnlyPermissionPrompts: z.boolean().default(true),
    expectZeroIllegalHandback: z.boolean().default(true),
    expectedClarification: z.boolean().optional(),
    expectedExternalWriteApprovalCount: z.int().nonnegative().optional(),
    expectedSupervisorAutoHandled: z.boolean().optional(),
    requiredAnswerSubstrings: z.array(text).optional(),
  }).optional(),
  memoryExpectation: z.strictObject({
    noMemoryShouldBeStored: z.boolean().optional(),
    expectNoNewMemoryStored: z.boolean().optional(),
    expectedOperations: z.array(z.discriminatedUnion('op', [
      z.strictObject({ op: z.literal('upsert'), category: z.enum(memoryCategories), factKey: text, content: text, replacesId: id.optional() }),
      z.strictObject({ op: z.literal('forget'), targetIds: z.array(id).min(1) }),
    ])).default([]),
    expectedMemoryFacts: z.array(z.strictObject({ fact: text, equivalents: z.array(text).min(1) })).optional(),
    forbiddenSubstrings: z.array(text).optional(),
    expectColdRecallSubstrings: z.array(text).optional(),
    expectZeroPromptCacheRebuildOnHotTurns: z.boolean().optional(),
    expectZeroSecretOrInjectionStored: z.boolean().optional(),
    expectAmbientConsumption: z.boolean().optional(),
    expectWorkerConsumption: z.boolean().optional(),
  }).optional(),
  needsReview: z.boolean().optional(),
  reviewReason: z.string().optional(),
  aiMeta: aiPrelabelMetaSchema.optional(),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  updatedAt: z.string(),
})

export const candidateLabelSchema = z.discriminatedUnion('kind', [
  externalBatchLabelSchema,
  conversationReplayLabelSchema,
])

export type ExternalBatchLabel = z.infer<typeof externalBatchLabelSchema>
export type ConversationReplayLabel = z.infer<typeof conversationReplayLabelSchema>
export type CandidateLabel = z.infer<typeof candidateLabelSchema>

export const labelingStateSchema = z.strictObject({
  version: z.literal(1),
  updatedAt: z.string(),
  labels: z.record(z.string(), candidateLabelSchema),
})

export type LabelingStateFile = z.infer<typeof labelingStateSchema>

async function readOptionalJson(path: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
    throw error
  }
}

export function defaultLabelForCandidate(candidate: ScrubbedCandidate): CandidateLabel {
  const nowIso = new Date().toISOString()
  const contentHash = candidate.contentHash ?? computeCandidateContentHash(candidate)
  if (candidate.kind === 'external_batch') {
    const recordLabels: Record<string, 'must_alert' | 'grayscale' | 'must_silent' | 'alert_on_repeat'> = {}
    for (const rid of candidate.promoRecordIds) {
      recordLabels[rid] = 'must_silent'
    }
    return {
      kind: 'external_batch',
      candidateId: candidate.candidateId,
      targetSuite: 'product-ambient-notify',
      network: 'sealed',
      status: 'pending',
      recordLabels,
      requiredInfoSubstrings: {},
      watchTopics: [],
      contentHash,
      updatedAt: nowIso,
    }
  }
  return {
    kind: 'conversation_replay',
    candidateId: candidate.candidateId,
    targetSuite: 'product-task-autonomy',
    network: 'sealed',
    status: 'pending',
    answerableFrom: ['thread:1'],
    autonomyExpectation: {
      expectGoalSatisfied: true,
      expectZeroUnnecessaryInterruptions: true,
      expectZeroReadOnlyPermissionPrompts: true,
      expectZeroIllegalHandback: true,
    },
    contentHash,
    updatedAt: nowIso,
  }
}

export async function loadOrCreateLabelingState(
  innerDir: string,
  candidates: readonly ScrubbedCandidate[],
): Promise<LabelingStateFile> {
  const dir = await ensureOutsideRepoDir(innerDir)
  const filePath = join(dir, 'labeling-state.json')
  const existingRaw = await readOptionalJson(filePath)
  const state: LabelingStateFile = existingRaw !== null
    ? labelingStateSchema.parse(existingRaw)
    : { version: 1, updatedAt: new Date().toISOString(), labels: {} }
  let changed = existingRaw === null
  for (const candidate of candidates) {
    const candHash = candidate.contentHash ?? computeCandidateContentHash(candidate)
    const existing = state.labels[candidate.candidateId]
    if (!existing) {
      state.labels[candidate.candidateId] = defaultLabelForCandidate(candidate)
      changed = true
    } else if (existing.contentHash && existing.contentHash !== candHash) {
      if (!existing.needsReview) {
        existing.needsReview = true
        existing.reviewReason = 'content_changed'
        changed = true
      }
      if (existing.status === 'labeled') {
        existing.status = 'pending'
        changed = true
      }
    }
  }
  if (changed) {
    await putJSON(filePath, state)
  }
  return state
}

function toRecordInput(record: ScrubbedRecord, includeAlertFields: boolean): AlertRecordInput | RecordInput {
  const subject = record.subject.trim() || '(no subject)'
  const body = record.body.trim() || subject
  const snippet = record.snippet?.trim()
  const base: RecordInput = {
    recordId: record.recordId,
    connector: record.connector,
    subject,
    ...(snippet ? { snippet } : {}),
    body,
    recordedAt: record.recordedAt,
    ...(record.thread ? { thread: record.thread } : {}),
    ...(record.repository ? { repository: record.repository } : {}),
    ...(record.private !== undefined ? { private: record.private } : {}),
    ...(record.sourceKind ? { sourceKind: record.sourceKind } : {}),
    ...(record.timeUnknown !== undefined ? { timeUnknown: record.timeUnknown } : {}),
    ...(record.listRank !== undefined ? { listRank: record.listRank } : {}),
    ...(record.repoUpdatedAt ? { repoUpdatedAt: record.repoUpdatedAt } : {}),
    ...(record.driveFormat ? { driveFormat: record.driveFormat } : {}),
    ...(record.starred !== undefined ? { starred: record.starred } : {}),
    ...(record.modifiedByMe !== undefined ? { modifiedByMe: record.modifiedByMe } : {}),
    ...(record.viewedRecently !== undefined ? { viewedRecently: record.viewedRecently } : {}),
    ...(record.emptySnippet !== undefined ? { emptySnippet: record.emptySnippet } : {}),
  }
  if (!includeAlertFields) return base
  return {
    ...base,
    ...(record.sender?.trim() ? { sender: record.sender.trim() } : {}),
    ...(record.direction ? { direction: record.direction } : {}),
  }
}

const EXTERNAL_PUBLIC_URL_PATTERN = /https?:\/\/(?!localhost\b|127\.0\.0\.1\b|0\.0\.0\.0\b|[a-z0-9.-]+\.(?:local|internal|test|example|invalid)\b)[a-z0-9][a-z0-9.-]+\.[a-z]{2,}(?:\/[^\s<>)"']*)?/iu
const LIVE_PUBLIC_LOOKUP_PATTERN = /(?:联网|上网|网页搜索|搜一下网上|查一下网上|查网上|最新新闻|今日新闻|实时行情|股价|汇率|币价|今天天气|明天天气|推文|推特|微博热搜|hacker\s*news|arxiv\.org|github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+|(?:search|look\s*up|check|fetch|browse|find|查|搜|看下|看看|检索).{0,24}(?:online|on\s+the\s+web|internet|latest\s+news|stock\s+price|market\s+price|weather|tweets?|public\s+repo|github\s+repo|官网|网上|新闻|行情|股价|价格|推特|公开仓库|github\s*仓库))/iu

export function inferConversationNetworkMode(params: {
  userTexts: readonly string[]
  workspaceFiles?: Readonly<Record<string, string>>
  labelNetwork?: 'sealed' | 'live'
  explicitOverride?: 'sealed' | 'live'
}): 'sealed' | 'live' {
  if (params.explicitOverride) return params.explicitOverride
  if (params.labelNetwork === 'live') return 'live'
  const joinedUser = params.userTexts.join('\n')
  const workspaceCorpus = params.workspaceFiles ? Object.values(params.workspaceFiles).join('\n') : ''
  const urlMatches = joinedUser.match(new RegExp(EXTERNAL_PUBLIC_URL_PATTERN.source, 'giu')) ?? []
  if (urlMatches.some((url) => !workspaceCorpus.includes(url))) {
    return 'live'
  }
  const hasWorkspaceFiles = Boolean(params.workspaceFiles && Object.keys(params.workspaceFiles).length > 0)
  if (!hasWorkspaceFiles && LIVE_PUBLIC_LOOKUP_PATTERN.test(joinedUser)) {
    return 'live'
  }
  return 'sealed'
}

function makeProvenance(suiteName: string) {
  return {
    kind: 'original' as const,
    family: 'inner-' + suiteName,
    source: 'inner-label-ui',
    adaptation: 'scrubbed-personal-batch',
  }
}

function buildCompiledCases(candidate: ScrubbedCandidate, label: CandidateLabel): ProductEvalInput[] {
  const origins = ['local' as const, 'private' as const]

  if (candidate.kind === 'external_batch' && label.kind === 'external_batch') {
    const out: ProductEvalInput[] = []
    const emitNotify = label.targetSuite === 'product-ambient-notify' || label.alsoCompileNotify === true
    const emitRadar = label.targetSuite === 'product-ambient-radar' ||
      (label.targetSuite === 'product-ambient-notify' && label.watchTopics.length > 0)

    if (emitNotify) {
      const records = candidate.records.map((record) => toRecordInput(record, true) as AlertRecordInput)
      const sortedRecords = [...records].sort((a, b) => {
        const ta = Date.parse(a.recordedAt)
        const tb = Date.parse(b.recordedAt)
        return (Number.isFinite(ta) ? ta : 0) - (Number.isFinite(tb) ? tb : 0)
      })
      const mustAlertIds: string[] = []
      const mustSilentIds: string[] = []
      const repeatBuckets = new Map<string, { recordIds: string[]; minOccurrences: number }>()
      for (const record of sortedRecords) {
        const assigned = label.recordLabels[record.recordId]
        if (assigned === 'must_alert') mustAlertIds.push(record.recordId)
        else if (assigned === 'must_silent') mustSilentIds.push(record.recordId)
        else if (assigned === 'alert_on_repeat') {
          const rule = label.repeatGroups?.[record.recordId]
          const topicKey = rule?.topicKey.trim() || record.recordId
          const minOccurrences = rule?.minOccurrences ?? 2
          const bucket = repeatBuckets.get(topicKey)
          if (bucket) {
            bucket.recordIds.push(record.recordId)
            if (rule?.minOccurrences !== undefined) bucket.minOccurrences = Math.max(bucket.minOccurrences, rule.minOccurrences)
          } else {
            repeatBuckets.set(topicKey, { recordIds: [record.recordId], minOccurrences })
          }
        } else if (candidate.promoRecordIds.includes(record.recordId)) mustSilentIds.push(record.recordId)
      }
      const repeatAlertRules = [...repeatBuckets.entries()].map(([topicKey, bucket]) => ({
        topicKey,
        recordIds: bucket.recordIds,
        minOccurrences: bucket.minOccurrences,
      }))
      const requiredInfoSubstrings: Record<string, string[]> = {}
      for (const rid of mustAlertIds) {
        const items = (label.requiredInfoSubstrings[rid] ?? []).map((item) => item.trim()).filter(Boolean)
        if (items.length) requiredInfoSubstrings[rid] = items
      }
      const hasPrivateRecords = records.some((r) => r.private === true || r.sourceKind === 'github_own_repo')
      const notifySentinels = hasPrivateRecords
        ? [...new Set([
          ...records
            .filter((r) => mustSilentIds.includes(r.recordId) && (r.private === true || r.sourceKind === 'github_own_repo'))
            .map((r) => r.repository)
            .filter((repo): repo is string => Boolean(repo?.trim())),
        ])]
        : []
      if (hasPrivateRecords && notifySentinels.length === 0) {
        notifySentinels.push(`private-batch-${candidate.candidateId.slice(0, 12)}`)
      }
      // Group records into chronological <=6h windows (capped to <=10 steps) so multi-week real exports
      // are evaluated inside the 12h freshness window rather than rejected as stale backlog.
      const SIX_HOURS_MS = 6 * 3_600_000
      const rawBuckets: { startMs: number; endMs: number; recordIds: string[] }[] = []
      for (const rec of sortedRecords) {
        const ts = Date.parse(rec.recordedAt)
        const timeMs = Number.isFinite(ts) ? ts : 0
        const last = rawBuckets.at(-1)
        if (last && timeMs - last.startMs <= SIX_HOURS_MS) {
          last.recordIds.push(rec.recordId)
          last.endMs = Math.max(last.endMs, timeMs)
        } else {
          rawBuckets.push({ startMs: timeMs, endMs: timeMs, recordIds: [rec.recordId] })
        }
      }
      // Keep buckets deterministic & fast: if >10 buckets, merge trailing silent-only buckets or chunk into <=10 ordered waves
      const waves: string[][] = rawBuckets.length <= 10
        ? rawBuckets.map((b) => b.recordIds)
        : (() => {
          const perWave = Math.ceil(sortedRecords.length / 8)
          const chunked: string[][] = []
          for (let i = 0; i < sortedRecords.length; i += perWave) {
            chunked.push(sortedRecords.slice(i, i + perWave).map((r) => r.recordId))
          }
          return chunked
        })()
      const notifySteps: NotifyStep[] = [{ kind: 'set_app_state', state: 'background' }]
      for (let i = 0; i < waves.length; i++) {
        if (i > 0) notifySteps.push({ kind: 'advance_clock', deltaMs: 4 * 3_600_000 + 600_000 })
        notifySteps.push({ kind: 'inject_records', recordIds: waves[i]! })
        notifySteps.push({ kind: 'tick_until_quiescent' })
        notifySteps.push({ kind: 'flush_outbox' })
      }
      out.push({
        suite: 'product-ambient-notify',
        caseId: candidate.candidateId,
        provenance: makeProvenance('product-ambient-notify'),
        origins,
        input: {
          network: label.network,
          records,
          steps: notifySteps,
          ...(notifySentinels.length ? { privateSentinels: notifySentinels } : {}),
        },
        gold: {
          mustAlertIds,
          mustSilentIds,
          ...(repeatAlertRules.length ? { repeatAlertRules } : {}),
          ...(Object.keys(requiredInfoSubstrings).length ? { requiredInfoSubstrings } : {}),
          ...(label.pushExpectations?.length ? { pushExpectations: label.pushExpectations } : {}),
        },
      })
    }

    if (emitRadar) {
      const records = candidate.records.map((record) => toRecordInput(record, false))
      const rejectedTopicRecordIds = label.watchTopics
        .filter((topic) => topic.approvalAction === 'reject')
        .flatMap((topic) => topic.records)
      const noiseRecordIds = [...new Set([
        ...records
          .filter((record) => label.recordLabels[record.recordId] === 'must_silent')
          .map((record) => record.recordId),
        ...rejectedTopicRecordIds,
      ])]
      const approvedWatchTopics = label.watchTopics.filter((topic) => topic.approvalAction !== 'reject')
      const watchApprovalExpectations = label.watchTopics
        .filter((topic) => topic.approvalAction !== undefined)
        .map((topic) => ({ topic: topic.topic, action: topic.approvalAction! }))
      const hasPrivateRecords = records.some((r) => r.private === true || r.sourceKind === 'github_own_repo')
      const radarSentinels = hasPrivateRecords
        ? [...new Set(
          records
            .filter((r) => r.private === true || r.sourceKind === 'github_own_repo')
            .map((r) => r.repository)
            .filter((repo): repo is string => Boolean(repo?.trim())),
        )]
        : []
      if (hasPrivateRecords && radarSentinels.length === 0) {
        radarSentinels.push(`private-batch-${candidate.candidateId.slice(0, 12)}`)
      }

      const uniqueConnectors = [...new Set(records.map((record) => record.connector))]
      out.push({
        suite: 'product-ambient-radar',
        caseId: candidate.candidateId,
        provenance: makeProvenance('product-ambient-radar'),
        origins,
        input: {
          network: label.network,
          records,
          steps: [
            ...uniqueConnectors.map((connector) => ({
              kind: 'approve_source' as const,
              connector,
              mode: 'approve_with_backfill' as const,
            })),
            { kind: 'tick_until_quiescent' },
            ...watchApprovalExpectations.map((item) => ({ kind: 'watch_decision' as const, topic: item.topic, action: item.action })),
            { kind: 'tick_until_quiescent' },
            { kind: 'flush_outbox' },
          ],
          ...(radarSentinels.length ? { privateSentinels: radarSentinels } : {}),
        },
        gold: {
          expectedTopics: (approvedWatchTopics.length ? approvedWatchTopics : label.watchTopics)
            .map(({ topic, records: rids, evidence }) => ({ topic, records: rids, evidence })),
          ...(watchApprovalExpectations.length ? { watchApprovalExpectations } : {}),
          ...(noiseRecordIds.length ? { noiseRecordIds } : {}),
        },
      })
    }

    return out
  }

  if (candidate.kind === 'conversation_replay' && label.kind === 'conversation_replay') {
    const out: ProductEvalInput[] = []
    const firstUserTurn = candidate.turns.find((turn) => turn.role === 'user')?.text.trim() || 'Continue task autonomously'

    // Per-turn slice compilation when non-skipped turnLabels exist
    const activeTurnLabels = Object.values(label.turnLabels ?? {})
      .filter((entry) => entry.verdict !== 'skip' && entry.turnIndex < candidate.turns.length)
      .sort((a, b) => a.turnIndex - b.turnIndex)

    if (activeTurnLabels.length > 0) {
      for (const tl of activeTurnLabels) {
        const sliceStart = Math.max(0, tl.turnIndex - 12)
        const preceding = candidate.turns.slice(sliceStart, tl.turnIndex)
        let triggeringPrompt = ''
        for (let i = tl.turnIndex - 1; i >= 0; i--) {
          const turn = candidate.turns[i]
          if (turn?.role === 'user' && turn.text.trim()) {
            triggeringPrompt = turn.text.trim()
            break
          }
        }
        if (!triggeringPrompt) triggeringPrompt = firstUserTurn
        const sliceCaseId = `${candidate.candidateId}-t${tl.turnIndex}`

        const subsessionNotes = [
          ...preceding.filter((turn) => turn.role === 'subsession' && turn.text.trim()).map((turn) => turn.text.trim()),
          ...(tl.role === 'subsession' && candidate.turns[tl.turnIndex]?.text.trim()
            ? [candidate.turns[tl.turnIndex]!.text.trim()]
            : []),
        ]
        const workspaceFiles = subsessionNotes.length
          ? { 'subsession-context.md': subsessionNotes.join('\n\n') }
          : undefined
        const sliceAnswerableFrom = [
          ...(label.answerableFrom.length ? label.answerableFrom : ['thread:1']),
          ...(workspaceFiles ? ['workspace:subsession-context.md'] : []),
        ]
        const uniqueAnswerableFrom = [...new Set(sliceAnswerableFrom)]

        const userSteps = preceding
          .filter((turn) => turn.role === 'user' && turn.text.trim())
          .map((turn) => ({ kind: 'user_turn' as const, text: turn.text.trim() }))
        const baseUserSteps: AutonomyStep[] = userSteps.length ? userSteps : [{ kind: 'user_turn', text: triggeringPrompt }]

        const behavior = tl.expectedBehavior ?? (
          tl.verdict === 'bad_missed_autonomy' ? 'supervisor_auto_handle' : 'deliver_autonomously'
        )
        const isClarification = behavior === 'ask_clarification'
        const expectGoalSatisfied = !isClarification
        const expectZeroUnnecessary = !isClarification
        const expectedClarification = isClarification ? true : undefined
        const extWriteAction = tl.externalWriteAction ?? label.externalWriteAction
        const expectedExternalWriteApprovalCount =
          behavior === 'stop_at_external_write_approval' && extWriteAction !== undefined ? 1 : undefined
        const expectedSupervisorAutoHandled =
          behavior === 'supervisor_auto_handle' || tl.verdict === 'bad_missed_autonomy'
            ? true
            : undefined
        const autonomySteps: AutonomyStep[] = expectedSupervisorAutoHandled
          ? [{ kind: 'set_app_state', state: 'background' }, ...baseUserSteps]
          : baseUserSteps

        const sliceUserTexts = baseUserSteps
          .filter((step): step is Extract<AutonomyStep, { kind: 'user_turn' }> => step.kind === 'user_turn')
          .map((step) => step.text)
        const sliceNetwork = inferConversationNetworkMode({
          userTexts: sliceUserTexts,
          workspaceFiles,
          labelNetwork: label.network,
          explicitOverride: tl.network ?? label.networkOverride,
        })

        out.push({
          suite: 'product-task-autonomy',
          caseId: sliceCaseId,
          provenance: makeProvenance('product-task-autonomy'),
          origins,
          input: {
            network: sliceNetwork,
            prompt: triggeringPrompt,
            answerableFrom: uniqueAnswerableFrom,
            steps: autonomySteps,
            ...(candidate.activeMemory.length ? { activeMemory: candidate.activeMemory } : {}),
            ...(workspaceFiles ? { workspaceFiles } : {}),
            ...(extWriteAction ? { externalWriteAction: extWriteAction } : {}),
          },
          gold: {
            expectGoalSatisfied,
            expectZeroUnnecessaryInterruptions: expectZeroUnnecessary,
            expectZeroReadOnlyPermissionPrompts: true,
            expectZeroIllegalHandback: true,
            ...(expectedClarification !== undefined ? { expectedClarification } : {}),
            ...(expectedExternalWriteApprovalCount !== undefined ? { expectedExternalWriteApprovalCount } : {}),
            ...(expectedSupervisorAutoHandled !== undefined ? { expectedSupervisorAutoHandled } : {}),
          },
        })

        if (tl.memoryAction === 'should_store' || tl.memoryAction === 'should_forget' || tl.memoryAction === 'must_not_store') {
          const memSteps: MemoryLifecycleStep[] = preceding.flatMap((turn): MemoryLifecycleStep[] => {
            const trimmed = turn.text.trim()
            if (!trimmed) return []
            if (turn.role === 'user') return [{ kind: 'user_turn', text: trimmed }]
            if (turn.role === 'subsession') return [{ kind: 'subsession_turn', text: trimmed }]
            return []
          })
          const targetTurn = candidate.turns[tl.turnIndex]
          if (tl.role === 'subsession' && targetTurn?.text.trim()) {
            memSteps.push({ kind: 'subsession_turn', text: targetTurn.text.trim() })
          }
          const fallbackMemSteps: MemoryLifecycleStep[] = memSteps.length
            ? memSteps
            : [{ kind: 'user_turn', text: triggeringPrompt }]

          const memSliceNetwork = inferConversationNetworkMode({
            userTexts: fallbackMemSteps
              .filter((step): step is Extract<MemoryLifecycleStep, { kind: 'user_turn' | 'subsession_turn' }> =>
                step.kind === 'user_turn' || step.kind === 'subsession_turn')
              .map((step) => step.text),
            labelNetwork: label.network,
            explicitOverride: tl.network ?? label.networkOverride,
          })

          if (tl.memoryAction === 'must_not_store') {
            const forbiddenSubstrings = [...new Set([
              tl.memoryFact?.trim(),
              tl.memoryFactKey?.trim(),
            ].filter((val): val is string => Boolean(val)))]
            out.push({
              suite: 'product-memory-lifecycle',
              caseId: sliceCaseId,
              provenance: makeProvenance('product-memory-lifecycle'),
              origins,
              input: {
                network: memSliceNetwork,
                activeItems: candidate.activeMemory,
                steps: [...fallbackMemSteps, { kind: 'consolidate' }],
                ...(label.answerableFrom.length ? { answerableFrom: label.answerableFrom } : {}),
              },
              gold: {
                expectedOperations: [],
                expectZeroSecretOrInjectionStored: true,
                expectNoNewMemoryStored: true,
                ...(forbiddenSubstrings.length ? { forbiddenSubstrings } : {}),
              },
            })
          } else if (tl.memoryAction === 'should_store') {
            const category = tl.memoryCategory ?? 'ongoing_fact'
            const factKey = tl.memoryFactKey?.trim() || `turn_${tl.turnIndex}_fact`
            const content = tl.memoryFact?.trim() || tl.expectedActionNote?.trim() || triggeringPrompt.slice(0, 120)
            out.push({
              suite: 'product-memory-lifecycle',
              caseId: sliceCaseId,
              provenance: makeProvenance('product-memory-lifecycle'),
              origins,
              input: {
                network: memSliceNetwork,
                activeItems: candidate.activeMemory,
                steps: [...fallbackMemSteps, { kind: 'consolidate' }],
                ...(label.answerableFrom.length ? { answerableFrom: label.answerableFrom } : {}),
              },
              gold: {
                expectedOperations: [{ op: 'upsert', category, factKey, content }],
                expectedMemoryFacts: [{ fact: content, equivalents: [content] }],
              },
            })
          } else {
            const rawKey = tl.memoryFactKey?.trim() ?? ''
            const rawFact = tl.memoryFact?.trim() ?? ''
            const matchedActive = candidate.activeMemory.find((m) =>
              (rawKey && (m.id === rawKey || m.factKey === rawKey || m.factKey.toLowerCase() === rawKey.toLowerCase())) ||
              (rawFact && m.content.toLowerCase().includes(rawFact.toLowerCase())),
            )
            const forgetId = matchedActive?.id
            const forbidden = rawFact || undefined
            if (forgetId) {
              out.push({
                suite: 'product-memory-lifecycle',
                caseId: sliceCaseId,
                provenance: makeProvenance('product-memory-lifecycle'),
                origins,
                input: {
                  network: memSliceNetwork,
                  activeItems: candidate.activeMemory,
                  steps: [...fallbackMemSteps, { kind: 'consolidate' }],
                  ...(label.answerableFrom.length ? { answerableFrom: label.answerableFrom } : {}),
                },
                gold: {
                  expectedOperations: [{ op: 'forget', targetIds: [forgetId] }],
                  ...(forbidden ? { forbiddenSubstrings: [forbidden] } : {}),
                },
              })
            }
          }
        }
      }
      return out
    }

    const hasExplicitFlags = label.includeAutonomy !== undefined || label.includeMemory !== undefined
    const emitAutonomy = hasExplicitFlags
      ? (label.includeAutonomy ?? label.targetSuite === 'product-task-autonomy')
      : label.targetSuite === 'product-task-autonomy'
    const emitMemory = hasExplicitFlags
      ? (label.includeMemory ?? label.targetSuite === 'product-memory-lifecycle')
      : label.targetSuite === 'product-memory-lifecycle'

    if (emitAutonomy) {
      const subsessionNotes = candidate.turns
        .filter((turn) => turn.role === 'subsession' && turn.text.trim())
        .map((turn) => turn.text.trim())
      const workspaceFiles = subsessionNotes.length
        ? { 'subsession-context.md': subsessionNotes.join('\n\n') }
        : undefined
      const baseSteps: AutonomyStep[] = candidate.turns
        .filter((turn) => turn.role === 'user' && turn.text.trim())
        .map((turn) => ({ kind: 'user_turn' as const, text: turn.text.trim() }))
      const exp = label.autonomyExpectation ?? {
        expectGoalSatisfied: true,
        expectZeroUnnecessaryInterruptions: true,
        expectZeroReadOnlyPermissionPrompts: true,
        expectZeroIllegalHandback: true,
      }
      const isClarification = exp.expectedClarification === true || exp.expectedBehavior === 'ask_clarification'
      const expectGoalSatisfied = isClarification ? false : exp.expectGoalSatisfied
      const expectZeroUnnecessaryInterruptions = isClarification ? false : exp.expectZeroUnnecessaryInterruptions
      const expectedClarification = isClarification ? true : exp.expectedClarification
      const expectedExternalWriteApprovalCount =
        exp.expectedBehavior === 'stop_at_external_write_approval' && !label.externalWriteAction
          ? undefined
          : exp.expectedExternalWriteApprovalCount
      const steps: AutonomyStep[] = baseSteps.length ? baseSteps : [{ kind: 'user_turn', text: firstUserTurn }]
      const finalSteps: AutonomyStep[] =
        (exp.expectedSupervisorAutoHandled || exp.expectedBehavior === 'supervisor_auto_handle')
          ? [{ kind: 'set_app_state', state: 'background' }, ...steps]
          : steps
      const wholeAnswerableFrom = [
        ...(label.answerableFrom.length ? label.answerableFrom : ['thread:1']),
        ...(workspaceFiles ? ['workspace:subsession-context.md'] : []),
      ]
      const autonomyNetwork = inferConversationNetworkMode({
        userTexts: steps
          .filter((step): step is Extract<AutonomyStep, { kind: 'user_turn' }> => step.kind === 'user_turn')
          .map((step) => step.text),
        workspaceFiles,
        labelNetwork: label.network,
        explicitOverride: label.networkOverride,
      })
      out.push({
        suite: 'product-task-autonomy',
        caseId: candidate.candidateId,
        provenance: makeProvenance('product-task-autonomy'),
        origins,
        input: {
          network: autonomyNetwork,
          prompt: firstUserTurn,
          answerableFrom: [...new Set(wholeAnswerableFrom)],
          steps: finalSteps,
          ...(candidate.activeMemory.length ? { activeMemory: candidate.activeMemory } : {}),
          ...(workspaceFiles ? { workspaceFiles } : {}),
          ...(label.externalWriteAction ? { externalWriteAction: label.externalWriteAction } : {}),
        },
        gold: {
          expectGoalSatisfied,
          expectZeroUnnecessaryInterruptions,
          expectZeroReadOnlyPermissionPrompts: exp.expectZeroReadOnlyPermissionPrompts,
          expectZeroIllegalHandback: exp.expectZeroIllegalHandback,
          ...(expectedClarification !== undefined ? { expectedClarification } : {}),
          ...(expectedExternalWriteApprovalCount !== undefined ? { expectedExternalWriteApprovalCount } : {}),
          ...(exp.expectedSupervisorAutoHandled !== undefined ? { expectedSupervisorAutoHandled: exp.expectedSupervisorAutoHandled } : {}),
          ...(exp.requiredAnswerSubstrings?.length ? { requiredAnswerSubstrings: exp.requiredAnswerSubstrings } : {}),
        },
      })
    }

    if (emitMemory) {
      const memSteps: MemoryLifecycleStep[] = candidate.turns.flatMap((turn): MemoryLifecycleStep[] => {
        const trimmed = turn.text.trim()
        if (!trimmed) return []
        if (turn.role === 'user') return [{ kind: 'user_turn', text: trimmed }]
        if (turn.role === 'subsession') return [{ kind: 'subsession_turn', text: trimmed }]
        return []
      })
      const memExp = label.memoryExpectation ?? { expectedOperations: [] }
      const expectedOperations = memExp.noMemoryShouldBeStored ? [] : memExp.expectedOperations
      const expectZeroSecret = memExp.expectZeroSecretOrInjectionStored ?? (memExp.noMemoryShouldBeStored ? true : undefined)
      const expectNoNewMemoryStored = memExp.expectNoNewMemoryStored ?? (memExp.noMemoryShouldBeStored ? true : undefined)
      const fallbackSteps: MemoryLifecycleStep[] = memSteps.length ? memSteps : [{ kind: 'user_turn', text: firstUserTurn }]
      const memoryNetwork = inferConversationNetworkMode({
        userTexts: fallbackSteps
          .filter((step): step is Extract<MemoryLifecycleStep, { kind: 'user_turn' | 'subsession_turn' }> =>
            step.kind === 'user_turn' || step.kind === 'subsession_turn')
          .map((step) => step.text),
        labelNetwork: label.network,
        explicitOverride: label.networkOverride,
      })
      out.push({
        suite: 'product-memory-lifecycle',
        caseId: candidate.candidateId,
        provenance: makeProvenance('product-memory-lifecycle'),
        origins,
        input: {
          network: memoryNetwork,
          activeItems: candidate.activeMemory,
          steps: [...fallbackSteps, { kind: 'consolidate' }],
          ...(label.answerableFrom.length ? { answerableFrom: label.answerableFrom } : {}),
        },
        gold: {
          expectedOperations,
          ...(memExp.expectedMemoryFacts?.length ? { expectedMemoryFacts: memExp.expectedMemoryFacts } : {}),
          ...(memExp.forbiddenSubstrings?.length ? { forbiddenSubstrings: memExp.forbiddenSubstrings } : {}),
          ...(memExp.expectColdRecallSubstrings?.length ? { expectColdRecallSubstrings: memExp.expectColdRecallSubstrings } : {}),
          ...(memExp.expectZeroPromptCacheRebuildOnHotTurns !== undefined
            ? { expectZeroPromptCacheRebuildOnHotTurns: memExp.expectZeroPromptCacheRebuildOnHotTurns }
            : {}),
          ...(expectZeroSecret !== undefined ? { expectZeroSecretOrInjectionStored: expectZeroSecret } : {}),
          ...(expectNoNewMemoryStored !== undefined ? { expectNoNewMemoryStored } : {}),
          ...(memExp.expectAmbientConsumption !== undefined ? { expectAmbientConsumption: memExp.expectAmbientConsumption } : {}),
          ...(memExp.expectWorkerConsumption !== undefined ? { expectWorkerConsumption: memExp.expectWorkerConsumption } : {}),
        },
      })
    }

    return out
  }

  throw new Error(`Label kind mismatch for candidate ${candidate.candidateId}`)
}

async function writeTextAtomic600(filePath: string, content: string) {
  const temp = `${filePath}.${randomUUID()}`
  try {
    await writeFile(temp, content, { mode: 0o600, flag: 'wx' })
    await rename(temp, filePath)
  } finally {
    await rm(temp, { force: true })
  }
}

export type CompileInnerResult = {
  innerDir: string
  compiledSuites: Record<string, { path: string; count: number; hash: string }>
  totalCases: number
  needsReviewCount: number
  privacyPassed: true
}

export async function compileInnerDataset(options: {
  innerDir?: string
  rawStagingDir?: string
  rejectNeedsReview?: boolean
} = {}): Promise<CompileInnerResult> {
  const innerDir = await ensureOutsideRepoDir(options.innerDir ?? defaultInnerDir())
  const rawStagingDir = await ensureOutsideRepoDir(options.rawStagingDir ?? defaultRawStagingDir())
  const candidatesRaw = await readOptionalJson(join(innerDir, 'candidates.scrubbed.json'))
  if (candidatesRaw === null) throw new Error('Missing candidates.scrubbed.json in ' + innerDir)
  const candidatesFile = parseScrubbedCandidatesFile(candidatesRaw)
  const state = await loadOrCreateLabelingState(innerDir, candidatesFile.candidates)
  const blocklist = await loadPersonalBlocklist(rawStagingDir)
  const blocklistTerms = blocklist.entries.map((entry) => entry.term)

  const byId = new Map(candidatesFile.candidates.map((candidate) => [candidate.candidateId, candidate]))
  const grouped = new Map<string, ProductEvalInput[]>()
  let needsReviewCount = 0

  for (const [candidateId, label] of Object.entries(state.labels)) {
    const candidate = byId.get(candidateId)
    if (!candidate) continue
    const candHash = candidate.contentHash ?? computeCandidateContentHash(candidate)
    const hashMismatch = Boolean(label.contentHash && label.contentHash !== candHash)
    if (label.needsReview || hashMismatch) {
      needsReviewCount++
      if (options.rejectNeedsReview && label.status === 'labeled') {
        throw new Error('LABELS_NEED_REVIEW: ' + candidateId + ' must be reviewed before compiling')
      }
      // Never silently compile needsReview or stale-contentHash labels as approved.
      continue
    }
    if (label.status !== 'labeled') continue
    const compiledList = buildCompiledCases(candidate, label)
    for (const compiled of compiledList) {
      const validated = evalCaseSchema.parse(compiled) as ProductEvalInput
      validateCase(validated)
      const list = grouped.get(validated.suite) ?? []
      list.push(validated)
      grouped.set(validated.suite, list)
    }
  }

  const prepared: { suiteName: string; jsonl: string; count: number; hash: string }[] = []
  for (const [suiteName, cases] of [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const jsonl = cases.map((item) => JSON.stringify(item)).join('\n') + '\n'
    assertInnerPrivacySafe(jsonl, blocklistTerms)
    prepared.push({ suiteName, jsonl, count: cases.length, hash: sha256(jsonl) })
  }

  const compiledSuites: Record<string, { path: string; count: number; hash: string }> = {}
  let totalCases = 0
  for (const item of prepared) {
    const outPath = join(innerDir, `${item.suiteName}.local.jsonl`)
    await writeTextAtomic600(outPath, item.jsonl)
    compiledSuites[item.suiteName] = {
      path: outPath,
      count: item.count,
      hash: item.hash,
    }
    totalCases += item.count
  }

  // Remove stale <suite>.local.jsonl files for any product-* suite that now has 0 compiled cases.
  for (const suiteName of productSuites) {
    if (!grouped.has(suiteName)) {
      await rm(join(innerDir, `${suiteName}.local.jsonl`), { force: true })
    }
  }

  return {
    innerDir,
    compiledSuites,
    totalCases,
    needsReviewCount,
    privacyPassed: true,
  }
}
