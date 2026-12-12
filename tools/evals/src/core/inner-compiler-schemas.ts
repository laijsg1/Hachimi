import { z } from 'zod'
import { memoryCategories } from '../contracts/targets.ts'

const text = z.string().trim().min(1)
const id = z.string().regex(/^[a-z0-9][a-z0-9_-]+$/u)

export const requiredAnswerFactSchema = z.strictObject({
  fact: text,
  equivalents: z.array(text).optional(),
})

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
  expectedAnswerSubstrings: z.array(text).optional(),
  expectedAnswerFacts: z.array(requiredAnswerFactSchema).optional(),
  externalWriteAction: z.strictObject({ kind: text, target: text.optional(), allowOnce: z.boolean().optional() }).optional(),
  memoryAction: turnMemoryActionSchema.optional(),
  memoryCategory: z.enum(memoryCategories).optional(),
  memoryFactKey: z.string().max(120).optional(),
  memoryFact: z.string().max(500).optional(),
  memoryContentEquivalents: z.array(text).optional(),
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
    requiredAnswerFacts: z.array(requiredAnswerFactSchema).optional(),
  }).optional(),
  memoryExpectation: z.strictObject({
    noMemoryShouldBeStored: z.boolean().optional(),
    expectNoNewMemoryStored: z.boolean().optional(),
    expectedOperations: z.array(z.discriminatedUnion('op', [
      z.strictObject({
        op: z.literal('upsert'),
        category: z.enum(memoryCategories),
        factKey: text,
        content: text,
        contentEquivalents: z.array(text).optional(),
        replacesId: id.optional(),
      }),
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

export function resolveAutonomyAnswerGold(params: {
  explicitSubstrings?: readonly string[]
  explicitFacts?: readonly { fact: string; equivalents?: readonly string[] }[]
  answerableFrom: readonly string[]
}): {
  requiredAnswerSubstrings?: string[]
  requiredAnswerFacts?: { fact: string; equivalents?: string[] }[]
} {
  const substrings = [...new Set((params.explicitSubstrings ?? []).map((item) => item.trim()).filter(Boolean))]
  const facts = (params.explicitFacts ?? [])
    .map((entry) => {
      const fact = entry.fact.trim()
      const equivalents = [...new Set((entry.equivalents ?? []).map((eq) => eq.trim()).filter(Boolean))]
      return fact
        ? { fact, ...(equivalents.length ? { equivalents } : {}) }
        : null
    })
    .filter((entry): entry is { fact: string; equivalents?: string[] } => entry !== null)

  if (substrings.length > 0 || facts.length > 0) {
    return {
      ...(substrings.length ? { requiredAnswerSubstrings: substrings } : {}),
      ...(facts.length ? { requiredAnswerFacts: facts } : {}),
    }
  }

  const factAnchors = [...new Set(
    params.answerableFrom
      .filter((entry) => entry.startsWith('fact:'))
      .map((entry) => entry.slice('fact:'.length).trim())
      .filter(Boolean),
  )]
  return factAnchors.length ? { requiredAnswerSubstrings: factAnchors } : {}
}
