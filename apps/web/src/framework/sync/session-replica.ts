import { isActiveTurn } from '@hachimi/protocol'
import type {
  DotState, MemoryState, MessageV2, ModelCapabilitiesResponse, OperationReceipt, PermissionRequest,
  PrimaryBootstrap, PrimaryMessageRequest, Session, SessionConfig, TurnV2, WsFrameV2,
} from '@hachimi/protocol'
import { GatewayError, historyPageSize, messagePageSize, taskPageSize } from './gateway-api.ts'
import { throwIfAborted } from './gateway-transport.ts'
import { InvalidateSync } from './invalidate-sync.ts'
import { SyncCursor } from './sync-cursor.ts'
import type { GatewayApi } from './gateway-api.ts'
import type { ConnectionStatus } from './ws-client.ts'

type Options = {
  api: GatewayApi
  signal: AbortSignal
  publish: () => void
  recover: () => void
  directoryRevision?: () => number
  onBootstrap: (data: Awaited<ReturnType<GatewayApi['bootstrap']>>, directoryRevision: number) => void
  refreshAnchors?: (messages: readonly MessageV2[], tail: readonly MessageV2[]) => Promise<void>
  sessionId?: string
}

export function createSessionReplica({ api, signal, publish, recover, onBootstrap, directoryRevision, refreshAnchors, sessionId }: Options) {
  const cursor = new SyncCursor<MessageV2>()
  let capabilitiesGeneration = -1
  let capabilitiesRevision = 0
  let capabilities: Awaited<ReturnType<typeof api.capabilities>> | null = null
  let modelCapabilitiesGeneration = -1
  let modelCapabilitiesRevision = 0
  let modelCapabilities: ModelCapabilitiesResponse | null = null
  let status: ConnectionStatus = 'reconnecting'
  let wireOpen = false
  let connectionGeneration = 0
  let session: Session | null = null
  let activeTasks: TurnV2[] = []
  let activeTasksTotal = 0
  let taskRevision = 0
  let remindersRevision = 0
  let routinesRevision = 0
  let heartbeatRevision = 0
  let appsRevision = 0
  let ambientRevision = 0
  let permissions: PermissionRequest[] = []
  let memoryRevision = 0
  let memory: MemoryState | null = null
  let config: SessionConfig | null = null
  let metadataRevision = 0
  let configRevision = 0
  let dots: Record<string, DotState> = {}
  let replyPreviews: Record<string, { generation: number; text: string; userMessageId: string; title: string }> = {}
  const sealedPreviews = new Set<string>()
  let receipts: OperationReceipt[] = []
  let receiptsRevision = 0
  let paging = false
  let needsCatchup = false
  let highestSeenSeq = 0
  let submitting = false
  let compacting = false
  let unavailable = false
  let pendingSend: { payload: string; localId: string } | undefined
  let pendingCompact: { payload: string; localId: string } | undefined

  function updateMemory(next: MemoryState) {
    if (next.revision < memoryRevision) return
    memoryRevision = next.revision
    memory = next
    publish()
  }

  function clearPreview(turnId: string) {
    if (!replyPreviews[turnId]) return false
    replyPreviews = { ...replyPreviews }
    delete replyPreviews[turnId]
    return true
  }

  function finalReply({ turnId, role, kind }: MessageV2) {
    if (kind === 'receipt' && sessionId) return null
    return role === 'assistant' || kind === 'system_notice' ? turnId : null
  }

  function sealPreview(message: MessageV2) {
    const turnId = finalReply(message)
    if (!turnId) return false
    if (!session || activeTasks.some(({ id }) => id === turnId)) sealedPreviews.add(turnId)
    return clearPreview(turnId)
  }

  function applyBootstrap(data: PrimaryBootstrap, requestedConfigRevision: number) {
    if (!session || session.id !== data.session.id) {
      cursor.bootstrap(data.tailMessages, data.syncedSeq, data.oldestLoadedSeq)
      if (session) {
        highestSeenSeq = 0
        receipts = []
        pendingSend = undefined
        pendingCompact = undefined
        sealedPreviews.clear()
      }
      dots = {}
      replyPreviews = {}
    }
    session = data.session
    activeTasks = data.activeTasks
    for (const message of data.tailMessages) if (message.seq <= cursor.syncedSeq) sealPreview(message)
    const active = new Set(activeTasks.map(({ id }) => id))
    for (const turnId of sealedPreviews) if (!active.has(turnId)) sealedPreviews.delete(turnId)
    for (const task of activeTasks) {
      const preview = replyPreviews[task.id]
      if (preview && task.generation !== preview.generation) clearPreview(task.id)
    }
    activeTasksTotal = data.activeTasksTotal
    permissions = data.pendingPermissions
    memoryRevision = Math.max(memoryRevision, data.memoryRevision)
    if (configRevision === requestedConfigRevision) {
      config = data.config
      configRevision++
    }
    taskRevision++
  }

  const catchup = new InvalidateSync(async () => {
    if (!wireOpen || !session || paging || !needsCatchup) return
    const generation = connectionGeneration
    needsCatchup = false
    for (;;) {
      const page = await api.messages('after', cursor.syncedSeq, messagePageSize, sessionId)
      if (signal.aborted || !wireOpen || connectionGeneration !== generation) return
      if (paging) { needsCatchup = true; return }
      const result = cursor.receive('delta', page)
      const cleared = page.filter(({ seq }) => seq <= cursor.syncedSeq).map(sealPreview).some(Boolean)
      if (result.advanced || cleared) publish()
      if (result.gap) throw new Error('网关补拉消息不连续')
      if (page.length < messagePageSize) return
    }
  }, signal, recover)

  const syncModelCapabilities = new InvalidateSync(async () => {
    if (sessionId || !wireOpen || status !== 'connected') return
    const generation = connectionGeneration
    const requestedRevision = modelCapabilitiesRevision
    const requestedProvider = config?.providerVersion ?? null
    if (modelCapabilitiesGeneration === generation && modelCapabilities
      && (requestedProvider === null || modelCapabilities.providerVersion === requestedProvider)) {
      return
    }
    const fetched = await api.modelCapabilities().catch(() => null)
    if (signal.aborted || !wireOpen || connectionGeneration !== generation) return
    if (modelCapabilitiesRevision !== requestedRevision || (config?.providerVersion ?? null) !== requestedProvider) {
      syncModelCapabilities.invalidate()
      return
    }
    if (fetched) {
      modelCapabilities = fetched
      modelCapabilitiesGeneration = generation
      publish()
    }
  }, signal, () => {})

  const refresh = new InvalidateSync(async () => {
    if (!wireOpen) return
    const generation = connectionGeneration
    const revision = metadataRevision
    const receiptRevision = receiptsRevision
    const offeredRevision = capabilitiesRevision
    const requestedConfigRevision = configRevision
    const directoryAtRequest = directoryRevision?.() ?? 0
    const [data, offered] = await Promise.all([
      api.bootstrap(sessionId),
      sessionId ? null : capabilitiesGeneration === generation && capabilities ? Promise.resolve(capabilities) : api.capabilities(),
    ])
    if (signal.aborted || !wireOpen || connectionGeneration !== generation) return
    if (sessionId && data.session.id !== sessionId) throw new Error('会话归属不匹配')
    if (metadataRevision === revision || !session) applyBootstrap(data, requestedConfigRevision)
    onBootstrap(data, directoryAtRequest)
    if (receiptsRevision === receiptRevision) receipts = data.pendingReceipts
    if (metadataRevision !== revision || receiptsRevision !== receiptRevision) refresh.invalidate()
    capabilities = offered
    if (capabilitiesRevision === offeredRevision) capabilitiesGeneration = generation
    status = 'connected'
    if (highestSeenSeq > cursor.syncedSeq || data.syncedSeq > cursor.syncedSeq) needsCatchup = true
    catchup.invalidate()
    publish()
    if (!sessionId) syncModelCapabilities.invalidate()
    if (refreshAnchors && needsAnchorRefresh) {
      needsAnchorRefresh = false
      await refreshAnchors(cursor.messages, data.tailMessages)
    }
  }, signal, (error) => {
    if (sessionId && error instanceof GatewayError && error.status === 404) {
      unavailable = true
      publish()
    } else recover()
  })

  function receiveMessage(message: MessageV2) {
    if (message.sessionId !== (sessionId ?? session?.id)) return
    highestSeenSeq = Math.max(highestSeenSeq, message.seq)
    if (!session || paging) {
      needsCatchup ||= highestSeenSeq > cursor.syncedSeq
      return
    }
    const result = cursor.receive('push', [message])
    if (result.gap) {
      needsCatchup = true
      catchup.invalidate()
    }
    const cleared = !result.gap && sealPreview(message)
    if (result.advanced || cleared) publish()
  }

  function updateTask(task: TurnV2) {
    const prior = activeTasks.find(({ id }) => id === task.id)
    const preview = replyPreviews[task.id]
    if (task.generation < (prior?.generation ?? preview?.generation ?? 0)) return
    const active = isActiveTurn(task.executionStatus)
    if ((!prior || !active) && activeTasksTotal > activeTasks.length) refresh.invalidate()
    if (!active) sealedPreviews.delete(task.id)
    if (prior) activeTasksTotal -= Number(!active)
    else if (active && activeTasksTotal === activeTasks.length) activeTasksTotal++
    activeTasks = active
      ? [task, ...activeTasks.filter(({ id }) => id !== task.id)].slice(0, taskPageSize)
      : activeTasks.filter(({ id }) => id !== task.id)
    const resident = new Set(activeTasks.map(({ id }) => id))
    dots = Object.fromEntries(Object.entries(dots).filter(([id]) => resident.has(id)))
    if (preview && (task.generation !== preview.generation || (!active && task.executionStatus !== 'completed'))) clearPreview(task.id)
    if (task.source !== 'router') taskRevision++
  }

  function updatePermission(permission: PermissionRequest) {
    permissions = permissions.filter(({ id }) => id !== permission.id)
    if (permission.status === 'pending') permissions = [...permissions, permission]
    const pending = permissions.some(({ turnId }) => turnId === permission.turnId)
    activeTasks = activeTasks.map((task) => task.id === permission.turnId && task.hasPendingApproval !== pending
      ? { ...task, hasPendingApproval: pending } : task)
  }

  function receive(frame: WsFrameV2) {
    switch (frame.type) {
      case 'message.created': receiveMessage(frame.message); return
      case 'scheduled_reminder': remindersRevision++; receiveMessage(frame.message); publish(); return
      case 'session.updated':
        if (frame.session.id !== session?.id) return
        session = frame.session
        break
      case 'task.updated':
        if (session && frame.task.sessionId !== session.id) return
        metadataRevision++
        if (session) updateTask(frame.task)
        break
      case 'permission.updated':
        if (session && frame.permission.sessionId !== session.id) return
        metadataRevision++
        if (session) updatePermission(frame.permission)
        break
      case 'memory.updated':
        if ('items' in frame.memory) updateMemory(frame.memory)
        else if (frame.memory.revision > memoryRevision) {
          memoryRevision = frame.memory.revision
          publish()
        }
        return
      case 'config.updated':
        metadataRevision++
        configRevision++
        if (modelCapabilities && frame.config.providerVersion !== modelCapabilities.providerVersion) {
          modelCapabilities = null
        }
        config = frame.config
        if (!sessionId) {
          modelCapabilitiesRevision++
          modelCapabilitiesGeneration = -1
          syncModelCapabilities.invalidate()
        }
        break
      case 'reminder.updated': remindersRevision++; break
      case 'routine.updated': routinesRevision++; break
      case 'heartbeat.updated': heartbeatRevision++; break
      case 'ambient.updated': ambientRevision++; break
      case 'apps.updated': appsRevision++; break
      case 'receipt.updated':
        if (receipts.some((receipt) => receipt.id === frame.receipt.id && receipt.updatedAtMs > frame.receipt.updatedAtMs)) return
        receiptsRevision++
        receipts = receipts.filter(({ id }) => id !== frame.receipt.id)
        if (frame.receipt.status === 'dispatched_unknown') receipts = [frame.receipt, ...receipts].slice(0, taskPageSize)
        break
      case 'reply.preview': {
        const { turnId, generation, text } = frame
        const task = activeTasks.find((active) => active.id === turnId && active.generation === generation && active.executionStatus === 'running')
        if (!task || frame.sessionId !== session?.id || sealedPreviews.has(turnId) || cursor.messages.some((message) => finalReply(message) === turnId)) return
        replyPreviews = { ...replyPreviews, [turnId]: { generation, text, userMessageId: task.userMessageId, title: task.title } }
        break
      }
      case 'dot.state': {
        const { state } = frame
        if (session?.id !== frame.sessionId || !('turnId' in state)
          || !activeTasks.some(({ id }) => id === state.turnId)) return
        dots = { ...dots, [state.turnId]: state }
        break
      }
      default: return
    }
    publish()
  }

  let needsAnchorRefresh = false

  function wireStatus(next: ConnectionStatus) {
    wireOpen = next === 'connected'
    if (wireOpen) {
      needsCatchup ||= Boolean(session)
      needsAnchorRefresh = Boolean(session)
      refresh.invalidate()
      return
    }
    connectionGeneration++
    status = next
    dots = {}
    replyPreviews = {}
  }

  async function browse(latest: boolean) {
    if (paging || status !== 'connected' || (!latest && cursor.oldestLoadedSeq <= 1)) return
    const generation = connectionGeneration
    paging = true
    publish()
    try {
      const seq = latest ? cursor.syncedSeq + 1 : cursor.oldestLoadedSeq
      const page = await api.messages('before', seq, historyPageSize, sessionId)
      throwIfAborted(signal)
      if (generation !== connectionGeneration) return
      if (latest) {
        for (const message of page) sealPreview(message)
        cursor.showLatest(page)
      }
      else cursor.prepend(page)
    } finally {
      paging = false
      catchup.invalidate()
      publish()
    }
  }

  return {
    wireStatus,
    receive,
    refresh: () => refresh.invalidate(),
    ownsTurn(id: string) {
      return activeTasks.some(({ id: turnId }) => turnId === id) || permissions.some(({ turnId }) => turnId === id)
        || receipts.some(({ turnId }) => turnId === id) || cursor.messages.some(({ turnId }) => turnId === id)
    },
    reconcileAfterBootstrap() {
      needsCatchup = true
      refresh.invalidate()
    },
    snapshot: () => ({
      status, submitting, compacting, unavailable, capabilities, modelCapabilities, session, activeTasks, activeTasksTotal, permissions, memory, memoryRevision,
      config, dots, replyPreviews, receipts, paging, taskRevision, remindersRevision, routinesRevision, heartbeatRevision, appsRevision, ambientRevision, messages: cursor.messages,
      oldestLoadedSeq: cursor.oldestLoadedSeq, viewingHistory: cursor.viewingHistory,
    }),
    browse,
    updateMemory,
    refreshCapabilities() {
      capabilitiesRevision++
      capabilitiesGeneration = -1
      modelCapabilitiesRevision++
      modelCapabilitiesGeneration = -1
      refresh.invalidate()
    },
    async send(input: Omit<PrimaryMessageRequest, 'localId'>) {
      if (submitting || !session || status !== 'connected') return false
      submitting = true
      publish()
      try {
        const payload = JSON.stringify(input)
        const localId = pendingSend?.payload === payload ? pendingSend.localId : crypto.randomUUID()
        pendingSend = { payload, localId }
        const { message } = await api.send({ ...input, localId }, sessionId)
        throwIfAborted(signal)
        if (message.sessionId !== session.id) return false
        pendingSend = undefined
        cursor.receive('post', [message])
        if (message.seq > cursor.syncedSeq) {
          needsCatchup = true
          catchup.invalidate()
        }
        return true
      } finally {
        submitting = false
        if (!signal.aborted) publish()
      }
    },
    async compact(instructions?: string) {
      if (!sessionId || compacting || submitting || !session || status !== 'connected') return false
      compacting = true
      publish()
      try {
        const normalized = instructions?.trim() || undefined
        const payload = JSON.stringify({ instructions: normalized ?? '' })
        const localId = pendingCompact?.payload === payload ? pendingCompact.localId : crypto.randomUUID()
        pendingCompact = { payload, localId }
        const { message } = await api.compactThread(sessionId, { localId, instructions: normalized })
        throwIfAborted(signal)
        if (message.sessionId !== session.id) return false
        pendingCompact = undefined
        cursor.receive('post', [message])
        if (message.seq > cursor.syncedSeq) {
          needsCatchup = true
          catchup.invalidate()
        }
        refresh.invalidate()
        return true
      } finally {
        compacting = false
        if (!signal.aborted) publish()
      }
    },
    async taskAction(task: TurnV2, instruction?: string) {
      try { await api.taskAction(task.id, task.generation, instruction, sessionId) }
      finally { refresh.invalidate() }
    },
    async resolve(id: string, decision: Parameters<typeof api.resolve>[1]) {
      try {
        const permission = await api.resolve(id, decision)
        if (!signal.aborted && permission.sessionId === session?.id) { updatePermission(permission); publish() }
      } finally { refresh.invalidate() }
    },
    async patchConfig(input: Parameters<typeof api.patchConfig>[0]) {
      const revision = configRevision
      function apply(updated: SessionConfig) {
        if (signal.aborted || configRevision !== revision) return
        config = updated
        configRevision++
        publish()
      }
      try { apply(await api.patchConfig(input)) }
      catch (error) { apply(await api.config()); throw error }
    },
  }
}
