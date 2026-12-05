import { createHash, randomBytes } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import type { DesktopBrowserMode, DesktopMode, DesktopTransport } from '@hachimi/protocol'
import {
  DesktopControlHttpError, type DesktopControlClient, type DesktopControlEvent, type DesktopControlView,
} from './desktop-control-client.ts'

export interface DesktopInputGate {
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
  boundTargetId?: string | null
  expectedOwnerId?: string
  expectedIncarnation?: number
  legacy: boolean
  expiresAt: number
  timerGen: number
  socketGen: number
  disconnect?: () => void
  gate?: DesktopInputGate
  pendingSwitch?: symbol
}

type Ticket = {
  mode: DesktopMode
  principalId: string
  scopeId: string
  browserEpoch: number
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
  transport?: DesktopTransport
  initialBrowserMode?: DesktopBrowserMode
  onStateChanged?: (revision: number) => void
}

export function createDesktopLease(
  target: ReturnType<typeof desktopTarget>,
  nowOrOptions: (() => number) | DesktopLeaseOptions = Date.now,
) {
  const opts: DesktopLeaseOptions = typeof nowOrOptions === 'function' ? { now: nowOrOptions } : nowOrOptions
  const now = opts.now ?? Date.now
  const control = opts.control
  const transport: DesktopTransport = opts.transport ?? 'vnc'
  const multiWorker = opts.multiWorker ?? Boolean(control)
  const controllerEpoch = opts.controllerEpoch ?? 1
  let browserMode: DesktopBrowserMode = opts.initialBrowserMode ?? (transport === 'screencast' ? 'headless' : 'external')
  let onStateChanged = opts.onStateChanged

  const tickets = new Map<string, Ticket>()
  const waiters = new Set<() => void>()
  const activeAgents = new Map<symbol, string | undefined>()
  let switchingBrowserMode = false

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

  function enqueueUnfence(leaseId: number, epochAtIssue: number, restoreMain = true) {
    if (!control) return
    const seq = ++controlSeq
    void control.unfence({
      controllerEpoch,
      controlSeq: seq,
      browserEpoch: epochAtIssue,
      leaseId,
      restoreMain,
    }).catch(() => undefined)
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

  function isGlobalNativeWindow() {
    return transport === 'screencast' && browserMode === 'headed'
  }

  function isScopeFenced(scopeId: string) {
    if (isGlobalNativeWindow()) return true
    if (!device) return false
    return transport === 'vnc' || device.targetScopeId === scopeId
  }

  function isControlTargetConfirmed(res: { activeXid: number | null; boundTargetId?: string | null }) {
    if (transport === 'screencast') {
      return typeof res.boundTargetId === 'string' && res.boundTargetId.length > 0
    }
    return res.activeXid !== null
  }

  function syncBrowserModeFromStatus(nextMode: DesktopBrowserMode | undefined) {
    if (nextMode !== undefined && nextMode !== browserMode) {
      browserMode = nextMode
      notifyWaiters()
      return true
    }
    return false
  }

  function acquireAgent(turnId: string, scopeId?: string) {
    expire()
    if (isGlobalNativeWindow()) return { status: 'manual' } as const
    if (device) {
      if (transport === 'vnc' || scopeId === undefined || device.targetScopeId === scopeId) {
        return { status: 'manual' } as const
      }
    }
    if (!multiWorker && activeAgents.size > 0) return { status: 'busy' } as const
    const owner = Symbol(turnId)
    activeAgents.set(owner, scopeId)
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
    const observed = await control.getStatus(signal)
    if (closed || generation !== syncGeneration) return
    const status = await control.reconcile({ controllerEpoch, allowEqualEpoch: true,
      expectedTakeoverGen: observed.takeoverGen, retireThroughSeq: controlSeq }, signal)
    if (closed || generation !== syncGeneration) return
    browserEpoch = status.browserEpoch
    cachedViews = status.views
    syncBrowserModeFromStatus(status.browserMode)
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
        const modeChanged = syncBrowserModeFromStatus(status.browserMode)
        const changed = modeChanged || !cdpConnected || !isDeepStrictEqual(cachedViews, status.views)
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
    scopeId: string,
    epochAtIssue: number,
    lease?: DeviceLease,
  ) {
    const ticket = randomBytes(32).toString('base64url')
    const expiresAtMs = issuedAt + lifetimeMs
    tickets.set(digest(ticket), { mode, expiresAtMs, scopeId, browserEpoch: epochAtIssue, lease, principalId })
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
    return makeTicketPayload(mode, principalId, issuedAt, 'main', browserEpoch, lease)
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
      const viewScopeId = params.scopeId ?? device?.targetScopeId ?? 'main'
      const issued = makeTicketPayload('view', params.principalId, issuedAt, viewScopeId, browserEpoch)
      return params.legacy
        ? issued
        : { ...issued, scopeId: viewScopeId, revision }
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
      const issued = makeTicketPayload('takeover', params.principalId, issuedAt, device.targetScopeId, browserEpoch, device)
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
        if (fenced.controlSeq !== seq || fenced.browserEpoch !== browserEpoch || fenced.focusedScopeId !== targetScopeId || !isControlTargetConfirmed(fenced)) {
          throw new Error('desktop_fence_unconfirmed')
        }
        acquiring.targetScopeId = fenced.focusedScopeId
        acquiring.boundTargetId = fenced.boundTargetId ?? null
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
    const issued = makeTicketPayload('takeover', params.principalId, now(), acquiring.targetScopeId, browserEpoch, acquiring)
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
    const attempt = Symbol()
    current.pendingSwitch = attempt
    const isCurrent = () => device === current && current.socketGen === boundSocketGen && current.pendingSwitch === attempt && !!current.disconnect
    const target = cachedViews.find(view => view.scopeId === params.targetScopeId)
    const expectedOwnerId = params.expectedOwnerId ?? target?.ownerId
    const expectedIncarnation = params.expectedIncarnation ?? target?.incarnation
    const gate = current.gate
    // Step 1: Close input gate IMMEDIATELY before waiting on markers or daemon focus!
    gate?.close()
    current.state = 'switching'
    bumpRevision()

    try {
      if (transport === 'vnc') {
        // Step 2: Confirm client WS FIFO cutover marker if provided.
        if (!gate || params.cutoverSeq === undefined || !target) {
          return { ok: false, status: 409, error: 'desktop_cutover_unconfirmed' }
        }
        if (!target.windowAlive || expectedOwnerId !== target.ownerId || expectedIncarnation !== target.incarnation) {
          return { ok: false, status: 409, error: 'desktop_target_changed' }
        }
        if (!await gate.awaitCutoverMarker(params.cutoverSeq, 5_000)) {
          return { ok: false, status: 409, error: 'desktop_cutover_marker_timeout' }
        }

        // Step 3: Wait for proxy-owned Xvnc BlockBefore Fence if connected to a Fence-capable server.
        if (!isCurrent() || await gate.drainServerFence(3_000) === 'failed') {
          return { ok: false, status: 409, error: 'desktop_fence_unconfirmed' }
        }
      } else {
        if (!target) {
          return { ok: false, status: 409, error: 'desktop_target_missing' }
        }
        if (!target.windowAlive || expectedOwnerId !== target.ownerId || expectedIncarnation !== target.incarnation) {
          return { ok: false, status: 409, error: 'desktop_target_changed' }
        }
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
        if (res.browserEpoch !== browserEpoch || res.controlSeq !== seq || res.focusedScopeId !== params.targetScopeId || !isControlTargetConfirmed(res)) {
          return { ok: false, status: 409, error: 'desktop_focus_unconfirmed' }
        }
        current.targetScopeId = res.focusedScopeId
        current.boundTargetId = res.boundTargetId ?? null
      } else {
        current.targetScopeId = params.targetScopeId
      }

      current.expectedOwnerId = expectedOwnerId
      current.expectedIncarnation = expectedIncarnation
      if (gate) {
        gate.open(params.cutoverSeq)
        if (!gate.isOpen()) return { ok: false, status: 409, error: 'desktop_cutover_superseded' }
      }
      current.state = 'connected'
      bumpRevision()
      return { ok: true, scopeId: current.targetScopeId, revision }
    } catch {
      if (isCurrent()) {
        // Keep gate closed on failed switch!
        gate?.close()
      }
      return { ok: false, status: 503, error: 'desktop_focus_failed' }
    }
  }

  function consume(ticket: string) {
    expire()
    const key = digest(ticket)
    const value = tickets.get(key)
    tickets.delete(key)
    if (!value || value.expiresAtMs <= now()) return
    if (value.mode === 'view') {
      return {
        mode: value.mode,
        principalId: value.principalId,
        scopeId: value.scopeId,
        browserEpoch: value.browserEpoch,
      } as const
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
              ack.focusedScopeId !== lease.targetScopeId || !isControlTargetConfirmed(ack) || (options?.isPrincipalActive && !options.isPrincipalActive())) {
            clearDevice({ sendUnfence: true, restoreMain: true })
            return
          }
          lease.boundTargetId = ack.boundTargetId ?? lease.boundTargetId ?? null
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
      scopeId: lease.targetScopeId,
      browserEpoch: value.browserEpoch,
      boundTargetId: lease.boundTargetId ?? null,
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
          } else {
            const modeChanged = syncBrowserModeFromStatus(status.browserMode)
            if (modeChanged || !isDeepStrictEqual(cachedViews, status.views)) {
              cachedViews = status.views
              bumpRevision()
            }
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

  async function switchBrowserMode(mode: 'headless' | 'headed', signal?: AbortSignal): Promise<
    | { ok: true; mode: 'headless' | 'headed'; browserEpoch: number }
    | { ok: false; status: number; error: string }
  > {
    if (transport !== 'screencast' || !control) {
      return { ok: false, status: 404, error: 'browser_mode_switch_unsupported' }
    }
    if (closed) {
      return { ok: false, status: 503, error: 'desktop_unavailable' }
    }
    expire()
    if (switchingBrowserMode || device) {
      return { ok: false, status: 409, error: device ? 'desktop_takeover_active' : 'browser_mode_switch_in_progress' }
    }
    switchingBrowserMode = true
    try {
      const result = await control.switchBrowserMode(mode, signal)
      browserMode = result.mode
      browserEpoch = result.browserEpoch
      notifyWaiters()
      bumpRevision()
      return { ok: true, mode: result.mode, browserEpoch: result.browserEpoch }
    } catch (error) {
      if (error instanceof DesktopControlHttpError) {
        return { ok: false, status: error.status, error: error.code }
      }
      return { ok: false, status: 503, error: 'browser_mode_switch_failed' }
    } finally {
      switchingBrowserMode = false
    }
  }

  return {
    target,
    transport,
    control,
    controllerEpoch,
    getBrowserMode: () => browserMode,
    isScopeFenced,
    getActiveLease: () => (device ? {
      leaseId: device.leaseId,
      deviceId: device.deviceId,
      principalId: device.principalId,
      state: device.state,
      targetScopeId: device.targetScopeId,
      boundTargetId: device.boundTargetId ?? null,
      browserEpoch,
    } : null),
    switchBrowserMode,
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
    manualControl: (scopeId?: string) => (
      isGlobalNativeWindow() || Boolean(device && (transport === 'vnc' || scopeId === undefined || device.targetScopeId === scopeId))
    ),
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
