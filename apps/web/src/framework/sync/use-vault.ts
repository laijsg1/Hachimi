import { useEffect, useRef, useState } from 'react'
import { useI18n } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import type { Connection } from '../storage.ts'
import { createGatewayApi, GatewayError } from './gateway-api.ts'
import type { VaultApi } from './vault-api.ts'

type Status = Awaited<ReturnType<VaultApi['status']>>
type Data = Awaited<ReturnType<typeof readVault>>

async function readVault(api: VaultApi) {
  const status = await api.status()
  if (status.status !== 'ready') return { status }
  const [{ entries }, { templates }] = await Promise.all([api.entries(), api.templates()])
  return { status, entries, templates }
}

const messageKeys: Readonly<Record<string, MessageKey>> = {
  broker_tool_budget_exceeded: 'vault.error.budgetExceeded',
  apps_too_many_granted_connections: 'vault.error.tooManyConnections',
  vault_template_name_taken: 'vault.error.templateNameTaken',
  vault_template_invalid: 'vault.error.templateInvalid',
  vault_template_credential_invalid: 'vault.error.templateCredentialInvalid',
  vault_metadata_contains_secret: 'vault.error.metadataContainsSecret',
}

export function useVault({ serverUrl, bearerToken }: Connection, connected: boolean) {
  const { t } = useI18n()
  const [data, setData] = useState<Data>()
  const [errorKey, setErrorKey] = useState<MessageKey | null>(null)
  const [busy, setBusy] = useState(false)
  const lifetime = useRef<{ controller: AbortController; api: VaultApi; busy: boolean }>(null)

  function failure(error: unknown) {
    const code = error instanceof GatewayError ? error.code : undefined
    if (code === 'vault_locked' || code === 'vault_unconfigured') {
      const status: Status['status'] = code === 'vault_locked' ? 'locked' : 'unconfigured'
      setData((prior) => ({ status: { status, epoch: prior?.status.epoch ?? 1, records: [] } }))
    } else {
      setErrorKey(code && Object.hasOwn(messageKeys, code) ? messageKeys[code]! : 'vault.error.requestFailed')
    }
  }

  useEffect(() => {
    if (!connected) return
    const controller = new AbortController()
    const api = createGatewayApi(serverUrl, bearerToken, controller.signal).vault
    const current = { controller, api, busy: true }
    lifetime.current = current
    setData(undefined)
    setErrorKey(null)
    setBusy(true)
    void readVault(api).then((next) => {
      if (!controller.signal.aborted) setData(next)
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) failure(error)
    }).finally(() => {
      current.busy = false
      if (!controller.signal.aborted) setBusy(false)
    })
    return () => { controller.abort(); lifetime.current = null }
  }, [serverUrl, bearerToken, connected])

  async function run(action?: (api: VaultApi) => Promise<unknown>) {
    const current = lifetime.current
    if (!current || current.busy) return false
    current.busy = true
    setBusy(true)
    setErrorKey(null)
    try {
      await action?.(current.api)
      const updated = await readVault(current.api)
      if (current.controller.signal.aborted) return false
      setData(updated)
      return true
    } catch (error) {
      if (!current.controller.signal.aborted) failure(error)
      return false
    } finally {
      current.busy = false
      if (!current.controller.signal.aborted) setBusy(false)
    }
  }

  return { data, error: errorKey ? t(errorKey) : '', busy, run }
}

export type VaultModel = ReturnType<typeof useVault>
