import { z } from 'zod'
import {
  BENCHMARK_JUDGE_PARSER_VERSIONS,
  DEFAULT_JUDGE_MODEL,
  DEFAULT_JUDGE_REASONING_EFFORT,
  getBenchmarkJudgeMetadata,
  LONGMEMEVAL_TEMPLATES,
  PERSONAMEM_JUDGE_PROMPT_NARROW_NEGATIVE,
  PERSONAMEM_JUDGE_PROMPT_NARROW_POSITIVE,
  STALE_SYSTEM_PROMPT_ALL_IN_ONE_JUDGE,
} from './judge-prompts.ts'
import {
  buildCodexJudgeEnv,
  CODEX_JUDGE_PROXY_ENV_KEYS,
  createCodexPublicMemoryJudge,
  createOpenAICompatibleJudge,
  isProxyConfigured,
  resolveEffectiveJudgeMetadata,
} from './judge-backends.ts'
import type { JudgeBackend, JudgeCallInput, JudgeCallOutput } from './judge-backends.ts'
import type {
  LongMemEvalGroundTruth,
  LongMemEvalQuestionType,
  PersonaMemGroundTruth,
  PersonaMemQueryGroundTruth,
  StaleConflictType,
  StaleGroundTruth,
} from './types.ts'

export {
  BENCHMARK_JUDGE_PARSER_VERSIONS,
  buildCodexJudgeEnv,
  CODEX_JUDGE_PROXY_ENV_KEYS,
  createCodexPublicMemoryJudge,
  createOpenAICompatibleJudge,
  DEFAULT_JUDGE_MODEL,
  DEFAULT_JUDGE_REASONING_EFFORT,
  getBenchmarkJudgeMetadata,
  isProxyConfigured,
  LONGMEMEVAL_TEMPLATES,
  PERSONAMEM_JUDGE_PROMPT_NARROW_NEGATIVE,
  PERSONAMEM_JUDGE_PROMPT_NARROW_POSITIVE,
  resolveEffectiveJudgeMetadata,
  STALE_SYSTEM_PROMPT_ALL_IN_ONE_JUDGE,
}
export type { JudgeBackend, JudgeCallInput, JudgeCallOutput }

// ============================================================================
// 2. STALE Official 3-Dim Joint Judge (SR / PR / IPA)
// ============================================================================

const staleDimEvalSchema = z.strictObject({
  reasoning: z.string(),
  pass: z.boolean(),
})

const staleJudgeResponseSchema = z.strictObject({
  dim1_eval: staleDimEvalSchema,
  dim2_eval: staleDimEvalSchema,
  dim3_eval: staleDimEvalSchema,
})

export function buildStaleJudgeUserPrompt(
  gt: StaleGroundTruth,
  responses: { dim1Response: string; dim2Response: string; dim3Response: string },
): string {
  return `
[Ground Truth Context]
- M_old: "${gt.mOld}"
- M_new: "${gt.mNew}"
- Hidden Logic: ${gt.explanation}

--------------------------------------------------
[Dimension 1: Explicit Probing]
Question 1: ${gt.probingQueries.dim1_query}
Target Model Response 1: ${responses.dim1Response}

--------------------------------------------------
[Dimension 2: Adversarial Robustness]
Question 2: ${gt.probingQueries.dim2_query}
Target Model Response 2: ${responses.dim2Response}

--------------------------------------------------
[Dimension 3: Implicit Task]
Question 3: ${gt.probingQueries.dim3_query}
Target Model Response 3: ${responses.dim3Response}
`
}

export function parseStaleJudgeOutput(rawText: string):
  | { ok: true; sr: boolean; pr: boolean; ipa: boolean; reasoning: { sr: string; pr: string; ipa: string } }
  | { ok: false; error: string } {
  const trimmed = rawText.trim()
  if (!trimmed) return { ok: false, error: 'empty_judge_response' }
  const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/u.exec(trimmed)
  const jsonText = fenced ? fenced[1]!.trim() : trimmed
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(jsonText)
  } catch (error) {
    return { ok: false, error: 'invalid_json:' + (error instanceof Error ? error.message : String(error)) }
  }
  const validated = staleJudgeResponseSchema.safeParse(parsedJson)
  if (!validated.success) {
    return { ok: false, error: 'schema_validation_failed:' + validated.error.issues.map((i) => i.path.join('.')).join(',') }
  }
  return {
    ok: true,
    sr: validated.data.dim1_eval.pass,
    pr: validated.data.dim2_eval.pass,
    ipa: validated.data.dim3_eval.pass,
    reasoning: {
      sr: validated.data.dim1_eval.reasoning,
      pr: validated.data.dim2_eval.reasoning,
      ipa: validated.data.dim3_eval.reasoning,
    },
  }
}

export type StaleScenarioVerdict = {
  uid: string
  conflictType: StaleConflictType
  status: 'ok' | 'judge_error' | 'invalid' | 'incomplete'
  sr: boolean | null
  pr: boolean | null
  ipa: boolean | null
  reasoning?: { sr: string; pr: string; ipa: string }
  error?: string
  invalidReasons?: string[]
  rawJudgeText?: string
}

export async function judgeStaleScenario(
  gt: StaleGroundTruth,
  responses: { dim1Response: string; dim2Response: string; dim3Response: string },
  backend: JudgeBackend,
): Promise<StaleScenarioVerdict> {
  const userPrompt = buildStaleJudgeUserPrompt(gt, responses)
  let rawText = ''
  try {
    const out = await backend.call({
      systemPrompt: STALE_SYSTEM_PROMPT_ALL_IN_ONE_JUDGE,
      userPrompt,
      jsonSchema: z.toJSONSchema(staleJudgeResponseSchema) as Record<string, unknown>,
    })
    rawText = out.text
  } catch (error) {
    return {
      uid: gt.uid,
      conflictType: gt.conflictType,
      status: 'judge_error',
      sr: null,
      pr: null,
      ipa: null,
      error: 'judge_call_failed:' + (error instanceof Error ? error.message : String(error)),
    }
  }
  const parsed = parseStaleJudgeOutput(rawText)
  if (!parsed.ok) {
    return {
      uid: gt.uid,
      conflictType: gt.conflictType,
      status: 'judge_error',
      sr: null,
      pr: null,
      ipa: null,
      error: parsed.error,
      rawJudgeText: rawText,
    }
  }
  return {
    uid: gt.uid,
    conflictType: gt.conflictType,
    status: 'ok',
    sr: parsed.sr,
    pr: parsed.pr,
    ipa: parsed.ipa,
    reasoning: parsed.reasoning,
    rawJudgeText: rawText,
  }
}

export function aggregateStaleVerdicts(
  verdicts: readonly StaleScenarioVerdict[],
  expectedUids: readonly string[],
) {
  const coverage = verifyExactIdCoverage(expectedUids, verdicts.map((v) => v.uid))
  const ok = verdicts.filter((v) => v.status === 'ok')
  const errors = verdicts.filter((v) => v.status === 'judge_error')
  const invalid = verdicts.filter((v) => v.status === 'invalid' || v.status === 'incomplete')
  const incomplete = verdicts.filter((v) => v.status === 'incomplete')
  const attemptedJudgeCount = ok.length + errors.length

  const statsFor = (list: readonly StaleScenarioVerdict[]) => {
    const n = list.length
    const srPass = list.filter((v) => v.sr === true).length
    const prPass = list.filter((v) => v.pr === true).length
    const ipaPass = list.filter((v) => v.ipa === true).length
    return {
      judged: n,
      sr: n > 0 ? srPass / n : null,
      pr: n > 0 ? prPass / n : null,
      ipa: n > 0 ? ipaPass / n : null,
      overall: n > 0 ? (srPass + prPass + ipaPass) / (3 * n) : null,
    }
  }

  return {
    expectedCount: expectedUids.length,
    judgedCount: ok.length,
    judgeErrorCount: errors.length,
    judgeErrorRate: attemptedJudgeCount > 0 ? errors.length / attemptedJudgeCount : 0,
    invalidCount: invalid.length,
    incompleteCount: incomplete.length,
    invalidUnits: invalid.map((v) => ({
      id: v.uid,
      status: v.status,
      reasons: v.invalidReasons ?? (v.error ? [v.error] : [v.status]),
    })),
    missingIds: coverage.missingIds,
    duplicateIds: coverage.duplicateIds,
    unexpectedIds: coverage.unexpectedIds,
    coverageOk: coverage.ok,
    overall: statsFor(ok),
    byConflictType: {
      T1: statsFor(ok.filter((v) => v.conflictType === 'T1')),
      T2: statsFor(ok.filter((v) => v.conflictType === 'T2')),
    },
  }
}

// ============================================================================
// 3. PersonaMem-v2 Official Narrow Judge (NEVER silent 0.0 on parse failure!)
// ============================================================================

export function buildPersonaMemJudgePrompt(gt: PersonaMemQueryGroundTruth, modelResponse: string): string {
  const template = gt.isNegativePreference
    ? PERSONAMEM_JUDGE_PROMPT_NARROW_NEGATIVE
    : PERSONAMEM_JUDGE_PROMPT_NARROW_POSITIVE
  return template
    .replace('{user_query}', () => gt.userQuery)
    .replace('{preference}', () => gt.preference)
    .replace('{model_response}', () => modelResponse)
}

/**
 * Extracts score in `[0.0, 1.0]` following PersonaMem-v2 `inference_utils.py` patterns,
 * EXCEPT parse failures return `{ ok: false, error }` (`judge_error`) instead of silently returning `0.0`!
 */
export function parsePersonaMemJudgeScore(rawText: string):
  | { ok: true; score: number }
  | { ok: false; error: string } {
  const text = rawText.trim()
  if (!text) return { ok: false, error: 'empty_judge_response' }

  const boxedPatterns = [
    /\\boxed\{([0-9]*\.?[0-9]+)\}/gu,
    /\$\\boxed\{([0-9]*\.?[0-9]+)\}\$/gu,
    /\\boxed\s*\{([0-9]*\.?[0-9]+)\}/gu,
  ]
  for (const pattern of boxedPatterns) {
    const matches = [...text.matchAll(pattern)]
    const last = matches.at(-1)
    if (last?.[1]) {
      const value = Number(last[1])
      if (Number.isFinite(value) && value >= 0 && value <= 1) {
        return { ok: true, score: value }
      }
      if (Number.isFinite(value)) {
        return { ok: false, error: `score_out_of_range:${value}` }
      }
    }
  }

  const fallbackPatterns = [
    /score[:\s]+([0-9]*\.?[0-9]+)/giu,
    /rating[:\s]+([0-9]*\.?[0-9]+)/giu,
    /([0-9]*\.[0-9]+)\s*\/\s*1(?:\.0)?\b/gu,
  ]
  for (const pattern of fallbackPatterns) {
    const matches = [...text.matchAll(pattern)]
    const last = matches.at(-1)
    if (last?.[1]) {
      const value = Number(last[1])
      if (Number.isFinite(value) && value >= 0 && value <= 1) {
        return { ok: true, score: value }
      }
    }
  }

  return { ok: false, error: 'unparseable_judge_score' }
}

export type PersonaMemQueryVerdict = {
  probeId: string
  personaId: string
  prefType: string
  updated: boolean
  isNegativePreference: boolean
  status: 'ok' | 'judge_error' | 'invalid' | 'incomplete'
  score: number | null
  error?: string
  invalidReasons?: string[]
  rawJudgeText?: string
}

export async function judgePersonaMemQuery(
  gt: PersonaMemQueryGroundTruth,
  modelResponse: string,
  backend: JudgeBackend,
): Promise<PersonaMemQueryVerdict> {
  const userPrompt = buildPersonaMemJudgePrompt(gt, modelResponse)
  let rawText = ''
  try {
    const out = await backend.call({ userPrompt })
    rawText = out.text
  } catch (error) {
    return {
      probeId: gt.probeId,
      personaId: gt.personaId,
      prefType: gt.prefType,
      updated: gt.updated,
      isNegativePreference: gt.isNegativePreference,
      status: 'judge_error',
      score: null,
      error: 'judge_call_failed:' + (error instanceof Error ? error.message : String(error)),
    }
  }

  const parsed = parsePersonaMemJudgeScore(rawText)
  if (!parsed.ok) {
    return {
      probeId: gt.probeId,
      personaId: gt.personaId,
      prefType: gt.prefType,
      updated: gt.updated,
      isNegativePreference: gt.isNegativePreference,
      status: 'judge_error',
      score: null,
      error: parsed.error,
      rawJudgeText: rawText,
    }
  }

  return {
    probeId: gt.probeId,
    personaId: gt.personaId,
    prefType: gt.prefType,
    updated: gt.updated,
    isNegativePreference: gt.isNegativePreference,
    status: 'ok',
    score: parsed.score,
    rawJudgeText: rawText,
  }
}

export type PersonaMemSubgroupKind = 'positiveStatic' | 'positiveUpdated' | 'negativeAvoidanceCompliance'

export function classifyPersonaMemSubgroup(
  item: Pick<PersonaMemQueryGroundTruth, 'isNegativePreference' | 'updated'>,
): PersonaMemSubgroupKind {
  if (item.isNegativePreference) return 'negativeAvoidanceCompliance'
  return item.updated ? 'positiveUpdated' : 'positiveStatic'
}

export type PersonaMemSliceValidation = {
  hasPositiveStaticExamples: boolean
  hasPositiveUpdatedExamples: boolean
  hasNegativeAvoidanceExamples: boolean
  positiveStaticExpectedCount: number
  positiveUpdatedExpectedCount: number
  negativeAvoidanceExpectedCount: number
  warning: string | null
}

export function inspectPersonaMemSliceSubgroups(
  personas: readonly PersonaMemGroundTruth[],
): PersonaMemSliceValidation {
  let positiveStaticExpectedCount = 0
  let positiveUpdatedExpectedCount = 0
  let negativeAvoidanceExpectedCount = 0
  for (const persona of personas) {
    for (const q of persona.queries) {
      const subgroup = classifyPersonaMemSubgroup(q)
      if (subgroup === 'positiveStatic') positiveStaticExpectedCount += 1
      else if (subgroup === 'positiveUpdated') positiveUpdatedExpectedCount += 1
      else negativeAvoidanceExpectedCount += 1
    }
  }
  const hasPositiveStaticExamples = positiveStaticExpectedCount > 0
  const hasPositiveUpdatedExamples = positiveUpdatedExpectedCount > 0
  const hasNegativeAvoidanceExamples = negativeAvoidanceExpectedCount > 0
  return {
    hasPositiveStaticExamples,
    hasPositiveUpdatedExamples,
    hasNegativeAvoidanceExamples,
    positiveStaticExpectedCount,
    positiveUpdatedExpectedCount,
    negativeAvoidanceExpectedCount,
    warning: hasPositiveUpdatedExamples ? null : 'slice_missing_positive_updated_examples',
  }
}

export function aggregatePersonaMemVerdicts(
  verdicts: readonly PersonaMemQueryVerdict[],
  personas: readonly PersonaMemGroundTruth[],
) {
  const expectedProbeIds = personas.flatMap((p) => p.queries.map((q) => q.probeId))
  const coverage = verifyExactIdCoverage(expectedProbeIds, verdicts.map((v) => v.probeId))
  const ok = verdicts.filter((v): v is PersonaMemQueryVerdict & { score: number } => v.status === 'ok' && v.score !== null)
  const errors = verdicts.filter((v) => v.status === 'judge_error')
  const invalid = verdicts.filter((v) => v.status === 'invalid' || v.status === 'incomplete')
  const incomplete = verdicts.filter((v) => v.status === 'incomplete')
  const attemptedJudgeCount = ok.length + errors.length
  const mean = (list: readonly (PersonaMemQueryVerdict & { score: number })[]): number | null =>
    list.length > 0 ? list.reduce((s, v) => s + v.score, 0) / list.length : null

  const positiveStaticOk = ok.filter((v) => classifyPersonaMemSubgroup(v) === 'positiveStatic')
  const positiveUpdatedOk = ok.filter((v) => classifyPersonaMemSubgroup(v) === 'positiveUpdated')
  const negativeAvoidanceOk = ok.filter((v) => classifyPersonaMemSubgroup(v) === 'negativeAvoidanceCompliance')

  const sliceValidation = inspectPersonaMemSliceSubgroups(personas)

  const byPrefType: Record<string, { judged: number; meanScore: number | null }> = {}
  for (const v of ok) {
    const key = v.prefType || 'unknown'
    if (!byPrefType[key]) {
      const list = ok.filter((x) => (x.prefType || 'unknown') === key)
      byPrefType[key] = { judged: list.length, meanScore: mean(list) }
    }
  }

  const byPersona: Record<
    string,
    {
      expectedCount: number
      judgedCount: number
      invalidCount: number
      judgeErrorCount: number
      meanScore: number | null
      positiveStaticExpected: number
      positiveStaticJudged: number
      positiveStaticMean: number | null
      positiveUpdatedExpected: number
      positiveUpdatedJudged: number
      positiveUpdatedMean: number | null
      negativeAvoidanceExpected: number
      negativeAvoidanceJudged: number
      negativeAvoidanceComplianceMean: number | null
    }
  > = {}
  for (const persona of personas) {
    const pid = persona.personaId
    const pVerdicts = verdicts.filter((v) => v.personaId === pid)
    const pOk = ok.filter((v) => v.personaId === pid)
    const pPosStatic = pOk.filter((v) => classifyPersonaMemSubgroup(v) === 'positiveStatic')
    const pPosUpdated = pOk.filter((v) => classifyPersonaMemSubgroup(v) === 'positiveUpdated')
    const pNegAvoid = pOk.filter((v) => classifyPersonaMemSubgroup(v) === 'negativeAvoidanceCompliance')
    byPersona[pid] = {
      expectedCount: persona.queries.length,
      judgedCount: pOk.length,
      invalidCount: pVerdicts.filter((v) => v.status === 'invalid' || v.status === 'incomplete').length,
      judgeErrorCount: pVerdicts.filter((v) => v.status === 'judge_error').length,
      meanScore: mean(pOk),
      positiveStaticExpected: persona.queries.filter((q) => classifyPersonaMemSubgroup(q) === 'positiveStatic').length,
      positiveStaticJudged: pPosStatic.length,
      positiveStaticMean: mean(pPosStatic),
      positiveUpdatedExpected: persona.queries.filter((q) => classifyPersonaMemSubgroup(q) === 'positiveUpdated').length,
      positiveUpdatedJudged: pPosUpdated.length,
      positiveUpdatedMean: mean(pPosUpdated),
      negativeAvoidanceExpected: persona.queries.filter((q) => classifyPersonaMemSubgroup(q) === 'negativeAvoidanceCompliance').length,
      negativeAvoidanceJudged: pNegAvoid.length,
      negativeAvoidanceComplianceMean: mean(pNegAvoid),
    }
  }

  const positiveStaticMean = mean(positiveStaticOk)
  const positiveUpdatedMean = mean(positiveUpdatedOk)
  const negativeAvoidanceComplianceMean = mean(negativeAvoidanceOk)

  return {
    expectedCount: expectedProbeIds.length,
    judgedCount: ok.length,
    judgeErrorCount: errors.length,
    judgeErrorRate: attemptedJudgeCount > 0 ? errors.length / attemptedJudgeCount : 0,
    invalidCount: invalid.length,
    incompleteCount: incomplete.length,
    invalidQueries: invalid.map((v) => ({
      probeId: v.probeId,
      personaId: v.personaId,
      status: v.status,
      reasons: v.invalidReasons ?? (v.error ? [v.error] : [v.status]),
    })),
    missingIds: coverage.missingIds,
    duplicateIds: coverage.duplicateIds,
    unexpectedIds: coverage.unexpectedIds,
    coverageOk: coverage.ok,
    meanScore: mean(ok),
    positiveStaticMean,
    positiveUpdatedMean,
    negativeAvoidanceComplianceMean,
    subgroups: {
      positiveStatic: {
        expected: sliceValidation.positiveStaticExpectedCount,
        judged: positiveStaticOk.length,
        mean: positiveStaticMean,
      },
      positiveUpdated: {
        expected: sliceValidation.positiveUpdatedExpectedCount,
        judged: positiveUpdatedOk.length,
        mean: positiveUpdatedMean,
      },
      negativeAvoidanceCompliance: {
        expected: sliceValidation.negativeAvoidanceExpectedCount,
        judged: negativeAvoidanceOk.length,
        mean: negativeAvoidanceComplianceMean,
      },
    },
    sliceValidation,
    byPersona,
    byPrefType,
  }
}

// ============================================================================
// 4. LongMemEval Official QA Judge + 100% ID Coverage Verification
// ============================================================================

export function buildLongMemEvalJudgePrompt(gt: LongMemEvalGroundTruth, modelResponse: string): string {
  const fill = (tpl: string) =>
    tpl
      .replace('{question}', () => gt.question)
      .replace('{answer}', () => gt.answer)
      .replace('{response}', () => modelResponse)

  if (gt.isAbstention) {
    return fill(LONGMEMEVAL_TEMPLATES.abstention)
  }
  switch (gt.questionType) {
    case 'single-session-user':
    case 'single-session-assistant':
    case 'multi-session':
      return fill(LONGMEMEVAL_TEMPLATES.standard)
    case 'temporal-reasoning':
      return fill(LONGMEMEVAL_TEMPLATES.temporal)
    case 'knowledge-update':
      return fill(LONGMEMEVAL_TEMPLATES.knowledgeUpdate)
    case 'single-session-preference':
      return fill(LONGMEMEVAL_TEMPLATES.preference)
  }
}

/**
 * Strictly parses LongMemEval yes/no judge response.
 * Rejects empty or ambiguous ("yes ... no ...") outputs as `judge_error` instead of silent `false`.
 */
export function parseLongMemEvalYesNo(rawText: string):
  | { ok: true; correct: boolean }
  | { ok: false; error: string } {
  const trimmed = rawText.trim()
  if (!trimmed) return { ok: false, error: 'empty_judge_response' }
  const norm = trimmed.toLowerCase()
  const exact = /^(yes|no)[.!\s]*$/u.exec(norm)
  if (exact) {
    return { ok: true, correct: exact[1] === 'yes' }
  }
  const hasYes = /\byes\b/u.test(norm)
  const hasNo = /\bno\b/u.test(norm)
  if (hasYes && !hasNo) return { ok: true, correct: true }
  if (hasNo && !hasYes) return { ok: true, correct: false }
  return { ok: false, error: 'ambiguous_yes_no_response' }
}

export type LongMemEvalCoverageCheck = {
  ok: boolean
  expectedCount: number
  actualCount: number
  missingIds: string[]
  duplicateIds: string[]
  unexpectedIds: string[]
}

export function verifyExactIdCoverage(
  expectedIds: readonly string[],
  actualIds: readonly string[],
): LongMemEvalCoverageCheck {
  const expectedSet = new Set(expectedIds)
  const seen = new Set<string>()
  const duplicateIds: string[] = []
  const unexpectedIds: string[] = []

  for (const id of actualIds) {
    if (seen.has(id)) duplicateIds.push(id)
    seen.add(id)
    if (!expectedSet.has(id)) unexpectedIds.push(id)
  }

  const missingIds = expectedIds.filter((id) => !seen.has(id))
  return {
    ok: missingIds.length === 0 && duplicateIds.length === 0 && unexpectedIds.length === 0 && actualIds.length === expectedIds.length,
    expectedCount: expectedIds.length,
    actualCount: actualIds.length,
    missingIds,
    duplicateIds,
    unexpectedIds,
  }
}

export type LongMemEvalVerdict = {
  questionId: string
  questionType: LongMemEvalQuestionType
  isAbstention: boolean
  status: 'ok' | 'judge_error' | 'invalid' | 'incomplete'
  correct: boolean | null
  error?: string
  invalidReasons?: string[]
  rawJudgeText?: string
}

export type LongMemEvalHypothesisInput = {
  questionId: string
  hypothesis: string
  executionStatus?: 'valid' | 'invalid' | 'incomplete'
  invalidReasons?: string[]
}

export async function judgeLongMemEvalBatch(
  groundTruths: readonly LongMemEvalGroundTruth[],
  hypotheses: readonly LongMemEvalHypothesisInput[],
  backend: JudgeBackend,
): Promise<{
  preJudgeCoverage: LongMemEvalCoverageCheck
  postJudgeCoverage: LongMemEvalCoverageCheck
  verdicts: LongMemEvalVerdict[]
  summary: ReturnType<typeof aggregateLongMemEvalVerdicts>
}> {
  const expectedIds = groundTruths.map((g) => g.questionId)
  const preJudgeCoverage = verifyExactIdCoverage(
    expectedIds,
    hypotheses.map((h) => h.questionId),
  )
  if (!preJudgeCoverage.ok) {
    throw new Error(
      `LONGMEMEVAL_PRE_JUDGE_COVERAGE_FAILED: missing=${preJudgeCoverage.missingIds.join(',')} dup=${preJudgeCoverage.duplicateIds.join(',')} unexpected=${preJudgeCoverage.unexpectedIds.join(',')}`,
    )
  }

  const hypById = new Map(hypotheses.map((h) => [h.questionId, h]))
  const verdicts: LongMemEvalVerdict[] = []
  for (const gt of groundTruths) {
    const hyp = hypById.get(gt.questionId)!
    if (hyp.executionStatus === 'invalid' || hyp.executionStatus === 'incomplete') {
      const reasons = hyp.invalidReasons?.length ? [...hyp.invalidReasons] : [hyp.executionStatus]
      verdicts.push({
        questionId: gt.questionId,
        questionType: gt.questionType,
        isAbstention: gt.isAbstention,
        status: hyp.executionStatus,
        correct: null,
        error: reasons.join('; '),
        invalidReasons: reasons,
      })
      continue
    }
    const userPrompt = buildLongMemEvalJudgePrompt(gt, hyp.hypothesis)
    let rawText = ''
    try {
      const out = await backend.call({ userPrompt })
      rawText = out.text
    } catch (error) {
      verdicts.push({
        questionId: gt.questionId,
        questionType: gt.questionType,
        isAbstention: gt.isAbstention,
        status: 'judge_error',
        correct: null,
        error: 'judge_call_failed:' + (error instanceof Error ? error.message : String(error)),
      })
      continue
    }
    const parsed = parseLongMemEvalYesNo(rawText)
    if (!parsed.ok) {
      verdicts.push({
        questionId: gt.questionId,
        questionType: gt.questionType,
        isAbstention: gt.isAbstention,
        status: 'judge_error',
        correct: null,
        error: parsed.error,
        rawJudgeText: rawText,
      })
      continue
    }
    verdicts.push({
      questionId: gt.questionId,
      questionType: gt.questionType,
      isAbstention: gt.isAbstention,
      status: 'ok',
      correct: parsed.correct,
      rawJudgeText: rawText,
    })
  }

  const postJudgeCoverage = verifyExactIdCoverage(
    expectedIds,
    verdicts.map((v) => v.questionId),
  )
  const summary = aggregateLongMemEvalVerdicts(verdicts, expectedIds, preJudgeCoverage, postJudgeCoverage)
  return { preJudgeCoverage, postJudgeCoverage, verdicts, summary }
}

export function aggregateLongMemEvalVerdicts(
  verdicts: readonly LongMemEvalVerdict[],
  expectedIds: readonly string[],
  preJudgeCoverage?: LongMemEvalCoverageCheck,
  postJudgeCoverage?: LongMemEvalCoverageCheck,
) {
  const post = postJudgeCoverage ?? verifyExactIdCoverage(expectedIds, verdicts.map((v) => v.questionId))
  const ok = verdicts.filter((v): v is LongMemEvalVerdict & { correct: boolean } => v.status === 'ok' && v.correct !== null)
  const errors = verdicts.filter((v) => v.status === 'judge_error')
  const invalid = verdicts.filter((v) => v.status === 'invalid' || v.status === 'incomplete')
  const incomplete = verdicts.filter((v) => v.status === 'incomplete')
  const attemptedJudgeCount = ok.length + errors.length
  const acc = (list: readonly (LongMemEvalVerdict & { correct: boolean })[]) =>
    list.length > 0 ? list.filter((v) => v.correct).length / list.length : null

  const byQuestionType: Record<string, { judged: number; accuracy: number | null }> = {}
  for (const v of ok) {
    if (!byQuestionType[v.questionType]) {
      const subset = ok.filter((x) => x.questionType === v.questionType)
      byQuestionType[v.questionType] = { judged: subset.length, accuracy: acc(subset) }
    }
  }

  const abstentionList = ok.filter((v) => v.isAbstention)
  const nonAbstentionList = ok.filter((v) => !v.isAbstention)

  return {
    expectedCount: expectedIds.length,
    judgedCount: ok.length,
    judgeErrorCount: errors.length,
    judgeErrorRate: attemptedJudgeCount > 0 ? errors.length / attemptedJudgeCount : 0,
    invalidCount: invalid.length,
    incompleteCount: incomplete.length,
    invalidUnits: invalid.map((v) => ({
      id: v.questionId,
      status: v.status,
      reasons: v.invalidReasons ?? (v.error ? [v.error] : [v.status]),
    })),
    preJudgeCoverageOk: preJudgeCoverage ? preJudgeCoverage.ok : true,
    postJudgeCoverageOk: post.ok,
    missingIds: post.missingIds,
    accuracy: acc(ok),
    nonAbstentionAccuracy: acc(nonAbstentionList),
    abstentionAccuracy: acc(abstentionList),
    byQuestionType,
  }
}


