import { z } from 'zod'

const label = z.string().trim().min(1).max(160).regex(/^[^\u0000-\u001f\u007f]+$/u)
export const appIdSchema = z.uuid()
export const appHttpsUrlSchema = z.string().max(4096).regex(/^https:\/\//iu).url()
export const appAccessSchema = z.enum(['read', 'write'])
export const appToolNameSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u)
export const appToolkitSchema = z.string().regex(/^[a-z0-9_-]{1,64}$/u)
export const appBudgetSchema = z.strictObject({ bytes: z.number().int().nonnegative(), limit: z.number().int().positive() })
export const appToolSchema = z.strictObject({
  name: appToolNameSchema, description: z.string().max(4096), inputSchemaHash: z.string().regex(/^[a-f0-9]{64}$/u),
  access: appAccessSchema, granted: z.boolean(), schemaChanged: z.boolean(),
})
export const appCredentialSchema = z.strictObject({
  header: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,127}$/u),
  value: z.string().min(1).max(8192).regex(/^[\x21-\x7e][\x20-\x7e]*$/u),
})
export const mcpDraftInputSchema = z.strictObject({
  label, endpoint: appHttpsUrlSchema, credential: appCredentialSchema.optional(),
})
export const mcpDraftRequestSchema = z.strictObject({ text: z.string().trim().min(1).max(32768) })
export const mcpDraftResponseSchema = z.strictObject({
  label, endpoint: appHttpsUrlSchema, enabled: z.literal(false), credentialHeader: appCredentialSchema.shape.header.optional(),
})
export const mcpDraftCreateSchema = z.union([mcpDraftInputSchema, mcpDraftRequestSchema])
export const mcpPatchSchema = mcpDraftInputSchema.partial().extend({
  credential: appCredentialSchema.nullable().optional(), enabled: z.boolean().optional(),
}).refine((value) => Object.keys(value).length > 0)
export const mcpAppSchema = z.strictObject({
  id: appIdSchema, label, endpoint: appHttpsUrlSchema, enabled: z.boolean(), hasCredential: z.boolean(),
  status: z.enum(['draft', 'ready', 'reconnect_required']), tools: z.array(appToolSchema),
})
export const mcpAppsSchema = z.strictObject({ servers: z.array(mcpAppSchema), budget: appBudgetSchema })
export const appGrantsSchema = z.strictObject({
  tools: z.array(z.strictObject({ name: appToolNameSchema, granted: z.boolean(), access: appAccessSchema.optional() })).min(1).max(500),
}).refine(({ tools }) => new Set(tools.map(({ name }) => name)).size === tools.length)
export const appOauthStartSchema = z.strictObject({
  authorizeUrl: appHttpsUrlSchema, state: z.string().length(43), expiresAtMs: z.number().int().positive(),
})
export const appOauthCompleteSchema = z.strictObject({ callbackUrl: z.string().url().max(8192) })
export const appOauthResultSchema = z.strictObject({ kind: z.enum(['mcp', 'composio']), targetId: appIdSchema })
export const composioKeySchema = z.strictObject({ key: z.string().regex(/^ak_[A-Za-z0-9_-]{8,256}$/u) })
export const composioAccountCreateSchema = z.strictObject({ label, toolkit: appToolkitSchema })
export const composioAccountSchema = composioAccountCreateSchema.extend({
  id: appIdSchema, connectedAccountId: z.string().max(128).optional(),
  status: z.enum(['draft', 'ready', 'reconnect_required']), tools: z.array(appToolSchema),
})
export const composioToolkitSchema = z.strictObject({
  slug: appToolkitSchema, name: label, description: z.string().max(4096).optional(),
  logo: appHttpsUrlSchema.optional(), managedAuth: z.boolean().optional(),
})
export const composioToolkitQuerySchema = z.string().trim().max(200)
export const composioCatalogSchema = z.strictObject({ toolkits: z.array(composioToolkitSchema).max(100) })
export const composioAppsSchema = z.strictObject({
  configured: z.boolean(), keyLast4Hint: z.string().length(4).optional(), catalogUnlocked: z.boolean(),
  managedBroker: z.boolean().default(false), firstToolkit: appToolkitSchema, accounts: z.array(composioAccountSchema), budget: appBudgetSchema,
})
export type AppAccess = z.infer<typeof appAccessSchema>
export type AppGrants = z.infer<typeof appGrantsSchema>
export type AppOauthStart = z.infer<typeof appOauthStartSchema>
export type AppTool = z.infer<typeof appToolSchema>
export type McpDraftInput = z.infer<typeof mcpDraftInputSchema>
export type McpPatch = z.infer<typeof mcpPatchSchema>
export type McpApp = z.infer<typeof mcpAppSchema>
export type ComposioAccount = z.infer<typeof composioAccountSchema>
export type ComposioAccountCreate = z.infer<typeof composioAccountCreateSchema>
export type ComposioToolkit = z.infer<typeof composioToolkitSchema>
