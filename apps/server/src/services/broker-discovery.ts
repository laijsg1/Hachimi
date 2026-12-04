import type { McpToolDefinition } from '@hachimi/protocol'
import { z } from 'zod'
import type { BrokerGrant } from './broker-grants.ts'
import { BrokerError } from './broker-http.ts'
import type { BrokerRpc } from './broker-http.ts'
import { connectorServerName, freezeCall, toolDefinition } from './broker-tools.ts'
import type { RegisteredTool } from './broker-tools.ts'
import { cleanValue } from './connector-redaction.ts'

// Keep discovery inside the connector MCP namespace accepted by the Worker hook. Account IDs reject NUL.
export const discoveryServerName = connectorServerName('\0connector-discovery')

const targetProperties = {
  account_id: { type: 'string' },
  tool_name: { type: 'string' },
} as const

export const discoveryDefinitions: readonly McpToolDefinition[] = [
  {
    name: 'list_connector_tools', description: 'Find authorized connector tools. Use next_cursor with the same query to continue.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, cursor: { type: 'integer' } } },
  },
  {
    name: 'get_connector_tool', description: 'Get the input schema for a connector tool.',
    inputSchema: { type: 'object', properties: targetProperties, required: ['account_id', 'tool_name'] },
  },
  {
    name: 'call_connector_tool', description: 'Run an authorized connector tool with arguments matching its input schema.',
    inputSchema: { type: 'object', properties: { ...targetProperties, arguments: { type: 'object' } }, required: ['account_id', 'tool_name'] },
  },
]

type Entry = {
  grant: BrokerGrant
  accountId: string
  accountLabel: string
  tool: RegisteredTool
}

const searchInput = z.strictObject({ query: z.string().max(200).optional(), cursor: z.int().nonnegative().optional() })
const targetInput = z.strictObject({ account_id: z.string(), tool_name: z.string() })
const callInput = targetInput.extend({ arguments: z.record(z.string(), z.unknown()).optional() })

function parse<T>(schema: z.ZodType<T>, input: unknown) {
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw new BrokerError(400, 'broker_params_invalid')
  return parsed.data
}

function result(value: Record<string, unknown>, redact: (text: string) => string) {
  const data = cleanValue(value, redact)
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data }
}

export function createConnectorDiscovery(entries: Entry[], options: {
  valid: (grant: BrokerGrant) => boolean
  invoke: (grant: BrokerGrant, params: unknown) => Promise<unknown>
  requireVault: () => void
  redact: <T>(use: (redact: (text: string) => string) => T) => T
}) {
  const { valid, invoke, requireVault, redact } = options
  return (message: BrokerRpc) => {
    if (message.method === 'tools/list') return { tools: discoveryDefinitions }
    if (message.method !== 'tools/call') throw new BrokerError(400, 'broker_method_unknown')
    requireVault()
    const call = freezeCall(message.params)
    const args: unknown = JSON.parse(call.canonical)
    if (call.name === 'list_connector_tools') {
      const { query, cursor = 0 } = parse(searchInput, args)
      const needle = query?.trim().toLowerCase() ?? ''
      return redact((scrub) => {
        const live = new Map<BrokerGrant, boolean>()
        const page = []
        let next = cursor
        for (; next < entries.length; next++) {
          const { accountId, accountLabel, grant, tool } = entries[next]!
          if (!live.has(grant)) live.set(grant, valid(grant))
          if (!live.get(grant) || (needle && !scrub([accountId, accountLabel, tool.name, tool.description].join(' ')).toLowerCase().includes(needle))) continue
          if (page.length === 25) break
          page.push({ account_id: accountId, account_label: accountLabel, tool_name: tool.name,
            description: scrub(tool.description).slice(0, 240), access: tool.access })
        }
        return result({ tools: page, ...(next < entries.length && { next_cursor: next }) }, scrub)
      })
    }
    if (call.name !== 'get_connector_tool' && call.name !== 'call_connector_tool') throw new BrokerError(403, 'broker_tool_denied')
    const input = parse(call.name === 'get_connector_tool' ? targetInput : callInput, args)
    const entry = entries.find(({ accountId, tool }) => accountId === input.account_id && tool.name === input.tool_name)
    if (!entry || !valid(entry.grant)) throw new BrokerError(403, 'broker_tool_denied')
    if (call.name === 'get_connector_tool') return redact((scrub) =>
      result({ ...toolDefinition(entry.tool), access: entry.tool.access }, scrub))
    return invoke(entry.grant, { name: entry.tool.name, ...('arguments' in input && { arguments: input.arguments }) })
  }
}
