import { z } from 'zod'
import { ambientAlertMetaSchema } from './ambient.ts'
import { attachmentSchema, idSchema, messageSchema, permissionRequestSchema, sessionSchema, timestampMsSchema, turnSchema } from './entities.ts'
import { messageCardSchema, messageCardStateSchema } from './rich-reply.ts'

import {
  projectDirectorySchema, routingModeSchema, taskThreadAnchorMetaSchema,
  taskThreadAutoReplyMetaSchema, taskThreadCheckinMetaSchema, taskThreadItemQuoteSchema,
  taskThreadItemsResponseSchema, taskThreadListSchema,
} from './task-threads.ts'

export const turnStatusV2Schema = z.enum([
  'queued', 'running', 'cancelling', 'completed', 'cancelled', 'failed', 'interrupted', 'interrupted_unknown',
])
export const turnSourceSchema = z.enum(['user', 'router', 'worker', 'routine', 'heartbeat'])

export const turnV2Schema = z.strictObject({
  ...turnSchema.shape,
  parentTurnId: idSchema.nullable(),
  dispatchKey: idSchema.nullable(),
  source: turnSourceSchema,
  title: z.string().min(1).max(160),
  executionStatus: turnStatusV2Schema,
  generation: z.int().positive(),
  inputWatermarkSeq: timestampMsSchema,
  memoryRevision: z.int().positive(),
  hasPendingApproval: z.boolean(),
}).refine((turn) => isActiveTurn(turn.executionStatus) ? turn.endedAtMs === null
  : turn.endedAtMs !== null && turn.endedAtMs >= turn.startedAtMs)

export const replyToSummarySchema = z.strictObject({
  id: idSchema, role: z.enum(['user', 'assistant']), previewText: z.string().max(160), turnId: idSchema.nullable(),
})

export type ReplyToSummary = z.infer<typeof replyToSummarySchema>

export function canReplyToMessage({ role, kind }: { role: string; kind?: string | null }) {
  return kind !== 'receipt' && kind !== 'system_notice' && (role === 'user'
    || (role === 'assistant' && (kind == null || kind === 'worker_result' || kind === 'scheduled_reminder')))
}

export function replyPreview(text: string) {
  return text
    .replace(/[\p{Cc}\p{Cf}]/gu, (ch) => (ch === '\n' ? '\n' : ' '))
    .replace(/^[ \t]*(?:`{3,}|~{3,})[^\n]*$/gmu, '')
    .replace(/^[ \t]*\|?(?:[ \t]*:?-{2,}:?[ \t]*\|)+[ \t]*(?::?-{2,}:?[ \t]*\|?)?[ \t]*$/gmu, '')
    .replace(/^[ \t]*(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/gmu, '')
    .replace(/^[ \t]*(?:>[ \t]*)+/gmu, '')
    .replace(/^[ \t]*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+|$)/gimu, '')
    .replace(/^[ \t]*#{1,6}[ \t]+/gmu, '')
    .replace(/^[ \t]*(?:[-*+][ \t]+(?:\[[ xX]\][ \t]+)?|\d+[.)][ \t]+)/gmu, '')
    .replace(/^[ \t]*#{1,6}[ \t]+/gmu, '')
    .replace(/<agent-embed(?=\s|\/|>)[^>]*?(?:\/>|>\s*<\/agent-embed>)/giu, ' ')
    .replace(/!\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/gu, ' $1 ')
    .replace(/\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*[ \t]+["']agent-embed["'][ \t]*\)/gu, ' $1 ')
    .replace(/\)(?=\[[^\]\n]*\]\((?:[^()\n]|\([^()\n]*\))*\))/gu, ') ')
    .replace(/\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/gu, '$1')
    .replace(/\|/gu, ' ')
    .replace(/\*\*\*([^*\n\s](?:[^*\n]*[^*\n\s])?)\*\*\*/gu, '$1')
    .replace(/___([^_\n\s](?:[^_\n]*[^_\n\s])?)___/gu, '$1')
    .replace(/\*\*([^*\n\s](?:[^*\n]*[^*\n\s])?)\*\*/gu, '$1')
    .replace(/__([^_\n\s](?:[^_\n]*[^_\n\s])?)__/gu, '$1')
    .replace(/~~([^~\n\s](?:[^~\n]*[^~\n\s])?)~~/gu, '$1')
    .replace(/(?<!\*)\*([^*\n\s](?:[^*\n]*[^*\n\s])?)\*(?!\*)/gu, '$1')
    .replace(/(?<![A-Za-z0-9_])_([^_\n\s](?:[^_\n]*[^_\n\s])?)_(?![A-Za-z0-9_])/gu, '$1')
    .replace(/\*\*([^*\n\s](?:[^*\n]*[^*\n\s])?)\*\*/gu, '$1')
    .replace(/__([^_\n\s](?:[^_\n]*[^_\n\s])?)__/gu, '$1')
    .replace(/`+/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 160)
    .replace(/[\uD800-\uDBFF]$/u, '')
}

export const turnStepMaxBytes = 64 * 1024
export const turnStepMaxCount = 60
export const turnStepSchema = z.strictObject({ seq: z.int().nonnegative(), text: z.string() })
export type TurnStep = z.infer<typeof turnStepSchema>

export const activeTurnStreamSchema = z.strictObject({
  turnId: idSchema, generation: z.int().positive(), userMessageId: idSchema.optional(),
  steps: z.array(turnStepSchema).max(turnStepMaxCount), activeSeq: z.int().nonnegative(),
  activeText: z.string(), truncatedCount: z.int().nonnegative().default(0),
})
export type ActiveTurnStream = z.infer<typeof activeTurnStreamSchema>

export const attachmentV2Schema = attachmentSchema.extend({
  width: z.int().positive().nullable().optional(),
  height: z.int().positive().nullable().optional(),
})
export type AttachmentV2 = z.infer<typeof attachmentV2Schema>

export const messageV2Schema = messageSchema.extend({
  attachments: z.array(attachmentV2Schema),
  kind: z.enum(['scheduled_reminder', 'receipt', 'worker_result', 'system_notice', 'task_thread_anchor']).optional(),
  replyTo: replyToSummarySchema.optional(),
  quotedItem: taskThreadItemQuoteSchema.optional(),
  taskThread: taskThreadAnchorMetaSchema.optional(),
  threadCheckin: taskThreadCheckinMetaSchema.optional(),
  autoReply: taskThreadAutoReplyMetaSchema.optional(),
  ambientAlert: ambientAlertMetaSchema.optional(),
  steps: z.array(turnStepSchema).max(turnStepMaxCount).optional(),
  cards: z.array(messageCardSchema).max(4).optional(),
  cardStates: z.array(messageCardStateSchema).max(4).optional(),
}).refine(({ kind, role, turnId, replyTo, quotedItem, taskThread, threadCheckin, autoReply, ambientAlert, cards, cardStates }) => {
  if (quotedItem !== undefined && (role !== 'user' || kind !== undefined || replyTo !== undefined)) return false
  if (kind === 'task_thread_anchor') {
    if (role !== 'system' || taskThread === undefined) return false
  } else if (taskThread !== undefined) {
    return false
  }
  if (threadCheckin !== undefined && (
    turnId !== null || !(
      (role === 'assistant' && kind === undefined)
      || (role === 'system' && kind === 'system_notice')
    )
  )) return false
  if (autoReply !== undefined && (kind !== undefined || role !== 'system')) return false
  if (ambientAlert !== undefined && (role !== 'assistant' || kind !== undefined || turnId !== null)) return false
  if (threadCheckin !== undefined && autoReply !== undefined) return false
  if (cards !== undefined && new Set(cards.map((card) => card.id)).size !== cards.length) return false
  if (cardStates !== undefined) {
    if (new Set(cardStates.map((state) => state.cardId)).size !== cardStates.length) return false
    const cardIds = new Set(cards?.map((card) => card.id) ?? [])
    if (cardStates.some((state) => !cardIds.has(state.cardId))) return false
  }
  return true
})
export const memoryKeySchema = z.enum(['soul', 'user', 'memory'])
export const memoryDocSchema = z.strictObject({
  key: memoryKeySchema, content: z.string(), revision: z.int().positive(), updatedAtMs: timestampMsSchema,
})
export const memoryCategorySchema = z.enum(['response_style', 'user_profile', 'preference', 'ongoing_fact'])
const bucketBudgetSchema = z.strictObject({ usedBytes: z.int().nonnegative(), limitBytes: z.int().positive() })
export const memoryItemSchema = z.strictObject({
  id: idSchema, category: memoryCategorySchema, factKey: idSchema,
  bucket: z.enum(['user', 'memory']).optional(), handle: z.string().regex(/^[um][1-9][0-9]*$/u).optional(),
  authorKind: z.enum(['router', 'thread', 'reviewer', 'dream', 'user_ui', 'migration']).optional(),
  content: z.string().min(1).refine((text) => Array.from(text).length <= 500),
  createdAtMs: timestampMsSchema, updatedAtMs: timestampMsSchema,
})
export const legacyMemoryStateSchema = z.strictObject({ revision: z.int().positive(), docs: z.array(memoryDocSchema) })
export const memoryStateSchema = legacyMemoryStateSchema.extend({
  items: z.array(memoryItemSchema), lastDreamAtMs: timestampMsSchema.optional(),
  budgets: z.strictObject({ user: bucketBudgetSchema, memory: bucketBudgetSchema }).optional(),
})

export const uploadedAttachmentSchema = attachmentSchema.extend({
  origin: z.enum(['upload', 'report']),
  byteSize: z.int().nonnegative(),
  width: z.int().positive().nullable(),
  height: z.int().positive().nullable(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  createdAtMs: timestampMsSchema,
})
export const attachmentIdsSchema = z.array(idSchema.max(160)).max(3)
  .refine((ids) => new Set(ids).size === ids.length)
export const cancelTurnRequestSchema = z.strictObject({ expectedTurnId: idSchema, expectedGeneration: z.int().positive() })
const primaryMessageFields = {
  localId: idSchema.max(160),
  text: z.string().max(32768).optional(),
  attachmentIds: attachmentIdsSchema.optional(),
  desktop: z.boolean().optional(),
  replyToMessageId: idSchema.optional(),
  interrupt: z.boolean().optional(),
}
export const primaryMessageRequestSchema = z.strictObject(primaryMessageFields)
  .refine(({ text, attachmentIds }) => Boolean(text?.trim() || attachmentIds?.length))
export const taskThreadMessageRequestSchema = z.strictObject({
  ...primaryMessageFields,
  quotedItemId: idSchema.optional(),
}).refine(({ text, attachmentIds }) => Boolean(text?.trim() || attachmentIds?.length))
  .refine(({ replyToMessageId, quotedItemId }) => !(replyToMessageId && quotedItemId))
export type TaskThreadMessageRequest = z.infer<typeof taskThreadMessageRequestSchema>
export const steerRequestSchema = cancelTurnRequestSchema.extend({ instruction: z.string().trim().min(1).max(32768) })
export { routingModeSchema }
export const sessionConfigPatchSchema = z.strictObject({
  model: idSchema.optional(), thoughtLevel: idSchema.optional(), routingMode: routingModeSchema.optional(),
})
export const taskThreadCreateSchema = z.strictObject({
  ...primaryMessageRequestSchema.shape,
  fromMessageId: idSchema.optional(),
  title: taskThreadAnchorMetaSchema.shape.title.optional(),
  cwd: projectDirectorySchema.optional(),
  config: sessionConfigPatchSchema.optional(),
}).refine(({ fromMessageId, text, attachmentIds }) => Boolean(fromMessageId || text?.trim() || attachmentIds?.length))
export type TaskThreadCreate = z.infer<typeof taskThreadCreateSchema>
export const taskThreadStartRequestSchema = z.strictObject({
  cwd: projectDirectorySchema.optional(),
  config: sessionConfigPatchSchema.optional(),
})
export type TaskThreadStartRequest = z.infer<typeof taskThreadStartRequestSchema>
export const configOptionSchema = z.strictObject({
  configId: idSchema, currentValue: idSchema,
  options: z.array(z.strictObject({ value: idSchema, name: idSchema })),
})
export const modelCapabilitiesResponseSchema = z.strictObject({
  providerVersion: idSchema.nullable(),
  models: z.record(idSchema, z.strictObject({ thoughtOptions: configOptionSchema.nullable() })),
})
export type ModelCapabilitiesResponse = z.infer<typeof modelCapabilitiesResponseSchema>
export const sessionConfigSchema = z.strictObject({
  routingMode: routingModeSchema.default('auto'),
  model: idSchema.nullable(), thoughtLevel: idSchema.nullable(),
  modelConfig: configOptionSchema.nullable(), thoughtLevelConfig: configOptionSchema.nullable(), providerVersion: idSchema.nullable(),
})
export const vaultStatusSchema = z.enum(['ready', 'locked', 'unconfigured'])
export const v2CapabilitiesSchema = z.strictObject({
  desktopEnabled: z.boolean(), desktopAutomationEnabled: z.boolean(), attachmentsEnabled: z.boolean(), voiceBrowserHint: z.boolean(),
  modelConfig: configOptionSchema.nullable(), thoughtLevelConfig: configOptionSchema.nullable(),
  physicalWorkerSlots: z.int().positive(), routerModelCoordinationEnabled: z.boolean(), memoryEnabled: z.boolean(),
  memoryConsolidationEnabled: z.boolean().optional(),
  vaultStatus: vaultStatusSchema, protocolVersions: z.tuple([z.literal(1), z.literal(2)]),
})
export const operationReceiptSchema = z.strictObject({
  id: idSchema, turnId: idSchema, generation: z.int().positive(), toolCallId: idSchema,
  targetSummary: z.string().nullable(), status: z.enum(['dispatched_unknown', 'succeeded', 'failed']),
  createdAtMs: timestampMsSchema, updatedAtMs: timestampMsSchema,
})
export const primaryBootstrapSchema = z.strictObject({
  session: sessionSchema, tailMessages: z.array(messageV2Schema), syncedSeq: timestampMsSchema,
  oldestLoadedSeq: timestampMsSchema, activeTasks: z.array(turnV2Schema), activeTasksTotal: z.int().nonnegative(),
  pendingPermissions: z.array(permissionRequestSchema), pendingReceipts: z.array(operationReceiptSchema),
  memoryRevision: z.int().positive(), config: sessionConfigSchema,
  taskThreads: taskThreadListSchema.shape.taskThreads.optional(), recentDirectories: taskThreadListSchema.shape.recentDirectories.optional(),
  activeTurnStreams: z.array(activeTurnStreamSchema).optional(),
  taskThreadsLevel: z.int().min(0).max(8).optional(),
})

export const taskThreadPrimaryBootstrapSchema = primaryBootstrapSchema.extend(taskThreadListSchema.shape)
export const taskThreadBootstrapSchema = primaryBootstrapSchema.extend({
  taskThread: taskThreadListSchema.shape.taskThreads.element,
  threadItems: taskThreadItemsResponseSchema.optional(),
})

export type TurnV2 = z.infer<typeof turnV2Schema>
export type TurnStatusV2 = z.infer<typeof turnStatusV2Schema>
export type MessageV2 = z.infer<typeof messageV2Schema>
export type MemoryKey = z.infer<typeof memoryKeySchema>
export type MemoryDoc = z.infer<typeof memoryDocSchema>
export type MemoryCategory = z.infer<typeof memoryCategorySchema>
export type MemoryItem = z.infer<typeof memoryItemSchema>
export type MemoryState = z.infer<typeof memoryStateSchema>

export type MemoryFormat = 'docs' | 'items' | 'v2'
export function projectMemoryState(state: MemoryState | Pick<MemoryState, 'revision' | 'docs'>, format: MemoryFormat) {
  const { revision, docs } = state
  if (!('items' in state) || format === 'docs') return { revision, docs }
  if (format === 'v2') return state
  // Earlier items clients reject unknown properties at both schema levels.
  const items = state.items.map(({ id, category, factKey, content, createdAtMs, updatedAtMs }) =>
    ({ id, category, factKey, content, createdAtMs, updatedAtMs }))
  return { revision, docs, items }
}
export type UploadedAttachment = z.infer<typeof uploadedAttachmentSchema>
export type SessionConfig = z.infer<typeof sessionConfigSchema>
export type SessionConfigPatch = z.infer<typeof sessionConfigPatchSchema>
export type PrimaryMessageRequest = z.infer<typeof primaryMessageRequestSchema>
export type PrimaryBootstrap = z.infer<typeof primaryBootstrapSchema>
export type OperationReceipt = z.infer<typeof operationReceiptSchema>

export function isActiveTurn(status: TurnStatusV2) {
  return status === 'queued' || status === 'running' || status === 'cancelling'
}
export type TurnSource = z.infer<typeof turnSourceSchema>

export const primaryMessageResponseSchema = z.strictObject({ message: messageV2Schema, turn: turnV2Schema.nullable() })
export const primaryTasksResponseSchema = z.strictObject({ tasks: z.array(turnV2Schema), total: z.int().nonnegative() })
export const cardRespondResponseSchema = z.strictObject({
  cardState: messageCardStateSchema,
  targetSessionId: idSchema,
  message: messageV2Schema.nullable(),
  turn: turnV2Schema.nullable(),
  replayed: z.boolean().optional(),
})
export type CardRespondResponse = z.infer<typeof cardRespondResponseSchema>
