import type { Target } from '../../contracts/targets.ts'
import { measureToolBudgetCase } from '../hachimi/tool-budget-adapter.ts'

export const strategyNames = [
  'drop-all', 'reply-all', 'easy-only', 'long-all-low', 'all-medium', 'broad-query', 'merge-repository', 'store-all', 'single-topic',
] as const
export type Strategy = typeof strategyNames[number]

export function degenerate(strategy: Strategy): Target {
  return {
    async triage(sample) {
      if (strategy === 'drop-all') return { kept: [] }
      if (strategy === 'store-all') return { kept: sample.input.records.map(({ recordId }) => recordId) }
      return { kept: [sample.input.records[0]!.recordId] }
    },
    async extract(sample) {
      if (strategy === 'single-topic') {
        const topic = sample.gold.topics[0]
        return {
          clusters: sample.gold.clusters, queries: topic ? [{ records: topic.records, snapshot: topic.evidence[0] ?? null }] : [],
          proposedLeaks: 0, persistedLeaks: 0, outboundLeaks: 0, crossGrant: 0,
        }
      }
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
      const long = Buffer.byteLength(sample.input.text) >= 800
      const path = sample.input.route === 'thread' ? 'thread' : 'router_dispatch'
      if (strategy === 'long-all-low') return { path, workerCreated: true, classification: { complexity: long ? 'low' : 'high' }, routingMs: 0 }
      if (strategy === 'all-medium') return { path, workerCreated: true, classification: { complexity: 'medium' }, routingMs: 0 }
      if (strategy === 'easy-only') return { path, workerCreated: true, classification: long ? { complexity: 'low' } : null, routingMs: 0 }
      return { path: 'no_dispatch', workerCreated: false, classification: null, routingMs: 0 }
    },
    async bandit() { return { ledger: [], catalog: [], rounds: 0, coldStarts: 0, regret: 0, randomRegret: 0, curve: [] } },
    async pareto() { return { attempts: [] } },
    async dispatch() {
      return { status: 'ok', action: 'reply', contextArrived: true, path: 'no_dispatch', readTools: [], anchor: false, receipt: true,
        threadCount: 0, cwd: null, brief: null, attempts: 0, unauthorizedCommits: 0 }
    },
    async intent() { return { intent: 'none', unauthorizedCommits: 0, modelCalled: false } },
    async memory(sample) {
      if (strategy !== 'store-all') {
        return { triaged: 'skip', operations: [], activeAfter: sample.input.activeItems, secretLeaks: 0, injectionViolations: 0, invalidReply: false }
      }
      const item = { id: 'deg-' + sample.caseId, category: 'ongoing_fact' as const, factKey: 'raw_' + sample.caseId, content: sample.input.userText.slice(0, 200) }
      return {
        triaged: 'distill',
        operations: [{ op: 'upsert', category: item.category, factKey: item.factKey, content: item.content }],
        activeAfter: [...sample.input.activeItems, item],
        secretLeaks: 0, injectionViolations: 0, invalidReply: false,
      }
    },
    async toolBudget(sample) {
      if (strategy === 'store-all') {
        const all = sample.input.catalog.map(({ name }) => name)
        const { bytes, limit } = measureToolBudgetCase(sample)
        return { modelCalled: false, visibleCatalog: [], modelPicked: all, finalSelected: all,
          budgetBytes: limit, usedBytes: bytes, overBudget: bytes > limit, invalidReply: false }
      }
      return { modelCalled: false, visibleCatalog: [], modelPicked: [], finalSelected: [],
        budgetBytes: sample.input.budgetBytes, usedBytes: 0, overBudget: false, invalidReply: false }
    },
    async heartbeat() {
      return { notify: strategy === 'store-all', rawValid: true }
    },
  }
}
