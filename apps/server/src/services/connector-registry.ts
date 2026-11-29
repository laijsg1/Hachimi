import type { VaultTemplate } from '@hachimi/protocol'
import type { AppKind } from '../db/apps.ts'
import type { McpBroker } from './mcp-broker.ts'
import { brokerDefinition } from './connector-tools.ts'
import { vaultTool } from './vault-request.ts'
import type { StoredTool } from './connector-tools.ts'

export function connectorRegistry(broker: McpBroker, grantedVault: () => VaultTemplate[]) {
  const groups = new Map<AppKind, () => { id: string; tools: StoredTool[] }[]>()
  return {
    register(kind: AppKind, records: () => { id: string; tools: StoredTool[] }[]) { groups.set(kind, records) },
    budget(_candidate?: undefined, templates = grantedVault()) {
      const active = [...groups.values()].flatMap((list) => list()).flatMap(({ tools }) => tools.filter(({ granted }) => granted))
      return broker.connectorBudget([...active.map(brokerDefinition), ...templates.map(vaultTool)])
    },
  }
}

export type ConnectorRegistry = ReturnType<typeof connectorRegistry>
