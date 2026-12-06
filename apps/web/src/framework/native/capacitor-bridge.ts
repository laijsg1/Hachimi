import { taskSessionIdSchema } from '@hachimi/protocol'

export type NotificationAction = { actionId: string; notification: { id: string; data: unknown } }
type PushGateway = {
  origin: string
  registerPushToken: (token: string) => Promise<void>
  deletePushToken: (token: string) => Promise<void>
}

type NativeBindings = {
  isNativePlatform: () => boolean
  appState: (listener: (active: boolean) => void) => Promise<unknown>
  network: (listener: (connected: boolean) => void) => Promise<unknown>
  keyboard: (listener: (height: number) => void) => Promise<unknown>
  notification: (listener: (action: NotificationAction) => void) => Promise<unknown>
  token: (listener: (value: string) => void) => Promise<unknown>
  register: (shouldContinue?: () => boolean) => Promise<void>
  loadToken: (origin: string) => Promise<string | null>
  saveToken: (origin: string, value: string) => Promise<void>
}

export type PushRoute = {
  sessionId: string
  taskSessionId?: string
  permissionId?: string
  turnId?: string
  runId?: string
}

type BridgeActions = {
  appState: (active: boolean) => void
  wake: () => void
  keyboard: (height: number) => void
  route: (target: PushRoute) => void
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return }
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
}

function routingId(value: unknown) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,160}$/u.test(value) ? value : undefined
}

function routeData(value: unknown): PushRoute | undefined {
  const data = record(value)
  const body = record(data?.body) ?? data
  const encoded = typeof body?.url === 'string' ? /(?:^|\/)session\/([^/?#]+)/u.exec(body.url)?.[1] : undefined
  let id = encoded ?? (typeof body?.sessionId === 'string' ? body.sessionId : '')
  if (encoded) {
    try { id = decodeURIComponent(encoded) } catch { id = encoded }
  }
  const sessionId = id.trim()
  if (!/^[a-zA-Z0-9_-]{1,160}$/u.test(sessionId)) return
  const taskSessionId = body?.taskSessionId === sessionId ? taskSessionIdSchema.safeParse(body.taskSessionId).data : undefined
  return { sessionId, taskSessionId, permissionId: routingId(body?.permissionId), turnId: routingId(body?.turnId), runId: routingId(body?.runId) }
}

export function startCapacitorBridge(native: NativeBindings, actions: BridgeActions) {
  if (!native.isNativePlatform()) return
  let active = true
  let generation = 0
  let gateway: PushGateway | undefined
  let lastToken: string | undefined
  let pendingRoute: PushRoute | undefined
  let rotation = Promise.resolve()
  const handled = new Set<string>()
  const stale = new Map<string, Set<string>>()

  function rotate() {
    const target = gateway
    const token = lastToken
    if (!active || !target || !token) return rotation
    rotation = rotation.then(async () => {
      if (!active || target !== gateway) return
      const previous = await native.loadToken(target.origin)
      await target.registerPushToken(token)
      const old = stale.get(target.origin) ?? new Set<string>()
      if (previous && previous !== token) old.add(previous)
      stale.set(target.origin, old)
      old.delete(token)
      await native.saveToken(target.origin, token)
      for (const retired of old) {
        try {
          await target.deletePushToken(retired)
          old.delete(retired)
        } catch { continue }
      }
    }).catch(() => undefined)
    return rotation
  }

  function route() {
    if (!gateway || !pendingRoute) return
    const selected = pendingRoute
    pendingRoute = undefined
    actions.route(selected)
  }

  function notification({ actionId, notification }: NotificationAction) {
    if (actionId !== 'tap') return
    const selected = routeData(notification.data)
    if (!selected) return
    const event = selected.permissionId ? ['permission', selected.permissionId]
      : selected.turnId ? ['turn', selected.turnId] : selected.runId ? ['run', selected.runId] : undefined
    const key = event ? JSON.stringify([selected.sessionId, ...event]) : notification.id
    if (key && handled.has(key)) return
    if (key) {
      handled.add(key)
      if (handled.size > 256) handled.delete(handled.values().next().value ?? '')
    }
    pendingRoute = selected
    route()
  }

  let registration: Promise<void> | undefined
  const pushReady = Promise.all([
    native.notification(notification),
    native.token((value) => {
      if (!value.trim()) return
      lastToken = value
      if (active) void rotate()
    }),
  ])
  function refreshPush() {
    if (!active) return rotation
    if (gateway && !lastToken && !registration) {
      const gen = generation
      const currentRegistration = pushReady
        .then(() => {
          if (!active || generation !== gen || !gateway) return
          return native.register(() => active && generation === gen && Boolean(gateway))
        })
        .catch(() => undefined)
        .finally(() => {
          if (registration === currentRegistration) registration = undefined
        })
      registration = currentRegistration
    }
    return rotate()
  }

  const ready = Promise.all([
    pushReady,
    native.appState((isActive) => {
      actions.appState(isActive)
      if (isActive && active) {
        actions.wake()
        void refreshPush()
      }
    }),
    native.network((connected) => {
      if (connected && active) {
        actions.wake()
        void refreshPush()
      }
    }),
    native.keyboard(actions.keyboard),
  ]).then(() => undefined)
  void ready.catch(() => undefined)

  return {
    ready,
    setGateway(next: PushGateway | undefined) {
      if (!active && next !== undefined) return rotation
      if (gateway === next) return rotation
      gateway = next
      if (next) route()
      return refreshPush()
    },
    refreshLocale() {
      return rotate()
    },
    suspend() {
      active = false
      generation++
      registration = undefined
      const target = gateway
      const knownToken = lastToken
      gateway = undefined
      pendingRoute = undefined
      if (target) {
        rotation = rotation.then(async () => {
          try {
            const token = knownToken ?? await native.loadToken(target.origin)
            if (!token) return
            await Promise.race([
              target.deletePushToken(token),
              new Promise<void>((resolve) => setTimeout(resolve, 1500)),
            ])
          } catch {
            // Best-effort unregister; never block withdrawal on network failure.
          }
        })
      }
      return rotation
    },
    resume() {
      active = true
    },
    settled: () => rotation,
  }
}
