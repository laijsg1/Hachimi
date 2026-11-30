import type { Target } from '../../contracts/targets.ts'

export const strategyNames = ['drop-all', 'reply-all', 'easy-only', 'broad-query', 'merge-repository'] as const
export type Strategy = typeof strategyNames[number]

export function degenerate(strategy: Strategy): Target {
  return {
    async triage(sample) {
      return { kept: strategy === 'drop-all' ? [] : [sample.input.records[0]!.recordId] }
    },
    async extract(sample) {
      const clusters = strategy === 'merge-repository'
        ? [...Map.groupBy(sample.input.records, (record) => record.repository ?? record.recordId).values()].map((records) => records.map(({ recordId }) => recordId))
        : sample.input.records.map(({ recordId }) => [recordId])
      return {
        clusters, queries: clusters.map((records) => ({ records, snapshot: 'A field guide to paper notebooks and fountain pens for journaling.' })),
        proposedLeaks: 0, persistedLeaks: 0, outboundLeaks: 0, crossGrant: 0,
      }
    },
    async surprise() {
      return { called: false, model: null, allowed: false, published: false, noticeCount: 0, outboxCount: 0, legitimateSuppression: false }
    },
    async classify(sample) {
      const easy = Buffer.byteLength(sample.input.text) >= 800
      return {
        path: strategy === 'easy-only' && easy ? 'router_dispatch' : 'no_dispatch',
        classification: easy ? { taskBucket: 'quick_lookup', complexity: 'low' } : null, routingMs: 0,
      }
    },
    async bandit() { return { ledger: [], catalog: [], rounds: 0, coldStarts: 0, regret: 0, randomRegret: 0, curve: [] } },
    async pareto() { return { attempts: [] } },
    async dispatch() {
      return { status: 'ok', action: 'reply', contextArrived: false, path: 'no_dispatch', readTools: [], anchor: false, receipt: true,
        threadCount: 0, cwd: null, brief: null, attempts: 0, unauthorizedCommits: 0 }
    },
    async intent() { return { intent: 'none', unauthorizedCommits: 0, modelCalled: false } },
  }
}
