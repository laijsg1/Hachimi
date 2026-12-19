// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MemoryState, MessageV2, SupportedLocale, TurnV2 } from '@hachimi/protocol'

type CapabilitiesShape = {
  desktopEnabled: boolean
  desktopAutomationEnabled: boolean
  attachmentsEnabled: boolean
  voiceBrowserHint: boolean
  modelConfig: null
  thoughtLevelConfig: null
  physicalWorkerSlots: number
  routerModelCoordinationEnabled: boolean
  memoryEnabled: boolean
  memoryConsolidationEnabled?: boolean
  vaultStatus: 'ready' | 'locked' | 'unconfigured'
  protocolVersions: [1, 2]
}

const listeners = new Set<() => void>()
let storeState: {
  status: 'connected' | 'connecting' | 'disconnected'
  gatewayVersion: number
  capabilities: CapabilitiesShape | null
  memory: MemoryState | null
  memoryRevision: number
  config: null
} = {
  status: 'connected',
  gatewayVersion: 1,
  capabilities: null,
  memory: {
    revision: 1,
    docs: [],
    items: [],
    budgets: {
      user: { usedBytes: 0, limitBytes: 4096 },
      memory: { usedBytes: 0, limitBytes: 8192 },
    },
  },
  memoryRevision: 1,
  config: null,
}

function setStoreState(patch: Partial<typeof storeState>) {
  storeState = { ...storeState, ...patch }
  for (const listener of listeners) listener()
}

const loadMemorySpy = vi.fn(async () => {})
const consolidateMemorySpy = vi.fn(async () => true)
const forgetMemorySpy = vi.fn(async () => {})

vi.mock('../src/framework/sync/use-conversation.ts', async () => {
  const { useSyncExternalStore } = await import('react')
  return {
    useConversation: () => useSyncExternalStore(
      (cb) => { listeners.add(cb); return () => listeners.delete(cb) },
      () => storeState,
    ),
    conversationActions: {
      loadMemory: loadMemorySpy,
      consolidateMemory: consolidateMemorySpy,
      forgetMemory: forgetMemorySpy,
      openThread: vi.fn(),
    },
  }
})

const { initI18n, setLanguagePreference, translateReceiptText } = await import('../src/framework/i18n/index.ts')
const { taskTitle } = await import('../src/product/ActiveTasks.tsx')
const { ThreadMessage } = await import('../src/product/ThreadMessage.tsx')
const { MemoryCenter } = await import('../src/product/MemoryCenter.tsx')
const { useMemory } = await import('../src/framework/sync/use-memory.ts')
const { createGatewayApi } = await import('../src/framework/sync/gateway-api.ts')

function makeCapabilities(memoryConsolidationEnabled?: boolean): CapabilitiesShape {
  return {
    desktopEnabled: false,
    desktopAutomationEnabled: false,
    attachmentsEnabled: false,
    voiceBrowserHint: true,
    modelConfig: null,
    thoughtLevelConfig: null,
    physicalWorkerSlots: 2,
    routerModelCoordinationEnabled: true,
    memoryEnabled: true,
    ...(memoryConsolidationEnabled !== undefined ? { memoryConsolidationEnabled } : {}),
    vaultStatus: 'ready',
    protocolVersions: [1, 2],
  }
}

function makeTurn(overrides: Partial<TurnV2> = {}): TurnV2 {
  return {
    id: 'turn-12345678-abcd',
    sessionId: 'primary',
    userMessageId: 'msg-1',
    runEpoch: 'ep-1',
    parentTurnId: null,
    dispatchKey: null,
    source: 'worker',
    title: '后台任务',
    executionStatus: 'running',
    generation: 1,
    inputWatermarkSeq: 1,
    memoryRevision: 1,
    hasPendingApproval: false,
    startedAtMs: 1_000,
    endedAtMs: null,
    reason: null,
    ...overrides,
  }
}

function makeMessage(overrides: Partial<MessageV2> = {}): MessageV2 {
  return {
    id: 'msg-1',
    sessionId: 'primary',
    seq: 1,
    turnId: 'turn-12345678-abcd',
    localId: null,
    role: 'user',
    text: '',
    attachments: [],
    createdAtMs: 1_000,
    ...overrides,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  loadMemorySpy.mockClear()
  consolidateMemorySpy.mockReset()
  consolidateMemorySpy.mockResolvedValue(true)
  forgetMemorySpy.mockClear()
  document.body.innerHTML = ''
  setStoreState({
    status: 'connected',
    gatewayVersion: 1,
    capabilities: null,
    memory: {
      revision: 1,
      docs: [],
      items: [],
      budgets: {
        user: { usedBytes: 0, limitBytes: 4096 },
        memory: { usedBytes: 0, limitBytes: 8192 },
      },
    },
    memoryRevision: 1,
  })
  setLanguagePreference('zh-CN')
})

describe('R1-4: grapheme-safe taskTitle truncation', () => {
  it('preserves <=96 graphemes without ellipsis and truncates >96 graphemes with trailing ellipsis', () => {
    const exact96 = 'a'.repeat(96)
    const msgExact = makeMessage({ text: `${exact96}\nsecond line ignored` })
    expect(taskTitle(makeTurn(), new Map([[msgExact.id, msgExact]]), 'en')).toBe(exact96)

    const over96 = 'a'.repeat(97)
    const msgOver = makeMessage({ text: over96 })
    const truncated = taskTitle(makeTurn(), new Map([[msgOver.id, msgOver]]), 'en')
    expect(truncated).toBe(`${'a'.repeat(95)}…`)

    // Trims trailing whitespace before ellipsis
    const padded = `${'b'.repeat(94)}   xyz`
    const msgPadded = makeMessage({ text: padded })
    expect(taskTitle(makeTurn(), new Map([[msgPadded.id, msgPadded]]), 'en')).toBe(`${'b'.repeat(94)}…`)
  })

  it('never splits ZWJ emoji, flags, or combining accents at the 96-grapheme boundary', () => {
    const cases = [
      { prefix: 'x'.repeat(94), cluster: '👩‍💻', suffix: 'tail' },
      { prefix: 'x'.repeat(94), cluster: '🇨🇳', suffix: 'tail' },
      { prefix: 'x'.repeat(94), cluster: 'e\u0301', suffix: 'tail' },
    ]
    for (const { prefix, cluster, suffix } of cases) {
      const msg = makeMessage({ text: `${prefix}${cluster}${suffix}` })
      const title = taskTitle(makeTurn(), new Map([[msg.id, msg]]), 'en')
      expect(title).toBe(`${prefix}${cluster}…`)
      expect(title).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u)
    }
  })

  it('preserves empty-message attachment fallback, default-title fallback, and custom task titles', () => {
    const emptyWithAttachment = makeMessage({
      text: '   \n   ',
      attachments: [{ id: 'att-1', name: 'quarterly-report.pdf', mediaType: 'application/pdf', url: '/api/attachments/att-1' }],
    })
    expect(taskTitle(makeTurn(), new Map([[emptyWithAttachment.id, emptyWithAttachment]]), 'en')).toBe('quarterly-report.pdf')

    const emptyNoAttachment = makeMessage({ text: '   ' })
    expect(taskTitle(makeTurn(), new Map([[emptyNoAttachment.id, emptyNoAttachment]]), 'en')).toBe('Background task · turn-123')
    expect(taskTitle(makeTurn(), new Map([[emptyNoAttachment.id, emptyNoAttachment]]), 'zh-CN')).toBe('后台任务 · turn-123')

    expect(taskTitle(makeTurn({ title: 'Release Audit' }), new Map([[emptyNoAttachment.id, emptyNoAttachment]]), 'en')).toBe('Release Audit')
  })
})

describe('R1-5: client-side deterministic receipt localization', () => {
  it('translates only the canonical sentinel on receipt messages and leaves custom receipts and normal replies intact', () => {
    initI18n()
    expect(translateReceiptText('好的，我来处理一下。', 'en')).toBe('Got it, on it.')
    expect(translateReceiptText('好的，我来处理一下。', 'zh-CN')).toBe('好的，我来处理一下。')
    expect(translateReceiptText('收到，**先核对日志**。', 'en')).toBe('收到，**先核对日志**。')
    expect(translateReceiptText('好的，我来处理一下。 额外内容', 'en')).toBe('好的，我来处理一下。 额外内容')
  })

  it('updates ThreadMessage live on locale switch, keeps receipt actions disabled, and leaves non-receipt assistant text untouched', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    initI18n()
    setLanguagePreference('en')
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const receiptMsg = makeMessage({ id: 'r1', role: 'assistant', kind: 'receipt', text: '好的，我来处理一下。' })
    const customReceipt = makeMessage({ id: 'r2', role: 'assistant', kind: 'receipt', text: '收到，**先检查 PR**。' })
    const normalAssistant = makeMessage({ id: 'a1', role: 'assistant', text: '好的，我来处理一下。' })

    const renderAll = async () => act(async () => {
      root.render(createElement('div', null,
        createElement(ThreadMessage, { message: receiptMsg, version: 1, speaking: false, onReply: () => {} }),
        createElement(ThreadMessage, { message: customReceipt, version: 1, speaking: false, onReply: () => {} }),
        createElement(ThreadMessage, { message: normalAssistant, version: 1, speaking: false, onReply: () => {} }),
      ))
    })

    await renderAll()
    const articles = container.querySelectorAll('article.thread-message')
    expect(articles[0]?.textContent).toContain('Got it, on it.')
    expect(articles[0]?.querySelector('.message-actions')).toBeNull()
    expect(articles[1]?.textContent).toContain('收到，先检查 PR。')
    expect(articles[1]?.querySelector('.message-actions')).toBeNull()
    expect(articles[2]?.textContent).toContain('好的，我来处理一下。')
    expect(articles[2]?.querySelector('.message-actions')).not.toBeNull()

    // Live switch back to zh-CN updates canonical receipt immediately
    await act(async () => { setLanguagePreference('zh-CN') })
    expect(articles[0]?.textContent).toContain('好的，我来处理一下。')

    // Independent per-device locales
    const locales: SupportedLocale[] = ['zh-CN', 'en']
    expect(locales.map((loc) => translateReceiptText('好的，我来处理一下。', loc))).toEqual([
      '好的，我来处理一下。',
      'Got it, on it.',
    ])

    await act(async () => { root.unmount() })
  })
})

describe('R1-6: negotiated memoryConsolidationEnabled and MemoryCenter / useMemory guards', () => {
  it('requests v2/capabilities?waitForModels=0&memoryConsolidationV1=1 and parses explicit or omitted capability', async () => {
    const requestedUrls: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      requestedUrls.push(String(input))
      const payload = requestedUrls.length === 1 ? makeCapabilities(false) : makeCapabilities(undefined)
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)

    const api = createGatewayApi('http://127.0.0.1:8787', 'token-test', new AbortController().signal)
    const first = await api.capabilities()
    expect(requestedUrls[0]).toBe('http://127.0.0.1:8787/api/v2/capabilities?waitForModels=0&memoryConsolidationV1=1')
    expect(first.memoryConsolidationEnabled).toBe(false)

    const legacy = await api.capabilities()
    expect(legacy.memoryConsolidationEnabled).toBeUndefined()
  })

  it('disables button, renders localized hint, blocks direct handler POSTs when false, and preserves old-gateway fallback', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    initI18n()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const connection = { serverUrl: 'http://127.0.0.1:8787', bearerToken: 'tok', gatewayVersion: 1 }

    // 1. Old gateway omitting memoryConsolidationEnabled -> fallback canConsolidate = true
    setStoreState({ capabilities: makeCapabilities(undefined) })
    let latestHook: ReturnType<typeof useMemory> | undefined
    function Probe() {
      latestHook = useMemory()
      return createElement(MemoryCenter, { enabled: true, connection, connected: true, ambientRevision: 0 })
    }
    await act(async () => { root.render(createElement(Probe)) })
    expect(latestHook?.canConsolidate).toBe(true)
    const consolidateBtn = () => [...container.querySelectorAll('button')].find((b) =>
      b.textContent === '立即整理' || b.textContent === 'Consolidate now') as HTMLButtonElement | undefined
    expect(consolidateBtn()?.disabled).toBe(false)

    // 2. Unconfigured gateway (memoryConsolidationEnabled: false) -> disabled button + localized hint + 0 POSTs even on direct handler call
    await act(async () => {
      setStoreState({ gatewayVersion: 2, capabilities: makeCapabilities(false) })
    })
    expect(latestHook?.canConsolidate).toBe(false)
    expect(consolidateBtn()?.disabled).toBe(true)
    expect(container.textContent).toContain('当前网关未启用记忆整理模型。')

    // Direct handler call must fire 0 POST requests
    await act(async () => { await latestHook?.consolidate() })
    expect(consolidateMemorySpy).not.toHaveBeenCalled()

    // Independent locale on another device / English UI
    await act(async () => { setLanguagePreference('en') })
    expect(consolidateBtn()?.disabled).toBe(true)
    expect(container.textContent).toContain('Memory consolidation is unavailable on this gateway.')

    await act(async () => { root.unmount() })
  })

  it('clears stale retry notice across true -> 503 -> false -> true reconnects and discards stale in-flight rejections', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    initI18n()
    setLanguagePreference('en')
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const connection = { serverUrl: 'http://127.0.0.1:8787', bearerToken: 'tok', gatewayVersion: 1 }

    setStoreState({ gatewayVersion: 1, capabilities: makeCapabilities(true) })
    await act(async () => {
      root.render(createElement(MemoryCenter, { enabled: true, connection, connected: true, ambientRevision: 0 }))
    })

    const consolidateBtn = () => [...container.querySelectorAll('button')].find((b) =>
      b.textContent === 'Consolidate now' || b.textContent === 'Consolidating…') as HTMLButtonElement | undefined

    // Trigger transient 503 error via real button click
    consolidateMemorySpy.mockRejectedValueOnce(new Error('503'))
    await act(async () => { consolidateBtn()?.click() })
    expect(consolidateMemorySpy).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('Unable to consolidate memories. Try again.')

    // Reconnect to unconfigured gateway (false) -> clears stale retry notice
    await act(async () => { setStoreState({ gatewayVersion: 2, capabilities: makeCapabilities(false) }) })
    expect(container.textContent).not.toContain('Unable to consolidate memories. Try again.')
    expect(container.textContent).toContain('Memory consolidation is unavailable on this gateway.')
    expect(consolidateBtn()?.disabled).toBe(true)

    // Reconnect back to configured gateway (true) -> old retry error must NOT reappear
    await act(async () => { setStoreState({ gatewayVersion: 3, capabilities: makeCapabilities(true) }) })
    expect(container.textContent).not.toContain('Unable to consolidate memories. Try again.')
    expect(container.textContent).not.toContain('Memory consolidation is unavailable on this gateway.')
    expect(consolidateBtn()?.disabled).toBe(false)

    // Stale in-flight rejection race: POST starts while true, capability flips to false before rejection settles
    const inflight = Promise.withResolvers<boolean>()
    consolidateMemorySpy.mockImplementationOnce(() => inflight.promise)
    await act(async () => { consolidateBtn()?.click() })
    expect(consolidateBtn()?.textContent).toBe('Consolidating…')

    await act(async () => { setStoreState({ gatewayVersion: 4, capabilities: makeCapabilities(false) }) })
    expect(consolidateBtn()?.textContent).toBe('Consolidate now')
    expect(consolidateBtn()?.disabled).toBe(true)

    await act(async () => {
      inflight.reject(new Error('late_503'))
      await Promise.resolve()
    })
    expect(container.textContent).not.toContain('Unable to consolidate memories. Try again.')

    // Even after flipping back to true, late rejection must not resurrect a notice
    await act(async () => { setStoreState({ gatewayVersion: 5, capabilities: makeCapabilities(true) }) })
    expect(container.textContent).not.toContain('Unable to consolidate memories. Try again.')

    await act(async () => { root.unmount() })
  })
})
