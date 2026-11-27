import { inTauri } from './platform.ts'

export type RemoteProfileSecret = {
  origin: string
  deviceId: string
  bearer: string
  label: string
  role: 'owner' | 'device'
}

export type LocalGatewayInfo = {
  origin: string
  bearerToken: string
  port: number
  allowLan: boolean
  agyPath: string | null
  lanOrigin: string | null
  tailscaleOrigin: string | null
  workspaceDir: string
}

export interface DesktopRuntime {
  isDesktop: boolean
  startLocalGateway(allowLan: boolean): Promise<LocalGatewayInfo>
  stopLocalGateway(): Promise<void>
  getLocalGatewayStatus(): Promise<LocalGatewayInfo | null>
  readRemoteProfile(): Promise<RemoteProfileSecret | null>
  writeRemoteProfile(profile: RemoteProfileSecret): Promise<void>
  deleteRemoteProfile(): Promise<void>
  openExternalUrl(url: string): Promise<void>
}

declare global {
  var __HACHIMI_DESKTOP_RUNTIME__: DesktopRuntime | undefined
}

async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!inTauri()) throw new Error('此操作需要 Mac 客户端')
  return (await import('@tauri-apps/api/core')).invoke<T>(command, args)
}

export function desktopRuntime(): DesktopRuntime {
  return globalThis.__HACHIMI_DESKTOP_RUNTIME__ ?? {
    isDesktop: inTauri(),
    startLocalGateway: (allowLan) => invoke('start_local_gateway', { allowLan }),
    stopLocalGateway: () => invoke('stop_local_gateway'),
    getLocalGatewayStatus: () => invoke('get_local_gateway_status'),
    readRemoteProfile: () => invoke('read_remote_profile'),
    writeRemoteProfile: (profile) => invoke('write_remote_profile', { profile }),
    deleteRemoteProfile: () => invoke('delete_remote_profile'),
    openExternalUrl: (url) => invoke('open_external_url', { url }),
  }
}

export async function openExternalUrl(value: string, desktop = desktopRuntime()) {
  const invalid = '只能打开有效的 HTTPS 链接'
  if (!value.startsWith('https://') || /[\s\p{Cc}\\]/u.test(value)) throw new Error(invalid)
  let url: URL
  try { url = new URL(value) }
  catch { throw new Error(invalid) }
  if (!url.hostname || url.username || url.password) throw new Error(invalid)
  if (desktop.isDesktop) await desktop.openExternalUrl(url.href)
  else globalThis.open(url.href, '_blank', 'noopener,noreferrer')
}
