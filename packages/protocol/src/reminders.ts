import { z } from 'zod'
import { idSchema } from './entities.ts'

const schedule = {
  sessionId: idSchema.max(160),
  expression: z.string().trim().min(1).max(120).optional(),
  runAt: z.string().trim().min(1).max(80).optional(),
  timeZone: z.string().trim().min(1).max(80),
  message: z.string().trim().min(1).max(1000),
  enabled: z.boolean(),
}

export const createReminderSchema = z.strictObject({ ...schedule, enabled: schedule.enabled.default(true) })
export const updateReminderSchema = z.strictObject(schedule).partial()
  .refine((input) => Object.keys(input).length > 0)

export type CreateReminder = z.input<typeof createReminderSchema>
export type UpdateReminder = z.infer<typeof updateReminderSchema>
