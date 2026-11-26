import type { openDatabase } from '../db/database.ts'
import { grantedVaultTemplates } from '../db/vault-templates.ts'
import type { OutboundHttp } from '../security/outbound-http.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { VaultError } from '../security/vault-store.ts'
import { BrokerError } from './broker-http.ts'
import type { ConnectorRegistry } from './connector-registry.ts'
import type { McpBroker } from './mcp-broker.ts'
import { vaultConnectors } from './vault-connectors.ts'
import { vaultEntries } from './vault-entries.ts'
import { vaultTemplates } from './vault-templates.ts'

export function vaultOperationError(error: unknown) {
  if (error instanceof VaultError) return { status: error.status, code: error.code }
  if (error instanceof BrokerError) return { status: error.status, code: error.message }
}

export function vaultOperations(db: ReturnType<typeof openDatabase>, vault: VaultStore, broker: McpBroker, outbound: OutboundHttp, registry: ConnectorRegistry) {
  const refresh = vaultConnectors(db, vault, broker, outbound)
  const entries = vaultEntries(db, vault, refresh)
  const templates = vaultTemplates(db, vault, registry, refresh)
  if (vault.status().status === 'ready') {
    entries.collect()
    for (const id of new Set(grantedVaultTemplates(db).map(({ credentialId }) => credentialId))) refresh(id)
  }

  return { status: broker.vaultStatus, rotate: broker.rotateVault, resetLockedStore: broker.resetLockedStore, entries, templates }
}
