import type { MemoryKey, MemoryPatchRequest, PermissionDecision, PrimaryMessageRequest, SessionConfigPatch, TurnV2 } from '@hachimi/protocol'
import { credentialStore, gatewayOrigin, loadPreferences, savePreferences } from '../storage.ts'
import type { Connection, Theme } from '../storage.ts'
import { GatewayError } from './gateway-api.ts'
import { createWorkbenchReplica } from './workbench-replica.ts'

const empty = {
  status: 'unconfigured', capabilities: null, session: null, activeTasks: [], activeTasksTotal: 0, permissions: [],
  config: null, memory: null, memoryRevision: 0, messages: [], oldestLoadedSeq: 0, viewingHistory: false,
  dots: {}, receipts: [], paging: false, taskRevision: 0, routinesRevision: 0, heartbeatRevision: 0,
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

function createConversationStore() {
  let preferences = loadPreferences()
  let runtime: ReturnType<typeof createWorkbenchReplica> | undefined
  let gatewayVersion = 0
  let primaryRoute = 0
  let error: string | null = null
  let submitting = false
  const listeners = new Set<() => void>()

  function read() {
    return { preferences, error, submitting, gatewayVersion, primaryRoute, ...(runtime?.snapshot() ?? empty) }
  }

  let view = read()

  function publish() {
    view = read()
    for (const listener of listeners) listener()
  }

  function persist() {
    if (!savePreferences(preferences)) error = '无法保存本机设置'
  }

  function connect(origin: string) {
    runtime?.close()
    runtime = preferences.bearerToken ? createWorkbenchReplica(origin, preferences.bearerToken, publish) : undefined
    gatewayVersion++
    submitting = false
    publish()
  }

  try {
    connect(gatewayOrigin(preferences.serverUrl))
  } catch {
    error = '远程网关必须使用 HTTPS'
    publish()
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
    async restoreCredentials() {
      if (!credentialStore) return
      try {
        preferences = { ...preferences, bearerToken: (await credentialStore.readBearer()) ?? '' }
        if (preferences.bearerToken) connect(gatewayOrigin(preferences.serverUrl))
      } catch {
        error = '无法恢复本机连接，请检查网关设置和系统钥匙串'
        publish()
      }
    },
    openPrimary() {
      primaryRoute++
      if (view.viewingHistory) void act((connection) => connection.browse(true))
      else publish()
    },
    toggleRail() {
      preferences = { ...preferences, railExpanded: !preferences.railExpanded }
      persist()
      publish()
    },
    setTheme(theme: Theme) {
      preferences = { ...preferences, theme }
      persist()
      publish()
    },
    async configure(input: Connection) {
      const serverUrl = input.serverUrl.trim()
      const bearerToken = input.bearerToken.trim()
      let origin: string
      try { origin = gatewayOrigin(serverUrl) }
      catch { return '请输入有效网关地址。远程网关必须使用 HTTPS。' }
      try {
        if (bearerToken) new Headers({ Authorization: 'Bearer ' + bearerToken })
        await credentialStore?.writeBearer(bearerToken)
      } catch {
        return '无法保存 Bearer Token，请检查格式或系统钥匙串'
      }
      preferences = { ...preferences, serverUrl, bearerToken }
      error = null
      persist()
      connect(origin)
      return null
    },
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
