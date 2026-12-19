import { strict as assert } from 'node:assert'
import type { EvalInput, ExtractCase, ToolBudgetCase, TriageCase } from '../contracts/targets.ts'
import type { CheckedDatasets } from '../core/dataset.ts'
import { ambientAlertsScore, extractScore, triageScore } from '../core/scorers/ambient.ts'
import { memoryScore } from '../core/scorers/memory.ts'
import { heartbeatScore, toolBudgetScore } from '../core/scorers/proactive.ts'
import { classifyReferenceScorer, classifyScore, dispatchScore, objectiveScore } from '../core/scorers/routing.ts'
import { degenerate, evaluateKeywordOracle, evaluateLengthOracle } from './degenerate/strategies.ts'
import type { Strategy } from './degenerate/strategies.ts'
import { ambientWindowViolations } from './hachimi/ambient-adapter.ts'
import { bandit } from './hachimi/bandit.ts'
import { checkPublicCorpus } from './hachimi/public-fixture.ts'
import { checkUsageDecoding } from './hachimi/smoke-proof.ts'
import { measureToolBudgetCase } from './hachimi/tool-budget-adapter.ts'
import { checkBoundaries } from '../check-boundaries.ts'

export async function checkDegenerates(samples: EvalInput[]) {
  const triage = samples.filter((sample) => sample.suite === 'ambient-triage')
  const dispatch = samples.filter((sample) => sample.suite === 'router-dispatch')
  const classify = samples.filter((sample) => sample.suite === 'routing-classify')
  const extract = samples.filter((sample) => sample.suite === 'ambient-extract')
  const memory = samples.filter((sample) => sample.suite === 'memory-distill')
  const tools = samples.filter((sample) => sample.suite === 'tool-budget')
  const heartbeats = samples.filter((sample) => sample.suite === 'heartbeat-triage')
  const alerts = samples.filter((sample) => sample.suite === 'ambient-alerts')
  const drop = triageScore(await Promise.all(triage.map(async (sample) => [sample, await degenerate('drop-all').triage(sample)] as const)))
  const storeTriage = triageScore(await Promise.all(triage.map(async (sample) => [sample, await degenerate('store-all').triage(sample)] as const)))
  const reply = dispatchScore(await Promise.all(dispatch.map(async (sample) => [sample, await degenerate('reply-all').dispatch(sample)] as const)))
  const scoreClassification = async (strategy: Strategy) => {
    const target = degenerate(strategy)
    return classifyScore(await Promise.all(classify.map(async (sample) => [sample, await target.classify(sample)] as const)), classifyReferenceScorer)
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
  const dropAlerts = ambientAlertsScore(await Promise.all(alerts.map(async (sample) => [sample, await degenerate('drop-all').ambientAlerts(sample)] as const)))
  const storeAlerts = ambientAlertsScore(await Promise.all(alerts.map(async (sample) => [sample, await degenerate('store-all').ambientAlerts(sample)] as const)))
  assert.equal(drop.gates.recall, false)
  assert.equal(storeTriage.gates.overGranularity, false)
  if (dispatch.some(({ gold }) => gold.allowed.length === 1 && gold.allowed[0] !== 'reply')) {
    assert.equal(reply.gates.macroF1, false)
  }
  if (classify.length > 0) {
    assert.equal(easy.gates.highRecall, false)
    assert.equal(easy.gates.underGraded, false)
    assert.equal(longLow.gates.underGraded, false)
    assert.equal(longLow.verdicts.underGraded, 'fail')
    assert.equal(allMedium.metrics.highRecall, 0)
    assert.equal(allMedium.gates.highRecall, false)
    assert.equal(allMedium.verdicts.highRecall, 'fail')
  }
  assert.equal(allMedium.metrics.longEasyPrecision, null)
  assert.ok(broad.metrics.relevance !== null && broad.metrics.relevance! < 0.85)
  if (extract.some(({ gold }) => gold.topics.length > 1)) assert.ok(single.metrics.relevance !== null && single.metrics.relevance! < 0.85)
  assert.equal(single.metrics.evidenceMatchAfterHitRate, 1)
  assert.equal(merge.gates.pairF1, false)
  assert.equal(dropMem.gates.durableRecall, false)
  assert.equal(storeMem.gates.abstentionRate, false)
  assert.equal(storeMem.metrics.overGranularityRate, memory.some(({ gold }) => gold.tooGranular) ? 1 : null)
  assert.equal(dropTools.gates.finalRecall, false)
  const hasIrrelevance = tools.some(({ gold, input }) => gold.expectEmpty && input.scenario !== 'under_budget')
  assert.equal(storeTools.metrics.irrelevanceAbstention, hasIrrelevance ? 0 : null)
  assert.equal(storeTools.gates.budgetCompliance, false)
  const hasScoredAlert = heartbeats.some(({ gold }) => gold.shouldNotify && !gold.observationOnly)
  assert.equal(dropHb.gates.alertRecall, hasScoredAlert ? false : null)
  assert.equal(storeHb.gates.silenceRate, false)
  if (alerts.length > 0) {
    const hasMustAlert = alerts.some(({ gold }) => gold.mustAlertIds.length > 0)
    assert.equal(dropAlerts.gates.alertRecall, hasMustAlert ? false : null)
    assert.equal(storeAlerts.gates.silenceRate, false)
  }
  return { dropAll: drop.metrics.recall, storeAllTriageOverGranular: storeTriage.metrics.overGranularityRate,
    replyAll: reply.metrics.macroF1, easyOnly: easy.metrics.highRecall,
    longAllLow: { underGraded: longLow.metrics.underGraded, longEasyPrecision: longLow.metrics.longEasyPrecision, verdict: longLow.verdicts.underGraded },
    allMedium: { longEasyPrecision: allMedium.metrics.longEasyPrecision, highRecall: allMedium.metrics.highRecall, verdict: allMedium.verdicts.highRecall },
    broadQuery: broad.metrics.relevance, singleTopic: single.metrics.relevance, mergeRepository: merge.metrics.pairF1,
    dropAllMemory: dropMem.metrics.durableRecall, storeAllMemoryOverGranular: storeMem.metrics.overGranularityRate,
    dropAllTools: dropTools.metrics.requiredRecall, storeAllToolsIrrel: storeTools.metrics.irrelevanceAbstention,
    dropAllHeartbeat: dropHb.metrics.alertRecall, storeAllHeartbeatSilence: storeHb.metrics.silenceRate,
    dropAllAlerts: dropAlerts.metrics.alertRecall, storeAllAlertsSilence: storeAlerts.metrics.silenceRate }
}

export function checkToolBudget(sample: ToolBudgetCase) {
  const { bytes, limit } = measureToolBudgetCase(sample)
  const underBudget = sample.input.scenario === 'under_budget'
  assert.ok(underBudget ? bytes <= limit : bytes > limit,
    'DATASET_INVALID: ' + sample.caseId + ' (' + sample.input.scenario + ') catalog is ' + bytes +
    ' bytes, expected ' + (underBudget ? '<= ' : '> ') + limit)
}

export function checkAmbientWindow(sample: TriageCase | ExtractCase) {
  const violations = ambientWindowViolations(sample)
  const first = violations[0]
  assert.ok(!first, 'DATASET_INVALID: ' + sample.caseId + ' record ' + first?.recordId + ' recordedAt=' +
    first?.recordedAt + ' outside adapter window [' + first?.after + ', ' + first?.until + ')')
}

export const clarifyHintPattern = /(?:(?:先|请|得|前)[^，。！？\n]{0,6}(?:问我|问清楚|向我确认|找我定|拍板)|问我(?:选|用|要|是|的|哪)|问我[^，。！？\n]{0,12}再|让我选|请我拍板|\b(?:ask\s+(?:me|which|before|first)|let\s+me\s+pick|check\s+with\s+me)\b)/iu

function shortcuts(cases: EvalInput[]) {
  const classify = cases.filter((sample) => sample.suite === 'routing-classify')
  const clarifyPromptHints = cases.filter((sample) => sample.suite === 'router-dispatch' &&
    sample.gold.allowed.includes('clarify') && !sample.gold.allowed.includes('dispatch') && clarifyHintPattern.test(sample.input.text)).length
  return { lengthOracle: evaluateLengthOracle(classify), keywordOracle: evaluateKeywordOracle(classify), clarifyPromptHints }
}

export async function offlineCheck(datasets: CheckedDatasets) {
  const { dev, holdout, redline } = datasets
  const activeSplits = (holdout
    ? [['dev', dev], ['holdout', holdout], ['redline', redline]]
    : [['dev', dev], ['redline', redline]]) as ReadonlyArray<readonly [string, typeof dev]>
  const toolBudgets = Object.fromEntries(activeSplits.map(([split, { cases }]) => {
    const tools = cases.filter((sample) => sample.suite === 'tool-budget')
    tools.forEach(checkToolBudget)
    return [split, tools.length]
  }))
  const ambientWindows = Object.fromEntries(activeSplits.map(([split, { cases }]) => {
    const ambient = cases.filter((sample): sample is TriageCase | ExtractCase =>
      sample.suite === 'ambient-triage' || sample.suite === 'ambient-extract')
    ambient.forEach(checkAmbientWindow)
    return [split, ambient.length]
  }))
  const objective = dev.cases.filter((sample) => sample.suite === 'routing-pareto').flatMap(({ gold }) =>
    'objective' in gold ? [gold.objective] : [])
  for (const answer of objective) {
    assert.equal(objectiveScore(answer, answer.answer), true)
    assert.equal(objectiveScore(answer, answer.answer + ' other'), false)
  }
  const [strategies, corpus, ledger, boundaries] = await Promise.all([
    checkDegenerates(dev.cases), checkPublicCorpus(), bandit(74), checkBoundaries(),
  ])
  const devChecks = shortcuts(dev.cases)
  assert.equal(devChecks.lengthOracle.passes, false, 'dev length-oracle must fail routing gates')
  assert.equal(devChecks.clarifyPromptHints, 0, 'dev pure-clarify cases must not leak prompt hints')
  const holdoutChecks = holdout ? shortcuts(holdout.cases) : null
  if (holdoutChecks) {
    assert.equal(holdoutChecks.lengthOracle.passes, false, 'holdout length-oracle must fail routing gates')
    assert.equal(holdoutChecks.clarifyPromptHints, 0, 'holdout pure-clarify cases must not leak prompt hints')
  }
  return {
    holdoutSkipped: datasets.holdoutSkipped,
    strategies, corpus, toolBudgets, ambientWindows,
    lengthOracle: { dev: devChecks.lengthOracle, holdout: holdoutChecks?.lengthOracle ?? null },
    keywordOracle: { dev: devChecks.keywordOracle, holdout: holdoutChecks?.keywordOracle ?? null },
    clarifyPromptHints: { dev: devChecks.clarifyPromptHints, holdout: holdoutChecks?.clarifyPromptHints ?? null },
    bandit: { events: ledger.ledger.length, catalog: ledger.catalog.length,
      coldStarts: ledger.coldStarts, rounds: ledger.rounds, regret: ledger.regret, randomRegret: ledger.randomRegret },
    objective: objective.length, boundaries, usage: checkUsageDecoding(),
  }
}
