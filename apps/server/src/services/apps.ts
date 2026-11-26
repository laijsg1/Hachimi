import { grantedVaultTemplates } from '../db/vault-templates.ts'
import { VaultError } from '../security/vault-store.ts'
import { BrokerError } from './broker-http.ts'
import type { ConnectorContext } from './apps-context.ts'
import { createAppsOauth } from './apps-oauth.ts'
import { createComposioApps } from './composio-apps.ts'
import { connectorCredentials } from './connector-credentials.ts'
import { connectorRegistry } from './connector-registry.ts'
import { createMcpApps } from './mcp-apps.ts'

export function createApps(input: Omit<ConnectorContext, 'oauth' | 'credentials' | 'registry'>, redirectUri?: string, composioBase?: string) {
  const { db, broker, vault } = input
  const oauth = createAppsOauth(db, vault, redirectUri)
  const context = { ...input, oauth, credentials: connectorCredentials(vault), registry: connectorRegistry(broker, () => grantedVaultTemplates(db)) }
  const mcp = createMcpApps(context)
  const composio = createComposioApps(context, composioBase)
  return {
    mcp, composio, registry: context.registry,
    complete: (url: string) => oauth.complete(url, { mcp: mcp.prepareRedeem, composio: composio.prepareRedeem }),
  }
}

export function appsError(error: unknown) {
  if (error instanceof BrokerError) return error
  if (error instanceof VaultError) return new BrokerError(error.status, error.code)
}
