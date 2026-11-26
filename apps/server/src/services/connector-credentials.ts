import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { VaultStore } from '../security/vault-store.ts'
import { hash } from './broker-tools.ts'

export const connectorCredentialSchema = z.strictObject({
  recordId: z.string(), kind: z.literal('app_credential'), bindingHash: z.string(), version: z.number().int().positive(),
})
export type ConnectorCredential = z.infer<typeof connectorCredentialSchema>

export function connectorCredentials(vault: VaultStore) {
  return {
    write(id: string, binding: string, value: string): ConnectorCredential {
      const { recordId, bindingHash, version } = vault.write({
        recordId: 'app_' + randomUUID(), kind: 'app_credential', bindingHash: hash(JSON.stringify([id, binding])),
      }, Buffer.from(value))
      return { recordId, bindingHash, version, kind: 'app_credential' }
    },
    use<T>(credential: ConnectorCredential, id: string, binding: string, read: (value: string) => T) {
      return vault.use({ ...credential, bindingHash: hash(JSON.stringify([id, binding])) }, credential.version,
        (value) => read(value.toString('utf8')))
    },
    remove(credential: ConnectorCredential | undefined) {
      if (credential) vault.remove(credential, credential.version)
    },
  }
}
