import type { ModelUsageQuery, ModelUsageSummary } from '@hachimi/protocol'
import type { DatabaseSync } from 'node:sqlite'
import type { UsageContext } from '../model-usage-types.ts'
import { readTransaction } from './database.ts'

function ratio(numerator: number, denominator: number) {
  return denominator ? numerator / denominator : null
}

export function readModelUsageSummary(db: DatabaseSync, query: ModelUsageQuery): ModelUsageSummary {
  return readTransaction(db, () => {
    const scopeFilter = 'started_at_ms >= ? AND started_at_ms < ? AND role=coalesce(?,role) AND origin=coalesce(?,origin)'
    const args = [query.fromMs, query.toMs, query.role ?? null, query.origin ?? null] as const
    const counts = db.prepare(`
      SELECT count(*) AS attempts, count(expected_calls) AS known,
        count(*) FILTER (WHERE outcome='pending') AS pending, coalesce(sum(expected_calls),0) AS expected
      FROM usage_attempts WHERE ${scopeFilter}
    `).get(...args)!
    const attempts = Number(counts.attempts)
    const knownCountAttempts = Number(counts.known)
    const knownExpectedCalls = Number(counts.expected)
    const expectedCalls = attempts === knownCountAttempts ? knownExpectedCalls : null
    const allMeasured = db.prepare(`
      SELECT count(*) AS measured FROM usage_attempts a JOIN usage_calls c ON c.attempt_id=a.id
      WHERE ${scopeFilter} AND c.pair_status='known'
    `).get(...args)!
    const role = query.groupBy === 'model' ? 'NULL' : 'a.role'
    const model = query.groupBy === 'role' ? 'NULL' : 'c.model'
    const groups = db.prepare(`
      SELECT ${role} AS grouped_role, ${model} AS grouped_model, count(*) AS observed,
        count(*) FILTER (WHERE c.pair_status='known') AS measured,
        count(*) FILTER (WHERE c.pair_status='unknown') AS unknown,
        count(*) FILTER (WHERE c.pair_status='conflict') AS conflict,
        sum(CAST(c.input_total AS REAL)) FILTER (WHERE c.pair_status='known') AS input,
        sum(CAST(c.cache_read AS REAL)) FILTER (WHERE c.pair_status='known') AS read,
        coalesce(sum(CAST(coalesce(c.input_total, c.input_miss) AS REAL)) FILTER (WHERE c.pair_status<>'known'), 0) AS unmeasured_known_input,
        count(*) FILTER (WHERE c.pair_status<>'known' AND c.input_total IS NULL AND c.input_miss IS NULL) AS unmeasured_null_input
      FROM usage_attempts a JOIN usage_calls c ON c.attempt_id=a.id
      WHERE ${scopeFilter} AND (? IS NULL OR c.model=?)
      GROUP BY grouped_role, grouped_model ORDER BY grouped_role, grouped_model
    `).all(...args, query.model ?? null, query.model ?? null).map((row) => {
      const observedCalls = Number(row.observed)
      const measuredCalls = Number(row.measured)
      const measuredInputTokens = row.input === null ? null : Number(row.input)
      const measuredCacheReadTokens = row.read === null ? null : Number(row.read)
      const pairCoverage = ratio(measuredCalls, observedCalls)
      const cacheHitRate = ratio(measuredCacheReadTokens ?? 0, measuredInputTokens ?? 0)
      const unmeasuredKnownInput = Number(row.unmeasured_known_input)
      const unmeasuredNullInput = Number(row.unmeasured_null_input)
      const baseLowerBound = cacheHitRate === null ? null
        : ratio(measuredCacheReadTokens ?? 0, (measuredInputTokens ?? 0) + unmeasuredKnownInput)
      const cacheHitRateLowerBound = baseLowerBound === null ? null
        : unmeasuredNullInput > 0 ? baseLowerBound * (pairCoverage ?? 0) : baseLowerBound
      return {
        role: row.grouped_role as UsageContext['role'] | null,
        model: typeof row.grouped_model === 'string' ? row.grouped_model : null,
        observedCalls, measuredCalls, unknownPairs: Number(row.unknown), conflictPairs: Number(row.conflict),
        pairCoverage, measuredInputTokens, measuredCacheReadTokens,
        cacheHitRate, cacheHitRateLowerBound,
      }
    })
    return {
      scope: {
        fromMs: query.fromMs, toMs: query.toMs, role: query.role ?? null, origin: query.origin ?? null,
        model: query.model ?? null, groupBy: query.groupBy, attemptsBeforeModelFilter: true,
        attempts, knownCountAttempts, unknownCountAttempts: attempts - knownCountAttempts,
        pendingAttempts: Number(counts.pending), attemptCountCoverage: ratio(knownCountAttempts, attempts),
        knownExpectedCalls, expectedCalls,
        overallPairCoverage: expectedCalls === null ? null : ratio(Number(allMeasured.measured), expectedCalls),
      },
      groups,
    }
  })
}
