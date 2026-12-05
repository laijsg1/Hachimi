import { afterEach, describe, expect, it, vi } from 'vitest'

type MockViewport = EventTarget & {
  height: number
  offsetTop: number
  scale: number
}

function setupWindow(options: {
  innerHeight?: number
  visualViewport?: { height: number; offsetTop: number; scale: number } | null
} = {}) {
  const win = Object.assign(new EventTarget(), {
    innerHeight: options.innerHeight ?? 844,
    visualViewport: options.visualViewport === null
      ? undefined
      : Object.assign(new EventTarget(), {
          height: options.visualViewport?.height ?? 844,
          offsetTop: options.visualViewport?.offsetTop ?? 0,
          scale: options.visualViewport?.scale ?? 1,
        }) as MockViewport,
    matchMedia: (query: string) => Object.assign(new EventTarget(), {
      media: query,
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
  })
  vi.stubGlobal('window', win)
  return win
}

afterEach(async () => {
  const { setNativeKeyboardHeight } = await import('../src/framework/components/viewport.ts')
  setNativeKeyboardHeight(0)
  vi.doUnmock('react')
  vi.resetModules()
  vi.unstubAllGlobals()
})

describe('viewport rect computation and snapshot stability', () => {
  it('returns the exact same object reference when viewport values are unchanged', async () => {
    setupWindow({ innerHeight: 844, visualViewport: { height: 844, offsetTop: 0, scale: 1 } })
    const { getViewportRect } = await import('../src/framework/components/viewport.ts')

    const first = getViewportRect()
    const second = getViewportRect()
    expect(first).toBe(second)
    expect(first).toEqual({
      top: 0,
      height: '844px',
      bottomInset: 0,
      keyboardOpen: false,
    })
  })

  it('tracks Capacitor setNativeKeyboardHeight and resets cleanly', async () => {
    setupWindow({ innerHeight: 844, visualViewport: { height: 844, offsetTop: 0, scale: 1 } })
    const { getViewportRect, setNativeKeyboardHeight, subscribeViewport } = await import('../src/framework/components/viewport.ts')
    const listener = vi.fn()
    const unsubscribe = subscribeViewport(listener)

    setNativeKeyboardHeight(312)
    expect(listener).toHaveBeenCalledTimes(1)
    const open = getViewportRect()
    expect(open).toEqual({
      top: 0,
      height: '532px',
      bottomInset: 312,
      keyboardOpen: true,
    })
    expect(getViewportRect()).toBe(open)

    setNativeKeyboardHeight(0)
    expect(listener).toHaveBeenCalledTimes(2)
    expect(getViewportRect()).toEqual({
      top: 0,
      height: '844px',
      bottomInset: 0,
      keyboardOpen: false,
    })
    unsubscribe()
  })

  it('handles visualViewport shrink, positive offsetTop, and resize/scroll events', async () => {
    const win = setupWindow({ innerHeight: 844, visualViewport: { height: 844, offsetTop: 0, scale: 1 } })
    const { getViewportRect, subscribeViewport } = await import('../src/framework/components/viewport.ts')
    const listener = vi.fn()
    const unsubscribe = subscribeViewport(listener)

    win.visualViewport!.height = 500
    win.visualViewport!.offsetTop = 24
    win.visualViewport!.dispatchEvent(new Event('resize'))
    expect(listener).toHaveBeenCalledTimes(1)
    expect(getViewportRect()).toEqual({
      top: 24,
      height: '500px',
      bottomInset: 320,
      keyboardOpen: true,
    })

    win.visualViewport!.offsetTop = 44
    win.visualViewport!.dispatchEvent(new Event('scroll'))
    expect(listener).toHaveBeenCalledTimes(2)
    expect(getViewportRect()).toEqual({
      top: 44,
      height: '500px',
      bottomInset: 300,
      keyboardOpen: true,
    })

    win.visualViewport!.offsetTop = 300
    win.visualViewport!.height = 500
    win.visualViewport!.dispatchEvent(new Event('scroll'))
    expect(getViewportRect()).toEqual({
      top: 300,
      height: '500px',
      bottomInset: 44,
      keyboardOpen: true,
    })

    win.visualViewport!.height = 724
    win.visualViewport!.offsetTop = 0
    win.dispatchEvent(new Event('resize'))
    expect(listener).toHaveBeenCalledTimes(4)
    expect(getViewportRect()).toEqual({
      top: 0,
      height: '724px',
      bottomInset: 120,
      keyboardOpen: false,
    })

    unsubscribe()
    win.visualViewport!.dispatchEvent(new Event('resize'))
    expect(listener).toHaveBeenCalledTimes(4)
  })

  it('preserves native zoom passthrough when scale > 1.01 and keyboardHeight === 0', async () => {
    setupWindow({ innerHeight: 844, visualViewport: { height: 420, offsetTop: 60, scale: 1.5 } })
    const { getViewportRect } = await import('../src/framework/components/viewport.ts')

    const rect = getViewportRect()
    expect(rect).toEqual({
      top: 0,
      height: undefined,
      bottomInset: 0,
      keyboardOpen: false,
    })
    expect(getViewportRect()).toBe(rect)
  })

  it('falls back to layoutH - keyboardHeight when scale > 1.01 and keyboardHeight > 0', async () => {
    setupWindow({ innerHeight: 844, visualViewport: { height: 420, offsetTop: 60, scale: 1.5 } })
    const { getViewportRect, setNativeKeyboardHeight } = await import('../src/framework/components/viewport.ts')

    setNativeKeyboardHeight(310.4)
    expect(getViewportRect()).toEqual({
      top: 0,
      height: '534px',
      bottomInset: 310,
      keyboardOpen: true,
    })
  })

  it('exposes viewport rect fields and media flags via useAppViewport', async () => {
    setupWindow({ innerHeight: 800, visualViewport: { height: 520, offsetTop: 16, scale: 1 } })
    vi.doMock('react', () => ({
      useSyncExternalStore: <T>(_subscribe: (cb: () => void) => () => void, getSnapshot: () => T) => getSnapshot(),
    }))
    const { useAppViewport } = await import('../src/framework/components/viewport.ts')

    expect(useAppViewport()).toEqual({
      top: 16,
      height: '520px',
      bottomInset: 264,
      keyboardOpen: true,
      desktop: false,
      narrowDesktop: false,
      finePointer: false,
    })
  })

  it('ref-counts native keyboard accessory bar visibility and syncs late handler registration', async () => {
    const { acquireKeyboardAccessoryBar, registerNativeAccessoryBarHandler } = await import('../src/framework/components/viewport.ts')
    const calls: boolean[] = []

    const releaseEarly = acquireKeyboardAccessoryBar()
    registerNativeAccessoryBarHandler((visible) => { calls.push(visible) })
    expect(calls).toEqual([true])

    const releaseSecond = acquireKeyboardAccessoryBar()
    expect(calls).toEqual([true])

    releaseEarly()
    releaseEarly()
    expect(calls).toEqual([true])

    releaseSecond()
    expect(calls).toEqual([true, false])

    const releaseThird = acquireKeyboardAccessoryBar()
    expect(calls).toEqual([true, false, true])
    releaseThird()
    expect(calls).toEqual([true, false, true, false])

    registerNativeAccessoryBarHandler(undefined)
  })
})
