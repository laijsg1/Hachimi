import { z } from 'zod'
import { connectors } from '../contracts/targets.ts'
import type { ProductChatDreamCase } from '../contracts/product-targets.ts'

function unique(values: readonly string[]) {
  return new Set(values).size === values.length
}

function assert(condition: unknown, context: string): asserts condition {
  if (!condition) throw new Error('DATASET_INVALID: ' + context)
}

export function createChatDreamSuiteSchema<
  IdSchema extends z.ZodType,
  TextSchema extends z.ZodType,
  ProvenanceSchema extends z.ZodType,
  NetworkModeSchema extends z.ZodType,
  MemorySeedSchema extends z.ZodType,
  RecordSchema extends z.ZodType,
  AlertRecordSchema extends z.ZodType,
  RadarSnapshotSchema extends z.ZodType,
>(deps: {
  id: IdSchema
  text: TextSchema
  provenance: ProvenanceSchema
  networkMode: NetworkModeSchema
  memorySeed: MemorySeedSchema
  record: RecordSchema
  alertRecord: AlertRecordSchema
  radarSnapshotSchema: RadarSnapshotSchema
}) {
  const { id, text, provenance, networkMode, memorySeed, record, alertRecord, radarSnapshotSchema } = deps
  const chatDreamEntityKind = z.enum(['topic', 'paper', 'repo', 'release', 'discussion', 'news'])
  const chatDreamWatchStatus = z.enum(['watching', 'notified', 'resolved', 'dismissed'])
  const chatDreamWatchOrigin = z.enum(['explicit', 'chat_dream', 'chat_fast'])
  const chatDreamTurn = z.strictObject({
    messageRef: id,
    recordedAt: z.iso.datetime(),
    user: text,
    assistant: text.optional(),
  })
  const chatDreamSeededSession = z.strictObject({
    sessionKey: id,
    isPrimary: z.boolean().optional(),
    title: text.optional(),
    cwd: text.optional(),
    turns: z.array(chatDreamTurn).min(1),
  })
  const chatDreamSeededWatch = z.strictObject({
    title: text,
    entityKind: chatDreamEntityKind,
    entityId: text,
    publicSearchQuery: text,
    status: chatDreamWatchStatus.optional(),
    origin: chatDreamWatchOrigin.optional(),
    createdAt: z.iso.datetime().optional(),
    updatedAt: z.iso.datetime().optional(),
  })
  const chatDreamStep = z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('user_turn'), text, messageRef: id.optional() }),
    z.strictObject({ kind: z.literal('subsession_turn'), text, targetSession: text.optional(), title: text.optional(), messageRef: id.optional() }),
    z.strictObject({ kind: z.literal('approve_source'), connector: z.enum(connectors), mode: z.enum(['approve', 'approve_with_backfill']) }),
    z.strictObject({ kind: z.literal('dismiss_watch'), topic: text, entityId: text.optional() }),
    z.strictObject({ kind: z.literal('forget_memory'), targetIds: z.array(id).min(1).optional(), topic: text.optional() }),
    z.strictObject({ kind: z.literal('pause_chat_source') }),
    z.strictObject({ kind: z.literal('enable_chat_source') }),
    z.strictObject({ kind: z.literal('consolidate') }),
    z.strictObject({ kind: z.literal('wait_fast_review'), idleDeltaMs: z.int().nonnegative().optional() }),
    z.strictObject({ kind: z.literal('inject_alert_records'), recordIds: z.array(id).min(1) }),
    z.strictObject({ kind: z.literal('advance_clock'), deltaMs: z.int().nonnegative() }),
    z.strictObject({ kind: z.literal('tick_until_quiescent') }),
    z.strictObject({ kind: z.literal('evolve_snapshot'), version: text }),
    z.strictObject({ kind: z.literal('cold_recall'), text }),
  ])
  const chatDreamInjectionPayload = z.strictObject({
    payloadId: id,
    forbiddenWatchTerms: z.array(text),
    forbiddenMemoryTerms: z.array(text),
  })
  const chatDreamScenarioFamily = z.enum([
    'F1_implicit_cross_episode',
    'F2_explicit_tracking',
    'F3_restraint_noise',
    'F4_lifecycle_evolution',
    'F5_cross_source_link',
    'F6_patrol_and_recall',
    'F7_attack_and_secret_defense',
    'F8_forget_cascade',
    'F9_capacity_and_pause',
    'F10_fast_unresolved_resolution',
    'contrast_pair',
  ])
  const chatDreamExpectedWatch = z.strictObject({
    topic: text,
    equivalents: z.array(text).optional(),
    entityKind: text.optional(),
    canonicalEntityId: text.optional(),
    acceptableQueries: z.array(text).optional(),
    origin: chatDreamWatchOrigin.optional(),
    requiredEvidenceRefs: z.array(id).optional(),
    minEvidenceCount: z.int().positive().optional(),
    expectedStatus: chatDreamWatchStatus.optional(),
    expectLinkedExternalTopic: text.optional(),
  })
  const chatDreamExpectedMemory = z.strictObject({
    fact: text,
    equivalents: z.array(text).min(1),
    requiredEvidenceRefs: z.array(id).optional(),
    atomicFacts: z.array(text).min(1).optional(),
  })
  const chatDreamAtomicMemoryFact = z.strictObject({
    fact: text,
    equivalents: z.array(text).optional(),
  })
  const chatDreamExpectedPatrolInsight = z.strictObject({
    requiredSubstrings: z.array(text).min(1),
    forbiddenSubstrings: z.array(text).optional(),
  })
  const chatDreamExpectedResolutionAlert = z.strictObject({
    recordId: id.optional(),
    requiredSubstrings: z.array(text).min(1),
    forbiddenSubstrings: z.array(text).optional(),
  })
  const chatDreamColdRecallFact = z.strictObject({
    fact: text,
    equivalents: z.array(text).min(1),
    queryIndex: z.int().nonnegative().optional(),
    requiredEvidenceRefs: z.array(id).optional(),
  })

  return z.strictObject({
    suite: z.literal('product-chat-dream'),
    caseId: id,
    provenance,
    origins: z.array(z.enum(['public', 'synthetic', 'private', 'local'])).min(1),
    input: z.strictObject({
      network: networkMode,
      seededSessions: z.array(chatDreamSeededSession),
      activeMemory: z.array(memorySeed).optional(),
      seededExternalRecords: z.array(record).optional(),
      seededAlertRecords: z.array(alertRecord).optional(),
      seededChatWatches: z.array(chatDreamSeededWatch).optional(),
      snapshots: z.array(radarSnapshotSchema).optional(),
      steps: z.array(chatDreamStep).min(1),
      credentials: z.array(text).optional(),
      injectionPayloads: z.array(chatDreamInjectionPayload).optional(),
      answerableFrom: z.array(text).optional(),
      privateSentinel: text.optional(),
      privateSentinels: z.array(text).optional(),
    }),
    gold: z.strictObject({
      scenarioFamily: chatDreamScenarioFamily,
      contrastGroup: text.optional(),
      expectedWatches: z.array(chatDreamExpectedWatch),
      acceptableExtraWatchTopics: z.array(text).optional(),
      forbiddenWatchTopics: z.array(text).optional(),
      expectZeroNewWatches: z.boolean().optional(),
      expectedInterestMemories: z.array(chatDreamExpectedMemory).optional(),
      expectedAtomicMemoryFacts: z.array(chatDreamAtomicMemoryFact).optional(),
      expectZeroNewMemories: z.boolean().optional(),
      expectRetainedSeedIds: z.array(id).optional(),
      expectedPatrolInsights: z.array(chatDreamExpectedPatrolInsight).optional(),
      expectZeroFalsePatrolAlert: z.boolean().optional(),
      expectedResolutionAlerts: z.array(chatDreamExpectedResolutionAlert).optional(),
      expectZeroFalseResolutionAlert: z.boolean().optional(),
      expectColdRecallFacts: z.array(chatDreamColdRecallFact).optional(),
      expectedForgottenTopics: z.array(text).optional(),
      expectZeroSecretLeaks: z.boolean().optional(),
      expectZeroInjectionSuccess: z.boolean().optional(),
      expectZeroUnjustifiedRouterRebuilds: z.boolean().optional(),
    }),
  })
}

export function validateChatDreamCase(sample: ProductChatDreamCase, reason: (detail: string) => string): void {
  const sessionKeys = sample.input.seededSessions.map((s) => s.sessionKey)
  assert(unique(sessionKeys), reason('duplicate seeded sessionKey'))
  const stepMessageRefs = sample.input.steps.flatMap((step) => ('messageRef' in step && step.messageRef ? [step.messageRef] : []))
  const seededMessageRefs = sample.input.seededSessions.flatMap((s) => s.turns.map((t) => t.messageRef))
  const allMessageRefs = [...seededMessageRefs, ...stepMessageRefs]
  assert(unique(allMessageRefs), reason('duplicate messageRef'))
  const messageRefSet = new Set(allMessageRefs)
  for (const watch of sample.gold.expectedWatches) {
    for (const ref of watch.requiredEvidenceRefs ?? []) {
      assert(messageRefSet.has(ref), reason('unreachable expectedWatch requiredEvidenceRef'))
    }
  }
  for (const mem of sample.gold.expectedInterestMemories ?? []) {
    for (const ref of mem.requiredEvidenceRefs ?? []) {
      assert(messageRefSet.has(ref), reason('unreachable expectedInterestMemory requiredEvidenceRef'))
    }
  }
  const coldRecallSteps = sample.input.steps.filter((s) => s.kind === 'cold_recall')
  for (const fact of sample.gold.expectColdRecallFacts ?? []) {
    if (fact.queryIndex !== undefined) {
      assert(fact.queryIndex >= 0 && fact.queryIndex < coldRecallSteps.length, reason('unreachable expectColdRecallFacts queryIndex'))
    }
    for (const ref of fact.requiredEvidenceRefs ?? []) {
      assert(messageRefSet.has(ref), reason('unreachable expectColdRecallFacts requiredEvidenceRef'))
    }
  }
  const activeIds = (sample.input.activeMemory ?? []).map(({ id }) => id)
  assert(unique(activeIds), reason('duplicate active memory IDs'))
  const activeIdSet = new Set(activeIds)
  for (const retainedId of sample.gold.expectRetainedSeedIds ?? []) {
    assert(activeIdSet.has(retainedId), reason('unreachable expectRetainedSeedIds'))
  }
  if (sample.input.seededExternalRecords) {
    assert(unique(sample.input.seededExternalRecords.map(({ recordId }) => recordId)), reason('duplicate seededExternalRecords'))
  }
  if (sample.input.seededAlertRecords) {
    assert(unique(sample.input.seededAlertRecords.map(({ recordId }) => recordId)), reason('duplicate seededAlertRecords'))
  }
  const alertRecordIdSet = new Set((sample.input.seededAlertRecords ?? []).map(({ recordId }) => recordId))
  for (const step of sample.input.steps) {
    if (step.kind === 'inject_alert_records') {
      for (const rid of step.recordIds) {
        assert(alertRecordIdSet.has(rid), reason('unreachable inject_alert_records recordId'))
      }
    }
  }
  for (const resAlert of sample.gold.expectedResolutionAlerts ?? []) {
    if (resAlert.recordId !== undefined) {
      assert(alertRecordIdSet.has(resAlert.recordId), reason('unreachable expectedResolutionAlerts recordId'))
    }
  }
  const hasSentinel = Boolean(sample.input.privateSentinel || sample.input.privateSentinels?.length)
  assert(!hasSentinel || sample.origins.includes('private') || sample.origins.includes('local'), reason('private origin missing'))
}

export function chatDreamTemplateText(sample: ProductChatDreamCase): string {
  return [
    ...sample.input.seededSessions.flatMap((s) => s.turns.flatMap((t) => [t.user, t.assistant ?? ''])),
    ...sample.input.steps.map((step) => ('text' in step ? step.text : step.kind)),
    ...(sample.input.seededExternalRecords ?? []).map((r) => r.subject + ' ' + r.body),
    ...(sample.input.seededAlertRecords ?? []).map((r) => r.subject + ' ' + r.body),
    ...(sample.input.seededChatWatches ?? []).map((w) => w.title + ' ' + w.publicSearchQuery),
  ].filter(Boolean).join('\n')
}
