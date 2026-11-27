import { nativeCredentials, nativeProfileCredentials } from './native/credentials.ts'
import type { DesktopRuntime, RemoteProfileSecret } from './native/desktop-runtime.ts'
import { gatewayOrigin } from './gateway-origin.ts'

export type Connection = { serverUrl: string; bearerToken: string }
export type ScopedConnection = Connection & { signal?: AbortSignal; onUnauthorized?: () => void }
export { gatewayOrigin } from './gateway-origin.ts'

export type Theme = 'light' | 'dark' | 'system'
export type RuntimeMode = 'local' | 'remote'
export type RemoteProfile = Omit<RemoteProfileSecret, 'origin' | 'bearer'> & { serverUrl: string }
export type Preferences = Connection & { theme: Theme }
export type StoredPreferences = Preferences & { runtimeMode: RuntimeMode; allowLan: boolean; usePairedRemote: boolean }

const storageKey = 'hachimi.preferences'
const profileKey = 'hachimi.remote-profile'
export const credentialStore = nativeCredentials()

function defaultConnection(): Connection {
  return {
    serverUrl: String(import.meta.env.VITE_HACHIMI_SERVER_URL ?? ''),
    bearerToken: credentialStore ? '' : String(import.meta.env.VITE_HACHIMI_BEARER_TOKEN ?? ''),
  }
}

export function loadPreferences(isDesktop = false): StoredPreferences {
  const connection = defaultConnection()
  const defaults: StoredPreferences = {
    ...connection, theme: 'system', runtimeMode: isDesktop && !connection.serverUrl && !connection.bearerToken ? 'local' : 'remote',
    allowLan: false, usePairedRemote: true,
  }
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    if (!stored || typeof stored !== 'object') return defaults
    return {
      serverUrl: 'serverUrl' in stored && typeof stored.serverUrl === 'string' ? stored.serverUrl : defaults.serverUrl,
      bearerToken: !credentialStore && 'bearerToken' in stored && typeof stored.bearerToken === 'string'
        ? stored.bearerToken : defaults.bearerToken,
      theme: 'theme' in stored && (stored.theme === 'light' || stored.theme === 'dark') ? stored.theme : 'system',
      runtimeMode: 'runtimeMode' in stored && stored.runtimeMode === 'local' ? 'local' : 'remote',
      allowLan: 'allowLan' in stored && stored.allowLan === true,
      usePairedRemote: !('usePairedRemote' in stored) || stored.usePairedRemote !== false,
    }
  } catch {
    return defaults
  }
}

export function savePreferences(preferences: StoredPreferences) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(credentialStore ? { ...preferences, bearerToken: undefined } : preferences))
  } catch {
    return false
  }
  return true
}

function validateProfile(value: unknown): RemoteProfileSecret {
  if (!value || typeof value !== 'object' || !('origin' in value) || typeof value.origin !== 'string'
    || value.origin !== gatewayOrigin(value.origin) || !('deviceId' in value) || typeof value.deviceId !== 'string'
    || !value.deviceId || !('bearer' in value) || typeof value.bearer !== 'string' || !value.bearer
    || !('label' in value) || typeof value.label !== 'string' || !('role' in value)
    || (value.role !== 'device' && value.role !== 'owner')) throw new Error('配对凭据无效')
  new Headers({ Authorization: 'Bearer ' + value.bearer })
  return { origin: value.origin, deviceId: value.deviceId, bearer: value.bearer, label: value.label, role: value.role }
}

export function remoteProfileStorage(desktop: DesktopRuntime) {
  const native = nativeProfileCredentials()
  return {
    async read() {
      if (desktop.isDesktop) {
        const profile = await desktop.readRemoteProfile()
        return profile === null ? null : validateProfile(profile)
      }
      const value = native ? await native.read() : globalThis.localStorage?.getItem(profileKey)
      return value == null ? null : validateProfile(JSON.parse(value))
    },
    async write(profile: RemoteProfileSecret) {
      const valid = validateProfile(profile)
      if (desktop.isDesktop) await desktop.writeRemoteProfile(valid)
      else if (native) await native.write(JSON.stringify(valid))
      else localStorage.setItem(profileKey, JSON.stringify(valid))
    },
    async delete() {
      if (desktop.isDesktop) await desktop.deleteRemoteProfile()
      else if (native) await native.write('')
      else localStorage.removeItem(profileKey)
    },
  }
}
