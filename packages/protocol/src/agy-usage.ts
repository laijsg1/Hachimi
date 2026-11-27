import { z } from 'zod'

export const agyUsageTierSchema = z.strictObject({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(256),
  upgradeUri: z.string().max(2048).optional(),
})

export const agyUsageBucketSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  window: z.string().optional(),
  remainingFraction: z.number().min(0).max(1),
  resetTime: z.string().optional(),
})

export const agyUsageGroupSchema = z.strictObject({
  name: z.string().min(1),
  description: z.string().optional(),
  buckets: z.array(agyUsageBucketSchema),
})

export const agyUsageResponseSchema = z.strictObject({
  tier: agyUsageTierSchema.optional(),
  description: z.string().optional(),
  groups: z.array(agyUsageGroupSchema),
  fetchedAtMs: z.int().nonnegative(),
})

export type AgyUsageTier = z.infer<typeof agyUsageTierSchema>
export type AgyUsageBucket = z.infer<typeof agyUsageBucketSchema>
export type AgyUsageGroup = z.infer<typeof agyUsageGroupSchema>
export type AgyUsageResponse = z.infer<typeof agyUsageResponseSchema>
