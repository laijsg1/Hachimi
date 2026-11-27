import type { MemoryKey, MemoryPatchRequest, PermissionDecision, PrimaryMessageRequest, SessionConfigPatch, TurnV2 } from '@hachimi/protocol'
import { desktopRuntime, openExternalUrl } from '../native/desktop-runtime.ts'
import type { LocalGatewayInfo, RemoteProfileSecret } from '../native/desktop-runtime.ts'
import { credentialStore, gatewayOrigin, loadPreferences, remoteProfileStorage, savePreferences } from '../storage.ts'
import type { Connection, RuntimeMode, ScopedConnection, Theme } from '../storage.ts'
import { GatewayError } from './gateway-api.ts'
import { parsePairingInput, redeemPairingCode } from './pairing-api.ts'
import { createWorkbenchReplica } from './workbench-replica.ts'

const empty = {
  status: 'unconfigured', capabilities: null, session: null, activeTasks: [], activeTasksTotal: 0, permissions: [],
  config: null, memory: null, memoryRevision: 0, messages: [], oldestLoadedSeq: 0, viewingHistory: false,
  dots: {}, replyPreviews: {}, receipts: [], paging: false, taskRevision: 0, remindersRevision: 0, routinesRevision: 0, heartbeatRevision: 0, appsRevision: 0,
} satisfies ReturnType<ReturnType<typeof createWorkbenchReplica>['snapshot']>

function errorMessage(error: unknown) {
  if (error instanceof GatewayError) {
    if (error.status === 401) return '请检查 Bearer Token 后重新连接'
    if (error.status === 410) return '这项确认已过期'
    if (error.status === 409) return '当前状态已更新，请查看后重试'
    if (error.status === 404) return '任务或确认已失效'
  }
  return '网关暂时无法完成请求'
}

const revokedMessage = '设备授权已失效，请重新配对'
const noConnection: ScopedConnection = { serverUrl: '', bearerToken: '' }
const localError = '无法管理本地网关，请检查 Node.js 和网关安装'

export function createConversationStore(desktop = desktopRuntime()) {
  const profiles = remoteProfileStorage(desktop)
  let saved = loadPreferences(desktop.isDesktop)
  let profile: RemoteProfileSecret | null | undefined
  let gateway: LocalGatewayInfo | null = null
  let localGatewayError: string | null = null
  let localTimer: ReturnType<typeof setTimeout> | undefined
  let revokedProfile: string | undefined
  let connection = noConnection
  let runtime: ReturnType<typeof createWorkbenchReplica> | undefined
  let connectionGeneration = 0
  let gatewayVersion = 0
  let primaryRoute = 0
  let error: string | null = null
  let submitting = false
  let intent = new AbortController()
  let queue = Promise.resolve()
  const listeners = new Set<() => void>()

  function read() {
    const remoteProfile = profile && saved.usePairedRemote
      ? { serverUrl: profile.origin, deviceId: profile.deviceId, label: profile.label, role: profile.role } : null
    const authRevoked = saved.runtimeMode === 'remote' && remoteProfile !== null && remoteProfile.deviceId === revokedProfile
    const localGateway = {
      running: gateway !== null, allowLan: gateway?.allowLan ?? saved.allowLan, agyPath: gateway?.agyPath ?? null,
      lanOrigin: gateway?.lanOrigin ?? null, tailscaleOrigin: gateway?.tailscaleOrigin ?? null,
      tailscale: gateway?.tailscale ?? null, error: localGatewayError,
    }
    const { serverUrl, bearerToken } = connection
    return {
      preferences: { serverUrl, bearerToken, theme: saved.theme }, connection,
      manualConnection: { serverUrl: saved.serverUrl, bearerToken: saved.bearerToken },
      isDesktop: desktop.isDesktop, runtimeMode: saved.runtimeMode, remoteProfile, localGateway,
      authRevoked, connectionGeneration, error: authRevoked ? revokedMessage : error, submitting, gatewayVersion, primaryRoute,
      ...(runtime?.snapshot() ?? empty),
    }
  }

  let view = read()

  function publish() {
    view = read()
    for (const listener of listeners) listener()
  }

  function persist() {
    if (!savePreferences(saved)) error = '无法保存本机设置'
  }

  function disconnect() {
    clearTimeout(localTimer)
    runtime?.close()
    runtime = undefined
    connection = noConnection
    gatewayVersion++
    submitting = false
  }

  function watchLocal(signal: AbortSignal) {
    localTimer = setTimeout(async () => {
      try {
        const status = await desktop.getLocalGatewayStatus()
        if (signal.aborted) return
        if (!status || status.bearerToken !== gateway?.bearerToken) {
          disconnect()
          gateway = status
          localGatewayError = '本地网关已退出，请重新启动'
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
    const origin = gatewayOrigin(next.serverUrl)
    disconnect()
    connection = next
    if (next.bearerToken) {
      const onUnauthorized = paired && (() => {
        if (connection.onUnauthorized !== onUnauthorized) return
        revokedProfile = paired.deviceId
        disconnect()
        publish()
      })
      runtime = createWorkbenchReplica(origin, next.bearerToken, publish, onUnauthorized)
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

  async function stopLocal() {
    if (!gateway) return
    await desktop.stopLocalGateway()
    gateway = null
    localGatewayError = null
  }

  async function activateRemote(signal: AbortSignal) {
    await stopLocal()
    if (saved.usePairedRemote && profile === undefined) profile = await profiles.read()
    if (signal.aborted) return
    if (saved.usePairedRemote && profile) {
      connect({ serverUrl: profile.origin, bearerToken: profile.deviceId === revokedProfile ? '' : profile.bearer }, profile)
    } else connect({ serverUrl: saved.serverUrl, bearerToken: saved.bearerToken })
  }

  async function activateLocal(signal: AbortSignal) {
    if (gateway && gateway.allowLan !== saved.allowLan) await stopLocal()
    if (signal.aborted) return
    gateway = await desktop.startLocalGateway(saved.allowLan)
    if (signal.aborted) return
    localGatewayError = null
    connect({ serverUrl: gateway.origin, bearerToken: gateway.bearerToken })
  }

  async function activate(signal: AbortSignal) {
    try {
      if (saved.runtimeMode === 'local') await activateLocal(signal)
      else await activateRemote(signal)
      return null
    } catch {
      if (signal.aborted) return null
      if (saved.runtimeMode === 'local' || gateway) {
        localGatewayError = localError
        publish()
        return localError
      }
      error = '无法恢复连接，请检查网关设置和系统钥匙串'
      publish()
      return error
    }
  }

  async function act(work: (connection: NonNullable<typeof runtime>) => Promise<void>, send = false) {
    const connection = runtime
    if (!connection || view.status !== 'connected' || (send && submitting)) return false
    if (send) submitting = true
    error = null
    publish()
    try {
      await work(connection)
      return connection === runtime
    } catch (failure) {
      if (connection === runtime) error = errorMessage(failure)
      return false
    } finally {
      if (connection === runtime) {
        if (send) submitting = false
        publish()
      }
    }
  }

  function connectionFor(version: number) {
    if (!runtime || version !== gatewayVersion) throw new Error('网关已切换')
    return runtime
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    snapshot: () => view,
    restoreCredentials() {
      return serialize(async (signal) => {
        const [local, legacy, remote] = await Promise.allSettled([
          desktop.isDesktop ? desktop.getLocalGatewayStatus() : null,
          credentialStore?.readBearer(),
          saved.usePairedRemote ? profiles.read() : undefined,
        ])
        if (local.status === 'fulfilled') gateway = local.value
        if (legacy.status === 'fulfilled' && credentialStore) saved = { ...saved, bearerToken: legacy.value ?? '' }
        if (remote.status === 'fulfilled') profile = remote.value
        if (signal.aborted) return null
        if (!desktop.isDesktop && saved.runtimeMode === 'local') saved = { ...saved, runtimeMode: 'remote' }
        if (local.status === 'rejected' || legacy.status === 'rejected' || remote.status === 'rejected') {
          error = '无法恢复本机连接，请检查网关设置和系统钥匙串'
        }
        return activate(signal)
      })
    },
    openPrimary() {
      primaryRoute++
      if (view.viewingHistory) void act((connection) => connection.browse(true))
      else publish()
    },
    setTheme(theme: Theme) {
      saved = { ...saved, theme }
      persist()
      publish()
    },
    async configure(input: Connection) {
      const serverUrl = input.serverUrl.trim()
      const bearerToken = input.bearerToken.trim()
      try { gatewayOrigin(serverUrl) }
      catch { return '请输入有效网关地址。远程网关必须使用 HTTPS。' }
      return serialize(async (signal) => {
        try {
          if (bearerToken) new Headers({ Authorization: 'Bearer ' + bearerToken })
          await credentialStore?.writeBearer(bearerToken)
        } catch {
          return '无法保存 Bearer Token，请检查格式或系统钥匙串'
        }
        saved = { ...saved, serverUrl, bearerToken, usePairedRemote: false, runtimeMode: signal.aborted ? saved.runtimeMode : 'remote' }
        error = null
        persist()
        if (signal.aborted) return null
        disconnect()
        publish()
        return activate(signal)
      })
    },
    async switchMode(mode: RuntimeMode) {
      if (mode === 'local' && !desktop.isDesktop) return '本地模式需要 Mac 客户端'
      const pending = serialize(activate, true)
      saved = { ...saved, runtimeMode: mode }
      error = null
      persist()
      disconnect()
      publish()
      return pending
    },
    setLocalAllowLan(allowLan: boolean) {
      if (saved.allowLan === allowLan) return Promise.resolve(null)
      saved = { ...saved, allowLan }
      persist()
      if (saved.runtimeMode !== 'local') {
        publish()
        return Promise.resolve(null)
      }
      const pending = serialize(activate, true)
      disconnect()
      publish()
      return pending
    },
    installAgy(onProgress: (message: string) => void) {
      return serialize(async (signal) => {
        if (!desktop.installAgy || saved.runtimeMode !== 'local') return '请先启动 Mac 本机网关'
        try {
          const info = await desktop.installAgy(onProgress)
          if (signal.aborted) return null
          gateway = info
          localGatewayError = null
          connect({ serverUrl: info.origin, bearerToken: info.bearerToken })
          return null
        } catch (failure) {
          if (!signal.aborted && gateway) {
            const current = await desktop.getLocalGatewayStatus().catch(() => gateway)
            if (!signal.aborted && !current) {
              disconnect()
              gateway = null
              localGatewayError = localError
              publish()
            }
          }
          return signal.aborted ? null : typeof failure === 'string' ? failure : '无法安装 agy'
        }
      })
    },
    async setupTailscale() {
      if (!desktop.setupTailscale || !gateway || saved.runtimeMode !== 'local') throw new Error('请先启动 Mac 本机网关')
      const previous = gateway.bearerToken
      const result = await desktop.setupTailscale()
      if (gateway?.bearerToken !== previous || saved.runtimeMode !== 'local') return
      gateway = result
      publish()
      if (result.tailscale?.status === 'error') throw result.tailscale.message ?? '无法启用 Tailscale'
      if (result.tailscale?.authUrl) await openExternalUrl(result.tailscale.authUrl, desktop)
    },
    async pairRemote(rawBundle: string, deviceName: string) {
      let bundle: ReturnType<typeof parsePairingInput>
      try { bundle = parsePairingInput(rawBundle) }
      catch (failure) { return failure instanceof Error ? failure.message : '配对信息无效' }
      return serialize(async (signal) => {
        let redeemed: Awaited<ReturnType<typeof redeemPairingCode>>
        try { redeemed = await redeemPairingCode(bundle.url, bundle.code, deviceName, signal) }
        catch (failure) { return signal.aborted ? null : failure instanceof Error ? failure.message : '配对失败' }
        if (signal.aborted) return null
        const next = {
          origin: bundle.url, label: bundle.label, deviceId: redeemed.deviceId, role: redeemed.role, bearer: redeemed.bearerToken,
        }
        try { await profiles.write(next) }
        catch { return '无法保存设备配对凭据' }
        profile = next
        revokedProfile = undefined
        saved = { ...saved, usePairedRemote: true, runtimeMode: signal.aborted ? saved.runtimeMode : 'remote' }
        error = null
        persist()
        if (signal.aborted) return null
        disconnect()
        publish()
        return activate(signal)
      })
    },
    unpairRemote() {
      return serialize(async (signal) => {
        try { await profiles.delete() }
        catch { return '无法移除设备配对凭据' }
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
    browse: (latest = false) => act((connection) => connection.browse(latest)),
    send: (input: Omit<PrimaryMessageRequest, 'localId'>) => act((connection) => connection.send(input), true),
    stop: (task: TurnV2, instruction?: string) => act((connection) => connection.taskAction(task, instruction)),
    resolve: (id: string, decision: PermissionDecision) => act((connection) => connection.resolve(id, decision)),
    patchConfig: (input: SessionConfigPatch) => act((connection) => connection.patchConfig(input)),
    taskPage: (version: number, offset: number, signal: AbortSignal) => connectionFor(version).api.tasks(offset, signal),
    upload: (version: number, file: File, signal: AbortSignal) => connectionFor(version).api.upload(file, signal),
    attachment: (version: number, path: string, signal?: AbortSignal) => connectionFor(version).api.attachment(path, signal),
    async loadMemory(version: number, signal: AbortSignal) {
      const connection = connectionFor(version)
      const memory = await connection.api.memory(signal)
      if (!signal.aborted && !connection.signal.aborted) connection.updateMemory(memory)
    },
    async saveMemory(version: number, key: MemoryKey, patch: MemoryPatchRequest, signal: AbortSignal) {
      const connection = connectionFor(version)
      const memory = await connection.api.patchMemory(key, patch, signal)
      if (!signal.aborted && !connection.signal.aborted) connection.updateMemory(memory)
      return memory
    },
  }
}

export const conversationStore = createConversationStore()
