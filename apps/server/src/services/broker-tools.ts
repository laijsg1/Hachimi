import { createHash } from 'node:crypto'
import type { McpToolDefinition } from '@hachimi/protocol'
import { mcpToolBytes } from '@hachimi/protocol'
import { z } from 'zod'
import { BrokerError } from './broker-http.ts'

export const defaultBrokerToolBudget = 48_000
const toolName = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u)
const parameters = z.custom<Record<string, unknown>>((value) => value !== null && typeof value === 'object' && !Array.isArray(value))
const canonicalSchema = z.strictObject({
  name: toolName,
  arguments: parameters.optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
})
export const brokerToolSchema = z.strictObject({
  name: toolName,
  description: z.string().min(1),
  inputSchema: z.object({ type: z.literal('object'), properties: z.record(z.string(), z.unknown()).optional() }).loose(),
  action: z.string().min(1).max(160),
  access: z.enum(['read', 'write', 'vault']),
  transport: z.enum(['mcp', 'json']).default('mcp'),
})

export type BrokerTool = z.input<typeof brokerToolSchema>
export type RegisteredTool = z.output<typeof brokerToolSchema>

export function toolDefinition({ name, description, inputSchema }: RegisteredTool) {
  return { name, description, inputSchema }
}

export function enforceToolBudget(tools: readonly McpToolDefinition[], limit: number) {
  const bytes = tools.reduce((total, tool) => total + mcpToolBytes(tool), 0)
  if (bytes > limit) throw new BrokerError(422, 'broker_tool_budget_exceeded', { bytes, limit })
  return { bytes, limit }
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
