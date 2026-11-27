import { z } from 'zod'
import { getAppSetting, saveAppSetting } from '../db/apps.ts'
import { vaultState } from '../db/broker.ts'
import { VaultError } from '../security/vault-store.ts'
import type { ConnectorContext } from './apps-context.ts'
import { BrokerError } from './broker-http.ts'
import type { ComposioBrokerClient } from './composio-broker-client.ts'
import { connectorCredentialSchema } from './connector-credentials.ts'

const setting = 'composio_installation_v1'
const schema = z.strictObject({
  installationId: z.uuid(), issuer: z.string(), epoch: z.number(), credential: connectorCredentialSchema,
})
export type ComposioInstallation = z.infer<typeof schema>

export function createComposioInstallation({ db, vault, credentials }: ConnectorContext, broker: ComposioBrokerClient, onForget: (entry: ComposioInstallation) => void) {
  let stored = schema.optional().parse(getAppSetting(db, setting))
  let registration: Promise<ComposioInstallation> | undefined

  function current() {
    if (stored?.issuer === broker.issuer && stored.epoch === vaultState(db).epoch) return stored
  }

  function forget(entry: ComposioInstallation) {
    if (current() !== entry) return
    saveAppSetting(db, setting, undefined)
    stored = undefined
    credentials.remove(entry.credential)
    onForget(entry)
  }

  function headers(entry: ComposioInstallation) {
    if (current() !== entry) throw new BrokerError(409, 'apps_connection_changed')
    return credentials.use(entry.credential, entry.installationId, entry.issuer, (token) => ({ authorization: 'Bearer ' + token }))
  }

  async function register() {
    const epoch = vaultState(db).epoch
    const prior = stored
    const { installationId, token } = await broker.register()
    if (vaultState(db).epoch !== epoch) throw new BrokerError(409, 'apps_connection_changed')
    const credential = credentials.write(installationId, broker.issuer, token)
    const next = { installationId, issuer: broker.issuer, epoch, credential }
    try {
      saveAppSetting(db, setting, next)
    } catch (error) {
      credentials.remove(credential)
      throw error
    }
    stored = next
    if (prior) {
      credentials.remove(prior.credential)
      onForget(prior)
    }
    return next
  }

  function existing() {
    const entry = current()
    if (entry) {
      try {
        headers(entry)
        return entry
      } catch (error) {
        if (!(error instanceof VaultError) || error.code !== 'vault_binding_mismatch') throw error
        forget(entry)
      }
    }
  }

  async function ensure() {
    vault.assertReady()
    const entry = existing()
    if (entry) return entry
    registration ??= register().finally(() => { registration = undefined })
    return registration
  }

  return { current, existing, ensure, headers, forget }
}
