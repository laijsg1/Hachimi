import { messageCardStateSchema } from '@hachimi/protocol'
import type {
  CardRespondRequest, CardRespondResponse, MessageCardState,
  SessionConfigPatch, TaskThreadCreate, TaskThreadStartRequest, WsFrameV2,
} from '@hachimi/protocol'
import { t } from '../i18n/index.ts'
import { createGatewayApi, GatewayError, messagePageSize } from './gateway-api.ts'
import { createSessionReplica } from './session-replica.ts'
import { createTaskThreadDirectory } from './task-thread-directory.ts'
import { startWsClient } from './ws-client.ts'
import type { ConnectionStatus } from './ws-client.ts'

export type CardRespondResult =
  | { ok: true; response: CardRespondResponse }
  | { ok: false; conflict: true; code: 'card_conflict' | 'thread_stale'; cardState: MessageCardState }
  | { ok: false; conflict: false; error: string }

function frameSession(frame: WsFrameV2) {
  switch (frame.type) {
    case 'message.created':
    case 'scheduled_reminder': return frame.message.sessionId
    case 'session.updated': return frame.session.id
    case 'task.updated': return frame.task.sessionId
    case 'permission.updated': return frame.permission.sessionId
    case 'turn.updated': return frame.turn.sessionId
    case 'receipt.updated':
    case 'message.cards_updated':
    case 'task_thread.item_created':
    case 'turn.step':
    case 'turn.stream':
    case 'reply.preview':
    case 'dot.state': return frame.sessionId
    default: return undefined
  }
}

export function createWorkbenchReplica(
  origin: string,
  token: string,
  publish: () => void,
  onUnauthorized?: () => void,
  onProtocolError?: (message: string) => void,
) {
  const life = new AbortController()
  const { signal } = life
  const api = createGatewayApi(origin, token, signal, onUnauthorized)
  const directory = createTaskThreadDirectory(signal, publish)
  const threads = new Map<string, ReturnType<typeof createSessionReplica>>()
  const beforePrimary = new Set<string>()
  let primaryId: string | undefined
  let activeSessionId: string | null = null
  let supportsActiveSession = false
  let wire: ConnectionStatus = 'reconnecting'
  let desktopUpdates = 0
  let generation = 0
  const shared = { api, signal, publish, recover: () => socket.reconnect() }
  const primary = createSessionReplica({
    ...shared,
    directoryRevision: directory.revision,
    onBootstrap(data, revision) {
      directory.readAnchors(data.tailMessages)
      if (data.taskThreads && data.recentDirectories) {
        directory.hydrate(data.taskThreads, data.recentDirectories, revision)
      }
      const nextSupports = (data.taskThreadsLevel ?? 0) >= 4
      const becameSupported = nextSupports && !supportsActiveSession
      supportsActiveSession = nextSupports
      if (!primaryId && beforePrimary.has(data.session.id)) primary.reconcileAfterBootstrap()
      primaryId = data.session.id
      if (!activeSessionId) activeSessionId = data.session.id
      beforePrimary.clear()
      if (becameSupported) socket.syncAppState()
    },
    async refreshAnchors(messages, tail) {
      const known = new Set(tail.map(({ id }) => id))
      const older = messages.filter(({ id, taskThread, threadCheckin }) => !known.has(id) && (
        Boolean(taskThread) || Boolean(threadCheckin && (!threadCheckin.resolvedAtMs || threadCheckin.resolvedReason === 'viewed'))
      ))
      const requested = generation
      let seq = older[0]?.seq
      const last = older.at(-1)?.seq
      let reconciled = false
      while (seq !== undefined && last !== undefined && seq <= last) {
        const page = await api.messages('after', seq - 1, messagePageSize)
        if (requested !== generation || signal.aborted) return
        directory.readAnchors(page)
        if (primary.reconcileCheckins(page)) reconciled = true
        const end = page.at(-1)?.seq
        if (end === undefined || end < seq) break
        seq = end + 1
      }
      if (older.length || reconciled) publish()
    },
  })

  function receive(frame: WsFrameV2) {
    if (frame.type === 'desktop.updated') {
      desktopUpdates++
      publish()
      return
    }
    if (frame.type === 'task_thread.updated') {
      directory.update(frame.taskThread)
      publish()
      return
    }
    if (frame.type === 'task_thread.checkin_resolved') {
      if (frame.primarySessionId === primaryId || !primaryId) primary.receive(frame)
      return
    }
    const id = frameSession(frame)
    if (id !== undefined) {
      if (id === primaryId) primary.receive(frame)
      else if (threads.has(id)) threads.get(id)?.receive(frame)
      else if (!primaryId && beforePrimary.size < 1024) beforePrimary.add(id)
      return
    }
    if (frame.type === 'receipt.updated') {
      const replicas = [primary, ...threads.values()]
      const owner = replicas.find((replica) => replica.ownsTurn(frame.receipt.turnId))
      if (owner) owner.receive(frame)
      else for (const replica of replicas) replica.refresh()
      return
    }
    primary.receive(frame)
  }

  const socket = startWsClient({
    origin, ticket: api.ticket, signal, onFrame: receive, onProtocolMismatch: onProtocolError,
    getActiveSessionId: () => activeSessionId ?? primaryId ?? null,
    canSendActiveSession: () => supportsActiveSession,
    onStatus(next) {
      if (next === 'connected') return
      wire = next
      generation++
      primary.wireStatus(next)
      for (const replica of threads.values()) replica.wireStatus(next)
      publish()
    },
    onOpen() {
      desktopUpdates++
      wire = 'connected'
      primary.wireStatus(wire)
      for (const replica of threads.values()) replica.wireStatus(wire)
    },
  })

  return {
    ...primary,
    api,
    signal,
    close: () => life.abort(),
    snapshot() {
      const data = primary.snapshot()
      return { ...data, desktopUpdates, messages: directory.project(data.messages), taskThreads: directory.active(), recentDirectories: directory.directories() }
    },
    thread(id: string) { return threads.get(id) },
    metadata: directory.get,
    setActiveSessionId(next: string | null) {
      if (next === activeSessionId) return
      activeSessionId = next
      if (supportsActiveSession) socket.syncAppState()
    },
    openThread(id: string) {
      if (threads.has(id)) return
      const replica = createSessionReplica({
        ...shared, sessionId: id,
        onBootstrap(data) { if (data.taskThread) directory.update(data.taskThread) },
      })
      threads.set(id, replica)
      replica.wireStatus(wire)
    },
    async createThread(input: TaskThreadCreate) {
      const { taskThread } = await api.createThread(input)
      signal.throwIfAborted()
      directory.update(taskThread)
      primary.reconcileAfterBootstrap()
      return taskThread.sessionId
    },
    async patchThreadConfig(id: string, patch: SessionConfigPatch) {
      const taskThread = await api.patchThreadConfig(id, patch)
      signal.throwIfAborted()
      directory.update(taskThread)
      publish()
      return taskThread
    },
    async startThread(id: string, body?: TaskThreadStartRequest) {
      const { taskThread } = await api.startThread(id, body)
      signal.throwIfAborted()
      directory.update(taskThread)
      threads.get(id)?.reconcileAfterBootstrap()
      publish()
      return taskThread
    },
    async dismissThread(id: string) {
      const taskThread = await api.dismissThread(id)
      signal.throwIfAborted()
      directory.update(taskThread)
      publish()
      return taskThread
    },
    async respondCard(input: CardRespondRequest): Promise<CardRespondResult> {
      const syncCardState = (cardState: MessageCardState) => {
        let matched = false
        if (primary.hasMessage(input.messageId)) {
          primary.updateCardStates(input.messageId, [cardState])
          matched = true
        }
        for (const replica of threads.values()) {
          if (replica.hasMessage(input.messageId)) {
            replica.updateCardStates(input.messageId, [cardState])
            matched = true
          }
        }
        if (!matched) primary.updateCardStates(input.messageId, [cardState])
      }
      try {
        const response = await api.respondCard(input)
        signal.throwIfAborted()
        syncCardState(response.cardState)
        if (response.targetSessionId === primaryId) primary.reconcileAfterBootstrap()
        else threads.get(response.targetSessionId)?.reconcileAfterBootstrap()
        return { ok: true, response }
      } catch (error) {
        if (signal.aborted) throw error
        if (error instanceof GatewayError && error.status === 409 && error.body && typeof error.body === 'object' && 'cardState' in error.body) {
          const parsed = messageCardStateSchema.safeParse((error.body as { cardState: unknown }).cardState)
          if (parsed.success) {
            syncCardState(parsed.data)
            const code = error.code === 'thread_stale' || parsed.data.status === 'stale' ? 'thread_stale' : 'card_conflict'
            return { ok: false, conflict: true, code, cardState: parsed.data }
          }
        }
        return {
          ok: false,
          conflict: false,
          error: error instanceof GatewayError && error.status === 404
            ? t('errors.nav.notFound')
            : t('chat.card.submitFailed'),
        }
      }
    },
  }
}
