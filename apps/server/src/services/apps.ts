import { grantedVaultTemplates } from '../db/vault-templates.ts'
import { VaultError } from '../security/vault-store.ts'
import { BrokerError } from './broker-http.ts'
import type { ConnectorContext } from './apps-context.ts'
import { createAppsOauth } from './apps-oauth.ts'
import { createComposioApps } from './composio-apps.ts'
import { connectorCredentials } from './connector-credentials.ts'
import { connectorRegistry } from './connector-registry.ts'
import type { GatewayEvents } from './gateway-events.ts'
import { createMcpApps } from './mcp-apps.ts'

export function createApps(input: Omit<ConnectorContext, 'oauth' | 'credentials' | 'registry'> & { events?: GatewayEvents },
  redirectUri?: string, composioBase?: string, composioBrokerUrl?: string, localMode = false, registrationToken?: string, now = Date.now) {
  const { db, broker, vault } = input
  const oauth = createAppsOauth(db, vault, redirectUri, Date.now, localMode)
  const context = { ...input, oauth, credentials: connectorCredentials(vault), registry: connectorRegistry(broker, () => grantedVaultTemplates(db)) }
  const mcp = createMcpApps(context)
  const composio = createComposioApps(context, composioBase, composioBrokerUrl, registrationToken,
    () => input.events?.persistent({ type: 'apps.updated' }), now)
  return {
    mcp, composio, bindLocalPort: oauth.bindLocalPort, registry: context.registry,
    async complete(url: string) {
      const result = await oauth.complete(url, { mcp: mcp.prepareRedeem, composio: composio.prepareRedeem })
      input.events?.persistent({ type: 'apps.updated' })
      return result
    },
  }
}

export function appsError(error: unknown) {
  if (error instanceof BrokerError) return error
  if (error instanceof VaultError) return new BrokerError(error.status, error.code)
}
