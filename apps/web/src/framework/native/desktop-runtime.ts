import type { SupportedLocale, VpsProvisionRequest, VpsProvisionStage } from '@hachimi/protocol'
import { t } from '../i18n/index.ts'
import { inTauri } from './platform.ts'

export type RemoteProfileSecret = {
  origin: string
  deviceId: string
  bearer: string
  label: string
  role: 'owner' | 'device'
}

export type TailscaleStatus = {
  status: 'not_installed' | 'needs_login' | 'configuring' | 'ready' | 'error'
  authUrl?: string | null
  httpsOrigin?: string | null
  message?: string | null
}

export type LocalGatewayInfo = {
  origin: string
  bearerToken: string
  port: number
  allowLan: boolean
  agyPath: string | null
  lanOrigin: string | null
  tailscaleOrigin: string | null
  tailscale?: TailscaleStatus | null
  workspaceDir: string
}

export interface DesktopRuntime {
  isDesktop: boolean
  startLocalGateway(allowLan: boolean): Promise<LocalGatewayInfo>
  installAgy?(onProgress: (message: string) => void): Promise<LocalGatewayInfo>
  setupTailscale?(): Promise<LocalGatewayInfo>
  provisionVps?(request: VpsProvisionRequest, onProgress: (stage: VpsProvisionStage) => void): Promise<string>
  pickDirectory?(): Promise<string | null>
  pickSshKey?(): Promise<string | null>
  saveDownloadFile?(fileName: string, bytesBase64: string): Promise<string | null>
  stopLocalGateway(): Promise<void>
  getLocalGatewayStatus(): Promise<LocalGatewayInfo | null>
  readRemoteProfile(): Promise<RemoteProfileSecret | null>
  writeRemoteProfile(profile: RemoteProfileSecret): Promise<void>
  deleteRemoteProfile(): Promise<void>
  openExternalUrl(url: string): Promise<void>
  setLocale?(locale: SupportedLocale): Promise<void>
}

declare global {
  var __HACHIMI_DESKTOP_RUNTIME__: DesktopRuntime | undefined
}

async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!inTauri()) throw new Error(t('errors.desktopRequired'))
  return (await import('@tauri-apps/api/core')).invoke<T>(command, args)
}

async function invokeWithProgress<Result, Progress>(
  command: string, onProgress: (message: Progress) => void, args: Record<string, unknown> = {},
): Promise<Result> {
  const { Channel } = await import('@tauri-apps/api/core')
  const progress = new Channel<Progress>(onProgress)
  try { return await invoke<Result>(command, { ...args, progress }) }
  finally { progress.onmessage = () => undefined }
}

export function desktopRuntime(): DesktopRuntime {
  return globalThis.__HACHIMI_DESKTOP_RUNTIME__ ?? {
    isDesktop: inTauri(),
    startLocalGateway: (allowLan) => invoke('start_local_gateway', { allowLan }),
    installAgy: (onProgress) => invokeWithProgress('install_agy', onProgress),
    setupTailscale: () => invoke('setup_tailscale'),
    provisionVps: (request, onProgress) => invokeWithProgress('provision_vps', onProgress, { request }),
    pickDirectory: () => invoke('pick_directory'),
    pickSshKey: () => invoke('pick_ssh_key'),
    saveDownloadFile: (fileName, bytesBase64) => inTauri() ? invoke<string>('save_download_file', { fileName, bytesBase64 }) : Promise.resolve(null),
    stopLocalGateway: () => invoke('stop_local_gateway'),
    getLocalGatewayStatus: () => invoke('get_local_gateway_status'),
    readRemoteProfile: () => invoke('read_remote_profile'),
    writeRemoteProfile: (profile) => invoke('write_remote_profile', { profile }),
    deleteRemoteProfile: () => invoke('delete_remote_profile'),
    openExternalUrl: (url) => invoke('open_external_url', { url }),
    setLocale: (locale) => inTauri() ? invoke<void>('set_locale', { locale }).catch(() => undefined) : Promise.resolve(),
  }
}

export function isDesktopRuntime() {
  return desktopRuntime().isDesktop
}

export async function saveDownloadFile(fileName: string, bytesBase64: string): Promise<string | null> {
  const runtime = desktopRuntime()
  if (!runtime.isDesktop) return null
  if (runtime.saveDownloadFile) return runtime.saveDownloadFile(fileName, bytesBase64)
  if (!inTauri()) return null
  return invoke<string>('save_download_file', { fileName, bytesBase64 })
}
