// @vitest-environment happy-dom
import { act, createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DotComposerInput } from '../src/framework/components/DotComposerInput.tsx'
import { LANGUAGE_STORAGE_KEY, syncI18nFromEnvironment } from '../src/framework/i18n/index.ts'

async function mountComposer() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const send = vi.fn(), stop = vi.fn()
  function Draft(props: Partial<Parameters<typeof DotComposerInput>[0]>) {
    const [value, onChange] = useState('/')
    return createElement(DotComposerInput, { value, onChange, onSend: send, onStop: stop,
      allowEmpty: false, uploading: false, disabled: false, threadCommands: true, ...props })
  }
  const render = (props: Partial<Parameters<typeof DotComposerInput>[0]> = {}) => act(() => root.render(createElement(Draft, props)))
  await render()
  const input = host.querySelector('textarea')!
  await act(() => input.focus())
  return { host, input, send, stop, render, option: () => host.querySelector<HTMLButtonElement>('.composer-command-menu button'),
    action: () => host.querySelector<HTMLButtonElement>('button.composer-send')!,
    key: (init: KeyboardEventInit) => act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...init })) }),
    close: async () => { await act(() => root.unmount()); host.remove() } }
}

beforeEach(() => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, 'zh-CN')
  syncI18nFromEnvironment()
})

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.removeItem(LANGUAGE_STORAGE_KEY)
  syncI18nFromEnvironment()
})

it('completes slash prefixes without submitting or taking focus during touch and IME input', async () => {
  const c = await mountComposer()
  try {
    expect(c.option()?.textContent).toContain('/compact')
    await act(() => { c.input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })) })
    await c.key({})
    await act(() => { c.input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })) })
    expect(c.input.value).toBe('/')
    for (const key of [{ shiftKey: true }, { isComposing: true }, { keyCode: 229 }]) {
      await c.key(key)
      expect(c.input.value).toBe('/')
    }
    const pointer = new PointerEvent('pointerdown', { pointerType: 'touch', bubbles: true, cancelable: true })
    await act(() => { c.option()!.dispatchEvent(pointer) })
    expect(pointer.defaultPrevented).toBe(true)
    await act(() => { c.option()!.click() })
    expect(document.activeElement).toBe(c.input)
    expect(c.input.value).toBe('/compact ')
    expect(c.option()).toBeNull()
    expect(c.send).not.toHaveBeenCalled()
    await act(() => c.action().click())
    expect(c.send.mock.calls).toEqual([['/compact']])
    await c.render({ value: '/comp', threadCommands: false })
    expect(c.option()).toBeNull()
    await c.render({})
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(c.input, '/comp')
      c.input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(c.option()?.disabled).toBe(false)
    await c.key({})
    expect(c.input.value).toBe('/compact ')
    expect(c.option()).toBeNull()
    expect(c.send).toHaveBeenCalledTimes(1)
  } finally { await c.close() }
})

it('disables busy commands and switches the only primary action for drafts, attachments and cancellation', async () => {
  const c = await mountComposer()
  try {
    const reason = '当前任务执行完成后可用'
    await c.render({ compactDisabledReason: reason })
    expect(c.option()?.disabled).toBe(true)
    expect(c.option()?.textContent).toContain(reason)
    await c.key({})
    expect(c.input.value).toBe('/')
    await c.render({ value: '/compact 保留附件', compactDisabledReason: reason })
    expect(c.action().disabled).toBe(true)
    await c.render({ value: '  ' })
    expect(c.action().getAttribute('aria-label')).toBe('停止')
    await act(() => c.action().click())
    expect(c.stop).toHaveBeenCalledOnce()
    await c.render({ value: '', stopping: true })
    expect(c.action().disabled).toBe(true)
    expect(c.action().getAttribute('aria-label')).toBe('停止中')
    for (const props of [{ value: '继续' }, { value: '', allowEmpty: true }, { value: '', uploading: true }]) {
      await c.render(props)
      expect(c.host.querySelectorAll('.composer-send')).toHaveLength(1)
      expect(c.action().getAttribute('aria-label')).toBe('发送')
      expect(c.action().disabled).toBe('uploading' in props)
    }
  } finally { await c.close() }
})

it('submits bare /compact on Enter even on coarse pointer without inserting newline while keeping Shift+Enter, IME, and arguments intact', async () => {
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    matches: query === '(pointer: coarse)',
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  })))
  const c = await mountComposer()
  try {
    // 1. Typing '/' opens menu and Enter completes '/compact '
    await c.key({})
    expect(c.input.value).toBe('/compact ')
    expect(c.send).not.toHaveBeenCalled()

    // 2. Shift+Enter on '/compact ' does not submit
    const shiftEnter = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true })
    await act(() => { c.input.dispatchEvent(shiftEnter) })
    expect(shiftEnter.defaultPrevented).toBe(false)
    expect(c.send).not.toHaveBeenCalled()

    // 3. IME keyCode 229 on '/compact ' does not submit
    const imeEnter = new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true })
    await act(() => { c.input.dispatchEvent(imeEnter) })
    expect(imeEnter.defaultPrevented).toBe(false)
    expect(c.send).not.toHaveBeenCalled()

    // 4. Plain Enter on '/compact ' calls preventDefault() and submits even on coarse pointer
    const plainEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    await act(() => { c.input.dispatchEvent(plainEnter) })
    expect(plainEnter.defaultPrevented).toBe(true)
    expect(c.send.mock.calls).toEqual([['/compact']])

    // 5. Coarse pointer does NOT submit '/compact 保留关键结论' on plain Enter (allows multiline drafting)
    await c.render({ value: '/compact 保留关键结论' })
    const argsEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    await act(() => { c.input.dispatchEvent(argsEnter) })
    expect(argsEnter.defaultPrevented).toBe(false)
    expect(c.send).toHaveBeenCalledTimes(1)
  } finally { await c.close() }
})
