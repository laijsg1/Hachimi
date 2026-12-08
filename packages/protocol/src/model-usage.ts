import { z } from 'zod'

export const modelUsageRoleSchema = z.enum(['router', 'worker', 'micro'])
const routerOrigin = z.enum(['router_coord', 'router_compact'])
const workerOrigin = z.enum(['primary_worker', 'legacy_turn'])
const microOrigin = z.enum([
  'router_intent', 'routing_classify', 'broker_tool_select', 'memory_triage', 'memory_extract',
  'thread_title', 'subsession_triage', 'subsession_reply',
  'heartbeat_scan', 'heartbeat_evaluate', 'ambient_triage', 'ambient_extract', 'ambient_compare',
  'ambient_alert_triage', 'ambient_alert_judge',
])
const origin = z.union([routerOrigin, workerOrigin, microOrigin])
const groupBy = z.enum(['role', 'model', 'role,model'])
export const modelUsageIdentifierSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:+-]{0,127}$/u)
const timestamp = z.int().nonnegative()

const window = z.strictObject({
  fromMs: timestamp,
  toMs: timestamp,
  role: modelUsageRoleSchema.optional(),
  origin: origin.optional(),
  model: modelUsageIdentifierSchema.optional(),
  groupBy: groupBy.default('role,model'),
})
export const modelUsageQuerySchema = window
  .refine(({ fromMs, toMs }) => fromMs < toMs)
  .refine(({ role, origin }) => !role || !origin || {
    router: routerOrigin, worker: workerOrigin, micro: microOrigin,
  }[role].safeParse(origin).success)

const count = z.int().nonnegative()
const fraction = z.number().min(0).max(1).nullable()
const tokens = z.number().nonnegative().nullable()
export const modelUsageSummarySchema = z.strictObject({
  scope: z.strictObject({
    fromMs: timestamp,
    toMs: timestamp,
    role: modelUsageRoleSchema.nullable(),
    origin: origin.nullable(),
    model: modelUsageIdentifierSchema.nullable(),
    groupBy,
    attemptsBeforeModelFilter: z.literal(true),
    attempts: count,
    knownCountAttempts: count,
    unknownCountAttempts: count,
    pendingAttempts: count,
    attemptCountCoverage: fraction,
    knownExpectedCalls: count,
    expectedCalls: count.nullable(),
    overallPairCoverage: fraction,
  }),
  groups: z.array(z.strictObject({
    role: modelUsageRoleSchema.nullable(),
    model: modelUsageIdentifierSchema.nullable(),
    observedCalls: count,
    measuredCalls: count,
    unknownPairs: count,
    conflictPairs: count,
    pairCoverage: fraction,
    measuredInputTokens: tokens,
    measuredCacheReadTokens: tokens,
    cacheHitRate: fraction,
    cacheHitRateLowerBound: fraction.optional(),
  })),
})

export const modelUsagePath = '/api/v2/model-usage'
export type ModelUsageQuery = z.output<typeof modelUsageQuerySchema>
export type ModelUsageSummary = z.output<typeof modelUsageSummarySchema>

export function parseModelUsageParams(params: URLSearchParams) {
  const unique: Record<string, string | number> = Object.create(null)
  for (const [name, value] of params) {
    if (Object.hasOwn(unique, name)) return undefined
    if (name === 'fromMs' || name === 'toMs') {
      if (!/^\d{1,16}$/u.test(value)) return undefined
      unique[name] = Number(value)
    } else unique[name] = value
  }
  return modelUsageQuerySchema.safeParse(unique).data
}
