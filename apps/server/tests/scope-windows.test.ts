import { EventEmitter } from 'node:events'
import type { BrowserContext, CDPSession, Page } from 'playwright-core'
import { expect, it } from 'vitest'
import { ScopeWindows } from '../src/desktop-daemon/scope-windows.ts'
import type { X11WindowController } from '../src/desktop-daemon/x11-client.ts'

it('correlates new popup and main window XIDs, then removes Worker ownership on attachment to main', async () => {
  const titles = new Map<number, string>()
  function page(targetId: string, windowId: number, openerId?: string) {
    const meta = { windowId, title: targetId, emulated: false }
    const cdp = Object.assign(new EventEmitter(), { async send(method: string, options?: { enabled: boolean }) {
      if (method === 'Emulation.setFocusEmulationEnabled') meta.emulated = options!.enabled
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId, openerId } }
      if (method === 'Browser.getWindowForTarget') return { windowId: meta.windowId }
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: targetId } } }
      return {}
    } })
    const view = Object.assign(new EventEmitter(), { cdp, meta, isClosed: () => false, url: () => 'about:blank',
      async evaluate(_fn: unknown, arg: string | { title: string }) {
        const previous = meta.title
        meta.title = typeof arg === 'string' ? arg : arg.title
        titles.set(meta.windowId + 100, meta.title)
        return previous
      },
    })
    return view
  }
  const opener = page('opener', 1)
  const popup = page('popup', 2, 'opener')
  const human = page('human', 3)
  const pages = [opener, popup, human]
  class Harness extends ScopeWindows {
    constructor(x11: X11WindowController) {
      super({ x11 })
      this.cdpState = 'connected'
      this.context = { newCDPSession: async (p: typeof opener) => p.cdp } as unknown as BrowserContext
      this.browserCdp = { send: async (_: string, { targetId }: { targetId: string }) =>
        ({ windowId: pages.find(p => p.meta.title === targetId)!.meta.windowId }) } as unknown as CDPSession
      const main = this.ensureMainScope()
      this.scopes.set('worker', { ...main, kind: 'worker', scopeId: 'worker', ownerId: 'worker',
        windowIds: new Set([1]), targetIds: new Set(), xids: new Set() })
    }
    attach(p: typeof opener) { return this.attachExistingPage(p as unknown as Page) }
    open(p: typeof opener) { return this.handleNewPage(p as unknown as Page) }
  }
  const windows = new Harness({ available: true, getClientList: async () => [...titles.keys()],
    getWindowTitle: async id => titles.get(id) ?? '', getActiveWindow: async () => null,
    getSupportingWmCheck: async () => null, getTransientFor: async () => null, close() {} })
  await windows.attach(opener)
  await windows.open(popup)
  await windows.open(human)
  expect(windows.getScope('worker')?.xids).toEqual(new Set([101, 102]))
  expect(windows.getScope('main')?.xids).toEqual(new Set([103]))
  popup.meta.windowId = human.meta.windowId
  await windows.attach(popup)
  expect(windows.getTarget('popup')?.scopeId).toBe('main')
  expect(windows.getScope('worker')?.targetIds).toEqual(new Set(['opener']))
  expect(windows.getScope('worker')?.xids).toEqual(new Set([101]))
  expect(popup.meta.emulated).toBe(false)
})
