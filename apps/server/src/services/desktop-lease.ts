import { createHash, randomBytes } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import type { DesktopMode } from '@hachimi/protocol'
import { DesktopControlHttpError, type DesktopControlClient, type DesktopControlEvent, type DesktopControlView } from './desktop-control-client.ts'

export interface DesktopInputGate {
  latestCutover(): number
  isOpen(): boolean
  open(cutoverSeq?: number): void
  close(): void
  releaseHeldInputs(): void
  awaitCutoverMarker(cutoverSeq: number, timeoutMs?: number): Promise<boolean>
  drainServerFence(timeoutMs?: number): Promise<'ok' | 'unsupported' | 'failed'>
}

export type DesktopLeaseState =
  | 'none'
  | 'acquiring'
  | 'ticketed'
  | 'consumed'
  | 'connected'
  | 'switching'
  | 'grace'

type DeviceLease = {
  leaseId: number
  deviceId: string
  principalId: string
  state: DesktopLeaseState
  targetScopeId: string
  expectedOwnerId?: string
  expectedIncarnation?: number
  legacy: boolean
  expiresAt: number
  timerGen: number
  socketGen: number
  disconnect?: () => void
  gate?: DesktopInputGate
  pendingSwitch?: number
}

type Ticket = {
  mode: DesktopMode
  principalId: string
  expiresAtMs: number
  lease?: DeviceLease
}

const lifetimeMs = 60_000

function digest(ticket: string) {
  return createHash('sha256').update(ticket).digest('hex')
}

export function desktopTarget(value: string) {
  const port = /^127\.0\.0\.1:([1-9]\d{0,4})$/u.exec(value)?.[1]
  if (!port || Number(port) > 65535) throw new Error('VNC 目标必须为 127.0.0.1:<port>')
  return { host: '127.0.0.1', port: Number(port) }
}

export type DesktopLeaseOptions = {
  now?: () => number
  control?: DesktopControlClient
  controllerEpoch?: number
  multiWorker?: boolean
  onStateChanged?: (revision: number) => void
}

export function createDesktopLease(
  target: ReturnType<typeof desktopTarget>,
  nowOrOptions: (() => number) | DesktopLeaseOptions = Date.now,
) {
  const opts: DesktopLeaseOptions = typeof nowOrOptions === 'function' ? { now: nowOrOptions } : nowOrOptions
  const now = opts.now ?? Date.now
  const control = opts.control
  const multiWorker = opts.multiWorker ?? Boolean(control)
  const controllerEpoch = opts.controllerEpoch ?? 1
  let onStateChanged = opts.onStateChanged

  const tickets = new Map<string, Ticket>()
  const waiters = new Set<() => void>()
  const activeAgents = new Set<symbol>()

  let device: DeviceLease | undefined
  let nextLeaseId = 0
  let nextTimerGen = 0
  let nextSocketGen = 0
  let controlSeq = 0
  let browserEpoch = 1
  let cdpConnected = !control
  let revision = 0
  let cachedViews: DesktopControlView[] = [{
    scopeId: 'main',
    label: '主浏览器',
    kind: 'main',
    ownerId: 'main',
    incarnation: 0,
    tabCount: 1,
    activeUrl: '',
    activeTitle: '',
    needsAttention: false,
    windowAlive: true,
    lastActiveAtMs: now(),
  }]

  let expiry: ReturnType<typeof setTimeout> | undefined
  let streamLost = false
  let syncGeneration = 0
  let closed = false
  let stopSse: (() => void) | undefined

  function bumpRevision() {
    revision += 1
    onStateChanged?.(revision)
  }

  function notifyWaiters() {
    for (const wake of waiters) wake()
  }

  let pendingUnfence: Parameters<DesktopControlClient['unfence']>[0] | undefined
  function enqueueUnfence(leaseId: number, epochAtIssue: number, restoreMain = true) {
    if (!control) return
    if (pendingUnfence?.leaseId === leaseId && pendingUnfence.browserEpoch === epochAtIssue
      && pendingUnfence.controlSeq === controlSeq && pendingUnfence.restoreMain === restoreMain) return
    const payload = { controllerEpoch, controlSeq: ++controlSeq, browserEpoch: epochAtIssue, leaseId, restoreMain }
    pendingUnfence = payload
    const client = control
    async function deliver() {
      for (let backoff = 100; controlSeq === payload.controlSeq; backoff = Math.min(backoff * 2, 2000)) {
        let conflict = false
        const ack = await client.unfence(payload).catch((error: unknown) => {
          if (error instanceof DesktopControlHttpError && error.status === 409) conflict = true
          return undefined
        })
        if (conflict) {
          if (!closed && controlSeq === payload.controlSeq) void reconcile().catch(() => undefined)
          return
        }
        if ((ack?.browserEpoch === epochAtIssue && ack.controlSeq === payload.controlSeq) || closed || controlSeq !== payload.controlSeq) return
        await delay(backoff, undefined, { ref: false })
      }
    }
    void deliver().finally(() => { if (pendingUnfence === payload) pendingUnfence = undefined })
  }

  function clearDevice(options: { sendUnfence?: boolean; restoreMain?: boolean } = {}) {
    const current = device
    if (!current) return
    device = undefined
    nextTimerGen += 1
    clearTimeout(expiry)
    expiry = undefined
    current.gate?.close()
    const disconnect = current.disconnect
    current.disconnect = undefined
    current.gate = undefined
    for (const [key, ticket] of tickets) {
      if (ticket.lease === current) tickets.delete(key)
    }
    disconnect?.()
    if (options.sendUnfence !== false) {
      enqueueUnfence(current.leaseId, browserEpoch, options.restoreMain ?? true)
    }
    notifyWaiters()
    bumpRevision()
  }

  function expire(expectedTimerGen?: number) {
    if (!device) return
    if (expectedTimerGen !== undefined && device.timerGen !== expectedTimerGen) return
    if (!device.disconnect && device.expiresAt <= now()) {
      clearDevice({ sendUnfence: true, restoreMain: true })
    }
  }

  function armTimer(lease: DeviceLease, duration = lifetimeMs) {
    lease.expiresAt = now() + duration
    const timerGen = ++nextTimerGen
    lease.timerGen = timerGen
    clearTimeout(expiry)
    expiry = setTimeout(() => expire(timerGen), duration).unref()
  }

  function pruneExpiredTickets(issuedAt: number) {
    for (const [key, value] of tickets) {
      if (value.expiresAtMs > issuedAt) break
      tickets.delete(key)
    }
  }

  function acquireAgent(turnId: string) {
    expire()
    if (device) return { status: 'manual' } as const
    if (!multiWorker && activeAgents.size > 0) return { status: 'busy' } as const
    const owner = Symbol(turnId)
    activeAgents.add(owner)
    return {
      status: 'acquired',
      release() {
        if (!activeAgents.delete(owner)) return
        notifyWaiters()
      },
    } as const
  }

  async function reconcile(signal?: AbortSignal) {
    if (!control || closed) return
    const generation = ++syncGeneration
    for (let attempt = 0; ; attempt++) {
      try {
        await reconcileOnce(control, generation, signal)
        return
      } catch (error) {
        if (closed || generation !== syncGeneration || signal?.aborted || attempt >= 3) throw error
        await delay(100 * 2 ** attempt, undefined, { signal, ref: false })
        if (closed || generation !== syncGeneration) return
      }
    }
  }

  async function reconcileOnce(control: DesktopControlClient, generation: number, signal?: AbortSignal) {
    const observed = await control.getStatus(signal)
    if (closed || generation !== syncGeneration) return
    const status = await control.reconcile({ controllerEpoch, allowEqualEpoch: true,
      expectedTakeoverGen: observed.takeoverGen, retireThroughSeq: controlSeq }, signal)
    if (closed || generation !== syncGeneration) return
    browserEpoch = status.browserEpoch
    cachedViews = status.views
    cdpConnected = status.cdpConnected && status.daemonFence !== 'cdp_suspended'
    controlSeq = Math.max(controlSeq, status.controlSeq)
    if (!device && status.daemonFence === 'fenced') enqueueUnfence(status.daemonFenceOwner, browserEpoch)
    bumpRevision()
  }

  function handleDaemonEvent(event: DesktopControlEvent) {
    if (closed) return
    if (event.type === 'views_changed') {
      if (event.browserEpoch === browserEpoch) cachedViews = event.views
      bumpRevision()
      return
    }
    if (event.type === 'stream_lost') streamLost = true
    if (event.type === 'status') {
      streamLost = false
      const status = event.status
      if (status.controllerEpoch === controllerEpoch && status.browserEpoch === browserEpoch &&
          status.cdpConnected && status.daemonFence !== 'cdp_suspended' &&
          (!device || device.state === 'acquiring' || (status.daemonFence === 'fenced' && status.daemonFenceOwner === device.leaseId))) {
        const changed = !cdpConnected || !isDeepStrictEqual(cachedViews, status.views)
        cachedViews = status.views
        cdpConnected = true
        if (changed) bumpRevision()
        controlSeq = Math.max(controlSeq, status.controlSeq)
        if (!device && status.daemonFence === 'fenced') enqueueUnfence(status.daemonFenceOwner, browserEpoch)
        return
      }
    }
    ++syncGeneration
    cdpConnected = false
    clearDevice({ sendUnfence: event.type === 'stream_lost' })
    bumpRevision()
    if (event.type !== 'cdp_disconnected' && event.type !== 'stream_lost') {
      void reconcile().catch(() => undefined)
    }
  }

  async function startDaemonSync(signal: AbortSignal, listener?: () => void) {
    if (listener) onStateChanged = listener
    if (!control) return
    await reconcile(signal).catch(() => undefined)
    stopSse?.()
    if (!closed && !signal.aborted) stopSse = control.subscribeEvents(signal, handleDaemonEvent)
  }

  function close() {
    closed = true
    stopSse?.()
    stopSse = undefined
    clearDevice()
    tickets.clear()
  }

  function makeTicketPayload(
    mode: DesktopMode,
    principalId: string,
    issuedAt: number,
    lease?: DeviceLease,
  ) {
    const ticket = randomBytes(32).toString('base64url')
    const expiresAtMs = issuedAt + lifetimeMs
    tickets.set(digest(ticket), { mode, expiresAtMs, lease, principalId })
    return { ticket, expiresAtMs }
  }

  function issueLegacy(deviceId: string, mode: DesktopMode, principalId = 'legacy') {
    if (closed || (control && mode === 'takeover')) return undefined
    expire()
    const issuedAt = now()
    pruneExpiredTickets(issuedAt)
    if (
      mode === 'takeover'
      && (
        (!multiWorker && activeAgents.size > 0)
        || (device && (device.deviceId !== deviceId || device.principalId !== principalId))
      )
    ) {
      return
    }
    let lease: DeviceLease | undefined
    if (mode === 'takeover') {
      if (!device) {
        device = {
          leaseId: ++nextLeaseId,
          deviceId,
          principalId,
          state: 'ticketed',
          targetScopeId: 'main',
          legacy: true,
          expiresAt: issuedAt + lifetimeMs,
          timerGen: 0,
          socketGen: 0,
        }
        bumpRevision()
      }
      lease = device
      if (!lease.disconnect) armTimer(lease)
    }
    return makeTicketPayload(mode, principalId, issuedAt, lease)
  }

  async function issueV2(params: {
    deviceId: string
    principalId: string
    mode: DesktopMode
    scopeId?: string
    expectedOwnerId?: string
    expectedIncarnation?: number
    legacy?: boolean
    signal?: AbortSignal
  }) {
    expire()
    const issuedAt = now()
    pruneExpiredTickets(issuedAt)

    if (closed || (streamLost && params.mode === 'takeover')) return undefined
    if (params.mode === 'view') {
      const issued = makeTicketPayload('view', params.principalId, issuedAt)
      return params.legacy
        ? issued
        : { ...issued, scopeId: params.scopeId ?? device?.targetScopeId ?? 'main', revision }
    }

    // Takeover mode
    if (!multiWorker && activeAgents.size > 0) return undefined
    if (device) {
      if (device.deviceId !== params.deviceId || device.principalId !== params.principalId) return undefined
      if (device.legacy !== Boolean(params.legacy) || (device.state !== 'grace' && device.state !== 'ticketed')) return undefined
      if ((params.scopeId !== undefined && params.scopeId !== device.targetScopeId)
        || (params.expectedOwnerId !== undefined && params.expectedOwnerId !== device.expectedOwnerId)
        || (params.expectedIncarnation !== undefined && params.expectedIncarnation !== device.expectedIncarnation)) return undefined
      if (!device.disconnect) armTimer(device)
      const issued = makeTicketPayload('takeover', params.principalId, issuedAt, device)
      return params.legacy
        ? issued
        : { ...issued, leaseId: device.leaseId, scopeId: device.targetScopeId, revision }
    }

    const targetScopeId = params.scopeId ?? 'main'
    const localView = !control ? cachedViews.find(view => view.scopeId === targetScopeId) : undefined
    if (!control && (!localView || (params.expectedOwnerId ?? localView.ownerId) !== localView.ownerId ||
      (params.expectedIncarnation ?? localView.incarnation) !== localView.incarnation)) return undefined
    const leaseId = ++nextLeaseId
    const acquiring: DeviceLease = {
      leaseId,
      deviceId: params.deviceId,
      principalId: params.principalId,
      state: 'acquiring',
      targetScopeId,
      expectedOwnerId: params.expectedOwnerId ?? localView?.ownerId,
      expectedIncarnation: params.expectedIncarnation ?? localView?.incarnation,
      legacy: Boolean(params.legacy),
      expiresAt: issuedAt + lifetimeMs,
      timerGen: 0,
      socketGen: 0,
    }
    device = acquiring
    bumpRevision()

    if (control) {
      try {
        if (!cdpConnected) {
          await reconcile(params.signal)
        }
        if (device !== acquiring || !cdpConnected) throw new Error('desktop_unavailable')
        const target = cachedViews.find(view => view.scopeId === targetScopeId)
        acquiring.expectedOwnerId ??= target?.ownerId
        acquiring.expectedIncarnation ??= target?.incarnation
        if (!target) throw new Error('desktop_target_missing')
        const seq = ++controlSeq
        const fenced = await control.fence({
          controllerEpoch,
          controlSeq: seq,
          browserEpoch,
          leaseId,
          targetScopeId,
          expectedOwnerId: acquiring.expectedOwnerId,
          expectedIncarnation: acquiring.expectedIncarnation,
        }, params.signal)
        if (device !== acquiring || !cdpConnected) return undefined
        if (fenced.controlSeq !== seq || fenced.browserEpoch !== browserEpoch || fenced.focusedScopeId !== targetScopeId || fenced.activeXid === null) {
          throw new Error('desktop_fence_unconfirmed')
        }
        acquiring.targetScopeId = fenced.focusedScopeId
      } catch {
        if (device === acquiring) {
          clearDevice({ sendUnfence: true, restoreMain: false })
        }
        return undefined
      }
    }

    acquiring.state = 'ticketed'
    armTimer(acquiring)
    bumpRevision()
    const issued = makeTicketPayload('takeover', params.principalId, now(), acquiring)
    return params.legacy
      ? issued
      : { ...issued, leaseId: acquiring.leaseId, scopeId: acquiring.targetScopeId, revision }
  }

  async function focusV2(params: {
    deviceId: string
    principalId: string
    leaseId: number
    targetScopeId: string
    expectedOwnerId?: string
    expectedIncarnation?: number
    cutoverSeq?: number
    signal?: AbortSignal
  }): Promise<{ ok: true; scopeId: string; revision: number } | { ok: false; status: number; error: string }> {
    expire()
    const current = device
    if (
      !current
      || current.leaseId !== params.leaseId
      || current.deviceId !== params.deviceId
      || current.principalId !== params.principalId
    ) {
      return { ok: false, status: 409, error: 'desktop_lease_mismatch' }
    }
    if (current.state !== 'connected' && current.state !== 'switching') {
      return { ok: false, status: 409, error: 'desktop_lease_not_connected' }
    }

    const boundSocketGen = current.socketGen
    const attempt = params.cutoverSeq
    const gate = current.gate
    const previous = current.pendingSwitch
    if (!gate || attempt === undefined || !Number.isSafeInteger(attempt) || attempt < 1
      || attempt <= (previous ?? 0) || gate.latestCutover() > attempt) {
      return { ok: false, status: 409, error: 'desktop_cutover_unconfirmed' }
    }
    const target = cachedViews.find(view => view.scopeId === params.targetScopeId)
    const expectedOwnerId = params.expectedOwnerId ?? target?.ownerId
    const expectedIncarnation = params.expectedIncarnation ?? target?.incarnation
    if (!target?.windowAlive || expectedOwnerId !== target.ownerId || expectedIncarnation !== target.incarnation) {
      if (gate.latestCutover() < attempt) await gate.awaitCutoverMarker(attempt, 1_000)
      if (device === current && current.socketGen === boundSocketGen && current.pendingSwitch === previous
        && gate.latestCutover() === attempt && !gate.isOpen()) clearDevice()
      return { ok: false, status: 409, error: 'desktop_target_changed' }
    }
    current.pendingSwitch = attempt
    const isCurrent = () => device === current && current.socketGen === boundSocketGen && current.pendingSwitch === attempt
      && !!current.disconnect && gate.latestCutover() <= attempt
    gate.close()
    current.state = 'switching'
    bumpRevision()
    try {
      if (!await gate.awaitCutoverMarker(attempt, 5_000)) {
        return { ok: false, status: 409, error: 'desktop_cutover_marker_timeout' }
      }

      // Step 3: Wait for proxy-owned Xvnc BlockBefore Fence if connected to a Fence-capable server.
      if (!isCurrent() || await gate.drainServerFence(3_000) === 'failed') {
        return { ok: false, status: 409, error: 'desktop_fence_unconfirmed' }
      }

      // Verify lease and socket haven't been replaced during drain.
      if (!isCurrent()) {
        return { ok: false, status: 409, error: 'desktop_lease_superseded' }
      }

      // Step 4: Focus target window via daemon with monotonic controlSeq & expected owner/incarnation.
      if (control) {
        const seq = ++controlSeq
        const res = await control.focus({
          controllerEpoch,
          controlSeq: seq,
          browserEpoch,
          leaseId: current.leaseId,
          targetScopeId: params.targetScopeId,
          expectedOwnerId,
          expectedIncarnation,
        }, params.signal)
        if (!isCurrent()) {
          return { ok: false, status: 409, error: 'desktop_lease_superseded' }
        }
        if (res.browserEpoch !== browserEpoch || res.controlSeq !== seq || res.focusedScopeId !== params.targetScopeId || res.activeXid === null) {
          return { ok: false, status: 409, error: 'desktop_focus_unconfirmed' }
        }
        current.targetScopeId = res.focusedScopeId
      } else {
        current.targetScopeId = params.targetScopeId
      }

      current.expectedOwnerId = expectedOwnerId
      current.expectedIncarnation = expectedIncarnation
      gate.open(params.cutoverSeq)
      if (!gate.isOpen()) return { ok: false, status: 409, error: 'desktop_cutover_superseded' }
      current.state = 'connected'
      bumpRevision()
      return { ok: true, scopeId: current.targetScopeId, revision }
    } catch {
      return { ok: false, status: 503, error: 'desktop_focus_failed' }
    } finally {
      if (isCurrent() && current.state === 'switching') clearDevice()
    }
  }

  function consume(ticket: string) {
    expire()
    const key = digest(ticket)
    const value = tickets.get(key)
    tickets.delete(key)
    if (!value || value.expiresAtMs <= now()) return
    if (value.mode === 'view') {
      return { mode: value.mode, principalId: value.principalId } as const
    }
    if (!value.lease || value.lease !== device || value.lease.disconnect) return
    const lease = value.lease
    if (lease.state !== 'grace' && lease.state !== 'ticketed') return
    armTimer(lease, 15_000)
    const reservation = lease.timerGen
    lease.state = 'consumed'
    bumpRevision()

    function attach(
      disconnect: () => void,
      options?: { gate?: DesktopInputGate; isPrincipalActive?: () => boolean },
    ) {
      expire()
      if (device !== lease || lease.disconnect || lease.timerGen !== reservation || lease.state !== 'consumed') {
        options?.gate?.close()
        disconnect()
        return
      }
      if (options?.isPrincipalActive && !options.isPrincipalActive()) {
        clearDevice({ sendUnfence: true, restoreMain: true })
        options.gate?.close()
        disconnect()
        return
      }
      // Retire any prior grace/reservation timer via independent timerGen!
      nextTimerGen += 1
      lease.timerGen = nextTimerGen
      clearTimeout(expiry)
      expiry = undefined

      const socketGen = ++nextSocketGen
      lease.socketGen = socketGen
      lease.disconnect = disconnect
      lease.gate = options?.gate

      if (control) {
        // Blocker 1 fix: on reconnect from grace, keep gate CLOSED until daemon acknowledges
        // a newer controlSeq focus barrier, retiring any pre-disconnect pending focus!
        options?.gate?.close()
        lease.state = 'consumed'
        const seq = ++controlSeq
        void control.focus({
          controllerEpoch,
          controlSeq: seq,
          browserEpoch,
          leaseId: lease.leaseId,
          targetScopeId: lease.targetScopeId,
          expectedOwnerId: lease.expectedOwnerId,
          expectedIncarnation: lease.expectedIncarnation,
        }).then((ack) => {
          if (device !== lease || lease.socketGen !== socketGen || lease.disconnect !== disconnect) return
          if (!cdpConnected || ack.browserEpoch !== browserEpoch || ack.controlSeq !== seq ||
              ack.focusedScopeId !== lease.targetScopeId || ack.activeXid === null || (options?.isPrincipalActive && !options.isPrincipalActive())) {
            clearDevice({ sendUnfence: true, restoreMain: true })
            return
          }
          lease.state = 'connected'
          lease.gate?.open()
          bumpRevision()
        }).catch(() => {
          if (device === lease && lease.socketGen === socketGen) {
            clearDevice({ sendUnfence: true, restoreMain: true })
          }
        })
      } else {
        lease.state = 'connected'
        options?.gate?.open()
        bumpRevision()
      }

      return () => {
        if (device === lease && lease.socketGen === socketGen && lease.disconnect === disconnect) {
          lease.gate?.close()
          lease.disconnect = undefined
          lease.socketGen = 0
          lease.pendingSwitch = undefined
          lease.gate = undefined
          lease.state = 'grace'
          armTimer(lease)
          bumpRevision()
        }
      }
    }

    return {
      mode: value.mode,
      principalId: value.principalId,
      leaseId: lease.leaseId,
      connect: (disconnect: () => void) => attach(disconnect),
      attach,
    } as const
  }

  async function getViews(signal?: AbortSignal) {
    if (control) {
      try {
        const atRevision = revision
        const status = await control.getViews(signal)
        if (!closed && !signal?.aborted && atRevision === revision) {
          if (!status.cdpConnected || status.browserEpoch !== browserEpoch || status.controllerEpoch !== controllerEpoch) {
            // A read while already offline must not repeatedly invalidate other readers.
            if (cdpConnected) handleDaemonEvent({ type: 'status', status })
          } else if (!isDeepStrictEqual(cachedViews, status.views)) {
            cachedViews = status.views
            bumpRevision()
          }
        }
      } catch {
        // Fall back to last cached views if daemon temporarily unreachable.
      }
    }
    return {
      views: cachedViews,
      focusedScopeId: device?.targetScopeId ?? 'main',
      leaseId: device?.leaseId ?? null,
      controlledByDeviceId: device?.deviceId ?? null,
      state: device?.state ?? 'none',
      cdpConnected,
      browserEpoch,
      revision,
    }
  }

  return {
    target,
    control,
    controllerEpoch,
    startDaemonSync,
    close,
    getViews,
    issue: issueLegacy,
    issueV2,
    focusV2,
    consume,
    revoke(principalId: string) {
      for (const [key, ticket] of tickets) if (ticket.principalId === principalId) tickets.delete(key)
      if (device?.principalId === principalId) clearDevice({ sendUnfence: true, restoreMain: true })
    },
    release(deviceId: string, principalId = 'legacy', leaseId?: number) {
      expire()
      if (!device) return true
      if (device.deviceId !== deviceId || device.principalId !== principalId) return false
      if (leaseId === undefined && !device.legacy) return false
      if (leaseId !== undefined && device.leaseId !== leaseId) {
        // Stale release for an older leaseId is safely ignored!
        return true
      }
      clearDevice({ sendUnfence: true, restoreMain: true })
      return true
    },
    manualControl: () => Boolean(device),
    acquireAgent,
    async runAgent<Result>(signal: AbortSignal, work: () => Promise<Result>) {
      for (;;) {
        signal.throwIfAborted()
        const lease = acquireAgent('legacy')
        if (lease.status === 'acquired') {
          try { return await work() }
          finally { lease.release() }
        }
        const waiter = Promise.withResolvers<void>()
        const abort = addAbortListener(signal, () => waiter.reject(signal.reason))
        waiters.add(waiter.resolve)
        try {
          await waiter.promise
        } finally {
          waiters.delete(waiter.resolve)
          abort[Symbol.dispose]()
        }
      }
    },
  }
}

export type DesktopLease = ReturnType<typeof createDesktopLease>
