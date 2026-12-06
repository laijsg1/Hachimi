import type { HumanInputAction } from '@hachimi/protocol'
import type { DesktopScopeController } from './scope-controller.ts'
import {
  assertAllowedWorkerUrl, DesktopDaemonError, isAllowedWorkerUrl, sanitizeDesktopErrorMessage,
  type DaemonControlEvent, type ScopeRecord, type TrackedTarget,
} from './scope-types.ts'

export type ScreencastMetaEvent = {
  type: 'meta'
  scopeId: string
  targetId: string
  browserEpoch: number
  url: string
  title: string
  canGoBack: boolean
}

export type ScreencastFrameEvent = {
  type: 'frame'
  scopeId: string
  targetId: string
  browserEpoch: number
  data: string
  metadata: {
    offsetTop: number
    pageScaleFactor: number
    deviceWidth: number
    deviceHeight: number
    scrollOffsetX: number
    scrollOffsetY: number
    timestamp?: number
  }
}

export type ScreencastErrorEvent = {
  type: 'error'
  code: string
  message: string
}

export type ScreencastEvent = ScreencastMetaEvent | ScreencastFrameEvent | ScreencastErrorEvent

type Subscriber = {
  onEvent: (event: ScreencastEvent) => void
}

type TargetStream = {
  targetId: string
  scopeId: string
  target: TrackedTarget
  subscribers: Set<Subscriber>
  cleanup: () => void
  stopped: boolean
  ready: Promise<void>
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.round(value)))
}

export class DesktopScreencastHub {
  private readonly controller: DesktopScopeController
  private readonly streams = new Map<string, TargetStream>()
  private readonly onControllerEvent: (event: DaemonControlEvent) => void

  constructor(controller: DesktopScopeController) {
    this.controller = controller
    this.onControllerEvent = (event) => {
      if (event.type === 'cdp_disconnected' || event.type === 'browser_restarted') {
        this.closeAllStreams(event.type, 'Browser session reset')
      }
    }
    this.controller.events.on('event', this.onControllerEvent)
  }

  private closeAllStreams(code: string, message: string): void {
    for (const stream of [...this.streams.values()]) {
      for (const sub of [...stream.subscribers]) {
        sub.onEvent({ type: 'error', code, message })
      }
      this.teardownStream(stream, false)
    }
  }

  private teardownStream(stream: TargetStream, sendStop: boolean): void {
    if (stream.stopped) return
    stream.stopped = true
    this.streams.delete(stream.targetId)
    stream.subscribers.clear()
    stream.cleanup()
    if (sendStop && !stream.target.page.isClosed()) {
      void stream.target.cdp.send('Page.stopScreencast').catch(() => undefined)
    }
  }

  private async canGoBack(target: TrackedTarget): Promise<boolean> {
    try {
      const history = await target.cdp.send('Page.getNavigationHistory')
      return history.currentIndex > 0
    } catch {
      return false
    }
  }

  private async buildMeta(scope: ScopeRecord, target: TrackedTarget, urlOverride?: string): Promise<ScreencastMetaEvent> {
    const rawUrl = urlOverride || (typeof target.page.url === 'function' ? target.page.url() : '')
    const url = scope.kind === 'worker' && rawUrl && !isAllowedWorkerUrl(rawUrl, this.controller.getSecurityPolicy())
      ? 'about:blank'
      : rawUrl
    const title = typeof target.page.title === 'function'
      ? await target.page.title().catch(() => '')
      : ''
    const canGoBack = await this.canGoBack(target)
    return {
      type: 'meta',
      scopeId: scope.scopeId,
      targetId: target.targetId,
      browserEpoch: this.controller.getBrowserEpoch(),
      url,
      title,
      canGoBack,
    }
  }

  private async ensureStream(
    scope: ScopeRecord,
    target: TrackedTarget,
    options: { maxWidth: number; maxHeight: number; quality: number },
  ): Promise<TargetStream> {
    const existing = this.streams.get(target.targetId)
    if (existing && !existing.stopped) {
      await existing.ready
      return existing
    }

    const subscribers = new Set<Subscriber>()
    const onScreencastFrame = (event: {
      data: string
      sessionId: number
      metadata: ScreencastFrameEvent['metadata']
    }) => {
      void target.cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined)
      const frame: ScreencastFrameEvent = {
        type: 'frame',
        scopeId: scope.scopeId,
        targetId: target.targetId,
        browserEpoch: this.controller.getBrowserEpoch(),
        data: event.data,
        metadata: event.metadata,
      }
      for (const sub of [...subscribers]) {
        sub.onEvent(frame)
      }
    }

    const emitMeta = (urlOverride?: string) => {
      void this.buildMeta(scope, target, urlOverride).then((meta) => {
        if (stream.stopped) return
        for (const sub of [...subscribers]) {
          sub.onEvent(meta)
        }
      }).catch(() => undefined)
    }

    const onFrameNavigated = (event: { frame: { parentId?: string } }) => {
      if (event.frame.parentId) return
      emitMeta()
    }

    const onNavigatedWithinDocument = (event: { frameId?: string; url?: string }) => {
      if (event.frameId && event.frameId !== target.mainFrameId) return
      emitMeta(event.url)
    }

    const onClose = () => {
      for (const sub of [...subscribers]) {
        sub.onEvent({ type: 'error', code: 'target_closed', message: 'Target window closed' })
      }
      this.teardownStream(stream, false)
    }

    const stream: TargetStream = {
      targetId: target.targetId,
      scopeId: scope.scopeId,
      target,
      subscribers,
      stopped: false,
      ready: Promise.resolve().then(async () => {
        if (stream.stopped) throw new DesktopDaemonError('target_window_closed', 409)
        await target.cdp.send('Page.startScreencast', { format: 'jpeg', ...options })
      }),
      cleanup: () => {
        target.cdp.off('Page.screencastFrame', onScreencastFrame)
        target.cdp.off('Page.frameNavigated', onFrameNavigated)
        target.cdp.off('Page.navigatedWithinDocument', onNavigatedWithinDocument)
        target.page.off('close', onClose)
      },
    }

    target.cdp.on('Page.screencastFrame', onScreencastFrame)
    target.cdp.on('Page.frameNavigated', onFrameNavigated)
    target.cdp.on('Page.navigatedWithinDocument', onNavigatedWithinDocument)
    target.page.once('close', onClose)
    this.streams.set(target.targetId, stream)

    try {
      await stream.ready
    } catch (error) {
      this.teardownStream(stream, false)
      throw error
    }

    return stream
  }

  async subscribe(
    params: { scopeId: string; maxWidth?: number; maxHeight?: number; quality?: number },
    onEvent: (event: ScreencastEvent) => void,
  ): Promise<() => void> {
    const scope = this.controller.getScope(params.scopeId)
    if (!scope) {
      throw new DesktopDaemonError('target_scope_not_found', 404)
    }
    const targetId = await this.controller.verifyHumanTarget(scope)
    const target = this.controller.getTarget(targetId)
    if (!target || target.page.isClosed()) {
      throw new DesktopDaemonError('target_window_closed', 409)
    }

    const maxWidth = clampInt(params.maxWidth, 200, 2560, 1280)
    const maxHeight = clampInt(params.maxHeight, 200, 2560, 800)
    const quality = clampInt(params.quality, 10, 95, 70)

    const stream = await this.ensureStream(scope, target, { maxWidth, maxHeight, quality })
    if (stream.stopped) throw new DesktopDaemonError('target_window_closed', 409)
    const subscriber: Subscriber = { onEvent }
    stream.subscribers.add(subscriber)

    try {
      const meta = await this.buildMeta(scope, target)
      if (!stream.stopped && stream.subscribers.has(subscriber)) {
        onEvent(meta)
      }
      const snap = await target.cdp.send('Page.captureScreenshot', {
        format: 'jpeg',
        quality,
      }).catch(() => null)
      if (snap?.data && !stream.stopped && stream.subscribers.has(subscriber)) {
        onEvent({
          type: 'frame',
          scopeId: scope.scopeId,
          targetId: target.targetId,
          browserEpoch: this.controller.getBrowserEpoch(),
          data: snap.data,
          metadata: {
            offsetTop: 0,
            pageScaleFactor: 1,
            deviceWidth: maxWidth,
            deviceHeight: maxHeight,
            scrollOffsetX: 0,
            scrollOffsetY: 0,
            timestamp: Date.now() / 1000,
          },
        })
      }
    } catch {
      // Initial meta/frame best-effort; stream remains open for live frames.
    }

    return () => {
      if (stream.stopped) return
      stream.subscribers.delete(subscriber)
      if (stream.subscribers.size === 0) {
        this.teardownStream(stream, true)
      }
    }
  }

  private async evaluateInIsolatedWorld<T>(target: TrackedTarget, assertHumanFence: () => void, expression: string): Promise<T> {
    assertHumanFence()
    const { executionContextId } = await target.cdp.send('Page.createIsolatedWorld', {
      frameId: target.mainFrameId,
      worldName: 'hachimi_human_control',
      grantUniveralAccess: false,
    })
    assertHumanFence()
    const res = await target.cdp.send('Runtime.evaluate', {
      contextId: executionContextId,
      expression,
      returnByValue: true,
    })
    if (res.exceptionDetails) {
      throw new DesktopDaemonError('isolated_eval_failed', 500, sanitizeDesktopErrorMessage(res.exceptionDetails.text, 'Isolated evaluation failed'))
    }
    return res.result.value as T
  }

  async dispatchHumanInput(params: {
    leaseId: number
    scopeId: string
    targetId: string
    browserEpoch: number
    action: HumanInputAction
  }): Promise<unknown> {
    const assertHumanFence = () => {
      const status = this.controller.getStatus()
      if (status.browserEpoch !== params.browserEpoch) {
        throw new DesktopDaemonError('browser_epoch_mismatch', 409)
      }
      if (status.daemonFence !== 'fenced' || status.daemonFenceOwner !== params.leaseId) {
        throw new DesktopDaemonError('fence_owner_mismatch', 409)
      }
      if (this.controller.focusStrategy === 'cdp-direct') {
        if (this.controller.getFencedScopeId() !== params.scopeId) {
          throw new DesktopDaemonError('scope_not_fenced', 409)
        }
      } else if (status.focusedScopeId !== params.scopeId) {
        throw new DesktopDaemonError('scope_not_fenced', 409)
      }
    }
    assertHumanFence()

    const scope = this.controller.getScope(params.scopeId)
    if (!scope) {
      throw new DesktopDaemonError('target_scope_not_found', 409)
    }
    const boundTargetId = await this.controller.verifyHumanTarget(scope, params.targetId)
    if (boundTargetId !== params.targetId) {
      throw new DesktopDaemonError('target_owner_mismatch', 409)
    }
    const target = this.controller.getTarget(boundTargetId)
    if (!target || target.page.isClosed()) {
      throw new DesktopDaemonError('target_window_closed', 409)
    }

    const { action } = params
    switch (action.kind) {
      case 'mouse':
        assertHumanFence()
        await target.cdp.send('Input.dispatchMouseEvent', {
          type: action.type,
          x: action.x,
          y: action.y,
          button: action.button ?? 'left',
          clickCount: action.clickCount ?? 1,
          modifiers: action.modifiers ?? 0,
          ...(action.buttons !== undefined ? { buttons: action.buttons } : {}),
        })
        return undefined
      case 'wheel':
        assertHumanFence()
        await target.cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: action.x,
          y: action.y,
          deltaX: action.deltaX,
          deltaY: action.deltaY,
          modifiers: action.modifiers ?? 0,
        })
        return undefined
      case 'key':
        assertHumanFence()
        await target.cdp.send('Input.dispatchKeyEvent', {
          type: action.type,
          ...(action.key !== undefined ? { key: action.key } : {}),
          ...(action.code !== undefined ? { code: action.code } : {}),
          ...(action.text !== undefined ? { text: action.text } : {}),
          ...(action.unmodifiedText !== undefined ? { unmodifiedText: action.unmodifiedText } : {}),
          ...(action.windowsVirtualKeyCode !== undefined ? { windowsVirtualKeyCode: action.windowsVirtualKeyCode } : {}),
          ...(action.nativeVirtualKeyCode !== undefined ? { nativeVirtualKeyCode: action.nativeVirtualKeyCode } : {}),
          ...(action.modifiers !== undefined ? { modifiers: action.modifiers } : {}),
          ...(action.autoRepeat !== undefined ? { autoRepeat: action.autoRepeat } : {}),
          ...(action.isKeypad !== undefined ? { isKeypad: action.isKeypad } : {}),
        })
        return undefined
      case 'ime_composition':
        assertHumanFence()
        await target.cdp.send('Input.imeSetComposition', {
          text: action.text,
          selectionStart: action.selectionStart ?? action.text.length,
          selectionEnd: action.selectionEnd ?? action.text.length,
        })
        return undefined
      case 'insert_text':
        assertHumanFence()
        await target.cdp.send('Input.insertText', { text: action.text })
        return undefined
      case 'copy': {
        const text = await this.evaluateInIsolatedWorld<string>(
          target, assertHumanFence,
          'window.getSelection()?.toString() ?? ""',
        )
        return { text: typeof text === 'string' ? text : '' }
      }
      case 'navigate': {
        const parsed = assertAllowedWorkerUrl(action.url, this.controller.getSecurityPolicy())
        assertHumanFence()
        const result = await target.cdp.send('Page.navigate', { url: parsed.toString() }) as { errorText?: string } | undefined
        if (result?.errorText) {
          throw new DesktopDaemonError('navigation_failed', 422, sanitizeDesktopErrorMessage(result.errorText, 'Navigation failed'))
        }
        return undefined
      }
      case 'back': {
        assertHumanFence()
        const history = await target.cdp.send('Page.getNavigationHistory')
        if (history.currentIndex > 0) {
          const prev = history.entries[history.currentIndex - 1]
          if (prev) {
            assertAllowedWorkerUrl(prev.url, this.controller.getSecurityPolicy())
            assertHumanFence()
            await target.cdp.send('Page.navigateToHistoryEntry', { entryId: prev.id })
          }
        }
        return undefined
      }
      case 'reload':
        assertHumanFence()
        await target.cdp.send('Page.reload', { ignoreCache: Boolean(action.ignoreCache) })
        return undefined
      case 'select_inspect':
        return this.evaluateInIsolatedWorld<{
          found: boolean
          multiple: boolean
          options: Array<{ value: string; label: string; selected: boolean; disabled: boolean }>
        }>(
          target, assertHumanFence,
          `(() => {
            const el = document.elementFromPoint(${action.x}, ${action.y});
            const select = el && typeof el.closest === 'function' ? el.closest('select') : null;
            if (!(select instanceof HTMLSelectElement)) return { found: false, multiple: false, options: [] };
            return {
              found: true,
              multiple: Boolean(select.multiple),
              options: Array.from(select.options).map((opt) => ({
                value: opt.value,
                label: opt.label || opt.textContent || '',
                selected: opt.selected,
                disabled: opt.disabled,
              })),
            };
          })()`,
        )
      case 'select_set':
        return this.evaluateInIsolatedWorld<{ updated: boolean }>(
          target, assertHumanFence,
          `((values) => {
            const el = document.elementFromPoint(${action.x}, ${action.y});
            const select = el && typeof el.closest === 'function' ? el.closest('select') : null;
            if (!(select instanceof HTMLSelectElement)) return { updated: false };
            const wanted = new Set(values);
            let assigned = false;
            for (const opt of Array.from(select.options)) {
              if (opt.disabled) continue;
              if (select.multiple) {
                opt.selected = wanted.has(opt.value);
              } else if (!assigned && wanted.has(opt.value)) {
                opt.selected = true;
                assigned = true;
              } else {
                opt.selected = false;
              }
            }
            select.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            select.dispatchEvent(new Event('change', { bubbles: true }));
            return { updated: true };
          })(${JSON.stringify(action.values)})`,
        )
    }
  }

  close(): void {
    this.controller.events.off('event', this.onControllerEvent)
    this.closeAllStreams('daemon_closed', 'Desktop daemon closed')
  }
}
