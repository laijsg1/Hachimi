import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { ambientBackfillSchema } from '@hachimi/protocol'
import { z } from 'zod'
import { readState, saveState } from './runtime-state.ts'

export const ambientDayMs = 86_400_000

const limits = {
  listCalls: 25, detailCalls: 40, hydrogenBatches: 30, neonItems: 40,
  inputBytes: 450 * 1024, outputBytes: 120 * 1024,
}
export type AmbientBudgetLane = 'radar' | 'alerts'
const dailyLimitsByLane: Record<AmbientBudgetLane, { listCalls: number; detailCalls: number; inputBytes: number; outputBytes: number }> = {
  radar: { listCalls: 1200, detailCalls: 120, inputBytes: 1536 * 1024, outputBytes: 400 * 1024 },
  alerts: { listCalls: 400, detailCalls: 60, inputBytes: 768 * 1024, outputBytes: 256 * 1024 },
}
const backfillDailyListCallsCap = 600
const count = z.int().nonnegative()
const budgetSchema = z.strictObject({
  listCalls: count, detailCalls: count, hydrogenBatches: count, neonItems: count, inputBytes: count, outputBytes: count,
})
const stateSchema = ambientBackfillSchema.omit({ coveredFromMs: true, coveredToMs: true, newWatches: true, updatedWatches: true }).extend({
  revision: count, mode: z.enum(['sliced', 'bounded_list']), sliceIndex: count,
  token: z.string().optional(), visitedTokens: z.array(z.string()).max(32), tokenRetries: count, errorRetries: count.optional(),
  budget: budgetSchema,
  stats: ambientBackfillSchema.pick({ newWatches: true, updatedWatches: true, coveredFromMs: true, coveredToMs: true }),
  themes: z.array(z.string()).max(5),
  countedWatchIds: z.array(z.string()).max(40).optional(),
  sourceLimited: z.boolean().optional(),
  summarySent: z.boolean(),
})

export type BackfillState = z.infer<typeof stateSchema>
export type AmbientBudget = Partial<BackfillState['budget']>

export function readBackfill(text: string | null) {
  return text === null ? undefined : stateSchema.parse(JSON.parse(text))
}

export function backfillView(state: BackfillState) {
  const { runId, status, anchorMs, horizonMs, stats } = state
  return { runId, status, anchorMs, horizonMs, ...stats }
}

export function newBackfill(scope: string, now: number): BackfillState {
  const high = /^(?:gmail|slack|outlook|calendar|googlecalendar)_/u.test(scope)
  return {
    runId: randomUUID(), revision: 0, anchorMs: now, horizonMs: Math.max(0, now - (high ? 60 : 365) * ambientDayMs),
    mode: /^(?:github|todoist)_/u.test(scope) ? 'bounded_list' : 'sliced',
    sliceIndex: 0, visitedTokens: [], tokenRetries: 0,
    budget: { listCalls: 0, detailCalls: 0, hydrogenBatches: 0, neonItems: 0, inputBytes: 0, outputBytes: 0 },
    stats: { newWatches: 0, updatedWatches: 0, coveredFromMs: null, coveredToMs: null }, themes: [], status: 'running', summarySent: false,
  }
}

export function reserveAmbientBudget(
  db: DatabaseSync,
  now: number,
  delta: AmbientBudget,
  backfill?: BackfillState,
  lane: AmbientBudgetLane = 'radar',
) {
  const day = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
  const key = lane === 'alerts' ? 'ambient.budget.daily.alerts' : 'ambient.budget.daily'
  const laneDailyLimits = dailyLimitsByLane[lane]
  const daily = z.object({
    day: z.string(), listCalls: count, detailCalls: count, inputBytes: count, outputBytes: count,
  }).safeParse(JSON.parse(String(readState(db, key) ?? 'null'))).data
  const next = daily?.day === day ? daily : { day, listCalls: 0, detailCalls: 0, inputBytes: 0, outputBytes: 0 }
  for (const field of ['listCalls', 'detailCalls', 'inputBytes', 'outputBytes'] as const) {
    next[field] += delta[field] ?? 0
    if (next[field] > laneDailyLimits[field]) return false
  }
  if (backfill && lane === 'radar') {
    if (next.listCalls > backfillDailyListCallsCap) return false
    const budget = { ...backfill.budget }
    for (const field of budgetSchema.keyof().options) {
      budget[field] += delta[field] ?? 0
      if (budget[field] > limits[field]) return false
    }
    backfill.budget = budget
  }
  saveState(db, key, JSON.stringify(next))
  return true
}
