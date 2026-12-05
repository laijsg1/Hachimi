import { chromium, type Browser } from 'playwright-core'
import { DesktopFileHandoff } from './file-handoff.ts'
import type { X11WindowController } from './x11-client.ts'
import {
  DesktopDaemonError, type CachedControlResult, type DaemonStatusSnapshot, type FenceRequest, type FocusRequest,
  type ReconcileRequest, type ScopeActivateRequest, type ScopeRecord, type ScopeRevokeRequest, type TrackedTarget,
  type UnfenceRequest,
} from './scope-types.ts'
import { ScopeWindows } from './scope-windows.ts'

export {
  assertAllowedWorkerUrl, DesktopDaemonError, isAllowedWorkerUrl, type ConsoleEntry, type DaemonControlEvent,
  type DaemonStatusSnapshot, type DesktopViewSnapshot, type NetworkEntry, type ScopeActivateRequest, type ScopeRecord,
  type ScopeRevokeRequest, type TargetSnapshotState, type TrackedTarget,
} from './scope-types.ts'

type ActiveOperation = ReturnType<typeof Promise.withResolvers<void>> & {
  abort: AbortController
}

function stableFingerprint(value: Record<string, unknown>): string {
  return JSON.stringify(value, Object.keys(value).sort())
}

export class DesktopScopeController extends ScopeWindows {
  readonly cdpEndpoint: string
  readonly files: DesktopFileHandoff

  private browser: Browser | null = null
  private browserGuid: string | null = null

  private controllerEpoch = 0
  private controlSeq = 0
  private lastControl: CachedControlResult | null = null

  private daemonFence: 'open' | 'fenced' | 'cdp_suspended' = 'cdp_suspended'
  private daemonFenceOwner = 0
  private daemonFenceEpoch = 0
  private daemonFenceCtrlEp = 0
  private takeoverGen = 0
  private totalInFlightOps = 0

  private readonly activeOperations = new Map<string, ActiveOperation>()
  private readonly revokedGrants = new Map<string, number>()

  private readonly fenceWaiters = new Set<() => void>()
  private readonly drainWaiters = new Set<() => void>()
  private controlQueueTail: Promise<void> = Promise.resolve()

  private closed = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private readonly reconnectIntervalMs: number
  private readonly maxWorkerScopes: number
  private readonly scopeIdleTtlMs: number
  private readonly evictionTimer: ReturnType<typeof setInterval>

  constructor(options: {
    cdpEndpoint: string
    x11?: X11WindowController
    files?: DesktopFileHandoff
    reconnectIntervalMs?: number
    focusVerifyTimeoutMs?: number
    maxWorkerScopes?: number
    scopeIdleTtlMs?: number
  }) {
    super(options)
    this.cdpEndpoint = options.cdpEndpoint
    this.files = options.files ?? new DesktopFileHandoff()
    this.reconnectIntervalMs = options.reconnectIntervalMs ?? 1_000
    this.maxWorkerScopes = options.maxWorkerScopes ?? 16
    this.scopeIdleTtlMs = options.scopeIdleTtlMs ?? 30 * 60_000
    this.ensureMainScope()
    this.evictionTimer = setInterval(() => {
      void this.evictIdleWorkerScopes()
    }, 60_000)
    this.evictionTimer.unref()
  }

  private runSerializedControl<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.controlQueueTail
    let release!: () => void
    this.controlQueueTail = new Promise<void>((resolve) => {
      release = resolve
    })
    return prev.then(fn).finally(() => release())
  }

  private notifyFenceWaiters() {
    for (const wake of [...this.fenceWaiters]) {
      this.fenceWaiters.delete(wake)
      wake()
    }
  }

  private notifyDrainWaiters() {
    if (this.totalInFlightOps > 0) return
    for (const wake of [...this.drainWaiters]) {
      this.drainWaiters.delete(wake)
      wake()
    }
  }

  async start(): Promise<void> {
    await this.files.init()
    await this.connectCdp()
  }

  private async fetchBrowserGuid(): Promise<string | null> {
    try {
      const url = new URL('/json/version', this.cdpEndpoint)
      const res = await fetch(url, { signal: AbortSignal.timeout(3_000) })
      if (!res.ok) return null
      const json = (await res.json()) as { webSocketDebuggerUrl?: string }
      const wsUrl = json.webSocketDebuggerUrl
      if (!wsUrl) return null
      const match = /\/devtools\/browser\/([^/?#]+)$/u.exec(wsUrl)
      return match?.[1] ?? wsUrl
    } catch {
      return null
    }
  }

  async connectCdp(): Promise<void> {
    if (this.closed) return
    if (this.browser && this.cdpState === 'connected') return
    const nextGuid = await this.fetchBrowserGuid()
    const browser = await chromium.connectOverCDP(this.cdpEndpoint, { noDefaults: true })
    if (this.closed) {
      await browser.close().catch(() => undefined)
      return
    }
    const sameBrowser = this.browserGuid !== null && nextGuid !== null && this.browserGuid === nextGuid
    const isInitial = this.browserEpoch === 0
    if (isInitial || !sameBrowser) {
      this.browserEpoch += 1
      this.resetBrowserRuntimeState()
    }
    this.browserGuid = nextGuid ?? `epoch-${this.browserEpoch}`
    this.browser = browser

    const contexts = browser.contexts()
    const defaultContext = contexts[0]
    if (!defaultContext) {
      await browser.close().catch(() => undefined)
      throw new DesktopDaemonError('cdp_missing_default_context', 503)
    }
    this.context = defaultContext
    const browserCdp = await browser.newBrowserCDPSession()
    this.browserCdp = browserCdp

    browser.on('disconnected', () => {
      if (this.browser !== browser) return
      this.handleCdpDisconnected()
    })

    // Configure browser download behavior so Worker downloads stay isolated
    // in staging while main downloads are atomically moved into ~/Downloads.
    await browserCdp.send('Browser.setDownloadBehavior', {
      behavior: 'allowAndName',
      downloadPath: this.files.downloadsStagingDir,
      eventsEnabled: true,
    }).catch(() => undefined)

    browserCdp.on('Browser.downloadWillBegin', (event: {
      guid: string
      frameId: string
      url: string
      suggestedFilename: string
    }) => {
      const targetId = this.targetByFrameId.get(event.frameId)
      const tracked = targetId ? this.targets.get(targetId) : undefined
      const scope = tracked ? this.scopes.get(tracked.scopeId) : undefined
      const owner = scope?.kind === 'worker'
        ? { scopeId: scope.scopeId, grantGen: scope.grantGen }
        : scope?.kind === 'main'
          ? 'main'
          : 'quarantined'
      this.files.recordDownloadStart({
        guid: event.guid,
        url: event.url,
        suggestedFilename: event.suggestedFilename,
        owner,
      })
    })

    browserCdp.on('Browser.downloadProgress', (event: {
      guid: string
      state: 'inProgress' | 'completed' | 'canceled'
      receivedBytes: number
      totalBytes: number
    }) => {
      void this.files.recordDownloadProgress(event).catch(() => process.stderr.write('桌面下载文件交付失败\n'))
    })

    // Snapshot initial X11 windows into mainXids if this is a fresh browser epoch.
    if (this.x11.available && (isInitial || !sameBrowser)) {
      const existingXids = await this.x11.getClientList().catch(() => [])
      this.mainXids.clear()
      for (const xid of existingXids) this.mainXids.add(xid)
    }

    // Track already-open pages (assigned to main unless already owned by a worker in same-browser reconnect).
    for (const page of defaultContext.pages()) {
      await this.attachExistingPage(page).catch(() => undefined)
    }

    defaultContext.on('page', (page) => {
      void this.handleNewPage(page)
    })

    this.cdpState = 'connected'
    if (isInitial) {
      this.emitEvent({ type: 'cdp_reconnected', browserEpoch: this.browserEpoch, sameBrowser: false })
      // Fresh startup before any gateway takeover: open for Worker admission.
      this.daemonFence = 'open'
      this.daemonFenceOwner = 0
      this.daemonFenceEpoch = 0
      this.daemonFenceCtrlEp = 0
    } else if (!sameBrowser) {
      // Chrome restarted: keep Worker admission suspended until gateway reconciles or no controller attached yet.
      this.daemonFence = 'cdp_suspended'
      this.daemonFenceOwner = 0
      this.daemonFenceEpoch = 0
      this.daemonFenceCtrlEp = 0
      this.emitEvent({ type: 'browser_restarted', browserEpoch: this.browserEpoch })
    } else {
      // Same browser survived CDP drop: keep admission suspended until gateway reconciles/unfences.
      this.daemonFence = 'cdp_suspended'
      this.emitEvent({ type: 'cdp_reconnected', browserEpoch: this.browserEpoch, sameBrowser: true })
    }
    this.emitViewsChanged()
    if (this.daemonFence === 'open') this.notifyFenceWaiters()
  }

  private handleCdpDisconnected() {
    this.browser = null
    this.context = null
    this.browserCdp = null
    this.cdpState = 'reconnecting'
    this.lastControl = null
    this.takeoverGen += 1
    // Keep Worker admission suspended across disconnect & reconnect until gateway reconciles!
    this.daemonFence = 'cdp_suspended'
    this.daemonFenceOwner = 0
    this.daemonFenceEpoch = 0
    this.daemonFenceCtrlEp = 0
    const disconnectReason = new DesktopDaemonError('cdp_disconnected', 503, 'Desktop browser CDP disconnected', true)
    for (const op of this.activeOperations.values()) {
      op.abort.abort(disconnectReason)
    }
    this.notifyFenceWaiters()
    this.emitEvent({ type: 'cdp_disconnected', browserEpoch: this.browserEpoch })
    this.scheduleReconnect()
  }

  private scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.closed || this.cdpState === 'connected') return
      void this.connectCdp().catch(() => {
        this.scheduleReconnect()
      })
    }, this.reconnectIntervalMs)
    this.reconnectTimer.unref()
  }

  async activateScope(req: ScopeActivateRequest): Promise<ScopeRecord> {
    const operation = this.activeOperations.get(req.scopeId)
    if (operation && this.scopes.get(req.scopeId)?.grantGen !== req.grantGen) {
      await operation.promise
      return this.activateScope(req)
    }
    if (req.scopeId === 'main') {
      throw new DesktopDaemonError('cannot_activate_main_scope', 400)
    }
    if ((this.revokedGrants.get(req.scopeId) ?? 0) >= req.grantGen) throw new DesktopDaemonError('stale_scope_grant', 409)
    let scope = this.scopes.get(req.scopeId)
    if (!scope) {
      scope = {
        scopeId: req.scopeId,
        label: req.label,
        kind: 'worker',
        ownerId: req.ownerId,
        incarnation: ++this.nextScopeIncarnation,
        grantGen: req.grantGen, grantActive: true,
        windowIds: new Set<number>(),
        targetIds: new Set<string>(),
        xids: new Set<number>(),
        activeTargetId: null,
        inFlightOps: 0,
        laneRevision: 1,
        lastActiveAtMs: Date.now(),
        needsAttention: false,
        pendingDialogs: [],
        pendingFileChooser: null,
        consoleMessages: [],
        networkRequests: [],
        laneTail: Promise.resolve(),
      }
      this.scopes.set(req.scopeId, scope)
    } else {
      if (req.grantGen < scope.grantGen) {
        throw new DesktopDaemonError('stale_scope_grant', 409)
      }
      if (req.grantGen === scope.grantGen && req.ownerId !== scope.ownerId) throw new DesktopDaemonError('scope_owner_conflict', 409)
      if (req.ownerId !== scope.ownerId) {
        scope.ownerId = req.ownerId
        scope.incarnation = ++this.nextScopeIncarnation
      }
      if (req.grantGen > scope.grantGen) {
        scope.grantActive = true
        scope.grantGen = req.grantGen
        scope.laneRevision += 1
      }
      scope.label = req.label
      scope.lastActiveAtMs = Date.now()
    }
    this.emitViewsChanged()
    return scope
  }

  async revokeScope(req: ScopeRevokeRequest): Promise<{ ok: boolean; ignored?: boolean }> {
    if (req.scopeId === 'main') {
      throw new DesktopDaemonError('cannot_revoke_main_scope', 400)
    }
    const scope = this.scopes.get(req.scopeId)
    if (!scope) {
      this.revokedGrants.set(req.scopeId, Math.max(this.revokedGrants.get(req.scopeId) ?? 0, req.grantGen))
      return { ok: true }
    }
    if (req.grantGen !== scope.grantGen) {
      if (req.grantGen > scope.grantGen) this.revokedGrants.set(req.scopeId, Math.max(this.revokedGrants.get(req.scopeId) ?? 0, req.grantGen))
      return { ok: true, ignored: true }
    }
    const operation = this.activeOperations.get(req.scopeId)
    if (operation) {
      operation.abort.abort(
        new DesktopDaemonError('scope_grant_revoked', 403, 'Scope grant revoked while operation was running'),
      )
      await operation.promise
      return this.revokeScope(req)
    }
    this.revokedGrants.set(req.scopeId, Math.max(this.revokedGrants.get(req.scopeId) ?? 0, req.grantGen))
    scope.grantActive = false
    scope.laneRevision += 1
    await this.files.cleanupScope(req.scopeId, req.grantGen)
    if (req.closeWindows && scope.grantGen === req.grantGen) {
      await this.closeScopeWindows(scope)
    }
    this.emitViewsChanged()
    return { ok: true }
  }

  private async closeScopeWindows(scope: ScopeRecord): Promise<void> {
    if (this.scopes.get(scope.scopeId) !== scope) return
    const closing = []
    for (const id of [...scope.targetIds]) {
      const target = this.targets.get(id)
      if (!target || target.scopeId !== scope.scopeId) continue
      if (await this.syncTargetWindow(target).catch(() => undefined) === undefined || target.scopeId !== scope.scopeId) continue
      this.unregisterTarget(id)
      closing.push(target.page.close())
    }
    this.scopes.delete(scope.scopeId)
    this.revokedGrants.set(scope.scopeId, Math.max(this.revokedGrants.get(scope.scopeId) ?? 0, scope.grantGen))
    await Promise.allSettled(closing)
  }

  private async evictIdleWorkerScopes(): Promise<void> {
    const now = Date.now()
    const workers = [...this.scopes.values()]
      .filter((s) => s.kind === 'worker' && s.inFlightOps === 0)
      .sort((a, b) => a.lastActiveAtMs - b.lastActiveAtMs)

    for (const scope of workers) {
      const overCap = this.scopes.size - 1 > this.maxWorkerScopes
      const expired = now - scope.lastActiveAtMs > this.scopeIdleTtlMs
      if (!expired && !overCap) continue
      if (this.daemonFence === 'fenced' && this.focusedScopeId === scope.scopeId) continue
      if (scope.inFlightOps || this.scopes.get(scope.scopeId) !== scope) continue
      await Promise.all([this.closeScopeWindows(scope), this.files.cleanupScope(scope.scopeId, scope.grantGen)])
    }
  }

  assertScopeGrant(scopeId: string, grantGen: number): ScopeRecord {
    const scope = this.scopes.get(scopeId)
    if (!scope || scope.kind !== 'worker') {
      throw new DesktopDaemonError('unknown_scope', 403)
    }
    if (scope.grantGen !== grantGen || !scope.grantActive) {
      throw new DesktopDaemonError('scope_grant_mismatch', 403)
    }
    return scope
  }

  async verifyTargetWindow(scope: ScopeRecord, target: TrackedTarget, grantGen: number) {
    const windowId = await this.syncTargetWindow(target)
    this.assertScopeGrant(scope.scopeId, grantGen)
    if (this.targets.get(target.targetId) !== target || target.scopeId !== scope.scopeId ||
        target.cdpWindowId !== windowId || !scope.windowIds.has(windowId) ||
        [...this.scopes.values()].some(other => other !== scope && other.windowIds.has(windowId))) {
      throw new DesktopDaemonError('target_owner_mismatch', 409)
    }
  }

  async runInScope<T>(
    scopeId: string,
    grantGen: number,
    signal: AbortSignal,
    fn: (scope: ScopeRecord, opSignal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const scope = this.assertScopeGrant(scopeId, grantGen)

    const prev = scope.laneTail
    let releaseLane!: () => void
    scope.laneTail = new Promise<void>((resolve) => {
      releaseLane = resolve
    })

    await prev
    try {
      const opAbortSignal = await this.waitForAdmission(scope, grantGen, signal)
      const opSignal = AbortSignal.any([signal, opAbortSignal])
      scope.lastActiveAtMs = Date.now()
      try {
        // The operation owns its physical action until settlement, even after a fence requests cancellation.
        opSignal.throwIfAborted()
        return await fn(scope, opSignal)
      } finally {
        scope.inFlightOps -= 1
        this.totalInFlightOps -= 1
        this.activeOperations.get(scopeId)?.resolve()
        this.activeOperations.delete(scopeId)
        scope.lastActiveAtMs = Date.now()
        this.notifyDrainWaiters()
      }
    } finally {
      releaseLane()
    }
  }

  private async waitForAdmission(scope: ScopeRecord, grantGen: number, signal: AbortSignal): Promise<AbortSignal> {
    for (;;) {
      if (signal.aborted) {
        throw new DesktopDaemonError(
          this.daemonFence === 'fenced' ? 'desktop_fenced_for_human_takeover' : 'request_aborted',
          this.daemonFence === 'fenced' ? 423 : 499,
          undefined,
          true,
        )
      }
      if (this.scopes.get(scope.scopeId) !== scope || scope.grantGen !== grantGen || !scope.grantActive) {
        throw new DesktopDaemonError('scope_grant_revoked', 403)
      }
      if (this.cdpState !== 'connected' || this.daemonFence === 'cdp_suspended') {
        throw new DesktopDaemonError('cdp_disconnected', 503, 'Desktop browser CDP is reconnecting', true)
      }
      if (this.daemonFence === 'open') {
        const abort = new AbortController()
        scope.inFlightOps += 1
        this.activeOperations.set(scope.scopeId, { ...Promise.withResolvers<void>(), abort })
        this.totalInFlightOps += 1
        return abort.signal
      }

      await new Promise<void>((resolve) => {
        const onAbort = () => {
          this.fenceWaiters.delete(onWake)
          resolve()
        }
        const onWake = () => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        }
        signal.addEventListener('abort', onAbort, { once: true })
        this.fenceWaiters.add(onWake)
      })
    }
  }

  getTakeoverGen(): number {
    return this.takeoverGen
  }

  isFenced(): boolean {
    return this.daemonFence !== 'open'
  }

  getStatus(): DaemonStatusSnapshot {
    return {
      browserEpoch: this.browserEpoch,
      controllerEpoch: this.controllerEpoch,
      controlSeq: this.controlSeq,
      cdpConnected: this.cdpState === 'connected',
      cdpState: this.cdpState,
      daemonFence: this.daemonFence,
      daemonFenceOwner: this.daemonFenceOwner,
      takeoverGen: this.takeoverGen,
      focusedScopeId: this.focusedScopeId,
      views: this.listViews(),
    }
  }

  private checkControlSequence(
    controllerEpoch: number,
    controlSeq: number,
    fingerprint: string,
    browserEpoch: number,
  ): { replayed: true; result: unknown } | { replayed: false } {
    if (controllerEpoch !== this.controllerEpoch) {
      throw new DesktopDaemonError('stale_controller_epoch', 409)
    }
    if (browserEpoch !== this.browserEpoch) throw new DesktopDaemonError('browser_epoch_mismatch', 409)
    if (this.daemonFence === 'cdp_suspended') throw new DesktopDaemonError('cdp_disconnected', 503)
    if (controlSeq < this.controlSeq) {
      throw new DesktopDaemonError('stale_control_seq', 409)
    }
    if (controlSeq === this.controlSeq && this.lastControl && this.lastControl.seq === controlSeq) {
      if (this.lastControl.fingerprint === fingerprint) {
        return { replayed: true, result: this.lastControl.result }
      }
      throw new DesktopDaemonError('control_seq_conflict', 409)
    }
    if (controlSeq === this.controlSeq) throw new DesktopDaemonError('control_seq_conflict', 409)
    this.controlSeq = controlSeq
    this.lastControl = null
    return { replayed: false }
  }

  private commitControlResult<T>(controlSeq: number, fingerprint: string, result: T): T {
    this.controlSeq = controlSeq
    this.lastControl = { seq: controlSeq, fingerprint, result }
    return result
  }

  async controlReconcile(req: ReconcileRequest): Promise<DaemonStatusSnapshot> {
    return this.runSerializedControl(async () => {
      if (req.controllerEpoch < this.controllerEpoch) {
        throw new DesktopDaemonError('stale_controller_epoch', 409)
      }
      if (req.controllerEpoch === this.controllerEpoch && this.daemonFence !== 'cdp_suspended') {
        // Equal epoch without recovery flag still returns current status cleanly without dropping active fence.
        return this.getStatus()
      }
      const succession = req.controllerEpoch > this.controllerEpoch
      const generation = this.takeoverGen
      if (!succession && req.expectedTakeoverGen !== generation) throw new DesktopDaemonError('recovery_generation_mismatch', 409)
      if (!await this.waitForWorkersDrain(10_000, false)) throw new DesktopDaemonError('worker_drain_timeout', 503)
      if (generation !== this.takeoverGen) throw new DesktopDaemonError('recovery_generation_mismatch', 409)
      this.controlSeq = Math.max(succession ? 0 : this.controlSeq, req.retireThroughSeq ?? 0)
      this.controllerEpoch = req.controllerEpoch
      this.lastControl = null
      this.daemonFence = this.cdpState === 'connected' ? 'open' : 'cdp_suspended'
      this.daemonFenceOwner = 0
      this.daemonFenceEpoch = 0
      this.daemonFenceCtrlEp = 0
      if (this.daemonFence === 'open') this.notifyFenceWaiters()
      return this.getStatus()
    })
  }

  async controlFence(req: FenceRequest): Promise<{
    ok: true
    browserEpoch: number
    takeoverGen: number
    focusedScopeId: string
    activeXid: number | null
    controlSeq: number
  }> {
    return this.runSerializedControl(async () => {
      const fp = stableFingerprint({ op: 'fence', ...req })
      const check = this.checkControlSequence(req.controllerEpoch, req.controlSeq, fp, req.browserEpoch)
      if (check.replayed) return check.result as ReturnType<DesktopScopeController['controlFence']> extends Promise<infer R> ? R : never

      if (this.cdpState !== 'connected') {
        throw new DesktopDaemonError('cdp_disconnected', 503)
      }
      if (req.browserEpoch !== this.browserEpoch) {
        throw new DesktopDaemonError('browser_epoch_mismatch', 409)
      }
      const targetScope = this.resolveExpectedTargetScope(req.targetScopeId, req.expectedOwnerId, req.expectedIncarnation)

      const owner = targetScope.ownerId
      const incarnation = targetScope.incarnation
      this.daemonFence = 'fenced'
      this.daemonFenceOwner = req.leaseId
      this.daemonFenceEpoch = this.browserEpoch
      this.daemonFenceCtrlEp = req.controllerEpoch
      this.takeoverGen += 1

      const drained = await this.waitForWorkersDrain(req.drainTimeoutMs ?? 10_000, true)
      if (this.daemonFenceOwner !== req.leaseId) throw new DesktopDaemonError('fence_owner_mismatch', 409)
      if (!drained) {
        this.daemonFence = 'open'
        this.daemonFenceOwner = 0
        this.daemonFenceEpoch = 0
        this.daemonFenceCtrlEp = 0
        this.notifyFenceWaiters()
        throw new DesktopDaemonError('worker_drain_timeout', 503)
      }

      this.resolveExpectedTargetScope(req.targetScopeId, owner, incarnation)
      const activeXid = await this.focusAndVerifyScope(targetScope)
      if (this.daemonFenceOwner !== req.leaseId || this.cdpState !== 'connected' || this.browserEpoch !== req.browserEpoch) {
        throw new DesktopDaemonError('focus_superseded', 409)
      }
      this.resolveExpectedTargetScope(req.targetScopeId, owner, incarnation)
      this.focusedScopeId = targetScope.scopeId
      targetScope.needsAttention = false
      this.emitViewsChanged()

      return this.commitControlResult(req.controlSeq, fp, {
        ok: true as const,
        browserEpoch: this.browserEpoch,
        takeoverGen: this.takeoverGen,
        focusedScopeId: targetScope.scopeId,
        activeXid,
        controlSeq: req.controlSeq,
      })
    })
  }

  async controlFocus(req: FocusRequest): Promise<{
    ok: true
    browserEpoch: number
    focusedScopeId: string
    activeXid: number | null
    controlSeq: number
  }> {
    return this.runSerializedControl(async () => {
      const fp = stableFingerprint({ op: 'focus', ...req })
      const check = this.checkControlSequence(req.controllerEpoch, req.controlSeq, fp, req.browserEpoch)
      if (check.replayed) return check.result as ReturnType<DesktopScopeController['controlFocus']> extends Promise<infer R> ? R : never

      if (this.cdpState !== 'connected') {
        throw new DesktopDaemonError('cdp_disconnected', 503)
      }
      if (req.browserEpoch !== this.browserEpoch) {
        throw new DesktopDaemonError('browser_epoch_mismatch', 409)
      }
      if (this.daemonFence !== 'fenced' || this.daemonFenceOwner !== req.leaseId) {
        throw new DesktopDaemonError('fence_owner_mismatch', 409)
      }
      const targetScope = this.resolveExpectedTargetScope(req.targetScopeId, req.expectedOwnerId, req.expectedIncarnation)
      const owner = targetScope.ownerId
      const incarnation = targetScope.incarnation
      const activeXid = await this.focusAndVerifyScope(targetScope)
      if (this.daemonFenceOwner !== req.leaseId || this.cdpState !== 'connected' || this.browserEpoch !== req.browserEpoch) {
        throw new DesktopDaemonError('focus_superseded', 409)
      }
      this.resolveExpectedTargetScope(req.targetScopeId, owner, incarnation)
      this.focusedScopeId = targetScope.scopeId
      targetScope.needsAttention = false
      this.emitViewsChanged()

      return this.commitControlResult(req.controlSeq, fp, {
        ok: true as const,
        browserEpoch: this.browserEpoch,
        focusedScopeId: targetScope.scopeId,
        activeXid,
        controlSeq: req.controlSeq,
      })
    })
  }

  async controlUnfence(req: UnfenceRequest): Promise<{
    ok: true
    lifted: boolean
    browserEpoch: number
    controlSeq: number
  }> {
    return this.runSerializedControl(async () => {
      const fp = stableFingerprint({ op: 'unfence', ...req })
      const check = this.checkControlSequence(req.controllerEpoch, req.controlSeq, fp, req.browserEpoch)
      if (check.replayed) return check.result as { ok: true; lifted: boolean; browserEpoch: number; controlSeq: number }

      if (
        this.daemonFence !== 'fenced'
        || this.daemonFenceOwner !== req.leaseId
        || this.daemonFenceEpoch !== req.browserEpoch
        || this.daemonFenceCtrlEp !== req.controllerEpoch
      ) {
        return this.commitControlResult(req.controlSeq, fp, { ok: true as const, lifted: false, browserEpoch: this.browserEpoch, controlSeq: req.controlSeq })
      }

      if (req.restoreMain && this.cdpState === 'connected') {
        const main = this.ensureMainScope()
        this.focusedScopeId = await this.focusAndVerifyScope(main).then(() => 'main', () => null)
        if (this.daemonFenceOwner !== req.leaseId) throw new DesktopDaemonError('fence_owner_mismatch', 409)
      }

      this.daemonFence = this.cdpState === 'connected' ? 'open' : 'cdp_suspended'
      this.daemonFenceOwner = 0
      this.daemonFenceEpoch = 0
      this.daemonFenceCtrlEp = 0
      if (this.daemonFence === 'open') this.notifyFenceWaiters()
      this.emitViewsChanged()

      return this.commitControlResult(req.controlSeq, fp, {
        ok: true as const,
        lifted: true,
        browserEpoch: this.browserEpoch,
        controlSeq: req.controlSeq,
      })
    })
  }

  private resolveExpectedTargetScope(
    targetScopeId: string,
    expectedOwnerId?: string,
    expectedIncarnation?: number,
  ): ScopeRecord {
    const scope = this.scopes.get(targetScopeId)
    if (!scope) throw new DesktopDaemonError('target_scope_not_found', 404)
    if (expectedOwnerId !== undefined && scope.ownerId !== expectedOwnerId) {
      throw new DesktopDaemonError('target_owner_mismatch', 409)
    }
    if (expectedIncarnation !== undefined && scope.incarnation !== expectedIncarnation) {
      throw new DesktopDaemonError('target_incarnation_mismatch', 409)
    }
    if (scope.kind === 'worker') {
      const hasLiveTarget = [...scope.targetIds].some((id) => {
        const t = this.targets.get(id)
        return Boolean(t && !t.page.isClosed())
      })
      if (!hasLiveTarget) throw new DesktopDaemonError('target_window_closed', 409)
    }
    return scope
  }

  private async waitForWorkersDrain(timeoutMs: number, abortOnGraceTimeout: boolean): Promise<boolean> {
    if (this.totalInFlightOps === 0) return true
    const graceMs = Math.min(1_000, Math.floor(timeoutMs / 2))
    return new Promise<boolean>((resolve) => {
      let settled = false
      let graceTimer: ReturnType<typeof setTimeout> | null = null
      const onDrain = () => {
        if (settled) return
        settled = true
        if (graceTimer) clearTimeout(graceTimer)
        clearTimeout(deadlineTimer)
        this.drainWaiters.delete(onDrain)
        resolve(true)
      }
      const deadlineTimer = setTimeout(() => {
        if (settled) return
        settled = true
        if (graceTimer) clearTimeout(graceTimer)
        this.drainWaiters.delete(onDrain)
        resolve(this.totalInFlightOps === 0)
      }, timeoutMs)
      if (abortOnGraceTimeout && graceMs < timeoutMs) {
        graceTimer = setTimeout(() => {
          graceTimer = null
          if (settled || this.totalInFlightOps === 0) return
          const reason = new DesktopDaemonError(
            'desktop_fenced_for_human_takeover',
            423,
            'Worker operation aborted for human takeover',
            true,
          )
          for (const op of this.activeOperations.values()) {
            op.abort.abort(reason)
          }
        }, graceMs)
      }
      this.drainWaiters.add(onDrain)
    })
  }

  async close(): Promise<void> {
    this.closed = true
    clearInterval(this.evictionTimer)
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    const closeReason = new DesktopDaemonError('cdp_disconnected', 503, 'Desktop daemon closing', true)
    for (const op of this.activeOperations.values()) {
      op.abort.abort(closeReason)
    }
    this.notifyFenceWaiters()
    this.notifyDrainWaiters()
    this.x11.close()
    await this.files.close()
    if (this.browser) {
      await this.browser.close().catch(() => undefined)
      this.browser = null
    }
  }
}
