import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isLayoutInducedDetachment,
  isNearBottom,
  maxScrollTop,
  NEAR_BOTTOM_THRESHOLD,
} from '../src/framework/components/use-thread-scroll.ts'
import type { ThreadScrollPosition } from '../src/framework/components/use-thread-scroll.ts'

afterEach(() => {
  vi.doUnmock('react')
  vi.resetModules()
  vi.unstubAllGlobals()
})

describe('thread scroll layout-detachment guards', () => {
  it('treats viewport shrink (e.g. iOS keyboard) and content growth without upward scroll as layout-induced', () => {
    const atBottom = { scrollTop: 1300, scrollHeight: 2000, clientHeight: 700 }
    expect(isNearBottom(atBottom)).toBe(true)

    // Viewport shrinks (keyboard opens) while scrollTop stays unchanged
    const keyboardOpen = { scrollTop: 1300, scrollHeight: 2000, clientHeight: 360 }
    expect(isNearBottom(keyboardOpen)).toBe(false)
    expect(isLayoutInducedDetachment(atBottom, keyboardOpen)).toBe(true)

    // Content grows (streaming preview / anchor card / typing bubble) before ResizeObserver
    const contentGrew = { scrollTop: 1300, scrollHeight: 2240, clientHeight: 700 }
    expect(isNearBottom(contentGrew)).toBe(false)
    expect(isLayoutInducedDetachment(atBottom, contentGrew)).toBe(true)

    // iOS 26 WKWebView layout-coupled scrollTop jumps (-270px from bottom) on keyboard show/hide and streaming growth
    const iosKbShow = { scrollTop: 27527, scrollHeight: 28419, clientHeight: 622 }
    expect(isLayoutInducedDetachment({ scrollTop: 27722, scrollHeight: 28419, clientHeight: 697 }, iosKbShow, false)).toBe(true)

    const iosKbHide = { scrollTop: 27601, scrollHeight: 28568, clientHeight: 697 }
    expect(isLayoutInducedDetachment({ scrollTop: 28222, scrollHeight: 28568, clientHeight: 346 }, iosKbHide, false)).toBe(true)

    const iosStreamGrow = { scrollTop: 27652, scrollHeight: 28619, clientHeight: 697 }
    expect(isLayoutInducedDetachment({ scrollTop: 27876, scrollHeight: 28573, clientHeight: 697 }, iosStreamGrow, false)).toBe(true)
  })

  it('respects genuine user upward scroll even when content grows simultaneously', () => {
    const atBottom = { scrollTop: 1300, scrollHeight: 2000, clientHeight: 700 }
    const scrolledUp = { scrollTop: 1100, scrollHeight: 2000, clientHeight: 700 }
    expect(isLayoutInducedDetachment(atBottom, scrolledUp)).toBe(false)

    const scrolledUpWhileGrowing = { scrollTop: 1180, scrollHeight: 2150, clientHeight: 700 }
    expect(isLayoutInducedDetachment(atBottom, scrolledUpWhileGrowing, true)).toBe(false)

    expect(isLayoutInducedDetachment({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 }, scrolledUp)).toBe(false)
    expect(isNearBottom({ scrollTop: 2000 - 700 - (NEAR_BOTTOM_THRESHOLD - 1), scrollHeight: 2000, clientHeight: 700 })).toBe(true)
    expect(isNearBottom({ scrollTop: 2000 - 700 - NEAR_BOTTOM_THRESHOLD, scrollHeight: 2000, clientHeight: 700 })).toBe(false)
    expect(maxScrollTop({ scrollHeight: 2000, clientHeight: 700 } as HTMLElement)).toBe(1300)
    expect(maxScrollTop({ scrollHeight: 400, clientHeight: 700 } as HTMLElement)).toBe(0)
  })
})

type HookProps = {
  first: number
  last: number
  pending?: number
  route?: number
  viewingHistory?: boolean
  welcome?: boolean
  covered?: boolean
  sendRevision?: number
  anchorSteps?: boolean
  tailSignature?: string
  position?: { current: ThreadScrollPosition }
}

async function mountScrollHarness(initial: HookProps) {
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState })
  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', new EventTarget())
  const rafQueue: Array<() => void> = []
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
    rafQueue.push(cb)
    return rafQueue.length
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    rafQueue[id - 1] = () => undefined
  })
  const resizeCallbacks: Array<() => void> = []
  class FakeResizeObserver {
    private readonly cb: () => void
    constructor(cb: () => void) {
      this.cb = cb
      resizeCallbacks.push(cb)
    }
    observe() {}
    disconnect() {
      const idx = resizeCallbacks.indexOf(this.cb)
      if (idx >= 0) resizeCallbacks.splice(idx, 1)
    }
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)

  // Minimal synchronous hook runtime
  const refs: Array<{ current: unknown }> = []
  const states: Array<{ value: unknown; set: (next: unknown) => void }> = []
  const memos: Array<{ value: unknown; deps: unknown[] }> = []
  const effects: Array<{ deps?: unknown[]; cleanup?: () => void; fn: () => void | (() => void); layout: boolean }> = []
  let refIdx = 0
  let stateIdx = 0
  let memoIdx = 0
  let effectIdx = 0
  let pendingEffects: Array<() => void> = []

  vi.doMock('react', () => ({
    useRef: (init: unknown) => {
      if (refs.length <= refIdx) refs.push({ current: init })
      return refs[refIdx++]!
    },
    useState: (init: unknown) => {
      if (states.length <= stateIdx) {
        const idx = stateIdx
        const entry = {
          value: typeof init === 'function' ? (init as () => unknown)() : init,
          set(next: unknown) {
            entry.value = typeof next === 'function' ? (next as (prev: unknown) => unknown)(entry.value) : next
            states[idx] = entry
          },
        }
        states.push(entry)
      }
      const current = states[stateIdx++]!
      return [current.value, current.set]
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps: unknown[]) => {
      const idx = memoIdx++
      const prev = memos[idx]
      if (!prev || prev.deps.length !== deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))) {
        memos[idx] = { value: fn, deps }
      }
      return memos[idx]!.value as T
    },
    useLayoutEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      const idx = effectIdx++
      const prev = effects[idx]
      if (!prev || !deps || !prev.deps || deps.some((d, i) => !Object.is(d, prev.deps![i]))) {
        effects[idx] = { deps, cleanup: prev?.cleanup, fn, layout: true }
        pendingEffects.push(() => {
          effects[idx]!.cleanup?.()
          effects[idx]!.cleanup = effects[idx]!.fn() || undefined
        })
      }
    },
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      const idx = effectIdx++
      const prev = effects[idx]
      if (!prev || !deps || !prev.deps || deps.some((d, i) => !Object.is(d, prev.deps![i]))) {
        effects[idx] = { deps, cleanup: prev?.cleanup, fn, layout: false }
        pendingEffects.push(() => {
          effects[idx]!.cleanup?.()
          effects[idx]!.cleanup = effects[idx]!.fn() || undefined
        })
      }
    },
  }))

  const { useThreadScroll } = await import('../src/framework/components/use-thread-scroll.ts')
  const { setNativeAppState, wakeNativeConnection } = await import('../src/framework/native/app-lifecycle.ts')

  let scrollTopValue = 0
  let lastAssignedScrollTop = 0
  const hostTarget = new EventTarget()
  const fakeHost = {
    scrollHeight: 2000,
    clientHeight: 700,
    get scrollTop() { return scrollTopValue },
    set scrollTop(value: number) {
      lastAssignedScrollTop = value
      const max = Math.max(0, this.scrollHeight - this.clientHeight)
      scrollTopValue = Math.max(0, Math.min(value, max))
    },
    get lastAssignedScrollTop() { return lastAssignedScrollTop },
    addEventListener: hostTarget.addEventListener.bind(hostTarget),
    removeEventListener: hostTarget.removeEventListener.bind(hostTarget),
    dispatchEvent: hostTarget.dispatchEvent.bind(hostTarget),
    getBoundingClientRect: () => ({ top: 0, bottom: 700 }),
    querySelector: (_selector: string): Partial<HTMLElement> | null => null,
    querySelectorAll: () => [],
  }
  const fakeContent = {}

  let latest: ReturnType<typeof useThreadScroll>
  function render(props: HookProps) {
    refIdx = 0
    stateIdx = 0
    memoIdx = 0
    effectIdx = 0
    pendingEffects = []
    latest = useThreadScroll(
      props.first,
      props.last,
      props.pending ?? 0,
      props.route ?? 0,
      props.viewingHistory ?? false,
      props.welcome ?? false,
      undefined,
      props.position,
      undefined,
      props.covered ?? false,
      props.sendRevision ?? 0,
      props.tailSignature ?? '',
      props.anchorSteps,
    )
    ;(latest.host as { current: unknown }).current = fakeHost
    ;(latest.content as { current: unknown }).current = fakeContent
    for (const run of pendingEffects) run()
    return latest
  }

  render(initial)

  return {
    host: fakeHost,
    doc,
    render,
    get current() { return latest },
    flushRaf() {
      const items = rafQueue.splice(0)
      for (const cb of items) cb()
    },
    triggerResize() {
      for (const cb of [...resizeCallbacks]) cb()
    },
    setNativeAppState,
    wakeNativeConnection,
    unmount() {
      for (const effect of effects) effect.cleanup?.()
    },
  }
}

describe('useThreadScroll resilience', () => {
  it('stays pinned to bottom when viewport shrinks or content grows before ResizeObserver', async () => {
    const position = { current: { atBottom: true } as ThreadScrollPosition }
    const h = await mountScrollHarness({ first: 1, last: 20, position })
    expect(h.host.scrollTop).toBe(1300)
    expect(position.current.atBottom).toBe(true)

    // Keyboard opens: clientHeight shrinks from 700 to 360 and onScroll fires before ResizeObserver
    h.host.clientHeight = 360
    h.current.onScroll()
    expect(h.host.scrollTop).toBe(1640)
    expect(position.current.atBottom).toBe(true)

    // Content expands (e.g. reply preview / anchor card) and a sibling prop triggers useLayoutEffect before ResizeObserver
    h.render({ first: 1, last: 20, pending: 1, position })
    h.host.scrollHeight = 2300
    h.render({ first: 1, last: 20, pending: 0, position })
    expect(h.host.scrollTop).toBe(1940)
    expect(position.current.atBottom).toBe(true)

    // Content expands again and ResizeObserver fires
    h.host.scrollHeight = 2450
    h.triggerResize()
    expect(h.host.scrollTop).toBe(2090)
    expect(position.current.atBottom).toBe(true)

    // New message arrives — still auto-scrolls to latest
    h.host.scrollHeight = 2600
    h.render({ first: 1, last: 21, position })
    expect(h.host.scrollTop).toBe(2240)
    h.unmount()
  })

  it('ignores layout turbulence while covered by another page and re-pins to bottom upon return', async () => {
    const position = { current: { atBottom: true } as ThreadScrollPosition }
    const h = await mountScrollHarness({ first: 1, last: 20, position, covered: false })
    expect(h.host.scrollTop).toBe(1300)

    // Open another page (Settings / Apps / Sub-thread on mobile)
    h.render({ first: 1, last: 20, position, covered: true })
    // Keyboard opens inside the other page and a new message arrives in background
    h.host.clientHeight = 360
    h.host.scrollTop = 900
    h.current.onScroll()
    expect(position.current.atBottom).toBe(true)

    h.host.clientHeight = 700
    h.host.scrollHeight = 2800
    h.render({ first: 1, last: 21, position, covered: true })

    // Return to conversation -> lands cleanly on latest messages
    h.render({ first: 1, last: 21, position, covered: false })
    expect(h.host.scrollTop).toBe(2100)
    h.host.scrollHeight = 2900
    h.flushRaf()
    expect(h.host.scrollTop).toBe(2200)
    expect(position.current.atBottom).toBe(true)
    h.unmount()
  })

  it('restores saved scroll position when returning from a hidden tab while scrolled up', async () => {
    const position = { current: { atBottom: true } as ThreadScrollPosition }
    const h = await mountScrollHarness({ first: 1, last: 20, position, covered: false })
    expect(h.host.scrollTop).toBe(1300)

    // User scrolls up to read earlier messages
    h.host.scrollTop = 420
    h.current.onScroll()
    expect(position.current.atBottom).toBe(false)
    expect(position.current.top).toBe(420)

    // Switch to sibling hidden tab (display: none resets scrollTop to 0 and sets covered=true)
    h.render({ first: 1, last: 20, position, covered: true })
    h.host.scrollTop = 0

    // Switch back to chat tab -> restores saved scrollTop instead of jumping to top
    h.render({ first: 1, last: 20, position, covered: false })
    expect(h.host.scrollTop).toBe(420)
    expect(position.current.atBottom).toBe(false)
    h.unmount()
  })

  it('re-pins to bottom when returning from another tab or native app, and scrolls to bottom on send', async () => {
    const position = { current: { atBottom: true } as ThreadScrollPosition }
    const h = await mountScrollHarness({ first: 1, last: 20, position })
    expect(h.host.scrollTop).toBe(1300)

    // Simulate returning from Safari/another app with shifted scrollTop / newly grown height
    h.host.scrollHeight = 2500
    h.host.scrollTop = 1000
    h.doc.visibilityState = 'visible'
    h.doc.dispatchEvent(new Event('visibilitychange'))
    expect(h.host.scrollTop).toBe(1800)

    // User genuinely scrolls up to read history -> does NOT get pulled back
    h.host.scrollTop = 400
    h.current.onScroll()
    expect(position.current.atBottom).toBe(false)
    h.doc.dispatchEvent(new Event('visibilitychange'))
    expect(h.host.scrollTop).toBe(400)

    // User sends a new message -> always scrolls back to bottom
    h.host.scrollHeight = 2600
    h.render({ first: 1, last: 21, position, sendRevision: 1 })
    expect(h.host.scrollTop).toBe(1900)
    expect(h.host.lastAssignedScrollTop).toBe(1900)
    expect(position.current.atBottom).toBe(true)
    h.unmount()
  })

  it('recovers from iOS WKWebView -270px layout-coupled jumps on keyboard toggle and streaming, while respecting real touch drags', async () => {
    const position = { current: { atBottom: true } as ThreadScrollPosition }
    const h = await mountScrollHarness({ first: 46, last: 95, position })
    h.host.scrollHeight = 28419
    h.host.clientHeight = 697
    h.triggerResize()
    expect(h.host.scrollTop).toBe(27722)
    expect(h.host.lastAssignedScrollTop).toBe(27722)

    // 1. Keyboard show: clientHeight shrinks 697 -> 622 and WKWebView drops scrollTop to max - 270 before ResizeObserver
    h.host.clientHeight = 622
    h.host.scrollTop = 27527
    h.current.onScroll()
    expect(h.host.scrollTop).toBe(27797)
    expect(position.current.atBottom).toBe(true)

    // 2. Keyboard hide after a plain tap (no vertical drag): clientHeight grows 346 -> 697 and WKWebView drops scrollTop to max - 270
    h.host.clientHeight = 346
    h.triggerResize()
    expect(h.host.scrollTop).toBe(28073)
    const tapStart = Object.assign(new Event('touchstart'), { touches: [{ clientY: 200 }] })
    const tapEnd = new Event('touchend')
    h.host.dispatchEvent(tapStart)
    h.host.dispatchEvent(tapEnd)
    h.host.clientHeight = 697
    h.host.scrollTop = 27452
    h.current.onScroll()
    expect(h.host.scrollTop).toBe(27722)
    expect(position.current.atBottom).toBe(true)

    // 3. Streaming reply grows scrollHeight and WKWebView drops scrollTop to max - 270 before ResizeObserver
    h.host.scrollHeight = 28619
    h.host.scrollTop = 27652
    h.current.onScroll()
    expect(h.host.scrollTop).toBe(27922)
    expect(position.current.atBottom).toBe(true)

    // 4. tailSignature updates (typing bubble / streaming preview) pin synchronously in useLayoutEffect
    h.host.scrollHeight = 28750
    h.render({ first: 46, last: 95, position, tailSignature: '0|0|turn-1:120' })
    expect(h.host.scrollTop).toBe(28053)
    expect(position.current.atBottom).toBe(true)

    // 5. Real user touch drag upward while content is growing -> respected, NOT pulled back to bottom
    const dragStart = Object.assign(new Event('touchstart'), { touches: [{ clientY: 300 }] })
    const dragMove = Object.assign(new Event('touchmove'), { touches: [{ clientY: 340 }] })
    h.host.dispatchEvent(dragStart)
    h.host.dispatchEvent(dragMove)
    h.host.scrollHeight = 28820
    h.host.scrollTop = 27200
    h.current.onScroll()
    expect(h.host.scrollTop).toBe(27200)
    expect(position.current.atBottom).toBe(false)
    h.host.dispatchEvent(new Event('touchend'))
    h.unmount()
  })
})

it('preserves signed offset on mid-turn settlement', async () => {
  const props = { first: 1, last: 4, anchorSteps: true, position: { current: { atBottom: true } as ThreadScrollPosition } }
  const h = await mountScrollHarness(props)
  vi.stubGlobal('CSS', { escape: (text: string) => text })
  let live = true
  const marker = {
    dataset: { liveTurn: 'work' },
    getBoundingClientRect: () => ({ top: (live ? 740 : 690) - h.host.scrollTop } as DOMRect),
  }
  h.host.querySelector = selector => {
    if (live && selector === '[data-live-turn]') return marker
    if (!live && selector === '[data-sealed-turn="work"]') return marker
    return null
  }
  h.host.scrollTop = 850
  h.current.onScroll()
  expect(props.position.current.atBottom).toBe(false)
  live = false
  h.host.scrollHeight = 1500
  h.render({ ...props, last: 5 })
  expect(h.host.scrollTop).toBe(800)
  h.unmount()
})

it('keeps bottom-pinned settlement pinned to the bottom', async () => {
  const bottomPos = { current: { atBottom: true } as ThreadScrollPosition }
  const hb = await mountScrollHarness({ first: 1, last: 4, anchorSteps: true, position: bottomPos })
  hb.host.scrollHeight = 1400
  hb.host.clientHeight = 700
  hb.host.scrollTop = 700
  hb.current.onScroll()
  expect(bottomPos.current.atBottom).toBe(true)
  hb.host.scrollHeight = 1650
  hb.render({ first: 1, last: 5, anchorSteps: true, position: bottomPos })
  expect(hb.host.scrollTop).toBe(950)
  expect(bottomPos.current.atBottom).toBe(true)
  hb.unmount()
})

it('anchors live-to-notice and deduplicated zero-step turns via [data-sealed-turn][data-request-id]', async () => {
  vi.stubGlobal('CSS', { escape: (text: string) => text })
  const noticePos = { current: { atBottom: true } as ThreadScrollPosition }
  const hn = await mountScrollHarness({ first: 1, last: 4, anchorSteps: true, position: noticePos })
  let noticeLive = true
  const noticeLiveMarker = {
    dataset: { liveTurn: 'work-live', requestId: 'req-1' },
    getBoundingClientRect: () => ({ top: 600 - hn.host.scrollTop } as DOMRect),
  }
  const noticeFinalMarker = {
    dataset: { sealedTurn: 'work-final', requestId: 'req-1' },
    getBoundingClientRect: () => ({ top: 640 - hn.host.scrollTop } as DOMRect),
  }
  hn.host.querySelector = selector => {
    if (noticeLive && selector === '[data-live-turn]') return noticeLiveMarker
    if (!noticeLive && selector === '[data-sealed-turn][data-request-id="req-1"]') return noticeFinalMarker
    return null
  }
  hn.host.scrollTop = 680
  hn.current.onScroll()
  expect(noticePos.current.atBottom).toBe(false)
  noticeLive = false
  hn.host.scrollHeight = 1600
  hn.render({ first: 1, last: 5, anchorSteps: true, position: noticePos })
  expect(hn.host.scrollTop).toBe(720)
  hn.unmount()
})
