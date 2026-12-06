import crypto from 'node:crypto'
import { chromium, type Browser, type BrowserContext } from 'playwright-core'
import { DesktopFileHandoff } from './file-handoff.ts'
import type { LocalBrowserLaunchResult, LocalBrowserManager } from './local-browser.ts'
import {
  abortOperations, armHeadedIdleTimer, attachBrowserDownloadHandlers, awaitFenceWake, checkControlSequenceState,
  closeScopeWindowsHelper, evictIdleWorkerScopesHelper, fetchBrowserGuid, initializeAttachedBrowser,
  makeFenceAbortError, notifyDrainWaitersHelper, resolveTargetScopeHelper, revokeScopeHelper, stableFingerprint,
  switchBrowserModeHelper, upsertWorkerScope, waitForDrainWithGrace,
} from './scope-helpers.ts'
import {
  DesktopDaemonError, type BrowserMode, type CachedControlResult, type DaemonStatusSnapshot,
  type DesktopScopeControllerOptions, type FenceRequest, type FocusRequest, type FocusStrategy,
  type ReconcileRequest, type ScopeActivateRequest, type ScopeRecord, type ScopeRevokeRequest, type TakeoverState,
  type TrackedTarget, type UnfenceRequest,
} from './scope-types.ts'
import { ScopeWindows } from './scope-windows.ts'

export {
  assertAllowedWorkerUrl, DesktopDaemonError, isAllowedWorkerUrl, type BrowserMode, type ConsoleEntry,
  type DaemonControlEvent, type DaemonStatusSnapshot, type DesktopScopeControllerOptions, type DesktopViewSnapshot,
  type FocusStrategy, type NetworkEntry, type ScopeActivateRequest, type ScopeRecord, type ScopeRevokeRequest,
  type TakeoverState, type TargetSnapshotState, type TrackedTarget, type UrlSecurityPolicy,
} from './scope-types.ts'

type ActiveOperation = ReturnType<typeof Promise.withResolvers<void>> & {
  abort: AbortController
}

export class DesktopScopeController extends ScopeWindows {
  readonly daemonInstanceId = crypto.randomUUID()
  readonly cdpEndpoint: string
  readonly localBrowser: LocalBrowserManager | null
  readonly files: DesktopFileHandoff
  readonly focusStrategy: FocusStrategy
  private readonly lazyStart: boolean

  private browser: Browser | null = null
  private browserGuid: string | null = null
  private readyInFlight: Promise<void> | null = null
  private modeTransition?: ReturnType<typeof Promise.withResolvers<void>>
  private modeSwitchFromEpoch?: number
  protected override emulateWorkerFocus() { return this.getBrowserMode() !== 'headed' }

  private controllerEpoch = 0
  private controlSeq = 0
  private lastControl: CachedControlResult | null = null

  private daemonFence: 'open' | 'fenced' | 'cdp_suspended' = 'cdp_suspended'
  private daemonFenceOwner = 0
  private daemonFenceEpoch = 0
  private daemonFenceCtrlEp = 0
  private fencedScopeId: string | null = null
  private pendingFencedScopeId: string | null = null
  private browserWideFence = false
  private takeoverGen = 0
  private browserRestartGen = 0
  private totalInFlightOps = 0

  private readonly activeOperations = new Map<string, ActiveOperation>()
  private readonly revokedGrants = new Map<string, number>()

  private readonly fenceWaiters = new Set<() => void>()
  private readonly drainWaiters = new Set<() => void>()
  private readonly scopeDrainWaiters = new Map<string, Set<() => void>>()
  private controlQueueTail: Promise<void> = Promise.resolve()

  private closed = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private headedIdleTimer: ReturnType<typeof setTimeout> | null = null
  private lastHumanActivityAtMs = 0
  private readonly headedIdleTimeoutMs: number
  private readonly reconnectIntervalMs: number
  private readonly maxWorkerScopes: number
  private readonly scopeIdleTtlMs: number
  private readonly evictionTimer: ReturnType<typeof setInterval>

  constructor(options: DesktopScopeControllerOptions) {
    super(options)
    if (!options.localBrowser && !options.cdpEndpoint) {
      throw new Error('DesktopScopeController requires either cdpEndpoint or localBrowser')
    }
    this.localBrowser = options.localBrowser ?? null
    this.localManagedMode = Boolean(this.localBrowser)
    this.focusStrategy = options.focusStrategy ?? (this.localBrowser ? 'cdp-direct' : 'x11')
    this.lazyStart = Boolean(options.lazyStart)
    this.cdpEndpoint = options.cdpEndpoint ?? 'pipe://local'
    this.files = options.files ?? new DesktopFileHandoff()
    this.headedIdleTimeoutMs = options.headedIdleTimeoutMs ?? 10 * 60_000
    this.reconnectIntervalMs = options.reconnectIntervalMs ?? 1_000
    this.maxWorkerScopes = options.maxWorkerScopes ?? 16
    this.scopeIdleTtlMs = options.scopeIdleTtlMs ?? 30 * 60_000
    this.ensureMainScope()
    this.evictionTimer = setInterval(() => {
      void this.evictIdleWorkerScopes()
    }, 60_000)
    this.evictionTimer.unref()
  }

  getBrowserMode(): BrowserMode {
    return this.localBrowser ? this.localBrowser.getMode() : 'external'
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

  private notifyDrainWaiters(scopeId?: string) {
    notifyDrainWaitersHelper({
      scopeId,
      scopes: this.scopes,
      scopeDrainWaiters: this.scopeDrainWaiters,
      drainWaiters: this.drainWaiters,
      totalInFlightOps: this.totalInFlightOps,
    })
  }

  private clearHeadedIdleTimer() {
    if (this.headedIdleTimer) {
      clearTimeout(this.headedIdleTimer)
      this.headedIdleTimer = null
    }
  }

  private scheduleHeadedIdleCheck() {
    this.headedIdleTimer = armHeadedIdleTimer({
      existing: this.headedIdleTimer,
      isClosed: () => this.closed,
      isHeaded: () => this.localBrowser?.getMode() === 'headed',
      lastHumanActivityAtMs: () => this.lastHumanActivityAtMs,
      headedIdleTimeoutMs: this.headedIdleTimeoutMs,
      shouldDefer: () => this.totalInFlightOps > 0 || this.daemonFence === 'fenced',
      targets: this.targets,
      isCurrent: (timer) => this.headedIdleTimer === timer,
      serialize: check => this.runSerializedControl(check),
      onIdleTimeout: async () => {
        this.headedIdleTimer = null
        await this.applyBrowserMode('headless')
      },
      onReschedule: () => this.scheduleHeadedIdleCheck(),
    })
  }

  recordHumanActivity() {
    this.lastHumanActivityAtMs = Date.now()
    if (this.getBrowserMode() === 'headed') this.scheduleHeadedIdleCheck()
  }

  async start(): Promise<void> {
    await this.files.init()
    if (this.localBrowser) {
      if (!this.lazyStart) await this.ensureBrowserReady()
      return
    }
    await this.connectCdp()
  }

  async ensureBrowserReady(): Promise<void> {
    if (this.closed) throw new DesktopDaemonError('cdp_disconnected', 503, 'Desktop daemon closing', true)
    if (!this.localBrowser) {
      if (this.browser && this.cdpState === 'connected') return
      await this.connectCdp()
      return
    }
    if (this.modeTransition) {
      await this.modeTransition.promise
      return this.ensureBrowserReady()
    }
    if (this.context && this.cdpState === 'connected') return
    if (this.readyInFlight) {
      await this.readyInFlight
      return
    }
    this.readyInFlight = (async () => {
      if (this.closed) throw new DesktopDaemonError('cdp_disconnected', 503, 'Desktop daemon closing', true)
      const launched = await this.localBrowser!.launch()
      if (launched.context === this.localBrowser!.getContext()) {
        this.browserWideFence = this.localBrowser!.getMode() === 'headed'
        await this.attachLocalBrowser(launched)
        if (this.browserWideFence) this.recordHumanActivity()
      }
    })().finally(() => {
      this.readyInFlight = null
    })
    await this.readyInFlight
  }

  private async attachLocalBrowser(launched: LocalBrowserLaunchResult, forceNewEpoch = false): Promise<void> {
    if (this.closed) return
    const { context, instanceId, browserVersion } = launched
    const browser = context.browser()
    if (!browser) throw new DesktopDaemonError('cdp_missing_default_context', 503)
    this.stealthBrowserVersion = browserVersion
    await this.attachBrowserSession(browser, context, instanceId, forceNewEpoch)
    context.once('close', () => {
      if (this.switchingBrowser || this.context !== context) return
      this.handleCdpDisconnected(false)
    })
  }

  async connectCdp(): Promise<void> {
    if (this.closed || this.localBrowser) return
    if (this.browser && this.cdpState === 'connected') return
    const nextGuid = await fetchBrowserGuid(this.cdpEndpoint)
    const browser = await chromium.connectOverCDP(this.cdpEndpoint, { noDefaults: true })
    if (this.closed) {
      await browser.close().catch(() => undefined)
      return
    }
    const defaultContext = browser.contexts()[0]
    if (!defaultContext) {
      await browser.close().catch(() => undefined)
      throw new DesktopDaemonError('cdp_missing_default_context', 503)
    }
    await this.attachBrowserSession(browser, defaultContext, nextGuid)
    browser.on('disconnected', () => {
      if (this.browser !== browser) return
      this.handleCdpDisconnected(true)
    })
  }

  private async attachBrowserSession(
    browser: Browser,
    defaultContext: BrowserContext,
    nextGuid: string | null,
    forceNewEpoch = false,
  ): Promise<void> {
    const sameBrowser = !forceNewEpoch && this.browserGuid !== null && nextGuid !== null && this.browserGuid === nextGuid
    const isInitial = this.browserEpoch === 0
    if (isInitial || !sameBrowser) {
      const restoring = this.switchingBrowser && this.context && this.cdpState === 'connected'
      this.modeSwitchFromEpoch = restoring ? this.modeSwitchFromEpoch ?? this.browserEpoch : undefined
      if (!restoring && !isInitial) {
        for (const scope of this.scopes.values()) {
          if (scope.kind === 'worker') scope.incarnation = ++this.nextScopeIncarnation
        }
      }
      this.browserEpoch += 1
      if (!isInitial) this.browserRestartGen += 1
      this.resetBrowserRuntimeState()
    }
    this.browserGuid = nextGuid ?? `epoch-${this.browserEpoch}`
    this.browser = browser
    this.context = defaultContext

    const browserCdp = await browser.newBrowserCDPSession()
    this.browserCdp = browserCdp
    this.downloadStagingReady = await attachBrowserDownloadHandlers({
      browserCdp,
      files: this.files,
      targetByFrameId: this.targetByFrameId,
      targets: this.targets,
      scopes: this.scopes,
    })

    await initializeAttachedBrowser({
      x11Available: this.x11.available,
      getClientList: () => this.x11.getClientList(),
      mainXids: this.mainXids,
      resetMainXids: isInitial || !sameBrowser,
      defaultContext,
      attachExistingPage: (page) => this.attachExistingPage(page),
      handleNewPage: (page) => this.handleNewPage(page),
    })

    this.cdpState = 'connected'
    this.fencedScopeId = null
    this.pendingFencedScopeId = null
    if (isInitial) {
      this.emitEvent({ type: 'cdp_reconnected', browserEpoch: this.browserEpoch, sameBrowser: false })
      this.resetFenceState('open')
    } else if (!sameBrowser) {
      this.resetFenceState(this.localBrowser ? 'open' : 'cdp_suspended')
      this.emitEvent({ type: 'browser_restarted', browserEpoch: this.browserEpoch })
    } else {
      this.daemonFence = 'cdp_suspended'
      this.emitEvent({ type: 'cdp_reconnected', browserEpoch: this.browserEpoch, sameBrowser: true })
    }
    this.emitViewsChanged()
    if (this.daemonFence === 'open') this.notifyFenceWaiters()
  }

  private resetFenceState(nextFence: 'open' | 'cdp_suspended') {
    this.daemonFence = nextFence
    this.daemonFenceOwner = 0
    this.daemonFenceEpoch = 0
    this.daemonFenceCtrlEp = 0
    this.fencedScopeId = null
    this.pendingFencedScopeId = null
  }

  private handleCdpDisconnected(autoReconnect: boolean) {
    this.browser = null
    this.context = null
    this.browserCdp = null
    this.cdpState = 'reconnecting'
    this.lastControl = null
    this.browserRestartGen += 1
    this.takeoverGen += 1
    this.resetFenceState('cdp_suspended')
    abortOperations(this.activeOperations, new DesktopDaemonError('cdp_disconnected', 503, 'Desktop browser CDP disconnected', true))
    this.notifyFenceWaiters()
    this.emitEvent({ type: 'cdp_disconnected', browserEpoch: this.browserEpoch })
    if (autoReconnect) this.scheduleReconnect()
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
    if (this.localBrowser) await this.ensureBrowserReady()
    const operation = this.activeOperations.get(req.scopeId)
    if (operation && this.scopes.get(req.scopeId)?.grantGen !== req.grantGen) {
      await operation.promise
      return this.activateScope(req)
    }
    if (req.scopeId === 'main') throw new DesktopDaemonError('cannot_activate_main_scope', 400)
    if ((this.revokedGrants.get(req.scopeId) ?? 0) >= req.grantGen) throw new DesktopDaemonError('stale_scope_grant', 409)
    const scope = upsertWorkerScope({
      scopes: this.scopes,
      req,
      nextIncarnation: () => ++this.nextScopeIncarnation,
    })
    this.emitViewsChanged()
    return scope
  }

  revokeScope(req: ScopeRevokeRequest): Promise<{ ok: boolean; ignored?: boolean }> {
    const revoke = () => revokeScopeHelper({
      req,
      scopes: this.scopes,
      revokedGrants: this.revokedGrants,
      activeOperations: this.activeOperations,
      files: this.files,
      closeScopeWindows: (scope) => this.closeScopeWindows(scope),
      emitViewsChanged: () => this.emitViewsChanged(),
    })
    return req.closeWindows ? this.runSerializedControl(revoke) : revoke()
  }

  private closeScopeWindows(scope: ScopeRecord): Promise<void> {
    return closeScopeWindowsHelper({
      scope,
      scopes: this.scopes,
      targets: this.targets,
      revokedGrants: this.revokedGrants,
      syncTargetWindow: (target) => this.syncTargetWindow(target),
      unregisterTarget: (id) => this.unregisterTarget(id),
    })
  }

  private evictIdleWorkerScopes(): Promise<void> {
    return evictIdleWorkerScopesHelper({
      scopes: this.scopes,
      maxWorkerScopes: this.maxWorkerScopes,
      scopeIdleTtlMs: this.scopeIdleTtlMs,
      protectedFromEviction: id => this.switchingBrowser || (this.daemonFence === 'fenced' &&
        (id === this.focusedScopeId || id === this.fencedScopeId || id === this.pendingFencedScopeId)),
      files: this.files,
      closeScopeWindows: (scope) => this.closeScopeWindows(scope),
    })
  }

  assertScopeGrant(scopeId: string, grantGen: number): ScopeRecord {
    const scope = this.scopes.get(scopeId)
    if (!scope || scope.kind !== 'worker') throw new DesktopDaemonError('unknown_scope', 403)
    if (scope.grantGen !== grantGen || !scope.grantActive) throw new DesktopDaemonError('scope_grant_mismatch', 403)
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
    let scope = this.assertScopeGrant(scopeId, grantGen)
    if (this.localBrowser) {
      await this.ensureBrowserReady()
      scope = this.assertScopeGrant(scopeId, grantGen)
    }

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
        this.notifyDrainWaiters(scopeId)
      }
    } finally {
      releaseLane()
    }
  }

  private mustWaitForFence(scopeId: string): boolean {
    if (this.focusStrategy === 'cdp-direct') {
      return this.browserWideFence || (this.daemonFence === 'fenced' &&
        (this.fencedScopeId === scopeId || this.pendingFencedScopeId === scopeId))
    }
    return this.daemonFence !== 'open'
  }

  private async waitForAdmission(scope: ScopeRecord, grantGen: number, signal: AbortSignal): Promise<AbortSignal> {
    for (;;) {
      if (signal.aborted) {
        const fenced = this.isScopeFenced(scope.scopeId)
        throw new DesktopDaemonError(
          fenced ? 'desktop_fenced_for_human_takeover' : 'request_aborted',
          fenced ? 423 : 499,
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
      if (!this.mustWaitForFence(scope.scopeId)) {
        const abort = new AbortController()
        scope.inFlightOps += 1
        this.activeOperations.set(scope.scopeId, { ...Promise.withResolvers<void>(), abort })
        this.totalInFlightOps += 1
        return abort.signal
      }

      await awaitFenceWake(signal, this.fenceWaiters)
    }
  }

  getTakeoverGen(): number {
    return this.takeoverGen
  }

  getBrowserRestartGen(): number {
    return this.browserRestartGen
  }

  getTakeoverState(scopeId: string): TakeoverState {
    return {
      scopeTakeoverGen: this.scopes.get(scopeId)?.takeoverGen ?? 0,
      browserRestartGen: this.browserRestartGen,
      globalTakeoverGen: this.focusStrategy === 'x11' ? this.takeoverGen : 0,
    }
  }

  getEffectiveTakeoverGen(scopeId: string): number {
    if (this.focusStrategy === 'x11') return this.takeoverGen
    return (this.scopes.get(scopeId)?.takeoverGen ?? 0) + this.browserRestartGen
  }

  getFencedScopeId(): string | null {
    return this.fencedScopeId
  }

  isBrowserWideFence(): boolean {
    return this.browserWideFence
  }

  isScopeFenced(scopeId: string): boolean {
    if (this.daemonFence === 'cdp_suspended') return true
    if (this.focusStrategy === 'x11') return this.daemonFence !== 'open'
    return this.mustWaitForFence(scopeId)
  }

  isFenced(): boolean {
    return this.daemonFence !== 'open' || this.browserWideFence
  }

  getStatus(): DaemonStatusSnapshot {
    return {
      daemonInstanceId: this.daemonInstanceId,
      browserEpoch: this.browserEpoch,
      controllerEpoch: this.controllerEpoch,
      controlSeq: this.controlSeq,
      cdpConnected: !this.switchingBrowser && this.cdpState === 'connected',
      modeSwitchFromEpoch: this.modeSwitchFromEpoch ?? null,
      cdpState: this.cdpState,
      daemonFence: this.daemonFence,
      daemonFenceOwner: this.daemonFenceOwner,
      takeoverGen: this.takeoverGen,
      focusedScopeId: this.focusedScopeId,
      fencedScopeId: this.fencedScopeId,
      browserWideFence: this.browserWideFence,
      browserMode: this.getBrowserMode(),
      views: this.listViews(),
    }
  }

  private checkControlSequence(controllerEpoch: number, controlSeq: number, fingerprint: string, browserEpoch: number) {
    const res = checkControlSequenceState({
      controllerEpoch,
      currentControllerEpoch: this.controllerEpoch,
      controlSeq,
      currentControlSeq: this.controlSeq,
      fingerprint,
      lastControl: this.lastControl,
      browserEpoch,
      currentBrowserEpoch: this.browserEpoch,
      daemonFence: this.daemonFence,
    })
    if (!res.replayed) {
      this.controlSeq = controlSeq
      this.lastControl = null
    }
    return res
  }

  private commitControlResult<T>(controlSeq: number, fingerprint: string, result: T): T {
    this.controlSeq = controlSeq
    this.lastControl = { seq: controlSeq, fingerprint, result }
    return result
  }

  async controlReconcile(req: ReconcileRequest): Promise<DaemonStatusSnapshot> {
    if (this.localBrowser) await this.ensureBrowserReady().catch(() => undefined)
    return this.runSerializedControl(async () => {
      if (req.controllerEpoch < this.controllerEpoch) throw new DesktopDaemonError('stale_controller_epoch', 409)
      if (req.controllerEpoch === this.controllerEpoch && this.daemonFence !== 'cdp_suspended') {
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
      const nextFence = this.cdpState === 'connected' ? 'open' : 'cdp_suspended'
      this.resetFenceState(nextFence)
      if (nextFence === 'open') this.notifyFenceWaiters()
      return this.getStatus()
    })
  }

  private resolveExpectedTarget(scopeId: string, expectedOwnerId?: string, expectedIncarnation?: number): ScopeRecord {
    return resolveTargetScopeHelper({
      scopes: this.scopes,
      targets: this.targets,
      targetScopeId: scopeId,
      expectedOwnerId,
      expectedIncarnation,
    })
  }

  private async verifyAndCommitTargetControl(params: {
    targetScope: ScopeRecord
    owner: string
    incarnation: number
    leaseId: number
    browserEpoch: number
    controlSeq: number
    fingerprint: string
    includeTakeoverGen: boolean
  }): Promise<{
    ok: true
    browserEpoch: number
    takeoverGen: number
    focusedScopeId: string
    activeXid: number | null
    boundTargetId?: string | null
    controlSeq: number
  }> {
    const { targetScope, owner, incarnation, leaseId, browserEpoch, controlSeq, fingerprint, includeTakeoverGen } = params
    this.resolveExpectedTarget(targetScope.scopeId, owner, incarnation)
    let activeXid: number | null = null
    let boundTargetId: string | undefined
    if (this.focusStrategy === 'cdp-direct') {
      boundTargetId = await this.verifyHumanTarget(targetScope)
    } else {
      activeXid = await this.focusAndVerifyScope(targetScope)
    }
    if (this.daemonFenceOwner !== leaseId || this.cdpState !== 'connected' || this.browserEpoch !== browserEpoch) {
      throw new DesktopDaemonError('focus_superseded', 409)
    }
    this.resolveExpectedTarget(targetScope.scopeId, owner, incarnation)
    this.focusedScopeId = targetScope.scopeId
    targetScope.needsAttention = false
    if (this.focusStrategy === 'cdp-direct') this.recordHumanActivity()
    this.emitViewsChanged()
    return this.commitControlResult(controlSeq, fingerprint, {
      ok: true as const,
      browserEpoch: this.browserEpoch,
      ...(includeTakeoverGen ? { takeoverGen: this.focusStrategy === 'cdp-direct' ? targetScope.takeoverGen : this.takeoverGen } : {}),
      focusedScopeId: targetScope.scopeId,
      activeXid,
      ...(boundTargetId !== undefined ? { boundTargetId } : {}),
      controlSeq,
    }) as {
      ok: true
      browserEpoch: number
      takeoverGen: number
      focusedScopeId: string
      activeXid: number | null
      boundTargetId?: string | null
      controlSeq: number
    }
  }

  async controlFence(req: FenceRequest): Promise<{
    ok: true
    browserEpoch: number
    takeoverGen: number
    focusedScopeId: string
    activeXid: number | null
    boundTargetId?: string | null
    controlSeq: number
  }> {
    return this.runSerializedControl(async () => {
      if (this.localBrowser) await this.ensureBrowserReady()
      const fp = stableFingerprint({ op: 'fence', ...req })
      const check = this.checkControlSequence(req.controllerEpoch, req.controlSeq, fp, req.browserEpoch)
      if (check.replayed) return check.result as ReturnType<DesktopScopeController['controlFence']> extends Promise<infer R> ? R : never
      if (this.cdpState !== 'connected') throw new DesktopDaemonError('cdp_disconnected', 503)
      if (req.browserEpoch !== this.browserEpoch) throw new DesktopDaemonError('browser_epoch_mismatch', 409)
      const targetScope = this.resolveExpectedTarget(req.targetScopeId, req.expectedOwnerId, req.expectedIncarnation)
      const { ownerId: owner, incarnation } = targetScope
      const prevFencedScopeId = this.fencedScopeId
      this.daemonFence = 'fenced'
      this.daemonFenceOwner = req.leaseId
      this.daemonFenceEpoch = this.browserEpoch
      this.daemonFenceCtrlEp = req.controllerEpoch

      if (this.focusStrategy === 'cdp-direct') {
        this.fencedScopeId = targetScope.scopeId
        targetScope.takeoverGen += 1
        if (prevFencedScopeId && prevFencedScopeId !== targetScope.scopeId) this.notifyFenceWaiters()
      } else {
        this.takeoverGen += 1
      }

      const drained = this.focusStrategy === 'cdp-direct'
        ? await this.waitForScopeDrain(targetScope, req.drainTimeoutMs ?? 10_000, true)
        : await this.waitForWorkersDrain(req.drainTimeoutMs ?? 10_000, true)
      if (this.daemonFenceOwner !== req.leaseId) throw new DesktopDaemonError('fence_owner_mismatch', 409)
      if (!drained) {
        this.resetFenceState('open')
        this.notifyFenceWaiters()
        throw new DesktopDaemonError('worker_drain_timeout', 503)
      }
      return this.verifyAndCommitTargetControl({
        targetScope, owner, incarnation, leaseId: req.leaseId, browserEpoch: req.browserEpoch,
        controlSeq: req.controlSeq, fingerprint: fp, includeTakeoverGen: true,
      })
    })
  }

  async controlFocus(req: FocusRequest): Promise<{
    ok: true
    browserEpoch: number
    takeoverGen?: number
    focusedScopeId: string
    activeXid: number | null
    boundTargetId?: string | null
    controlSeq: number
  }> {
    return this.runSerializedControl(async () => {
      const fp = stableFingerprint({ op: 'focus', ...req })
      const check = this.checkControlSequence(req.controllerEpoch, req.controlSeq, fp, req.browserEpoch)
      if (check.replayed) return check.result as ReturnType<DesktopScopeController['controlFocus']> extends Promise<infer R> ? R : never
      if (this.cdpState !== 'connected') throw new DesktopDaemonError('cdp_disconnected', 503)
      if (req.browserEpoch !== this.browserEpoch) throw new DesktopDaemonError('browser_epoch_mismatch', 409)
      if (this.daemonFence !== 'fenced' || this.daemonFenceOwner !== req.leaseId) {
        throw new DesktopDaemonError('fence_owner_mismatch', 409)
      }
      const targetScope = this.resolveExpectedTarget(req.targetScopeId, req.expectedOwnerId, req.expectedIncarnation)
      const { ownerId: owner, incarnation } = targetScope

      const moving = this.focusStrategy === 'cdp-direct' && this.fencedScopeId !== targetScope.scopeId
      try {
        if (moving) {
          this.pendingFencedScopeId = targetScope.scopeId
          targetScope.takeoverGen += 1
          const drained = await this.waitForScopeDrain(targetScope, 10_000, true)
          if (this.daemonFenceOwner !== req.leaseId) throw new DesktopDaemonError('fence_owner_mismatch', 409)
          if (!drained) throw new DesktopDaemonError('worker_drain_timeout', 503)
        }
        const result = await this.verifyAndCommitTargetControl({
          targetScope, owner, incarnation, leaseId: req.leaseId, browserEpoch: req.browserEpoch,
          controlSeq: req.controlSeq, fingerprint: fp, includeTakeoverGen: this.focusStrategy === 'cdp-direct',
        })
        if (moving) this.fencedScopeId = targetScope.scopeId
        return result
      } finally {
        if (moving) {
          this.pendingFencedScopeId = null
          this.notifyFenceWaiters()
        }
      }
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
        return this.commitControlResult(req.controlSeq, fp, {
          ok: true as const, lifted: false, browserEpoch: this.browserEpoch, controlSeq: req.controlSeq,
        })
      }

      if (req.restoreMain && this.cdpState === 'connected') {
        if (this.focusStrategy === 'cdp-direct') {
          this.focusedScopeId = 'main'
        } else {
          const main = this.ensureMainScope()
          this.focusedScopeId = await this.focusAndVerifyScope(main).then(() => 'main', () => null)
          if (this.daemonFenceOwner !== req.leaseId) throw new DesktopDaemonError('fence_owner_mismatch', 409)
        }
      }

      const nextFence = this.cdpState === 'connected' ? 'open' : 'cdp_suspended'
      this.resetFenceState(nextFence)
      if (nextFence === 'open') this.notifyFenceWaiters()
      this.emitViewsChanged()

      return this.commitControlResult(req.controlSeq, fp, {
        ok: true as const,
        lifted: true,
        browserEpoch: this.browserEpoch,
        controlSeq: req.controlSeq,
      })
    })
  }

  private waitForScopeDrain(scope: ScopeRecord, timeoutMs: number, abortOnGraceTimeout: boolean): Promise<boolean> {
    let waiters = this.scopeDrainWaiters.get(scope.scopeId)
    if (!waiters) {
      waiters = new Set()
      this.scopeDrainWaiters.set(scope.scopeId, waiters)
    }
    const waiterSet = waiters
    return waitForDrainWithGrace({
      isDrained: () => scope.inFlightOps === 0,
      waiters: waiterSet,
      timeoutMs,
      abortOnGraceTimeout,
      onGraceTimeout: () => { this.activeOperations.get(scope.scopeId)?.abort.abort(makeFenceAbortError()) },
      onSettled: () => { if (waiterSet.size === 0) this.scopeDrainWaiters.delete(scope.scopeId) },
    })
  }

  private waitForWorkersDrain(timeoutMs: number, abortOnGraceTimeout: boolean): Promise<boolean> {
    return waitForDrainWithGrace({
      isDrained: () => this.totalInFlightOps === 0,
      waiters: this.drainWaiters,
      timeoutMs,
      abortOnGraceTimeout,
      onGraceTimeout: () => {
        const reason = makeFenceAbortError()
        for (const op of this.activeOperations.values()) op.abort.abort(reason)
      },
    })
  }

  switchBrowserMode(mode: 'headless' | 'headed') {
    return this.runSerializedControl(() => this.applyBrowserMode(mode))
  }

  private async applyBrowserMode(mode: 'headless' | 'headed'): Promise<{ mode: 'headless' | 'headed'; browserEpoch: number }> {
    const localBrowser = this.localBrowser
    if (!localBrowser) {
      throw new DesktopDaemonError('browser_mode_switch_unsupported', 400, 'External CDP browser does not support mode switching')
    }
    return switchBrowserModeHelper({
      mode,
      localBrowser,
      isClosed: () => this.closed,
      waitForReadyInFlight: () => this.readyInFlight,
      disconnect: () => this.handleCdpDisconnected(false),
      hasConnectedContext: () => Boolean(this.context && this.cdpState === 'connected'),
      getBrowserEpoch: () => this.browserEpoch,
      getDaemonFence: () => this.daemonFence,
      getBrowserWideFence: () => this.browserWideFence,
      setBrowserWideFence: (value) => { this.browserWideFence = value },
      setDaemonFenceSuspended: () => { this.daemonFence = 'cdp_suspended' },
      restoreFenceState: (fence, wide) => {
        this.daemonFence = fence
        this.browserWideFence = wide
      },
      resetFenceOpen: () => this.resetFenceState('open'),
      bumpRestartCounters: () => {
        this.browserRestartGen += 1
        this.takeoverGen += 1
      },
      clearHeadedIdleTimer: () => this.clearHeadedIdleTimer(),
      scheduleHeadedIdleCheck: () => this.scheduleHeadedIdleCheck(),
      recordHumanActivity: () => { this.lastHumanActivityAtMs = Date.now() },
      notifyFenceWaiters: () => this.notifyFenceWaiters(),
      waitForWorkersDrain: () => this.waitForWorkersDrain(10_000, true),
      attachLocalBrowser: (launched, forceNewEpoch) => this.attachLocalBrowser(launched, forceNewEpoch),
      scopes: this.scopes,
      targets: this.targets,
      securityPolicy: this.securityPolicy,
      setSwitching: (value) => {
        this.switchingBrowser = value
        if (value) this.modeTransition = Promise.withResolvers<void>()
        else { this.modeTransition?.resolve(); this.modeTransition = undefined }
      },
      nextIncarnation: () => ++this.nextScopeIncarnation,
      getContext: () => this.context,
      createWorkerWindow: (scope, url) => this.createWorkerWindow(scope, url),
      emitViewsChanged: () => this.emitViewsChanged(),
    })
  }

  async close(): Promise<void> {
    this.closed = true
    this.clearLoadEmitTimers()
    clearInterval(this.evictionTimer)
    this.clearHeadedIdleTimer()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    abortOperations(this.activeOperations, new DesktopDaemonError('cdp_disconnected', 503, 'Desktop daemon closing', true))
    this.notifyFenceWaiters()
    this.notifyDrainWaiters()
    this.x11.close()
    await this.files.close()
    const resource = this.localBrowser ?? this.browser
    await resource?.close().catch(() => undefined)
    this.browser = null
    this.context = null
    this.browserCdp = null
  }
}
