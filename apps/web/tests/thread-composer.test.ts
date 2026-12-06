// @vitest-environment happy-dom
import { act, createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { SessionConfig, SessionConfigPatch } from '@hachimi/protocol'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DotComposerInput } from '../src/framework/components/DotComposerInput.tsx'
import { LANGUAGE_STORAGE_KEY, syncI18nFromEnvironment } from '../src/framework/i18n/index.ts'
import { createThreadNavigation, emptyConversation, emptySession } from '../src/framework/sync/thread-navigation.ts'
import { conversationActions } from '../src/framework/sync/use-conversation.ts'
import { SessionConversation } from '../src/product/SessionConversation.tsx'
import { ConfigPills } from '../src/product/WorkbenchComposer.tsx'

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

const testModelConfig: NonNullable<SessionConfig['modelConfig']> = {
  configId: 'model',
  currentValue: 'model-a',
  options: [
    { value: 'model-a', name: 'Model A' },
    { value: 'model-b', name: 'Model B' },
  ],
}

const testThoughtConfig: NonNullable<SessionConfig['thoughtLevelConfig']> = {
  configId: 'effort',
  currentValue: 'medium',
  options: [
    { value: 'low', name: 'Low' },
    { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' },
  ],
}

it('allows explicitly pinning the displayed fallback thoughtLevel when value.thoughtLevel is null', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onChange = vi.fn(async (_patch: SessionConfigPatch) => undefined)
  try {
    await act(() => root.render(createElement(ConfigPills, {
      value: { routingMode: 'pinned', model: 'model-a', thoughtLevel: null },
      modelConfig: testModelConfig,
      thoughtOptions: testThoughtConfig,
      disabled: false,
      onChange,
    })))
    const thoughtTrigger = host.querySelector<HTMLButtonElement>('button[aria-label="思考档位"]')!
    expect(thoughtTrigger.textContent).toContain('Medium')
    await act(() => { thoughtTrigger.click() })
    const mediumOption = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="思考档位"] [role="option"]'))
      .find((option) => option.textContent?.includes('Medium'))!
    await act(() => { mediumOption.click() })
    expect(onChange.mock.calls).toEqual([[{ thoughtLevel: 'medium' }]])

    // Once pinned to 'medium', re-clicking 'Medium' is a no-op
    onChange.mockClear()
    await act(() => root.render(createElement(ConfigPills, {
      value: { routingMode: 'pinned', model: 'model-a', thoughtLevel: 'medium' },
      modelConfig: testModelConfig,
      thoughtOptions: testThoughtConfig,
      disabled: false,
      onChange,
    })))
    await act(() => { host.querySelector<HTMLButtonElement>('button[aria-label="思考档位"]')!.click() })
    const pinnedMedium = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="思考档位"] [role="option"]'))
      .find((option) => option.textContent?.includes('Medium'))!
    await act(() => { pinnedMedium.click() })
    expect(onChange).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
  }
})

it('keeps Thinking pill enabled while Model patch is pending and serializes rapid Model -> Thinking patches', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const started: SessionConfigPatch[] = []
  const finished: SessionConfigPatch[] = []
  const resolvers: (() => void)[] = []
  const onChange = vi.fn((patch: SessionConfigPatch) => {
    started.push(patch)
    return new Promise<void>((resolve) => {
      resolvers.push(() => {
        finished.push(patch)
        resolve()
      })
    })
  })
  try {
    await act(() => root.render(createElement(ConfigPills, {
      value: { routingMode: 'auto', model: null, thoughtLevel: null },
      modelConfig: testModelConfig,
      thoughtOptions: testThoughtConfig,
      disabled: false,
      onChange,
    })))

    const modelTrigger = host.querySelector<HTMLButtonElement>('button[aria-label="模型"]')!
    const thoughtTrigger = host.querySelector<HTMLButtonElement>('button[aria-label="思考档位"]')!
    await act(() => { modelTrigger.click() })
    const modelBOption = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="模型"] [role="option"]'))
      .find((option) => option.textContent?.includes('Model B'))!
    await act(() => { modelBOption.click() })

    expect(started).toEqual([{ model: 'model-b', routingMode: 'pinned' }])
    expect(modelTrigger.disabled).toBe(false)
    expect(thoughtTrigger.disabled).toBe(false)

    await act(() => { thoughtTrigger.click() })
    const highOption = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="思考档位"] [role="option"]'))
      .find((option) => option.textContent?.includes('High'))!
    await act(() => { highOption.click() })

    // Second patch must wait until first patch resolves
    expect(started).toEqual([{ model: 'model-b', routingMode: 'pinned' }])
    expect(resolvers).toHaveLength(1)

    await act(async () => {
      resolvers[0]!()
      await Promise.resolve()
    })
    expect(finished).toEqual([{ model: 'model-b', routingMode: 'pinned' }])
    expect(started).toEqual([
      { model: 'model-b', routingMode: 'pinned' },
      { thoughtLevel: 'high' },
    ])

    await act(async () => {
      resolvers[1]!()
      await Promise.resolve()
    })
    expect(finished).toEqual([
      { model: 'model-b', routingMode: 'pinned' },
      { thoughtLevel: 'high' },
    ])
  } finally {
    await act(() => root.unmount())
    host.remove()
  }
})

it('preserves compatible draft thoughtLevel across model switches and clears incompatible ones in thread-navigation', () => {
  const snapshot = {
    status: 'connected' as const,
    config: {
      routingMode: 'auto' as const,
      model: null,
      thoughtLevel: null,
      providerVersion: '1.0',
      modelConfig: testModelConfig,
      thoughtLevelConfig: {
        configId: 'effort',
        currentValue: 'medium',
        options: [...testThoughtConfig.options, { value: 'xhigh', name: 'Extra High' }],
      },
    },
    modelCapabilities: {
      providerVersion: '1.0',
      models: {
        'model-a': {
          thoughtOptions: {
            configId: 'effort',
            currentValue: 'medium',
            options: [...testThoughtConfig.options, { value: 'xhigh', name: 'Extra High' }],
          },
        },
        'model-b': { thoughtOptions: testThoughtConfig },
      },
    },
  }
  const nav = createThreadNavigation(
    () => ({
      snapshot: () => snapshot,
      openThread: () => undefined,
    }) as unknown as NonNullable<Parameters<typeof createThreadNavigation>[0] extends () => infer R ? R : never>,
    () => undefined,
  )
  nav.actions.newThread()
  const key = nav.snapshot().selectedThread!
  nav.actions.setDraftConfig(key, { model: 'model-a', routingMode: 'pinned' })
  nav.actions.setDraftConfig(key, { thoughtLevel: 'high' })
  nav.actions.setDraftConfig(key, { model: 'model-b' })
  expect(nav.snapshot().threadViews[0]?.config).toEqual({
    routingMode: 'pinned',
    model: 'model-b',
    thoughtLevel: 'high',
  })

  nav.actions.setDraftConfig(key, { model: 'model-a' })
  nav.actions.setDraftConfig(key, { thoughtLevel: 'xhigh' })
  nav.actions.setDraftConfig(key, { model: 'model-b' })
  expect(nav.snapshot().threadViews[0]?.config).toEqual({
    routingMode: 'pinned',
    model: 'model-b',
    thoughtLevel: null,
  })
})

it('does not disable SessionConversation composer on PATCH /config and awaits queued patches before send', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const patchResolvers: (() => void)[] = []
  const events: string[] = []
  const patchSpy = vi.spyOn(conversationActions, 'patchThreadConfig').mockImplementation((_id, patch) => {
    events.push('patch:' + JSON.stringify(patch))
    return new Promise<boolean>((resolve) => {
      patchResolvers.push(() => resolve(true))
    })
  })
  const sendSpy = vi.spyOn(conversationActions, 'send').mockImplementation(async (input) => {
    events.push('send:' + (input.text ?? ''))
    return true
  })

  const gateway = {
    ...emptyConversation,
    status: 'connected' as const,
    connection: { serverUrl: 'https://gateway.example', bearerToken: 'tok' },
    gatewayVersion: 2,
    primaryRoute: 0,
    threadRoute: 0,
    ambientRevision: 0,
    isDesktop: false,
    runtimeMode: 'remote' as const,
    threadViews: [],
    selectedThread: null,
    pushTarget: undefined,
    error: null,
    authRevoked: false,
    reconnectingNotice: false,
    localGateway: { running: false, allowLan: false, lanOrigin: null, tailscaleOrigin: null, tailscale: null, agyPath: null, error: null },
    agyAuth: { status: 'signed_in' as const },
    remoteProfile: null,
    config: {
      routingMode: 'auto' as const,
      model: null,
      thoughtLevel: null,
      providerVersion: '1.0',
      modelConfig: testModelConfig,
      thoughtLevelConfig: testThoughtConfig,
    },
  } as unknown as Parameters<typeof SessionConversation>[0]['gateway']
  const entry = {
    key: 'thread-1',
    sessionId: 'thread-1',
    error: null,
    thread: {
      sessionId: 'thread-1',
      anchorMessageId: 'a-1',
      title: '测试配置队列',
      cwd: null,
      branchLabel: null,
      status: 'idle' as const,
      statusLabel: null,
      launchState: 'started' as const,
      config: { routingMode: 'auto' as const, model: null, thoughtLevel: null },
      latestPreview: null,
      lastActiveAtMs: 1,
      createdAtMs: 1,
      updatedAtMs: 1,
      version: 1,
    },
    view: { ...emptySession, status: 'connected' as const },
  }
  const notices = {
    authRevoked: false,
    localError: null,
    agyLoginNeeded: false,
    agyUnavailable: false,
    onLogin: () => undefined,
    onOpenSettings: () => undefined,
  } as unknown as Parameters<typeof SessionConversation>[0]['notices']

  try {
    await act(async () => {
      root.render(createElement(SessionConversation, {
        gateway, state: entry.view, visible: true, entry, notices,
      }))
    })
    const modelTrigger = host.querySelector<HTMLButtonElement>('button[aria-label="模型"]')!
    const thoughtTrigger = host.querySelector<HTMLButtonElement>('button[aria-label="思考档位"]')!
    const textarea = host.querySelector<HTMLTextAreaElement>('textarea')!

    // Click Model -> immediately click Thinking while PATCH /config is still pending
    await act(() => { modelTrigger.click() })
    const modelBOption = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="模型"] [role="option"]'))
      .find((option) => option.textContent?.includes('Model B'))!
    await act(() => { modelBOption.click() })

    expect(textarea.disabled).toBe(false)
    expect(thoughtTrigger.disabled).toBe(false)

    await act(() => { thoughtTrigger.click() })
    const highOption = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="思考档位"] [role="option"]'))
      .find((option) => option.textContent?.includes('High'))!
    await act(() => { highOption.click() })

    // Type message and click Send while both PATCHes are still queued
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '发送测试')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const sendButton = host.querySelector<HTMLButtonElement>('button.composer-send')!
    expect(sendButton.disabled).toBe(false)
    await act(() => { sendButton.click() })

    expect(sendSpy).not.toHaveBeenCalled()
    expect(events).toEqual(['patch:{"model":"model-b","routingMode":"pinned"}'])

    await act(async () => {
      patchResolvers[0]!()
      await Promise.resolve()
    })
    expect(sendSpy).not.toHaveBeenCalled()
    expect(events).toEqual([
      'patch:{"model":"model-b","routingMode":"pinned"}',
      'patch:{"thoughtLevel":"high"}',
    ])

    await act(async () => {
      patchResolvers[1]!()
      await Promise.resolve()
    })
    expect(events).toEqual([
      'patch:{"model":"model-b","routingMode":"pinned"}',
      'patch:{"thoughtLevel":"high"}',
      'send:发送测试',
    ])
  } finally {
    patchSpy.mockRestore()
    sendSpy.mockRestore()
    await act(() => root.unmount())
    host.remove()
  }
})
