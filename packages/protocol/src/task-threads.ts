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

export const taskThreadItemKindSchema = z.enum(['progress', 'decision', 'blocker'])

export const taskThreadItemInputSchema = z.strictObject({
  kind: taskThreadItemKindSchema.describe(
    '节点类别：progress=实质阶段推进/已验证里程碑；decision=关键方案分叉、取舍或方向调整；blocker=阻塞当前推进的具体卡点或未决风险。',
  ),
  title: z.string().trim().min(1).max(200).describe(
    '一行可读标题，直奔主题写清“推进了什么 / 决定了什么 / 卡在哪里”；避免只写 commit hash、UUID 或内部代号。',
  ),
  detail: z.string().trim().max(2000).optional().describe(
    '可选简明说明（适合快速扫读的短段落或要点）。decision 类须写清“选了什么、为什么、放弃了哪个备选”；blocker 类写清阻塞原因与所需信息。长报告仍放文件或对话，勿贴入此处。',
  ),
})

export const taskThreadItemSchema = z.strictObject({
  id: idSchema,
  sessionId: idSchema,
  turnId: idSchema,
  generation: z.int().positive(),
  seq: z.int().positive(),
  kind: taskThreadItemKindSchema,
  title: z.string().trim().min(1).max(200),
  detail: z.string().max(2000).nullable(),
  createdAtMs: timestampMsSchema,
})

export const taskThreadItemQuoteSchema = z.strictObject({
  id: idSchema,
  seq: z.int().positive(),
  kind: taskThreadItemKindSchema,
  title: z.string().trim().min(1).max(200),
})

export const taskThreadItemsResponseSchema = z.strictObject({
  items: z.array(taskThreadItemSchema),
  syncedSeq: z.int().nonnegative(),
  oldestLoadedSeq: z.int().nonnegative(),
  totalCount: z.int().nonnegative(),
})

export const taskThreadItemCreatedFrameSchema = z.strictObject({
  version: z.literal(2),
  kind: z.literal('persistent'),
  type: z.literal('task_thread.item_created'),
  sessionId: idSchema,
  item: taskThreadItemSchema,
})

export type TaskThread = z.infer<typeof taskThreadSchema>
export type TaskThreadLaunchState = z.infer<typeof taskThreadLaunchStateSchema>
export type TaskThreadModelConfig = z.infer<typeof taskThreadModelConfigSchema>
export type TaskThreadCompactRequest = z.infer<typeof taskThreadCompactRequestSchema>
export type TaskThreadCheckinCategory = z.infer<typeof taskThreadCheckinCategorySchema>
export type TaskThreadCheckinResolvedReason = z.infer<typeof taskThreadCheckinResolvedReasonSchema>
export type TaskThreadCheckinMeta = z.infer<typeof taskThreadCheckinMetaSchema>
export type TaskThreadAutoReplyMeta = z.infer<typeof taskThreadAutoReplyMetaSchema>
export type TaskThreadItemKind = z.infer<typeof taskThreadItemKindSchema>
export type TaskThreadItemInput = z.infer<typeof taskThreadItemInputSchema>
export type TaskThreadItem = z.infer<typeof taskThreadItemSchema>
export type TaskThreadItemQuote = z.infer<typeof taskThreadItemQuoteSchema>
export type TaskThreadItemsResponse = z.infer<typeof taskThreadItemsResponseSchema>
export type TaskThreadItemCreatedFrame = z.infer<typeof taskThreadItemCreatedFrameSchema>
