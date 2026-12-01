import type { SuiteScorer } from '../records.ts'
import { extractScorer, surpriseScorer, triageScorer } from './ambient.ts'
import { memoryScorer } from './memory.ts'
import { heartbeatScorer, toolBudgetScorer } from './proactive.ts'
import { classifyScorer, dispatchScorer, intentScorer, paretoScorer } from './routing.ts'

export const suiteScorers: Record<string, SuiteScorer> = {
  'ambient-triage': triageScorer,
  'ambient-extract': extractScorer,
  'ambient-surprise': surpriseScorer,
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
