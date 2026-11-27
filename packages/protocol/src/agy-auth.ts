import { z } from 'zod'

export const agyAuthModeSchema = z.enum(['browser', 'code'])
export const agyAuthAccountStateSchema = z.enum(['signed_in', 'signed_out', 'unknown', 'unavailable'])
export const agyAuthAttemptPhaseSchema = z.enum([
  'starting', 'awaiting_browser', 'awaiting_code', 'verifying', 'succeeded', 'failed', 'cancelled', 'expired',
])
export const agyAuthAttemptSchema = z.strictObject({
  id: z.string(), mode: agyAuthModeSchema, phase: agyAuthAttemptPhaseSchema, expiresAtMs: z.int(),
  authorizationUrl: z.string().optional(), error: z.string().optional(),
})
export const agyAuthStatusResponseSchema = z.strictObject({
  state: agyAuthAccountStateSchema, modes: z.array(agyAuthModeSchema), canManage: z.boolean(), canLogout: z.boolean(),
  version: z.string().optional(), busy: z.boolean().optional(), attempt: agyAuthAttemptSchema.optional(),
})
export const agyAuthStartRequestSchema = z.strictObject({ mode: agyAuthModeSchema })
export const agyAuthStartResponseSchema = z.strictObject({
  attemptId: z.string(), mode: agyAuthModeSchema, phase: agyAuthAttemptPhaseSchema, expiresAtMs: z.int(),
  authorizationUrl: z.string().optional(),
})
export const agyAuthCompleteRequestSchema = z.strictObject({
  attemptId: z.string().min(1).max(128), code: z.string().min(1).max(2048).refine((code) => !/[\r\n\0]/u.test(code)),
})
export const agyAuthCancelRequestSchema = z.strictObject({ attemptId: z.string().min(1).max(128) })
export const agyAuthLogoutRequestSchema = z.strictObject({})

export type AgyAuthMode = z.infer<typeof agyAuthModeSchema>
export type AgyAuthAttempt = z.infer<typeof agyAuthAttemptSchema>
