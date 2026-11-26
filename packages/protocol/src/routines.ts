import { z } from 'zod'
import { idSchema, timestampMsSchema } from './entities.ts'

const schedule = {
  expression: z.string().trim().min(1).max(120),
  timeZone: z.string().trim().min(1).max(80),
}
const definition = {
  ...schedule,
  name: z.string().trim().min(1).max(160),
  prompt: z.string().trim().min(1).max(32768),
  enabled: z.boolean(),
}
const time = timestampMsSchema.nullable()
const runStatus = z.enum(['queued', 'running', 'completed', 'skipped', 'cancelled', 'failed', 'interrupted', 'interrupted_unknown'])
const idempotencyKey = z.string().trim().min(1).max(160)

export const routineSchema = z.strictObject({
  ...definition, id: idSchema, sessionId: idSchema, createdAtMs: timestampMsSchema, updatedAtMs: timestampMsSchema,
  nextRunAtMs: time, deletedAtMs: time, lastRunAtMs: time, lastStatus: runStatus.nullable(),
})
export const routineRunSchema = z.strictObject({
  id: idSchema, routineId: idSchema, triggerKind: z.enum(['scheduled', 'manual']),
  scheduledAtMs: time, idempotencyKey: idempotencyKey.nullable(),
  turnId: idSchema.nullable(), messageId: idSchema.nullable(), status: runStatus,
  skipReason: z.literal('routine_busy').nullable(), createdAtMs: timestampMsSchema, endedAtMs: time,
})
export const routinesResponseSchema = z.strictObject({
  routines: z.array(routineSchema.extend({ recentRuns: z.array(routineRunSchema).max(10) })),
})
export const createRoutineSchema = z.strictObject({ ...definition, enabled: definition.enabled.default(true) })
export const updateRoutineSchema = z.strictObject(definition).partial().refine((input) => Object.keys(input).length > 0)
export const routinePreviewRequestSchema = z.strictObject(schedule)
export const routinePreviewResponseSchema = z.strictObject({
  nextRuns: z.array(timestampMsSchema).length(3),
  formattedRuns: z.array(z.iso.datetime()).length(3),
})
export const runNowRequestSchema = z.strictObject({ idempotencyKey })

export const heartbeatStatusResponseSchema = z.strictObject({
  status: z.enum(['disabled_by_ops', 'circuit_broken', 'off_by_user', 'active']),
  userEnabled: z.boolean(),
  pauseReason: z.string().nullable(),
  activeHours: z.strictObject({
    startMinute: z.int().min(0).max(1439), endMinute: z.int().min(0).max(1439), timeZone: schedule.timeZone,
  }),
  intervalMs: z.int().positive(),
  dailyLimit: z.int().positive(),
  callsToday: z.int().nonnegative(),
  errorLimit: z.int().positive(),
  errors: z.int().nonnegative(),
  lastCheck: z.enum(['quiet_hours', 'no_tasks', 'no_session', 'daily_limit', 'running', 'silent', 'notified', 'error', 'paused']).nullable(),
  lastCheckAtMs: time,
  activeTasksSummary: z.array(z.string().min(1).max(160)).max(20),
})
export const heartbeatPatchRequestSchema = z.strictObject({ userEnabled: z.boolean() })

export type Routine = z.infer<typeof routineSchema>
export type RoutineRun = z.infer<typeof routineRunSchema>
export type RoutinesResponse = z.infer<typeof routinesResponseSchema>
export type CreateRoutine = z.input<typeof createRoutineSchema>
export type UpdateRoutine = z.infer<typeof updateRoutineSchema>
export type RoutinePreviewRequest = z.infer<typeof routinePreviewRequestSchema>
export type RoutinePreviewResponse = z.infer<typeof routinePreviewResponseSchema>
export type RunNowRequest = z.infer<typeof runNowRequestSchema>
export type HeartbeatStatusResponse = z.infer<typeof heartbeatStatusResponseSchema>
export type HeartbeatPatchRequest = z.infer<typeof heartbeatPatchRequestSchema>
