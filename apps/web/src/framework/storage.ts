import { nativeCredentials } from './native/credentials.ts'

export type Connection = { serverUrl: string; bearerToken: string }
export { gatewayOrigin } from './gateway-origin.ts'

export type Theme = 'light' | 'dark' | 'system'
export type Preferences = Connection & { railExpanded: boolean; theme: Theme }

const storageKey = 'hachimi.preferences'
export const credentialStore = nativeCredentials()

function defaultConnection(): Connection {
  return {
    serverUrl: String(import.meta.env.VITE_HACHIMI_SERVER_URL ?? ''),
    bearerToken: credentialStore ? '' : String(import.meta.env.VITE_HACHIMI_BEARER_TOKEN ?? ''),
  }
}

export function loadPreferences(): Preferences {
  const defaults: Preferences = { ...defaultConnection(), railExpanded: false, theme: 'system' }
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    if (!stored || typeof stored !== 'object') return defaults
    return {
      serverUrl: 'serverUrl' in stored && typeof stored.serverUrl === 'string' ? stored.serverUrl : defaults.serverUrl,
      bearerToken: !credentialStore && 'bearerToken' in stored && typeof stored.bearerToken === 'string'
        ? stored.bearerToken : defaults.bearerToken,
      railExpanded: 'railExpanded' in stored && stored.railExpanded === true,
      theme: 'theme' in stored && (stored.theme === 'light' || stored.theme === 'dark') ? stored.theme : 'system',
    }
  } catch {
    return defaults
  }
}

export function savePreferences(preferences: Preferences) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(credentialStore ? { ...preferences, bearerToken: undefined } : preferences))
  } catch {
    return false
  }
  return true
}
