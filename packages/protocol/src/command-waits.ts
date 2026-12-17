import { z } from 'zod'

const identity = z.strictObject({ id: z.uuid(), sessionId: z.string().min(1) })
export const commandWaitActionSchema = identity.extend({ action: z.enum(['check', 'cancel']) })
export const commandWaitListSchema = z.strictObject({
  waits: z.array(identity.extend({
    message: z.string().max(300), expiresAtMs: z.number().int(), kind: z.enum(['human', 'process']),
  })),
})
export type CommandWaitAction = z.infer<typeof commandWaitActionSchema>
export type CommandWait = z.infer<typeof commandWaitListSchema>['waits'][number]
