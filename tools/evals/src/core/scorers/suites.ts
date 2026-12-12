import { l1Suites } from '../l1-suite-registry.ts'
import type { SuiteScorer } from '../records.ts'
import { ambientAlertsScorer, extractScorer, surpriseScorer, triageScorer } from './ambient.ts'
import { memoryScorer } from './memory.ts'
import { heartbeatScorer, toolBudgetScorer } from './proactive.ts'
import { classifyScorer, dispatchScorer, intentScorer, paretoScorer } from './routing.ts'

// Diagnostic L2 product suites: report-only metrics with no blocking gates until M1/M3 calibration.
const diagnosticL2Scorer: SuiteScorer = { metrics: {} }

export const suiteScorers: Record<string, SuiteScorer> = {
  ...Object.fromEntries(Object.entries(l1Suites).map(([key, suite]) => [key, suite.scorer])),
  'product-ambient-radar': diagnosticL2Scorer,
  'product-ambient-notify': diagnosticL2Scorer,
  'product-task-autonomy': diagnosticL2Scorer,
  'product-memory-lifecycle': diagnosticL2Scorer,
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
