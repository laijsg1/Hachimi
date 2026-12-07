import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { BrowserContext, CDPSession, ConsoleMessage, Dialog, FileChooser, Page, Request } from 'playwright-core'
import { applyStealthToPage, type BrowserVersionInfo } from './local-browser.ts'
import {
  assertAllowedWorkerUrl, DesktopDaemonError, isAllowedWorkerUrl, type DaemonControlEvent,
  type DesktopViewSnapshot, type ScopeRecord, type TrackedTarget, type UrlSecurityPolicy,
} from './scope-types.ts'
import { createX11Client, type X11WindowController } from './x11-client.ts'

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

type FrameTreeNode = {
  frame: { id: string; url?: string }
  childFrames?: FrameTreeNode[]
}

function collectFrameIds(node: FrameTreeNode | undefined, into: Set<string>) {
  if (!node) return
  if (node.frame?.id) into.add(node.frame.id)
  if (Array.isArray(node.childFrames)) {
    for (const child of node.childFrames) collectFrameIds(child, into)
  }
}

function isAllowedWorkerSubframeUrl(rawUrl: string, policy?: UrlSecurityPolicy): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol === 'about:') {
    return parsed.href === 'about:blank' || parsed.href === 'about:srcdoc'
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    return isAllowedWorkerUrl(rawUrl, policy)
  }
  return ['data:', 'blob:'].includes(parsed.protocol)
}

async function waitForCondition(
  check: () => Promise<boolean>,
  timeoutMs: number,
  intervalMs = 40,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return true
    const remaining = deadline - Date.now()
    if (remaining <= 0) return false
    await delay(Math.min(intervalMs, remaining))
  }
}

export class ScopeWindows {
  readonly x11: X11WindowController
  readonly events = new EventEmitter()

  protected context: BrowserContext | null = null
  protected browserCdp: CDPSession | null = null
  protected browserEpoch = 0
  protected cdpState: 'connecting' | 'connected' | 'reconnecting' = 'connecting'
  protected focusedScopeId: string | null = 'main'
  protected nextScopeIncarnation = 0
  protected readonly scopes = new Map<string, ScopeRecord>()
  protected readonly targets = new Map<string, TrackedTarget>()
  private readonly targetByPage = new WeakMap<Page, TrackedTarget>()
  protected readonly targetByFrameId = new Map<string, string>()
  private readonly cdpWindowToXid = new Map<number, number>()
  protected readonly mainXids = new Set<number>()
  private readonly pendingCreateTargets = new Set<string>()
  private readonly loadEmitTimers = new Map<string, ReturnType<typeof setTimeout>>()

  private windowCreateTail: Promise<void> = Promise.resolve()
  private readonly focusVerifyTimeoutMs: number
  protected securityPolicy: UrlSecurityPolicy | undefined
  protected localManagedMode = false
  protected stealthBrowserVersion: BrowserVersionInfo | null = null
  protected downloadStagingReady = true

  protected constructor(options: { x11?: X11WindowController; focusVerifyTimeoutMs?: number }) {
    this.x11 = options.x11 ?? createX11Client()
    this.focusVerifyTimeoutMs = options.focusVerifyTimeoutMs ?? 2_500
  }

  setSecurityPolicy(policy: { deniedPorts: Iterable<number>; deniedHosts?: Iterable<string> }): void {
    const deniedPorts = new Set<number>()
    for (const port of policy.deniedPorts) {
      if (Number.isInteger(port) && port >= 1 && port <= 65535) deniedPorts.add(port)
    }
    const deniedHosts = new Set<string>()
    if (policy.deniedHosts) {
      for (const host of policy.deniedHosts) {
        const normalized = host.trim().toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, '')
        if (normalized) deniedHosts.add(normalized)
      }
    }
    this.securityPolicy = {
      deniedPorts,
      ...(deniedHosts.size > 0 ? { deniedHosts } : {}),
    }
  }

  getSecurityPolicy(): UrlSecurityPolicy | undefined {
    return this.securityPolicy
  }

  isDownloadStagingReady(): boolean {
    return this.downloadStagingReady
  }

  protected ensureMainScope(): ScopeRecord {
    let main = this.scopes.get('main')
    if (!main) {
      main = {
        scopeId: 'main',
        label: '主浏览器',
        kind: 'main',
        ownerId: 'main',
        incarnation: 0,
        grantGen: 0, grantActive: false,
        windowIds: new Set<number>(),
        targetIds: new Set<string>(),
        xids: this.mainXids,
        activeTargetId: null,
        inFlightOps: 0,
        laneRevision: 0,
        takeoverGen: 0,
        lastActiveAtMs: Date.now(),
        needsAttention: false,
        pendingDialogs: [],
        pendingFileChooser: null,
        consoleMessages: [],
        networkRequests: [],
        laneTail: Promise.resolve(),
      }
      this.scopes.set('main', main)
    }
    return main
  }

  private runSerializedWindowCreate<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.windowCreateTail
    let release!: () => void
    this.windowCreateTail = new Promise<void>((resolve) => {
      release = resolve
    })
    return prev.then(fn).finally(() => release())
  }

  protected emitEvent(event: DaemonControlEvent) {
    this.events.emit('event', event)
  }

  protected canSyncOpenFocusFromX11(): boolean {
    return true
  }

  protected async resolveX11ActiveWindowOwner(): Promise<{ active: number; owner: number; chain: Set<number> } | null> {
    if (!this.x11.available) return null
    try {
      const active = await this.x11.getActiveWindow()
      if (active === null) return null
      const chain = new Set<number>([active])
      let owner = active
      for (let depth = 0; depth < 8; depth += 1) {
        const parent = await this.x11.getTransientFor(owner)
        if (parent === 0) return null
        if (parent === null) break
        if (chain.has(parent)) break
        chain.add(parent)
        owner = parent
      }
      return { active, owner, chain }
    } catch {
      return null
    }
  }

  protected async resolveActiveX11ScopeId(): Promise<string | null> {
    if (!this.x11.available || this.cdpState !== 'connected') return null
    const resolved = await this.resolveX11ActiveWindowOwner()
    if (!resolved) return null
    const matches = [...this.scopes.values()].filter((scope) => {
      for (const xid of resolved.chain) {
        if (scope.xids.has(xid)) return true
      }
      return false
    })
    if (matches.length !== 1) return null
    const matched = matches[0]!
    if (matched.kind === 'worker') {
      const hasLiveTarget = [...matched.targetIds].some((id) => {
        const target = this.targets.get(id)
        return Boolean(target && !target.page.isClosed())
      })
      if (!hasLiveTarget) return null
    }
    return matched.scopeId
  }

  protected async syncFocusedScopeFromX11(): Promise<boolean> {
    if (!this.x11.available || this.localManagedMode || this.cdpState !== 'connected' || !this.canSyncOpenFocusFromX11()) {
      return false
    }
    const verified = await this.resolveActiveX11ScopeId()
    if (verified === null || verified === this.focusedScopeId) return false
    this.focusedScopeId = verified
    return true
  }

  protected emitViewsChanged() {
    if (this.switchingBrowser) return
    this.emitEvent({
      type: 'views_changed',
      browserEpoch: this.browserEpoch,
      focusedScopeId: this.focusedScopeId,
      views: this.listViews(),
    })
  }

  protected clearLoadEmitTimers() {
    for (const timer of this.loadEmitTimers.values()) clearTimeout(timer)
    this.loadEmitTimers.clear()
  }

  protected switchingBrowser = false

  protected resetBrowserRuntimeState() {
    this.clearLoadEmitTimers()
    this.targets.clear()
    this.targetByFrameId.clear()
    this.cdpWindowToXid.clear()
    this.mainXids.clear()
    this.pendingCreateTargets.clear()
    for (const scope of this.scopes.values()) {
      scope.windowIds.clear()
      scope.targetIds.clear()
      scope.xids.clear()
      scope.activeTargetId = null
      scope.pendingDialogs = []
      scope.pendingFileChooser = null
      scope.needsAttention = false
      scope.laneRevision += 1
    }
    this.focusedScopeId = 'main'
  }

  protected async attachExistingPage(page: Page): Promise<TrackedTarget | null> {
    const cached = this.targetByPage.get(page)
    if (cached && this.targets.get(cached.targetId) === cached) {
      await this.syncTargetWindow(cached)
      return cached
    }
    const context = this.context
    const browserCdp = this.browserCdp
    if (!context || !browserCdp) return null

    const cdp = await context.newCDPSession(page)
    const { targetInfo } = await cdp.send('Target.getTargetInfo')
    const targetId = targetInfo.targetId
    const existing = this.targets.get(targetId)
    let ownerScopeId = existing?.scopeId ?? 'main'
    if (!existing && targetInfo.openerId) {
      const opener = this.targets.get(targetInfo.openerId)
      if (opener) ownerScopeId = opener.scopeId
    }
    return this.registerPageTarget(page, cdp, targetId, ownerScopeId)
  }

  protected async handleNewPage(page: Page): Promise<void> {
    const context = this.context
    const browserCdp = this.browserCdp
    if (!context || !browserCdp || this.targetByPage.has(page)) return
    try {
      const cdp = await context.newCDPSession(page)
      const { targetInfo } = await cdp.send('Target.getTargetInfo')
      const targetId = targetInfo.targetId
      if (this.pendingCreateTargets.has(targetId) || this.targets.has(targetId)) {
        await cdp.detach().catch(() => undefined)
        return
      }
      let ownerScopeId = 'main'
      if (targetInfo.openerId) {
        const opener = this.targets.get(targetInfo.openerId)
        if (opener) ownerScopeId = opener.scopeId
      } else if (targetInfo.openerFrameId) {
        const openerTargetId = this.targetByFrameId.get(targetInfo.openerFrameId)
        const opener = openerTargetId ? this.targets.get(openerTargetId) : undefined
        if (opener) ownerScopeId = opener.scopeId
      }
      await this.registerPageTarget(page, cdp, targetId, ownerScopeId)
      // A popup may share its parent's XID or resolve through WM_TRANSIENT_FOR.
      // An unclaimed XID alone cannot identify the new CDP window.
      this.emitViewsChanged()
    } catch {
      // Transient target closed before attachment.
    }
  }

  private async registerPageTarget(
    page: Page,
    cdp: CDPSession,
    targetId: string,
    scopeId: string,
    options: { skipInitialUrlGuard?: boolean } = {},
  ): Promise<TrackedTarget> {
    const browserCdp = this.browserCdp
    if (!browserCdp) throw new DesktopDaemonError('cdp_disconnected', 503)

    const { windowId } = await browserCdp.send('Browser.getWindowForTarget', { targetId })
    await cdp.send('Page.enable').catch(() => undefined)
    if (this.stealthBrowserVersion) {
      await applyStealthToPage(cdp, this.stealthBrowserVersion).catch(() => undefined)
    }

    const frameTree = await cdp.send('Page.getFrameTree').catch(() => null)
    const mainFrameId = frameTree?.frameTree.frame.id ?? targetId
    const loaderId = frameTree?.frameTree.frame.loaderId ?? ''
    const frameIds = new Set<string>([mainFrameId])
    collectFrameIds(frameTree?.frameTree as FrameTreeNode | undefined, frameIds)

    const previous = this.targets.get(targetId)
    const moved = previous && previous.cdpWindowId !== windowId
    if (moved || (previous && previous.scopeId !== scopeId)) this.unregisterTarget(targetId)
    const windowOwner = [...this.scopes.values()].find(candidate => candidate.windowIds.has(windowId))
    const scope = windowOwner ?? (moved ? undefined : this.scopes.get(scopeId)) ?? this.ensureMainScope()
    if (scope.kind === 'worker') {
      // Explicitly enable focus emulation ONLY on Worker-owned targets (never main!).
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined)
    }

    const tracked: TrackedTarget = {
      targetId,
      cdpWindowId: windowId,
      page,
      cdp,
      scopeId: scope.scopeId,
      mainFrameId,
      frameIds,
      loaderId,
      docContextId: '',
      docEpoch: 1,
      snapshotGen: 0,
      lastSnapshot: null,
      lastObservedPage: null,
      lastTakeoverAriaRejectKey: null,
      createdAtMs: Date.now(),
    }

    this.targets.set(targetId, tracked)
    this.targetByPage.set(page, tracked)
    for (const frameId of tracked.frameIds) {
      this.targetByFrameId.set(frameId, targetId)
    }
    scope.targetIds.add(targetId)
    scope.windowIds.add(windowId)
    if (!scope.activeTargetId || scope.kind === 'worker') {
      scope.activeTargetId = targetId
    }
    const existingXid = this.cdpWindowToXid.get(windowId)
    if (existingXid !== undefined) scope.xids.add(existingXid)
    else if (!options.skipInitialUrlGuard && this.x11.available && this.cdpState === 'connected') {
      await this.syncWindowXid(tracked)
    }

    const bounceWorkerToBlank = async () => {
      tracked.lastSnapshot = null
      try {
        await cdp.send('Page.navigate', { url: 'about:blank' })
      } catch {
        if (typeof page.goto === 'function') {
          await page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 5_000 }).catch(() => undefined)
        }
      }
    }

    const enforceWorkerFrameUrl = (frameUrl: string | undefined) => {
      if (!frameUrl) return
      const ownerScope = this.scopes.get(tracked.scopeId)
      if (ownerScope?.kind !== 'worker') return
      if (isAllowedWorkerUrl(frameUrl, this.securityPolicy)) return
      void bounceWorkerToBlank()
    }

    cdp.on('Runtime.executionContextCreated', (event: {
      context: { id: number; uniqueId?: string; auxData?: { isDefault?: boolean; frameId?: string } }
    }) => {
      if (event.context.auxData?.isDefault && event.context.auxData.frameId === tracked.mainFrameId) {
        tracked.docContextId = event.context.uniqueId ?? ''
      }
    })

    cdp.on('Page.frameAttached', (event: { frameId: string }) => {
      if (this.targets.get(targetId) !== tracked) return
      tracked.frameIds.add(event.frameId)
      this.targetByFrameId.set(event.frameId, tracked.targetId)
    })

    cdp.on('Page.frameDetached', (event: { frameId: string; reason?: string }) => {
      if (event.reason === 'swap' || event.frameId === tracked.mainFrameId) return
      tracked.frameIds.delete(event.frameId)
      if (this.targetByFrameId.get(event.frameId) === tracked.targetId) {
        this.targetByFrameId.delete(event.frameId)
      }
    })

    cdp.on('Page.frameNavigated', (event: {
      frame: { id: string; parentId?: string; loaderId: string; url?: string }
    }) => {
      if (this.targets.get(targetId) !== tracked) return
      if (event.frame.parentId) {
        tracked.frameIds.add(event.frame.id)
        this.targetByFrameId.set(event.frame.id, tracked.targetId)
        tracked.lastSnapshot = null
        return
      }
      if (this.targetByFrameId.get(tracked.mainFrameId) === tracked.targetId) {
        this.targetByFrameId.delete(tracked.mainFrameId)
      }
      tracked.frameIds.delete(tracked.mainFrameId)
      tracked.mainFrameId = event.frame.id
      tracked.frameIds.add(tracked.mainFrameId)
      tracked.loaderId = event.frame.loaderId
      tracked.docEpoch += 1
      tracked.lastSnapshot = null
      tracked.lastTakeoverAriaRejectKey = null
      this.targetByFrameId.set(tracked.mainFrameId, tracked.targetId)
      const ownerScope = this.scopes.get(tracked.scopeId)
      if (ownerScope) ownerScope.laneRevision += 1
      enforceWorkerFrameUrl(event.frame.url)
      this.emitViewsChanged()
      if (this.x11.available && !this.localManagedMode) {
        void this.syncFocusedScopeFromX11().then((changed) => {
          if (changed) this.emitViewsChanged()
        })
      }
    })

    if (scope.kind === 'worker') {
      if (typeof page.route === 'function') {
        await page.route('**/*', async (route) => {
          const req = route.request()
          if (this.targets.get(targetId) === tracked && tracked.scopeId === scope.scopeId && req.isNavigationRequest()) {
            const frame = req.frame()
            const allowed = frame.parentFrame() === null
              ? isAllowedWorkerUrl(req.url(), this.securityPolicy)
              : isAllowedWorkerSubframeUrl(req.url(), this.securityPolicy)
            if (!allowed) {
              await route.abort('blockedbyclient').catch(() => undefined)
              return
            }
          }
          await route.fallback().catch(() => undefined)
        }).catch(() => undefined)
      }

      page.on('framenavigated', (frame) => {
        if (this.targets.get(targetId) !== tracked) return
        if (typeof page.mainFrame === 'function' && frame === page.mainFrame()) {
          enforceWorkerFrameUrl(frame.url())
        }
      })

      if (!options.skipInitialUrlGuard) {
        const currentUrl = frameTree?.frameTree.frame.url || (typeof page.url === 'function' ? page.url() : '')
        if (currentUrl && !isAllowedWorkerUrl(currentUrl, this.securityPolicy)) {
          await bounceWorkerToBlank()
        }
      }
    }

    await cdp.send('Runtime.enable')

    page.on('dialog', (dialog: Dialog) => {
      const ownerScope = this.scopes.get(tracked.scopeId)
      if (!ownerScope) return
      ownerScope.pendingDialogs.push(dialog)
      ownerScope.needsAttention = true
      this.emitViewsChanged()
    })

    page.on('filechooser', (chooser: FileChooser) => {
      const ownerScope = this.scopes.get(tracked.scopeId)
      if (!ownerScope) return
      ownerScope.pendingFileChooser = chooser
    })

    page.on('console', (msg: ConsoleMessage) => {
      const ownerScope = this.scopes.get(tracked.scopeId)
      if (!ownerScope) return
      ownerScope.consoleMessages.push({
        type: msg.type(),
        text: msg.text().slice(0, 2000),
        timestampMs: Date.now(),
      })
      if (ownerScope.consoleMessages.length > 200) {
        ownerScope.consoleMessages.splice(0, ownerScope.consoleMessages.length - 200)
      }
    })

    page.on('requestfinished', (req: Request) => {
      const ownerScope = this.scopes.get(tracked.scopeId)
      if (!ownerScope) return
      void req.response().then((res) => {
        ownerScope.networkRequests.push({
          method: req.method(),
          url: req.url(),
          status: res ? res.status() : null,
          resourceType: req.resourceType(),
          timestampMs: Date.now(),
        })
        if (ownerScope.networkRequests.length > 200) {
          ownerScope.networkRequests.splice(0, ownerScope.networkRequests.length - 200)
        }
      }).catch(() => undefined)
    })

    page.on('download', (download) => {
      if (!this.downloadStagingReady) {
        void download.cancel().catch(() => undefined)
      }
    })

    page.on('load', () => {
      if (this.targets.get(targetId) !== tracked) return
      const existing = this.loadEmitTimers.get(targetId)
      if (existing) clearTimeout(existing)
      const timer = setTimeout(() => {
        this.loadEmitTimers.delete(targetId)
        if (this.targets.get(targetId) !== tracked) return
        void this.syncFocusedScopeFromX11().finally(() => {
          if (this.targets.get(targetId) === tracked) this.emitViewsChanged()
        })
      }, 500)
      timer.unref()
      this.loadEmitTimers.set(targetId, timer)
    })

    page.on('close', () => {
      if (this.targets.get(targetId) === tracked) this.unregisterTarget(targetId)
    })

    return tracked
  }

  private async syncWindowXid(target: TrackedTarget) {
    // Correlate this CDP window with its actual WM title. Multiple unrelated
    // windows can appear together, so a client-list difference is insufficient.
    const marker = 'HACHIMI_WIN_' + crypto.randomBytes(12).toString('hex')
    const { page, cdpWindowId } = target
    const title = await page.evaluate((value) => {
      const original = document.title
      document.title = value
      return original
    }, marker).catch(() => undefined)
    if (title === undefined) return
    try {
      const xid = await this.correlateNewWindowXid(marker, new Set(), 600)
      if (xid === null || this.targets.get(target.targetId) !== target || target.cdpWindowId !== cdpWindowId) return
      const { windowId } = await target.cdp.send('Browser.getWindowForTarget', { targetId: target.targetId })
      if (windowId !== cdpWindowId || this.targets.get(target.targetId) !== target) return
      this.cdpWindowToXid.set(windowId, xid)
      this.scopes.get(target.scopeId)?.xids.add(xid)
    } finally {
      await page.evaluate(({ marker, title }) => {
        if (document.title === marker) document.title = title
      }, { marker, title }).catch(() => undefined)
    }
  }

  protected async syncTargetWindow(target: TrackedTarget) {
    const { windowId } = await target.cdp.send('Browser.getWindowForTarget', { targetId: target.targetId })
    if (target.cdpWindowId === windowId || this.targets.get(target.targetId) !== target) return windowId
    const old = this.scopes.get(target.scopeId)
    const owner = [...this.scopes.values()].find(scope => scope.windowIds.has(windowId)) ?? this.ensureMainScope()
    this.unregisterTarget(target.targetId)
    if (old) {
      old.pendingDialogs = old.pendingDialogs.filter(dialog => dialog.page() !== target.page)
      if (old.pendingFileChooser?.page() === target.page) old.pendingFileChooser = null
    }
    target.cdpWindowId = windowId
    target.scopeId = owner.scopeId
    target.lastSnapshot = null
    owner.windowIds.add(windowId)
    owner.targetIds.add(target.targetId)
    owner.activeTargetId = target.targetId
    this.targets.set(target.targetId, target)
    for (const frame of target.frameIds) this.targetByFrameId.set(frame, target.targetId)
    await target.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: owner.kind === 'worker' }).catch(() => undefined)
    this.emitViewsChanged()
    return windowId
  }

  protected unregisterTarget(targetId: string) {
    const loadTimer = this.loadEmitTimers.get(targetId)
    if (loadTimer) {
      clearTimeout(loadTimer)
      this.loadEmitTimers.delete(targetId)
    }
    const tracked = this.targets.get(targetId)
    if (!tracked) return
    this.targets.delete(targetId)
    for (const frameId of tracked.frameIds) {
      if (this.targetByFrameId.get(frameId) === targetId) {
        this.targetByFrameId.delete(frameId)
      }
    }
    if (this.targetByFrameId.get(tracked.mainFrameId) === targetId) {
      this.targetByFrameId.delete(tracked.mainFrameId)
    }
    const scope = this.scopes.get(tracked.scopeId)
    if (scope) {
      scope.targetIds.delete(targetId)
      if (!this.switchingBrowser && !scope.targetIds.size && scope.kind === 'worker') scope.incarnation = ++this.nextScopeIncarnation
      scope.laneRevision += 1
      if (scope.activeTargetId === targetId) {
        scope.activeTargetId = [...scope.targetIds][0] ?? null
      }
      // Check if any remaining targets still use tracked.cdpWindowId.
      const windowStillUsed = [...scope.targetIds].some(
        (id) => this.targets.get(id)?.cdpWindowId === tracked.cdpWindowId,
      )
      if (!windowStillUsed) {
        scope.windowIds.delete(tracked.cdpWindowId)
        const xid = this.cdpWindowToXid.get(tracked.cdpWindowId)
        if (xid !== undefined) {
          this.cdpWindowToXid.delete(tracked.cdpWindowId)
          scope.xids.delete(xid)
        }
      }
      if (scope.kind === 'worker' && !scope.targetIds.size && this.focusedScopeId === scope.scopeId) {
        this.focusedScopeId = 'main'
      }
    }
    this.emitViewsChanged()
    if (this.x11.available && !this.localManagedMode) {
      void this.syncFocusedScopeFromX11().then((changed) => {
        if (changed) this.emitViewsChanged()
      })
    }
  }

  getScope(scopeId: string): ScopeRecord | undefined {
    return this.scopes.get(scopeId)
  }

  getTarget(targetId: string): TrackedTarget | undefined {
    return this.targets.get(targetId)
  }

  async ensureWorkerWindow(scope: ScopeRecord): Promise<TrackedTarget> {
    if (scope.activeTargetId) {
      const existing = this.targets.get(scope.activeTargetId)
      if (existing && !existing.page.isClosed()) {
        return existing
      }
    }
    for (const targetId of scope.targetIds) {
      const existing = this.targets.get(targetId)
      if (existing && !existing.page.isClosed()) {
        scope.activeTargetId = targetId
        return existing
      }
    }
    return this.createWorkerWindow(scope)
  }

  async createWorkerWindow(scope: ScopeRecord, initialUrl?: string): Promise<TrackedTarget> {
    if (initialUrl !== undefined) {
      assertAllowedWorkerUrl(initialUrl, this.securityPolicy)
    }
    return this.runSerializedWindowCreate(async () => {
      const browserCdp = this.browserCdp
      const context = this.context
      if (!browserCdp || !context || this.cdpState !== 'connected') {
        throw new DesktopDaemonError('cdp_disconnected', 503, 'CDP disconnected', true)
      }

      const beforeXids = this.x11.available
        ? new Set(await this.x11.getClientList().catch(() => []))
        : new Set<number>()

      const nonce = crypto.randomBytes(6).toString('hex')
      const markerTitle = `HACHIMI_WIN_${nonce}`
      const bootstrapUrl = this.x11.available
        ? `data:text/html,${encodeURIComponent(`<title>${markerTitle}</title>`)}`
        : 'about:blank'

      const { targetId } = await browserCdp.send('Target.createTarget', {
        url: bootstrapUrl,
        newWindow: true,
        background: true,
      })
      this.pendingCreateTargets.add(targetId)

      try {
        const { windowId } = await browserCdp.send('Browser.getWindowForTarget', { targetId })
        const page = await this.waitForPlaywrightPage(targetId, 5_000)
        const cdp = await context.newCDPSession(page)

        if (this.x11.available) {
          const matchedXid = await this.correlateNewWindowXid(markerTitle, beforeXids, 5_000)
          if (matchedXid !== null) {
            this.cdpWindowToXid.set(windowId, matchedXid)
            this.mainXids.delete(matchedXid)
            scope.xids.add(matchedXid)
          }
        }

        const tracked = await this.registerPageTarget(page, cdp, targetId, scope.scopeId, { skipInitialUrlGuard: true })
        scope.activeTargetId = tracked.targetId
        scope.lastActiveAtMs = Date.now()
        const destination = initialUrl && initialUrl !== 'about:blank' ? initialUrl : 'about:blank'
        await page.goto(destination, { waitUntil: 'domcontentloaded', timeout: 30_000 })
        await this.syncFocusedScopeFromX11()
        this.emitViewsChanged()
        return tracked
      } finally {
        this.pendingCreateTargets.delete(targetId)
      }
    })
  }

  private async waitForPlaywrightPage(targetId: string, timeoutMs: number): Promise<Page> {
    const context = this.context
    if (!context) throw new DesktopDaemonError('cdp_disconnected', 503)

    const findMatching = async (): Promise<Page | null> => {
      for (const page of context.pages()) {
        if (page.isClosed()) continue
        const cached = this.targetByPage.get(page)
        if (cached) {
          if (cached.targetId === targetId) return page
          continue
        }
        const probe = await context.newCDPSession(page).catch(() => null)
        if (!probe) continue
        try {
          const info = await probe.send('Target.getTargetInfo')
          if (info.targetInfo.targetId === targetId) return page
        } catch {
          // ignore
        } finally {
          await probe.detach().catch(() => undefined)
        }
      }
      return null
    }

    const deadline = Date.now() + timeoutMs
    for (;;) {
      const found = await findMatching()
      if (found) return found
      if (Date.now() >= deadline) {
        throw new DesktopDaemonError('target_page_attach_timeout', 504)
      }
      await delay(30)
    }
  }

  private async correlateNewWindowXid(
    markerTitle: string,
    beforeXids: Set<number>,
    timeoutMs: number,
  ): Promise<number | null> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const currentXids = await this.x11.getClientList().catch(() => [])
      // Check newly appeared XIDs first, then fall back to scanning all XIDs.
      const prioritized = [
        ...currentXids.filter((id) => !beforeXids.has(id)),
        ...currentXids.filter((id) => beforeXids.has(id)),
      ]
      for (const xid of prioritized) {
        const title = await this.x11.getWindowTitle(xid).catch(() => '')
        if (title.includes(markerTitle)) return xid
      }
      if (Date.now() >= deadline) return null
      await delay(35)
    }
  }

  getBrowserEpoch(): number {
    return this.browserEpoch
  }

  isCdpConnected(): boolean {
    return this.cdpState === 'connected'
  }

  listViews(): DesktopViewSnapshot[] {
    const views: DesktopViewSnapshot[] = []
    for (const scope of this.scopes.values()) {
      const liveTargets = [...scope.targetIds]
        .map((id) => this.targets.get(id))
        .filter((t): t is TrackedTarget => Boolean(t && !t.page.isClosed()))
      const active = (scope.activeTargetId ? this.targets.get(scope.activeTargetId) : undefined) ?? liveTargets[0]
      const rawUrl = active ? active.page.url() : ''
      const activeUrl = scope.kind === 'worker' && rawUrl && !isAllowedWorkerUrl(rawUrl, this.securityPolicy)
        ? 'about:blank'
        : rawUrl
      views.push({
        scopeId: scope.scopeId,
        label: scope.label,
        kind: scope.kind,
        ownerId: scope.ownerId,
        incarnation: scope.incarnation,
        tabCount: liveTargets.length,
        activeUrl,
        activeTitle: '',
        needsAttention: scope.needsAttention,
        windowAlive: scope.kind === 'main' ? this.cdpState === 'connected' : liveTargets.length > 0,
        lastActiveAtMs: scope.lastActiveAtMs,
      })
    }
    // Always keep 'main' first, then workers sorted by lastActiveAtMs descending.
    views.sort((a, b) => {
      if (a.kind === 'main') return -1
      if (b.kind === 'main') return 1
      return b.lastActiveAtMs - a.lastActiveAtMs
    })
    return views
  }

  async listViewsWithTitles(): Promise<DesktopViewSnapshot[]> {
    await Promise.all([...this.targets.values()].map(target => this.syncTargetWindow(target).catch(() => undefined)))
    const views = this.listViews()
    await Promise.all(views.map(async (view) => {
      const scope = this.scopes.get(view.scopeId)
      const target = scope?.activeTargetId ? this.targets.get(scope.activeTargetId) : undefined
      if (target && !target.page.isClosed()) {
        view.activeTitle = await target.page.title().catch(() => '')
      }
    }))
    return views
  }

  /** Verifies target existence and window ownership for human control without requiring grantActive === true. */
  async verifyHumanTarget(scope: ScopeRecord, expectedTargetId?: string): Promise<string> {
    const target = expectedTargetId !== undefined ? this.targets.get(expectedTargetId) : this.pickFocusTarget(scope)
    if (!target || target.page.isClosed()) {
      throw new DesktopDaemonError(expectedTargetId !== undefined ? 'target_owner_mismatch' : 'target_window_closed', 409)
    }
    if (target.scopeId !== scope.scopeId || !scope.targetIds.has(target.targetId)) {
      throw new DesktopDaemonError('target_owner_mismatch', 409)
    }
    const { windowId } = await target.cdp.send('Browser.getWindowForTarget', { targetId: target.targetId })
    if (
      this.targets.get(target.targetId) !== target
      || target.page.isClosed()
      || target.scopeId !== scope.scopeId
      || target.cdpWindowId !== windowId
      || !scope.windowIds.has(windowId)
      || [...this.scopes.values()].some((other) => other !== scope && other.windowIds.has(windowId))
    ) {
      throw new DesktopDaemonError('target_owner_mismatch', 409)
    }
    return target.targetId
  }

  protected async focusAndVerifyScope(scope: ScopeRecord): Promise<number | null> {
    const target = this.pickFocusTarget(scope)
    if (!target) {
      throw new DesktopDaemonError('target_window_closed', 409)
    }

    const { windowId } = await target.cdp.send('Browser.getWindowForTarget', { targetId: target.targetId })
    if (windowId !== target.cdpWindowId || !scope.windowIds.has(windowId)) throw new DesktopDaemonError('target_owner_mismatch', 409)
    await target.cdp.send('Page.bringToFront')

    if (!this.x11.available) {
      if (this.localManagedMode) return null
      throw new DesktopDaemonError('x11_unavailable', 503)
    }

    const expectedXids = scope.kind === 'worker' ? scope.xids : this.mainXids
    let verifiedXid: number | null = null
    const ok = await waitForCondition(async () => {
      const resolved = await this.resolveX11ActiveWindowOwner()
      if (!resolved) return false
      const { active, owner } = resolved
      if (!expectedXids.has(owner) || !(await this.x11.getClientList()).includes(owner)) return false
      for (const other of this.scopes.values()) {
        if (other !== scope && (other.xids.has(owner) || other.xids.has(active))) return false
      }
      verifiedXid = active
      return true
    }, this.focusVerifyTimeoutMs, 40)

    if (!ok) {
      throw new DesktopDaemonError('x11_focus_verification_failed', 503)
    }
    return verifiedXid
  }

  private pickFocusTarget(scope: ScopeRecord): TrackedTarget | null {
    if (scope.activeTargetId) {
      const active = this.targets.get(scope.activeTargetId)
      if (active && !active.page.isClosed()) return active
    }
    for (const targetId of scope.targetIds) {
      const t = this.targets.get(targetId)
      if (t && !t.page.isClosed()) {
        scope.activeTargetId = targetId
        return t
      }
    }
    return null
  }
}
