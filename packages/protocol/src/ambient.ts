import { z } from 'zod'
import { idSchema, timestampMsSchema } from './entities.ts'

export const ambientConnectorKindSchema = z.enum(['composio', 'mcp', 'chat'])
export const watchOriginSchema = z.enum(['connector', 'explicit', 'chat_fast', 'chat_dream'])
export const ambientGrantStatusSchema = z.enum(['invited', 'ready', 'synced', 'error', 'paused', 'revoked', 'stale'])
export const ambientBackfillStatusSchema = z.enum(['running', 'completed', 'budget_truncated', 'source_limited', 'error'])
export const ambientBackfillSchema = z.strictObject({
  runId: idSchema, status: ambientBackfillStatusSchema, anchorMs: timestampMsSchema, horizonMs: timestampMsSchema,
  coveredFromMs: timestampMsSchema.nullable(), coveredToMs: timestampMsSchema.nullable(),
  newWatches: z.int().nonnegative(), updatedWatches: z.int().nonnegative(),
})
export const ambientUpgradeSchema = z.strictObject({ scope: z.string(), scopeHint: z.string() })
export const ambientSourceGrantSchema = z.strictObject({
  id: idSchema, connectorKind: ambientConnectorKindSchema, accountId: idSchema, label: z.string(),
  grantedReadTools: z.array(z.string()), scopeHint: z.string(), grantGeneration: z.int().positive(),
  intervalMs: z.int().min(900_000), enabled: z.boolean(), lastSyncAtMs: timestampMsSchema.nullable(),
  lastStatus: ambientGrantStatusSchema, canRestrict: z.boolean(),
  backfill: ambientBackfillSchema.optional(), upgradeAvailable: ambientUpgradeSchema.optional(),
})
export const ambientEntityKindSchema = z.enum(['arxiv_paper', 'github_repo', 'public_release', 'approved_topic', 'topic', 'paper', 'repo', 'release', 'discussion', 'news'])
export const ambientQueryTemplateSchema = z.enum(['arxiv_latest', 'github_latest_release', 'arxiv_topic_latest', 'public_search'])
export const watchKindSchema = z.enum(['unanswered_question', 'pending_commitment', 'pain_point_watch', 'event_prep'])
export const watchStatusSchema = z.enum(['watching', 'notified', 'resolved', 'dismissed'])
export const ambientApprovalStatusSchema = z.enum(['pending_approval', 'approved'])
export const watchItemSchema = z.strictObject({
  id: idSchema, sourceGrantId: idSchema, kind: watchKindSchema, title: z.string(),
  entityKind: ambientEntityKindSchema, entityId: z.string(), queryTemplate: ambientQueryTemplateSchema,
  resolvedPublicQuery: z.string(), publicSearchQuery: z.string().min(1).max(200).optional(), approvalStatus: ambientApprovalStatusSchema, status: watchStatusSchema,
  origin: watchOriginSchema.optional(),
  nextCheckAtMs: timestampMsSchema, lastCheckedAtMs: timestampMsSchema.nullable(), expiresAtMs: timestampMsSchema,
})
export const ambientResponseSchema = z.strictObject({
  grants: z.array(ambientSourceGrantSchema), watches: z.array(watchItemSchema), activeHours: z.string(),
})
export const ambientGrantChangeSchema = z.strictObject({
  includeBackfill: z.boolean().optional(),
  grantGeneration: z.int().positive(), action: z.enum(['approve', 'approve_with_backfill', 'approve_restricted', 'upgrade', 'backfill', 'enable', 'pause', 'revoke', 'restrict']),
})
export const watchApprovalSchema = z.strictObject({ resolvedPublicQuery: z.string().max(4096) })
export const ambientAlertUrgencySchema = z.enum(['high', 'medium'])
export const ambientAlertItemSchema = z.strictObject({
  recordId: z.string().min(1).max(256),
  sourceGrantId: idSchema,
  grantGeneration: z.int().positive(),
  sourceLabel: z.string().min(1).max(160),
  urgency: ambientAlertUrgencySchema,
  title: z.string().min(1).max(200),
  summary: z.string().min(1).max(1000),
  sender: z.string().min(1).max(320).optional(),
  subject: z.string().min(1).max(500).optional(),
  receivedAtMs: timestampMsSchema.optional(),
})
export const ambientAlertMetaSchema = z.strictObject({
  sourceLabel: z.string().min(1).max(160),
  items: z.array(ambientAlertItemSchema).min(1).max(5),
})

export type AmbientSourceGrant = z.infer<typeof ambientSourceGrantSchema>
export type AmbientResponse = z.infer<typeof ambientResponseSchema>
export type AmbientGrantChange = z.infer<typeof ambientGrantChangeSchema>
export type WatchOrigin = z.infer<typeof watchOriginSchema>
export type WatchItem = z.infer<typeof watchItemSchema>
export type AmbientAlertUrgency = z.infer<typeof ambientAlertUrgencySchema>
export type AmbientAlertItem = z.infer<typeof ambientAlertItemSchema>
export type AmbientAlertMeta = z.infer<typeof ambientAlertMetaSchema>
