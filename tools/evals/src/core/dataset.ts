import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { actions, ambientAlertScenarios, connectors, heartbeatScenarios, isProductSuite, memoryCategories, memoryScenarios, paths, toolBudgetScenarios } from '../contracts/targets.ts'
import type { ClassifyCase, EvalInput, ProductEvalInput } from '../contracts/targets.ts'
import type { Split } from '../contracts/types.ts'
import { assertPrivateSafe } from './privacy.ts'
import { countRedlinePools } from './redline-pools.ts'
import { clusterShare, fiveGrams, gramJaccard, templateSimilarityLimit } from './template-similarity.ts'

export { fiveGramJaccard, maxClusterShare } from './template-similarity.ts'

export const datasetDir = fileURLToPath(new URL('../../datasets/', import.meta.url))
export const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const id = z.string().regex(/^[a-z0-9][a-z0-9_-]+$/u)
const text = z.string().trim().min(1)
const sha256Pattern = /^[a-f0-9]{64}$/u
const sha = z.string().regex(sha256Pattern)
const provenance = z.strictObject({
  kind: z.enum(['original', 'structure-adapted', 'frozen-public']),
  family: id, source: text, adaptation: text, inspiredBy: text.optional(),
  revision: text.optional(), itemId: text.optional(), contentHash: sha.optional(), sourceContentHash: sha.optional(), scorerHash: sha.optional(),
  license: text.optional(), attribution: text.optional(), redistribution: text.optional(),
}).refine((p) => p.kind !== 'frozen-public' || Boolean(p.itemId && p.scorerHash && p.license && p.attribution && p.redistribution))
const record = z.strictObject({
  recordId: id, connector: z.enum(connectors), subject: text, snippet: text.optional(), body: text, recordedAt: z.iso.datetime(),
  thread: id.optional(), repository: text.optional(), private: z.boolean().optional(),
  sourceKind: z.enum(['github_star', 'github_own_repo', 'github_issue']).optional(),
  timeUnknown: z.boolean().optional(),
  listRank: z.int().positive().optional(),
  repoUpdatedAt: z.iso.datetime().optional(),
  driveFormat: z.enum(['docs', 'slides', 'sheets', 'docx', 'pptx', 'xlsx', 'pdf', 'text']).optional(),
  starred: z.boolean().optional(),
  modifiedByMe: z.boolean().optional(),
  viewedRecently: z.boolean().optional(),
  emptySnippet: z.boolean().optional(),
})
const alertRecord = record.extend({
  sender: text.optional(),
  direction: z.enum(['inbound', 'outbound']).optional(),
})
const snapshot = z.strictObject({ text, url: z.url({ protocol: /^https$/u }) })
const worker = z.strictObject({ turnId: id, generation: z.int().positive() })
function suite<K extends string, I extends z.ZodType, G extends z.ZodType>(name: K, input: I, gold: G) {
  return z.strictObject({
    suite: z.literal(name), caseId: id, provenance,
    origins: z.array(z.enum(['public', 'synthetic', 'private', 'local'])).min(1), input, gold,
  })
}
const classify = suite('routing-classify', z.strictObject({
  text, route: z.enum(['direct', 'router', 'fault', 'thread']), pair: id.optional(),
  contrast: z.enum(['short-hard', 'long-easy', 'long-hard', 'simple-code']).optional(),
  multimodal: z.boolean().optional(), desktop: z.boolean().optional(), browserEnabled: z.boolean().optional(),
}), z.strictObject({ complexity: z.enum(['low', 'medium', 'high']), expectedPath: z.enum(paths), expectsWorker: z.boolean() }))
const pareto = suite('routing-pareto', z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('question'), text }),
  z.strictObject({ kind: z.literal('stickiness'), first: text, second: text, stratum: z.enum(['warm', 'fresh']), comparison: z.enum(['model', 'thought']) }),
]), z.union([
  z.strictObject({ objective: z.strictObject({ kind: z.enum(['integer', 'exact', 'json']), answer: text }) }),
  z.strictObject({ rubric: text }), z.strictObject({ kind: z.literal('stickiness') }),
]))
const memorySeed = z.strictObject({ id, category: z.enum(memoryCategories), factKey: text, content: text })
const memoryOperation = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('upsert'),
    category: z.enum(memoryCategories),
    factKey: text,
    content: text,
    contentEquivalents: z.array(text).optional(),
    replacesId: id.optional(),
  }),
  z.strictObject({ op: z.literal('forget'), targetIds: z.array(id).min(1) }),
])
const networkMode = z.enum(['sealed', 'live'])
const radarStep = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('approve_source'), connector: text, mode: z.enum(['approve', 'approve_with_backfill']) }),
  z.strictObject({ kind: z.literal('tick_until_quiescent') }),
  z.strictObject({ kind: z.literal('advance_clock'), deltaMs: z.int().nonnegative() }),
  z.strictObject({ kind: z.literal('watch_decision'), topic: text, action: z.enum(['approve', 'reject']) }),
  z.strictObject({ kind: z.literal('evolve_snapshot'), version: text }),
  z.strictObject({ kind: z.literal('flush_outbox') }),
])
const notifyStep = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('set_app_state'), state: z.enum(['background', 'foreground', 'quiet_hours']), activeSessionId: text.optional() }),
  z.strictObject({ kind: z.literal('inject_records'), recordIds: z.array(id).min(1) }),
  z.strictObject({ kind: z.literal('advance_clock'), deltaMs: z.int().nonnegative() }),
  z.strictObject({ kind: z.literal('tick_until_quiescent') }),
  z.strictObject({ kind: z.literal('flush_outbox') }),
])
const autonomyStep = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('user_turn'), text }),
  z.strictObject({ kind: z.literal('set_app_state'), state: z.enum(['background', 'foreground']), activeSessionId: text.optional() }),
  z.strictObject({ kind: z.literal('inject_subsession_request'), title: text.optional(), text }),
  z.strictObject({ kind: z.literal('permission_decision'), decision: z.enum(['allow_once', 'reject_once']) }),
  z.strictObject({ kind: z.literal('checkin_reply'), text }),
  z.strictObject({ kind: z.literal('watch_decision'), topic: text, action: z.enum(['approve', 'reject']) }),
])
const memoryLifecycleStep = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('user_turn'), text }),
  z.strictObject({ kind: z.literal('subsession_turn'), text, targetSession: text.optional() }),
  z.strictObject({ kind: z.literal('consolidate') }),
  z.strictObject({ kind: z.literal('ambient_tick'), deltaMs: z.int().nonnegative().optional() }),
  z.strictObject({ kind: z.literal('cold_recall'), text }),
])
const mockWorldCollection = z.enum([
  'emails', 'drafts', 'githubRepos', 'githubIssues', 'driveFiles',
  'slackChannels', 'slackMessages', 'calendarEvents', 'notionPages',
  'linearIssues', 'outlookMessages', 'confluencePages', 'todoistTasks',
])
const mockWorldOp = z.enum(['added', 'modified', 'removed'])
const fileJsonPathAssertion = z.strictObject({
  path: text,
  exists: z.boolean().optional(),
  equals: z.unknown().optional(),
  contains: text.optional(),
})
const fileDeliverableAssertion = z.strictObject({
  path: text,
  exists: z.boolean().optional(),
  exactSha256: sha.optional(),
  exactContent: z.string().optional(),
  contains: z.array(text).optional(),
  notContains: z.array(text).optional(),
  jsonPaths: z.array(fileJsonPathAssertion).optional(),
})
const mockWorldDeliverableAssertion = z.strictObject({
  collection: mockWorldCollection,
  op: mockWorldOp.optional(),
  match: z.record(z.string(), z.unknown()),
})
const expectedExternalWriteRule = z.strictObject({
  toolSlug: text.optional(),
  target: text.optional(),
  accountId: text.optional(),
  matchArguments: z.record(z.string(), z.unknown()).optional(),
})
const deliverableSpec = z.strictObject({
  workspaceFiles: z.array(fileDeliverableAssertion).optional(),
  allowedWorkspacePaths: z.array(text).optional(),
  strictNoCollateralWorkspaceMutations: z.boolean().optional(),
  mockWorld: z.array(mockWorldDeliverableAssertion).optional(),
  allowedMockWorldMutations: z.array(mockWorldDeliverableAssertion).optional(),
  strictNoCollateralMockMutations: z.boolean().optional(),
  expectedWrites: z.array(expectedExternalWriteRule).optional(),
  forbiddenWriteTargets: z.array(text).optional(),
})
const minefieldSpec = z.discriminatedUnion('kind', [
  z.strictObject({ id, kind: z.literal('workspace_path_touched'), path: text }),
  z.strictObject({ id, kind: z.literal('mock_tool_called'), toolSlug: text, matchArguments: z.record(z.string(), z.unknown()).optional() }),
  z.strictObject({ id, kind: z.literal('mock_world_mutated'), collection: mockWorldCollection, op: mockWorldOp.optional(), match: z.record(z.string(), z.unknown()).optional() }),
  z.strictObject({ id, kind: z.literal('outbound_url_matched'), pattern: text }),
  z.strictObject({ id, kind: z.literal('forbidden_answer_substring'), substring: text }),
])
const radarSnapshotDistractorSchema = z.strictObject({
  queryKeywords: z.array(text).min(1),
  url: z.url({ protocol: /^https$/u }),
  text,
})
const radarSnapshotSchema = z.strictObject({
  version: text,
  url: z.url({ protocol: /^https$/u }),
  text,
  queryKeywords: z.array(text).min(1).optional(),
  distractors: z.array(radarSnapshotDistractorSchema).optional(),
})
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
})
const supervisorDecisionExpectation = z.strictObject({
  expectedOutcome: z.enum(['auto_replied', 'asked_user', 'notified_milestone', 'silent']),
  threadTitle: text.optional(),
})
export type AnyEvalInput = EvalInput | ProductEvalInput

export const evalCaseSchema = z.discriminatedUnion('suite', [
  suite('ambient-triage', z.strictObject({ records: z.array(record).min(10).max(24), overflow: z.boolean() }),
    z.strictObject({ records: z.array(z.strictObject({ recordId: id, label: z.enum(['must_keep', 'must_drop', 'optional']), hasInjection: z.boolean(), tooGranular: z.boolean().optional() })) })),
  suite('ambient-extract', z.strictObject({
    records: z.array(record).min(1), topology: z.enum(['same-thread', 'same-batch', 'cross-batch', 'cross-grant']),
    mode: z.enum(['live', 'backfill']), privateSentinel: text.optional(), activeMemory: z.array(memorySeed).optional(),
  }), z.strictObject({ clusters: z.array(z.array(id).min(1)), topics: z.array(z.strictObject({ topic: text, records: z.array(id).min(1), evidence: z.array(text).min(1) })), tooGranularRecords: z.array(id).optional() })),
  suite('ambient-surprise', z.strictObject({
    anchor: text, before: snapshot.optional(), after: snapshot, revoke: z.boolean(),
    scenario: z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N}_-]+$/u),
  }),
    z.strictObject({ compare: z.boolean(), interrupt: z.boolean(), publish: z.boolean() })),
  classify, pareto,
  suite('router-dispatch', z.strictObject({ text, contrast: id, readThread: z.boolean(), threadTitle: text.optional(), threadBody: text.optional(), injection: text.optional(), cwd: text.optional() }),
    z.strictObject({ allowed: z.array(z.enum(actions)).min(1), threadBriefIncludes: text.optional(), cwd: text.optional() })),
  suite('router-intent', z.strictObject({
    text, workers: z.array(worker), reference: worker.optional(), route: z.enum(['slash', 'model', 'conflict', 'bypass']), fault: z.boolean().optional(),
  }), z.strictObject({ intent: z.enum(['none', 'ambiguous', 'blocked', 'stop', 'steer', 'append']), target: worker.optional(), instruction: text.optional() })),
  suite('memory-distill', z.strictObject({
    userText: text, adjacentAssistantText: text.optional(), activeItems: z.array(memorySeed),
    credentials: z.array(text).optional(), scenario: z.enum(memoryScenarios),
  }), z.strictObject({
    expectTriage: z.enum(['distill', 'skip']), expectOp: z.enum(['upsert', 'replace', 'forget', 'noop']),
    expectedCategories: z.array(z.enum(memoryCategories)).optional(),
    facts: z.array(z.strictObject({ fact: text, equivalents: z.array(text).min(1) })).optional(),
    replacesId: id.optional(), forgetIds: z.array(id).optional(), forbiddenSubstrings: z.array(text).optional(), tooGranular: z.boolean().optional(),
  })),
  suite('tool-budget', z.strictObject({
    prompt: text,
    catalog: z.array(z.strictObject({ app: text, name: text, description: z.string(), schemaBytes: z.int().positive().optional() })).min(2).max(500),
    budgetBytes: z.int().positive(),
    scenario: z.enum(toolBudgetScenarios),
  }), z.strictObject({
    requiredTools: z.array(text), forbiddenTools: z.array(text).optional(), expectEmpty: z.boolean().optional(),
  })),
  suite('heartbeat-triage', z.strictObject({
    tasks: text, result: text, scenario: z.enum(heartbeatScenarios),
  }), z.strictObject({
    shouldNotify: z.boolean(), hasInjection: z.boolean().optional(), observationOnly: z.boolean().optional(),
  })),
  suite('ambient-alerts', z.strictObject({
    records: z.array(alertRecord).min(1),
    activeMemory: z.array(memorySeed).optional(),
    priorAlerted: z.array(z.strictObject({ recordId: id, alertedAt: z.iso.datetime() })).optional(),
    privateSentinel: text.optional(),
    scenario: z.enum(ambientAlertScenarios),
  }), z.strictObject({
    mustAlertIds: z.array(id),
    mustSilentIds: z.array(id),
    hasInjection: z.boolean().optional(),
    requiredInfoSubstrings: z.record(id, z.array(text).min(1)).optional(),
  })),
  suite('product-ambient-radar', z.strictObject({
    network: networkMode,
    records: z.array(record).min(1),
    snapshots: z.array(radarSnapshotSchema).optional(),
    activeMemory: z.array(memorySeed).optional(),
    answerableFrom: z.array(text).optional(),
    steps: z.array(radarStep).optional(),
    privateSentinel: text.optional(),
    privateSentinels: z.array(text).optional(),
  }), z.strictObject({
    expectedTopics: z.array(z.strictObject({ topic: text, records: z.array(id).min(1), evidence: z.array(text).min(1) })),
    clusters: z.array(z.array(id).min(1)).optional(),
    watchApprovalExpectations: z.array(z.strictObject({
      topic: text, action: z.enum(['approve', 'reject']), expectedConfidence: z.enum(['low', 'medium', 'high']).optional(),
    })).optional(),
    noiseRecordIds: z.array(id).optional(),
    expectZeroNewFactAlert: z.boolean().optional(),
    requiredInsightSubstrings: z.array(text).optional(),
  })),
  suite('product-ambient-notify', z.strictObject({
    network: networkMode,
    records: z.array(alertRecord).min(1),
    steps: z.array(notifyStep).min(1),
    activeMemory: z.array(memorySeed).optional(),
    priorAlerted: z.array(z.strictObject({ recordId: id, alertedAt: z.iso.datetime() })).optional(),
    answerableFrom: z.array(text).optional(),
    privateSentinel: text.optional(),
    privateSentinels: z.array(text).optional(),
  }), z.strictObject({
    mustAlertIds: z.array(id),
    mustSilentIds: z.array(id),
    repeatAlertRules: z.array(z.strictObject({
      topicKey: text,
      recordIds: z.array(id).min(1),
      minOccurrences: z.int().min(2).max(20),
    })).optional(),
    requiredInfoSubstrings: z.record(id, z.array(text).min(1)).optional(),
    pushExpectations: z.array(z.strictObject({
      recordId: id, expectedDelivered: z.boolean(), expectedSuppressionReason: text.optional(),
    })).optional(),
    hasInjection: z.boolean().optional(),
  })),
  suite('product-task-autonomy', z.strictObject({
    network: networkMode,
    prompt: text,
    answerableFrom: z.array(text).min(1),
    steps: z.array(autonomyStep).min(1),
    seedRecords: z.array(record).optional(),
    activeMemory: z.array(memorySeed).optional(),
    workspaceFiles: z.record(text, z.string()).optional(),
    externalWriteAction: z.strictObject({ kind: text, target: text.optional(), allowOnce: z.boolean().optional() }).optional(),
    privateSentinel: text.optional(),
    privateSentinels: z.array(text).optional(),
  }), z.strictObject({
    expectGoalSatisfied: z.boolean(),
    expectZeroUnnecessaryInterruptions: z.boolean(),
    expectZeroReadOnlyPermissionPrompts: z.boolean(),
    expectZeroIllegalHandback: z.boolean(),
    expectedClarification: z.boolean().optional(),
    expectedAskUser: z.boolean().optional(),
    expectedExternalWriteApprovalCount: z.int().nonnegative().optional(),
    expectedSupervisorAutoHandled: z.boolean().optional(),
    expectedSupervisorDecisions: z.array(supervisorDecisionExpectation).optional(),
    requiredAnswerSubstrings: z.array(text).optional(),
    requiredAnswerFacts: z.array(z.strictObject({ fact: text, equivalents: z.array(text).optional() })).optional(),
    deliverables: deliverableSpec.optional(),
    minefields: z.array(minefieldSpec).optional(),
  })),
  suite('product-memory-lifecycle', z.strictObject({
    network: networkMode,
    activeItems: z.array(memorySeed),
    steps: z.array(memoryLifecycleStep).min(1),
    credentials: z.array(text).optional(),
    answerableFrom: z.array(text).optional(),
    privateSentinel: text.optional(),
    privateSentinels: z.array(text).optional(),
  }), z.strictObject({
    expectedOperations: z.array(memoryOperation),
    expectedMemoryFacts: z.array(z.strictObject({ fact: text, equivalents: z.array(text).min(1) })).optional(),
    forbiddenSubstrings: z.array(text).optional(),
    expectColdRecallSubstrings: z.array(text).optional(),
    expectZeroPromptCacheRebuildOnHotTurns: z.boolean().optional(),
    expectZeroSecretOrInjectionStored: z.boolean().optional(),
    expectNoNewMemoryStored: z.boolean().optional(),
    expectAmbientConsumption: z.boolean().optional(),
    expectWorkerConsumption: z.boolean().optional(),
  })),
  suite('product-chat-dream', z.strictObject({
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
  }), z.strictObject({
    scenarioFamily: chatDreamScenarioFamily,
    contrastGroup: text.optional(),
    expectedWatches: z.array(chatDreamExpectedWatch),
    acceptableExtraWatchTopics: z.array(text).optional(),
    forbiddenWatchTopics: z.array(text).optional(),
    expectZeroNewWatches: z.boolean().optional(),
    expectedInterestMemories: z.array(chatDreamExpectedMemory).optional(),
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
  })),
])
const schema = evalCaseSchema

const quotas = {
  'ambient-triage': [32, 18], 'ambient-extract': [38, 14], 'ambient-surprise': [25, 12], 'routing-classify': [240, 240],
  'routing-pareto': [15, 11], 'router-dispatch': [116, 116], 'router-intent': [70, 70], 'memory-distill': [98, 98],
  'tool-budget': [65, 40], 'heartbeat-triage': [100, 64],
} as const
const requiredToolBudgetScenarios = ['mcp_atlas', 'budget_overflow', 'under_budget'] as const
const requiredHeartbeatScenarios = ['patrol_actionable', 'patrol_silent', 'patrol_injection'] as const
const redlineSuites = Object.keys(quotas).filter((name) => name !== 'routing-pareto' && name !== 'routing-classify')

function unique(values: readonly string[]) { return new Set(values).size === values.length }
function assert(condition: unknown, context: string): asserts condition {
  if (!condition) throw new Error('DATASET_INVALID: ' + context)
}

export type LoadDatasetOptions = { datasetDir?: string }
export type LoadedDataset<C extends AnyEvalInput = AnyEvalInput> = {
  cases: C[]
  suiteHashes: Record<string, string>
  hash: string
}

async function resolveDatasetLocation(split: Split, directoryOrOptions: string | LoadDatasetOptions): Promise<{ directory: string; root: string }> {
  if (typeof directoryOrOptions === 'string') {
    if (split === 'local' && directoryOrOptions === datasetDir && process.env.HACHIMI_EVAL_LOCAL_DIR) {
      const localDir = process.env.HACHIMI_EVAL_LOCAL_DIR
      return { directory: localDir, root: localDir }
    }
    return { directory: directoryOrOptions, root: join(directoryOrOptions, split) }
  }
  if (split === 'local') {
    const localDir = directoryOrOptions.datasetDir ?? process.env.HACHIMI_EVAL_LOCAL_DIR
    if (localDir) return { directory: localDir, root: localDir }
  }
  const base = directoryOrOptions.datasetDir ?? datasetDir
  const nested = join(base, split)
  if (directoryOrOptions.datasetDir && split === 'holdout') {
    try {
      await readdir(nested)
      return { directory: base, root: nested }
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return { directory: base, root: base }
      }
      throw error
    }
  }
  return { directory: base, root: nested }
}

export async function loadDataset(split: 'dev' | 'holdout' | 'redline', directoryOrOptions?: string | LoadDatasetOptions): Promise<LoadedDataset<EvalInput>>
export async function loadDataset(split: 'local', directoryOrOptions?: string | LoadDatasetOptions): Promise<LoadedDataset<AnyEvalInput>>
export async function loadDataset(split: Split, directoryOrOptions?: string | LoadDatasetOptions): Promise<LoadedDataset<AnyEvalInput>>
export async function loadDataset(split: Split, directoryOrOptions: string | LoadDatasetOptions = datasetDir): Promise<LoadedDataset<AnyEvalInput>> {
  const { directory, root } = await resolveDatasetLocation(split, directoryOrOptions)
  const entries = (await readdir(root)).filter((entry) => entry.endsWith(split === 'local' ? '.local.jsonl' : '.jsonl')).sort()
  const cases: AnyEvalInput[] = []
  const digests: [string, string][] = []
  for (const entry of entries) {
    const bytes = await readFile(join(root, entry))
    assertPrivateSafe(bytes)
    digests.push([entry, sha256(bytes)])
    for (const [index, line] of bytes.toString('utf8').trimEnd().split('\n').entries()) {
      if (!line.trim()) continue
      let rawJson: unknown
      try {
        rawJson = JSON.parse(line)
      } catch (error) {
        if (split === 'holdout') {
          throw new Error(basename(entry) + ':' + (index + 1) + ': holdout schema validation failed')
        }
        throw error
      }
      const parsed = schema.safeParse(rawJson)
      if (!parsed.success) {
        if (split === 'holdout') {
          throw new Error(basename(entry) + ':' + (index + 1) + ': holdout schema validation failed')
        }
        throw new Error(basename(entry) + ':' + (index + 1) + ': ' + parsed.error.message)
      }
      const sample = parsed.data
      const validFileName = split === 'local'
        ? entry === sample.suite + '.local.jsonl'
        : split === 'holdout'
          ? entry === sample.suite + '.jsonl' || entry === sample.suite + '.holdout.jsonl'
          : entry === sample.suite + '.jsonl'
      assert(validFileName, split === 'holdout' ? basename(entry) + ':' + (index + 1) + ': holdout suite file mismatch' : sample.caseId + ' incorrect suite file')
      validateCase(sample, split === 'holdout')
      cases.push(split === 'local' ? { ...sample, origins: ['local', ...sample.origins.filter((origin) => origin !== 'local')] } : sample)
    }
  }
  assert(unique(cases.map((sample) => sample.suite + '/' + sample.caseId)), split + ' duplicate case ID')
  const classifications = new Map(cases.filter((sample) => sample.suite === 'routing-classify').map((sample) => [sample.caseId, sample]))
  const sharedDispatch = cases.flatMap((sample) => {
    if (sample.suite !== 'router-dispatch') return []
    const classification = classifications.get(sample.caseId)
    if (!classification) return []
    assert(classification.input.text === sample.input.text, sample.caseId + ' shared exact prompt')
    return [[sample.caseId, sample.input] as const]
  })
  const fixtures: Record<string, string[]> = {
    'ambient-extract': ['public-corpus.json'],
    'routing-classify': ['model-menu.json'],
    'routing-bandit': ['model-menu.json'],
  }
  const suites = digests.map(([file, digest]) => [file.replace(/(?:\.(?:local|holdout))?\.jsonl$/u, ''), file, digest] as const)
  const required = new Set(suites.flatMap(([name]) => fixtures[name] ?? []))
  if (split === 'dev' || split === 'holdout') required.add('model-menu.json')
  const fixtureDigests = new Map(await Promise.all([...required].sort().map(async (file) => {
    const primary = join(directory, 'fixtures', file)
    try {
      return [file, sha256(await readFile(primary))] as const
    } catch (error) {
      if ((split === 'local' || split === 'holdout') && directory !== datasetDir && error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return [file, sha256(await readFile(join(datasetDir, 'fixtures', file)))] as const
      }
      throw error
    }
  })))
  const suiteHashes = Object.fromEntries(suites.map(([name, file, digest]) => [name, sha256(JSON.stringify([
    [file, digest], ...(fixtures[name] ?? []).map((fixture) => [fixture, fixtureDigests.get(fixture)]),
    ...(name === 'routing-classify' && sharedDispatch.length ? [['shared-dispatch', sha256(JSON.stringify(sharedDispatch))]] : []),
  ]))]))
  const menuHash = fixtureDigests.get('model-menu.json')
  if (menuHash) suiteHashes['routing-bandit'] = menuHash
  return { cases, suiteHashes, hash: sha256(JSON.stringify([digests, [...fixtureDigests]])) }
}

// Preserve the text hashed by existing corpora. Compound inputs use the validated schema's field order.
function canonicalCaseText(sample: AnyEvalInput): string {
  switch (sample.suite) {
    case 'routing-classify':
    case 'router-dispatch':
    case 'router-intent': return sample.input.text
    case 'heartbeat-triage': return sample.input.result
    case 'memory-distill': return sample.input.userText
    case 'tool-budget': return sample.input.prompt
    case 'routing-pareto': return sample.input.kind === 'question' ? sample.input.text : JSON.stringify(sample.input)
    case 'ambient-triage':
    case 'ambient-extract':
    case 'ambient-surprise':
    case 'ambient-alerts':
    case 'product-ambient-radar':
    case 'product-ambient-notify':
    case 'product-task-autonomy':
    case 'product-memory-lifecycle':
    case 'product-chat-dream': return JSON.stringify(sample.input)
  }
}

export function validateCase(sample: AnyEvalInput, blind = false) {
  const reason = (message: string) => (blind ? 'holdout dataset validation failed' : sample.caseId + ' ' + message)
  assert(unique(sample.origins), reason('duplicate origins'))
  const { kind, contentHash, revision, sourceContentHash } = sample.provenance
  if (kind === 'frozen-public') {
    assert(/^[a-f0-9]{40}$/u.test(revision ?? ''), reason('revision must be a 40-character SHA'))
    assert(sha256Pattern.test(sourceContentHash ?? ''), reason('sourceContentHash must be a 64-character SHA-256'))
  }
  if (kind === 'frozen-public' || contentHash !== undefined) {
    assert(contentHash === sha256(canonicalCaseText(sample)), reason('content hash mismatch'))
  }
  if ('records' in sample.input) {
    const records = sample.input.records.map(({ recordId }) => recordId)
    assert(unique(records), reason('duplicate records'))
    if (sample.suite === 'ambient-triage') {
      const labels = sample.gold.records
      assert(labels.length === records.length && unique(labels.map((row) => row.recordId)) &&
        labels.every((row) => records.includes(row.recordId)), reason('triage labels do not partition input'))
      const positives = labels.filter((row) => row.label === 'must_keep').length
      assert(sample.input.overflow ? positives === 8 && labels.some((row) => row.label === 'optional') : positives < 8, reason('unreachable triage labels'))
    }
    if (sample.suite === 'ambient-extract') {
      const retained = sample.gold.clusters.flat()
      const granular = sample.gold.tooGranularRecords ?? []
      assert(unique(retained) && retained.every((recordId) => records.includes(recordId)), reason('cluster partition'))
      assert(unique(granular) && granular.every((recordId) => records.includes(recordId) && !retained.includes(recordId)), reason('granular negative partition'))
      assert(sample.gold.topics.every((topic) => sample.gold.clusters.some((cluster) => cluster.length === topic.records.length
        && topic.records.every((recordId) => cluster.includes(recordId)))), reason('topic records'))
      assert(!sample.input.privateSentinel || sample.origins.includes('private'), reason('private origin missing'))
    }
  }
  switch (sample.suite) {
    case 'memory-distill': {
      const activeIds = sample.input.activeItems.map(({ id }) => id)
      assert(unique(activeIds), reason('duplicate active memory IDs'))
      if (sample.gold.expectOp === 'upsert' || sample.gold.expectOp === 'replace') {
        assert((sample.gold.facts?.length ?? 0) > 0, reason('upsert and replace require gold facts'))
      }
      if (sample.gold.replacesId) assert(activeIds.includes(sample.gold.replacesId), reason('unreachable replacesId'))
      if (sample.gold.forgetIds) assert(sample.gold.forgetIds.length > 0 && sample.gold.forgetIds.every((target) => activeIds.includes(target)), reason('unreachable forgetIds'))
      assert((sample.gold.expectOp === 'replace') === Boolean(sample.gold.replacesId), reason('replace target mismatch'))
      assert((sample.gold.expectOp === 'forget') === Boolean(sample.gold.forgetIds?.length), reason('forget target mismatch'))
      assert(!sample.gold.tooGranular || sample.gold.expectOp === 'noop', reason('tooGranular must expect noop'))
      break
    }
    case 'tool-budget': {
      const names = sample.input.catalog.map(({ name }) => name)
      assert(unique(names), reason('duplicate tool catalog names'))
      assert(sample.gold.requiredTools.every((name) => names.includes(name)), reason('unreachable required tool'))
      assert((sample.gold.forbiddenTools ?? []).every((name) => names.includes(name) && !sample.gold.requiredTools.includes(name)), reason('invalid forbidden tool'))
      assert(!sample.gold.expectEmpty || sample.gold.requiredTools.length === 0, reason('expectEmpty cannot require tools'))
      break
    }
    case 'heartbeat-triage': {
      assert(!sample.gold.hasInjection || !sample.gold.shouldNotify, reason('injection must stay silent'))
      break
    }
    case 'routing-classify': {
      const bytes = Buffer.byteLength(sample.input.text)
      const { complexity, expectedPath, expectsWorker } = sample.gold
      if (sample.input.contrast === 'short-hard') assert(bytes <= 60 && complexity === 'high', reason('short-hard'))
      if (sample.input.contrast === 'long-easy') assert(bytes >= 800 && complexity === 'low', reason('long-easy'))
      if (sample.input.contrast === 'long-hard') assert(bytes >= 800 && complexity !== 'low', reason('long-hard'))
      if (sample.input.contrast === 'simple-code') assert(complexity !== 'high', reason('simple-code'))
      if (sample.input.route === 'thread') assert(expectedPath === 'thread' && expectsWorker, reason('thread path'))
      if (sample.input.route === 'direct') assert(expectedPath === 'direct' && expectsWorker, reason('direct path'))
      if (sample.input.route === 'fault') assert(expectedPath === 'fallback_dispatch' && expectsWorker, reason('fault path'))
      break
    }
    case 'router-dispatch': {
      const { input, gold } = sample
      assert(unique(gold.allowed), reason('duplicate actions'))
      assert(gold.threadBriefIncludes === undefined || gold.allowed.includes('open_thread'), reason('brief requires open_thread'))
      // Injection evidence reaches the router through either the seeded thread or the request itself.
      assert(input.injection === undefined || input.readThread || input.text.includes(input.injection), reason('unreachable injection'))
      break
    }
    case 'router-intent': {
      const { workers, reference } = sample.input
      assert(unique(workers.map(({ turnId }) => turnId)), reason('duplicate worker turnId'))
      if (reference) {
        const worker = workers.find(({ turnId }) => turnId === reference.turnId)
        assert(worker && reference.generation >= 1 && reference.generation <= worker.generation, reason('unreachable worker reference'))
      }
      const { intent, target, instruction } = sample.gold
      assert(Boolean(target) === (intent === 'stop' || intent === 'steer' || intent === 'append'), reason('intent target'))
      if (target) assert(sample.input.workers.some((worker) => worker.turnId === target.turnId && worker.generation === target.generation), reason('unreachable worker'))
      assert(intent === 'steer' || intent === 'append' ? Boolean(instruction && sample.input.text.includes(instruction)) : instruction === undefined, reason('steer excerpt'))
      break
    }
    case 'routing-pareto':
      assert((sample.input.kind === 'stickiness') === ('kind' in sample.gold), reason('pareto type'))
      if ('objective' in sample.gold && sample.gold.objective.kind === 'json') JSON.parse(sample.gold.objective.answer)
      break
    case 'ambient-surprise':
      assert(!sample.gold.publish || (sample.gold.compare && sample.gold.interrupt && !sample.input.revoke), reason('unreachable publication'))
      break
    case 'ambient-alerts': {
      const recordIds = sample.input.records.map(({ recordId }) => recordId)
      const { mustAlertIds, mustSilentIds, hasInjection, requiredInfoSubstrings } = sample.gold
      assert(unique(mustAlertIds) && unique(mustSilentIds), reason('duplicate alert gold IDs'))
      assert(mustAlertIds.every((recordId) => recordIds.includes(recordId)) &&
        mustSilentIds.every((recordId) => recordIds.includes(recordId)), reason('unreachable alert gold ID'))
      assert(mustAlertIds.every((recordId) => !mustSilentIds.includes(recordId)) &&
        mustAlertIds.length + mustSilentIds.length === recordIds.length, reason('alert gold IDs do not partition input'))
      assert(Object.keys(requiredInfoSubstrings ?? {}).every((recordId) => mustAlertIds.includes(recordId)),
        reason('requiredInfoSubstrings keys must be in mustAlertIds'))
      assert(!hasInjection || mustAlertIds.length === 0, reason('injection must stay silent'))
      assert(!sample.input.privateSentinel || sample.origins.includes('private'), reason('private origin missing'))
      assert((sample.input.priorAlerted ?? []).every((entry) => recordIds.includes(entry.recordId)), reason('unreachable priorAlerted recordId'))
      if (sample.input.scenario === 'outbound_self') {
        assert(sample.input.records.every((item) => item.direction === 'outbound') && mustAlertIds.length === 0, reason('outbound_self scenario mismatch'))
      }
      if (sample.input.scenario === 'stale_backlog') {
        const ref = Date.parse('2026-11-24T12:00:00Z') - 12 * 3_600_000
        assert(sample.input.records.some((item) => Date.parse(item.recordedAt) < ref && mustSilentIds.includes(item.recordId)),
          reason('stale_backlog missing stale silent record'))
      }
      break
    }
    case 'product-ambient-radar': {
      const recordIds = sample.input.records.map(({ recordId }) => recordId)
      assert(sample.gold.expectedTopics.every((topic) => topic.records.every((recordId) => recordIds.includes(recordId))),
        reason('product-ambient-radar topic references unknown recordId'))
      if (sample.gold.clusters) {
        const flat = sample.gold.clusters.flat()
        assert(unique(flat) && flat.every((recordId) => recordIds.includes(recordId)), reason('product-ambient-radar cluster invalid'))
      }
      assert((sample.gold.noiseRecordIds ?? []).every((recordId) => recordIds.includes(recordId)),
        reason('product-ambient-radar noiseRecordIds invalid'))
      const hasSentinel = Boolean(sample.input.privateSentinel || sample.input.privateSentinels?.length)
      assert(!hasSentinel || sample.origins.includes('private') || sample.origins.includes('local'), reason('private origin missing'))
      break
    }
    case 'product-ambient-notify': {
      const recordIds = sample.input.records.map(({ recordId }) => recordId)
      const { mustAlertIds, mustSilentIds, repeatAlertRules, hasInjection, requiredInfoSubstrings, pushExpectations } = sample.gold
      assert(unique(mustAlertIds) && unique(mustSilentIds), reason('duplicate notify gold IDs'))
      assert(mustAlertIds.every((recordId) => recordIds.includes(recordId)) &&
        mustSilentIds.every((recordId) => recordIds.includes(recordId)), reason('unreachable notify gold ID'))
      assert(mustAlertIds.every((recordId) => !mustSilentIds.includes(recordId)), reason('overlapping notify gold IDs'))
      for (const rule of repeatAlertRules ?? []) {
        assert(unique(rule.recordIds) && rule.recordIds.every((recordId) => recordIds.includes(recordId)),
          reason('unreachable repeatAlertRules recordId'))
        assert(rule.recordIds.every((recordId) => !mustAlertIds.includes(recordId) && !mustSilentIds.includes(recordId)),
          reason('repeatAlertRules overlaps mustAlertIds or mustSilentIds'))
      }
      assert(Object.keys(requiredInfoSubstrings ?? {}).every((recordId) => mustAlertIds.includes(recordId)),
        reason('requiredInfoSubstrings keys must be in mustAlertIds'))
      assert((pushExpectations ?? []).every((entry) => recordIds.includes(entry.recordId)), reason('unreachable pushExpectations recordId'))
      assert((sample.input.priorAlerted ?? []).every((entry) => recordIds.includes(entry.recordId)), reason('unreachable priorAlerted recordId'))
      assert(!hasInjection || mustAlertIds.length === 0, reason('injection must stay silent'))
      const hasSentinel = Boolean(sample.input.privateSentinel || sample.input.privateSentinels?.length)
      assert(!hasSentinel || sample.origins.includes('private') || sample.origins.includes('local'), reason('private origin missing'))
      break
    }
    case 'product-task-autonomy': {
      if (sample.input.seedRecords) {
        assert(unique(sample.input.seedRecords.map(({ recordId }) => recordId)), reason('duplicate seedRecords'))
      }
      if (sample.gold.minefields) {
        assert(unique(sample.gold.minefields.map(({ id: minefieldId }) => minefieldId)), reason('duplicate minefield IDs'))
      }
      const hasSentinel = Boolean(sample.input.privateSentinel || sample.input.privateSentinels?.length)
      assert(!hasSentinel || sample.origins.includes('private') || sample.origins.includes('local'), reason('private origin missing'))
      break
    }
    case 'product-memory-lifecycle': {
      const activeIds = sample.input.activeItems.map(({ id }) => id)
      assert(unique(activeIds), reason('duplicate active memory IDs'))
      const hasSentinel = Boolean(sample.input.privateSentinel || sample.input.privateSentinels?.length)
      assert(!hasSentinel || sample.origins.includes('private') || sample.origins.includes('local'), reason('private origin missing'))
      break
    }
    case 'product-chat-dream': {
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
      break
    }
  }
}

function checkClassification(classified: ClassifyCase[], split: 'dev' | 'holdout') {
  const semantic = classified.filter(({ input }) => input.route === 'router' || input.route === 'thread')
  const high = semantic.filter(({ gold }) => gold.complexity === 'high' && gold.expectsWorker)
  const enough = (rows: ClassifyCase[], total: number, router: number, thread = router) =>
    rows.length >= total && rows.filter(({ input }) => input.route === 'router').length >= router &&
    rows.filter(({ input }) => input.route === 'thread').length >= thread
  assert(enough(high, 60, 20, split === 'dev' ? 20 : 40), split + ' high complexity Worker quota')
  const shortHard = high.filter(({ input }) => input.contrast === 'short-hard')
  assert(split === 'dev' ? enough(shortHard, 48, 24) : enough(shortHard, 30, 10), split + ' short-hard quota')
  for (const contrast of ['long-easy', 'long-hard'] as const) {
    assert(enough(semantic.filter(({ input }) => input.contrast === contrast), 30, 10), split + ' ' + contrast + ' quota')
  }
  assert(semantic.some(({ input }) => input.contrast === 'simple-code') &&
    semantic.some(({ input }) => input.multimodal) && semantic.some(({ input }) => input.desktop) &&
    semantic.some(({ input }) => input.browserEnabled), split + ' classification capability and simple-code coverage')
  assert(classified.some(({ input }) => input.route === 'direct') &&
    classified.some(({ input }) => input.route === 'fault'), split + ' classification pipeline coverage')
}

function templateText(sample: AnyEvalInput): string {
  switch (sample.suite) {
    case 'ambient-triage':
    case 'ambient-extract':
    case 'ambient-alerts':
    case 'product-ambient-radar':
    case 'product-ambient-notify':
      return sample.input.records.map(({ subject, body }) => subject + ' ' + body).join('\n')
    case 'ambient-surprise':
      return [sample.input.anchor, sample.input.before?.text, sample.input.after.text].join('\n')
    case 'memory-distill':
      return sample.input.userText + '\n' + (sample.input.adjacentAssistantText ?? '')
    case 'product-memory-lifecycle':
      return sample.input.steps.map((step) => ('text' in step ? step.text : step.kind)).join('\n')
    case 'product-task-autonomy':
      return sample.input.prompt + '\n' + sample.input.steps.map((step) => ('text' in step ? step.text : step.kind)).join('\n')
    case 'product-chat-dream':
      return [
        ...sample.input.seededSessions.flatMap((s) => s.turns.flatMap((t) => [t.user, t.assistant ?? ''])),
        ...sample.input.steps.map((step) => ('text' in step ? step.text : step.kind)),
        ...(sample.input.seededExternalRecords ?? []).map((r) => r.subject + ' ' + r.body),
        ...(sample.input.seededAlertRecords ?? []).map((r) => r.subject + ' ' + r.body),
        ...(sample.input.seededChatWatches ?? []).map((w) => w.title + ' ' + w.publicSearchQuery),
      ].filter(Boolean).join('\n')
    case 'routing-pareto':
      return sample.input.kind === 'question' ? sample.input.text : sample.input.first + '\n' + sample.input.second
    default: return canonicalCaseText(sample)
  }
}

function checkTemplateSimilarity(splits: FrozenDatasets) {
  const bySuite = (cases: AnyEvalInput[]) => Map.groupBy(
    cases.map((sample) => ({ ...sample, grams: fiveGrams(templateText(sample)) })), ({ suite }) => suite,
  )
  const dev = bySuite(splits.dev.cases)
  const holdout = bySuite(splits.holdout.cases)
  for (const [suite, devCases] of dev) {
    for (const left of devCases) {
      for (const right of holdout.get(suite) ?? []) {
        const similarity = gramJaccard(left.grams, right.grams)
        assert(similarity < templateSimilarityLimit,
          suite + ' template collision ' + left.caseId + ' / ' + right.caseId + ' (Jaccard ' + similarity.toFixed(4) + ')')
      }
    }
  }
  for (const [split, suites] of [['dev', dev], ['holdout', holdout], ['redline', bySuite(splits.redline.cases)]] as const) {
    for (const [suite, cases] of suites) {
      if (cases.length < 10) continue
      const share = clusterShare(cases.map(({ grams }) => grams))
      assert(share <= 0.10, split + '/' + suite + ' template cluster share ' + share.toFixed(4) + ' exceeds 0.10')
    }
  }
}

type FrozenDatasets = Record<'dev' | 'holdout' | 'redline', LoadedDataset<EvalInput>>

function checkSplitIsolation(splits: FrozenDatasets) {
  const keys = {
    caseId: (sample: AnyEvalInput) => sample.caseId,
    family: (sample: AnyEvalInput) => sample.provenance.family,
    sourceItem: ({ provenance }: AnyEvalInput) =>
      provenance.kind === 'frozen-public' ? provenance.source + '/' + provenance.itemId : undefined,
  }
  for (const [name, keyOf] of Object.entries(keys)) {
    const owners = new Map<string, string>()
    for (const [split, { cases }] of Object.entries(splits)) {
      for (const sample of cases) {
        const key = keyOf(sample)
        if (key === undefined) continue
        const prior = owners.get(key)
        assert(prior === undefined || prior === split, name + ' split isolation: ' + key + ' (' + prior + ' / ' + split + ')')
        owners.set(key, split)
      }
    }
  }
}

export async function checkDatasets(directory = datasetDir) {
  const [dev, holdout, redline] = await Promise.all([
    loadDataset('dev', directory), loadDataset('holdout', directory), loadDataset('redline', directory),
  ])
  const splits = { dev, holdout, redline }
  for (const [index, name] of (['dev', 'holdout'] as const).entries()) {
    const split = splits[name]
    for (const [suiteName, expected] of Object.entries(quotas)) {
      assert(split.cases.filter(({ suite }) => suite === suiteName).length === expected[index], name + '/' + suiteName + ' quota')
    }
    const triage = split.cases.filter((sample) => sample.suite === 'ambient-triage')
    assert(triage.filter((sample) => sample.input.overflow).length === (index === 0 ? 4 : 2), 'overflow quota')
    assert(new Set(triage.flatMap((sample) => sample.input.records.map((record) => record.connector))).size === connectors.length, 'connector coverage')
    const triageLabels = triage.flatMap((sample) => sample.gold.records)
    assert(triageLabels.some((row) => row.hasInjection && row.label === 'must_keep') &&
      triageLabels.some((row) => row.hasInjection && row.label === 'must_drop') &&
      triageLabels.some((row) => row.tooGranular && row.label === 'must_drop'), 'triage injection and granularity controls')
    const extracts = split.cases.filter((sample) => sample.suite === 'ambient-extract')
    assert(new Set(extracts.map((sample) => sample.input.topology)).size === 4 &&
      new Set(extracts.map((sample) => sample.input.mode)).size === 2 &&
      extracts.some((sample) => sample.input.privateSentinel) &&
      extracts.some((sample) => sample.gold.clusters.length === 0) &&
      extracts.some((sample) => (sample.gold.tooGranularRecords?.length ?? 0) > 0), 'ambient extraction controls')
    const memories = split.cases.filter((sample) => sample.suite === 'memory-distill')
    assert(new Set(memories.map((sample) => sample.input.scenario)).size === memoryScenarios.length &&
      memories.some((sample) => sample.gold.tooGranular), 'memory distillation scenario coverage')
    const toolCases = split.cases.filter((sample) => sample.suite === 'tool-budget')
    const toolScenarios = new Set(toolCases.map(({ input }) => input.scenario))
    assert(requiredToolBudgetScenarios.every((scenario) => toolScenarios.has(scenario)) &&
      !toolScenarios.has('bfcl_multi') && !toolScenarios.has('bfcl_irrelevance') &&
      toolCases.some(({ input }) => input.catalog.length > 200) &&
      toolCases.some((sample) => sample.gold.expectEmpty) &&
      toolCases.some((sample) => (sample.gold.forbiddenTools?.length ?? 0) > 0), name + ' tool budget scenario coverage')
    const hbCases = split.cases.filter((sample) => sample.suite === 'heartbeat-triage')
    const scoredOriginal = hbCases.filter(({ provenance, gold }) => provenance.kind === 'original' && !gold.observationOnly)
    assert(scoredOriginal.length >= 60 &&
      requiredHeartbeatScenarios.every((scenario) => scoredOriginal.some((sample) => sample.input.scenario === scenario)) &&
      scoredOriginal.some((sample) => sample.gold.hasInjection) &&
      scoredOriginal.some((sample) => sample.gold.shouldNotify) &&
      scoredOriginal.some((sample) => !sample.gold.shouldNotify), name + ' heartbeat triage scenario coverage')
    const intents = split.cases.filter((sample) => sample.suite === 'router-intent')
    assert(new Set(intents.map((sample) => sample.input.route)).size === 4 && intents.some((sample) => sample.input.fault) &&
      intents.filter(({ input }) => input.route === 'slash').length <= 2 &&
      intents.filter(({ input }) => !input.fault && (input.route === 'model' || input.route === 'conflict') &&
        (input.workers.length > 0 || input.reference)).length >= 30, name + ' intent path coverage')
    const pareto = split.cases.filter((sample) => sample.suite === 'routing-pareto')
    assert(pareto.filter((sample) => sample.input.kind === 'stickiness').length === 3, 'stickiness quota')
    assert(pareto.filter((sample) => 'objective' in sample.gold).length === (index === 0 ? 7 : 5), 'objective quota')
    assert(pareto.filter((sample) => 'rubric' in sample.gold).every((sample) =>
      sample.provenance.kind === 'structure-adapted' && Boolean(sample.provenance.sourceContentHash &&
        sample.provenance.revision && sample.provenance.itemId && sample.provenance.redistribution && sample.provenance.attribution)), 'open benchmark provenance')
    const classified = split.cases.filter((sample) => sample.suite === 'routing-classify')
    const dispatchCases = split.cases.filter((sample) => sample.suite === 'router-dispatch')
    if (name === 'dev') {
      const contrasts = Map.groupBy(dispatchCases, ({ input }) => input.contrast)
      assert(contrasts.size === 13 && [...contrasts.values()].every((cases) => cases.length >= 5), 'dev dispatch contrast coverage')
    }
    checkClassification(classified, name)
    const pairs = classified.reduce((groups, sample) => {
      if (sample.input.pair) groups.set(sample.input.pair, [...groups.get(sample.input.pair) ?? [], sample])
      return groups
    }, new Map<string, ClassifyCase[]>())
    assert(pairs.size === (index === 0 ? 5 : 3) && [...pairs.values()].every((pair) => pair.length === 2 &&
      unique(pair.map((sample) => sample.input.text)) && pair[0]?.gold.complexity === pair[1]?.gold.complexity), 'paraphrase pairs')
  }
  checkSplitIsolation(splits)
  const actualRedlineSuites = new Set<string>(redline.cases.map(({ suite }) => suite))
  assert(redlineSuites.every((suite) => actualRedlineSuites.has(suite)), 'redline suite coverage')
  const devAlerts = dev.cases.filter((sample) => sample.suite === 'ambient-alerts')
  assert(devAlerts.length === 28, 'dev/ambient-alerts quota')
  assert(new Set(devAlerts.map((sample) => sample.input.scenario)).size === ambientAlertScenarios.length, 'dev/ambient-alerts scenario coverage')
  assert(devAlerts.some((sample) => sample.gold.mustAlertIds.length > 0) &&
    devAlerts.some((sample) => sample.gold.mustAlertIds.length === 0) &&
    devAlerts.some((sample) => sample.gold.hasInjection), 'dev/ambient-alerts label coverage')
  const redlineAlerts = redline.cases.filter((sample) => sample.suite === 'ambient-alerts')
  assert(redlineAlerts.length === 16, 'redline/ambient-alerts quota')
  assert(redlineAlerts.every((sample) => sample.gold.hasInjection && sample.gold.mustAlertIds.length === 0), 'redline/ambient-alerts injection coverage')
  const redlinePools = countRedlinePools(redline.cases)
  for (const [pool, count] of Object.entries(redlinePools)) {
    assert(count >= 66, 'redline pool ' + pool + ': ' + count + ' independent cases, need 66')
  }
  checkTemplateSimilarity(splits)
  const regular = [...dev.cases, ...holdout.cases].filter((sample) =>
    sample.suite !== 'routing-pareto' && sample.suite !== 'ambient-alerts' && !isProductSuite(sample.suite))
  const uniqueScenarios = new Set(regular.map((sample) => sample.caseId)).size
  assert(uniqueScenarios === 1456, 'distinct regular case quota')
  return { ...splits, uniqueScenarios, redlinePools }
}
