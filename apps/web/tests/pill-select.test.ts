// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PillSelect } from '../src/framework/components/PillSelect.tsx'

type MockRect = { left: number; right: number; top?: number; bottom?: number; width?: number; height?: number }

function toDomRect(rect: MockRect): DOMRect {
  const width = rect.width ?? (rect.right - rect.left)
  const top = rect.top ?? 0
  const bottom = rect.bottom ?? 100
  const height = rect.height ?? (bottom - top)
  return {
    x: rect.left,
    y: top,
    left: rect.left,
    right: rect.right,
    top,
    bottom,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = []
  readonly observed = new Set<Element>()
  disconnected = false
  private readonly callback: ResizeObserverCallback

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    FakeResizeObserver.instances.push(this)
  }

  observe(target: Element) {
    this.observed.add(target)
  }

  unobserve(target: Element) {
    this.observed.delete(target)
  }

  disconnect() {
    this.disconnected = true
    this.observed.clear()
  }

  trigger() {
    if (this.disconnected) return
    this.callback([], this as unknown as ResizeObserver)
  }
}

afterEach(() => {
  FakeResizeObserver.instances = []
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('PillSelect', () => {
  it('clamps relative to [data-popover-boundary] so horizontal pane entry animations never push the menu off-screen', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true })

    const host = document.body.appendChild(document.createElement('div'))
    host.setAttribute('data-popover-boundary', '')
    const root = createRoot(host)
    const onChange = vi.fn()
    const options = [
      { value: 'auto', name: 'Auto' },
      { value: 'neon', name: 'Gemini 4 Neon' },
      { value: 'carbon', name: 'Gemini 4 Carbon' },
    ]

    // Simulate frame 0 of mobile task-pane-enter (translateX(100%) = +390px)
    let boundaryRect: MockRect = { left: 390, right: 780, width: 390 }
    let menuRect: MockRect = { left: 408, right: 552.66, width: 144.66 }
    vi.spyOn(host, 'getBoundingClientRect').mockImplementation(() => toDomRect(boundaryRect))

    try {
      await act(async () => {
        root.render(createElement(PillSelect, {
          label: 'Model',
          value: 'neon',
          options,
          disabled: false,
          onChange,
        }))
      })
      const menu = host.querySelector<HTMLUListElement>('[role="listbox"]')!
      vi.spyOn(menu, 'getBoundingClientRect').mockImplementation(() => toDomRect(menuRect))

      await act(async () => {
        host.querySelector<HTMLButtonElement>('button[aria-label="Model"]')!.click()
      })
      expect(menu.style.getPropertyValue('--picker-shift')).toBe('0px')

      // Now simulate near right edge on settled 390px mobile viewport
      boundaryRect = { left: 0, right: 390, width: 390 }
      menuRect = { left: 260, right: 420, width: 160 }
      await act(async () => {
        FakeResizeObserver.instances.at(-1)!.trigger()
      })
      expect(menu.style.getPropertyValue('--picker-shift')).toBe('-38px')

      // Passive boundary widening without window resize resets shift to 0px
      boundaryRect = { left: 0, right: 700, width: 700 }
      await act(async () => {
        FakeResizeObserver.instances.at(-1)!.trigger()
      })
      expect(menu.style.getPropertyValue('--picker-shift')).toBe('0px')
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
    }
  })

  it('recomputes shift on window resize and cleans up observers, listeners, and inline shift on close and unmount', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true })

    const vvListeners = new Map<string, Set<EventListener>>()
    const visualViewport = {
      addEventListener: vi.fn((type: string, cb: EventListener, opts?: AddEventListenerOptions) => {
        if (!vvListeners.has(type)) vvListeners.set(type, new Set())
        vvListeners.get(type)!.add(cb)
        opts?.signal?.addEventListener('abort', () => vvListeners.get(type)?.delete(cb))
      }),
      removeEventListener: vi.fn((type: string, cb: EventListener) => {
        vvListeners.get(type)?.delete(cb)
      }),
    }
    vi.stubGlobal('visualViewport', visualViewport)

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const options = [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }]

    try {
      await act(async () => {
        root.render(createElement(PillSelect, {
          label: 'Thinking',
          value: 'low',
          options,
          disabled: false,
          onChange: vi.fn(),
        }))
      })
      const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Thinking"]')!
      const menu = host.querySelector<HTMLUListElement>('[role="listbox"]')!
      const rectSpy = vi.spyOn(menu, 'getBoundingClientRect').mockImplementation(() => toDomRect({ left: 260, right: 420, width: 160 }))

      await act(async () => { trigger.click() })
      expect(menu.style.getPropertyValue('--picker-shift')).toBe('-38px')
      const observer1 = FakeResizeObserver.instances.at(-1)!
      expect(observer1.disconnected).toBe(false)
      expect(vvListeners.get('resize')?.size).toBe(1)

      // Widen window -> shift clears to 0px on window resize
      Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true })
      await act(async () => { window.dispatchEvent(new Event('resize')) })
      expect(menu.style.getPropertyValue('--picker-shift')).toBe('0px')

      // Close -> inline shift removed, observer disconnected, visualViewport listener removed
      await act(async () => { trigger.click() })
      expect(menu.style.getPropertyValue('--picker-shift')).toBe('')
      expect(observer1.disconnected).toBe(true)
      expect(vvListeners.get('resize')?.size ?? 0).toBe(0)

      rectSpy.mockClear()
      window.dispatchEvent(new Event('resize'))
      expect(rectSpy).not.toHaveBeenCalled()

      // Reopen and unmount directly -> observer & listeners still cleaned up
      await act(async () => { trigger.click() })
      const observer2 = FakeResizeObserver.instances.at(-1)!
      expect(observer2.disconnected).toBe(false)
      await act(async () => { root.unmount() })
      expect(observer2.disconnected).toBe(true)
      expect(vvListeners.get('resize')?.size ?? 0).toBe(0)
    } finally {
      host.remove()
    }
  })

  it('preserves arrow-key focus across unrelated rerenders and resizes, and recovers safely when remote updates remove the focused option', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)

    const vvCallbacks: (() => void)[] = []
    vi.stubGlobal('visualViewport', {
      addEventListener: (_type: string, cb: () => void, opts?: AddEventListenerOptions) => {
        vvCallbacks.push(cb)
        opts?.signal?.addEventListener('abort', () => {
          const idx = vvCallbacks.indexOf(cb)
          if (idx >= 0) vvCallbacks.splice(idx, 1)
        })
      },
      removeEventListener: vi.fn(),
    })

    const externalButton = document.body.appendChild(document.createElement('button'))
    externalButton.textContent = 'External'
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const onChange = vi.fn()

    const renderSelect = (options: readonly { value: string; name: string }[], value = 'low') => act(async () => {
      root.render(createElement(PillSelect, {
        label: 'Thinking',
        value,
        options,
        disabled: false,
        onChange,
      }))
    })

    try {
      await renderSelect([
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'xhigh', name: 'Extra High' },
      ], 'low')

      const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Thinking"]')!
      const picker = host.querySelector<HTMLDivElement>('.config-picker')!

      await act(async () => { trigger.click() })
      expect(document.activeElement?.textContent).toBe('Low')

      // Navigate with ArrowDown twice -> focus lands on 'Extra High'
      await act(async () => {
        document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      })
      await act(async () => {
        document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      })
      expect(document.activeElement?.textContent).toBe('Extra High')

      // Unrelated parent re-render with a NEW equivalent options array + window/visualViewport resize -> focus stays on 'Extra High'
      await renderSelect([
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'xhigh', name: 'Extra High' },
      ], 'low')
      await act(async () => {
        window.dispatchEvent(new Event('resize'))
        vvCallbacks.forEach((cb) => cb())
      })
      expect(trigger.getAttribute('aria-expanded')).toBe('true')
      expect(document.activeElement?.textContent).toBe('Extra High')

      // Remote device switches model, removing 'xhigh' -> focus recovers cleanly to valid option with 0 onChange calls
      await renderSelect([
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
      ], 'medium')
      expect(trigger.getAttribute('aria-expanded')).toBe('true')
      expect(document.activeElement?.textContent).toBe('Medium')
      expect(onChange).not.toHaveBeenCalled()

      // Remote update removes ALL options -> closes cleanly without firing onChange
      await renderSelect([], 'medium')
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
      expect(onChange).not.toHaveBeenCalled()

      // Reopen, then intentionally focus an external button -> never reclaims focus
      await renderSelect([
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
      ], 'low')
      await act(async () => { trigger.click() })
      expect(trigger.getAttribute('aria-expanded')).toBe('true')
      await act(async () => {
        externalButton.focus()
        picker.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: externalButton }))
      })
      expect(document.activeElement).toBe(externalButton)
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
      expect(onChange).not.toHaveBeenCalled()
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      externalButton.remove()
    }
  })
})
