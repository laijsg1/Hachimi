import { appAccessSchema, appToolSchema, appToolNameSchema } from '@hachimi/protocol'
import type { AppGrants, AppTool } from '@hachimi/protocol'
import { z } from 'zod'
import { BrokerError } from './broker-http.ts'
import { brokerToolAnnotations, brokerToolSchema, canonicalJson, hash } from './broker-tools.ts'
import { outputFields } from './broker-projection.ts'
import { cleanValue } from './connector-redaction.ts'

const outputKind = z.enum(['string', 'number', 'integer', 'boolean', 'null'])
export const storedToolSchema = appToolSchema.extend({
  inputSchema: brokerToolSchema.shape.inputSchema,
  schemaHash: appToolSchema.shape.inputSchemaHash.optional(),
  definitionHash: appToolSchema.shape.inputSchemaHash,
  ambientIdentity: z.string().max(256).optional(),
  outputFields: z.record(z.string(), outputKind),
  classifiedAccess: appAccessSchema,
  approvalOverride: appAccessSchema.optional(),
  annotations: brokerToolAnnotations.optional(),
  version: z.string().max(128).optional(),
})
export type StoredTool = z.infer<typeof storedToolSchema>

const readVerbs = new Set('GET LIST SEARCH FETCH FIND READ QUERY CHECK INSPECT COUNT DOWNLOAD EXPORT RETRIEVE DESCRIBE LOOKUP SHOW VIEW'.split(' '))
const writeVerbs = new Set(('CREATE UPDATE DELETE REMOVE SEND POST PUT PATCH WRITE MODIFY EDIT SET ADD INSERT DROP ARCHIVE TRASH '
  + 'DISPATCH PUBLISH SUBMIT REPLY FORWARD INVITE REVOKE CANCEL CLOSE MERGE APPROVE TRANSFER PAY CHARGE REFUND '
  + 'RUN EXECUTE EXEC EVAL MUTATE TRUNCATE RESET PURGE WIPE IMPORT TRIGGER START STOP RESTART ENABLE DISABLE '
  + 'ASSIGN UNASSIGN MOVE COPY CLONE SYNC UPLOAD').split(' '))

function classifyAccess(name: string, annotations?: z.output<typeof brokerToolAnnotations>, toolkit?: string) {
  if (annotations?.destructiveHint === true) return 'write'
  if (annotations?.readOnlyHint === true) return 'read'
  if (annotations?.readOnlyHint === false && !toolkit) return 'write'
  const prefix = toolkit && toolkit.toUpperCase().replace(/[-_]+/gu, '_') + '_'
  const action = name.replaceAll('-', '_')
  const tokens = (prefix && action.toUpperCase().startsWith(prefix) ? action.slice(prefix.length) : action)
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2').toUpperCase().split(/[^A-Z0-9]+/u)
  return tokens.some((token) => readVerbs.has(token)) && !tokens.some((token) => writeVerbs.has(token)) ? 'read' : 'write'
}

const discovery = z.object({
  name: appToolNameSchema, description: z.string().nullish(), inputSchema: brokerToolSchema.shape.inputSchema,
  annotations: brokerToolAnnotations.optional(),
  outputSchema: z.unknown().optional(), version: z.string().max(128).optional(),
})

export function syncConnectorTools(input: unknown[], prior: StoredTool[], redact: (text: string) => string, toolkit?: string): StoredTool[] {
  const previous = new Map(prior.map((tool) => [tool.name, tool]))
  const next = new Map<string, StoredTool>()
  for (const value of input) {
    const original = discovery.safeParse(value)
    if (!original.success || redact(original.data.name) !== original.data.name) continue
    const checked = discovery.safeParse(cleanValue(value, redact))
    if (!checked.success) continue
    const { name, description, inputSchema, outputSchema, annotations, version } = checked.data
    const classifiedAccess = classifyAccess(name, annotations, toolkit)
    const fields = outputFields(outputSchema)
    const inputSchemaHash = hash(canonicalJson(original.data.inputSchema))
    const schemaHash = hash(canonicalJson([inputSchemaHash, original.data.outputSchema ?? null, classifiedAccess]))
    const definitionHash = hash(canonicalJson([inputSchemaHash, original.data.outputSchema ?? null, classifiedAccess, version ?? null]))
    const old = previous.get(name)
    const legacyHash = old && old.schemaHash === undefined
      ? hash(canonicalJson([inputSchemaHash, original.data.outputSchema ?? null, classifiedAccess, old.version ?? null]))
      : undefined
    const changed = old
      ? (old.schemaHash !== undefined ? old.schemaHash !== schemaHash : old.definitionHash !== legacyHash)
      : false
    if (next.has(name)) throw new BrokerError(502, 'apps_duplicate_tools')
    const hardened = Boolean(old && (old.approvalOverride === 'write' || (old.classifiedAccess === 'read' && old.access === 'write')))
    const approvalOverride = !changed
      ? (old ? (old.approvalOverride ?? (old.access !== old.classifiedAccess ? old.access : undefined)) : undefined)
      : toolkit !== undefined && classifiedAccess === 'write'
        ? undefined
        : hardened ? 'write' : undefined
    const granted = !changed
      ? (old ? old.granted : (toolkit === undefined || classifiedAccess === 'read'))
      : false
    const resolvedGranted = changed && toolkit !== undefined && classifiedAccess === 'read' ? old!.granted : granted
    const ambientIdentity = !changed && old
      ? (old.ambientIdentity ?? (old.version && (old.version !== version || old.definitionHash !== definitionHash)
        ? old.version + ':' + old.definitionHash
        : undefined))
      : undefined
    next.set(name, {
      name, description: description?.trim().slice(0, 4096) || name, inputSchema, inputSchemaHash, schemaHash, definitionHash,
      ...(ambientIdentity !== undefined && { ambientIdentity }),
      outputFields: fields, classifiedAccess,
      ...(version !== undefined && { version }),
      ...(approvalOverride !== undefined && { approvalOverride }),
      ...(annotations !== undefined && { annotations }),
      access: approvalOverride ?? classifiedAccess,
      granted: resolvedGranted,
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
    byName.set(name, { ...tool, granted, access: access ?? tool.access, approvalOverride: access ?? tool.approvalOverride, schemaChanged: granted ? false : tool.schemaChanged })
  }
  return [...byName.values()]
}

export function grantApproval(label: string, previous: readonly StoredTool[], next: readonly StoredTool[]) {
  const prior = new Map(previous.map((tool) => [tool.name, tool]))
  const changes = next.flatMap(({ name, granted, access, classifiedAccess }) => {
    const old = prior.get(name)!
    const enablesWrite = classifiedAccess === 'write' && granted && (!old.granted || old.schemaChanged)
    const removesApproval = old.access === 'write' && access === 'read'
    if (!enablesWrite && !removesApproval) return []
    return [name + (access === 'read' ? '（免逐次确认）' : '（执行前确认）')]
  })
  if (!changes.length) return undefined
  return {
    action: `修改「${label}」的写入工具权限`,
    targetSummary: '涉及工具：' + changes.join('、') + '\n这些工具可以修改外部应用的数据。',
  }
}

export function toolView({ name, description, inputSchemaHash, access, granted, schemaChanged }: StoredTool): AppTool {
  return { name, description, inputSchemaHash, access, granted, schemaChanged }
}

export function brokerDefinition(tool: StoredTool) {
  return brokerToolSchema.parse({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
    action: tool.name, access: tool.access, ...(tool.annotations && { annotations: tool.annotations }) })
}
