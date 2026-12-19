import type { DatabaseSync } from 'node:sqlite'
import { replyToSummarySchema, taskThreadItemQuoteSchema } from '@hachimi/protocol'
import { z } from 'zod'

export const frozenQuotedItemSchema = taskThreadItemQuoteSchema.extend({
  detail: z.string().nullable(),
})

export const frozenReplySchema = replyToSummarySchema.extend({
  text: z.string(), detail: z.string(), imageIds: z.array(z.string()),
  activeWorker: z.object({ id: z.string(), generation: z.int() }).optional(),
  settledWorker: z.object({ turnId: z.string(), chainId: z.string(), status: z.string() }).optional(),
  threadCheckin: z.object({ threadSessionId: z.string(), threadTitle: z.string() }).optional(),
})
export const frozenControlTargetsSchema = z.array(z.object({ turnId: z.string(), generation: z.int().positive() }))
export const routerBatchAdmissionSchema = z.object({ maxPromptBytes: z.int().positive(), canDispatch: z.boolean(), splitBefore: z.boolean().optional() })

const legacyContext = z.object({
  checkpoint: z.string(),
  history: z.array(z.object({ role: z.string(), text: z.string() })),
})
const currentContext = legacyContext.extend({
  version: z.literal(2),
  maxSettledOrder: z.int().nonnegative(),
  routerBatch: routerBatchAdmissionSchema.optional(),
  controlTargets: frozenControlTargetsSchema.optional(),
  recentWorkers: z.array(z.object({ id: z.string(), generation: z.int(), status: z.string(), title: z.string() })),
  replyTo: frozenReplySchema.optional(),
  quotedItem: frozenQuotedItemSchema.optional(),
})

export function readFrozenContext(db: DatabaseSync, turnId: string) {
  const row = db.prepare('SELECT context FROM turn_inputs WHERE turn_id = ?').get(turnId)
  const stored: unknown = typeof row?.context === 'string' ? JSON.parse(row.context) : null
  if (stored && typeof stored === 'object' && 'version' in stored) return currentContext.parse(stored)
  return { ...(stored ? legacyContext.parse(stored) : { checkpoint: '', history: [] }),
    maxSettledOrder: 0, recentWorkers: [], routerBatch: undefined, replyTo: undefined, quotedItem: undefined, controlTargets: undefined }
}

