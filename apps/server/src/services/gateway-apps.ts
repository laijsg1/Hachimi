import { finishVaultRestore } from '../security/vault-maintenance.ts'
import { createApps } from './apps.ts'
import { vaultOperations } from './vault-operations.ts'

export type GatewayAppsOptions = {
  oauthRedirectUri?: string
  composioTestBase?: string
  composioBrokerUrl?: string
}

export function gatewayAppsOptions(env: NodeJS.ProcessEnv): GatewayAppsOptions {
  return {
    oauthRedirectUri: env.HACHIMI_OAUTH_REDIRECT_URI,
    composioBrokerUrl: env.HACHIMI_COMPOSIO_BROKER_URL ?? env.HACHIMI_DEFAULT_COMPOSIO_BROKER_URL,
  }
}

export function gatewayApps(context: Parameters<typeof createApps>[0], directory: string, options: GatewayAppsOptions & { localMode?: boolean }) {
  const { db, vault, broker, outbound } = context
  const apps = createApps(context, options.oauthRedirectUri, options.composioTestBase, options.composioBrokerUrl, options.localMode)
  const vaultOps = vaultOperations(db, vault, broker, outbound, apps.registry)
  finishVaultRestore(directory)
  return { apps, vaultOps }
}
