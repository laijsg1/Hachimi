import { appAccessSchema, appToolSchema, appToolNameSchema } from '@hachimi/protocol'
import type { AppGrants, AppTool } from '@hachimi/protocol'
import { z } from 'zod'
import { BrokerError } from './broker-http.ts'
import { brokerToolSchema, canonicalJson, hash } from './broker-tools.ts'
import { outputFields } from './broker-projection.ts'
import { cleanValue } from './connector-redaction.ts'

const outputKind = z.enum(['string', 'number', 'integer', 'boolean', 'null'])
export const storedToolSchema = appToolSchema.extend({
  inputSchema: brokerToolSchema.shape.inputSchema,
  definitionHash: appToolSchema.shape.inputSchemaHash,
  outputFields: z.record(z.string(), outputKind),
  classifiedAccess: appAccessSchema,
  version: z.string().max(128).optional(),
})
export type StoredTool = z.infer<typeof storedToolSchema>

const discovery = z.object({
  name: appToolNameSchema, description: z.string().nullish(), inputSchema: brokerToolSchema.shape.inputSchema,
  annotations: z.object({ readOnlyHint: z.boolean().optional(), destructiveHint: z.boolean().optional() }).optional(),
  outputSchema: z.unknown().optional(), version: z.string().max(128).optional(),
})

export function syncConnectorTools(input: unknown[], prior: StoredTool[], redact: (text: string) => string): StoredTool[] {
  const previous = new Map(prior.map((tool) => [tool.name, tool]))
  const next = new Map<string, StoredTool>()
  for (const value of input) {
    const original = discovery.safeParse(value)
    if (!original.success || redact(original.data.name) !== original.data.name) continue
    const checked = discovery.safeParse(cleanValue(value, redact))
    if (!checked.success) continue
    const { name, description, inputSchema, outputSchema, annotations, version } = checked.data
    const classifiedAccess = annotations?.readOnlyHint === true && annotations.destructiveHint !== true ? 'read' : 'write'
    const fields = outputFields(outputSchema)
    const inputSchemaHash = hash(canonicalJson(original.data.inputSchema))
    const definitionHash = hash(canonicalJson([inputSchemaHash, original.data.outputSchema ?? null, classifiedAccess, version ?? null]))
    const old = previous.get(name)
    const changed = Boolean(old && old.definitionHash !== definitionHash)
    if (next.has(name)) throw new BrokerError(502, 'apps_duplicate_tools')
    next.set(name, {
      name, description: description?.trim().slice(0, 4096) || name, inputSchema, inputSchemaHash, definitionHash,
      outputFields: fields, classifiedAccess, version,
      access: !changed && old ? old.access : classifiedAccess, granted: Boolean(!changed && old?.granted),
      schemaChanged: changed || Boolean(old?.schemaChanged),
    })
  }
  return [...next.values()]
}

export function changeGrants(previous: StoredTool[], changes: AppGrants) {
  const byName = new Map(previous.map((tool) => [tool.name, tool]))
  for (const { name, granted, access } of changes.tools) {
    const tool = byName.get(name)
    if (!tool) throw new BrokerError(404, 'apps_tool_missing')
    if (access === 'read' && tool.classifiedAccess !== 'read') throw new BrokerError(400, 'apps_tool_write_approval_required')
    byName.set(name, { ...tool, granted, access: access ?? tool.access, schemaChanged: granted ? false : tool.schemaChanged })
  }
  return [...byName.values()]
}

export function toolView({ name, description, inputSchemaHash, access, granted, schemaChanged }: StoredTool): AppTool {
  return { name, description, inputSchemaHash, access, granted, schemaChanged }
}

export function brokerDefinition(tool: StoredTool) {
  return brokerToolSchema.parse({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
    action: tool.name, access: tool.access })
}
