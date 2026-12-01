import { z } from 'zod'
import { projectDirectorySchema } from '@hachimi/protocol'

const mount = z.strictObject({
  type: z.literal('http'), name: z.literal('hachimi_coord'), url: z.string(),
  headers: z.tuple([z.strictObject({ name: z.literal('Authorization'), value: z.string().regex(/^Bearer [a-f0-9]{64}$/u) })]),
})
export const routerScopeSchema = z.strictObject({
  format: z.literal(1), role: z.literal('router'), mode: z.literal('coord'),
  homeScope: z.uuid(), routerId: z.uuid(), fence: z.int().positive(), epoch: z.uuid(),
  account: z.uuid(), credential: z.string().regex(/^(?:remote-managed|anonymous|[a-f0-9]{64})$/u),
  sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u).optional(), cwd: projectDirectorySchema,
})
export const routerActivationSchema = routerScopeSchema.extend({ mount })
export type RouterCacheScope = z.infer<typeof routerScopeSchema>
export type RouterActivation = RouterCacheScope & { mount: unknown }
