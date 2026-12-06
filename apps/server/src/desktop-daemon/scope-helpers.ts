import type { BrowserContext, CDPSession } from 'playwright-core'
import type { DesktopFileHandoff } from './file-handoff.ts'
import type { LocalBrowserLaunchResult, LocalBrowserManager } from './local-browser.ts'
import {
  assertAllowedWorkerUrl, DesktopDaemonError, isAllowedWorkerUrl, type CachedControlResult, type ScopeActivateRequest,
  type ScopeRecord, type ScopeRevokeRequest, type TrackedTarget, type UrlSecurityPolicy,
} from './scope-types.ts'

export type SavedRestartScopes = {
  mainUrls: string[]
  workerScopes: Array<{ scope: ScopeRecord; incarnation: number; hadWindow: boolean; urls: string[] }>
}

export function stableFingerprint(value: Record<string, unknown>): string {
  return JSON.stringify(value, Object.keys(value).sort())
}

export async function fetchBrowserGuid(cdpEndpoint: string): Promise<string | null> {
  try {
    const url = new URL('/json/version', cdpEndpoint)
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

export function waitForDrainWithGrace(params: {
  isDrained: () => boolean
  waiters: Set<() => void>
  timeoutMs: number
  abortOnGraceTimeout: boolean
  onGraceTimeout: () => void
  onSettled?: () => void
}): Promise<boolean> {
  if (params.isDrained()) return Promise.resolve(true)
  const graceMs = Math.min(1_000, Math.floor(params.timeoutMs / 2))
  return new Promise<boolean>((resolve) => {
    let settled = false
    let graceTimer: ReturnType<typeof setTimeout> | null = null
    const finish = (result: boolean) => {
      if (settled) return
      settled = true
      if (graceTimer) clearTimeout(graceTimer)
      clearTimeout(deadlineTimer)
      params.waiters.delete(onDrain)
      params.onSettled?.()
      resolve(result)
    }
    const onDrain = () => finish(true)
    const deadlineTimer = setTimeout(() => finish(params.isDrained()), params.timeoutMs)
    if (params.abortOnGraceTimeout && graceMs < params.timeoutMs) {
      graceTimer = setTimeout(() => {
        graceTimer = null
        if (!settled && !params.isDrained()) params.onGraceTimeout()
      }, graceMs)
    }
    params.waiters.add(onDrain)
  })
}

export function checkControlSequenceState(params: {
  controllerEpoch: number
  currentControllerEpoch: number
  controlSeq: number
  currentControlSeq: number
  fingerprint: string
  lastControl: CachedControlResult | null
  browserEpoch: number
  currentBrowserEpoch: number
  daemonFence: 'open' | 'fenced' | 'cdp_suspended'
}): { replayed: true; result: unknown } | { replayed: false } {
  if (params.controllerEpoch !== params.currentControllerEpoch) {
    throw new DesktopDaemonError('stale_controller_epoch', 409)
  }
  if (params.browserEpoch !== params.currentBrowserEpoch) {
    throw new DesktopDaemonError('browser_epoch_mismatch', 409)
  }
  if (params.daemonFence === 'cdp_suspended') {
    throw new DesktopDaemonError('cdp_disconnected', 503)
  }
  if (params.controlSeq < params.currentControlSeq) {
    throw new DesktopDaemonError('stale_control_seq', 409)
  }
  if (params.controlSeq === params.currentControlSeq && params.lastControl?.seq === params.controlSeq) {
    if (params.lastControl.fingerprint === params.fingerprint) {
      return { replayed: true, result: params.lastControl.result }
    }
    throw new DesktopDaemonError('control_seq_conflict', 409)
  }
  if (params.controlSeq === params.currentControlSeq) {
    throw new DesktopDaemonError('control_seq_conflict', 409)
  }
  return { replayed: false }
}

export function resolveTargetScopeHelper(params: {
  scopes: ReadonlyMap<string, ScopeRecord>
  targets: ReadonlyMap<string, TrackedTarget>
  targetScopeId: string
  expectedOwnerId?: string
  expectedIncarnation?: number
}): ScopeRecord {
  const scope = params.scopes.get(params.targetScopeId)
  if (!scope) throw new DesktopDaemonError('target_scope_not_found', 404)
  if (params.expectedOwnerId !== undefined && scope.ownerId !== params.expectedOwnerId) {
    throw new DesktopDaemonError('target_owner_mismatch', 409)
  }
  if (params.expectedIncarnation !== undefined && scope.incarnation !== params.expectedIncarnation) {
    throw new DesktopDaemonError('target_incarnation_mismatch', 409)
  }
  if (scope.kind === 'worker') {
    const hasLiveTarget = [...scope.targetIds].some((id) => {
      const t = params.targets.get(id)
      return Boolean(t && !t.page.isClosed())
    })
    if (!hasLiveTarget) throw new DesktopDaemonError('target_window_closed', 409)
  }
  return scope
}

export function upsertWorkerScope(params: {
  scopes: Map<string, ScopeRecord>
  req: ScopeActivateRequest
  nextIncarnation: () => number
}): ScopeRecord {
  const { scopes, req, nextIncarnation } = params
  let scope = scopes.get(req.scopeId)
  if (!scope) {
    scope = {
      scopeId: req.scopeId,
      label: req.label,
      kind: 'worker',
      ownerId: req.ownerId,
      incarnation: nextIncarnation(),
      grantGen: req.grantGen,
      grantActive: true,
      windowIds: new Set<number>(),
      targetIds: new Set<string>(),
      xids: new Set<number>(),
      activeTargetId: null,
      inFlightOps: 0,
      laneRevision: 1,
      takeoverGen: 0,
      lastActiveAtMs: Date.now(),
      needsAttention: false,
      pendingDialogs: [],
      pendingFileChooser: null,
      consoleMessages: [],
      networkRequests: [],
      laneTail: Promise.resolve(),
    }
    scopes.set(req.scopeId, scope)
    return scope
  }
  if (req.grantGen < scope.grantGen) {
    throw new DesktopDaemonError('stale_scope_grant', 409)
  }
  if (req.grantGen === scope.grantGen && req.ownerId !== scope.ownerId) {
    throw new DesktopDaemonError('scope_owner_conflict', 409)
  }
  if (req.ownerId !== scope.ownerId) {
    scope.ownerId = req.ownerId
    scope.incarnation = nextIncarnation()
  }
  if (req.grantGen > scope.grantGen) {
    scope.grantActive = true
    scope.evicting = false
    scope.grantGen = req.grantGen
    scope.laneRevision += 1
  }
  scope.label = req.label
  scope.lastActiveAtMs = Date.now()
  return scope
}

export async function attachBrowserDownloadHandlers(params: {
  browserCdp: CDPSession
  files: DesktopFileHandoff
  targetByFrameId: ReadonlyMap<string, string>
  targets: ReadonlyMap<string, TrackedTarget>
  scopes: ReadonlyMap<string, ScopeRecord>
}): Promise<boolean> {
  const { browserCdp, files, targetByFrameId, targets, scopes } = params
  let downloadStagingReady = false
  try {
    await browserCdp.send('Browser.setDownloadBehavior', {
      behavior: 'allowAndName',
      downloadPath: files.downloadsStagingDir,
      eventsEnabled: true,
    })
    downloadStagingReady = true
  } catch {
    downloadStagingReady = false
  }

  browserCdp.on('Browser.downloadWillBegin', (event: {
    guid: string
    frameId: string
    url: string
    suggestedFilename: string
  }) => {
    if (!downloadStagingReady) {
      void browserCdp.send('Browser.cancelDownload', { guid: event.guid }).catch(() => undefined)
      return
    }
    const targetId = targetByFrameId.get(event.frameId)
    const tracked = targetId ? targets.get(targetId) : undefined
    const scope = tracked ? scopes.get(tracked.scopeId) : undefined
    const owner = scope?.kind === 'worker'
      ? { scopeId: scope.scopeId, grantGen: scope.grantGen }
      : scope?.kind === 'main'
        ? 'main'
        : 'quarantined'
    files.recordDownloadStart({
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
    void files.recordDownloadProgress(event).catch(() => process.stderr.write('桌面下载文件交付失败\n'))
  })

  return downloadStagingReady
}

export function snapshotScopeUrlsForRestart(params: {
  scopes: ReadonlyMap<string, ScopeRecord>
  targets: ReadonlyMap<string, TrackedTarget>
  securityPolicy?: UrlSecurityPolicy
}): SavedRestartScopes {
  const mainUrls: string[] = []
  const workerScopes: Array<{ scope: ScopeRecord; incarnation: number; hadWindow: boolean; urls: string[] }> = []
  for (const scope of params.scopes.values()) {
    const urls = [...scope.targetIds]
      .map((id) => params.targets.get(id))
      .filter((t): t is TrackedTarget => Boolean(t && !t.page.isClosed()))
      .map((t) => t.page.url())
    if (scope.kind === 'main') {
      mainUrls.push(...urls)
    } else {
      const safeUrls = urls.filter((url) => isAllowedWorkerUrl(url, params.securityPolicy))
      workerScopes.push({ scope, incarnation: scope.incarnation, hadWindow: urls.length > 0, urls: safeUrls })
    }
  }
  return { mainUrls, workerScopes }
}

export async function restoreScopeUrlsAfterRestart(params: {
  context: BrowserContext | null
  scopes: ReadonlyMap<string, ScopeRecord>
  securityPolicy?: UrlSecurityPolicy
  saved: SavedRestartScopes
  nextIncarnation: () => number
  createWorkerWindow: (scope: ScopeRecord, url: string) => Promise<TrackedTarget>
}): Promise<void> {
  const { context, scopes, securityPolicy, saved, createWorkerWindow } = params
  if (!context) return
  const mainTargets = saved.mainUrls.filter((url) => Boolean(url && url !== 'about:blank'))
  if (mainTargets.length > 0) {
    const firstPage = context.pages()[0] ?? (await context.newPage().catch(() => null))
    if (firstPage) {
      await firstPage.goto(mainTargets[0]!, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => undefined)
    }
    for (const extraUrl of mainTargets.slice(1)) {
      const page = await context.newPage().catch(() => null)
      if (page) {
        await page.goto(extraUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => undefined)
      }
    }
  }
  for (const { scope, incarnation, hadWindow, urls } of saved.workerScopes) {
    if (scope.evicting) continue
    for (const url of urls) {
      if (scopes.get(scope.scopeId) !== scope || scope.incarnation !== incarnation || scope.evicting) break
      try {
        assertAllowedWorkerUrl(url, securityPolicy)
        await createWorkerWindow(scope, url).catch(() => undefined)
      } catch {
        // Skip URLs blocked under the active security policy.
      }
    }
    if (hadWindow && scopes.get(scope.scopeId) === scope && scope.incarnation === incarnation && !scope.targetIds.size) {
      scope.incarnation = params.nextIncarnation()
    }
  }
}

export async function closeScopeWindowsHelper(params: {
  scope: ScopeRecord
  scopes: Map<string, ScopeRecord>
  targets: ReadonlyMap<string, TrackedTarget>
  revokedGrants: Map<string, number>
  syncTargetWindow?: (target: TrackedTarget) => Promise<number | undefined>
  unregisterTarget: (id: string) => void
}): Promise<void> {
  const { scope, scopes, targets, revokedGrants, syncTargetWindow, unregisterTarget } = params
  const grant = scope.grantGen
  const stillOwned = () => scopes.get(scope.scopeId) === scope && scope.grantGen === grant
  if (!stillOwned()) return
  const closing = []
  for (const id of [...scope.targetIds]) {
    const target = targets.get(id)
    if (!target || target.scopeId !== scope.scopeId) continue
    if (syncTargetWindow && (await syncTargetWindow(target).catch(() => undefined) === undefined || target.scopeId !== scope.scopeId)) continue
    if (!stillOwned()) break
    unregisterTarget(id)
    closing.push(target.page.close())
  }
  if (stillOwned()) {
    scopes.delete(scope.scopeId)
    revokedGrants.set(scope.scopeId, Math.max(revokedGrants.get(scope.scopeId) ?? 0, grant))
  }
  await Promise.allSettled(closing)
}

export async function evictIdleWorkerScopesHelper(params: {
  scopes: ReadonlyMap<string, ScopeRecord>
  maxWorkerScopes: number
  scopeIdleTtlMs: number
  protectedFromEviction: (scopeId: string) => boolean
  files: DesktopFileHandoff
  closeScopeWindows: (scope: ScopeRecord) => Promise<void>
}): Promise<void> {
  const now = Date.now()
  const workers = [...params.scopes.values()]
    .filter((s) => s.kind === 'worker' && s.inFlightOps === 0)
    .sort((a, b) => a.lastActiveAtMs - b.lastActiveAtMs)

  for (const scope of workers) {
    const overCap = params.scopes.size - 1 > params.maxWorkerScopes
    const expired = now - scope.lastActiveAtMs > params.scopeIdleTtlMs
    if (!expired && !overCap) continue
    if (params.protectedFromEviction(scope.scopeId)) continue
    if (scope.inFlightOps || params.scopes.get(scope.scopeId) !== scope) continue
    scope.grantActive = false
    scope.evicting = true
    await Promise.all([params.closeScopeWindows(scope), params.files.cleanupScope(scope.scopeId, scope.grantGen)])
  }
}

export async function restartLocalBrowserWithMode(params: {
  mode: 'headless' | 'headed'
  localBrowser: LocalBrowserManager
  scopes: ReadonlyMap<string, ScopeRecord>
  targets: ReadonlyMap<string, TrackedTarget>
  securityPolicy?: UrlSecurityPolicy
  setSwitching: (value: boolean) => void
  attachLocalBrowser: (launched: LocalBrowserLaunchResult, forceNewEpoch: boolean) => Promise<void>
  getContext: () => BrowserContext | null
  nextIncarnation: () => number
  createWorkerWindow: (scope: ScopeRecord, url: string) => Promise<TrackedTarget>
}): Promise<void> {
  const savedScopes = snapshotScopeUrlsForRestart({
    scopes: params.scopes,
    targets: params.targets,
    securityPolicy: params.securityPolicy,
  })
  params.setSwitching(true)
  try {
    const launched = await params.localBrowser.switchMode(params.mode)
    await params.attachLocalBrowser(launched, true)
    await restoreScopeUrlsAfterRestart({
      context: params.getContext(),
      scopes: params.scopes,
      securityPolicy: params.securityPolicy,
      saved: savedScopes,
      nextIncarnation: params.nextIncarnation,
      createWorkerWindow: params.createWorkerWindow,
    })
  } finally {
    params.setSwitching(false)
  }
}

export function makeFenceAbortError(): DesktopDaemonError {
  return new DesktopDaemonError(
    'desktop_fenced_for_human_takeover',
    423,
    'Worker operation aborted for human takeover',
    true,
  )
}

export async function switchBrowserModeHelper(params: {
  mode: 'headless' | 'headed'
  localBrowser: LocalBrowserManager
  isClosed: () => boolean
  waitForReadyInFlight: () => Promise<void> | null
  disconnect: () => void
  hasConnectedContext: () => boolean
  getBrowserEpoch: () => number
  getDaemonFence: () => 'open' | 'fenced' | 'cdp_suspended'
  getBrowserWideFence: () => boolean
  setBrowserWideFence: (value: boolean) => void
  setDaemonFenceSuspended: () => void
  restoreFenceState: (fence: 'open' | 'fenced' | 'cdp_suspended', wide: boolean) => void
  resetFenceOpen: () => void
  bumpRestartCounters: () => void
  clearHeadedIdleTimer: () => void
  scheduleHeadedIdleCheck: () => void
  recordHumanActivity: () => void
  notifyFenceWaiters: () => void
  waitForWorkersDrain: () => Promise<boolean>
  attachLocalBrowser: (launched: LocalBrowserLaunchResult, forceNewEpoch: boolean) => Promise<void>
  scopes: ReadonlyMap<string, ScopeRecord>
  targets: ReadonlyMap<string, TrackedTarget>
  securityPolicy?: UrlSecurityPolicy
  setSwitching: (value: boolean) => void
  getContext: () => BrowserContext | null
  nextIncarnation: () => number
  createWorkerWindow: (scope: ScopeRecord, url: string) => Promise<TrackedTarget>
  emitViewsChanged: () => void
}): Promise<{ mode: 'headless' | 'headed'; browserEpoch: number }> {
  if (params.isClosed()) throw new DesktopDaemonError('cdp_disconnected', 503, 'Desktop daemon closing', true)
  const pendingReady = !params.hasConnectedContext() && params.waitForReadyInFlight()
  if (pendingReady) await pendingReady.catch(() => undefined)
  const currentMode = params.localBrowser.getMode()
  const rollback = (error: unknown): never => {
    params.clearHeadedIdleTimer()
    params.setBrowserWideFence(false)
    params.disconnect()
    if (params.hasConnectedContext() && params.localBrowser.getMode() === 'headed') params.scheduleHeadedIdleCheck()
    throw error
  }
  if (!params.hasConnectedContext()) {
    params.setBrowserWideFence(params.mode === 'headed')
    if (params.mode === 'headed') params.recordHumanActivity()
    else params.clearHeadedIdleTimer()
    params.setSwitching(true)
    try {
      const launched = await params.localBrowser.switchMode(params.mode)
      await params.attachLocalBrowser(launched, params.getBrowserEpoch() > 0)
    } catch (error) {
      rollback(error)
    } finally {
      params.setSwitching(false)
      params.emitViewsChanged()
    }
    if (params.mode === 'headed') params.scheduleHeadedIdleCheck()
    return { mode: params.localBrowser.getMode(), browserEpoch: params.getBrowserEpoch() }
  }
  if (currentMode === params.mode) {
    if (params.mode === 'headed') {
      params.setBrowserWideFence(true)
      params.recordHumanActivity()
      params.scheduleHeadedIdleCheck()
    }
    return { mode: params.mode, browserEpoch: params.getBrowserEpoch() }
  }

  const prevFence = params.getDaemonFence()
  const prevWideFence = params.getBrowserWideFence()
  params.clearHeadedIdleTimer()
  params.setBrowserWideFence(true)
  params.setDaemonFenceSuspended()
  params.bumpRestartCounters()

  const drained = await params.waitForWorkersDrain()
  if (!drained) {
    params.restoreFenceState(prevFence, prevWideFence)
    if (prevFence === 'open' && !prevWideFence) params.notifyFenceWaiters()
    if (currentMode === 'headed') params.scheduleHeadedIdleCheck()
    throw new DesktopDaemonError('worker_drain_timeout', 503)
  }

  await restartLocalBrowserWithMode({
    mode: params.mode,
    localBrowser: params.localBrowser,
    scopes: params.scopes,
    targets: params.targets,
    securityPolicy: params.securityPolicy,
    setSwitching: params.setSwitching,
    nextIncarnation: params.nextIncarnation,
    attachLocalBrowser: params.attachLocalBrowser,
    getContext: params.getContext,
    createWorkerWindow: params.createWorkerWindow,
  }).catch(rollback)
  params.setBrowserWideFence(params.mode === 'headed')
  params.resetFenceOpen()
  if (params.mode === 'headed') {
    params.recordHumanActivity()
    params.scheduleHeadedIdleCheck()
  }
  params.notifyFenceWaiters()
  params.emitViewsChanged()
  return { mode: params.localBrowser.getMode(), browserEpoch: params.getBrowserEpoch() }
}

export async function revokeScopeHelper(params: {
  req: ScopeRevokeRequest
  scopes: ReadonlyMap<string, ScopeRecord>
  revokedGrants: Map<string, number>
  activeOperations: ReadonlyMap<string, { promise: Promise<void>; abort: AbortController }>
  files: DesktopFileHandoff
  closeScopeWindows: (scope: ScopeRecord) => Promise<void>
  emitViewsChanged: () => void
}): Promise<{ ok: boolean; ignored?: boolean }> {
  const { req, scopes, revokedGrants, activeOperations, files, closeScopeWindows, emitViewsChanged } = params
  if (req.scopeId === 'main') throw new DesktopDaemonError('cannot_revoke_main_scope', 400)
  const scope = scopes.get(req.scopeId)
  if (!scope) {
    revokedGrants.set(req.scopeId, Math.max(revokedGrants.get(req.scopeId) ?? 0, req.grantGen))
    return { ok: true }
  }
  if (req.grantGen !== scope.grantGen) {
    if (req.grantGen > scope.grantGen) {
      revokedGrants.set(req.scopeId, Math.max(revokedGrants.get(req.scopeId) ?? 0, req.grantGen))
    }
    return { ok: true, ignored: true }
  }
  const operation = activeOperations.get(req.scopeId)
  if (operation) {
    operation.abort.abort(
      new DesktopDaemonError('scope_grant_revoked', 403, 'Scope grant revoked while operation was running'),
    )
    await operation.promise
    return revokeScopeHelper(params)
  }
  revokedGrants.set(req.scopeId, Math.max(revokedGrants.get(req.scopeId) ?? 0, req.grantGen))
  scope.grantActive = false
  scope.laneRevision += 1
  await files.cleanupScope(req.scopeId, req.grantGen)
  if (req.closeWindows && scope.grantGen === req.grantGen) {
    await closeScopeWindows(scope)
  }
  emitViewsChanged()
  return { ok: true }
}

export function abortOperations(
  activeOperations: ReadonlyMap<string, { abort: AbortController }>,
  reason: DesktopDaemonError,
): void {
  for (const op of activeOperations.values()) op.abort.abort(reason)
}

export function notifyDrainWaitersHelper(params: {
  scopeId?: string
  scopes: ReadonlyMap<string, ScopeRecord>
  scopeDrainWaiters: Map<string, Set<() => void>>
  drainWaiters: Set<() => void>
  totalInFlightOps: number
}): void {
  if (params.scopeId) {
    const scope = params.scopes.get(params.scopeId)
    if (!scope || scope.inFlightOps === 0) {
      const waiters = params.scopeDrainWaiters.get(params.scopeId)
      if (waiters) {
        for (const wake of [...waiters]) {
          waiters.delete(wake)
          wake()
        }
        if (waiters.size === 0) params.scopeDrainWaiters.delete(params.scopeId)
      }
    }
  }
  if (params.totalInFlightOps > 0) return
  for (const wake of [...params.drainWaiters]) {
    params.drainWaiters.delete(wake)
    wake()
  }
}

export async function initializeAttachedBrowser(params: {
  x11Available: boolean
  getClientList: () => Promise<number[]>
  mainXids: Set<number>
  resetMainXids: boolean
  defaultContext: BrowserContext
  attachExistingPage: (page: import('playwright-core').Page) => Promise<unknown>
  handleNewPage: (page: import('playwright-core').Page) => Promise<void>
}): Promise<void> {
  if (params.x11Available && params.resetMainXids) {
    const existingXids = await params.getClientList().catch(() => [])
    params.mainXids.clear()
    for (const xid of existingXids) params.mainXids.add(xid)
  }
  for (const page of params.defaultContext.pages()) {
    await params.attachExistingPage(page).catch(() => undefined)
  }
  params.defaultContext.on('page', (page) => {
    void params.handleNewPage(page)
  })
}

export function awaitFenceWake(signal: AbortSignal, fenceWaiters: Set<() => void>): Promise<void> {
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      fenceWaiters.delete(onWake)
      resolve()
    }
    const onWake = () => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    fenceWaiters.add(onWake)
  })
}

async function hasFocusedPage(targets: ReadonlyMap<string, TrackedTarget>): Promise<boolean> {
  const deadline = Promise.withResolvers<boolean>()
  const probes = [...targets.values()].filter(target => !target.page.isClosed()).map(async target => {
    const response = await target.cdp.send('Runtime.evaluate', {
      expression: 'document.hasFocus()', returnByValue: true, timeout: 250,
    }).catch(() => undefined)
    if (response?.result?.value === true) deadline.resolve(true)
  })
  const timer = setTimeout(() => deadline.resolve(false), 350)
  try {
    return await Promise.race([Promise.all(probes).then(() => false), deadline.promise])
  } finally {
    clearTimeout(timer)
  }
}

export function armHeadedIdleTimer(params: {
  existing: ReturnType<typeof setTimeout> | null
  isClosed: () => boolean
  isHeaded: () => boolean
  lastHumanActivityAtMs: () => number
  headedIdleTimeoutMs: number
  shouldDefer: () => boolean
  targets: ReadonlyMap<string, TrackedTarget>
  isCurrent: (timer: ReturnType<typeof setTimeout>) => boolean
  serialize: (check: () => Promise<void>) => Promise<void>
  onIdleTimeout: () => Promise<void>
  onReschedule: () => void
}): ReturnType<typeof setTimeout> | null {
  if (params.existing) clearTimeout(params.existing)
  if (params.isClosed() || !params.isHeaded()) return null
  const elapsed = Math.max(0, Date.now() - params.lastHumanActivityAtMs())
  const delayMs = elapsed >= params.headedIdleTimeoutMs ? params.headedIdleTimeoutMs : params.headedIdleTimeoutMs - elapsed
  const timer = setTimeout(() => void params.serialize(async () => {
    if (!params.isCurrent(timer) || params.isClosed() || !params.isHeaded()) return
    const focused = !params.shouldDefer() && await hasFocusedPage(params.targets)
    if (!params.isCurrent(timer) || params.isClosed() || !params.isHeaded()) return
    if (focused || params.shouldDefer() || Date.now() - params.lastHumanActivityAtMs() < params.headedIdleTimeoutMs) {
      params.onReschedule()
      return
    }
    await params.onIdleTimeout()
  }).catch(() => undefined), delayMs)
  timer.unref()
  return timer
}
