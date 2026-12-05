// Pass lines for the four meta-metrics in docs/EVAL_CHARTER.md §3. This file is their only definition.
export const criteria = {
  // Inputs are >= minRuns independent `--runs 1` runs of one commit. A trial pass needs every ordered
  // whole-run pair (capped at maxOrderedPairs) to pass. Certification needs the one-sided 95% upper bound
  // of the block rate over disjoint run pairs <= maxFalseAlarmRate (59 clean pairs) and then decides alone.
  noise: { maxFalseAlarmRate: 0.05, minRuns: 3, maxOrderedPairs: 90 },
  // M2 passes when every harness contract holds and a product-mutant record shows every §3.1 fault caught.
  sensitivity: { minContractPassRate: 1 },
  validity: { minUnits: 30, minAgreement: 0.9, minKappa: 0.7 },
  // Lexical probes above this share trigger a counterfactual review; they do not fail M4 on their own.
  discrimination: { reviewShortcutShare: 0.3 },
} as const

export type CriterionStatus = 'pass' | 'fail' | 'not_measured' | 'review_required'
