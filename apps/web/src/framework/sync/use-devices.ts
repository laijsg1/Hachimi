import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { useI18n } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import type { ScopedConnection } from '../storage.ts'
import { createPairingCode, fetchDevices, revokeDevice } from './pairing-api.ts'
import type { DeviceInfo, PairingCode, PairingInput } from './pairing-api.ts'

type PairingTarget = { lanOrigin: string | null; tailscaleOrigin: string | null; remoteOrigin?: string | null }
const initial = {
  devices: [] as DeviceInfo[], loading: false, errorKey: null as MessageKey | null, revokingId: null as string | null,
  pairingCode: null as PairingCode | null, creatingPairing: false,
}

function createDevicesState(connection: ScopedConnection, target: PairingTarget) {
  let state = initial
  let life: AbortController | undefined
  let pairingRevision = 0
  const listeners = new Set<() => void>()

  function update(change: Partial<typeof initial>) {
    state = { ...state, ...change }
    for (const listener of listeners) listener()
  }

  async function refresh() {
    const signal = life?.signal
    if (!signal || signal.aborted || state.loading || state.revokingId !== null) return
    update({ loading: true, errorKey: null })
    try {
      const { devices } = await fetchDevices(connection, signal)
      if (!signal.aborted) update({ devices })
    } catch {
      if (!signal.aborted) update({ errorKey: 'pairing.devices.error.loadFailed' })
    } finally {
      if (!signal.aborted) update({ loading: false })
    }
  }

  return {
    activate() {
      const controller = new AbortController()
      life = controller
      state = initial
      const stop = () => controller.abort()
      connection.signal?.addEventListener('abort', stop, { once: true, signal: controller.signal })
      if (connection.signal?.aborted) stop()
      else void refresh()
      return stop
    },
    reset() {
      life?.abort()
      life = undefined
      update(initial)
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    snapshot: () => state,
    refresh,
    async revoke(id: string) {
      const signal = life?.signal
      if (!signal || signal.aborted || state.loading || state.revokingId !== null) return false
      update({ revokingId: id, errorKey: null })
      try {
        await revokeDevice(connection, id, signal)
        if (signal.aborted) return false
        update({ devices: state.devices.filter((device) => device.id !== id) })
        return true
      } catch {
        if (!signal.aborted) update({ errorKey: 'pairing.devices.error.revokeFailed' })
        return false
      } finally {
        if (!signal.aborted) update({ revokingId: null })
      }
    },
    async createPairing(input: PairingInput = {}) {
      const signal = life?.signal
      if (!signal || signal.aborted || state.creatingPairing) return
      const url = input.url ?? target.tailscaleOrigin ?? target.lanOrigin ?? target.remoteOrigin
      if (!url || (url !== target.lanOrigin && url !== target.tailscaleOrigin && url !== target.remoteOrigin)) {
        update({ errorKey: 'pairing.devices.error.networkRequired' })
        return
      }
      const revision = ++pairingRevision
      update({ creatingPairing: true, pairingCode: null, errorKey: null })
      try {
        const pairingCode = await createPairingCode(connection, { ...input, url }, signal)
        if (signal.aborted || revision !== pairingRevision) return
        update({ pairingCode })
        return pairingCode
      } catch {
        if (!signal.aborted && revision === pairingRevision) update({ errorKey: 'pairing.devices.error.createFailed' })
      } finally {
        if (!signal.aborted) update({ creatingPairing: false })
      }
    },
    clearPairingCode() {
      pairingRevision++
      update({ pairingCode: null })
    },
  }
}

export function useDevices(
  { serverUrl, bearerToken, signal, onUnauthorized }: ScopedConnection,
  connected: boolean,
  { lanOrigin, tailscaleOrigin, remoteOrigin }: PairingTarget = { lanOrigin: null, tailscaleOrigin: null },
) {
  const { t } = useI18n()
  const bridge = useMemo(
    () => createDevicesState({ serverUrl, bearerToken, signal, onUnauthorized }, { lanOrigin, tailscaleOrigin, remoteOrigin }),
    [serverUrl, bearerToken, signal, onUnauthorized, lanOrigin, tailscaleOrigin, remoteOrigin],
  )
  useEffect(() => {
    if (!connected) {
      bridge.reset()
      return
    }
    return bridge.activate()
  }, [bridge, connected])
  const snapshot = useSyncExternalStore(bridge.subscribe, bridge.snapshot, bridge.snapshot)
  return {
    devices: snapshot.devices,
    loading: snapshot.loading,
    revokingId: snapshot.revokingId,
    pairingCode: snapshot.pairingCode,
    creatingPairing: snapshot.creatingPairing,
    error: snapshot.errorKey ? t(snapshot.errorKey) : null,
    refresh: bridge.refresh, revoke: bridge.revoke, createPairing: bridge.createPairing,
    clearPairingCode: bridge.clearPairingCode,
  }
}
