import { z } from 'zod'
import { idSchema, timestampMsSchema } from './entities.ts'

export const taskSessionIdSchema = z.uuid()
export const routingModeSchema = z.enum(['auto', 'pinned'])
export const taskThreadLaunchStateSchema = z.enum(['pending', 'started', 'cancelled'])
export const taskThreadModelConfigSchema = z.strictObject({
  routingMode: routingModeSchema,
  model: idSchema.nullable(),
  thoughtLevel: idSchema.nullable(),
})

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
  status: z.enum([
    'pending_start', 'idle', 'queued', 'running', 'awaiting_permission',
    'completed', 'cancelled', 'failed', 'interrupted_unknown',
  ]),
  statusLabel: z.string().max(80).nullable(),
  launchState: taskThreadLaunchStateSchema.default('started'),
  config: taskThreadModelConfigSchema.default({ routingMode: 'auto', model: null, thoughtLevel: null }),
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

export const taskThreadCompactRequestSchema = z.strictObject({
  localId: idSchema.max(160),
  instructions: z.string().max(4096).optional(),
})

export const taskThreadCheckinCategorySchema = z.enum(['question', 'decision', 'blocker', 'milestone'])
export const taskThreadCheckinResolvedReasonSchema = z.enum(['viewed', 'replied', 'auto_replied', 'superseded', 'cancelled'])
export const taskThreadCheckinMetaSchema = z.strictObject({
  threadSessionId: idSchema,
  threadTitle: z.string().trim().min(1).max(160),
  category: taskThreadCheckinCategorySchema,
  summary: z.string().trim().min(1).max(160),
  repoName: z.string().max(160).nullable(),
  branchLabel: z.string().max(160).nullable(),
  resolvedAtMs: timestampMsSchema.nullable(),
  resolvedReason: taskThreadCheckinResolvedReasonSchema.nullable(),
})

export const taskThreadAutoReplyMetaSchema = z.strictObject({
  sourceTurnId: idSchema,
  reason: z.string().trim().min(1).max(240),
})

export const taskThreadCheckinResolvedFrameSchema = z.strictObject({
  version: z.literal(2),
  kind: z.literal('persistent'),
  type: z.literal('task_thread.checkin_resolved'),
  primarySessionId: idSchema,
  threadSessionId: idSchema,
  messageIds: z.array(idSchema).min(1),
  resolvedAtMs: timestampMsSchema,
  resolvedReason: taskThreadCheckinResolvedReasonSchema,
})

export type TaskThread = z.infer<typeof taskThreadSchema>
export type TaskThreadLaunchState = z.infer<typeof taskThreadLaunchStateSchema>
export type TaskThreadModelConfig = z.infer<typeof taskThreadModelConfigSchema>
export type TaskThreadCompactRequest = z.infer<typeof taskThreadCompactRequestSchema>
export type TaskThreadCheckinCategory = z.infer<typeof taskThreadCheckinCategorySchema>
export type TaskThreadCheckinResolvedReason = z.infer<typeof taskThreadCheckinResolvedReasonSchema>
export type TaskThreadCheckinMeta = z.infer<typeof taskThreadCheckinMetaSchema>
export type TaskThreadAutoReplyMeta = z.infer<typeof taskThreadAutoReplyMetaSchema>
