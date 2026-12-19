import { isActiveTurn } from '@hachimi/protocol'
import type {
  DotState, MemoryState, MessageCardState, MessageV2, ModelCapabilitiesResponse, OperationReceipt, PermissionRequest,
  PrimaryBootstrap, Session, SessionConfig, TaskThreadMessageRequest, TurnV2, WsFrameV2,
} from '@hachimi/protocol'
import { t } from '../i18n/index.ts'
import { GatewayError, historyPageSize, messagePageSize, taskPageSize } from './gateway-api.ts'
import { throwIfAborted } from './gateway-transport.ts'
import { InvalidateSync } from './invalidate-sync.ts'
import { createThreadItemsSync } from './thread-items-sync.ts'
import { TurnStreams, type StreamFrame } from './turn-streams.ts'
import { residentMessageLimit, SyncCursor } from './sync-cursor.ts'
import type { GatewayApi } from './gateway-api.ts'
import type { ConnectionStatus } from './ws-client.ts'

export type ThreadCheckinMeta = NonNullable<MessageV2['threadCheckin']>

function checkinRank(checkin: ThreadCheckinMeta) {
  if (checkin.resolvedAtMs == null || checkin.resolvedReason == null) return 0
  if (checkin.resolvedReason === 'viewed') return 1
  return 2
}

export function mergeThreadCheckin(current: ThreadCheckinMeta, incoming: ThreadCheckinMeta): ThreadCheckinMeta {
  const currentRank = checkinRank(current)
  const incomingRank = checkinRank(incoming)
  if (incomingRank < currentRank) return current
  if (incomingRank > currentRank) return incoming
  const currentResolvedAt = current.resolvedAtMs ?? 0
  const incomingResolvedAt = incoming.resolvedAtMs ?? 0
  if (incomingResolvedAt > currentResolvedAt) return incoming
  if (incomingResolvedAt < currentResolvedAt) return current
  if (incoming.summary !== current.summary
    || incoming.threadTitle !== current.threadTitle
    || incoming.repoName !== current.repoName
    || incoming.branchLabel !== current.branchLabel
    || incoming.category !== current.category
    || incoming.resolvedReason !== current.resolvedReason) {
    return incoming
  }
  return current
}

function isNewerCardState(current: MessageCardState, incoming: MessageCardState): boolean {
  if (incoming.revision !== current.revision) return incoming.revision > current.revision
  if (incoming.updatedAtMs !== current.updatedAtMs) return incoming.updatedAtMs > current.updatedAtMs
  return incoming.status !== current.status
    || incoming.responseMessageId !== current.responseMessageId
    || incoming.response?.summary !== current.response?.summary
}

export function mergeMessageCardStates(
  current: readonly MessageCardState[] | undefined,
  incoming: readonly MessageCardState[],
): MessageCardState[] | undefined {
  if (!incoming.length) return undefined
  if (!current?.length) return [...incoming]
  const byId = new Map<string, MessageCardState>()
  const order: string[] = []
  for (const item of current) {
    byId.set(item.cardId, item)
    order.push(item.cardId)
  }
  let changed = false
  for (const item of incoming) {
    const existing = byId.get(item.cardId)
    if (!existing) {
      byId.set(item.cardId, item)
      order.push(item.cardId)
      changed = true
    } else if (isNewerCardState(existing, item)) {
      byId.set(item.cardId, item)
      changed = true
    }
  }
  if (!changed) return undefined
  return order.map((cardId) => byId.get(cardId)!)
}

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
  let replyPreviews: Record<string, { generation: number; text: string; userMessageId: string; title: string; afterSeq: number }> = {}
  const streams = new TurnStreams()
  let taskThreadsLevel = 0
  let bootstrapFrames: StreamFrame[] | undefined
  const compactTurns = new Set<string>()
  const sealedPreviews = new Set<string>()
  const resolvedCheckins = new Map<string, { resolvedAtMs: number; resolvedReason: NonNullable<ThreadCheckinMeta['resolvedReason']> }>()
  const latestCardStates = new Map<string, MessageCardState[]>()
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
    // Dream can finish without changing any items or advancing their revision.
    if (memory?.revision === next.revision && (memory.lastDreamAtMs ?? 0) > (next.lastDreamAtMs ?? 0)) return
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
    if (!turnId || (kind === 'receipt' && sessionId)) return null
    return role === 'assistant' || kind === 'system_notice' ? turnId : null
  }

  function sealPreview(message: MessageV2) {
    const turnId = finalReply(message)
    if (!turnId) return false
    if (sessionId || !session || activeTasks.some(({ id }) => id === turnId)) {
      sealedPreviews.add(turnId)
      if (sessionId && sealedPreviews.size > residentMessageLimit) sealedPreviews.delete(sealedPreviews.values().next().value!)
    }
    let cleared = streams.seal(turnId)
    if (!cleared && message.replyTo) {
      const predecessor = streams.snapshot().find(stream => stream.userMessageId === message.replyTo?.id
        && !activeTasks.some(task => task.id === stream.turnId))
      if (predecessor) cleared = streams.seal(predecessor.turnId)
    }
    return clearPreview(turnId) || cleared
  }

  function rememberCompact(message: MessageV2) {
    if (sessionId && message.turnId && message.role === 'system' && !message.kind && !message.autoReply
      && message.localId !== 'start:' + sessionId && /^\/compact(?:\s|$)/u.test(message.text)) {
      compactTurns.add(message.turnId)
    }
  }

  function receiveStream(frame: StreamFrame) {
    if (sealedPreviews.has(frame.turnId) || cursor.messages.some(message => finalReply(message) === frame.turnId)) return
    if (!streams.receive(frame, activeTasks.find(task => task.id === frame.turnId))) refresh.invalidate()
  }

  function rememberResolvedCheckin(
    messageId: string,
    resolvedAtMs: number,
    resolvedReason: NonNullable<ThreadCheckinMeta['resolvedReason']>,
  ) {
    const existing = resolvedCheckins.get(messageId)
    if (existing) {
      const existingRank = existing.resolvedReason === 'viewed' ? 1 : 2
      const nextRank = resolvedReason === 'viewed' ? 1 : 2
      if (nextRank < existingRank || (nextRank === existingRank && resolvedAtMs <= existing.resolvedAtMs)) return
      resolvedCheckins.delete(messageId)
    }
    resolvedCheckins.set(messageId, { resolvedAtMs, resolvedReason })
    if (resolvedCheckins.size > residentMessageLimit) {
      resolvedCheckins.delete(resolvedCheckins.keys().next().value!)
    }
  }

  function rememberCardStates(messageId: string, incoming: readonly MessageCardState[]) {
    if (!incoming.length) return
    const existing = latestCardStates.get(messageId)
    const merged = existing ? mergeMessageCardStates(existing, incoming) : [...incoming]
    if (existing && !merged) return
    latestCardStates.delete(messageId)
    latestCardStates.set(messageId, merged ?? [...incoming])
    if (latestCardStates.size > residentMessageLimit) {
      latestCardStates.delete(latestCardStates.keys().next().value!)
    }
  }

  function filterCardStatesForMessage(message: MessageV2, states: readonly MessageCardState[]) {
    if (!message.cards?.length) return []
    const validIds = new Set(message.cards.map((card) => card.id))
    return states.filter((state) => validIds.has(state.cardId))
  }

  function applyCardStates(messageId: string, incoming: readonly MessageCardState[]) {
    if (!incoming.length) return false
    rememberCardStates(messageId, incoming)
    const remembered = latestCardStates.get(messageId) ?? incoming
    return cursor.mapMessages((message) => {
      if (message.id !== messageId || !message.cards?.length) return message
      const validIncoming = filterCardStatesForMessage(message, remembered)
      if (!validIncoming.length) return message
      const merged = mergeMessageCardStates(message.cardStates, validIncoming)
      return merged ? { ...message, cardStates: merged } : message
    })
  }

  function mergePageCheckins(page: readonly MessageV2[]) {
    const residentCheckins = new Map<string, ThreadCheckinMeta>()
    const residentCards = new Map<string, readonly MessageCardState[]>()
    for (const message of cursor.messages) {
      if (message.threadCheckin) residentCheckins.set(message.id, message.threadCheckin)
      if (message.cardStates?.length) residentCards.set(message.id, message.cardStates)
    }
    if (!residentCheckins.size && !resolvedCheckins.size && !residentCards.size && !latestCardStates.size) return page
    return page.map((message) => {
      let next = message
      if (next.threadCheckin) {
        let merged = next.threadCheckin
        const current = residentCheckins.get(next.id)
        if (current) merged = mergeThreadCheckin(current, merged)
        const frameResolution = resolvedCheckins.get(next.id)
        if (frameResolution) {
          merged = mergeThreadCheckin(merged, {
            ...merged,
            resolvedAtMs: frameResolution.resolvedAtMs,
            resolvedReason: frameResolution.resolvedReason,
          })
        }
        if (merged !== next.threadCheckin) next = { ...next, threadCheckin: merged }
      }
      if (next.cards?.length) {
        const sources: MessageCardState[] = []
        const residentState = residentCards.get(next.id)
        if (residentState) sources.push(...residentState)
        const rememberedState = latestCardStates.get(next.id)
        if (rememberedState) sources.push(...rememberedState)
        const validSources = filterCardStatesForMessage(next, sources)
        if (validSources.length) {
          const mergedStates = mergeMessageCardStates(next.cardStates, validSources)
          if (mergedStates) next = { ...next, cardStates: mergedStates }
        }
      }
      return next
    })
  }

  function reconcileMessagesCheckins(incomingMessages: readonly MessageV2[]) {
    const byId = new Map<string, ThreadCheckinMeta>()
    const cardsById = new Map<string, readonly MessageCardState[]>()
    for (const message of incomingMessages) {
      if (message.threadCheckin) byId.set(message.id, message.threadCheckin)
      if (message.cardStates?.length) {
        cardsById.set(message.id, message.cardStates)
        rememberCardStates(message.id, message.cardStates)
      }
    }
    if (!byId.size && !resolvedCheckins.size && !cardsById.size && !latestCardStates.size) return false
    return cursor.mapMessages((message) => {
      let next = message
      if (next.threadCheckin) {
        let merged = next.threadCheckin
        const incoming = byId.get(next.id)
        if (incoming) merged = mergeThreadCheckin(merged, incoming)
        const frameResolution = resolvedCheckins.get(next.id)
        if (frameResolution) {
          merged = mergeThreadCheckin(merged, {
            ...merged,
            resolvedAtMs: frameResolution.resolvedAtMs,
            resolvedReason: frameResolution.resolvedReason,
          })
        }
        if (merged !== next.threadCheckin) next = { ...next, threadCheckin: merged }
      }
      if (next.cards?.length) {
        const incomingStates = latestCardStates.get(next.id) ?? cardsById.get(next.id)
        if (incomingStates?.length) {
          const validIncoming = filterCardStatesForMessage(next, incomingStates)
          if (validIncoming.length) {
            const mergedStates = mergeMessageCardStates(next.cardStates, validIncoming)
            if (mergedStates) next = { ...next, cardStates: mergedStates }
          }
        }
      }
      return next
    })
  }

  function applyBootstrap(data: PrimaryBootstrap, requestedConfigRevision: number) {
    if (!session || session.id !== data.session.id) {
      if (session) {
        highestSeenSeq = 0
        receipts = []
        pendingSend = undefined
        pendingCompact = undefined
        sealedPreviews.clear()
        resolvedCheckins.clear()
        latestCardStates.clear()
      }
      cursor.bootstrap(mergePageCheckins(data.tailMessages), data.syncedSeq, data.oldestLoadedSeq)
      dots = {}
      replyPreviews = {}
    } else {
      reconcileMessagesCheckins(data.tailMessages)
    }
    session = data.session
    activeTasks = data.activeTasks
    const snapshots = taskThreadsLevel >= 3 ? data.activeTurnStreams ?? [] : []
    streams.restore(snapshots.map(stream => stream.userMessageId ? stream : {
      ...stream, userMessageId: activeTasks.find(task => task.id === stream.turnId)?.userMessageId,
    }), taskThreadsLevel >= 3 && data.syncedSeq > cursor.syncedSeq ? data.syncedSeq : undefined)
    // A terminal message can arrive on the socket while its older bootstrap response is in flight.
    for (const stream of streams.snapshot()) {
      if (sealedPreviews.has(stream.turnId) || cursor.messages.some(message => finalReply(message) === stream.turnId)) streams.seal(stream.turnId)
    }
    // The bootstrap stream projection includes every running/cancelling ordinary worker, even
    // before its first chunk. Its origin may already be outside the message window.
    if (taskThreadsLevel >= 3 && data.activeTurnStreams) {
      const streaming = new Set(snapshots.map(stream => stream.turnId))
      const origins = new Set(data.tailMessages.map(message => message.id))
      for (const task of activeTasks) {
        if (task.source === 'worker' && task.executionStatus !== 'queued' && !origins.has(task.userMessageId) && !streaming.has(task.id)) compactTurns.add(task.id)
      }
    }
    for (const message of data.tailMessages) rememberCompact(message)
    for (const message of data.tailMessages) if (message.seq <= cursor.syncedSeq) sealPreview(message)
    const active = new Set(activeTasks.map(({ id }) => id))
    for (const turnId of compactTurns) if (!active.has(turnId)) compactTurns.delete(turnId)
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
      const mergedPage = mergePageCheckins(page)
      for (const message of mergedPage) rememberCompact(message)
      const result = cursor.receive('delta', mergedPage)
      const cleared = mergedPage.filter(({ seq }) => seq <= cursor.syncedSeq).map(sealPreview).some(Boolean)
      streams.caughtUp(cursor.syncedSeq)
      if (result.advanced || cleared) publish()
      if (result.gap) throw new Error(t('errors.catchupGap'))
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

  const threadItemsSync = createThreadItemsSync({
    sessionId,
    api,
    signal,
    publish,
    isConnected: () => status === 'connected',
    isWireOpen: () => wireOpen,
    getGeneration: () => connectionGeneration,
  })

  const refresh = new InvalidateSync(async () => {
    if (!wireOpen) return
    const generation = connectionGeneration
    const revision = metadataRevision
    const receiptRevision = receiptsRevision
    const offeredRevision = capabilitiesRevision
    const requestedConfigRevision = configRevision
    const directoryAtRequest = directoryRevision?.() ?? 0
    const buffered: StreamFrame[] = []
    if (sessionId) bootstrapFrames = buffered
    const [data, offered] = await Promise.all([
      api.bootstrap(sessionId),
      sessionId ? null : capabilitiesGeneration === generation && capabilities ? Promise.resolve(capabilities) : api.capabilities(),
    ])
    if (signal.aborted || !wireOpen || connectionGeneration !== generation) return
    if (sessionId && data.session.id !== sessionId) throw new Error(t('errors.sessionMismatch'))
    taskThreadsLevel = sessionId ? data.taskThreadsLevel ?? 0 : 0
    if (metadataRevision === revision || !session) applyBootstrap(data, requestedConfigRevision)
    else if (session.id === data.session.id) reconcileMessagesCheckins(data.tailMessages)
    // Hydrate items independently of metadataRevision races; errors stay local to the Items tab.
    threadItemsSync.applyBootstrap({
      taskThreadsLevel,
      threadItems: data.threadItems,
      threadItemsError: data.threadItemsError,
    })
    bootstrapFrames = undefined
    if (taskThreadsLevel >= 3) for (const frame of buffered) receiveStream(frame)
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
    bootstrapFrames = undefined
    if (sessionId && error instanceof GatewayError && error.status === 404) {
      unavailable = true
      publish()
    } else recover()
  })

  function receiveMessage(message: MessageV2) {
    if (message.sessionId !== (sessionId ?? session?.id)) return
    const normalized = (message.threadCheckin || message.cards?.length) ? mergePageCheckins([message])[0]! : message
    rememberCompact(normalized)
    highestSeenSeq = Math.max(highestSeenSeq, normalized.seq)
    if (!session || paging) {
      needsCatchup ||= highestSeenSeq > cursor.syncedSeq
      return
    }
    const result = cursor.receive('push', [normalized])
    if (result.gap) {
      needsCatchup = true
      catchup.invalidate()
    }
    const turnId = normalized.turnId
    if (taskThreadsLevel >= 3 && result.advanced && !cursor.viewingHistory && (normalized.role === 'user' || Boolean(normalized.autoReply)) && turnId
      && !activeTasks.some(task => task.id === turnId) && !sealedPreviews.has(turnId)
      && !cursor.messages.some(item => finalReply(item) === turnId)) {
      streams.expectTurn(turnId, normalized.id)
    }
    const cleared = !result.gap && sealPreview(normalized)
    streams.caughtUp(cursor.syncedSeq)
    if (result.advanced || cleared) publish()
  }

  function updateTask(task: TurnV2) {
    const prior = activeTasks.find(({ id }) => id === task.id)
    const preview = replyPreviews[task.id]
    if (task.generation < (prior?.generation ?? preview?.generation ?? 0)) return
    const active = isActiveTurn(task.executionStatus)
    if ((!prior || !active) && activeTasksTotal > activeTasks.length) refresh.invalidate()
    if (sessionId && taskThreadsLevel >= 3) {
      streams.handoff(task)
      if (cursor.messages.some(message => finalReply(message) === task.id) || sealedPreviews.has(task.id)) streams.seal(task.id)
    }
    if (!active) {
      compactTurns.delete(task.id)
      sealedPreviews.delete(task.id)
    }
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
      case 'turn.step':
      case 'turn.stream':
        if (!sessionId || sessionId !== frame.sessionId) return
        bootstrapFrames?.push(frame)
        if (taskThreadsLevel < 3) return
        receiveStream(frame)
        break
      case 'reply.preview': {
        if (taskThreadsLevel >= 3) return
        const { turnId, generation, text } = frame
        const task = activeTasks.find((active) => active.id === turnId && active.generation === generation && active.executionStatus === 'running')
        if (!task || frame.sessionId !== session?.id || sealedPreviews.has(turnId) || cursor.messages.some((message) => finalReply(message) === turnId)) return
        const existing = replyPreviews[turnId]
        const origin = existing?.generation === generation ? undefined : cursor.messages.find((m) => m.id === task.userMessageId)
        const afterSeq = existing?.generation === generation
          ? existing.afterSeq
          : Math.max(cursor.syncedSeq, cursor.messages.at(-1)?.seq ?? 0, origin?.seq ?? 0)
        replyPreviews = { ...replyPreviews, [turnId]: { generation, text, userMessageId: task.userMessageId, title: task.title, afterSeq } }
        break
      }
      case 'task_thread.checkin_resolved': {
        if (sessionId || (session && frame.primarySessionId !== session.id)) return
        for (const id of frame.messageIds) {
          rememberResolvedCheckin(id, frame.resolvedAtMs, frame.resolvedReason)
        }
        const ids = new Set(frame.messageIds)
        const changed = cursor.mapMessages((message) => {
          if (!ids.has(message.id) || !message.threadCheckin) return message
          const nextCheckin = mergeThreadCheckin(message.threadCheckin, {
            ...message.threadCheckin,
            resolvedAtMs: frame.resolvedAtMs,
            resolvedReason: frame.resolvedReason,
          })
          return nextCheckin === message.threadCheckin ? message : { ...message, threadCheckin: nextCheckin }
        })
        if (!changed) return
        break
      }
      case 'message.cards_updated': {
        if (sessionId && frame.sessionId !== sessionId) return
        if (!sessionId && session && frame.sessionId !== session.id) return
        if (!applyCardStates(frame.messageId, frame.cardStates)) return
        break
      }
      case 'task_thread.item_created': {
        threadItemsSync.receive(frame.item)
        return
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
      threadItemsSync.onWireReconnect()
      needsAnchorRefresh = Boolean(session)
      refresh.invalidate()
      return
    }
    bootstrapFrames = undefined
    connectionGeneration++
    threadItemsSync.onWireDisconnect()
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
      const mergedPage = mergePageCheckins(page)
      if (latest) {
        for (const message of mergedPage) sealPreview(message)
        cursor.showLatest(mergedPage)
      }
      else cursor.prepend(mergedPage)
    } finally {
      paging = false
      catchup.invalidate()
      publish()
    }
  }

  function stoppableTask() {
    if (!sessionId) return undefined
    const candidates = activeTasks.filter(task => task.source === 'worker' && !compactTurns.has(task.id))
    return candidates.find(task => task.executionStatus !== 'queued') ?? candidates.at(-1)
  }

  return {
    wireStatus,
    receive,
    refresh: () => refresh.invalidate(),
    ownsTurn(id: string) {
      return activeTasks.some(({ id: turnId }) => turnId === id) || permissions.some(({ turnId }) => turnId === id)
        || receipts.some(({ turnId }) => turnId === id) || cursor.messages.some(({ turnId }) => turnId === id)
    },
    hasMessage(id: string) {
      return cursor.messages.some((message) => message.id === id)
    },
    updateCardStates(messageId: string, cardStates: readonly MessageCardState[]) {
      if (applyCardStates(messageId, cardStates)) publish()
    },
    reconcileCheckins(page: readonly MessageV2[]) {
      return reconcileMessagesCheckins(mergePageCheckins(page))
    },
    reconcileAfterBootstrap() {
      needsCatchup = true
      refresh.invalidate()
    },
    snapshot: () => ({
      status, submitting, compacting, unavailable, capabilities, modelCapabilities, session, activeTasks, activeTasksTotal, permissions, memory, memoryRevision,
      taskThreadsLevel, activeTurnStreams: streams.snapshot(),
      activeNonCompactTask: stoppableTask(),
      compactingTurn: Boolean(sessionId && activeTasks.some((task) => compactTurns.has(task.id))),
      config, dots, replyPreviews, receipts, paging, taskRevision, remindersRevision, routinesRevision, heartbeatRevision, appsRevision, ambientRevision, messages: cursor.messages,
      oldestLoadedSeq: cursor.oldestLoadedSeq, viewingHistory: cursor.viewingHistory,
      ...threadItemsSync.snapshot(),
    }),
    browse,
    loadOlderItems: threadItemsSync.loadOlder,
    retryItems: threadItemsSync.retry,
    updateMemory,
    refreshCapabilities() {
      capabilitiesRevision++
      capabilitiesGeneration = -1
      modelCapabilitiesRevision++
      modelCapabilitiesGeneration = -1
      refresh.invalidate()
    },
    async send(input: Omit<TaskThreadMessageRequest, 'localId' | 'interrupt'>) {
      if (submitting || !session || status !== 'connected') return false
      submitting = true
      publish()
      try {
        const payload = JSON.stringify(input)
        const localId = pendingSend?.payload === payload ? pendingSend.localId : crypto.randomUUID()
        pendingSend = { payload, localId }
        const { message } = await api.send({ ...input, localId, ...(taskThreadsLevel >= 3 && { interrupt: true }) }, sessionId)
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
      if (!sessionId || activeTasksTotal > 0 || compacting || submitting || !session || status !== 'connected') return false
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
        rememberCompact(message)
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
