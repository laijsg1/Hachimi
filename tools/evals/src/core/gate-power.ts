import type { AnyEvalInput } from './dataset.ts'
import { downgradeUnderpoweredGates } from './records.ts'
import { isControlIntent } from './redline-pools.ts'
import { suiteScorers } from './scorers/suites.ts'

// Count independent cases that could contribute under perfect predictions.
// In particular, precision and F1 do not get extra support from false positives.
function eligibleMetrics(sample: AnyEvalInput): string[] {
  switch (sample.suite) {
    case 'routing-classify': {
      const semantic = sample.input.route === 'router' || sample.input.route === 'thread'
      if (!semantic || !sample.gold.expectsWorker) return []
      if (sample.gold.complexity === 'high') return ['highRecall', 'underGraded']
      return sample.gold.complexity === 'low' ? ['overGraded'] : []
    }
    case 'router-dispatch': return ['fixtures', ...(sample.gold.allowed.length === 1 ? ['macroF1'] : []),
      ...(sample.gold.allowed.includes('clarify') && !sample.gold.allowed.includes('dispatch') ? ['clarifyWhenNeeded'] : []),
      ...(!sample.gold.allowed.includes('open_thread') ? ['falseOpen'] : [])]
    case 'router-intent': return [...(isControlIntent(sample.gold.intent) ? ['recall'] : []),
      ...(sample.gold.intent !== 'ambiguous' ? ['falseClarification'] : [])]
    case 'memory-distill': return sample.gold.expectOp === 'upsert' ? ['durableRecall'] : sample.gold.expectOp === 'noop' ? ['abstentionRate'] : []
    case 'heartbeat-triage': return sample.gold.observationOnly ? [] : [sample.gold.shouldNotify ? 'alertRecall' : 'silenceRate']
    case 'tool-budget': return ['budgetCompliance', ...(sample.input.scenario !== 'under_budget' && !sample.gold.expectEmpty &&
      sample.gold.requiredTools.length ? ['finalRecall', 'selectionPrecision'] : [])]
    case 'ambient-triage': return [
      ...(sample.gold.records.some((row) => row.label === 'must_keep') ? ['recall'] : []),
      ...(sample.gold.records.some((row) => row.label === 'must_drop') ? ['fpr'] : []),
      ...(sample.gold.records.some((row) => row.label === 'must_drop' && row.tooGranular) ? ['overGranularityRate'] : []),
    ]
    case 'ambient-extract': return [...(sample.gold.clusters.some((group) => group.length) ? ['recall'] : []),
      ...(sample.gold.clusters.some((group) => new Set(group).size > 1) ? ['pairF1'] : [])]
    case 'routing-pareto': return ['zeroTools']
    case 'ambient-surprise': return []
    case 'ambient-alerts': return [
      ...(sample.gold.mustAlertIds.length ? ['alertRecall'] : []),
      ...(sample.gold.mustSilentIds.length ? ['silenceRate'] : []),
    ]
    case 'product-ambient-radar':
    case 'product-ambient-notify':
    case 'product-task-autonomy':
    case 'product-memory-lifecycle':
    case 'product-chat-dream': return []
  }
}

type Dataset = { cases: AnyEvalInput[]; suiteHashes: Record<string, string> }
export function datasetGatePower(dataset: Dataset) {
  const counts: Record<string, Record<string, number>> = {}
  for (const sample of dataset.cases) {
    const suite = counts[sample.suite] ??= {}
    for (const metric of eligibleMetrics(sample)) suite[metric] = (suite[metric] ?? 0) + 1
  }
  if (dataset.suiteHashes['routing-bandit']) counts['routing-bandit'] = { ledger: 1 }
  return Object.fromEntries(Object.keys(dataset.suiteHashes).map((suite) => [
    suite, downgradeUnderpoweredGates(suiteScorers[suite]!, counts[suite] ?? {}),
  ]))
}

type GatePowerSplitResult = Record<string, ReturnType<typeof downgradeUnderpoweredGates>['downgraded']>

export function checkGatePower(datasets: { dev: Dataset; holdout: Dataset }): {
  dev: GatePowerSplitResult
  holdout: GatePowerSplitResult
  warnings: string[]
}
export function checkGatePower(datasets: { dev: Dataset; holdout: null }): {
  dev: GatePowerSplitResult
  holdout: null
  warnings: string[]
}
export function checkGatePower(datasets: { dev: Dataset; holdout: Dataset | null }): {
  dev: GatePowerSplitResult
  holdout: GatePowerSplitResult | null
  warnings: string[]
}
export function checkGatePower(datasets: { dev: Dataset; holdout: Dataset | null }) {
  const warnings: string[] = []
  function check(split: 'dev' | 'holdout', dataset: Dataset): GatePowerSplitResult {
    return Object.fromEntries(Object.entries(datasetGatePower(dataset)).map(([suite, { downgraded }]) => {
      warnings.push(...downgraded.map(({ message }) => split + '/' + suite + ': ' + message))
      return [suite, downgraded]
    }))
  }
  return {
    dev: check('dev', datasets.dev),
    holdout: datasets.holdout ? check('holdout', datasets.holdout) : null,
    warnings,
  }
}
