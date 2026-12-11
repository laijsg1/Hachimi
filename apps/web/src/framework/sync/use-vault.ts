import { useCallback, useEffect, useRef, useState } from 'react'
import { useI18n } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import type { ScopedConnection } from '../storage.ts'
import { createGatewayApi, GatewayError } from './gateway-api.ts'
import type { VaultApi } from './vault-api.ts'

type Status = Awaited<ReturnType<VaultApi['status']>>
type Data = Awaited<ReturnType<typeof readVault>>
export type VaultRunResult = { ok: true } | { ok: false; code?: string }

async function readVault(api: VaultApi) {
  const status = await api.status()
  if (status.status !== 'ready') return { status }
  const [{ entries }, { templates }] = await Promise.all([api.entries(), api.templates()])
  return { status, entries, templates }
}

const vaultMutatedListeners = new Map<string, Set<(origin?: object) => void>>()

function subscribeVaultMutated(identity: string, listener: (origin?: object) => void) {
  let set = vaultMutatedListeners.get(identity)
  if (!set) {
    set = new Set()
    vaultMutatedListeners.set(identity, set)
  }
  set.add(listener)
  return () => {
    set.delete(listener)
    if (set.size === 0) vaultMutatedListeners.delete(identity)
  }
}

function notifyVaultMutated(identity: string, origin?: object) {
  vaultMutatedListeners.get(identity)?.forEach((listener) => listener(origin))
}

const messageKeys: Readonly<Record<string, MessageKey>> = {
  apps_too_many_granted_connections: 'vault.error.tooManyConnections',
  vault_template_name_taken: 'vault.error.templateNameTaken',
  vault_template_invalid: 'vault.error.templateInvalid',
  vault_template_credential_invalid: 'vault.error.templateCredentialInvalid',
  vault_metadata_contains_secret: 'vault.error.metadataContainsSecret',
  vault_entry_site_origin_invalid: 'vault.error.siteOriginInvalid',
  vault_entry_totp_seed_invalid: 'vault.error.totpSeedInvalid',
  vault_entry_label_invalid: 'vault.error.labelInvalid',
  vault_entry_username_invalid: 'vault.error.usernameInvalid',
  vault_entry_password_invalid: 'vault.error.passwordInvalid',
  vault_entry_secret_invalid: 'vault.error.secretInvalid',
  vault_entry_fields_invalid: 'vault.error.fieldsInvalid',
}

export function useVault({ serverUrl, bearerToken, signal: connectionSignal, onUnauthorized }: ScopedConnection, connected: boolean) {
  const { t } = useI18n()
  const identity = JSON.stringify([serverUrl, bearerToken])
  const [data, setData] = useState<Data>()
  const [errorKey, setErrorKey] = useState<MessageKey | null>(null)
  const [busy, setBusy] = useState(false)
  const lifetime = useRef<{
    controller: AbortController
    readApi: VaultApi
    writeApi: VaultApi
    busy: boolean
    needsRefresh: boolean
  }>(null)

  const failure = useCallback((error: unknown) => {
    const code = error instanceof GatewayError ? error.code : undefined
    if (code === 'vault_locked' || code === 'vault_unconfigured') {
      const status: Status['status'] = code === 'vault_locked' ? 'locked' : 'unconfigured'
      setData((prior) => ({ status: { status, epoch: prior?.status.epoch ?? 1, records: [] } }))
    } else {
      setErrorKey(code && Object.hasOwn(messageKeys, code) ? messageKeys[code]! : 'vault.error.requestFailed')
    }
  }, [])

  const syncAfterIdle = useCallback((current: NonNullable<typeof lifetime.current>) => {
    if (current.controller.signal.aborted || current.busy || !current.needsRefresh) return
    current.needsRefresh = false
    current.busy = true
    setBusy(true)
    void readVault(current.readApi).then((next) => {
      if (!current.controller.signal.aborted) {
        setData(next)
        setErrorKey(null)
      }
    }).catch((error: unknown) => {
      if (!current.controller.signal.aborted) failure(error)
    }).finally(() => {
      current.busy = false
      if (!current.controller.signal.aborted) {
        setBusy(false)
        syncAfterIdle(current)
      }
    })
  }, [failure])

  useEffect(() => {
    if (!connected) return
    const controller = new AbortController()
    const readApi = createGatewayApi(serverUrl, bearerToken, controller.signal, onUnauthorized).vault
    const writeApi = createGatewayApi(serverUrl, bearerToken, connectionSignal ?? new AbortController().signal, onUnauthorized).vault
    const current = { controller, readApi, writeApi, busy: true, needsRefresh: false }
    lifetime.current = current
    setData(undefined)
    setErrorKey(null)
    setBusy(true)
    const unsub = subscribeVaultMutated(identity, (origin) => {
      if (origin === current) return
      current.needsRefresh = true
      syncAfterIdle(current)
    })
    void readVault(readApi).then((next) => {
      if (!controller.signal.aborted) setData(next)
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) failure(error)
    }).finally(() => {
      current.busy = false
      if (!controller.signal.aborted) {
        setBusy(false)
        syncAfterIdle(current)
      }
    })
    return () => {
      unsub()
      controller.abort()
      lifetime.current = null
    }
  }, [serverUrl, bearerToken, connectionSignal, onUnauthorized, connected, identity, failure, syncAfterIdle])

  async function run(action?: (api: VaultApi) => Promise<unknown>): Promise<VaultRunResult> {
    const current = lifetime.current
    if (!current || current.busy) return { ok: false }
    current.busy = true
    setBusy(true)
    setErrorKey(null)
    try {
      await action?.(current.writeApi)
      if (action) notifyVaultMutated(identity, current)
      if (current.controller.signal.aborted) return { ok: Boolean(action) }
      const updated = await readVault(current.readApi)
      if (current.controller.signal.aborted) return { ok: Boolean(action) }
      setData(updated)
      return { ok: true }
    } catch (error) {
      const code = error instanceof GatewayError ? error.code : undefined
      if (!current.controller.signal.aborted) failure(error)
      return { ok: false, code }
    } finally {
      current.busy = false
      if (!current.controller.signal.aborted) {
        setBusy(false)
        syncAfterIdle(current)
      }
    }
  }

  return { data, error: errorKey ? t(errorKey) : '', busy, run }
}

export type VaultModel = ReturnType<typeof useVault>
