import type { openDatabase } from '../db/database.ts'
import type { OutboundHttp } from '../security/outbound-http.ts'
import type { VaultStore } from '../security/vault-store.ts'
import type { AppsOauth } from './apps-oauth.ts'
import type { connectorCredentials } from './connector-credentials.ts'
import type { ConnectorRegistry } from './connector-registry.ts'
import type { McpBroker } from './mcp-broker.ts'

export type ConnectorContext = {
  db: ReturnType<typeof openDatabase>; vault: VaultStore; broker: McpBroker
  outbound: OutboundHttp; oauth: AppsOauth; credentials: ReturnType<typeof connectorCredentials>; registry: ConnectorRegistry
}
