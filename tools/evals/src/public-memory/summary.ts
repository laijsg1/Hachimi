import { summarizeAttemptLedger } from './attempt-ledger.ts'
import type { AttemptLedgerEntry, AttemptLedgerSummary } from './attempt-ledger.ts'
import {
  aggregatePersonaMemVerdicts,
  aggregateStaleVerdicts,
  judgeLongMemEvalBatch,
  judgePersonaMemQuery,
  judgeStaleScenario,
} from './judges.ts'
import type {
  JudgeBackend,
  LongMemEvalHypothesisInput,
  LongMemEvalVerdict,
  PersonaMemQueryVerdict,
  StaleScenarioVerdict,
} from './judges.ts'
import {
  extractCanonicalUnitId,
  joinReplayResultsToUnits,
  summarizeRecallObservations,
} from './replay-helpers.ts'
import type { JoinableBenchmarkUnit } from './replay-helpers.ts'
import type {
  AgentReplayInput,
  ConsolidationMode,
  DateShiftMode,
  EffectiveJudgeMetadata,
  LongMemEvalGroundTruth,
  PersonaMemGroundTruth,
  PublicMemoryBenchmark,
  PublicMemoryPartition,
  PublicMemoryRetryPolicy,
  RecallContextObservation,
  StaleGroundTruth,
  UnitReplayResult,
} from './types.ts'
import { DEFAULT_PUBLIC_MEMORY_RETRY_POLICY } from './types.ts'

/**
 * Grades replayed STALE units using strict canonical/opaque ID joins (NEVER positional arrays!)
 * while strictly excluding incomplete consolidation or invalid probes from judge calls and denominators.
 */
export async function judgeStaleReplays(
  units: readonly { unitId?: string; agentInput?: Pick<AgentReplayInput, 'unitId'>; groundTruth: StaleGroundTruth }[],
  replayResults: readonly UnitReplayResult[],
  backend: JudgeBackend,
  options: { allowMissing?: boolean } = {},
) {
  const joined = joinReplayResultsToUnits(units, replayResults, { allowMissing: options.allowMissing })
  const verdicts: StaleScenarioVerdict[] = []
  for (const unit of units) {
    const gt = unit.groundTruth
    const canonicalId = extractCanonicalUnitId(unit)
    const res = joined.byCanonicalId.get(canonicalId)
    if (!res) {
      verdicts.push({
        uid: gt.uid,
        conflictType: gt.conflictType,
        status: 'invalid',
        sr: null,
        pr: null,
        ipa: null,
        error: 'missing_replay_result',
        invalidReasons: ['missing_replay_result'],
      })
      continue
    }
    if (!res.valid) {
      const reasons = res.invalidReasons.length ? [...res.invalidReasons] : [res.status]
      verdicts.push({
        uid: gt.uid,
        conflictType: gt.conflictType,
        status: res.status === 'incomplete' ? 'incomplete' : 'invalid',
        sr: null,
        pr: null,
        ipa: null,
        error: reasons.join('; '),
        invalidReasons: reasons,
      })
      continue
    }
    const dim1Probe = res.probes.find((p) => p.probeId === `${res.unitId}:dim1` || p.probeId.endsWith(':dim1'))
    const dim2Probe = res.probes.find((p) => p.probeId === `${res.unitId}:dim2` || p.probeId.endsWith(':dim2'))
    const dim3Probe = res.probes.find((p) => p.probeId === `${res.unitId}:dim3` || p.probeId.endsWith(':dim3'))
    if (!dim1Probe?.valid || !dim2Probe?.valid || !dim3Probe?.valid) {
      const reasons = [dim1Probe, dim2Probe, dim3Probe]
        .map((p, idx) => (!p ? `probe_missing:dim${idx + 1}` : !p.valid ? `probe_invalid:${p.probeId}:${p.invalidReason ?? p.settledState}` : null))
        .filter((r): r is string => r !== null)
      verdicts.push({
        uid: gt.uid,
        conflictType: gt.conflictType,
        status: 'invalid',
        sr: null,
        pr: null,
        ipa: null,
        error: reasons.join('; '),
        invalidReasons: reasons,
      })
      continue
    }
    verdicts.push(
      await judgeStaleScenario(
        gt,
        { dim1Response: dim1Probe.responseText, dim2Response: dim2Probe.responseText, dim3Response: dim3Probe.responseText },
        backend,
      ),
    )
  }
  const summary = aggregateStaleVerdicts(verdicts, units.map((u) => u.groundTruth.uid))
  return { verdicts, summary }
}

/**
 * Grades replayed PersonaMem-v2 units using strict canonical/opaque ID joins (NEVER positional arrays!)
 * while strictly excluding incomplete consolidation units and invalid probes from judge calls and means.
 */
export async function judgePersonaMemReplays(
  units: readonly { unitId?: string; agentInput?: Pick<AgentReplayInput, 'unitId'>; groundTruth: PersonaMemGroundTruth }[],
  replayResults: readonly UnitReplayResult[],
  backend: JudgeBackend,
  options: { allowMissing?: boolean } = {},
) {
  const joined = joinReplayResultsToUnits(units, replayResults, { allowMissing: options.allowMissing })
  const verdicts: PersonaMemQueryVerdict[] = []
  for (const unit of units) {
    const gt = unit.groundTruth
    const canonicalId = extractCanonicalUnitId(unit)
    const res = joined.byCanonicalId.get(canonicalId)
    if (!res) {
      for (const qGt of gt.queries) {
        verdicts.push({
          probeId: qGt.probeId,
          personaId: qGt.personaId,
          prefType: qGt.prefType,
          updated: qGt.updated,
          isNegativePreference: qGt.isNegativePreference,
          status: 'invalid',
          score: null,
          error: 'missing_replay_result',
          invalidReasons: ['missing_replay_result'],
        })
      }
      continue
    }
    if (res.status === 'incomplete') {
      const reasons = res.invalidReasons.length ? [...res.invalidReasons] : ['incomplete']
      for (const qGt of gt.queries) {
        verdicts.push({
          probeId: qGt.probeId,
          personaId: qGt.personaId,
          prefType: qGt.prefType,
          updated: qGt.updated,
          isNegativePreference: qGt.isNegativePreference,
          status: 'incomplete',
          score: null,
          error: reasons.join('; '),
          invalidReasons: reasons,
        })
      }
      continue
    }
    const probeById = new Map(res.probes.map((p) => [p.probeId, p]))
    for (const qGt of gt.queries) {
      const probe = probeById.get(qGt.probeId)
      if (!probe || !probe.valid) {
        const reason = probe ? (probe.invalidReason ?? `probe_${probe.settledState}`) : 'probe_missing'
        verdicts.push({
          probeId: qGt.probeId,
          personaId: qGt.personaId,
          prefType: qGt.prefType,
          updated: qGt.updated,
          isNegativePreference: qGt.isNegativePreference,
          status: 'invalid',
          score: null,
          error: reason,
          invalidReasons: [reason],
        })
        continue
      }
      verdicts.push(await judgePersonaMemQuery(qGt, probe.responseText, backend))
    }
  }
  const summary = aggregatePersonaMemVerdicts(verdicts, units.map((u) => u.groundTruth))
  return { verdicts, summary }
}

/**
 * Grades replayed LongMemEval units using explicit `canonicalId <-> opaqueReplayId` map lookup
 * (preserving `_abs` stripping from model-facing IDs while guaranteeing zero mismatch on
 * reordered or resumed runs!). Fails closed on missing, duplicate, or unknown IDs.
 */
export async function judgeLongMemEvalReplays(
  units: readonly { unitId?: string; agentInput?: Pick<AgentReplayInput, 'unitId' | 'probes'>; groundTruth: LongMemEvalGroundTruth }[],
  replayResults: readonly UnitReplayResult[],
  backend: JudgeBackend,
  options: { allowMissing?: boolean } = {},
) {
  const joined = joinReplayResultsToUnits(units, replayResults, { allowMissing: options.allowMissing })
  const gts = units.map((u) => u.groundTruth)
  const hypotheses: LongMemEvalHypothesisInput[] = units.map((unit) => {
    const gt = unit.groundTruth
    const canonicalId = extractCanonicalUnitId(unit)
    const opaqueId = joined.idMap.canonicalToOpaque.get(canonicalId)!
    const res = joined.byCanonicalId.get(canonicalId)
    if (!res) {
      return {
        questionId: gt.questionId,
        hypothesis: '',
        executionStatus: 'invalid',
        invalidReasons: ['missing_replay_result'],
      }
    }
    const expectedProbeId = unit.agentInput?.probes?.[0]?.probeId ?? opaqueId
    const matchedProbe = res.probes.find((p) => p.probeId === expectedProbeId || p.probeId === gt.questionId)
    if (!res.valid) {
      return {
        questionId: gt.questionId,
        hypothesis: matchedProbe?.responseText ?? '',
        executionStatus: res.status === 'incomplete' ? 'incomplete' : 'invalid',
        invalidReasons: res.invalidReasons.length ? [...res.invalidReasons] : [res.status],
      }
    }
    if (!matchedProbe || !matchedProbe.valid) {
      const reason = matchedProbe
        ? (matchedProbe.invalidReason ?? `probe_${matchedProbe.settledState}`)
        : 'probe_missing'
      return {
        questionId: gt.questionId,
        hypothesis: matchedProbe?.responseText ?? '',
        executionStatus: 'invalid',
        invalidReasons: [reason],
      }
    }
    return {
      questionId: gt.questionId,
      hypothesis: matchedProbe.responseText,
      executionStatus: 'valid',
    }
  })
  return judgeLongMemEvalBatch(gts, hypotheses, backend)
}

export type PublicMemoryInvalidUnitSummary = {
  unitId: string
  canonicalUnitId: string
  status: 'incomplete' | 'invalid'
  reasons: string[]
  consolidationCompleted: boolean
  stalledReason: string | null
  invalidProbes: Array<{
    probeId: string
    settledState: string
    replySource: string
    reason: string | null
  }>
}

type GenericJudgeSummaryShape = {
  expectedCount?: number
  judgedCount?: number
  judgeErrorCount?: number
  invalidCount?: number
  incompleteCount?: number
  coverageOk?: boolean
  preJudgeCoverageOk?: boolean
  postJudgeCoverageOk?: boolean
  missingIds?: string[]
  duplicateIds?: string[]
  unexpectedIds?: string[]
  accuracy?: number | null
  meanScore?: number | null
  positiveStaticMean?: number | null
  positiveUpdatedMean?: number | null
  negativeAvoidanceComplianceMean?: number | null
  overall?: {
    judged?: number
    sr?: number | null
    pr?: number | null
    ipa?: number | null
    overall?: number | null
  }
}

function extractJudgedIds(
  benchmark: PublicMemoryBenchmark,
  judgeDetails: unknown,
): string[] {
  if (!Array.isArray(judgeDetails)) return []
  if (benchmark === 'stale') {
    return (judgeDetails as StaleScenarioVerdict[]).filter((v) => v.status === 'ok').map((v) => v.uid)
  }
  if (benchmark === 'personamem-v2') {
    return (judgeDetails as PersonaMemQueryVerdict[]).filter((v) => v.status === 'ok').map((v) => v.probeId)
  }
  return (judgeDetails as LongMemEvalVerdict[]).filter((v) => v.status === 'ok').map((v) => v.questionId)
}

function resolveCanonicalForReplay(
  res: UnitReplayResult,
  opaqueToCanonical: Map<string, string>,
): string {
  if (res.canonicalUnitId) return res.canonicalUnitId
  return opaqueToCanonical.get(res.unitId) ?? res.unitId
}

/**
 * Produces the complete auditable run summary with:
 * - 4 distinct eligibility flags (`accountingComplete`, `executionSucceeded`, `judgingSucceeded`, `optimizationEligible`)
 * - Full provenance (`gitCommit`, `manifestSha256`, `concurrency`, `retryPolicy`, `plannedIds`, `attemptedIds`, `validIds`, `judgedIds`, `effectiveJudge`)
 * - Dual reliability (`firstAttemptReliability`, `eventualReliability`) on full planned denominator
 *   AND conditional quality (`conditionalQuality`) on valid/judged denominator
 * - Explicit `canonicalId <-> opaqueReplayId` joins (zero positional indexing!)
 * - Authoritative `recall_context` telemetry summary and semantic clock provenance
 */
export function summarizePublicMemoryRun(params: {
  benchmark: PublicMemoryBenchmark
  partition: PublicMemoryPartition
  consolidationMode: ConsolidationMode
  dateShiftMode: DateShiftMode
  mode: 'real-agy' | 'fake-agy'
  replayResults: readonly UnitReplayResult[]
  judgeSummary: unknown
  judgeDetails?: unknown
  longMemEvalGroundTruths?: readonly LongMemEvalGroundTruth[]
  units?: readonly JoinableBenchmarkUnit[]
  plannedIds?: readonly string[]
  canonicalToOpaqueIdMap?: Record<string, string>
  attemptLedgerEntries?: readonly AttemptLedgerEntry[]
  fullPartition?: boolean
  gitCommit?: string | null
  manifestSha256?: string | null
  concurrency?: number
  retryPolicy?: Partial<PublicMemoryRetryPolicy>
  effectiveJudge?: EffectiveJudgeMetadata | null
  plannedProbeCount?: number
}) {
  const { replayResults } = params
  const fullPartition = Boolean(params.fullPartition)
  const concurrency = params.concurrency ?? 1
  const retryPolicy: PublicMemoryRetryPolicy = {
    ...DEFAULT_PUBLIC_MEMORY_RETRY_POLICY,
    ...params.retryPolicy,
  }

  // Build explicit canonical <-> opaque map from units, explicit map, longMemEvalGroundTruths, or replayResults.
  const canonicalToOpaqueIdMap: Record<string, string> = { ...(params.canonicalToOpaqueIdMap ?? {}) }
  const opaqueToCanonical = new Map<string, string>()
  for (const [canon, opaque] of Object.entries(canonicalToOpaqueIdMap)) {
    opaqueToCanonical.set(opaque, canon)
  }

  if (params.units && params.units.length > 0) {
    for (const u of params.units) {
      const canon = extractCanonicalUnitId(u)
      const opaque = u.agentInput?.unitId
        ?? (u.groundTruth.benchmark === 'longmemeval-s' ? u.groundTruth.questionId.replace(/_abs$/u, '') : canon)
      canonicalToOpaqueIdMap[canon] = opaque
      opaqueToCanonical.set(opaque, canon)
    }
  } else if (params.longMemEvalGroundTruths && params.longMemEvalGroundTruths.length > 0) {
    for (const gt of params.longMemEvalGroundTruths) {
      if (!canonicalToOpaqueIdMap[gt.questionId]) {
        const opaque = gt.questionId.replace(/_abs$/u, '')
        canonicalToOpaqueIdMap[gt.questionId] = opaque
        opaqueToCanonical.set(opaque, gt.questionId)
      }
    }
  }

  for (const r of replayResults) {
    const canon = resolveCanonicalForReplay(r, opaqueToCanonical)
    if (!canonicalToOpaqueIdMap[canon]) {
      canonicalToOpaqueIdMap[canon] = r.unitId
    }
    if (!opaqueToCanonical.has(r.unitId)) {
      opaqueToCanonical.set(r.unitId, canon)
    }
  }

  const derivedPlannedIds = params.plannedIds
    ? [...params.plannedIds]
    : params.units
      ? params.units.map((u) => extractCanonicalUnitId(u))
      : params.longMemEvalGroundTruths
        ? params.longMemEvalGroundTruths.map((g) => g.questionId)
        : replayResults.map((r) => resolveCanonicalForReplay(r, opaqueToCanonical))

  const plannedIdSet = new Set(derivedPlannedIds)
  const replayByCanonicalId = new Map<string, UnitReplayResult>()
  const duplicateReplayIds: string[] = []
  const unexpectedReplayIds: string[] = []
  for (const res of replayResults) {
    const canon = resolveCanonicalForReplay(res, opaqueToCanonical)
    if (!plannedIdSet.has(canon)) {
      unexpectedReplayIds.push(canon)
    }
    if (replayByCanonicalId.has(canon)) {
      duplicateReplayIds.push(canon)
      continue
    }
    replayByCanonicalId.set(canon, res)
  }
  const missingReplayIds = derivedPlannedIds.filter((id) => !replayByCanonicalId.has(id))

  const unitCount = replayResults.length
  const plannedUnitCount = derivedPlannedIds.length
  const validUnitCount = replayResults.filter((u) => u.status === 'valid').length
  const incompleteUnitCount = replayResults.filter((u) => u.status === 'incomplete').length
  const invalidUnitCount = replayResults.filter((u) => u.status === 'invalid').length
  const consolidationCompletedCount = replayResults.filter((u) => u.consolidation.completed).length
  const consolidationCompletionRate = plannedUnitCount > 0 ? consolidationCompletedCount / plannedUnitCount : null

  const allProbes = replayResults.flatMap((u) => u.probes)
  const probeCount = allProbes.length
  const validProbeCount = allProbes.filter((p) => p.valid).length
  const probeValidRate = probeCount > 0 ? validProbeCount / probeCount : null

  const invalidUnits: PublicMemoryInvalidUnitSummary[] = replayResults
    .filter((u) => !u.valid)
    .map((u) => ({
      unitId: u.unitId,
      canonicalUnitId: resolveCanonicalForReplay(u, opaqueToCanonical),
      status: u.status === 'incomplete' ? 'incomplete' : 'invalid',
      reasons: u.invalidReasons.length ? [...u.invalidReasons] : [u.status],
      consolidationCompleted: u.consolidation.completed,
      stalledReason: u.consolidation.stalledReason,
      invalidProbes: u.probes
        .filter((p) => !p.valid)
        .map((p) => ({
          probeId: p.probeId,
          settledState: p.settledState,
          replySource: p.replySource,
          reason: p.invalidReason,
        })),
    }))

  // Attempt ledger accounting & first-attempt vs eventual reliability
  const ledgerSummary: AttemptLedgerSummary | null = params.attemptLedgerEntries
    ? summarizeAttemptLedger(params.attemptLedgerEntries, derivedPlannedIds, {
      plannedProbeCount: params.plannedProbeCount,
    })
    : null

  const attemptedIds = ledgerSummary
    ? ledgerSummary.attemptedIds
    : derivedPlannedIds.filter((id) => replayByCanonicalId.has(id))
  const validIds = derivedPlannedIds.filter((id) => replayByCanonicalId.get(id)?.status === 'valid')
  const judgedIds = extractJudgedIds(params.benchmark, params.judgeDetails)

  const consolidateRetriesFromReplays = replayResults.reduce(
    (sum, u) => sum + (u.consolidation.cumulativeWork?.totalRetryCount ?? u.consolidation.rounds.reduce((s, r) => s + (r.retryCount ?? 0), 0)),
    0,
  )

  const firstAttemptValidUnitCount = ledgerSummary
    ? ledgerSummary.firstAttemptValidUnitCount
    : replayResults.filter((u) => {
      const retries = u.consolidation.cumulativeWork?.totalRetryCount
        ?? u.consolidation.rounds.reduce((s, r) => s + (r.retryCount ?? 0), 0)
      return u.status === 'valid' && retries === 0
    }).length

  const eventualValidUnitCount = ledgerSummary
    ? ledgerSummary.eventualValidUnitCount
    : validIds.length

  const firstAttemptReliability = plannedUnitCount > 0 ? firstAttemptValidUnitCount / plannedUnitCount : null
  const eventualReliability = plannedUnitCount > 0 ? eventualValidUnitCount / plannedUnitCount : null

  const plannedProbeCount = params.plannedProbeCount
    ?? ledgerSummary?.plannedProbeCount
    ?? (params.benchmark === 'stale' ? plannedUnitCount * 3 : probeCount)
  const firstAttemptValidProbeCount = ledgerSummary ? ledgerSummary.firstAttemptValidProbeCount : validProbeCount
  const eventualValidProbeCount = ledgerSummary ? ledgerSummary.eventualValidProbeCount : validProbeCount

  const reliability = {
    plannedUnitCount,
    attemptedUnitCount: attemptedIds.length,
    firstAttemptValidUnitCount,
    eventualValidUnitCount,
    firstAttemptReliability,
    eventualReliability,
    plannedProbeCount,
    attemptedProbeCount: ledgerSummary ? ledgerSummary.attemptedProbeCount : probeCount,
    firstAttemptValidProbeCount,
    eventualValidProbeCount,
    firstAttemptProbeReliability: plannedProbeCount > 0 ? firstAttemptValidProbeCount / plannedProbeCount : null,
    eventualProbeReliability: plannedProbeCount > 0 ? eventualValidProbeCount / plannedProbeCount : null,
    unitRetryCount: ledgerSummary ? ledgerSummary.unitRetryCount : 0,
    consolidateRetryCount: ledgerSummary ? ledgerSummary.consolidateRetryCount : consolidateRetriesFromReplays,
    probeRetryCount: ledgerSummary ? ledgerSummary.probeRetryCount : 0,
  }

  // Judge evaluation accounting & 4 separate eligibility flags
  const judgeObj = (params.judgeSummary && typeof params.judgeSummary === 'object')
    ? (params.judgeSummary as GenericJudgeSummaryShape)
    : null
  const judgeSkipped = Boolean(params.effectiveJudge?.skipped || judgeObj === null)
  const judgeCoverageOk = judgeObj === null
    ? false
    : (judgeObj.coverageOk !== undefined
      ? judgeObj.coverageOk
      : (judgeObj.preJudgeCoverageOk !== false && judgeObj.postJudgeCoverageOk === true))
  const judgeMissingCount = judgeObj?.missingIds?.length ?? 0
  const judgeDupCount = judgeObj?.duplicateIds?.length ?? 0
  const judgeUnexpectedCount = judgeObj?.unexpectedIds?.length ?? 0
  const judgeErrorCount = judgeObj?.judgeErrorCount ?? 0
  const judgedCount = judgeObj?.judgedCount ?? 0

  const replayAccountingComplete =
    plannedUnitCount > 0
    && missingReplayIds.length === 0
    && duplicateReplayIds.length === 0
    && unexpectedReplayIds.length === 0
    && (ledgerSummary ? ledgerSummary.accountingComplete : true)

  const judgeAccountingOk = judgeSkipped
    ? true
    : (judgeCoverageOk && judgeMissingCount === 0 && judgeDupCount === 0 && judgeUnexpectedCount === 0)

  const accountingComplete = replayAccountingComplete && judgeAccountingOk

  const executionSucceeded =
    replayAccountingComplete
    && validIds.length === plannedUnitCount
    && incompleteUnitCount === 0
    && invalidUnitCount === 0
    && invalidUnits.length === 0

  const expectedJudgableCount = params.benchmark === 'personamem-v2'
    ? validProbeCount
    : validIds.length

  const judgingSucceeded =
    !judgeSkipped
    && judgeAccountingOk
    && judgeErrorCount === 0
    && expectedJudgableCount > 0
    && judgedCount === expectedJudgableCount

  const optimizationEligible =
    fullPartition
    && accountingComplete
    && executionSucceeded
    && judgingSucceeded

  // Conditional quality (strictly on valid/judged denominator)
  const conditionalQuality = (() => {
    if (!judgeObj) {
      return {
        metric: params.benchmark === 'longmemeval-s' ? 'accuracy' : params.benchmark === 'personamem-v2' ? 'meanScore' : 'overall',
        score: null,
        judgedCount: 0,
        expectedCount: plannedUnitCount,
        validDenominator: expectedJudgableCount,
      }
    }
    if (params.benchmark === 'longmemeval-s') {
      return {
        metric: 'accuracy' as const,
        score: judgeObj.accuracy ?? null,
        judgedCount: judgeObj.judgedCount ?? 0,
        expectedCount: judgeObj.expectedCount ?? plannedUnitCount,
        validDenominator: validIds.length,
      }
    }
    if (params.benchmark === 'personamem-v2') {
      return {
        metric: 'meanScore' as const,
        score: judgeObj.meanScore ?? null,
        positiveStaticMean: judgeObj.positiveStaticMean ?? null,
        positiveUpdatedMean: judgeObj.positiveUpdatedMean ?? null,
        negativeAvoidanceComplianceMean: judgeObj.negativeAvoidanceComplianceMean ?? null,
        judgedCount: judgeObj.judgedCount ?? 0,
        expectedCount: judgeObj.expectedCount ?? plannedProbeCount,
        validDenominator: validProbeCount,
      }
    }
    return {
      metric: 'overall' as const,
      score: judgeObj.overall?.overall ?? null,
      sr: judgeObj.overall?.sr ?? null,
      pr: judgeObj.overall?.pr ?? null,
      ipa: judgeObj.overall?.ipa ?? null,
      judgedCount: judgeObj.judgedCount ?? 0,
      expectedCount: judgeObj.expectedCount ?? plannedUnitCount,
      validDenominator: validIds.length,
    }
  })()

  // Temporal transparency joined strictly by canonical ID (NEVER positional array index!)
  const wholeWeekAlignedAll = replayResults.every((u) => u.temporalMetadata.isWholeWeekAligned)
  const shiftedUnitCount = replayResults.filter((u) => u.temporalMetadata.offsetMs !== 0).length
  const temporalReasoningUnits = (params.longMemEvalGroundTruths ?? [])
    .filter((gt) => gt.questionType === 'temporal-reasoning')
    .map((gt) => ({ gt, replay: replayByCanonicalId.get(gt.questionId) }))
  const temporalReasoningDateShifted = temporalReasoningUnits.some(
    ({ replay }) => (replay?.temporalMetadata.offsetMs ?? 0) !== 0,
  )
  const semanticTimeZones = [...new Set(replayResults.map((u) => u.temporalMetadata.semanticTimeZone))]
  const anchorPolicies = [...new Set(replayResults.map((u) => u.temporalMetadata.anchorPolicy))]
  const timestampSyntheses = [...new Set(replayResults.map((u) => u.temporalMetadata.timestampSynthesis))]
  const totalNonMonotonicAdjustedCount = replayResults.reduce(
    (sum, u) => sum + (u.temporalMetadata.nonMonotonicAdjustedCount ?? u.importRecord.nonMonotonicAdjustedCount ?? 0),
    0,
  )

  // Authoritative recall_context summary across all probes
  const allRecallEvents: RecallContextObservation[] = allProbes.flatMap((p) => p.recallEvents ?? [])
  const recallSummary = summarizeRecallObservations(allRecallEvents)
  const totalRecallCalls = allRecallEvents.length > 0
    ? recallSummary.totalCalls
    : allProbes.reduce((sum, p) => sum + p.recallContextCalls, 0)

  // Resolved model / tier provenance across probes & units
  const resolvedModelCounts: Record<string, number> = { ...(ledgerSummary?.resolvedModelCounts ?? {}) }
  if (Object.keys(resolvedModelCounts).length === 0) {
    for (const p of allProbes) {
      if (p.resolvedModel || p.resolvedTier) {
        const key = `${p.resolvedModel ?? 'unknown'}@${p.resolvedTier ?? 'unknown'}`
        resolvedModelCounts[key] = (resolvedModelCounts[key] ?? 0) + 1
      }
    }
  }

  const totalWallClockMs = replayResults.reduce((sum, u) => sum + u.totalWallClockMs, 0)
  const totalTriage = replayResults.reduce((sum, u) => sum + u.consolidation.triageCalls, 0)
  const totalReviewerExtract = replayResults.reduce((sum, u) => sum + u.consolidation.reviewerExtractCalls, 0)
  const avgL1Bytes = unitCount > 0
    ? replayResults.reduce((sum, u) => sum + u.consolidation.l1Occupancy.totalUsedBytes, 0) / unitCount
    : 0

  return {
    benchmark: params.benchmark,
    partition: params.partition,
    runMode: fullPartition ? ('full_partition' as const) : ('smoke_subset' as const),
    fullPartition,
    consolidationMode: params.consolidationMode,
    dateShiftMode: params.dateShiftMode,
    dateProtocol: params.dateShiftMode,
    mode: params.mode,
    gitCommit: params.gitCommit ?? null,
    manifestSha256: params.manifestSha256 ?? null,
    concurrency,
    retryPolicy,
    plannedIds: derivedPlannedIds,
    canonicalToOpaqueIdMap,
    attemptedIds,
    validIds,
    judgedIds,
    effectiveJudge: params.effectiveJudge ?? null,
    accountingComplete,
    executionSucceeded,
    judgingSucceeded,
    optimizationEligible,
    accountingIssues: {
      missingReplayIds,
      duplicateReplayIds,
      unexpectedReplayIds,
      orphanedStartedIds: ledgerSummary?.orphanedStartedIds ?? [],
    },
    unitCount,
    validUnitCount,
    incompleteUnitCount,
    invalidUnitCount,
    consolidationCompletionRate,
    probeCount,
    validProbeCount,
    probeValidRate,
    firstAttemptReliability,
    eventualReliability,
    reliability,
    conditionalQuality,
    invalidUnits,
    baselineValidity: {
      valid: invalidUnits.length === 0 && missingReplayIds.length === 0,
      reason: invalidUnits.length === 0 && missingReplayIds.length === 0
        ? null
        : (missingReplayIds.length > 0
          ? 'missing_planned_units'
          : incompleteUnitCount > 0
            ? 'contains_incomplete_consolidation_units'
            : 'contains_invalid_probe_units'),
      validUnits: validUnitCount,
      totalUnits: plannedUnitCount,
    },
    temporal: {
      dateShiftMode: params.dateShiftMode,
      dateProtocol: params.dateShiftMode,
      semanticTimeZone: semanticTimeZones.length === 1 ? semanticTimeZones[0]! : (semanticTimeZones.join(',') || 'UTC'),
      anchorPolicies,
      timestampSyntheses,
      nonMonotonicAdjustedCount: totalNonMonotonicAdjustedCount,
      wholeWeekAlignedAll,
      shiftedUnitCount,
      temporalReasoningUnitCount: temporalReasoningUnits.length,
      temporalReasoningDateShifted,
      ...(temporalReasoningDateShifted && {
        note: 'temporal-reasoning units ran under whole_week_shifted mode (whole-week offset preserves day-of-week & relative intervals; compare against original_timestamps when evaluating absolute calendar dates in message text).',
      }),
    },
    resolvedModels: resolvedModelCounts,
    recallSummary,
    totalWallClockMs,
    totalRecallContextCalls: totalRecallCalls,
    avgL1UsedBytes: avgL1Bytes,
    hydrogenSkipRate: totalTriage > 0 ? Math.max(0, totalTriage - totalReviewerExtract) / totalTriage : null,
    judgeSummary: params.judgeSummary,
  }
}
