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
  PersonaMemQueryVerdict,
  StaleScenarioVerdict,
} from './judges.ts'
import type {
  ConsolidationMode,
  DateShiftMode,
  LongMemEvalGroundTruth,
  PersonaMemGroundTruth,
  PublicMemoryBenchmark,
  PublicMemoryPartition,
  StaleGroundTruth,
  UnitReplayResult,
} from './types.ts'

/**
 * Grades replayed STALE units while strictly excluding incomplete consolidation or invalid probes
 * from judge calls and accuracy denominators.
 */
export async function judgeStaleReplays(
  units: readonly { groundTruth: StaleGroundTruth }[],
  replayResults: readonly UnitReplayResult[],
  backend: JudgeBackend,
) {
  const verdicts: StaleScenarioVerdict[] = []
  for (let i = 0; i < units.length; i++) {
    const gt = units[i]!.groundTruth
    const res = replayResults[i]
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
    const dim1Probe = res.probes.find((p) => p.probeId.endsWith(':dim1'))
    const dim2Probe = res.probes.find((p) => p.probeId.endsWith(':dim2'))
    const dim3Probe = res.probes.find((p) => p.probeId.endsWith(':dim3'))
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
 * Grades replayed PersonaMem-v2 units while strictly excluding incomplete consolidation units and
 * invalid probes (`timeout` / `blocked_on_user` / `error`) from judge calls and meanScore.
 */
export async function judgePersonaMemReplays(
  units: readonly { groundTruth: PersonaMemGroundTruth }[],
  replayResults: readonly UnitReplayResult[],
  backend: JudgeBackend,
) {
  const verdicts: PersonaMemQueryVerdict[] = []
  for (let i = 0; i < units.length; i++) {
    const gt = units[i]!.groundTruth
    const res = replayResults[i]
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
 * Grades replayed LongMemEval units while strictly excluding incomplete consolidation or invalid
 * probes from judge calls and accuracy denominators.
 */
export async function judgeLongMemEvalReplays(
  units: readonly { groundTruth: LongMemEvalGroundTruth }[],
  replayResults: readonly UnitReplayResult[],
  backend: JudgeBackend,
) {
  const gts = units.map((u) => u.groundTruth)
  const hypotheses: LongMemEvalHypothesisInput[] = units.map((unit, idx) => {
    const res = replayResults[idx]
    if (!res) {
      return {
        questionId: unit.groundTruth.questionId,
        hypothesis: '',
        executionStatus: 'invalid',
        invalidReasons: ['missing_replay_result'],
      }
    }
    if (!res.valid) {
      return {
        questionId: unit.groundTruth.questionId,
        hypothesis: res.probes[0]?.responseText ?? '',
        executionStatus: res.status === 'incomplete' ? 'incomplete' : 'invalid',
        invalidReasons: res.invalidReasons.length ? [...res.invalidReasons] : [res.status],
      }
    }
    const probe = res.probes[0]
    if (!probe || !probe.valid) {
      const reason = probe ? (probe.invalidReason ?? `probe_${probe.settledState}`) : 'probe_missing'
      return {
        questionId: unit.groundTruth.questionId,
        hypothesis: probe?.responseText ?? '',
        executionStatus: 'invalid',
        invalidReasons: [reason],
      }
    }
    return {
      questionId: unit.groundTruth.questionId,
      hypothesis: probe.responseText,
      executionStatus: 'valid',
    }
  })
  return judgeLongMemEvalBatch(gts, hypotheses, backend)
}

export type PublicMemoryInvalidUnitSummary = {
  unitId: string
  status: 'incomplete' | 'invalid'
  reasons: string[]
  consolidationCompleted: boolean
  stalledReason: string | null
  invalidProbes: Array<{
    probeId: string
    settledState: string
    reason: string | null
  }>
}

/**
 * Produces the complete run summary with explicit consolidation completion rate, probe valid rate,
 * invalid/incomplete unit disclosures, and temporal-reasoning date-shift transparency.
 */
export function summarizePublicMemoryRun(params: {
  benchmark: PublicMemoryBenchmark
  partition: PublicMemoryPartition
  consolidationMode: ConsolidationMode
  dateShiftMode: DateShiftMode
  mode: 'real-agy' | 'fake-agy'
  replayResults: readonly UnitReplayResult[]
  judgeSummary: unknown
  longMemEvalGroundTruths?: readonly LongMemEvalGroundTruth[]
}) {
  const { replayResults } = params
  const unitCount = replayResults.length
  const validUnitCount = replayResults.filter((u) => u.status === 'valid').length
  const incompleteUnitCount = replayResults.filter((u) => u.status === 'incomplete').length
  const invalidUnitCount = replayResults.filter((u) => u.status === 'invalid').length
  const consolidationCompletedCount = replayResults.filter((u) => u.consolidation.completed).length
  const consolidationCompletionRate = unitCount > 0 ? consolidationCompletedCount / unitCount : null

  const allProbes = replayResults.flatMap((u) => u.probes)
  const probeCount = allProbes.length
  const validProbeCount = allProbes.filter((p) => p.valid).length
  const probeValidRate = probeCount > 0 ? validProbeCount / probeCount : null

  const invalidUnits: PublicMemoryInvalidUnitSummary[] = replayResults
    .filter((u) => !u.valid)
    .map((u) => ({
      unitId: u.unitId,
      status: u.status === 'incomplete' ? 'incomplete' : 'invalid',
      reasons: u.invalidReasons.length ? [...u.invalidReasons] : [u.status],
      consolidationCompleted: u.consolidation.completed,
      stalledReason: u.consolidation.stalledReason,
      invalidProbes: u.probes
        .filter((p) => !p.valid)
        .map((p) => ({
          probeId: p.probeId,
          settledState: p.settledState,
          reason: p.invalidReason,
        })),
    }))

  const wholeWeekAlignedAll = replayResults.every((u) => u.temporalMetadata.isWholeWeekAligned)
  const shiftedUnitCount = replayResults.filter((u) => u.temporalMetadata.offsetMs !== 0).length
  const temporalReasoningUnits = (params.longMemEvalGroundTruths ?? [])
    .map((gt, idx) => ({ gt, replay: replayResults[idx] }))
    .filter(({ gt }) => gt.questionType === 'temporal-reasoning')
  const temporalReasoningDateShifted = temporalReasoningUnits.some(
    ({ replay }) => (replay?.temporalMetadata.offsetMs ?? 0) !== 0,
  )

  const totalRecallCalls = allProbes.reduce((sum, p) => sum + p.recallContextCalls, 0)
  const totalWallClockMs = replayResults.reduce((sum, u) => sum + u.totalWallClockMs, 0)
  const totalTriage = replayResults.reduce((sum, u) => sum + u.consolidation.triageCalls, 0)
  const totalReviewerExtract = replayResults.reduce((sum, u) => sum + u.consolidation.reviewerExtractCalls, 0)
  const avgL1Bytes = unitCount > 0
    ? replayResults.reduce((sum, u) => sum + u.consolidation.l1Occupancy.totalUsedBytes, 0) / unitCount
    : 0

  return {
    benchmark: params.benchmark,
    partition: params.partition,
    consolidationMode: params.consolidationMode,
    dateShiftMode: params.dateShiftMode,
    mode: params.mode,
    unitCount,
    validUnitCount,
    incompleteUnitCount,
    invalidUnitCount,
    consolidationCompletionRate,
    probeCount,
    validProbeCount,
    probeValidRate,
    invalidUnits,
    baselineValidity: {
      valid: invalidUnits.length === 0,
      reason: invalidUnits.length === 0
        ? null
        : (incompleteUnitCount > 0 ? 'contains_incomplete_consolidation_units' : 'contains_invalid_probe_units'),
      validUnits: validUnitCount,
      totalUnits: unitCount,
    },
    temporal: {
      dateShiftMode: params.dateShiftMode,
      wholeWeekAlignedAll,
      shiftedUnitCount,
      temporalReasoningUnitCount: temporalReasoningUnits.length,
      temporalReasoningDateShifted,
      ...(temporalReasoningDateShifted && {
        note: 'temporal-reasoning units ran under whole_week_shifted mode (whole-week offset preserves day-of-week & relative intervals; compare against original_timestamps when evaluating absolute calendar dates in message text).',
      }),
    },
    totalWallClockMs,
    totalRecallContextCalls: totalRecallCalls,
    avgL1UsedBytes: avgL1Bytes,
    hydrogenSkipRate: totalTriage > 0 ? Math.max(0, totalTriage - totalReviewerExtract) / totalTriage : null,
    judgeSummary: params.judgeSummary,
  }
}
