import type { PermissionDecision, Session, WsFrame } from '@hachimi/protocol'
import { credentialStore, gatewayOrigin, loadPreferences, savePreferences } from '../storage.ts'
import type { Connection } from '../storage.ts'
import { createGatewayApi, GatewayError } from './gateway-api.ts'
import { InvalidateSync } from './invalidate-sync.ts'
import { createSessionReplica } from './session-replica.ts'
import type { ConnectionStatus } from './ws-client.ts'
import { startWsClient } from './ws-client.ts'

function frameSession(frame: WsFrame) {
  switch (frame.type) {
    case 'message.created':
    case 'scheduled_reminder': return frame.message.sessionId
    case 'turn.updated': return frame.turn.sessionId
    case 'permission.updated': return frame.permission.sessionId
    case 'dot.state': return frame.sessionId
    default: return null
  }
}

function createConnectionRuntime(
  origin: string, token: string, onChange: () => void, activeSession: () => string | null, onMissing: (id: string) => void,
) {
  const life = new AbortController()
  const { signal } = life
  const api = createGatewayApi(origin, token, signal)
  const sessions = new Map<string, Session>()
  const replicas = new Map<string, ReturnType<typeof createSessionReplica>>()
  const sends = new Map<string, { text: string; localId: string }>()
  let status: ConnectionStatus = 'reconnecting'
  let changedSince = 0
  let desktopEnabled = false

  function mergeSession(session: Session) {
    if ((sessions.get(session.id)?.updatedAtMs ?? 0) <= session.updatedAtMs) sessions.set(session.id, session)
  }

  function recover() {
    socket.reconnect()
  }

  const list = new InvalidateSync(async () => {
    const changes = await api.sessions(changedSince)
    if (signal.aborted) return
    for (const session of changes) {
      mergeSession(session)
      changedSince = Math.max(changedSince, session.updatedAtMs)
    }
    onChange()
  }, signal, recover)

  function replica(id: string) {
    const existing = replicas.get(id)
    if (existing) return existing
    const created = createSessionReplica({
      id, api, signal,
      isConnected: () => status === 'connected',
      isActive: () => activeSession() === id,
      onChange: () => { if (activeSession() === id) onChange() },
      onMissing: () => onMissing(id),
      onError: recover,
    })
    replicas.set(id, created)
    return created
  }

  const socket = startWsClient({
    origin, ticket: api.ticket, signal,
    onStatus(next) {
      status = next
      if (status !== 'connected') {
        for (const session of replicas.values()) session.disconnect()
      }
      onChange()
    },
    onOpen() {
      list.invalidate()
      void api.capabilities().then((capabilities) => {
        if (signal.aborted) return
        desktopEnabled = capabilities.desktopEnabled
        onChange()
      }).catch(() => undefined)
      const id = activeSession()
      if (id) replica(id).invalidate()
    },
    onFrame(frame) {
      if (frame.type === 'session.updated') {
        mergeSession(frame.session)
        onChange()
        return
      }
      const id = frameSession(frame)
      if (id) replica(id).receive(frame)
    },
  })

  return {
    status: () => status,
    desktopEnabled: () => desktopEnabled,
    sessions: () => [...sessions.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.id.localeCompare(b.id)),
    current: (id: string | null) => id && replicas.get(id)?.snapshot() || null,
    select: (id: string) => replica(id).invalidate(),
    close: () => life.abort(),
    async create(title: string) {
      const session = await api.createSession(title)
      signal.throwIfAborted()
      mergeSession(session)
      return session.id
    },
    async send(id: string, text: string) {
      const previous = sends.get(id)
      const localId = previous?.text === text ? previous.localId : crypto.randomUUID()
      sends.set(id, { text, localId })
      const message = await api.send(id, localId, text)
      signal.throwIfAborted()
      sends.delete(id)
      replica(id).acknowledge(message)
    },
    async cancel(id: string) {
      try {
        await api.cancel(id)
      } finally {
        replica(id).invalidate()
      }
    },
    async resolve(sessionId: string, permissionId: string, decision: PermissionDecision) {
      const target = replica(sessionId)
      try {
        const permission = await api.resolve(permissionId, decision)
        if (!signal.aborted) target.updatePermission(permission)
      } finally {
        target.invalidate()
      }
    },
  }
}

function errorMessage(error: unknown) {
  if (error instanceof GatewayError) {
    if (error.status === 401) return '请检查 Bearer Token 后重新连接'
    if (error.status === 410) return '这项确认已过期'
    if (error.status === 409) return '当前状态已更新'
    if (error.status === 404) return '会话或确认已失效'
  }
  return '网关暂时无法完成请求'
}

function createConversationStore() {
  let preferences = loadPreferences()
  let runtime: ReturnType<typeof createConnectionRuntime> | undefined
  let error: string | null = null
  let submitting = false
  const listeners = new Set<() => void>()

  function read() {
    return {
      preferences, error, submitting,
      desktopEnabled: runtime?.desktopEnabled() ?? false,
      status: runtime?.status() ?? 'unconfigured',
      sessions: runtime?.sessions() ?? [],
      current: runtime?.current(preferences.activeSessionId) ?? null,
    } as const
  }

  let view = read()

  function publish() {
    view = read()
    for (const listener of listeners) listener()
  }

  function persist() {
    if (!savePreferences(preferences)) error = '无法保存本机设置'
  }

  function select(id: string) {
    preferences = { ...preferences, activeSessionId: id }
    error = null
    persist()
    runtime?.select(id)
    publish()
  }

  function connect(origin: string) {
    runtime?.close()
    runtime = preferences.bearerToken ? createConnectionRuntime(
      origin, preferences.bearerToken, publish, () => preferences.activeSessionId, (id) => {
        if (id !== preferences.activeSessionId) return
        preferences = { ...preferences, activeSessionId: null }
        persist()
        publish()
      },
    ) : undefined
    submitting = false
    publish()
  }

  try {
    connect(gatewayOrigin(preferences.serverUrl))
  } catch {
    error = '请输入网关的 HTTP 或 HTTPS 地址'
    publish()
  }

  async function submit(work: (connection: NonNullable<typeof runtime>) => Promise<void>) {
    const connection = runtime
    if (!connection || connection.status() !== 'connected' || submitting) return false
    submitting = true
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
        submitting = false
        publish()
      }
    }
  }

  async function act(work: (connection: NonNullable<typeof runtime>) => Promise<void>) {
    const connection = runtime
    if (!connection || connection.status() !== 'connected') return
    error = null
    publish()
    try {
      await work(connection)
    } catch (failure) {
      if (connection === runtime) {
        error = errorMessage(failure)
        publish()
      }
    }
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
    select,
    toggleSidebar() {
      preferences = { ...preferences, sidebarCollapsed: !preferences.sidebarCollapsed }
      persist()
      publish()
    },
    async configure(input: Connection) {
      const serverUrl = input.serverUrl.trim()
      const bearerToken = input.bearerToken.trim()
      let origin: string
      try {
        origin = gatewayOrigin(serverUrl)
        if (bearerToken) new Headers({ Authorization: 'Bearer ' + bearerToken })
      } catch {
        return '请检查网关地址与 Bearer Token 格式'
      }
      if (credentialStore) {
        try {
          await credentialStore.writeBearer(bearerToken)
        } catch {
          return '无法保存到系统钥匙串'
        }
      }
      const changed = serverUrl !== preferences.serverUrl || bearerToken !== preferences.bearerToken
      preferences = { ...preferences, serverUrl, bearerToken, activeSessionId: changed ? null : preferences.activeSessionId }
      error = null
      persist()
      connect(origin)
      return null
    },
    create: () => submit(async (connection) => {
      const id = await connection.create('新会话')
      if (connection === runtime) select(id)
    }),
    send: (text: string) => submit(async (connection) => {
      const id = preferences.activeSessionId ?? await connection.create([...text].slice(0, 32).join(''))
      if (connection !== runtime) return
      if (!preferences.activeSessionId) select(id)
      await connection.send(id, text)
    }),
    cancel: (id: string) => act((connection) => connection.cancel(id)),
    resolve: (id: string, permissionId: string, decision: PermissionDecision) =>
      act((connection) => connection.resolve(id, permissionId, decision)),
  }
}

export const conversationStore = createConversationStore()
