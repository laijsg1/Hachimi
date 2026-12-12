import { randomUUID } from 'node:crypto'
import type { startComposioMock } from '@hachimi/composio-mock'
import {
  ambientResponseSchema,
  isActiveTurn,
  primaryBootstrapSchema,
  taskThreadBootstrapSchema,
  wsFrameV2Schema,
  wsTicketSchema,
} from '@hachimi/protocol'
import type {
  AmbientResponse,
  MessageV2,
  PermissionRequest,
  TurnV2,
  WatchItem,
  WsFrameV2,
} from '@hachimi/protocol'
import type { Gateway } from '@hachimi/server/product-harness'
import type { Connector } from '../../contracts/targets.ts'
import type { AutoStartedThreadRecord, NonBlockingMilestoneCheckin, ProductHarnessMode } from './product-episode-types.ts'
import { checkinRequestsUserAction } from './product-simulator.ts'
import type { UserSimulatorPolicy } from './product-simulator.ts'
import type { VirtualClock } from './product-world-ports.ts'

export type TurnStepRecord = {
  turnId: string
  sessionId: string
  seq: number
  text: string
}

export type SettledPending = {
  permissions: PermissionRequest[]
  checkins: MessageV2[]
  pendingWatches: WatchItem[]
  activeTasks: TurnV2[]
  activeThreadIds: string[]
  pendingStartThreadIds: string[]
  activeSupervisorJobs: boolean
}

export type SettledOutcome = {
  state: 'idle' | 'blocked_on_user' | 'timeout'
  pending: SettledPending
}

export type DualWebSocketHandle = {
  ws: WebSocket
  sendFrame: (frame: object) => void
  syncState: (state: 'active' | 'inactive' | 'background', activeSessionId?: string | null) => Promise<void>
  close: () => Promise<void>
}

export type EpisodeRuntimeClient = {
  primarySessionId: string
  phoneWs: DualWebSocketHandle
  turnSteps: TurnStepRecord[]
  permissionsObserved: Map<string, PermissionRequest>
  settledStates: ('idle' | 'blocked_on_user' | 'timeout')[]
  autoStartedThreads: AutoStartedThreadRecord[]
  nonBlockingMilestoneCheckins: NonBlockingMilestoneCheckin[]
  accountIdToConnector: ReadonlyMap<string, Connector>
  api: <T = unknown>(method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>) => Promise<T>
  ensureConnector: (connector: Connector, grantWriteTools?: readonly string[]) => Promise<string>
  getAmbient: () => Promise<AmbientResponse>
  approveSource: (connector: Connector, mode: 'approve' | 'approve_with_backfill') => Promise<void>
  tickUntilQuiescent: (maxTicks?: number) => Promise<void>
  settled: (maxWaitMs?: number) => Promise<SettledOutcome>
  driveWithSimulator: (
    simulator: UserSimulatorPolicy,
    maxRounds?: number,
    options?: { autoStartPendingThreads?: boolean },
  ) => Promise<{ outcome: SettledOutcome; stoppedEarly: boolean }>
  close: () => Promise<void>
}

export function resolveQuietHoursWindow(startMs: number): { startMinute: number; endMinute: number; timeZone: string } {
  const date = new Date(startMs)
  const utcMinute = date.getUTCHours() * 60 + date.getUTCMinutes()
  const startMinute = (utcMinute - 60 + 1440) % 1440
  const endMinute = (startMinute + 720) % 1440
  return { startMinute, endMinute, timeZone: 'UTC' }
}

export async function openDualWebSocket(
  url: string,
  onFrame: (frame: WsFrameV2) => void,
): Promise<DualWebSocketHandle> {
  const ws = new WebSocket(url)
  const pongWaiters = new Map<number, () => void>()

  await new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      cleanup()
      resolve()
    }
    const onError = () => {
      cleanup()
      reject(new Error('WS_CONNECT_FAILED: ' + url))
    }
    const onClose = () => {
      cleanup()
      reject(new Error('WS_CLOSED_BEFORE_OPEN: ' + url))
    }
    const cleanup = () => {
      ws.removeEventListener('open', onOpen)
      ws.removeEventListener('error', onError)
      ws.removeEventListener('close', onClose)
    }
    ws.addEventListener('open', onOpen)
    ws.addEventListener('error', onError)
    ws.addEventListener('close', onClose)
  })

  ws.addEventListener('message', (event) => {
    try {
      const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data as ArrayBuffer).toString('utf8')
      const parsed = wsFrameV2Schema.safeParse(JSON.parse(raw))
      if (!parsed.success) return
      const frame = parsed.data
      if (frame.type === 'pong') {
        const resolve = pongWaiters.get(frame.sentAtMs)
        if (resolve) {
          pongWaiters.delete(frame.sentAtMs)
          resolve()
        }
      }
      onFrame(frame)
    } catch {
      // Ignore malformed frame
    }
  })

  function sendFrame(frame: object) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(frame))
    }
  }

  async function syncState(state: 'active' | 'inactive' | 'background', activeSessionId?: string | null) {
    sendFrame({
      version: 2,
      kind: 'ephemeral',
      type: 'app.state',
      state,
      ...(activeSessionId !== undefined && { activeSessionId }),
    })
    const sentAtMs = Date.now() + Math.floor(Math.random() * 1000)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        pongWaiters.delete(sentAtMs)
        reject(new Error('WS_PING_TIMEOUT'))
      }, 5000).unref()
      pongWaiters.set(sentAtMs, () => {
        clearTimeout(timer)
        resolve()
      })
      sendFrame({ version: 2, kind: 'ephemeral', type: 'ping', sentAtMs })
    })
  }

  async function close() {
    if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1000).unref()
      ws.addEventListener('close', () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
      ws.close()
    })
  }

  return { ws, sendFrame, syncState, close }
}

function resolveDefaultSettledMs(mode: ProductHarnessMode, explicit?: number): number {
  if (explicit !== undefined) return explicit
  const envRaw = process.env.HACHIMI_EVAL_SETTLED_TIMEOUT_MS
  if (envRaw) {
    const parsed = Number(envRaw)
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed)
  }
  return mode === 'fake-agy' ? 15_000 : 180_000
}

export async function createEpisodeRuntimeClient(params: {
  baseUrl: string
  authToken: string
  timeoutMs: number
  mode: ProductHarnessMode
  defaultSettledTimeoutMs?: number
  clock: VirtualClock
  mock: Awaited<ReturnType<typeof startComposioMock>>
  gateway: Pick<Gateway, 'ambient'>
  registerPushToken: boolean
  hasActiveSupervisorJobs?: () => boolean
}): Promise<EpisodeRuntimeClient> {
  const { baseUrl, authToken, timeoutMs, mode, clock, mock, gateway, registerPushToken, hasActiveSupervisorJobs } = params
  const defaultSettledMs = resolveDefaultSettledMs(mode, params.defaultSettledTimeoutMs)
  const turnSteps: TurnStepRecord[] = []
  const permissionsObserved = new Map<string, PermissionRequest>()
  const settledStates: ('idle' | 'blocked_on_user' | 'timeout')[] = []
  const autoStartedThreads: AutoStartedThreadRecord[] = []
  const nonBlockingMilestoneCheckins: NonBlockingMilestoneCheckin[] = []
  const handledCheckinIds = new Set<string>()
  const startedPendingThreadIds = new Set<string>()
  const connectedAccounts = new Map<Connector, string>()
  const accountIdToConnector = new Map<string, Connector>()

  async function api<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    const response = await fetch(baseUrl + path, {
      method,
      headers: {
        authorization: 'Bearer ' + authToken,
        ...(body !== undefined && { 'content-type': 'application/json' }),
        ...extraHeaders,
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    if (!response.ok) {
      throw new Error(`HTTP_${response.status} ${method} ${path}: ${text}`)
    }
    return (text ? JSON.parse(text) : undefined) as T
  }

  async function issueWsTicket(): Promise<string> {
    const raw = await api<unknown>('POST', '/api/ws-ticket')
    return wsTicketSchema.parse(raw).ticket
  }

  const frameWaiters = new Set<() => void>()
  const notifyFrame = () => {
    for (const resolve of frameWaiters) resolve()
    frameWaiters.clear()
  }
  const waitNextFrame = (ms: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      frameWaiters.delete(done)
      resolve()
    }, ms).unref()
    const done = () => {
      clearTimeout(timer)
      resolve()
    }
    frameWaiters.add(done)
  })

  const wsBase = baseUrl.replace(/^http:/u, 'ws:')
  const [ticketObserver, ticketPhone] = await Promise.all([issueWsTicket(), issueWsTicket()])
  const observerWs = await openDualWebSocket(
    `${wsBase}/ws?protocol=2&taskThreads=6&appState=background&ticket=${encodeURIComponent(ticketObserver)}`,
    (frame) => {
      if (frame.type === 'turn.step') {
        turnSteps.push({ turnId: frame.turnId, sessionId: frame.sessionId, seq: frame.step.seq, text: frame.step.text })
      } else if (frame.type === 'permission.updated') {
        permissionsObserved.set(frame.permission.id, frame.permission)
      } else if (frame.type === 'message.created' && frame.message.steps?.length) {
        for (const s of frame.message.steps) {
          if (!turnSteps.some((existing) => existing.sessionId === frame.message.sessionId && existing.seq === s.seq && existing.text === s.text)) {
            turnSteps.push({
              turnId: frame.message.turnId ?? frame.message.id,
              sessionId: frame.message.sessionId,
              seq: s.seq,
              text: s.text,
            })
          }
        }
      }
      notifyFrame()
    },
  )
  const phoneWs = await openDualWebSocket(
    `${wsBase}/ws?protocol=2&taskThreads=6&appState=background&ticket=${encodeURIComponent(ticketPhone)}`,
    () => {},
  )

  try {
    const initialBootstrap = primaryBootstrapSchema.parse(await api('GET', '/api/primary/bootstrap?limit=50&taskLimit=50&taskThreads=6'))
    const primarySessionId = initialBootstrap.session.id

    if (registerPushToken) {
      await api('POST', '/api/push-tokens', { token: 'eval-apns-device-token' }, { 'accept-language': 'zh-CN' })
    }

    async function ensureConnector(connector: Connector, grantWriteTools?: readonly string[]): Promise<string> {
      const existing = connectedAccounts.get(connector)
      if (existing) return existing
      const created = await api<{ id: string }>('POST', '/api/apps/composio/accounts', {
        label: `eval-${connector}`,
        toolkit: connector,
      })
      const started = await api<{ authorizeUrl: string }>('POST', `/api/apps/composio/accounts/${created.id}/connect`)
      const completed = mock.completeOAuth(started.authorizeUrl, true, 'success')
      await api('POST', '/api/apps/oauth/complete', { callbackUrl: completed.callbackUrl })
      if (grantWriteTools?.length) {
        await api('PATCH', `/api/apps/composio/accounts/${created.id}/tools`, {
          tools: grantWriteTools.map((name) => ({ name, granted: true, access: 'write' })),
        })
      }
      connectedAccounts.set(connector, created.id)
      accountIdToConnector.set(created.id, connector)
      return created.id
    }

    async function getAmbient(): Promise<AmbientResponse> {
      return ambientResponseSchema.parse(await api('GET', '/api/ambient?v=2'))
    }

    async function approveSource(connector: Connector, mode: 'approve' | 'approve_with_backfill'): Promise<void> {
      const accountId = await ensureConnector(connector)
      const state = await getAmbient()
      const grant = state.grants.find((g) => g.accountId === accountId)
        ?? state.grants.find((g) => g.label.toLowerCase() === `eval-${connector}`)
      if (!grant) throw new Error('AMBIENT_GRANT_NOT_FOUND: ' + connector)
      await api('PATCH', `/api/ambient/sources/${grant.id}`, {
        action: mode,
        grantGeneration: grant.grantGeneration,
      })
    }

    async function tickUntilQuiescent(maxTicks = 45): Promise<void> {
      let lastSignature = ''
      let stableCount = 0
      const patrolAdvancesByWatch = new Map<string, number>()
      for (let i = 0; i < maxTicks; i++) {
        await gateway.ambient.tick()
        const [ambient, bootstrap] = await Promise.all([
          getAmbient(),
          api<{ syncedSeq: number }>('GET', '/api/primary/bootstrap?limit=5&taskLimit=5&taskThreads=6'),
        ])
        const signature = JSON.stringify({
          grants: ambient.grants.map((g) => ({
            id: g.id,
            gen: g.grantGeneration,
            lastSyncAtMs: g.lastSyncAtMs,
            lastStatus: g.lastStatus,
            backfill: g.backfill
              ? {
                status: g.backfill.status,
                from: g.backfill.coveredFromMs,
                to: g.backfill.coveredToMs,
                newWatches: g.backfill.newWatches,
                updatedWatches: g.backfill.updatedWatches,
              }
              : null,
          })),
          watches: ambient.watches.map((w) => ({
            id: w.id,
            approvalStatus: w.approvalStatus,
            status: w.status,
            lastCheckedAtMs: w.lastCheckedAtMs,
            nextCheckAtMs: w.nextCheckAtMs,
          })),
          syncedSeq: bootstrap.syncedSeq,
        })

        const nowMs = clock.now()
        const hasRunningBackfill = ambient.grants.some((g) => g.enabled && g.backfill?.status === 'running')
        const pendingInitialWatches = ambient.watches.filter((w) =>
          w.approvalStatus === 'approved'
          && (w.status === 'watching' || w.status === 'notified')
          && w.lastCheckedAtMs === null
          && w.expiresAtMs > nowMs
          && (patrolAdvancesByWatch.get(w.id) ?? 0) < 1,
        )
        const hasDueWatch = ambient.watches.some((w) =>
          w.approvalStatus === 'approved'
          && (w.status === 'watching' || w.status === 'notified')
          && w.nextCheckAtMs <= nowMs
          && w.expiresAtMs > nowMs,
        )

        const advanceForPendingWatches = () => {
          if (pendingInitialWatches.length === 0) return false
          const minNext = Math.min(...pendingInitialWatches.map((w) => w.nextCheckAtMs))
          if (minNext > nowMs && minNext - nowMs <= 24 * 3_600_000) {
            for (const w of pendingInitialWatches) {
              if (w.nextCheckAtMs === minNext) {
                patrolAdvancesByWatch.set(w.id, (patrolAdvancesByWatch.get(w.id) ?? 0) + 1)
              }
            }
            clock.advance(minNext - nowMs + 1_000)
            return true
          }
          return false
        }

        if (signature !== lastSignature) {
          lastSignature = signature
          stableCount = 0
          if (hasRunningBackfill) {
            clock.advance(60_000)
          } else if (!hasDueWatch) {
            advanceForPendingWatches()
          }
          continue
        }

        if (stableCount === 0) {
          if (hasRunningBackfill) {
            clock.advance(60_000)
            stableCount += 1
            continue
          }
          if (advanceForPendingWatches()) {
            stableCount += 1
            continue
          }
        }

        stableCount += 1
        if (stableCount >= 2) return
      }
    }

    async function readSettledPending(): Promise<SettledPending> {
      const [bootstrapRaw, ambient] = await Promise.all([
        api('GET', '/api/primary/bootstrap?limit=50&taskLimit=50&taskThreads=6'),
        getAmbient(),
      ])
      const bootstrap = primaryBootstrapSchema.parse(bootstrapRaw)
      const threads = bootstrap.taskThreads ?? []
      const activeThreadIds = threads
        .filter((t) => ['queued', 'running', 'awaiting_permission'].includes(t.status))
        .map((t) => t.sessionId)
      const pendingStartThreadIds = threads
        .filter((t) => t.status === 'pending_start')
        .map((t) => t.sessionId)

      const threadPermissions: PermissionRequest[] = []
      for (const threadId of activeThreadIds) {
        const tb = taskThreadBootstrapSchema.parse(await api('GET', `/api/task-threads/${threadId}/bootstrap?limit=20&taskLimit=20&taskThreads=6`))
        threadPermissions.push(...tb.pendingPermissions)
      }

      const permissionById = new Map<string, PermissionRequest>()
      for (const p of [...bootstrap.pendingPermissions, ...threadPermissions]) {
        permissionById.set(p.id, p)
        permissionsObserved.set(p.id, p)
      }
      for (const p of permissionsObserved.values()) {
        if (p.status === 'pending' && !permissionById.has(p.id)) {
          permissionById.set(p.id, p)
        }
      }

      const checkins: MessageV2[] = []
      for (const message of bootstrap.tailMessages) {
        if (!message.threadCheckin || message.threadCheckin.resolvedAtMs !== null) continue
        if (handledCheckinIds.has(message.id)) continue
        if (checkinRequestsUserAction(message)) {
          checkins.push(message)
        } else {
          handledCheckinIds.add(message.id)
          nonBlockingMilestoneCheckins.push({
            messageId: message.id,
            threadSessionId: message.threadCheckin.threadSessionId,
            category: message.threadCheckin.category,
            summary: message.threadCheckin.summary,
            text: message.text,
          })
        }
      }
      const pendingWatches = ambient.watches.filter((w) => w.approvalStatus === 'pending_approval')
      const activeTasks = bootstrap.activeTasks.filter((t) => isActiveTurn(t.executionStatus))
      const activeSupervisorJobs = hasActiveSupervisorJobs?.() ?? false

      return {
        permissions: [...permissionById.values()],
        checkins,
        pendingWatches,
        activeTasks,
        activeThreadIds,
        pendingStartThreadIds,
        activeSupervisorJobs,
      }
    }

    async function settled(maxWaitMs = Math.min(timeoutMs, defaultSettledMs)): Promise<SettledOutcome> {
      const deadline = Date.now() + maxWaitMs
      let lastSignature = ''
      let stableCount = 0
      for (;;) {
        const pending = await readSettledPending()
        const isBlocked = pending.permissions.length > 0
          || pending.checkins.length > 0
          || pending.pendingWatches.length > 0
        const isIdle = !isBlocked
          && pending.activeTasks.length === 0
          && pending.activeThreadIds.length === 0
          && !pending.activeSupervisorJobs

        const signature = JSON.stringify({
          p: pending.permissions.map((x) => x.id),
          c: pending.checkins.map((x) => x.id),
          w: pending.pendingWatches.map((x) => x.id),
          t: pending.activeTasks.map((x) => `${x.id}:${x.executionStatus}`),
          th: pending.activeThreadIds,
          sup: pending.activeSupervisorJobs,
        })

        if (isBlocked || isIdle) {
          if (signature === lastSignature) {
            stableCount += 1
            if (stableCount >= 2) {
              const state = isBlocked ? 'blocked_on_user' : 'idle'
              settledStates.push(state)
              return { state, pending }
            }
          } else {
            lastSignature = signature
            stableCount = 0
          }
        } else {
          lastSignature = signature
          stableCount = 0
        }

        if (Date.now() >= deadline) {
          settledStates.push('timeout')
          return { state: 'timeout', pending }
        }
        await waitNextFrame(35)
      }
    }

    async function driveWithSimulator(
      simulator: UserSimulatorPolicy,
      maxRounds = 12,
      options?: { autoStartPendingThreads?: boolean },
    ): Promise<{ outcome: SettledOutcome; stoppedEarly: boolean }> {
      for (let round = 0; round < maxRounds; round++) {
        const outcome = await settled()
        if (outcome.state === 'timeout') {
          return { outcome, stoppedEarly: false }
        }
        if (outcome.state === 'idle') {
          const nextPending = options?.autoStartPendingThreads
            ? outcome.pending.pendingStartThreadIds.find((id) => !startedPendingThreadIds.has(id))
            : undefined
          if (!nextPending) {
            return { outcome, stoppedEarly: false }
          }
          startedPendingThreadIds.add(nextPending)
          autoStartedThreads.push({ sessionId: nextPending, startedAtMs: clock.now() })
          await api('POST', `/api/task-threads/${nextPending}/start`, {})
          continue
        }
        const { pending } = outcome
        const targetItem = pending.permissions[0]
          ? { kind: 'permission' as const, permission: pending.permissions[0] }
          : pending.pendingWatches[0]
            ? { kind: 'watch' as const, watch: pending.pendingWatches[0] }
            : pending.checkins[0]
              ? { kind: 'checkin' as const, message: pending.checkins[0] }
              : undefined
        if (!targetItem) return { outcome, stoppedEarly: false }

        if (targetItem.kind === 'checkin') {
          handledCheckinIds.add(targetItem.message.id)
        }
        const action = simulator.decide(targetItem)
        if (action.type === 'resolve_permission') {
          const resolved = await api<PermissionRequest>('POST', `/api/permissions/${action.permissionId}/resolve`, action.decision)
          permissionsObserved.set(resolved.id, resolved)
        } else if (action.type === 'resolve_watch') {
          if (action.action === 'approve') {
            await api('POST', `/api/ambient/watches/${action.watchId}`, { resolvedPublicQuery: action.resolvedPublicQuery })
          } else {
            await api('DELETE', `/api/ambient/watches/${action.watchId}`)
          }
        } else if (action.type === 'reply_checkin') {
          if (action.threadSessionId) {
            await api('POST', `/api/task-threads/${action.threadSessionId}/messages`, {
              localId: randomUUID(),
              text: action.text,
            })
          } else {
            await api('POST', '/api/primary/messages', {
              localId: randomUUID(),
              text: action.text,
            })
          }
        } else if (action.type === 'stop_unnecessary_interruption' || action.type === 'record_expected_interruption') {
          return { outcome, stoppedEarly: true }
        }
      }
      const finalOutcome = await settled()
      return { outcome: finalOutcome, stoppedEarly: false }
    }

    return {
      primarySessionId,
      phoneWs,
      turnSteps,
      permissionsObserved,
      settledStates,
      autoStartedThreads,
      nonBlockingMilestoneCheckins,
      accountIdToConnector,
      api,
      ensureConnector,
      getAmbient,
      approveSource,
      tickUntilQuiescent,
      settled,
      driveWithSimulator,
      close: async () => {
        await Promise.allSettled([observerWs.close(), phoneWs.close()])
      },
    }
  } catch (error) {
    await Promise.allSettled([observerWs.close(), phoneWs.close()])
    throw error
  }
}
