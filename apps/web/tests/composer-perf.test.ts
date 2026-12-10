// @vitest-environment happy-dom
import { act, createElement } from 'react'
import type { ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import type { MessageV2, VoiceConfigResponse } from '@hachimi/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const counters = vi.hoisted(() => ({
  dotThread: 0,
  threadMessage: 0,
  assistantMarkdown: 0,
}))

vi.mock('../src/product/DotThread.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/product/DotThread.tsx')>()
  return {
    ...actual,
    DotThread(props: ComponentProps<typeof actual.DotThread>) {
      counters.dotThread += 1
      return actual.DotThread(props)
    },
  }
})

vi.mock('../src/framework/sync/use-download.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/framework/sync/use-download.ts')>()
  return {
    ...actual,
    useDownload(version: number) {
      counters.threadMessage += 1
      return actual.useDownload(version)
    },
  }
})

vi.mock('../src/framework/vendor/prompt-kit/message.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/framework/vendor/prompt-kit/message.tsx')>()
  return {
    ...actual,
    MessageContent(props: ComponentProps<typeof actual.MessageContent>) {
      counters.assistantMarkdown += 1
      return actual.MessageContent(props)
    },
  }
})

import { useDraftStore } from '../src/framework/components/use-draft-store.ts'
import { useWelcomeReturn, WELCOME_IDLE_MS } from '../src/framework/components/use-welcome-return.ts'
import { LANGUAGE_STORAGE_KEY, syncI18nFromEnvironment } from '../src/framework/i18n/index.ts'
import { emptyConversation, emptySession } from '../src/framework/sync/thread-navigation.ts'
import { conversationActions } from '../src/framework/sync/use-conversation.ts'
import { clearVoiceConfigCache } from '../src/framework/sync/use-voice-config.ts'
import { SessionConversation } from '../src/product/SessionConversation.tsx'

type MockUtterance = {
  text: string
  lang: string
  onend: (() => void) | null
  onerror: (() => void) | null
}

type MockSocket = {
  url: string
  binaryType: string
  readyState: number
  sent: Array<string | ArrayBuffer>
  onopen: (() => void) | null
  onmessage: ((event: MessageEvent<unknown>) => void) | null
  onerror: (() => void) | null
  onclose: (() => void) | null
  send: (data: string | ArrayBuffer) => void
  close: () => void
  emitServerFrame: (frame: Record<string, unknown>) => void
}

const voiceConfigPayload: VoiceConfigResponse = {
  provider: 'auto',
  preferredProvider: 'openai',
  openai: { configured: false, last4: null },
  gemini: { configured: false, last4: null },
  broker: { configured: true, issuer: 'hachimi' },
  effective: { mode: 'ai_stream', source: 'broker', provider: 'openai' },
  canManage: true,
}

function resetCounters() {
  counters.dotThread = 0
  counters.threadMessage = 0
  counters.assistantMarkdown = 0
}

function buildMessages(count: number): MessageV2[] {
  const baseMs = 1_700_000_000_000
  const list: MessageV2[] = []
  for (let i = 0; i < count; i += 1) {
    const isAssistant = i % 2 === 1
    list.push({
      id: `msg-${i}`,
      seq: i + 1,
      turnId: `turn-${Math.floor(i / 2)}`,
      sessionId: 'thread-1',
      localId: null,
      createdAtMs: baseMs + i * 1_000,
      role: isAssistant ? 'assistant' : 'user',
      text: isAssistant
        ? `**回复 ${i}**：包含 \`inline\` 与 [链接](https://example.com/${i})`
        : `用户消息 ${i}`,
      attachments: [],
      ...(isAssistant && i === 1 ? { steps: [{ seq: 1, text: '思考步骤 1' }] } : {}),
    })
  }
  return list
}

function setupEnvironment() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('isSecureContext', true)
  localStorage.setItem(LANGUAGE_STORAGE_KEY, 'zh-CN')
  syncI18nFromEnvironment()

  const utterances: MockUtterance[] = []
  const speechCancel = vi.fn()
  const speechSpeak = vi.fn((u: MockUtterance) => {
    utterances.push(u)
  })
  class FakeUtterance implements MockUtterance {
    text: string
    lang = ''
    onend: (() => void) | null = null
    onerror: (() => void) | null = null
    constructor(text: string) {
      this.text = text
    }
  }
  vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance)
  Object.defineProperty(window, 'speechSynthesis', {
    configurable: true,
    value: { speak: speechSpeak, cancel: speechCancel },
  })

  const track = { stop: vi.fn(), onended: null as (() => void) | null }
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  }
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async () => stream),
    },
  })

  class FakeAudioContext {
    state = 'running'
    destination = {}
    audioWorklet = { addModule: vi.fn(async () => undefined) }
    resume = vi.fn(async () => undefined)
    close = vi.fn(async () => undefined)
    addEventListener = vi.fn()
    removeEventListener = vi.fn()
    createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
    createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }))
  }
  class FakeAudioWorkletNode {
    port = { onmessage: null as ((event: MessageEvent<unknown>) => void) | null, postMessage: vi.fn() }
    connect = vi.fn()
    disconnect = vi.fn()
  }
  vi.stubGlobal('AudioContext', FakeAudioContext)
  vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode)

  const sockets: MockSocket[] = []
  class FakeWebSocket {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    url: string
    binaryType = 'blob'
    readyState = FakeWebSocket.CONNECTING
    sent: Array<string | ArrayBuffer> = []
    onopen: (() => void) | null = null
    onmessage: ((event: MessageEvent<unknown>) => void) | null = null
    onerror: (() => void) | null = null
    onclose: (() => void) | null = null
    constructor(url: string) {
      this.url = url
      sockets.push(this)
    }
    send = (data: string | ArrayBuffer) => {
      this.sent.push(data)
    }
    close = () => {
      this.readyState = FakeWebSocket.CLOSED
    }
    emitServerFrame = (frame: Record<string, unknown>) => {
      this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent<unknown>)
    }
  }
  vi.stubGlobal('WebSocket', FakeWebSocket)

  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/api/voice/config')) {
      return new Response(JSON.stringify(voiceConfigPayload), { status: 200 })
    }
    if (url.includes('/api/ws-ticket')) {
      return new Response(JSON.stringify({ ticket: 'ticket-1', expiresAtMs: Date.now() + 60_000 }), { status: 200 })
    }
    return new Response(JSON.stringify({}), { status: 200 })
  })
  vi.stubGlobal('fetch', fetchMock)

  return { utterances, speechSpeak, speechCancel, sockets, track, fetchMock }
}

function makeGatewayAndEntry(messages: MessageV2[]) {
  const gateway = {
    ...emptyConversation,
    status: 'connected' as const,
    connection: { serverUrl: 'https://gateway.example', bearerToken: 'tok-1' },
    gatewayVersion: 2,
    primaryRoute: 0,
    threadRoute: 1,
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
      modelConfig: null,
      thoughtLevelConfig: null,
    },
  } as unknown as ComponentProps<typeof SessionConversation>['gateway']

  const entry: NonNullable<ComponentProps<typeof SessionConversation>['entry']> = {
    key: 'thread-1',
    sessionId: 'thread-1',
    error: null,
    thread: {
      sessionId: 'thread-1',
      anchorMessageId: 'a-1',
      title: '性能回归会话',
      cwd: null,
      branchLabel: null,
      status: 'idle',
      statusLabel: null,
      launchState: 'started',
      config: { routingMode: 'auto', model: null, thoughtLevel: null },
      latestPreview: null,
      lastActiveAtMs: 1,
      createdAtMs: 1,
      updatedAtMs: 1,
      version: 1,
    },
    view: {
      ...emptySession,
      status: 'connected',
      messages,
      oldestLoadedSeq: 1,
    },
  }

  const notices = {
    authRevoked: false,
    unpaired: false,
    agyLoginNeeded: false,
    agyUnavailable: false,
    onLogin: () => undefined,
    onPair: () => undefined,
  } as unknown as ComponentProps<typeof SessionConversation>['notices']

  return { gateway, entry, notices }
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, value)
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
  }
}

beforeEach(() => {
  resetCounters()
  clearVoiceConfigCache()
})

afterEach(() => {
  clearVoiceConfigCache()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.removeItem(LANGUAGE_STORAGE_KEY)
  syncI18nFromEnvironment()
  document.body.innerHTML = ''
})

describe('Mac composer typing & voice performance isolation', () => {
  it('triggers zero DotThread, ThreadMessage, and AssistantMarkdown re-renders during typing, IME composition, and AI voice streaming', async () => {
    const { sockets } = setupEnvironment()
    const messages = buildMessages(12)
    const { gateway, entry, notices } = makeGatewayAndEntry(messages)

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)

    try {
      await act(async () => {
        root.render(createElement(SessionConversation, {
          gateway, state: entry.view, visible: true, entry, notices,
        }))
        await flushMicrotasks()
      })

      expect(counters.dotThread).toBeGreaterThan(0)
      expect(counters.threadMessage).toBe(12)
      expect(counters.assistantMarkdown).toBe(7)

      const textarea = host.querySelector('textarea')!
      const micButton = () => host.querySelector<HTMLButtonElement>('button[aria-label="语音输入"]')
      expect(micButton()).not.toBeNull()

      // (a) Typing + IME composition triggers 0 re-renders in thread/messages/markdown
      resetCounters()
      await act(async () => { setTextareaValue(textarea, 'h') })
      await act(async () => { setTextareaValue(textarea, 'he') })
      await act(async () => { setTextareaValue(textarea, 'hello') })
      await act(async () => {
        textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
        setTextareaValue(textarea, 'hello nih')
        textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
        setTextareaValue(textarea, 'hello 你好世界')
      })

      expect(textarea.value).toBe('hello 你好世界')
      expect(counters.dotThread).toBe(0)
      expect(counters.threadMessage).toBe(0)
      expect(counters.assistantMarkdown).toBe(0)

      // (b) Streaming AI voice interim/final frames + phase transitions trigger 0 re-renders in thread/messages/markdown
      await act(async () => {
        micButton()!.click()
      })
      await vi.waitFor(() => {
        expect(sockets).toHaveLength(1)
      })
      const ws = sockets[0]!
      expect(host.querySelector('.voice-listening')).not.toBeNull()

      await act(async () => {
        ws.readyState = 1
        ws.onopen?.()
        ws.emitServerFrame({
          type: 'ready',
          sessionId: 'vs-1',
          provider: 'openai',
          source: 'broker',
          sampleRate: 24000,
        })
      })
      expect(host.querySelector('.voice-listening')?.textContent).toBeTruthy()

      await act(async () => {
        ws.emitServerFrame({ type: 'interim', segmentId: 'seg-1', text: '正' })
      })
      expect(textarea.value).toBe('hello 你好世界 正')

      await act(async () => {
        ws.emitServerFrame({ type: 'interim', segmentId: 'seg-1', text: '正在测试' })
      })
      expect(textarea.value).toBe('hello 你好世界 正在测试')

      await act(async () => {
        ws.emitServerFrame({ type: 'final', segmentId: 'seg-1', text: '正在测试。' })
      })
      expect(textarea.value).toBe('hello 你好世界 正在测试。')

      const stopVoiceBtn = host.querySelector<HTMLButtonElement>('button[aria-label="停止语音输入"]')!
      expect(stopVoiceBtn).not.toBeNull()
      await act(async () => {
        stopVoiceBtn.click()
      })
      expect(stopVoiceBtn.disabled).toBe(true)

      await act(async () => {
        ws.emitServerFrame({ type: 'final', segmentId: 'seg-2', text: '完成' })
        ws.emitServerFrame({ type: 'done' })
      })

      expect(textarea.value).toBe('hello 你好世界 正在测试。 完成')
      expect(host.querySelector('.voice-listening')).toBeNull()
      expect(counters.dotThread).toBe(0)
      expect(counters.threadMessage).toBe(0)
      expect(counters.assistantMarkdown).toBe(0)
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
    }
  })

  it('preserves unsent draft across visible toggles and clears draft when in-flight send or /compact resolves after returning', async () => {
    setupEnvironment()
    const messages = buildMessages(2)
    const { gateway, entry, notices } = makeGatewayAndEntry(messages)

    let resolveSend!: (ok: boolean) => void
    const sendSpy = vi.spyOn(conversationActions, 'send').mockImplementation(() => new Promise<boolean>((resolve) => {
      resolveSend = resolve
    }))
    let resolveCompact!: (ok: boolean) => void
    const compactSpy = vi.spyOn(conversationActions, 'compactThread').mockImplementation(() => new Promise<boolean>((resolve) => {
      resolveCompact = resolve
    }))

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)

    try {
      await act(async () => {
        root.render(createElement(SessionConversation, {
          gateway, state: entry.view, visible: true, entry, notices,
        }))
        await flushMicrotasks()
      })

      // Unsent draft survives visible: true -> false -> true
      await act(async () => {
        setTextareaValue(host.querySelector('textarea')!, '未发送草稿')
      })
      await act(async () => {
        root.render(createElement(SessionConversation, {
          gateway, state: entry.view, visible: false, entry, notices,
        }))
      })
      expect(host.querySelector('textarea')).toBeNull()

      await act(async () => {
        root.render(createElement(SessionConversation, {
          gateway, state: entry.view, visible: true, entry, notices,
        }))
      })
      expect(host.querySelector('textarea')!.value).toBe('未发送草稿')

      // In-flight send() resolves after visible: true -> false -> true
      await act(async () => {
        host.querySelector<HTMLButtonElement>('button.composer-send')!.click()
        await flushMicrotasks()
      })
      expect(sendSpy).toHaveBeenCalledOnce()

      await act(async () => {
        root.render(createElement(SessionConversation, {
          gateway, state: entry.view, visible: false, entry, notices,
        }))
        root.render(createElement(SessionConversation, {
          gateway, state: entry.view, visible: true, entry, notices,
        }))
      })
      expect(host.querySelector('textarea')!.value).toBe('未发送草稿')

      await act(async () => {
        resolveSend(true)
        await flushMicrotasks()
      })
      expect(host.querySelector('textarea')!.value).toBe('')

      // In-flight /compact resolves after visible: true -> false -> true
      await act(async () => {
        setTextareaValue(host.querySelector('textarea')!, '/compact 保留关键结论')
      })
      await act(async () => {
        host.querySelector<HTMLButtonElement>('button.composer-send')!.click()
        await flushMicrotasks()
      })
      expect(compactSpy).toHaveBeenCalledWith('thread-1', '保留关键结论')

      await act(async () => {
        root.render(createElement(SessionConversation, {
          gateway, state: entry.view, visible: false, entry, notices,
        }))
        root.render(createElement(SessionConversation, {
          gateway, state: entry.view, visible: true, entry, notices,
        }))
      })
      expect(host.querySelector('textarea')!.value).toBe('/compact 保留关键结论')

      await act(async () => {
        resolveCompact(true)
        await flushMicrotasks()
      })
      expect(host.querySelector('textarea')!.value).toBe('')
    } finally {
      sendSpy.mockRestore()
      compactSpy.mockRestore()
      await act(async () => { root.unmount() })
      host.remove()
    }
  })

  it('handles TTS speak/stopSpeaking, cancels active voice capture, isolates unaffected messages, and survives hidden sibling unmount', async () => {
    const { utterances, speechSpeak, speechCancel, sockets } = setupEnvironment()
    const messages = buildMessages(6)
    const { gateway, entry, notices } = makeGatewayAndEntry(messages)
    const siblingEntry = { ...entry, key: 'thread-2', sessionId: 'thread-2' }

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)

    function DualThreads({ showSibling }: { showSibling: boolean }) {
      return createElement('div', null,
        createElement(SessionConversation, {
          key: 'thread-1', gateway, state: entry.view, visible: true, entry, notices,
        }),
        showSibling ? createElement(SessionConversation, {
          key: 'thread-2', gateway, state: siblingEntry.view, visible: false, entry: siblingEntry, notices,
        }) : null,
      )
    }

    try {
      await act(async () => {
        root.render(createElement(DualThreads, { showSibling: true }))
        await flushMicrotasks()
      })

      // Start voice capture first so we verify speak() cancels active voice capture
      await act(async () => {
        host.querySelector<HTMLButtonElement>('button[aria-label="语音输入"]')!.click()
      })
      await vi.waitFor(() => {
        expect(sockets).toHaveLength(1)
      })
      expect(host.querySelector('.voice-listening')).not.toBeNull()

      resetCounters()
      const speakButtons = host.querySelectorAll<HTMLButtonElement>('button[aria-label="朗读"]')
      expect(speakButtons).toHaveLength(3)

      // Click speak on the first assistant message (msg-1)
      await act(async () => {
        speakButtons[0]!.click()
      })
      expect(speechSpeak).toHaveBeenCalledOnce()
      expect(host.querySelector('.voice-listening')).toBeNull()
      expect(host.querySelectorAll('button[aria-label="停止朗读"]')).toHaveLength(1)
      // Only the targeted ThreadMessage re-renders (not all 6 messages), and AssistantMarkdown does not re-render
      expect(counters.threadMessage).toBe(1)
      expect(counters.assistantMarkdown).toBe(0)

      // Typing does not re-render DotThread or interrupt speakingId
      resetCounters()
      await act(async () => {
        setTextareaValue(host.querySelector('textarea')!, '朗读中打字')
      })
      expect(counters.dotThread).toBe(0)
      expect(host.querySelectorAll('button[aria-label="停止朗读"]')).toHaveLength(1)

      // Unmounting a hidden sibling must NOT call speechSynthesis.cancel() or stop the active TTS
      speechCancel.mockClear()
      await act(async () => {
        root.render(createElement(DualThreads, { showSibling: false }))
      })
      expect(speechCancel).not.toHaveBeenCalled()
      expect(host.querySelectorAll('button[aria-label="停止朗读"]')).toHaveLength(1)

      // Utterance onend clears speakingId and only re-renders the targeted ThreadMessage
      resetCounters()
      await act(async () => {
        utterances[0]!.onend?.()
      })
      expect(host.querySelectorAll('button[aria-label="停止朗读"]')).toHaveLength(0)
      expect(counters.threadMessage).toBe(1)
      expect(counters.assistantMarkdown).toBe(0)

      // Speak again and stop via stopSpeaking button
      await act(async () => {
        host.querySelectorAll<HTMLButtonElement>('button[aria-label="朗读"]')[1]!.click()
      })
      expect(host.querySelectorAll('button[aria-label="停止朗读"]')).toHaveLength(1)
      speechCancel.mockClear()
      await act(async () => {
        host.querySelector<HTMLButtonElement>('button[aria-label="停止朗读"]')!.click()
      })
      expect(speechCancel).toHaveBeenCalledOnce()
      expect(host.querySelectorAll('button[aria-label="停止朗读"]')).toHaveLength(0)
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
    }
  })

  it('evaluates lazy canAutoReturn in useWelcomeReturn for non-empty draft and active voice listening', async () => {
    vi.useFakeTimers()
    const baseNow = 100_000_000
    vi.setSystemTime(baseNow)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

    let activeState = false
    let listening = false
    let storeApi!: ReturnType<typeof useDraftStore>

    function ResumeHarness() {
      const draftStore = useDraftStore()
      storeApi = draftStore
      const welcome = useWelcomeReturn({
        connected: true,
        lastSeq: 5,
        lastCreatedAtMs: baseNow,
        busy: false,
        viewingHistory: false,
        route: 0,
        canAutoReturn: () => !draftStore.get().trim() && !listening,
      })
      activeState = welcome.active
      return null
    }

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })

    try {
      await act(async () => {
        root.render(createElement(ResumeHarness))
      })
      expect(activeState).toBe(false)

      // 1. Non-empty draft blocks auto-return
      act(() => {
        storeApi.set('未发草稿')
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      vi.setSystemTime(baseNow + WELCOME_IDLE_MS + 1000)
      await act(async () => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(activeState).toBe(false)

      // 2. Empty draft while voice is listening blocks auto-return
      act(() => {
        storeApi.set('')
        listening = true
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      vi.setSystemTime(baseNow + 2 * (WELCOME_IDLE_MS + 1000))
      await act(async () => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(activeState).toBe(false)

      // 3. Empty draft and not listening allows auto-return
      act(() => {
        listening = false
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      vi.setSystemTime(baseNow + 3 * (WELCOME_IDLE_MS + 1000))
      await act(async () => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(activeState).toBe(true)
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
    }
  })
})
