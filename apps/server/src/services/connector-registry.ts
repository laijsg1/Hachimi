import type { AppKind } from '../db/apps.ts'
import type { McpBroker } from './mcp-broker.ts'
import { BrokerError } from './broker-http.ts'
import { brokerDefinition } from './connector-tools.ts'
import type { StoredTool } from './connector-tools.ts'

export function connectorRegistry(broker: McpBroker) {
  const groups = new Map<AppKind, () => { id: string; tools: StoredTool[] }[]>()
  return {
    register(kind: AppKind, records: () => { id: string; tools: StoredTool[] }[]) { groups.set(kind, records) },
    budget(candidate?: { id: string; tools: StoredTool[] }) {
      const records = [...groups.values()].flatMap((list) => list()).filter(({ id }) => id !== candidate?.id)
      if (candidate) records.push(candidate)
      const active = records.map(({ tools }) => tools.filter(({ granted }) => granted)).filter(({ length }) => length > 0)
      if (active.length > 32) throw new BrokerError(422, 'apps_too_many_granted_connections')
      return broker.validateConnectorBudget(active.flatMap((tools) => tools.map(brokerDefinition)))
    },
  }
}

export type ConnectorRegistry = ReturnType<typeof connectorRegistry>
