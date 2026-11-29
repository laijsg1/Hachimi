import { z } from 'zod'
import { idSchema, timestampMsSchema } from './entities.ts'

export const taskSessionIdSchema = z.uuid()

export const projectDirectorySchema = z.string().min(1).max(4096).refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value))
const normalizedDirectory = projectDirectorySchema.refine((value) => value === '/' || (
  value.startsWith('/') && value.slice(1).split('/').every((part) => part && part !== '.' && part !== '..')
))
export const recentDirectoriesSchema = z.array(normalizedDirectory).max(20)
  .refine((values) => new Set(values).size === values.length)

export const taskThreadAnchorMetaSchema = z.strictObject({
  sessionId: idSchema,
  title: z.string().trim().min(1).max(160),
  cwd: normalizedDirectory.nullable(),
  branchLabel: z.string().max(160).nullable(),
  status: z.enum(['idle', 'queued', 'running', 'awaiting_permission', 'completed', 'cancelled', 'failed', 'interrupted_unknown']),
  statusLabel: z.string().max(80).nullable(),
  lastActiveAtMs: timestampMsSchema,
  version: z.int().positive(),
  latestPreview: z.string().max(160).nullable(),
})
export const taskThreadSchema = taskThreadAnchorMetaSchema.extend({
  anchorMessageId: idSchema,
  createdAtMs: timestampMsSchema,
  updatedAtMs: timestampMsSchema,
})
export const taskSourceSchema = z.strictObject({
  sessionId: taskSessionIdSchema.nullable(),
  selected: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string() })).max(2),
})
export const taskSourceTitleSchema = z.strictObject({ title: taskThreadAnchorMetaSchema.shape.title.nullable() })
export type TaskSource = z.infer<typeof taskSourceSchema>

export const taskThreadListSchema = z.strictObject({
  taskThreads: z.array(taskThreadSchema),
  recentDirectories: recentDirectoriesSchema,
})
export const taskThreadUpdatedFrameSchema = z.strictObject({
  version: z.literal(2), kind: z.literal('persistent'), type: z.literal('task_thread.updated'), taskThread: taskThreadSchema,
})

export type TaskThread = z.infer<typeof taskThreadSchema>
