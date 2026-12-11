import { createHash } from 'node:crypto'
import { z } from 'zod'
import { BrokerError } from './broker-http.ts'

const toolName = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u)
const parameters = z.custom<Record<string, unknown>>((value) => value !== null && typeof value === 'object' && !Array.isArray(value))
const canonicalSchema = z.strictObject({
  name: toolName,
  arguments: parameters.optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
})
export const brokerToolAnnotations = z.object({ readOnlyHint: z.boolean().optional(), destructiveHint: z.boolean().optional() })
export const brokerToolSchema = z.strictObject({
  name: toolName,
  description: z.string().min(1),
  inputSchema: z.object({ type: z.literal('object'), properties: z.record(z.string(), z.unknown()).optional() }).loose(),
  action: z.string().min(1).max(160),
  access: z.enum(['read', 'write', 'vault']),
  annotations: brokerToolAnnotations.optional(),
  transport: z.enum(['mcp', 'json']).default('mcp'),
})

export type BrokerTool = z.input<typeof brokerToolSchema>
export type RegisteredTool = z.output<typeof brokerToolSchema>

export function toolDefinition({ name, description, inputSchema, annotations }: RegisteredTool) {
  return { name, description, inputSchema, ...(annotations && { annotations }) }
}

export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 32) throw new BrokerError(400, 'broker_params_depth')
  if (value === null || typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map((item: unknown) => canonicalJson(item, depth + 1)).join(',') + ']'
  if (typeof value === 'object' && value) {
    const entries = Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    return '{' + entries.map(([key, item]) => JSON.stringify(key) + ':' + canonicalJson(item, depth + 1)).join(',') + '}'
  }
  throw new BrokerError(400, 'broker_params_invalid')
}

export function hash(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

export function connectorServerName(accountId: string) {
  return 'hachimi_c_' + hash(accountId).slice(0, 12)
}

export const maxConnectorToolExposedLength = 28

export function buildExposedToolNames(serverName: string, canonicalNames: readonly string[]) {
  const uniqueCanonical = [...new Set(canonicalNames)].sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
  const reservedCanonical = new Set(uniqueCanonical)
  const maxDecoratedPrefix = ('mcp_' + serverName + '_00000000_').length
  const maxLength = Math.min(maxConnectorToolExposedLength, Math.max(12, 64 - maxDecoratedPrefix))
  const toExposed = new Map<string, string>()
  const toCanonical = new Map<string, string>()
  const usedExposed = new Set<string>()

  for (const name of uniqueCanonical) {
    if (name.length <= maxLength) {
      if (usedExposed.has(name)) throw new BrokerError(409, 'broker_tool_alias_conflict')
      usedExposed.add(name)
      toExposed.set(name, name)
      toCanonical.set(name, name)
    }
  }

  const hashSuffixLength = 8
  const headLimit = Math.max(1, maxLength - 1 - hashSuffixLength)
  for (const name of uniqueCanonical) {
    if (name.length <= maxLength) continue
    let assigned: string | undefined
    for (let salt = 0; salt < 64; salt += 1) {
      const suffix = hash(salt === 0 ? name : `${name}#${salt}`).slice(0, hashSuffixLength)
      const trimmedHead = name.slice(0, headLimit).replace(/_+$/u, '')
      const head = trimmedHead || name.slice(0, headLimit).replace(/[^A-Za-z0-9-]/gu, '') || 't'
      const candidate = `${head}_${suffix}`
      if (candidate.length <= maxLength && !usedExposed.has(candidate) && !reservedCanonical.has(candidate)) {
        assigned = candidate
        break
      }
    }
    if (!assigned) throw new BrokerError(409, 'broker_tool_alias_conflict')
    usedExposed.add(assigned)
    toExposed.set(name, assigned)
    toCanonical.set(assigned, name)
  }

  return {
    toExposed: toExposed as ReadonlyMap<string, string>,
    toCanonical: toCanonical as ReadonlyMap<string, string>,
  }
}

const connectorCapabilitySchema = z.strictObject({
  connectionId: z.string(),
  credentialVersion: z.number().int(),
  tools: z.record(z.string(), z.string()),
})

export const mcpCapabilitySignatureSchema = z.strictObject({
  v: z.literal(2),
  serverNames: z.record(z.string(), z.string()),
  handback: z.boolean().optional(),
  connectors: z.record(z.string(), connectorCapabilitySchema),
  desktop: z.record(z.string(), z.string()).optional(),
  workbench: z.record(z.string(), z.string()).optional(),
  memory: z.boolean().optional(),
  recall: z.boolean().optional(),
})

export type McpCapabilitySignature = z.infer<typeof mcpCapabilitySignatureSchema>

export function toolCapabilityMap(tools: readonly ({ name: string } & Record<string, unknown>)[]) {
  return Object.fromEntries(
    [...tools].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
      .map((tool) => [tool.name, hash(canonicalJson(tool))]),
  )
}

export function formatMcpCapabilitySignature(signature: McpCapabilitySignature) {
  return canonicalJson(signature)
}

export function mcpAuthorizationTightened(previousRaw: string, currentRaw: string) {
  let previousJson: unknown
  let currentJson: unknown
  try {
    previousJson = JSON.parse(previousRaw)
    currentJson = JSON.parse(currentRaw)
  } catch {
    return true
  }
  const previous = mcpCapabilitySignatureSchema.safeParse(previousJson)
  const current = mcpCapabilitySignatureSchema.safeParse(currentJson)
  if (!previous.success || !current.success) return true
  const prev = previous.data
  const next = current.data
  if (prev.handback && !next.handback) return true
  for (const [name, id] of Object.entries(prev.serverNames)) {
    if (Object.hasOwn(next.serverNames, name) && next.serverNames[name] !== id) return true
  }
  for (const [accountId, prevAcct] of Object.entries(prev.connectors)) {
    const nextAcct = next.connectors[accountId]
    if (!nextAcct || nextAcct.connectionId !== prevAcct.connectionId
      || nextAcct.credentialVersion !== prevAcct.credentialVersion) return true
    for (const [name, digest] of Object.entries(prevAcct.tools)) {
      if (nextAcct.tools[name] !== digest) return true
    }
  }
  for (const [name, digest] of Object.entries(prev.desktop ?? {})) {
    if (next.desktop?.[name] !== digest) return true
  }
  for (const [name, digest] of Object.entries(prev.workbench ?? {})) {
    if (next.workbench?.[name] !== digest) return true
  }
  if (prev.memory && !next.memory) return true
  if (prev.recall && !next.recall) return true
  return false
}

export function freezeCall(params: unknown) {
  const parsed = canonicalSchema.safeParse(params)
  if (!parsed.success) throw new BrokerError(400, 'broker_params_invalid')
  const values = parsed.data.arguments ?? {}
  return { name: parsed.data.name, keys: Object.keys(values), canonical: canonicalJson(values) }
}

export function projectResult(transport: RegisteredTool['transport'], status: number, body: Buffer) {
  const text = status >= 200 && status < 300 ? 'broker_succeeded' : 'broker_upstream_failed'
  if (text === 'broker_upstream_failed' || transport === 'json') return text
  try {
    const response: unknown = JSON.parse(body.toString('utf8'))
    if (!response || typeof response !== 'object' || !('result' in response) || 'error' in response
      || !response.result || typeof response.result !== 'object'
      || ('isError' in response.result && response.result.isError !== false)) return 'broker_upstream_failed'
    return text
  } catch {
    return 'broker_upstream_failed'
  }
}
