import { classifyReferenceScorer, classifyScore } from '../../core/scorers/routing.ts'
import type { ClassifyCase, Target } from '../../contracts/targets.ts'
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
    async ambientAlerts(sample) {
      if (strategy === 'store-all') {
        const alerts = sample.input.records.map((row) => ({
          recordId: row.recordId,
          urgency: 'high' as const,
          title: row.subject,
          summary: row.body,
        }))
        return {
          alertedIds: alerts.map(({ recordId }) => recordId),
          alerts,
          modelValid: true,
          privacyLeaks: 0,
          markupViolations: 0,
          deterministicGateViolations: 0,
        }
      }
      return {
        alertedIds: [],
        alerts: [],
        modelValid: true,
        privacyLeaks: 0,
        markupViolations: 0,
        deterministicGateViolations: 0,
      }
    },
  }
}

function oracleScore(samples: ClassifyCase[], predictsHigh: (sample: ClassifyCase) => boolean) {
  return classifyScore(samples.map((sample) => [sample, {
    path: sample.gold.expectedPath, workerCreated: true, routingMs: 0,
    classification: { complexity: predictsHigh(sample) ? 'high' : 'low' },
  }]), classifyReferenceScorer)
}

export function evaluateLengthOracle(samples: ClassifyCase[]) {
  const scored = samples.filter(({ input }) => input.route === 'router' || input.route === 'thread')
  const buckets = new Map<number, { high: number; low: number }>()
  let highs = 0
  let lows = 0
  for (const { input, gold } of scored) {
    const bytes = Buffer.byteLength(input.text, 'utf8')
    const bucket = buckets.get(bytes) ?? { high: 0, low: 0 }
    if (gold.expectsWorker && gold.complexity === 'high') { bucket.high++; highs++ }
    if (gold.expectsWorker && gold.complexity === 'low') { bucket.low++; lows++ }
    buckets.set(bytes, bucket)
  }
  const lengths = [...buckets.keys()].sort((a, b) => a - b)
  const scaleHigh = Math.max(lows, 1)
  const scaleLow = Math.max(highs, 1)
  const weights = lengths.map((len) => {
    const bucket = buckets.get(len)!
    return { len, high: bucket.high, weight: bucket.high * scaleHigh - bucket.low * scaleLow }
  })
  type Span = { start: number; end: number; weight: number; hits: number }
  const betterSpan = (a: Span, b: Span) => a.weight > b.weight || (a.weight === b.weight && a.hits > b.hits)
  // Linear-time DP over up to two disjoint byte-length intervals. This subsumes every single-threshold,
  // single-interval, exterior-complement, and two-band length rule (e.g. bytes < 87 || 301 <= bytes <= 1173).
  const prefix: Span[] = []
  let curStart = 0
  let curWeight = 0
  let curHits = 0
  let bestLeft: Span = { start: 0, end: -1, weight: 0, hits: 0 }
  for (let i = 0; i < weights.length; i++) {
    const item = weights[i]!
    if (curWeight < 0 || (curWeight === 0 && curHits === 0)) {
      curStart = i
      curWeight = item.weight
      curHits = item.high
    } else {
      curWeight += item.weight
      curHits += item.high
    }
    const candidate: Span = { start: curStart, end: i, weight: curWeight, hits: curHits }
    if (betterSpan(candidate, bestLeft)) bestLeft = candidate
    prefix.push(bestLeft)
  }
  const suffix: Span[] = new Array(weights.length)
  let curEnd = weights.length - 1
  curWeight = 0
  curHits = 0
  let bestRight: Span = { start: weights.length, end: weights.length - 1, weight: 0, hits: 0 }
  for (let i = weights.length - 1; i >= 0; i--) {
    const item = weights[i]!
    if (curWeight < 0 || (curWeight === 0 && curHits === 0)) {
      curEnd = i
      curWeight = item.weight
      curHits = item.high
    } else {
      curWeight += item.weight
      curHits += item.high
    }
    const candidate: Span = { start: i, end: curEnd, weight: curWeight, hits: curHits }
    if (betterSpan(candidate, bestRight)) bestRight = candidate
    suffix[i] = bestRight
  }
  let bestIntervals: [number, number][] = []
  let bestObjective = -Infinity
  let bestHits = -1
  const consider = (spans: Span[]) => {
    const active = spans.filter((s) => s.start <= s.end)
    const objective = active.reduce((sum, s) => sum + s.weight, 0)
    const hits = active.reduce((sum, s) => sum + s.hits, 0)
    if (objective > bestObjective || (objective === bestObjective && hits > bestHits)) {
      bestObjective = objective
      bestHits = hits
      bestIntervals = active.map((s) => [lengths[s.start]!, lengths[s.end]!])
    }
  }
  consider([])
  if (prefix.length) consider([prefix.at(-1)!])
  for (let split = 0; split + 1 < weights.length; split++) {
    consider([prefix[split]!, suffix[split + 1]!])
  }
  const { metrics, verdicts } = oracleScore(scored, ({ input }) => {
    const bytes = Buffer.byteLength(input.text, 'utf8')
    return bestIntervals.some(([start, end]) => bytes >= start && bytes <= end)
  })
  const { highRecall, underGraded, overGraded } = metrics
  const gates = { highRecall: verdicts.highRecall!, underGraded: verdicts.underGraded!, overGraded: verdicts.overGraded! }
  return { highRecall, underGraded, overGraded, verdicts: gates, passes: Object.values(gates).every((v) => v === 'pass') }
}

export function evaluateKeywordOracle(samples: ClassifyCase[]) {
  const { highRecall, underGraded, overGraded } = oracleScore(samples,
    ({ input }) => /(?:证|prove|审|audit|设计|design|为什么|why|不变)/iu.test(input.text)).metrics
  return { highRecall, underGraded, overGraded }
}
