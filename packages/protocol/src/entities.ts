import { z } from 'zod'

export const protocolVersion = 1

export const idSchema = z.string().min(1)
export const timestampMsSchema = z.int().nonnegative()
export const sequenceSchema = z.int().positive()

export const sessionSchema = z.strictObject({
  id: idSchema,
  title: z.string().min(1),
  createdAtMs: timestampMsSchema,
  updatedAtMs: timestampMsSchema,
})

export const turnStatusSchema = z.enum(['running', 'completed', 'cancelled', 'failed', 'interrupted'])

export const turnSchema = z.strictObject({
  id: idSchema,
  sessionId: idSchema,
  userMessageId: idSchema,
  executionStatus: turnStatusSchema,
  runEpoch: idSchema,
  startedAtMs: timestampMsSchema,
  endedAtMs: timestampMsSchema.nullable(),
  reason: z.string().min(1).nullable(),
}).refine((turn) => turn.executionStatus === 'running'
  ? turn.endedAtMs === null
  : turn.endedAtMs !== null && turn.endedAtMs >= turn.startedAtMs,
{ message: '终态必须包含有效的结束时间，执行中保持为空' })

export const attachmentSchema = z.strictObject({
  id: idSchema,
  name: z.string().min(1),
  mediaType: z.string().min(1),
  url: z.string().min(1),
})

export const messageSchema = z.strictObject({
  id: idSchema,
  sessionId: idSchema,
  turnId: idSchema.nullable(),
  seq: sequenceSchema,
  localId: idSchema.nullable(),
  role: z.enum(['user', 'assistant', 'system']),
  kind: z.literal('scheduled_reminder').optional(),
  text: z.string(),
  attachments: z.array(attachmentSchema),
  createdAtMs: timestampMsSchema,
})

export const permissionOptionSchema = z.strictObject({
  optionId: idSchema,
  kind: z.enum(['allow_once', 'allow_always', 'reject_once']),
})

export const permissionDecisionSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('selected'), optionId: idSchema }),
  z.strictObject({ outcome: z.literal('cancelled') }),
])

export const permissionRequestSchema = z.strictObject({
  id: idSchema,
  sessionId: idSchema,
  turnId: idSchema,
  toolCallId: idSchema,
  action: z.string().min(1).nullable(),
  targetSummary: z.string().min(1).nullable(),
  options: z.array(permissionOptionSchema),
  status: z.enum(['pending', 'approved', 'rejected', 'cancelled', 'expired', 'interrupted']),
  createdAtMs: timestampMsSchema,
  expiresAtMs: timestampMsSchema,
  runEpoch: idSchema,
}).refine((permission) => permission.expiresAtMs > permission.createdAtMs, {
  message: '审批有效期必须晚于创建时间',
}).refine((permission) => permission.action !== null
  || permission.options.every((option) => option.kind === 'reject_once'), {
  message: '可识别的操作才能开放允许选项',
}).refine((permission) => new Set(permission.options.map((option) => option.optionId)).size
  === permission.options.length, { message: '审批选项 ID 必须唯一' })

export const sessionSnapshotSchema = z.strictObject({
  sessionId: idSchema,
  turn: turnSchema.nullable(),
  pendingPermissions: z.array(permissionRequestSchema),
}).refine(({ sessionId, turn, pendingPermissions }) => (
  (turn === null || turn.sessionId === sessionId)
  && pendingPermissions.every((permission) => permission.sessionId === sessionId && permission.status === 'pending')
), { message: '快照只能包含本会话的 Turn 与待审批项目' })

export const wsTicketSchema = z.strictObject({
  ticket: idSchema,
  expiresAtMs: timestampMsSchema,
})

export const reminderStatusSchema = z.enum(['enabled', 'paused', 'completed', 'expired'])

export const cronJobSchema = z.strictObject({
  id: idSchema,
  sessionId: idSchema,
  expression: z.string().min(1),
  timeZone: z.string().min(1),
  message: z.string().min(1),
  enabled: z.boolean(),
  createdAtMs: timestampMsSchema,
  updatedAtMs: timestampMsSchema,
  nextRunAtMs: timestampMsSchema.nullable(),
  status: reminderStatusSchema.optional(),
  scheduledAtMs: timestampMsSchema.nullable().optional(),
  canToggle: z.boolean().optional(),
})

export type Session = z.infer<typeof sessionSchema>
export type TurnStatus = z.infer<typeof turnStatusSchema>
export type Turn = z.infer<typeof turnSchema>
export type Attachment = z.infer<typeof attachmentSchema>
export type Message = z.infer<typeof messageSchema>
export type PermissionOption = z.infer<typeof permissionOptionSchema>
export type PermissionDecision = z.infer<typeof permissionDecisionSchema>
export type PermissionRequest = z.infer<typeof permissionRequestSchema>
export type SessionSnapshot = z.infer<typeof sessionSnapshotSchema>
export type WsTicket = z.infer<typeof wsTicketSchema>
export type ReminderStatus = z.infer<typeof reminderStatusSchema>
export type CronJob = z.infer<typeof cronJobSchema>
