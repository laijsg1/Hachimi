import type { CardRespondRequest } from '@hachimi/protocol'
import { dataConsentStore } from '../data-consent.ts'
import { subscribeI18n, t } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { nativeProfileCredentials } from '../native/credentials.ts'
import { openExternalUrl } from '../native/external-url.ts'
import { desktopRuntime } from '../native/desktop-runtime.ts'
import type { LocalGatewayInfo, RemoteProfileSecret } from '../native/desktop-runtime.ts'
import {
  credentialStore, gatewayOrigin, loadPreferences, PREFERENCES_STORAGE_KEY, REMOTE_PROFILE_STORAGE_KEY,
  remoteProfileStorage, savePreferences,
} from '../storage.ts'
import type { Connection, RuntimeMode, ScopedConnection, StoredPreferences, Theme } from '../storage.ts'
import { parsePairingInput, redeemPairingCode } from './pairing-api.ts'
import { createWorkbenchReplica } from './workbench-replica.ts'
import type { CardRespondResult } from './workbench-replica.ts'
import { createThreadNavigation, emptyConversation } from './thread-navigation.ts'
import { protocolMismatchMessage } from './ws-client.ts'

type StoreMessage = { key: MessageKey } | { raw: string }

function resolveMessage(message: StoreMessage | null): string | null {
  if (!message) return null
  return 'key' in message ? t(message.key) : message.raw
}

const noConnection: ScopedConnection = { serverUrl: '', bearerToken: '' }

export function createConversationStore(desktop = desktopRuntime(), consentAccepted: () => boolean = () => true) {
  const profiles = remoteProfileStorage(desktop)
  let saved = loadPreferences(desktop.isDesktop)
  let profile: RemoteProfileSecret | null | undefined
  let gateway: LocalGatewayInfo | null = null
  let localGatewayError: StoreMessage | null = null
  let agyInstall = { pending: false, progress: null as StoreMessage | null, error: null as StoreMessage | null }
  let localTimer: ReturnType<typeof setTimeout> | undefined
  let revokedProfile: string | undefined
  let connection = noConnection
  let runtime: ReturnType<typeof createWorkbenchReplica> | undefined
  let connectionGeneration = 0
  let gatewayVersion = 0
  let error: StoreMessage | null = null
  let intent = new AbortController()
  let queue = Promise.resolve()
  let booting = true
  let credentialsRestored = false
  let suspended = false
  let consentGeneration = 0
  let bootTimer: ReturnType<typeof setTimeout> | undefined
  let reconnectingNotice = false
  let reconnectGraceTimer: ReturnType<typeof setTimeout> | undefined
  const listeners = new Set<() => void>()
  const navigation = createThreadNavigation(() => runtime, publish)

  function settleBoot(timedOut = false) {
    if (!booting) return
    booting = false
    clearTimeout(bootTimer)
    bootTimer = undefined
    if (timedOut && (runtime?.snapshot().status ?? 'unconfigured') === 'reconnecting') {
      reconnectingNotice = true
    }
  }

  function syncReconnectGrace(status: string) {
    if (!booting && status === 'reconnecting') {
      if (!reconnectingNotice && !reconnectGraceTimer) {
        reconnectGraceTimer = setTimeout(() => {
          reconnectGraceTimer = undefined
          if (!booting && (runtime?.snapshot().status ?? 'unconfigured') === 'reconnecting') {
            reconnectingNotice = true
            publish()
          }
        }, 800)
      }
      return
    }
    clearTimeout(reconnectGraceTimer)
    reconnectGraceTimer = undefined
    reconnectingNotice = false
  }

  function read() {
    const remoteProfile = profile && saved.usePairedRemote
      ? { serverUrl: profile.origin, deviceId: profile.deviceId, label: profile.label, role: profile.role } : null
    const authRevoked = saved.runtimeMode === 'remote' && remoteProfile !== null && remoteProfile.deviceId === revokedProfile
    const resolvedLocalGatewayError = resolveMessage(localGatewayError)
    const localGateway = {
      running: gateway !== null, allowLan: gateway?.allowLan ?? saved.allowLan, agyPath: gateway?.agyPath ?? null,
      lanOrigin: gateway?.lanOrigin ?? null, tailscaleOrigin: gateway?.tailscaleOrigin ?? null,
      tailscale: gateway?.tailscale ?? null, error: resolvedLocalGatewayError,
    }
    const { serverUrl, bearerToken } = connection
    const replica = runtime?.snapshot() ?? emptyConversation
    const nav = navigation.snapshot()
    const effectiveError = authRevoked
      ? t('errors.authRevoked')
      : resolveMessage(error) ?? (saved.runtimeMode === 'local' ? resolvedLocalGatewayError : null) ?? navigation.error()
    if (booting && (
      replica.status === 'connected'
      || (credentialsRestored && replica.status === 'unconfigured')
      || authRevoked
      || localGatewayError !== null
      || effectiveError !== null
    )) {
      settleBoot()
    }
    syncReconnectGrace(replica.status)
    return {
      preferences: { serverUrl, bearerToken, theme: saved.theme }, connection,
      manualConnection: { serverUrl: saved.serverUrl, bearerToken: saved.bearerToken },
      isDesktop: desktop.isDesktop, runtimeMode: saved.runtimeMode, remoteProfile, localGateway,
      agyInstall: {
        pending: agyInstall.pending,
        progress: resolveMessage(agyInstall.progress) ?? '',
        error: resolveMessage(agyInstall.error),
      },
      authRevoked, booting, reconnectingNotice, connectionGeneration, gatewayVersion,
      ...replica,
      ...nav,
      error: effectiveError,
    }
  }

  let view = read()

  const stopI18n = subscribeI18n(() => {
    view = read()
    for (const listener of listeners) listener()
  })

  const canSyncStorage = !desktop.isDesktop && !nativeProfileCredentials() && !credentialStore
  let disposed = false
  let pendingProfileReads = 0
  let storageSyncQueue = Promise.resolve()
  let storageListenerAttached = false

  function normalizePreferences(next: StoredPreferences): StoredPreferences {
    return !desktop.isDesktop && next.runtimeMode === 'local' ? { ...next, runtimeMode: 'remote' } : next
  }

  function profileIdentity(value: RemoteProfileSecret | null | undefined) {
    return value ? `${value.origin}\0${value.deviceId}\0${value.bearer}` : null
  }

  function profileSignature(value: RemoteProfileSecret | null | undefined) {
    return value ? `${value.origin}\0${value.deviceId}\0${value.bearer}\0${value.label}\0${value.role}` : null
  }

  function connectionTarget(pref: StoredPreferences, prof: RemoteProfileSecret | null | undefined, revokedId?: string) {
    if (pref.runtimeMode === 'local') return `local:${pref.allowLan}`
    if (pref.usePairedRemote && prof) {
      return `paired:${prof.origin}\0${prof.deviceId}\0${prof.deviceId === revokedId ? '' : prof.bearer}`
    }
    return `manual:${pref.serverUrl}\0${pref.bearerToken}`
  }

  function applyStorageUpdate(nextProfile?: RemoteProfileSecret | null) {
    if (disposed) return
    const prevSaved = saved
    const prevProfile = profile
    const prevTarget = connectionTarget(prevSaved, prevProfile, revokedProfile)
    const nextSaved = normalizePreferences(loadPreferences(desktop.isDesktop))
    const resolvedProfile = nextProfile === undefined ? prevProfile : nextProfile
    const identityChanged = nextProfile !== undefined && profileIdentity(prevProfile) !== profileIdentity(resolvedProfile)
    const nextRevoked = identityChanged ? undefined : revokedProfile
    const nextTarget = connectionTarget(nextSaved, resolvedProfile, nextRevoked)
    const targetChanged = prevTarget !== nextTarget
    const stateChanged = targetChanged
      || prevSaved.theme !== nextSaved.theme
      || prevSaved.allowLan !== nextSaved.allowLan
      || prevSaved.usePairedRemote !== nextSaved.usePairedRemote
      || prevSaved.serverUrl !== nextSaved.serverUrl
      || prevSaved.bearerToken !== nextSaved.bearerToken
      || profileSignature(prevProfile) !== profileSignature(resolvedProfile)

    saved = nextSaved
    if (nextProfile !== undefined) profile = nextProfile
    if (identityChanged) {
      revokedProfile = undefined
      error = null
    }

    if (!targetChanged) {
      if (stateChanged) publish()
      return
    }

    error = null
    if (!isConsentActive()) {
      publish()
      return
    }

    const expectedGen = consentGeneration
    void serialize(async (signal) => {
      if (disposed || signal.aborted || !isConsentActive(expectedGen)) return null
      disconnect()
      publish()
      try {
        return await activate(signal, expectedGen)
      } finally {
        if (!disposed && !signal.aborted && isConsentActive(expectedGen) && !credentialsRestored) {
          credentialsRestored = true
          if (booting) {
            read()
            if (!booting) publish()
          }
        }
      }
    }, true)
  }

  function handleStorage(event: StorageEvent) {
    if (disposed) return
    if (event.key !== null && event.key !== PREFERENCES_STORAGE_KEY && event.key !== REMOTE_PROFILE_STORAGE_KEY) return
    if (event.key === PREFERENCES_STORAGE_KEY && pendingProfileReads === 0) {
      applyStorageUpdate(undefined)
      return
    }
    const shouldReadProfile = event.key === null || event.key === REMOTE_PROFILE_STORAGE_KEY
    if (shouldReadProfile) pendingProfileReads++
    storageSyncQueue = storageSyncQueue.then(async () => {
      try {
        if (disposed) return
        const nextProfile = shouldReadProfile ? await profiles.read().catch(() => null) : undefined
        applyStorageUpdate(nextProfile)
      } finally {
        if (shouldReadProfile) pendingProfileReads--
      }
    })
  }

  if (canSyncStorage && typeof globalThis.window?.addEventListener === 'function') {
    storageListenerAttached = true
    globalThis.window.addEventListener('storage', handleStorage)
  }

  function publish() {
    view = read()
    const selectedThreadView = view.selectedThread ? view.threadViews.find(({ key }) => key === view.selectedThread) : undefined
    const activeSessionId = view.selectedThread ? (selectedThreadView?.sessionId ?? null) : (view.session?.id ?? null)
    runtime?.setActiveSessionId(activeSessionId)
    for (const listener of listeners) listener()
    navigation.processPush()
  }

  function persist() {
    if (!savePreferences(saved)) error = { key: 'errors.savePreferencesFailed' }
  }

  function disconnect() {
    clearTimeout(localTimer)
    runtime?.close()
    runtime = undefined
    connection = noConnection
    gatewayVersion++
    navigation.reset()
  }

  function watchLocal(signal: AbortSignal) {
    localTimer = setTimeout(async () => {
      try {
        const status = await desktop.getLocalGatewayStatus()
        if (signal.aborted) return
        if (!status || status.bearerToken !== gateway?.bearerToken) {
          disconnect()
          gateway = status
          localGatewayError = { key: 'errors.localGatewayExited' }
          publish()
          return
        }
        if (status.lanOrigin !== gateway?.lanOrigin || status.tailscaleOrigin !== gateway?.tailscaleOrigin
          || JSON.stringify(status.tailscale) !== JSON.stringify(gateway?.tailscale)) {
          gateway = status
          publish()
        }
      } catch {
        if (signal.aborted) return
      }
      watchLocal(signal)
    }, 3000)
  }

  function connect(next: Connection, paired?: RemoteProfileSecret) {
    if (!runtime && !next.bearerToken) {
      connection = next
      publish()
      return
    }
    disconnect()
    connection = next
    if (next.bearerToken) {
      const origin = gatewayOrigin(next.serverUrl)
      const onUnauthorized = paired && (() => {
        if (connection.onUnauthorized !== onUnauthorized) return
        revokedProfile = paired.deviceId
        disconnect()
        publish()
      })
      const created = createWorkbenchReplica(origin, next.bearerToken, publish, onUnauthorized, (message) => {
        if (runtime !== created) return
        error = message === protocolMismatchMessage() ? { key: 'errors.protocolMismatch' } : { raw: message }
        publish()
      })
      runtime = created
      connection = { ...next, signal: runtime.signal, onUnauthorized }
      if (saved.runtimeMode === 'local') watchLocal(runtime.signal)
    }
    publish()
  }

  function serialize(work: (signal: AbortSignal) => Promise<string | null>, supersede = false) {
    if (supersede) {
      intent.abort()
      intent = new AbortController()
    }
    const { signal } = intent
    connectionGeneration++
    const pending = queue.then(() => signal.aborted ? null : work(signal))
    queue = pending.then(() => undefined, () => undefined)
    return pending
  }

  function isConsentActive(expectedGen = consentGeneration) {
    return !suspended && consentAccepted() && consentGeneration === expectedGen
  }

  async function stopLocal() {
    if (!gateway) return
    await desktop.stopLocalGateway()
    gateway = null
    localGatewayError = null
  }

  async function activateRemote(signal: AbortSignal, expectedGen = consentGeneration) {
    await stopLocal()
    if (saved.usePairedRemote && profile === undefined) profile = await profiles.read()
    if (signal.aborted || !isConsentActive(expectedGen)) return
    if (saved.usePairedRemote && profile) {
      connect({ serverUrl: profile.origin, bearerToken: profile.deviceId === revokedProfile ? '' : profile.bearer }, profile)
    } else connect({ serverUrl: saved.serverUrl, bearerToken: saved.bearerToken })
  }

  async function activateLocal(signal: AbortSignal, expectedGen = consentGeneration) {
    if (gateway && gateway.allowLan !== saved.allowLan) await stopLocal()
    if (signal.aborted || !isConsentActive(expectedGen)) return
    const started = await desktop.startLocalGateway(saved.allowLan)
    if (!isConsentActive(expectedGen)) return
    gateway = started
    if (signal.aborted) return
    localGatewayError = null
    connect({ serverUrl: gateway.origin, bearerToken: gateway.bearerToken })
  }

  async function activate(signal: AbortSignal, expectedGen = consentGeneration) {
    try {
      if (!isConsentActive(expectedGen)) return null
      if (saved.runtimeMode === 'local') await activateLocal(signal, expectedGen)
      else await activateRemote(signal, expectedGen)
      return null
    } catch (failure) {
      if (signal.aborted || !isConsentActive(expectedGen)) return null
      if (saved.runtimeMode === 'local' || gateway) {
        const nextError: StoreMessage = failure instanceof Error && failure.message
          ? { raw: failure.message }
          : typeof failure === 'string' && failure
            ? { raw: failure }
            : { key: 'errors.localGatewayManageFailed' }
        localGatewayError = nextError
        publish()
        return resolveMessage(nextError)
      }
      error = { key: 'errors.restoreConnectionFailed' }
      publish()
      return resolveMessage(error)
    }
  }

  function connectionFor(version: number) {
    if (!runtime || version !== gatewayVersion) throw new Error(t('errors.gatewaySwitched'))
    return runtime
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    snapshot: () => view,
    restoreCredentials() {
      if (!consentAccepted()) return Promise.resolve(null)
      suspended = false
      const expectedGen = consentGeneration
      if (booting && !bootTimer) {
        bootTimer = setTimeout(() => {
          if (!booting) return
          settleBoot(true)
          publish()
        }, 6000)
      }
      return serialize(async (signal) => {
        try {
          if (signal.aborted || !isConsentActive(expectedGen)) return null
          const [local, legacy, remote] = await Promise.allSettled([
            desktop.isDesktop ? desktop.getLocalGatewayStatus() : null,
            credentialStore?.readBearer(),
            saved.usePairedRemote ? profiles.read() : undefined,
          ])
          if (signal.aborted || !isConsentActive(expectedGen)) return null
          if (local.status === 'fulfilled') gateway = local.value
          if (legacy.status === 'fulfilled' && credentialStore) saved = { ...saved, bearerToken: legacy.value ?? '' }
          if (remote.status === 'fulfilled') profile = remote.value
          if (!desktop.isDesktop && saved.runtimeMode === 'local') saved = { ...saved, runtimeMode: 'remote' }
          if (local.status === 'rejected' || legacy.status === 'rejected' || remote.status === 'rejected') {
            error = { key: 'errors.restoreLocalConnectionFailed' }
          }
          return await activate(signal, expectedGen)
        } finally {
          if (!signal.aborted && isConsentActive(expectedGen)) {
            credentialsRestored = true
            if (booting) {
              read()
              if (!booting) publish()
            }
          }
        }
      })
    },
    suspendForConsent() {
      suspended = true
      consentGeneration++
      intent.abort()
      intent = new AbortController()
      clearTimeout(bootTimer)
      bootTimer = undefined
      clearTimeout(reconnectGraceTimer)
      reconnectGraceTimer = undefined
      reconnectingNotice = false
      disconnect()
      gateway = null
      booting = true
      credentialsRestored = false
      error = null
      localGatewayError = null
      publish()
      return Promise.resolve()
    },
    setTheme(theme: Theme) {
      saved = { ...saved, theme }
      persist()
      publish()
    },
    async configure(input: Connection) {
      if (!isConsentActive()) return null
      const serverUrl = input.serverUrl.trim()
      const bearerToken = input.bearerToken.trim()
      try { gatewayOrigin(serverUrl) }
      catch { return t('errors.invalidGatewayUrl') }
      const expectedGen = consentGeneration
      return serialize(async (signal) => {
        if (signal.aborted || !isConsentActive(expectedGen)) return null
        try {
          if (bearerToken) new Headers({ Authorization: 'Bearer ' + bearerToken })
          await credentialStore?.writeBearer(bearerToken)
        } catch {
          return t('errors.saveBearerFailed')
        }
        if (signal.aborted || !isConsentActive(expectedGen)) return null
        saved = { ...saved, serverUrl, bearerToken, usePairedRemote: false, runtimeMode: 'remote' }
        error = null
        persist()
        disconnect()
        publish()
        return activate(signal, expectedGen)
      })
    },
    async switchMode(mode: RuntimeMode) {
      if (!isConsentActive()) return null
      if (mode === 'local' && !desktop.isDesktop) return t('errors.localModeRequiresMac')
      const expectedGen = consentGeneration
      const pending = serialize((signal) => activate(signal, expectedGen), true)
      saved = { ...saved, runtimeMode: mode }
      localGatewayError = null
      error = null
      persist()
      disconnect()
      publish()
      return pending
    },
    setLocalAllowLan(allowLan: boolean) {
      if (!isConsentActive()) return Promise.resolve(null)
      if (saved.allowLan === allowLan) return Promise.resolve(null)
      saved = { ...saved, allowLan }
      persist()
      if (saved.runtimeMode !== 'local') {
        publish()
        return Promise.resolve(null)
      }
      const expectedGen = consentGeneration
      const pending = serialize((signal) => activate(signal, expectedGen), true)
      disconnect()
      publish()
      return pending
    },
    installAgy() {
      if (!isConsentActive() || agyInstall.pending) return
      const expectedGen = consentGeneration
      agyInstall = { pending: true, progress: { key: 'errors.preparingAgyInstall' }, error: null }
      publish()
      return serialize(async (signal) => {
        if (signal.aborted || !isConsentActive(expectedGen)) return null
        if (!desktop.installAgy || saved.runtimeMode !== 'local') return t('errors.startLocalGatewayFirst')
        try {
          const info = await desktop.installAgy((progress) => {
            if (signal.aborted || !isConsentActive(expectedGen)) return
            agyInstall = { ...agyInstall, progress: { raw: progress } }
            publish()
          })
          if (signal.aborted || !isConsentActive(expectedGen)) return null
          gateway = info
          localGatewayError = null
          connect({ serverUrl: info.origin, bearerToken: info.bearerToken })
          return null
        } catch (failure) {
          if (!signal.aborted && isConsentActive(expectedGen) && gateway) {
            const current = await desktop.getLocalGatewayStatus().catch(() => gateway)
            if (!signal.aborted && isConsentActive(expectedGen) && !current) {
              disconnect()
              gateway = null
              localGatewayError = { key: 'errors.localGatewayManageFailed' }
              publish()
            }
          }
          return signal.aborted || !isConsentActive(expectedGen)
            ? null
            : typeof failure === 'string'
              ? failure
              : t('errors.installAgyFailed')
        }
      }).then((installError) => {
        agyInstall = { ...agyInstall, pending: false, error: installError ? { raw: installError } : null }
        publish()
        return installError
      })
    },
    async setupTailscale() {
      if (!desktop.setupTailscale || !gateway || saved.runtimeMode !== 'local') throw new Error(t('errors.startLocalGatewayFirst'))
      const previous = gateway.bearerToken
      const result = await desktop.setupTailscale()
      if (gateway?.bearerToken !== previous || saved.runtimeMode !== 'local') return
      gateway = result
      publish()
      if (result.tailscale?.status === 'error') throw result.tailscale.message ?? t('errors.tailscaleEnableFailed')
      if (result.tailscale?.authUrl) await openExternalUrl(result.tailscale.authUrl, desktop)
    },
    async pairRemote(rawBundle: string, deviceName: string) {
      if (!isConsentActive()) return null
      let bundle: ReturnType<typeof parsePairingInput>
      try { bundle = parsePairingInput(rawBundle) }
      catch (failure) { return failure instanceof Error ? failure.message : t('pairing.error.invalidBundle') }
      const expectedGen = consentGeneration
      return serialize(async (signal) => {
        if (signal.aborted || !isConsentActive(expectedGen)) return null
        let redeemed: Awaited<ReturnType<typeof redeemPairingCode>>
        try { redeemed = await redeemPairingCode(bundle.url, bundle.code, deviceName, signal) }
        catch (failure) {
          return signal.aborted || !isConsentActive(expectedGen)
            ? null
            : failure instanceof Error
              ? failure.message
              : t('pairing.error.pairFailed')
        }
        if (signal.aborted || !isConsentActive(expectedGen)) return null
        const next = {
          origin: bundle.url, label: bundle.label, deviceId: redeemed.deviceId, role: redeemed.role, bearer: redeemed.bearerToken,
        }
        try { await profiles.write(next) }
        catch { return t('errors.savePairingCredentialsFailed') }
        if (signal.aborted || !isConsentActive(expectedGen)) return null
        profile = next
        revokedProfile = undefined
        saved = { ...saved, usePairedRemote: true, runtimeMode: 'remote' }
        error = null
        persist()
        disconnect()
        publish()
        return activate(signal, expectedGen)
      })
    },
    unpairRemote() {
      return serialize(async (signal) => {
        try { await profiles.delete() }
        catch { return t('errors.deletePairingCredentialsFailed') }
        profile = null
        revokedProfile = undefined
        if (signal.aborted) return null
        if (saved.runtimeMode === 'local') {
          publish()
          return null
        }
        disconnect()
        error = null
        publish()
        return activate(signal)
      })
    },
    openExternalUrl: (url: string) => openExternalUrl(url, desktop),
    refreshAfterAgyAuth: () => runtime?.refreshCapabilities(),
    ...navigation.actions,
    async respondCard(input: CardRespondRequest): Promise<CardRespondResult> {
      if (!runtime || runtime.snapshot().status !== 'connected') {
        return { ok: false, conflict: false, error: t('errors.nav.gatewayUnavailable') }
      }
      return runtime.respondCard(input)
    },
    taskPage: (version: number, offset: number, signal: AbortSignal, sessionId?: string) => connectionFor(version).api.taskPanel(offset, signal, sessionId),
    upload: (version: number, file: File, signal: AbortSignal) => connectionFor(version).api.upload(file, signal),
    attachment: (version: number, path: string, signal?: AbortSignal, preview = false) => connectionFor(version).api.attachment(path, signal, preview),
    async consolidateMemory(version: number) {
      const connection = connectionFor(version)
      const { memory, completed } = await connection.api.consolidateMemory()
      connection.signal.throwIfAborted()
      connection.updateMemory(memory)
      return completed
    },
    async forgetMemory(version: number, id: string) {
      const connection = connectionFor(version)
      const memory = await connection.api.forgetMemory(id)
      if (!connection.signal.aborted) connection.updateMemory(memory)
    },
    async loadMemory(version: number, signal: AbortSignal) {
      const connection = connectionFor(version)
      const memory = await connection.api.memory(signal)
      if (!signal.aborted && !connection.signal.aborted) connection.updateMemory(memory)
    },
    dispose() {
      if (disposed) return
      disposed = true
      stopI18n()
      if (storageListenerAttached && typeof globalThis.window?.removeEventListener === 'function') {
        storageListenerAttached = false
        globalThis.window.removeEventListener('storage', handleStorage)
      }
      clearTimeout(bootTimer)
      bootTimer = undefined
      clearTimeout(reconnectGraceTimer)
      reconnectGraceTimer = undefined
      intent.abort()
      disconnect()
      listeners.clear()
    },
  }
}

export const conversationStore = createConversationStore(desktopRuntime(), () => dataConsentStore.snapshot().status === 'accepted')
