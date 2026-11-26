import { nativeCredentials } from './native/credentials.ts'

export type Connection = { serverUrl: string; bearerToken: string }
export type Preferences = Connection & { activeSessionId: string | null; sidebarCollapsed: boolean }

const storageKey = 'hachimi.preferences'
export const credentialStore = nativeCredentials()

function defaultConnection(): Connection {
  return {
    serverUrl: String(import.meta.env.VITE_HACHIMI_SERVER_URL ?? ''),
    bearerToken: credentialStore ? '' : String(import.meta.env.VITE_HACHIMI_BEARER_TOKEN ?? ''),
  }
}

export function loadPreferences(): Preferences {
  const defaults = { ...defaultConnection(), activeSessionId: null, sidebarCollapsed: false }
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    if (!stored || typeof stored !== 'object') return defaults
    return {
      serverUrl: 'serverUrl' in stored && typeof stored.serverUrl === 'string' ? stored.serverUrl : defaults.serverUrl,
      bearerToken: !credentialStore && 'bearerToken' in stored && typeof stored.bearerToken === 'string'
        ? stored.bearerToken : defaults.bearerToken,
      activeSessionId: 'activeSessionId' in stored && typeof stored.activeSessionId === 'string' ? stored.activeSessionId : null,
      sidebarCollapsed: 'sidebarCollapsed' in stored && stored.sidebarCollapsed === true,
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

export function gatewayOrigin(serverUrl: string) {
  const url = new URL(serverUrl.trim() || location.origin)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash) throw new Error('请输入网关的 HTTP 或 HTTPS 地址')
  return url.origin
}
