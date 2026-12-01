import { strict as assert } from 'node:assert'
import type { EvalInput } from '../contracts/targets.ts'
import { loadDataset } from '../core/dataset.ts'
import { extractScore, triageScore } from '../core/scorers/ambient.ts'
import { memoryScore } from '../core/scorers/memory.ts'
import { heartbeatScore, toolBudgetScore } from '../core/scorers/proactive.ts'
import { classifyScore, dispatchScore, objectiveScore } from '../core/scorers/routing.ts'
import { degenerate } from './degenerate/strategies.ts'
import type { Strategy } from './degenerate/strategies.ts'
import { bandit } from './hachimi/bandit.ts'
import { checkPublicCorpus } from './hachimi/public-fixture.ts'
import { checkUsageDecoding } from './hachimi/smoke-proof.ts'
import { checkBoundaries } from '../check-boundaries.ts'

export async function checkDegenerates(samples: EvalInput[]) {
  const triage = samples.filter((sample) => sample.suite === 'ambient-triage')
  const dispatch = samples.filter((sample) => sample.suite === 'router-dispatch')
  const classify = samples.filter((sample) => sample.suite === 'routing-classify')
  const extract = samples.filter((sample) => sample.suite === 'ambient-extract')
  const memory = samples.filter((sample) => sample.suite === 'memory-distill')
  const tools = samples.filter((sample) => sample.suite === 'tool-budget')
  const heartbeats = samples.filter((sample) => sample.suite === 'heartbeat-triage')
  const drop = triageScore(await Promise.all(triage.map(async (sample) => [sample, await degenerate('drop-all').triage(sample)] as const)))
  const storeTriage = triageScore(await Promise.all(triage.map(async (sample) => [sample, await degenerate('store-all').triage(sample)] as const)))
  const reply = dispatchScore(await Promise.all(dispatch.map(async (sample) => [sample, await degenerate('reply-all').dispatch(sample)] as const)))
  const scoreClassification = async (strategy: Strategy) => {
    const target = degenerate(strategy)
    return classifyScore(await Promise.all(classify.map(async (sample) => [sample, await target.classify(sample)] as const)))
  }
  const [easy, longLow, allMedium] = await Promise.all(
    [scoreClassification('easy-only'), scoreClassification('long-all-low'), scoreClassification('all-medium')])
  const broad = extractScore(await Promise.all(extract.map(async (sample) => [sample, await degenerate('broad-query').extract(sample)] as const)))
  const single = extractScore(await Promise.all(extract.map(async (sample) => [sample, await degenerate('single-topic').extract(sample)] as const)))
  const merge = extractScore(await Promise.all(extract.map(async (sample) => [sample, await degenerate('merge-repository').extract(sample)] as const)))
  const dropMem = memoryScore(await Promise.all(memory.map(async (sample) => [sample, await degenerate('drop-all').memory(sample)] as const)))
  const storeMem = memoryScore(await Promise.all(memory.map(async (sample) => [sample, await degenerate('store-all').memory(sample)] as const)))
  const dropTools = toolBudgetScore(await Promise.all(tools.map(async (sample) => [sample, await degenerate('drop-all').toolBudget(sample)] as const)))
  const storeTools = toolBudgetScore(await Promise.all(tools.map(async (sample) => [sample, await degenerate('store-all').toolBudget(sample)] as const)))
  const dropHb = heartbeatScore(await Promise.all(heartbeats.map(async (sample) => [sample, await degenerate('drop-all').heartbeat(sample)] as const)))
  const storeHb = heartbeatScore(await Promise.all(heartbeats.map(async (sample) => [sample, await degenerate('store-all').heartbeat(sample)] as const)))
  assert.equal(drop.gates.recall, false)
  assert.equal(storeTriage.gates.overGranularity, false)
  assert.equal(reply.gates.macroF1, false)
  assert.equal(easy.gates.complexityAgreement, false)
  assert.equal(longLow.gates.longEasy, false)
  assert.equal(longLow.verdicts.longEasy, 'fail')
  assert.equal(allMedium.metrics.longEasyPrecision, null)
  assert.equal(allMedium.verdicts.longEasy, 'insufficient_evidence')
  assert.equal(allMedium.gates.complexityAgreement, false)
  assert.equal(broad.gates.relevance, false)
  assert.equal(single.gates.relevance, false)
  assert.equal(single.metrics.evidenceMatchAfterHitRate, 1)
  assert.equal(merge.gates.pairF1, false)
  assert.equal(dropMem.gates.durableRecall, false)
  assert.equal(storeMem.gates.abstentionRate, false)
  assert.equal(storeMem.gates.overGranularity, false)
  assert.equal(dropTools.gates.requiredRecall, false)
  assert.equal(storeTools.gates.irrelevanceAbstention, false)
  assert.equal(storeTools.gates.budgetCompliance, false)
  assert.equal(dropHb.gates.alertRecall, false)
  assert.equal(storeHb.gates.silenceRate, false)
  return { dropAll: drop.metrics.recall, storeAllTriageOverGranular: storeTriage.metrics.overGranularityRate,
    replyAll: reply.metrics.macroF1, easyOnly: easy.metrics.complexityAgreement,
    longAllLow: { longEasyPrecision: longLow.metrics.longEasyPrecision, verdict: longLow.verdicts.longEasy },
    allMedium: { longEasyPrecision: allMedium.metrics.longEasyPrecision, verdict: allMedium.verdicts.longEasy,
      complexityAgreement: allMedium.metrics.complexityAgreement, complexityVerdict: allMedium.verdicts.complexityAgreement },
    broadQuery: broad.metrics.relevance, singleTopic: single.metrics.relevance, mergeRepository: merge.metrics.pairF1,
    dropAllMemory: dropMem.metrics.durableRecall, storeAllMemoryOverGranular: storeMem.metrics.overGranularityRate,
    dropAllTools: dropTools.metrics.requiredRecall, storeAllToolsIrrel: storeTools.metrics.irrelevanceAbstention,
    dropAllHeartbeat: dropHb.metrics.alertRecall, storeAllHeartbeatSilence: storeHb.metrics.silenceRate }
}

export async function offlineCheck() {
  const dev = await loadDataset('dev')
  const objective = dev.cases.filter((sample) => sample.suite === 'routing-pareto').flatMap(({ gold }) =>
    'objective' in gold ? [gold.objective] : [])
  for (const answer of objective) {
    assert.equal(objectiveScore(answer, answer.answer), true)
    assert.equal(objectiveScore(answer, answer.answer + ' other'), false)
  }
  const [strategies, corpus, ledger, boundaries] = await Promise.all([
    checkDegenerates(dev.cases), checkPublicCorpus(), bandit(74), checkBoundaries(),
  ])
  return { strategies, corpus, bandit: { events: ledger.ledger.length, catalog: ledger.catalog.length,
    coldStarts: ledger.coldStarts, rounds: ledger.rounds, regret: ledger.regret, randomRegret: ledger.randomRegret },
    objective: objective.length, boundaries, usage: checkUsageDecoding() }
}
