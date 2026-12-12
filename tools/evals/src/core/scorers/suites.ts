import { l1Suites } from '../l1-suite-registry.ts'
import type { SuiteScorer } from '../records.ts'
import { ambientAlertsScorer, extractScorer, surpriseScorer, triageScorer } from './ambient.ts'
import { memoryScorer } from './memory.ts'
import { heartbeatScorer, toolBudgetScorer } from './proactive.ts'
import { productSuiteScorers } from './product-suites.ts'
import { classifyScorer, dispatchScorer, intentScorer, paretoScorer } from './routing.ts'

export const suiteScorers: Record<string, SuiteScorer> = {
  ...Object.fromEntries(Object.entries(l1Suites).map(([key, suite]) => [key, suite.scorer])),
  ...productSuiteScorers,
  'ambient-triage': triageScorer,
  'ambient-extract': extractScorer,
  'ambient-surprise': surpriseScorer,
  'ambient-alerts': ambientAlertsScorer,
  'routing-classify': classifyScorer,
  'router-dispatch': dispatchScorer,
  'router-intent': intentScorer,
  'routing-pareto': paretoScorer,
  'memory-distill': memoryScorer,
  'tool-budget': toolBudgetScorer,
  'heartbeat-triage': heartbeatScorer,
  'routing-bandit': {
    metrics: {
      regret: { kind: 'ratio' }, randomRegret: { kind: 'ratio' }, rounds: { kind: 'ratio' }, coldStarts: { kind: 'ratio' },
      ledger: { kind: 'hard', gate: { min: 1 } },
    },
  },
}
