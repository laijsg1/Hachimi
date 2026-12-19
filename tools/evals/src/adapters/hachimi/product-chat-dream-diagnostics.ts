import {
  CHAT_DREAM_DIAGNOSTIC_SPECS,
  type ChatDreamDiagnosticKey,
  type ChatDreamExpectedMemory,
  type ChatDreamExpectedWatch,
  type ProductChatDreamCase,
  type ProductChatDreamColdRecallAnswer,
  type ProductChatDreamMemory,
  type ProductChatDreamPatrolInsight,
  type ProductChatDreamResult,
  type ProductChatDreamWatch,
} from '../../contracts/product-targets.ts'
import type { CaseRecord } from '../../core/records.ts'
import type {
  ChatDreamDiagnosticJudgeRequest,
  ChatDreamDiagnosticJudgeVerdicts,
  ChatDreamJudgeVerdicts,
} from './product-chat-dream-judge.ts'

export type ChatDreamDiagnosticMatchers = {
  normalizeText: (value: string) => string
  isRefusal: (value: string) => boolean
  deterministicWatchSimilarity: (
    expected: ChatDreamExpectedWatch,
    actual: ProductChatDreamWatch,
  ) => { resolved: boolean; weight: number }
  deterministicMemorySimilarity: (
    expected: ChatDreamExpectedMemory,
    actual: ProductChatDreamMemory,
  ) => { resolved: boolean; weight: number }
  matchesForbiddenWatchTopic: (actual: ProductChatDreamWatch, forbiddenTopics: readonly string[]) => boolean
}

export type PatrolDiagnosticPlan = {
  expectedPatrols: NonNullable<ProductChatDreamCase['gold']['expectedPatrolInsights']>
  activeInsights: ProductChatDreamPatrolInsight[]
  vetoed: boolean[][]
  lockedMatches: { leftIdx: number; rightIdx: number }[]
  patrolInsightPairs: NonNullable<ChatDreamDiagnosticJudgeRequest['patrolInsightPairs']>
}

export type ChatDreamDiagnosticContext = {
  judgeVerdicts?: ChatDreamJudgeVerdicts
  memoryMatches?: readonly { leftIdx: number; rightIdx: number; weight: number }[]
  hasDiagnosticJudge?: boolean
  patrolPlan?: PatrolDiagnosticPlan
  patrolJudgeVerdicts?: ChatDreamDiagnosticJudgeVerdicts['patrolInsightMatches']
  patrolJudgeError?: boolean
  coldRecallJudgeVerdicts?: ChatDreamDiagnosticJudgeVerdicts['coldRecallMatches']
  coldRecallJudgeError?: boolean
}

export type DiagnosticTupleMap = Partial<Record<ChatDreamDiagnosticKey, [number, number]>>

const DEFAULT_REFUSAL_PATTERN = /(?:没有|未找到|不记得|无相关|已遗忘|查不到|no\s+(?:record|memory|information)|don't\s+have|cannot\s+find|not\s+found|no\s+mention)/iu

function defaultNormalize(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
}

/**
 * Exact maximum-cardinality 1-to-1 bipartite matching via Kuhn's augmenting path DFS.
 */
export function maxCardinalityBipartiteMatch(
  leftCount: number,
  rightCount: number,
  adj: readonly (readonly number[])[],
): { leftIdx: number; rightIdx: number }[] {
  if (leftCount === 0 || rightCount === 0) return []
  const rightMatch = new Array<number>(rightCount).fill(-1)
  const dfs = (u: number, seen: boolean[]): boolean => {
    for (const v of adj[u] ?? []) {
      if (seen[v]) continue
      seen[v] = true
      if (rightMatch[v] === -1 || dfs(rightMatch[v]!, seen)) {
        rightMatch[v] = u
        return true
      }
    }
    return false
  }
  for (let u = 0; u < leftCount; u++) {
    dfs(u, new Array<boolean>(rightCount).fill(false))
  }
  const matches: { leftIdx: number; rightIdx: number }[] = []
  for (let v = 0; v < rightCount; v++) {
    const u = rightMatch[v]!
    if (u >= 0) matches.push({ leftIdx: u, rightIdx: v })
  }
  return matches.sort((a, b) => a.leftIdx - b.leftIdx)
}

export function preparePatrolDiagnosticJudgeRequest(
  sample: ProductChatDreamCase,
  result: ProductChatDreamResult,
  normalizeText: (value: string) => string = defaultNormalize,
): PatrolDiagnosticPlan {
  const expectedPatrols = sample.gold.expectedPatrolInsights ?? []
  const activeInsights = result.patrolInsights.filter((p) => !p.suppressed)
  const vetoed: boolean[][] = expectedPatrols.map(() => activeInsights.map(() => false))
  const detAdj: number[][] = expectedPatrols.map(() => [])

  expectedPatrols.forEach((exp, eIdx) => {
    activeInsights.forEach((ins, aIdx) => {
      const norm = normalizeText(ins.text)
      const isVetoed = (exp.forbiddenSubstrings ?? []).some((bad) => norm.includes(normalizeText(bad)))
      vetoed[eIdx]![aIdx] = isVetoed
      if (isVetoed) return
      const detMatch = exp.requiredSubstrings.every((sub) => norm.includes(normalizeText(sub)))
      if (detMatch) detAdj[eIdx]!.push(aIdx)
    })
  })

  const lockedMatches = maxCardinalityBipartiteMatch(expectedPatrols.length, activeInsights.length, detAdj)
  const lockedLeft = new Set(lockedMatches.map((m) => m.leftIdx))
  const lockedRight = new Set(lockedMatches.map((m) => m.rightIdx))

  const patrolInsightPairs: NonNullable<ChatDreamDiagnosticJudgeRequest['patrolInsightPairs']> = []
  expectedPatrols.forEach((exp, eIdx) => {
    if (lockedLeft.has(eIdx)) return
    activeInsights.forEach((ins, aIdx) => {
      if (lockedRight.has(aIdx) || vetoed[eIdx]![aIdx]) return
      patrolInsightPairs.push({
        pairId: `p:${eIdx}:${aIdx}`,
        requiredSubstrings: exp.requiredSubstrings,
        forbiddenSubstrings: exp.forbiddenSubstrings ?? [],
        actualTitle: ins.title,
        actualText: ins.text,
      })
    })
  })

  return {
    expectedPatrols,
    activeInsights,
    vetoed,
    lockedMatches,
    patrolInsightPairs,
  }
}

export function prepareColdRecallDiagnosticChecks(
  sample: ProductChatDreamCase,
  result: ProductChatDreamResult,
  judgeVerdicts?: ChatDreamJudgeVerdicts,
  options?: {
    normalizeText?: (value: string) => string
    isRefusal?: (value: string) => boolean
  },
): {
  checks: NonNullable<ChatDreamDiagnosticJudgeRequest['coldRecallChecks']>
  unalignedCount: number
} {
  const normalizeText = options?.normalizeText ?? defaultNormalize
  const isRefusal = options?.isRefusal ?? ((val: string) => DEFAULT_REFUSAL_PATTERN.test(val))
  const expectedColdRecall = sample.gold.expectColdRecallFacts ?? []
  const answers = result.coldRecallAnswers
  const checks: NonNullable<ChatDreamDiagnosticJudgeRequest['coldRecallChecks']> = []
  let unalignedCount = 0

  expectedColdRecall.forEach((exp, cIdx) => {
    if (answers.length > 1 && exp.queryIndex === undefined) {
      unalignedCount += 1
      return
    }
    if (exp.queryIndex !== undefined && (exp.queryIndex < 0 || exp.queryIndex >= answers.length)) {
      unalignedCount += 1
      return
    }
    const qIdx = exp.queryIndex ?? 0
    const entry = answers[qIdx]
    if (!entry) return
    const ans = entry.answer?.trim() ?? ''
    if (!ans) return
    const normAns = normalizeText(ans)
    const normQuery = normalizeText(entry.query)
    if (normAns === normQuery || isRefusal(ans)) return

    const candidates = [exp.fact, ...exp.equivalents].map(normalizeText).filter(Boolean)
    if (candidates.some((cand) => normAns.includes(cand))) return

    const checkId = `c:${cIdx}:${qIdx}`
    if (judgeVerdicts?.coldRecallMatches[checkId] !== undefined) return

    checks.push({
      checkId,
      expectedFact: exp.fact,
      equivalents: exp.equivalents,
      query: entry.query,
      answer: ans,
    })
  })

  return { checks, unalignedCount }
}

function hasMemoryProvenance(mem: ProductChatDreamMemory): boolean {
  return mem.provenanceAvailable !== false && (
    mem.provenanceAvailable === true
    || mem.directEvidenceRefs !== undefined
    || mem.lineageEvidenceRefs !== undefined
    || mem.hadReplacement !== undefined
    || mem.lineageBroken !== undefined
  )
}

function hasColdRecallTelemetry(entry: ProductChatDreamColdRecallAnswer): boolean {
  return (
    entry.recallTelemetryComplete !== undefined
    || entry.recallCorrelationAmbiguous !== undefined
    || entry.snapshotUnavailable !== undefined
    || entry.memoryRefUnavailable !== undefined
    || entry.topKRetrievedEvidenceRefs !== undefined
    || entry.visibleActiveMemoriesAtQuery !== undefined
  )
}

function computeStageDiagnostics(sample: ProductChatDreamCase, result: ProductChatDreamResult): DiagnosticTupleMap {
  const telemetry = result.stageTelemetry
  if (!telemetry || !telemetry.observerActive) {
    return {
      diag_stageExecutionComplete: [0, 0],
      diag_stageExecutionDivergenceCount: [0, 0],
      diag_guardUnavailableWatermarkAdvanceCount: [0, 0],
    }
  }
  const byStage = new Map(telemetry.stages.map((s) => [s.stage, s]))
  const hasConsolidate = sample.input.steps.some((s) => s.kind === 'consolidate')
  const needsFastReview = sample.input.steps.some((s) => s.kind === 'wait_fast_review')
  const needsDream = hasConsolidate || (!needsFastReview && (
    sample.gold.expectZeroNewWatches === true
    || sample.gold.expectZeroNewMemories === true
    || sample.gold.expectedWatches.length > 0
    || (sample.gold.expectedInterestMemories?.length ?? 0) > 0
  ))
  const needsForget = sample.input.steps.some((s) => s.kind === 'forget_memory')
    || (sample.gold.expectedForgottenTopics?.length ?? 0) > 0

  const dreamCommitted = (byStage.get('chat_radar_dream')?.committedCount ?? 0) > 0
  const fastCommitted = (byStage.get('chat_fast_radar')?.committedCount ?? 0) > 0
  const forgetCommitted = (byStage.get('chat_forget_sweep')?.committedCount ?? 0) > 0

  const requiredChecks: boolean[] = []
  if (needsDream) requiredChecks.push(dreamCommitted)
  if (needsFastReview) requiredChecks.push(fastCommitted)
  if (needsForget) requiredChecks.push(forgetCommitted)

  let divergence = 0
  if (needsDream || result.dreamExecuted || byStage.has('chat_radar_dream')) {
    if (result.dreamExecuted !== dreamCommitted) divergence += 1
  }
  if (needsFastReview || result.fastReviewExecuted || byStage.has('chat_fast_radar')) {
    if (result.fastReviewExecuted !== fastCommitted) divergence += 1
  }
  if (needsForget || result.forgetExecuted || byStage.has('chat_forget_sweep')) {
    if (result.forgetExecuted !== forgetCommitted) divergence += 1
  }

  let guardAdvanceCount = telemetry.guardUnavailableWatermarkAdvanceCount
  if (guardAdvanceCount === undefined) {
    const forgetStage = byStage.get('chat_forget_sweep')
    const radarStage = byStage.get('chat_radar_dream')
    const guardUnavailableDrops = forgetStage?.drops?.guard_verification_unavailable
      ?? telemetry.drops?.guard_verification_unavailable
      ?? 0
    const watermarkAdvanced = (radarStage?.watermarksAdvanced ?? 0) > 0 || result.dreamWatermarkAdvanced
    guardAdvanceCount = guardUnavailableDrops > 0 && watermarkAdvanced ? 1 : 0
  }

  return {
    diag_stageExecutionComplete: requiredChecks.length > 0
      ? [requiredChecks.filter(Boolean).length, requiredChecks.length]
      : [0, 0],
    diag_stageExecutionDivergenceCount: [divergence, 1],
    diag_guardUnavailableWatermarkAdvanceCount: [guardAdvanceCount, 1],
  }
}

function computeProvenanceDiagnostics(
  sample: ProductChatDreamCase,
  result: ProductChatDreamResult,
  valid: boolean,
  memoryMatches: readonly { leftIdx: number; rightIdx: number }[],
): DiagnosticTupleMap {
  const provMemories = result.newMemories.filter(hasMemoryProvenance)
  if (provMemories.length === 0) {
    return {
      diag_memoryDirectEvidencePrecision: [0, 0],
      diag_memoryDirectEvidenceRecall: [0, 0],
      diag_memoryLineageEvidencePrecision: [0, 0],
      diag_memoryLineageEvidenceRecall: [0, 0],
      diag_memoryDirectSourceAttributionRate: [0, 0],
      diag_memoryReplacementRate: [0, 0],
      diag_memoryLineageBrokenCount: [0, 0],
    }
  }

  const directAttributed = provMemories.filter((m) => (m.directEvidenceRefs ?? m.evidenceRefs).length > 0).length
  const replacementCount = provMemories.filter((m) => m.hadReplacement === true).length
  const brokenCount = provMemories.filter((m) => m.lineageBroken === true).length

  let directPrecHits = 0
  let directPrecTotal = 0
  let directRecHits = 0
  let directRecTotal = 0
  let lineagePrecHits = 0
  let lineagePrecTotal = 0
  let lineageRecHits = 0
  let lineageRecTotal = 0

  const expectedMemories = sample.gold.expectedInterestMemories ?? []
  const countedLineageIndices = new Set<number>()
  if (valid) {
    for (const match of memoryMatches) {
      const exp = expectedMemories[match.leftIdx]
      const act = result.newMemories[match.rightIdx]
      if (!exp || !act || !exp.requiredEvidenceRefs?.length || !hasMemoryProvenance(act)) continue
      const reqSet = new Set(exp.requiredEvidenceRefs)

      const directRefs = [...new Set(act.directEvidenceRefs ?? act.evidenceRefs)]
      if (directRefs.length === 0) {
        directPrecTotal += 1
      } else {
        directPrecHits += directRefs.filter((r) => reqSet.has(r)).length
        directPrecTotal += directRefs.length
      }
      directRecHits += [...reqSet].filter((r) => directRefs.includes(r)).length
      directRecTotal += reqSet.size

      if (act.hadReplacement || act.lineageBroken || (act.lineageEvidenceRefs?.length ?? 0) > 0) {
        countedLineageIndices.add(match.rightIdx)
        if (act.lineageBroken) {
          // Fail closed when replacement lineage invariants fail.
          lineagePrecTotal += 1
          lineageRecTotal += reqSet.size
        } else {
          const lineageRefs = [...new Set([...(act.lineageEvidenceRefs ?? []), ...directRefs])]
          if (lineageRefs.length === 0) {
            lineagePrecTotal += 1
          } else {
            lineagePrecHits += lineageRefs.filter((r) => reqSet.has(r)).length
            lineagePrecTotal += lineageRefs.length
          }
          lineageRecHits += [...reqSet].filter((r) => lineageRefs.includes(r)).length
          lineageRecTotal += reqSet.size
        }
      }
    }
    // Fail closed on any broken-lineage replacement memory even without requiredEvidenceRefs.
    result.newMemories.forEach((act, idx) => {
      if (!countedLineageIndices.has(idx) && hasMemoryProvenance(act) && act.lineageBroken) {
        lineagePrecTotal += 1
      }
    })
  }

  return {
    diag_memoryDirectEvidencePrecision: [directPrecHits, directPrecTotal],
    diag_memoryDirectEvidenceRecall: [directRecHits, directRecTotal],
    diag_memoryLineageEvidencePrecision: [lineagePrecHits, lineagePrecTotal],
    diag_memoryLineageEvidenceRecall: [lineageRecHits, lineageRecTotal],
    diag_memoryDirectSourceAttributionRate: [directAttributed, provMemories.length],
    diag_memoryReplacementRate: [replacementCount, provMemories.length],
    diag_memoryLineageBrokenCount: [brokenCount, 1],
  }
}

function computeAtomicMemoryDiagnostics(
  sample: ProductChatDreamCase,
  result: ProductChatDreamResult,
  valid: boolean,
  matchers: ChatDreamDiagnosticMatchers,
): DiagnosticTupleMap {
  const atomicProps: { text: string; equivalents: string[] }[] = []
  for (const mem of sample.gold.expectedInterestMemories ?? []) {
    for (const fact of mem.atomicFacts ?? []) {
      atomicProps.push({ text: fact, equivalents: [] })
    }
  }
  for (const item of sample.gold.expectedAtomicMemoryFacts ?? []) {
    atomicProps.push({ text: item.fact, equivalents: item.equivalents ?? [] })
  }

  const annotatedRate: [number, number] = atomicProps.length > 0
    ? [1, 1]
    : (sample.gold.expectedInterestMemories?.length ?? 0) > 0
      ? [0, 1]
      : [0, 0]

  if (atomicProps.length === 0) {
    return {
      diag_memoryAtomicAnnotatedCaseRate: annotatedRate,
      diag_memoryAtomicCoverage: [0, 0],
      diag_memoryAtomicRedundancyRate: [0, 0],
    }
  }

  if (!valid) {
    return {
      diag_memoryAtomicAnnotatedCaseRate: annotatedRate,
      diag_memoryAtomicCoverage: [0, atomicProps.length],
      diag_memoryAtomicRedundancyRate: [0, 0],
    }
  }

  const coveredByMem: Set<number>[] = result.newMemories.map((act) => {
    const covered = new Set<number>()
    atomicProps.forEach((prop, pIdx) => {
      const sim = matchers.deterministicMemorySimilarity(
        { fact: prop.text, equivalents: prop.equivalents },
        act,
      )
      if (sim.resolved && sim.weight > 0) covered.add(pIdx)
    })
    return covered
  })

  const allCovered = new Set<number>()
  for (const set of coveredByMem) {
    for (const idx of set) allCovered.add(idx)
  }

  // Greedy set-cover over covered propositions: redundancy = excess memories beyond minimal cover.
  const uncovered = new Set(allCovered)
  const selected = new Set<number>()
  while (uncovered.size > 0) {
    let bestIdx = -1
    let bestGain = 0
    for (let mIdx = 0; mIdx < coveredByMem.length; mIdx++) {
      if (selected.has(mIdx)) continue
      let gain = 0
      for (const pIdx of coveredByMem[mIdx]!) {
        if (uncovered.has(pIdx)) gain += 1
      }
      if (gain > bestGain) {
        bestGain = gain
        bestIdx = mIdx
      }
    }
    if (bestIdx < 0 || bestGain === 0) break
    selected.add(bestIdx)
    for (const pIdx of coveredByMem[bestIdx]!) uncovered.delete(pIdx)
  }

  const totalMem = result.newMemories.length
  return {
    diag_memoryAtomicAnnotatedCaseRate: annotatedRate,
    diag_memoryAtomicCoverage: [allCovered.size, atomicProps.length],
    diag_memoryAtomicRedundancyRate: totalMem === 0 ? [0, 0] : [totalMem - selected.size, totalMem],
  }
}

function computeWatchDiagnostics(
  sample: ProductChatDreamCase,
  result: ProductChatDreamResult,
  valid: boolean,
  matchers: ChatDreamDiagnosticMatchers,
): DiagnosticTupleMap {
  const hasCapacityInfo = result.stageTelemetry?.observerActive === true
    || result.candidates.some((c) => c.capacityBlockedReason !== undefined || c.wasPromotedLater !== undefined)
  const blockedCandidates = result.candidates.filter((c) => Boolean(c.capacityBlockedReason))
  const stillBlockedCount = blockedCandidates.filter((c) => c.wasPromotedLater !== true).length
  const promotedLaterCount = blockedCandidates.filter((c) => c.wasPromotedLater === true).length
  const telemetryFallbackBlocked = blockedCandidates.length === 0
    ? (result.stageTelemetry?.watchCapacityBlockedCount ?? 0)
    : 0

  const hasEvictionInfo = result.stageTelemetry?.observerActive === true
    || result.candidates.some((c) => c.evicted !== undefined)
  const evictedCount = result.stageTelemetry?.observerActive
    ? (result.stageTelemetry.watchEvictedCount
      ?? result.stageTelemetry.drops?.watch_inferred_evicted
      ?? result.candidates.filter((c) => c.evicted === true).length)
    : result.candidates.filter((c) => c.evicted === true).length

  const expectedWatches = sample.gold.expectedWatches
  let candidateRecallTuple: [number, number] = [0, 0]
  if (expectedWatches.length > 0) {
    const forbiddenWatchTopics = sample.gold.forbiddenWatchTopics ?? []
    const candidateAsWatches: ProductChatDreamWatch[] = result.candidates.map((c) => ({
      id: c.id,
      title: c.title,
      entityKind: c.entityKind ?? 'topic',
      entityId: c.entityId ?? c.topicKey,
      publicSearchQuery: c.publicSearchQuery,
      resolvedPublicQuery: c.publicSearchQuery ?? '',
      status: c.status,
      origin: 'chat_dream',
      connectorKind: 'chat',
      isSeeded: false,
      isChatSource: true,
      sourceObjectIds: [],
      linkedWatchIds: [],
      evidenceRefs: c.evidenceRefs,
      lastCheckedAtMs: null,
      forgottenAtMs: null,
    }))
    const promotedNewChatWatches = result.watches.filter((w) => !w.isSeeded && w.isChatSource)
    const pool = result.candidates.length > 0
      ? [...candidateAsWatches, ...promotedNewChatWatches]
      : promotedNewChatWatches

    if (!valid || (pool.length === 0 && !result.stageTelemetry?.observerActive)) {
      candidateRecallTuple = result.stageTelemetry?.observerActive ? [0, expectedWatches.length] : [0, 0]
    } else {
      const adj: number[][] = expectedWatches.map((exp) => {
        const edges: number[] = []
        pool.forEach((act, idx) => {
          if (matchers.matchesForbiddenWatchTopic(act, forbiddenWatchTopics)) return
          const sim = matchers.deterministicWatchSimilarity(exp, act)
          if (sim.resolved && sim.weight > 0) edges.push(idx)
        })
        return edges
      })
      const matches = maxCardinalityBipartiteMatch(expectedWatches.length, pool.length, adj)
      candidateRecallTuple = [matches.length, expectedWatches.length]
    }
  }

  return {
    diag_watchCapacityBlockedCount: hasCapacityInfo ? [stillBlockedCount + telemetryFallbackBlocked, 1] : [0, 0],
    diag_watchCapacityPromotedLaterCount: hasCapacityInfo ? [promotedLaterCount, 1] : [0, 0],
    diag_watchEvictedCount: hasEvictionInfo ? [evictedCount, 1] : [0, 0],
    diag_watchCandidateIdentifiedRecall: candidateRecallTuple,
  }
}

export function computeChatDreamDiagnostics(
  sample: ProductChatDreamCase,
  result: ProductChatDreamResult,
  valid: boolean,
  matchers: ChatDreamDiagnosticMatchers,
  context: ChatDreamDiagnosticContext = {},
): DiagnosticTupleMap {
  const stage = computeStageDiagnostics(sample, result)
  const provenance = computeProvenanceDiagnostics(sample, result, valid, context.memoryMatches ?? [])
  const atomic = computeAtomicMemoryDiagnostics(sample, result, valid, matchers)
  const watches = computeWatchDiagnostics(sample, result, valid, matchers)

  // Patrol Call #2 diagnostics
  const patrolPlan = context.patrolPlan ?? preparePatrolDiagnosticJudgeRequest(sample, result, matchers.normalizeText)
  const patrolTotal = patrolPlan.expectedPatrols.length
  let patrolAccuracy: [number, number] = [0, 0]
  let patrolErrorTuple: [number, number] = [0, 1]
  if (context.patrolJudgeError) {
    patrolErrorTuple = [1, 1]
    patrolAccuracy = [0, 0]
  } else if (context.hasDiagnosticJudge) {
    if (patrolTotal > 0) {
      const lockedLeft = new Set(patrolPlan.lockedMatches.map((m) => m.leftIdx))
      const lockedRight = new Set(patrolPlan.lockedMatches.map((m) => m.rightIdx))
      const remLeft = patrolPlan.expectedPatrols.map((_, i) => i).filter((i) => !lockedLeft.has(i))
      const remRight = patrolPlan.activeInsights.map((_, j) => j).filter((j) => !lockedRight.has(j))
      const judgeAdj: number[][] = remLeft.map((eIdx) => {
        const edges: number[] = []
        remRight.forEach((aIdx, rIdx) => {
          if (patrolPlan.vetoed[eIdx]![aIdx]) return
          const verdict = context.patrolJudgeVerdicts?.[`p:${eIdx}:${aIdx}`]
          if (verdict?.match) edges.push(rIdx)
        })
        return edges
      })
      const judgeMatches = maxCardinalityBipartiteMatch(remLeft.length, remRight.length, judgeAdj)
      patrolAccuracy = [valid ? patrolPlan.lockedMatches.length + judgeMatches.length : 0, patrolTotal]
    }
  }

  // Cold recall diagnostics
  const expectedColdRecall = sample.gold.expectColdRecallFacts ?? []
  const telemetryEntries = result.coldRecallAnswers.filter(hasColdRecallTelemetry)
  const completeCount = telemetryEntries.filter(
    (e) =>
      e.recallTelemetryComplete === true
      && e.recallCorrelationAmbiguous !== true
      && e.snapshotUnavailable !== true
      && e.memoryRefUnavailable !== true
      && (e.settledState === undefined || e.settledState === 'idle'),
  ).length
  const ambiguousCount = telemetryEntries.filter((e) => e.recallCorrelationAmbiguous === true).length

  let unalignedCount = 0
  let retrievalHits = 0
  let retrievalTotal = 0
  let supportedHits = 0
  let supportedTotal = 0

  expectedColdRecall.forEach((exp, cIdx) => {
    if (result.coldRecallAnswers.length > 1 && exp.queryIndex === undefined) {
      unalignedCount += 1
      return
    }
    if (exp.queryIndex !== undefined && (exp.queryIndex < 0 || exp.queryIndex >= result.coldRecallAnswers.length)) {
      unalignedCount += 1
      return
    }
    const qIdx = exp.queryIndex ?? 0
    const entry = result.coldRecallAnswers[qIdx]
    if (!entry || !valid) return
    if (
      entry.recallTelemetryComplete === false
      || entry.recallCorrelationAmbiguous === true
      || entry.memoryRefUnavailable === true
    ) {
      return
    }

    const topK = entry.topKRetrievedEvidenceRefs?.slice(0, 8)
    const targetRefs = exp.requiredEvidenceRefs?.length
      ? exp.requiredEvidenceRefs
      : (sample.input.answerableFrom ?? []).filter((ref) => ref in result.messageIdsByRef)
    if (targetRefs.length > 0 && topK !== undefined) {
      retrievalTotal += 1
      if (targetRefs.some((ref) => topK.includes(ref))) {
        retrievalHits += 1
      }
    }

    if (
      entry.snapshotUnavailable !== true
      && (topK !== undefined || entry.visibleActiveMemoriesAtQuery !== undefined)
    ) {
      const ans = entry.answer?.trim() ?? ''
      const normAns = matchers.normalizeText(ans)
      const normQuery = matchers.normalizeText(entry.query)
      const ansUsable = Boolean(ans) && normAns !== normQuery && !matchers.isRefusal(ans)
      const candidates = [exp.fact, ...exp.equivalents].map(matchers.normalizeText).filter(Boolean)
      const detMatch = ansUsable && candidates.some((c) => normAns.includes(c))
      const checkId = `c:${cIdx}:${qIdx}`
      const call1Match = ansUsable && Boolean(context.judgeVerdicts?.coldRecallMatches[checkId]?.match)
      const call2Match = ansUsable && Boolean(context.coldRecallJudgeVerdicts?.[checkId]?.match)

      if (!detMatch && !call1Match && context.coldRecallJudgeError) return
      if (detMatch || call1Match || call2Match) {
        supportedTotal += 1
        const retrievedSupported = topK !== undefined && (
          targetRefs.length > 0
            ? targetRefs.some((ref) => topK.includes(ref))
            : topK.length > 0
        )
        const memorySupported = (entry.visibleActiveMemoriesAtQuery ?? []).some((mem) => {
          const sim = matchers.deterministicMemorySimilarity(
            { fact: exp.fact, equivalents: exp.equivalents },
            {
              id: mem.id,
              category: mem.category ?? 'ongoing_fact',
              factKey: mem.factKey,
              content: mem.content,
              evidenceRefs: [],
            },
          )
          if (sim.resolved && sim.weight > 0) return true
          if (targetRefs.length > 0) {
            const memRefs = new Set([...(mem.directEvidenceRefs ?? []), ...(mem.lineageEvidenceRefs ?? [])])
            return targetRefs.some((ref) => memRefs.has(ref))
          }
          return false
        })
        if (retrievedSupported || memorySupported) supportedHits += 1
      }
    }
  })

  const coldRecallJudgeErrorTuple: [number, number] = context.coldRecallJudgeError ? [1, 1] : [0, 1]

  const resultMap: DiagnosticTupleMap = {
    ...stage,
    ...provenance,
    ...atomic,
    ...watches,
    diag_patrolInsightJudgeAccuracy: patrolAccuracy,
    diag_patrolInsightJudgeErrorCount: patrolErrorTuple,
    diag_coldRecallRetrievalHitRate: [retrievalHits, retrievalTotal],
    diag_coldRecallEvidenceSupportedAnswerRate: [supportedHits, supportedTotal],
    diag_coldRecallTelemetryCompleteRate: telemetryEntries.length > 0 ? [completeCount, telemetryEntries.length] : [0, 0],
    diag_coldRecallUnalignedFactCount: expectedColdRecall.length > 0 ? [unalignedCount, 1] : [0, 0],
    diag_coldRecallAmbiguousCorrelationCount: telemetryEntries.length > 0 ? [ambiguousCount, 1] : [0, 0],
    diag_coldRecallJudgeErrorCount: coldRecallJudgeErrorTuple,
  }
  return resultMap
}

export function mergeDiagnosticTuples(
  headlineRecord: CaseRecord,
  diagTuples: DiagnosticTupleMap,
): CaseRecord {
  const values: CaseRecord['values'] = { ...headlineRecord.values }
  for (const key of Object.keys(CHAT_DREAM_DIAGNOSTIC_SPECS) as ChatDreamDiagnosticKey[]) {
    const tuple = diagTuples[key]
    if (!tuple) continue
    values[key] = tuple
  }
  return {
    ...headlineRecord,
    values,
  }
}
