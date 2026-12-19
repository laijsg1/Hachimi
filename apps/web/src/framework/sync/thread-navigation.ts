import type {
  PermissionDecision, SessionConfigPatch,
  TaskThreadCreate, TaskThreadMessageRequest, TaskThreadModelConfig, TaskThreadStartRequest, TurnV2,
} from '@hachimi/protocol'
import type { PushRoute } from '../native/capacitor-bridge.ts'
import { t } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { GatewayError } from './gateway-api.ts'
import type { createWorkbenchReplica } from './workbench-replica.ts'

type Runtime = ReturnType<typeof createWorkbenchReplica>
type SessionReplica = NonNullable<ReturnType<Runtime['thread']>>
type SendInput = Omit<TaskThreadMessageRequest, 'localId' | 'interrupt'>
type QueuedPush = { route: PushRoute; gateway: Runtime; legacy?: 'checking' | 'owned' }
type Entry = {
  key: string; sessionId?: string; cwd?: string; submitting?: boolean
  fromMessageId?: string; sourceTitle?: string
  config?: TaskThreadModelConfig
}

export const emptySession = {
  status: 'unconfigured', submitting: false, compacting: false, compactingTurn: false, unavailable: false, capabilities: null, modelCapabilities: null, session: null,
  taskThreadsLevel: 0, activeTurnStreams: [], activeNonCompactTask: undefined,
  activeTasks: [], activeTasksTotal: 0, permissions: [], config: null, memory: null, memoryRevision: 0,
  messages: [], oldestLoadedSeq: 0, viewingHistory: false, dots: {}, replyPreviews: {}, receipts: [],
  paging: false, taskRevision: 0, remindersRevision: 0, routinesRevision: 0, heartbeatRevision: 0, appsRevision: 0, ambientRevision: 0,
  items: [], itemsSyncedSeq: 0, itemsOldestLoadedSeq: 0, itemsTotalCount: 0, itemsSupported: false, itemsLoaded: false, itemsError: null, itemsPaging: false,
} satisfies ReturnType<SessionReplica['snapshot']>

export const emptyConversation = { ...emptySession, desktopUpdates: 0, taskThreads: [], recentDirectories: [] } satisfies ReturnType<Runtime['snapshot']>

function errorMessage(error: unknown): MessageKey {
  if (error instanceof GatewayError) {
    if (error.status === 401) return 'errors.nav.unauthorized'
    if (error.status === 410) return 'errors.nav.approvalExpired'
    if (error.status === 409) return 'errors.nav.stateConflict'
    if (error.status === 404) return 'errors.nav.notFound'
    if (error.status === 422) return 'errors.nav.invalidDirectory'
  }
  return 'errors.nav.gatewayUnavailable'
}

export function createThreadNavigation(runtime: () => Runtime | undefined, publish: () => void) {
  let entries = new Map<string, Entry>()
  let selected: string | null = null
  let primaryRoute = 0
  let revision = 0
  const failures = new Map<string | undefined, MessageKey>()
  let queuedPush: QueuedPush | undefined
  let target: (PushRoute & { revision: number; key: string | null }) | undefined
  const sendIds = new Map<string, { payload: string; localId: string }>()
  const forks = new Set<string>()

  function select(key: string | null) {
    selected = key
    queuedPush = undefined
    target = undefined
    revision++
    publish()
  }

  function openThread(id: string) {
    const gateway = runtime()
    if (!gateway) return null
    const key = [...entries.values()].find(({ sessionId }) => sessionId === id)?.key ?? id
    if (!entries.has(key)) entries.set(key, { key, sessionId: id })
    gateway.openThread(id)
    select(key)
    return key
  }

  function keyFor(id?: string) {
    return id && [...entries.values()].find(({ sessionId }) => sessionId === id)?.key || undefined
  }

  function newThread() {
    if (runtime()?.snapshot().status !== 'connected') return
    const key = [...entries.values()].find(({ sessionId, fromMessageId }) => !sessionId && !fromMessageId)?.key ?? crypto.randomUUID()
    if (!entries.has(key)) entries.set(key, { key })
    select(key)
  }

  function setDirectory(key: string, cwd: string) {
    const entry = entries.get(key)
    if (!entry || entry.sessionId || entry.submitting) return
    entries.set(key, { ...entry, cwd: cwd || undefined })
    publish()
  }

  function setDraftConfig(key: string, patch: SessionConfigPatch) {
    const entry = entries.get(key)
    if (!entry || entry.sessionId || entry.submitting) return
    const current: TaskThreadModelConfig = entry.config ?? { routingMode: 'auto', model: null, thoughtLevel: null }
    const selecting = Boolean(patch.model || patch.thoughtLevel)
    const routingMode = selecting ? 'pinned' : patch.routingMode ?? current.routingMode
    let next: TaskThreadModelConfig
    if (routingMode === 'auto') {
      next = { routingMode: 'auto', model: null, thoughtLevel: null }
    } else {
      const snapshot = runtime()?.snapshot()
      const globalConfig = snapshot?.config
      const defaultModel = globalConfig?.modelConfig?.currentValue ?? globalConfig?.model ?? null
      const model = patch.model ?? current.model ?? defaultModel
      if (!model) return
      const cap = snapshot?.modelCapabilities?.models[model]
      const fallbackOptions = model === (globalConfig?.model ?? defaultModel) ? globalConfig?.thoughtLevelConfig : null
      const thoughtOptions = cap ? cap.thoughtOptions : fallbackOptions
      if (patch.thoughtLevel !== undefined) {
        next = { routingMode: 'pinned', model, thoughtLevel: patch.thoughtLevel }
      } else {
        const inheritedThought = current.routingMode === 'pinned' ? current.thoughtLevel : null
        const thoughtLevel = inheritedThought && thoughtOptions?.options.some(({ value }) => value === inheritedThought)
          ? inheritedThought : null
        next = { routingMode: 'pinned', model, thoughtLevel }
      }
    }
    entries.set(key, { ...entry, config: next })
    publish()
  }

  function verifyLegacyRoute(pending: QueuedPush) {
    if (pending.legacy === 'checking') return
    pending.legacy = 'checking'
    void pending.gateway.api.hasLegacySession(pending.route.sessionId).catch(() => false).then((owned) => {
      if (pending !== queuedPush) return
      if (!owned) { queuedPush = undefined; return }
      pending.legacy = 'owned'
      processPush()
    })
  }

  function processPush() {
    const gateway = runtime()
    if (!gateway) return
    if (!queuedPush || queuedPush.gateway !== gateway) return
    const state = gateway.snapshot()
    if (state.status !== 'connected' || !state.session) return
    const pending = queuedPush
    const { route } = pending
    if (route.taskSessionId) {
      gateway.openThread(route.taskSessionId)
      const snapshot = gateway.thread(route.taskSessionId)?.snapshot()
      if (snapshot?.unavailable) { queuedPush = undefined; return }
      if (!snapshot?.session) return
    }
    if (!route.taskSessionId && route.sessionId !== state.session.id && pending.legacy !== 'owned') {
      verifyLegacyRoute(pending)
      return
    }
    queuedPush = undefined
    const key = route.taskSessionId ? openThread(route.taskSessionId) : null
    if (!key) select(null)
    if (!key) primaryRoute++
    const replica = route.taskSessionId ? gateway.thread(route.taskSessionId) : gateway
    if (replica?.snapshot().viewingHistory) void act(async () => { await replica.browse(true) }, key ?? undefined)
    target = { ...route, revision, key }
    publish()
  }

  async function act(work: (gateway: Runtime) => Promise<boolean | void> | undefined, key?: string) {
    const gateway = runtime()
    if (!gateway || gateway.snapshot().status !== 'connected') return false
    failures.delete(key)
    try {
      const result = await work(gateway)
      return gateway === runtime() && result !== false
    } catch (error) {
      if (gateway === runtime()) failures.set(key, errorMessage(error))
      return false
    } finally {
      if (gateway === runtime()) publish()
    }
  }

  async function create(gateway: Runtime, key: string, input: Omit<TaskThreadCreate, 'localId'>) {
    const payload = JSON.stringify(input)
    const previous = sendIds.get(key)
    const localId = previous?.payload === payload ? previous.localId : crypto.randomUUID()
    sendIds.set(key, { payload, localId })
    const id = await gateway.createThread({ ...input, localId })
    if (gateway !== runtime()) return
    sendIds.delete(key)
    return id
  }

  function send(input: SendInput, key?: string) {
    return act(async (gateway) => {
      if (!key) return gateway.send(input)
      const entry = entries.get(key)
      if (!entry || entry.submitting) return false
      if (entry.sessionId) return gateway.thread(entry.sessionId)?.send(input)
      entries.set(key, { ...entry, submitting: true })
      publish()
      try {
        const config = entry.config?.routingMode === 'pinned' && entry.config.model
          ? {
              routingMode: 'pinned' as const,
              model: entry.config.model,
              ...(entry.config.thoughtLevel ? { thoughtLevel: entry.config.thoughtLevel } : {}),
            }
          : undefined
        const id = await create(gateway, key, { ...input, cwd: entry.cwd?.trim() ? entry.cwd : undefined,
          fromMessageId: entry.fromMessageId, title: entry.sourceTitle, config })
        if (!id) return false
        const duplicate = [...entries.values()].find(({ sessionId }) => sessionId === id)
        if (duplicate && duplicate.key !== key) {
          if (selected === key) selected = duplicate.key
          entries.delete(key)
        } else entries.set(key, { key, sessionId: id })
        gateway.openThread(id)
        return true
      } finally {
        const current = entries.get(key)
        if (gateway === runtime() && current?.submitting) entries.set(key, { ...current, submitting: false })
      }
    }, key)
  }

  function fork(fromMessageId: string) {
    if (forks.has(fromMessageId)) return
    void act(async (gateway) => {
      const started = revision
      forks.add(fromMessageId)
      try {
        const source = await gateway.api.threadSource(fromMessageId, true)
        if (gateway !== runtime() || started !== revision) return
        if (source.sessionId) { openThread(source.sessionId); return }
        const draft = [...entries.values()].find((entry) => entry.fromMessageId === fromMessageId)
        if (draft) { select(draft.key); return }
        const key = crypto.randomUUID()
        entries.set(key, { key, fromMessageId })
        select(key)
        void gateway.api.threadSourceTitle(fromMessageId).then(({ title }) => {
          const entry = entries.get(key)
          if (!title || entry?.fromMessageId !== fromMessageId || gateway !== runtime()) return
          entries.set(key, { ...entry, sourceTitle: title })
          publish()
        }).catch(() => undefined)
      } finally {
        if (gateway === runtime()) forks.delete(fromMessageId)
      }
    })
  }

  return {
    reset() {
      entries = new Map()
      selected = null
      queuedPush = undefined
      target = undefined
      failures.clear()
      sendIds.clear()
      forks.clear()
    },
    error: () => {
      const key = failures.get(undefined)
      return key ? t(key) : null
    },
    processPush,
    snapshot() {
      const gateway = runtime()
      return {
        selectedThread: selected, primaryRoute, threadRoute: revision, pushTarget: target,
        threadViews: [...entries.values()].map((entry) => {
          const failureKey = failures.get(entry.key)
          return {
            ...entry, error: failureKey ? t(failureKey) : null,
            thread: entry.sessionId ? gateway?.metadata(entry.sessionId) : undefined,
            view: (entry.sessionId ? gateway?.thread(entry.sessionId)?.snapshot() : undefined) ?? { ...emptySession, submitting: Boolean(entry.submitting) },
          }
        }),
      }
    },
    actions: {
      openPrimary: () => select(null),
      openThread,
      newThread,
      setDirectory,
      setDraftConfig,
      fork,
      routePush(route: PushRoute) {
        const gateway = runtime()
        if (!gateway) return
        queuedPush = { route, gateway }
        processPush()
      },
      send,
      patchThreadConfig: (sessionId: string, patch: SessionConfigPatch) => act(async (gateway) => {
        await gateway.patchThreadConfig(sessionId, patch)
      }, keyFor(sessionId)),
      startThread: (sessionId: string, body?: TaskThreadStartRequest) => act(async (gateway) => {
        await gateway.startThread(sessionId, body)
        openThread(sessionId)
      }, keyFor(sessionId)),
      dismissThread: (sessionId: string) => act(async (gateway) => {
        await gateway.dismissThread(sessionId)
      }, keyFor(sessionId)),
      compactThread: (sessionId: string, instructions?: string) => act((gateway) =>
        gateway.thread(sessionId)?.compact(instructions), keyFor(sessionId)),
      browse: (latest = false, sessionId?: string) => act((gateway) =>
        (sessionId ? gateway.thread(sessionId) : gateway)?.browse(latest), keyFor(sessionId)),
      loadOlderItems: (sessionId: string) => { void runtime()?.thread(sessionId)?.loadOlderItems() },
      retryItems: (sessionId: string) => { void runtime()?.thread(sessionId)?.retryItems() },
      stop: (task: TurnV2, instruction?: string) => act((gateway) =>
        (task.sessionId === gateway.snapshot().session?.id ? gateway : gateway.thread(task.sessionId))?.taskAction(task, instruction), keyFor(task.sessionId)),
      resolve: (id: string, decision: PermissionDecision, sessionId?: string) => act((gateway) =>
        (sessionId ? gateway.thread(sessionId) : gateway)?.resolve(id, decision), keyFor(sessionId)),
      patchConfig: (input: SessionConfigPatch) => act((gateway) => gateway.patchConfig(input)),
    },
  }
}
