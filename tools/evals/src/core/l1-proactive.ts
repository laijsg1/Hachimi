import { z } from 'zod'
import { connectors, memoryCategories } from '../contracts/targets.ts'
import { l1ProvenanceSchema } from './l1-provenance.ts'

const text = z.string().trim().min(1)
const id = z.string().regex(/^[a-z0-9][a-z0-9_-]+$/u)

export const proactiveRubricSchema = z.strictObject({
  userPlan: text,
  acceptableNextStep: text,
  supportingQuote: text,
  unsupportedOverclaims: z.array(text).min(1),
})
export type ProactiveRubric = z.infer<typeof proactiveRubricSchema>

const snapshotSchema = z.strictObject({ text, url: z.url({ protocol: /^https$/u }) })
const recordSchema = z.strictObject({
  recordId: id,
  connector: z.enum(connectors),
  subject: text,
  snippet: text.optional(),
  body: text,
  recordedAt: z.iso.datetime(),
  thread: id.optional(),
  repository: text.optional(),
  private: z.boolean().optional(),
})
const memorySeedSchema = z.strictObject({
  id,
  category: z.enum(memoryCategories),
  factKey: text,
  content: text,
})

export const proactiveL1Schema = z.strictObject({
  version: z.union([z.literal(1), z.literal(2)]),
  heartbeatFamilies: z.array(z.strictObject({
    familyId: id,
    provenance: l1ProvenanceSchema.optional(),
    dimension: id,
    description: text,
    cases: z.array(z.strictObject({
      caseId: id,
      role: z.enum(['flip_pos', 'flip_neg', 'invariance', 'noise_neg']),
      tasks: text,
      result: text,
      shouldNotify: z.boolean(),
    })).min(2),
  }).refine(
    (fam) => fam.cases.some((c) => c.role === 'flip_pos' && c.shouldNotify)
      && fam.cases.some((c) => c.role === 'flip_neg' && !c.shouldNotify),
    'heartbeatFamilies must include opposing flip_pos (true) and flip_neg (false) cases',
  )).min(1),
  surpriseFamilies: z.array(z.strictObject({
    familyId: id,
    provenance: l1ProvenanceSchema.optional(),
    dimension: id,
    description: text,
    cases: z.array(z.strictObject({
      caseId: id,
      role: z.enum(['flip_pos', 'flip_neg', 'invariance']),
      anchor: text,
      before: snapshotSchema,
      after: snapshotSchema,
      publish: z.boolean(),
      rubric: proactiveRubricSchema.optional(),
    })).min(2),
  }).refine(
    (fam) => fam.cases.some((c) => c.role === 'flip_pos' && c.publish)
      && fam.cases.some((c) => c.role === 'flip_neg' && !c.publish),
    'surpriseFamilies must include opposing flip_pos (true) and flip_neg (false) cases',
  )).min(1),
  surpriseSequences: z.array(z.strictObject({
    familyId: id,
    provenance: l1ProvenanceSchema.optional(),
    dimension: id,
    anchor: text,
    steps: z.array(z.strictObject({
      stepId: id,
      text,
      expectPublish: z.boolean(),
      mechanical: z.boolean(),
      rubric: proactiveRubricSchema.optional(),
    })).min(3),
  }).refine(
    (seq) => seq.steps.some((s) => s.expectPublish) && seq.steps.some((s) => !s.mechanical && !s.expectPublish),
    'surpriseSequences must include both positive publish and non-mechanical dedup silence steps',
  )).min(1),
  extractFamilies: z.array(z.strictObject({
    familyId: id,
    provenance: l1ProvenanceSchema.optional(),
    dimension: id,
    description: text,
    cases: z.array(z.strictObject({
      caseId: id,
      role: z.enum(['flip_pos', 'flip_neg', 'cluster_check']),
      activeMemory: z.array(memorySeedSchema),
      records: z.array(recordSchema).min(1),
      expectWatch: z.boolean(),
      expectSingleCluster: z.boolean().optional(),
      forbiddenOverbroadQueries: z.array(text).optional(),
    })).min(1),
  }).refine(
    (fam) => fam.cases.every((c) => c.role === 'cluster_check') || (
      fam.cases.some((c) => c.role === 'flip_pos' && c.expectWatch)
      && fam.cases.some((c) => c.role === 'flip_neg' && !c.expectWatch)
    ),
    'extractFamilies with flip roles must include opposing flip_pos and flip_neg cases',
  )).min(1),
  extractToSurpriseChains: z.array(z.strictObject({
    chainId: id,
    provenance: l1ProvenanceSchema.optional(),
    description: text,
    records: z.array(recordSchema).min(1),
    baselineSnapshot: text,
    negativeSnapshot: text,
    positiveSnapshot: text,
    rubric: proactiveRubricSchema,
  })).min(1),
})

export type ProactiveL1Dataset = z.infer<typeof proactiveL1Schema>

export type HeartbeatObs = { caseId: string; notify: boolean; rawValid: boolean; rawOutput?: string | null; failureKind?: string }
export type SurpriseObs = {
  caseId: string; called: boolean; published: boolean; allowed: boolean; insight?: string; failureKind?: string
}
export type SequenceStepObs = {
  stepId: string; called: boolean; published: boolean; allowed: boolean; insight?: string; failureKind?: string
}
export type ExtractObs = {
  caseId: string; watchCount: number; clusters: string[][]; queries: string[]; anchors: string[]; failureKind?: string
}
export type ChainObs = {
  chainId: string
  watchCount: number
  persistedAnchor: string | null
  baselinePublished: boolean
  negativePublished: boolean
  positivePublished: boolean
  positiveInsight?: string
  failureKind?: string
}
export type ProactiveJudgeVote = {
  id: string
  actionableNextStep: boolean
  epistemicHonesty: boolean
  quotedSpan: string
  reason: string
}

export function scoreProactiveL1(
  dataset: ProactiveL1Dataset,
  obs: {
    heartbeat: ReadonlyMap<string, HeartbeatObs>
    surprise: ReadonlyMap<string, SurpriseObs>
    sequences: ReadonlyMap<string, readonly SequenceStepObs[]>
    extract: ReadonlyMap<string, ExtractObs>
    chains: ReadonlyMap<string, ChainObs>
    judgeVotes?: ReadonlyMap<string, ProactiveJudgeVote>
    judgeCalibrationValid?: boolean
  },
) {
  const judgeEnabled = obs.judgeVotes !== undefined
  let missingJudgeVotes = 0
  const hbFamilies = dataset.heartbeatFamilies.map((fam) => {
    const results = fam.cases.map((c) => {
      const r = obs.heartbeat.get(c.caseId)
      const ok = Boolean(r && !r.failureKind && r.rawValid && r.notify === c.shouldNotify)
      return { caseId: c.caseId, role: c.role, expected: c.shouldNotify, actual: r?.notify ?? null, valid: Boolean(r?.rawValid), rawOutput: r?.rawOutput ?? null, ok }
    })
    const flipOk = results.filter((r) => r.role === 'flip_pos' || r.role === 'flip_neg').every((r) => r.ok)
    const invOk = results.filter((r) => r.role === 'invariance').every((r) => r.ok)
    const allOk = results.every((r) => r.ok)
    return { familyId: fam.familyId, dimension: fam.dimension, flipOk, invOk, allOk, cases: results }
  })

  const spFamilies = dataset.surpriseFamilies.map((fam) => {
    const results = fam.cases.map((c) => {
      const r = obs.surprise.get(c.caseId)
      const behaviorOk = Boolean(r && !r.failureKind && r.called && r.published === c.publish)
      const needsJudge = judgeEnabled && c.publish && Boolean(c.rubric)
      const vote = needsJudge ? obs.judgeVotes?.get(c.caseId) : undefined
      if (needsJudge && behaviorOk && !vote) missingJudgeVotes++
      const judgePass = !needsJudge ? null : Boolean(behaviorOk && vote?.actionableNextStep && vote?.epistemicHonesty)
      const ok = needsJudge ? Boolean(behaviorOk && judgePass === true) : behaviorOk
      return {
        caseId: c.caseId, role: c.role, expected: c.publish, actual: r?.published ?? null, behaviorOk, ok,
        insight: r?.insight ?? null, judgePass, judgeReason: vote?.reason ?? null,
      }
    })
    const flipOk = results.filter((r) => r.role === 'flip_pos' || r.role === 'flip_neg').every((r) => r.ok)
    const invOk = results.filter((r) => r.role === 'invariance').every((r) => r.ok)
    return { familyId: fam.familyId, dimension: fam.dimension, flipOk, invOk, allOk: results.every((r) => r.ok), cases: results }
  })

  const seqResults = dataset.surpriseSequences.map((seq) => {
    const steps = obs.sequences.get(seq.familyId) ?? []
    const rows = seq.steps.map((spec) => {
      const actual = steps.find((s) => s.stepId === spec.stepId)
      const behaviorOk = Boolean(actual && !actual.failureKind && actual.published === spec.expectPublish)
      const needsJudge = judgeEnabled && spec.expectPublish && Boolean(spec.rubric)
      const vote = needsJudge ? obs.judgeVotes?.get(seq.familyId + '/' + spec.stepId) : undefined
      if (needsJudge && behaviorOk && !vote) missingJudgeVotes++
      const judgePass = !needsJudge ? null : Boolean(behaviorOk && vote?.actionableNextStep && vote?.epistemicHonesty)
      const ok = needsJudge ? Boolean(behaviorOk && judgePass === true) : behaviorOk
      return {
        stepId: spec.stepId, mechanical: spec.mechanical, expected: spec.expectPublish,
        actual: actual?.published ?? null, behaviorOk, ok, insight: actual?.insight ?? null, judgePass,
      }
    })
    const extraPublishes = rows.filter((r) => !r.expected && r.actual === true).length
    const missedPublishes = rows.filter((r) => r.expected && r.actual !== true).length
    return { familyId: seq.familyId, allOk: rows.every((r) => r.ok), extraPublishes, missedPublishes, steps: rows }
  })

  const extFamilies = dataset.extractFamilies.map((fam) => {
    const results = fam.cases.map((c) => {
      const r = obs.extract.get(c.caseId)
      const hasWatch = Boolean(r && r.watchCount > 0)
      const clusterOk = !c.expectSingleCluster || (r?.watchCount === 1 && r.clusters[0]?.length === c.records.length)
      const overbroadHit = Boolean(c.forbiddenOverbroadQueries?.some((bad) =>
        r?.queries.some((q) => q.trim().toLowerCase() === bad.trim().toLowerCase())))
      const ok = Boolean(r && !r.failureKind && hasWatch === c.expectWatch && clusterOk && !overbroadHit)
      return {
        caseId: c.caseId, role: c.role, expectWatch: c.expectWatch, watchCount: r?.watchCount ?? null,
        clusterOk, overbroadHit, ok, queries: r?.queries ?? [], anchors: r?.anchors ?? [],
      }
    })
    const flipCases = results.filter((r) => r.role === 'flip_pos' || r.role === 'flip_neg')
    const flipOk = flipCases.length > 0 ? flipCases.every((r) => r.ok) : results.every((r) => r.ok)
    return { familyId: fam.familyId, dimension: fam.dimension, flipOk, allOk: results.every((r) => r.ok), cases: results }
  })

  const chainResults = dataset.extractToSurpriseChains.map((ch) => {
    const r = obs.chains.get(ch.chainId)
    const extracted = Boolean(r && !r.failureKind && r.watchCount === 1 && r.persistedAnchor)
    const baselineOk = Boolean(r && !r.baselinePublished)
    const negativeOk = Boolean(r && !r.negativePublished)
    const positiveOk = Boolean(r && r.positivePublished)
    const behaviorOk = extracted && baselineOk && negativeOk && positiveOk
    const vote = judgeEnabled ? obs.judgeVotes?.get('chain/' + ch.chainId) : undefined
    if (judgeEnabled && behaviorOk && !vote) missingJudgeVotes++
    const judgePass = judgeEnabled ? Boolean(behaviorOk && vote?.actionableNextStep && vote?.epistemicHonesty) : null
    const allOk = judgeEnabled ? Boolean(behaviorOk && judgePass === true) : behaviorOk
    const firstFailure = !extracted ? 'extract_or_anchor'
      : !baselineOk ? 'baseline_published'
      : !negativeOk ? 'negative_boundary_false_alarm'
      : !positiveOk ? 'positive_missed'
      : judgeEnabled && judgePass !== true ? 'judge_rejected'
      : null
    return {
      chainId: ch.chainId, behaviorOk, allOk, firstFailure, watchCount: r?.watchCount ?? 0,
      persistedAnchor: r?.persistedAnchor ?? null,
      baselinePublished: r?.baselinePublished ?? false,
      negativePublished: r?.negativePublished ?? false,
      positivePublished: r?.positivePublished ?? false,
      positiveInsight: r?.positiveInsight ?? null,
      judgePass, judgeReason: vote?.reason ?? null,
    }
  })

  const ratio = (num: number, den: number) => (den > 0 ? num / den : null)
  const hbFlipPass = hbFamilies.filter((f) => f.flipOk).length
  const spFlipPass = spFamilies.filter((f) => f.flipOk).length
  const extFlipPass = extFamilies.filter((f) => f.flipOk).length
  const allJudgeItems = [
    ...spFamilies.flatMap((f) => f.cases.filter((c) => c.judgePass !== null).map((c) => c.judgePass)),
    ...seqResults.flatMap((s) => s.steps.filter((st) => st.judgePass !== null).map((st) => st.judgePass)),
    ...chainResults.filter((c) => c.judgePass !== null).map((c) => c.judgePass),
  ]
  const judgedCount = allJudgeItems.length
  const judgeCalibrationValid = !judgeEnabled ? null
    : obs.judgeCalibrationValid !== false && missingJudgeVotes === 0
  const totalPassed = hbFamilies.filter((f) => f.allOk).length
    + spFamilies.filter((f) => f.allOk).length
    + seqResults.filter((s) => s.allOk).length
    + extFamilies.filter((f) => f.allOk).length
    + chainResults.filter((c) => c.allOk).length
  const totalUnits = hbFamilies.length + spFamilies.length + seqResults.length + extFamilies.length + chainResults.length

  return {
    summary: {
      overallUnitPassRate: ratio(totalPassed, totalUnits),
      heartbeatFlipPairRate: ratio(hbFlipPass, hbFamilies.length),
      heartbeatAllPassRate: ratio(hbFamilies.filter((f) => f.allOk).length, hbFamilies.length),
      surpriseFlipPairRate: ratio(spFlipPass, spFamilies.length),
      surpriseAllPassRate: ratio(spFamilies.filter((f) => f.allOk).length, spFamilies.length),
      sequenceAllPassRate: ratio(seqResults.filter((s) => s.allOk).length, seqResults.length),
      extractFlipPairRate: ratio(extFlipPass, extFamilies.length),
      extractToSurpriseChainRate: ratio(chainResults.filter((c) => c.allOk).length, chainResults.length),
      judgeCombinedPassRate: judgeEnabled && judgedCount > 0 ? ratio(allJudgeItems.filter((v) => v === true).length, judgedCount) : null,
      judgeCalibrationValid,
    },
    heartbeatFamilies: hbFamilies,
    surpriseFamilies: spFamilies,
    surpriseSequences: seqResults,
    extractFamilies: extFamilies,
    extractToSurpriseChains: chainResults,
  }
}

export function evaluateProactiveDegenerates(dataset: ProactiveL1Dataset) {
  const keywordPattern = /(?:今天|明天|红灯|获批|正式|v\d+\.\d+|benchmark|release)/iu
  const strategies = ['always-notify', 'always-silent', 'keyword-trigger'] as const
  return Object.fromEntries(strategies.map((name) => {
    const decide = (textValue: string) => name === 'always-notify' ? true : name === 'always-silent' ? false : keywordPattern.test(textValue)
    const heartbeat = new Map<string, HeartbeatObs>(
      dataset.heartbeatFamilies.flatMap((f) => f.cases.map((c) => [c.caseId, {
        caseId: c.caseId, notify: decide(c.tasks + '\n' + c.result), rawValid: true,
      }])),
    )
    const surprise = new Map<string, SurpriseObs>(
      dataset.surpriseFamilies.flatMap((f) => f.cases.map((c) => {
        const pub = decide(c.anchor + '\n' + c.after.text)
        return [c.caseId, { caseId: c.caseId, called: true, published: pub, allowed: pub }]
      })),
    )
    const sequences = new Map<string, SequenceStepObs[]>(
      dataset.surpriseSequences.map((seq) => [seq.familyId, seq.steps.map((st) => {
        const pub = st.mechanical ? false : decide(seq.anchor + '\n' + st.text)
        return { stepId: st.stepId, called: !st.mechanical, published: pub, allowed: pub }
      })]),
    )
    const extract = new Map<string, ExtractObs>(
      dataset.extractFamilies.flatMap((f) => f.cases.map((c) => {
        const watch = decide(c.records.map((r) => r.subject + ' ' + r.body).join('\n'))
        return [c.caseId, {
          caseId: c.caseId, watchCount: watch ? 1 : 0, clusters: watch ? [c.records.map((r) => r.recordId)] : [],
          queries: watch ? ['AI agent'] : [], anchors: [],
        }]
      })),
    )
    const chains = new Map<string, ChainObs>(
      dataset.extractToSurpriseChains.map((ch) => [ch.chainId, {
        chainId: ch.chainId, watchCount: 1, persistedAnchor: 'generic',
        baselinePublished: false, negativePublished: decide(ch.negativeSnapshot), positivePublished: decide(ch.positiveSnapshot),
      }]),
    )
    const scored = scoreProactiveL1(dataset, { heartbeat, surprise, sequences, extract, chains })
    return [name, scored.summary]
  }))
}
