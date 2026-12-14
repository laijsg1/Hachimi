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

const xhighThoughtConfig: NonNullable<SessionConfig['thoughtLevelConfig']> = {
  configId: 'effort',
  currentValue: 'medium',
  options: [...testThoughtConfig.options, { value: 'xhigh', name: 'Extra High' }],
}

function makeThreadFixture(options: {
  config?: { routingMode: 'auto' | 'pinned'; model: string | null; thoughtLevel: string | null }
  launchState?: 'pending' | 'started'
  withCapabilities?: boolean
} = {}) {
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
      thoughtLevelConfig: options.withCapabilities ? xhighThoughtConfig : testThoughtConfig,
    },
    modelCapabilities: options.withCapabilities
      ? {
          providerVersion: '1.0',
          models: {
            'model-a': { thoughtOptions: xhighThoughtConfig },
            'model-b': { thoughtOptions: testThoughtConfig },
          },
        }
      : null,
  } as unknown as Parameters<typeof SessionConversation>[0]['gateway']

  const makeEntry = (config: { routingMode: 'auto' | 'pinned'; model: string | null; thoughtLevel: string | null }, version = 1) => ({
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
      launchState: options.launchState ?? ('started' as const),
      config,
      latestPreview: null,
      lastActiveAtMs: 1,
      createdAtMs: 1,
      updatedAtMs: 1,
      version,
    },
    view: { ...emptySession, status: 'connected' as const },
  })

  const notices = {
    authRevoked: false,
    localError: null,
    agyLoginNeeded: false,
    agyUnavailable: false,
    onLogin: () => undefined,
    onOpenSettings: () => undefined,
  } as unknown as Parameters<typeof SessionConversation>[0]['notices']

  return {
    gateway,
    entry: makeEntry(options.config ?? { routingMode: 'auto', model: null, thoughtLevel: null }),
    makeEntry,
    notices,
  }
}

async function selectPillOption(host: HTMLElement, pillLabel: string, optionText: string) {
  const trigger = host.querySelector<HTMLButtonElement>(`button[aria-label="${pillLabel}"]`)!
  await act(() => { trigger.click() })
  const option = Array.from(host.querySelectorAll<HTMLButtonElement>(`[role="listbox"][aria-label="${pillLabel}"] [role="option"]`))
    .find((node) => node.textContent?.includes(optionText))!
  await act(() => { option.click() })
}

it('optimistically updates ConfigPills so superseding High -> Medium -> High and Model A -> B -> A clicks are never dropped', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const started: SessionConfigPatch[] = []
  const resolvers: ((ok: boolean) => void)[] = []
  const patchSpy = vi.spyOn(conversationActions, 'patchThreadConfig').mockImplementation((_id, patch) => {
    started.push(patch)
    return new Promise<boolean>((resolve) => {
      resolvers.push(resolve)
    })
  })
  const fixture = makeThreadFixture({ config: { routingMode: 'pinned', model: 'model-a', thoughtLevel: 'high' } })
  const renderEntry = (entry = fixture.entry, visible = true) => act(async () => {
    root.render(createElement(SessionConversation, {
      gateway: fixture.gateway, state: entry.view, visible, entry, notices: fixture.notices,
    }))
  })

  try {
    await renderEntry()
    const thoughtTrigger = () => host.querySelector<HTMLButtonElement>('button[aria-label="思考档位"]')!
    const modelTrigger = () => host.querySelector<HTMLButtonElement>('button[aria-label="模型"]')!

    expect(thoughtTrigger().textContent).toContain('High')
    // High -> Medium -> High while first PATCH is still in-flight
    await selectPillOption(host, '思考档位', 'Medium')
    expect(thoughtTrigger().textContent).toContain('Medium')
    expect(started).toEqual([{ thoughtLevel: 'medium' }])

    await selectPillOption(host, '思考档位', 'High')
    expect(thoughtTrigger().textContent).toContain('High')
    expect(started).toEqual([{ thoughtLevel: 'medium' }])

    // First PATCH completes and updates server snapshot to 'medium' — UI must not flicker back to Medium while 'high' is queued
    await renderEntry(fixture.makeEntry({ routingMode: 'pinned', model: 'model-a', thoughtLevel: 'medium' }, 2))
    await act(async () => { resolvers[0]!(true); await Promise.resolve() })
    expect(thoughtTrigger().textContent).toContain('High')
    expect(started).toEqual([{ thoughtLevel: 'medium' }, { thoughtLevel: 'high' }])

    // Second PATCH completes and confirms 'high'
    await renderEntry(fixture.makeEntry({ routingMode: 'pinned', model: 'model-a', thoughtLevel: 'high' }, 3))
    await act(async () => { resolvers[1]!(true); await Promise.resolve() })
    expect(thoughtTrigger().textContent).toContain('High')

    // Model A -> Model B -> Model A while first PATCH is still in-flight
    started.length = 0
    resolvers.length = 0
    await selectPillOption(host, '模型', 'Model B')
    expect(modelTrigger().textContent).toContain('Model B')
    await selectPillOption(host, '模型', 'Model A')
    expect(modelTrigger().textContent).toContain('Model A')
    expect(started).toEqual([{ model: 'model-b', routingMode: 'pinned' }])

    await renderEntry(fixture.makeEntry({ routingMode: 'pinned', model: 'model-b', thoughtLevel: 'high' }, 4))
    await act(async () => { resolvers[0]!(true); await Promise.resolve() })
    expect(modelTrigger().textContent).toContain('Model A')
    expect(started).toEqual([
      { model: 'model-b', routingMode: 'pinned' },
      { model: 'model-a', routingMode: 'pinned' },
    ])

    await renderEntry(fixture.makeEntry({ routingMode: 'pinned', model: 'model-a', thoughtLevel: 'high' }, 5))
    await act(async () => { resolvers[1]!(true); await Promise.resolve() })
    expect(modelTrigger().textContent).toContain('Model A')
  } finally {
    patchSpy.mockRestore()
    await act(() => root.unmount())
    host.remove()
  }
})

it('preserves optimistic selection, strict PATCH ordering, and Send barrier across Thread A -> B -> A visibility toggles', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const events: string[] = []
  const resolvers: ((ok: boolean) => void)[] = []
  const patchSpy = vi.spyOn(conversationActions, 'patchThreadConfig').mockImplementation((_id, patch) => {
    events.push('patch:' + JSON.stringify(patch))
    return new Promise<boolean>((resolve) => { resolvers.push(resolve) })
  })
  const sendSpy = vi.spyOn(conversationActions, 'send').mockImplementation(async (input) => {
    events.push('send:' + (input.text ?? ''))
    return true
  })
  const fixture = makeThreadFixture({ config: { routingMode: 'pinned', model: 'model-a', thoughtLevel: 'high' } })
  const render = (visible: boolean, entry = fixture.entry) => act(async () => {
    root.render(createElement(SessionConversation, {
      gateway: fixture.gateway, state: entry.view, visible, entry, notices: fixture.notices,
    }))
  })

  try {
    await render(true)
    await selectPillOption(host, '思考档位', 'Medium')
    expect(events).toEqual(['patch:{"thoughtLevel":"medium"}'])

    // Switch away to Thread B (visible=false unmounts ConfigPills while SessionConversation stays mounted)
    await render(false)
    expect(host.querySelector('button[aria-label="思考档位"]')).toBeNull()

    // Switch back to Thread A while PATCH 1 is still in-flight
    await render(true)
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="思考档位"]')!.textContent).toContain('Medium')

    // Click High after remount -> must chain behind PATCH 1 with zero overlap
    await selectPillOption(host, '思考档位', 'High')
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="思考档位"]')!.textContent).toContain('High')
    expect(events).toEqual(['patch:{"thoughtLevel":"medium"}'])

    // Send must await both PATCH 1 and PATCH 2
    const textarea = host.querySelector<HTMLTextAreaElement>('textarea')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '切回发送')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(() => { host.querySelector<HTMLButtonElement>('button.composer-send')!.click() })
    expect(sendSpy).not.toHaveBeenCalled()

    await act(async () => { resolvers[0]!(true); await Promise.resolve() })
    expect(events).toEqual([
      'patch:{"thoughtLevel":"medium"}',
      'patch:{"thoughtLevel":"high"}',
    ])
    expect(sendSpy).not.toHaveBeenCalled()

    await act(async () => { resolvers[1]!(true); await Promise.resolve() })
    expect(events).toEqual([
      'patch:{"thoughtLevel":"medium"}',
      'patch:{"thoughtLevel":"high"}',
      'send:切回发送',
    ])
  } finally {
    patchSpy.mockRestore()
    sendSpy.mockRestore()
    await act(() => root.unmount())
    host.remove()
  }
})

it('preserves compatible optimistic thoughtLevel across model switches, clears incompatible ones, and updates thought options immediately', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const resolvers: ((ok: boolean) => void)[] = []
  const patchSpy = vi.spyOn(conversationActions, 'patchThreadConfig').mockImplementation(() => {
    return new Promise<boolean>((resolve) => { resolvers.push(resolve) })
  })
  const fixture = makeThreadFixture({
    config: { routingMode: 'pinned', model: 'model-a', thoughtLevel: 'xhigh' },
    withCapabilities: true,
  })
  const render = (entry = fixture.entry) => act(async () => {
    root.render(createElement(SessionConversation, {
      gateway: fixture.gateway, state: entry.view, visible: true, entry, notices: fixture.notices,
    }))
  })

  try {
    await render()
    const thoughtTrigger = () => host.querySelector<HTMLButtonElement>('button[aria-label="思考档位"]')!
    expect(thoughtTrigger().textContent).toContain('Extra High')

    // Switch Model A (xhigh) -> Model B (only low/medium/high): xhigh is cleared to fallback Medium and options exclude Extra High
    await selectPillOption(host, '模型', 'Model B')
    expect(thoughtTrigger().textContent).toContain('Medium')
    await act(() => { thoughtTrigger().click() })
    const modelBOptions = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="思考档位"] [role="option"]'))
      .map((node) => node.textContent)
    expect(modelBOptions.some((text) => text?.includes('Extra High'))).toBe(false)
    // Pick compatible 'High' on Model B, then switch back to Model A -> 'High' is preserved!
    const highOnB = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="思考档位"] [role="option"]'))
      .find((node) => node.textContent?.includes('High') && !node.textContent?.includes('Extra'))!
    await act(() => { highOnB.click() })
    expect(thoughtTrigger().textContent).toContain('High')

    await selectPillOption(host, '模型', 'Model A')
    expect(thoughtTrigger().textContent).toContain('High')
    // Model A options immediately include Extra High again
    await act(() => { thoughtTrigger().click() })
    const modelAOptions = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="思考档位"] [role="option"]'))
      .map((node) => node.textContent)
    expect(modelAOptions.some((text) => text?.includes('Extra High'))).toBe(true)

    for (const resolve of resolvers) {
      await act(async () => { resolve(true); await Promise.resolve() })
    }
  } finally {
    patchSpy.mockRestore()
    await act(() => root.unmount())
    host.remove()
  }
})

it('skips queued model-dependent Thinking PATCH when preceding model PATCH fails (false or rejected) and reconciles cleanly', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const started: SessionConfigPatch[] = []
  const outcomes: { resolve: (ok: boolean) => void; reject: (err: Error) => void }[] = []
  const patchSpy = vi.spyOn(conversationActions, 'patchThreadConfig').mockImplementation((_id, patch) => {
    started.push(patch)
    return new Promise<boolean>((resolve, reject) => {
      outcomes.push({ resolve, reject })
    })
  })
  const fixture = makeThreadFixture({ config: { routingMode: 'pinned', model: 'model-a', thoughtLevel: 'low' } })
  const render = (entry = fixture.entry) => act(async () => {
    root.render(createElement(SessionConversation, {
      gateway: fixture.gateway, state: entry.view, visible: true, entry, notices: fixture.notices,
    }))
  })

  try {
    await render()
    const modelTrigger = () => host.querySelector<HTMLButtonElement>('button[aria-label="模型"]')!
    const thoughtTrigger = () => host.querySelector<HTMLButtonElement>('button[aria-label="思考档位"]')!

    // Case A: model PATCH resolves false -> queued Thinking PATCH is skipped, UI reconciles to Model A / Low
    await selectPillOption(host, '模型', 'Model B')
    await selectPillOption(host, '思考档位', 'High')
    expect(modelTrigger().textContent).toContain('Model B')
    expect(thoughtTrigger().textContent).toContain('High')
    expect(started).toEqual([{ model: 'model-b', routingMode: 'pinned' }])

    await act(async () => {
      outcomes[0]!.resolve(false)
      await Promise.resolve()
    })
    expect(started).toEqual([{ model: 'model-b', routingMode: 'pinned' }])
    expect(modelTrigger().textContent).toContain('Model A')
    expect(thoughtTrigger().textContent).toContain('Low')

    // Case B: model PATCH rejects -> queued Thinking PATCH is also skipped, UI reconciles to Model A / Low
    started.length = 0
    outcomes.length = 0
    await selectPillOption(host, '模型', 'Model B')
    await selectPillOption(host, '思考档位', 'Medium')
    expect(started).toEqual([{ model: 'model-b', routingMode: 'pinned' }])

    await act(async () => {
      outcomes[0]!.reject(new Error('network error'))
      await Promise.resolve()
    })
    expect(started).toEqual([{ model: 'model-b', routingMode: 'pinned' }])
    expect(modelTrigger().textContent).toContain('Model A')
    expect(thoughtTrigger().textContent).toContain('Low')
  } finally {
    patchSpy.mockRestore()
    await act(() => root.unmount())
    host.remove()
  }
})

it('converges to a newer remote versioned update once the local queue drains and handles Adaptive -> Pinned -> Adaptive + Start barrier', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const events: string[] = []
  const resolvers: ((ok: boolean) => void)[] = []
  const patchSpy = vi.spyOn(conversationActions, 'patchThreadConfig').mockImplementation((_id, patch) => {
    events.push('patch:' + JSON.stringify(patch))
    return new Promise<boolean>((resolve) => { resolvers.push(resolve) })
  })
  const startSpy = vi.spyOn(conversationActions, 'startThread').mockImplementation(async (id) => {
    events.push('start:' + id)
    return true
  })
  const fixture = makeThreadFixture({
    config: { routingMode: 'auto', model: null, thoughtLevel: null },
    launchState: 'pending',
  })
  const render = (entry = fixture.entry) => act(async () => {
    root.render(createElement(SessionConversation, {
      gateway: fixture.gateway, state: entry.view, visible: true, entry, notices: fixture.notices,
    }))
  })

  try {
    await render()
    const modelTrigger = () => host.querySelector<HTMLButtonElement>('button[aria-label="模型"]')!
    const thoughtTrigger = () => host.querySelector<HTMLButtonElement>('button[aria-label="思考档位"]')!

    // Adaptive -> Pinned (Model B) -> Adaptive while first PATCH is in-flight, followed by Start Collaboration
    await selectPillOption(host, '模型', 'Model B')
    expect(modelTrigger().textContent).toContain('Model B')
    await selectPillOption(host, '模型', '自动（自适配）')
    expect(modelTrigger().textContent).toContain('自动（自适配）')
    expect(thoughtTrigger().textContent).toContain('自动（自适配）')

    const startButton = host.querySelector<HTMLButtonElement>('button.task-launcher')!
    await act(() => { startButton.click() })
    expect(startSpy).not.toHaveBeenCalled()
    expect(events).toEqual(['patch:{"model":"model-b","routingMode":"pinned"}'])

    await act(async () => { resolvers[0]!(true); await Promise.resolve() })
    expect(startSpy).not.toHaveBeenCalled()
    expect(events).toEqual([
      'patch:{"model":"model-b","routingMode":"pinned"}',
      'patch:{"routingMode":"auto"}',
    ])

    // Newer remote multi-device update arrives (pinned Model A / High) before local queue finishes
    await render(fixture.makeEntry({ routingMode: 'pinned', model: 'model-a', thoughtLevel: 'high' }, 9))
    await act(async () => { resolvers[1]!(true); await Promise.resolve() })

    expect(events).toEqual([
      'patch:{"model":"model-b","routingMode":"pinned"}',
      'patch:{"routingMode":"auto"}',
      'start:thread-1',
    ])
    // Once queue drains, authoritative versioned remote value wins cleanly
    expect(modelTrigger().textContent).toContain('Model A')
    expect(thoughtTrigger().textContent).toContain('High')
  } finally {
    patchSpy.mockRestore()
    startSpy.mockRestore()
    await act(() => root.unmount())
    host.remove()
  }
})
