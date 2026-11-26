import type { openDatabase } from '../db/database.ts'
import { getVaultEntry } from '../db/vault-entries.ts'
import { getVaultTemplate, grantedVaultTemplates } from '../db/vault-templates.ts'
import type { OutboundHttp } from '../security/outbound-http.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { BrokerError } from './broker-http.ts'
import type { McpBroker } from './mcp-broker.ts'
import { prepareVaultRequest, vaultTool, vaultToolName } from './vault-request.ts'

export function vaultConnectors(db: ReturnType<typeof openDatabase>, vault: VaultStore, broker: McpBroker, outbound: OutboundHttp) {
  return (id: string) => {
    const accountId = 'vault_' + id
    const entry = getVaultEntry(db, id)
    const templates = grantedVaultTemplates(db, id)
    if (entry?.kind !== 'api_credential' || !templates.length) return broker.disconnectAccount(accountId)
    broker.publishConnector({
      id: accountId, label: entry.label, connectionId: entry.recordId, endpoint: templates[0]!.origin,
      tools: templates.map((item) => ({ ...vaultTool(item), outputFields: {} })),
      prepare(name, args) {
        const template = templates.find((item) => vaultToolName(item) === name)
        if (!template) throw new BrokerError(403, 'broker_tool_denied')
        return {
          ...prepareVaultRequest(template, args, outbound),
          credentialVersion: entry.recordVersion,
          credentials() {
            const live = getVaultTemplate(db, template.id)
            const current = getVaultEntry(db, id)
            if (!live?.granted || live.version !== template.version || live.credentialId !== id
              || current?.recordId !== entry.recordId || current.recordVersion !== entry.recordVersion) {
              throw new BrokerError(401, 'broker_grant_invalid')
            }
            return vault.use({ recordId: entry.recordId, kind: entry.kind, bindingHash: entry.bindingHash }, entry.recordVersion, (value) => {
              const secret = value.toString('utf8')
              const header = template.authHeaderName
              return header ? { [header]: secret } : { authorization: 'Bearer ' + secret }
            })
          },
        }
      },
    })
  }
}
