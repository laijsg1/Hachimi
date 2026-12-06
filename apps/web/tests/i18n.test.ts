// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enMessages } from '../src/framework/i18n/messages/en/index.ts'
import { zhCNMessages } from '../src/framework/i18n/messages/zh-CN/index.ts'
import {
  formatDate,
  formatDateTime,
  formatElapsedDuration,
  formatNumber,
  formatTime,
  isHeartbeatNotice,
  isWaitingDesktopLabel,
  translateDefaultTaskTitle,
  translatePermissionAction,
  translatePermissionTarget,
  translateProgressLabel,
} from '../src/framework/i18n/index.ts'
import type { DesktopRuntime } from '../src/framework/native/desktop-runtime.ts'

function extractPlaceholders(value: string): string[] {
  return [...value.matchAll(/\{\{(\w+)\}\}/gu)].map((match) => match[1]!).sort()
}

function setupBrowserEnv(options: {
  languages?: readonly string[]
  language?: string
  initialStorage?: Record<string, string>
  throwOnSetItem?: boolean
} = {}) {
  const storage = new Map<string, string>(Object.entries(options.initialStorage ?? {}))
  document.documentElement.lang = ''
  const mockStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (options.throwOnSetItem) throw new Error('QuotaExceededError')
      storage.set(key, value)
    },
    removeItem: (key: string) => {
      storage.delete(key)
    },
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('localStorage', mockStorage)
  Object.defineProperty(window, 'localStorage', { configurable: true, value: mockStorage })
  vi.stubGlobal('navigator', {
    languages: options.languages,
    language: options.language ?? '',
  })
  return { storage }
}

afterEach(() => {
  vi.doUnmock('../src/framework/sync/use-conversation.ts')
  vi.doUnmock('../src/product/RemotePairing.tsx')
  vi.restoreAllMocks()
  vi.resetModules()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
  document.documentElement.lang = ''
})

describe('i18n dictionary integrity', () => {
  it('keeps zh-CN and en keys, placeholders, and non-empty values in parity', () => {
    const zhKeys = Object.keys(zhCNMessages).sort()
    const enKeys = Object.keys(enMessages).sort()
    expect(enKeys).toEqual(zhKeys)

    for (const key of zhKeys as Array<keyof typeof zhCNMessages>) {
      const zhValue = zhCNMessages[key]
      const enValue = enMessages[key]
      expect(zhValue.trim().length, `empty zh-CN message for ${key}`).toBeGreaterThan(0)
      expect(enValue.trim().length, `empty en message for ${key}`).toBeGreaterThan(0)
      expect(extractPlaceholders(enValue), `placeholder mismatch for ${key}`).toEqual(extractPlaceholders(zhValue))
    }
  })
})

describe('i18n store, environment resolution, and persistence', () => {
  it('reads navigator.languages and falls back to navigator.language when empty', async () => {
    setupBrowserEnv({ languages: [], language: 'zh-TW' })
    const mod = await import('../src/framework/i18n/store.ts')
    expect(mod.readSystemLanguages()).toEqual(['zh-TW'])
    const snapshot = mod.initI18n()
    expect(snapshot.preference).toBe('system')
    expect(snapshot.locale).toBe('zh-CN')
    expect(document.documentElement.lang).toBe('zh-CN')

    vi.resetModules()
    setupBrowserEnv({ languages: ['', '   '], language: 'fr-FR' })
    const mod2 = await import('../src/framework/i18n/store.ts')
    expect(mod2.readSystemLanguages()).toEqual(['fr-FR'])
    expect(mod2.initI18n().locale).toBe('en')
    expect(document.documentElement.lang).toBe('en')
  })

  it('persists only to hachimi.language without touching hachimi.preferences', async () => {
    const prefsPayload = JSON.stringify({
      serverUrl: 'https://gateway.example.test',
      bearerToken: 'secret-token',
      theme: 'dark',
    })
    const { storage } = setupBrowserEnv({
      languages: ['en-US'],
      initialStorage: { 'hachimi.preferences': prefsPayload },
    })

    const mod = await import('../src/framework/i18n/store.ts')
    const initial = mod.initI18n()
    expect(initial.preference).toBe('system')
    expect(initial.locale).toBe('en')

    const listener = vi.fn()
    const unsubscribe = mod.subscribeI18n(listener)

    // Switching from 'system' to explicit 'en' on English OS changes preference and must notify subscribers
    const afterExplicitEn = mod.setLanguagePreference('en')
    expect(afterExplicitEn).not.toBe(initial)
    expect(afterExplicitEn.preference).toBe('en')
    expect(afterExplicitEn.locale).toBe('en')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(storage.get('hachimi.language')).toBe('en')
    expect(storage.get('hachimi.preferences')).toBe(prefsPayload)

    // Re-setting same preference must keep snapshot identity and not notify
    expect(mod.setLanguagePreference('en')).toBe(afterExplicitEn)
    expect(listener).toHaveBeenCalledTimes(1)

    // Switching to zh-CN updates snapshot, html lang, and translations
    const afterZh = mod.setLanguagePreference('zh-CN')
    expect(afterZh.locale).toBe('zh-CN')
    expect(document.documentElement.lang).toBe('zh-CN')
    expect(mod.t('settings.language.label')).toBe('语言')
    expect(storage.get('hachimi.language')).toBe('zh-CN')
    expect(storage.get('hachimi.preferences')).toBe(prefsPayload)

    unsubscribe()
  })

  it('handles storage write errors and invalid stored values safely', async () => {
    setupBrowserEnv({
      languages: ['zh-CN'],
      initialStorage: { 'hachimi.language': 'invalid-locale' },
      throwOnSetItem: true,
    })

    const mod = await import('../src/framework/i18n/store.ts')
    expect(mod.initI18n()).toMatchObject({ preference: 'system', locale: 'zh-CN' })
    const updated = mod.setLanguagePreference('en')
    expect(updated).toMatchObject({ preference: 'en', locale: 'en' })
    expect(document.documentElement.lang).toBe('en')
  })

  it('syncs via useLocale on languagechange, storage events, and desktop setLocale', async () => {
    const { storage } = setupBrowserEnv({ languages: ['en-US'] })
    const setLocale = vi.fn(async () => undefined)
    const desktopMock: DesktopRuntime = {
      isDesktop: true,
      startLocalGateway: vi.fn(),
      stopLocalGateway: vi.fn(),
      getLocalGatewayStatus: vi.fn(),
      readRemoteProfile: vi.fn(),
      writeRemoteProfile: vi.fn(),
      deleteRemoteProfile: vi.fn(),
      openExternalUrl: vi.fn(),
      setLocale,
    }
    vi.stubGlobal('__HACHIMI_DESKTOP_RUNTIME__', desktopMock)

    const { initI18n, useLocale } = await import('../src/framework/i18n/index.ts')
    initI18n()

    function LocaleHarness() {
      useLocale()
      return null
    }

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(LocaleHarness))
    })

    expect(document.documentElement.lang).toBe('en')
    expect(setLocale).toHaveBeenCalledWith('en')

    // Unrelated storage key must not trigger locale change
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'hachimi.preferences', newValue: '{}' }))
    })
    expect(document.documentElement.lang).toBe('en')

    // Cross-tab hachimi.language change must sync locale + html lang + desktop setLocale
    storage.set('hachimi.language', 'zh-CN')
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'hachimi.language', newValue: 'zh-CN' }))
    })
    expect(document.documentElement.lang).toBe('zh-CN')
    expect(setLocale).toHaveBeenLastCalledWith('zh-CN')

    // Reset back to system and fire languagechange
    storage.set('hachimi.language', 'system')
    vi.stubGlobal('navigator', { languages: ['ja-JP'], language: 'ja-JP' })
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'hachimi.language', newValue: 'system' }))
      window.dispatchEvent(new Event('languagechange'))
    })
    expect(document.documentElement.lang).toBe('en')

    vi.stubGlobal('navigator', { languages: ['zh-HK'], language: 'zh-HK' })
    await act(async () => {
      window.dispatchEvent(new Event('languagechange'))
    })
    expect(document.documentElement.lang).toBe('zh-CN')
    expect(setLocale).toHaveBeenLastCalledWith('zh-CN')

    await act(async () => {
      root.unmount()
    })
  })
})

describe('i18n formatters and cache isolation', () => {
  it('isolates Intl.DateTimeFormat cache across locales and timezones', () => {
    const instant = Date.UTC(2026, 5, 15, 16, 30, 0)
    const shanghaiZh = formatDateTime(instant, { locale: 'zh-CN', timeZone: 'Asia/Shanghai' })
    const shanghaiEn = formatDateTime(instant, { locale: 'en', timeZone: 'Asia/Shanghai' })
    const nyEn = formatDateTime(instant, { locale: 'en', timeZone: 'America/New_York' })

    expect(shanghaiZh).not.toBe(shanghaiEn)
    expect(shanghaiEn).not.toBe(nyEn)
    expect(formatDate(instant, { locale: 'en', timeZone: 'UTC' })).toContain('2026')
    expect(formatTime(instant, { locale: 'en', timeZone: 'UTC', preset: 'hm-24h' })).toBe('16:30')
    expect(formatNumber(12345, { locale: 'en' })).toBe('12,345')
    expect(formatElapsedDuration(65_000, 'zh-CN')).toBe('1 分 5 秒')
    expect(formatElapsedDuration(65_000, 'en')).toBe('1m 5s')
    expect(formatElapsedDuration(9_000, 'en')).toBe('9s')
  })
})

describe('server-text structured translators', () => {
  it('translates known server templates and preserves arbitrary free text', () => {
    expect(translateProgressLabel('正在查阅网页与资料…', 'en')).toBe('Checking web pages and sources…')
    expect(translateProgressLabel('仍在后台处理中 · 25s', 'en')).toBe('Still working in background · 25s')
    expect(translateProgressLabel('等待云电脑…', 'en')).toBe('Waiting for cloud desktop…')
    expect(translateProgressLabel('正在读取网页内容。', 'en')).toBe('Reading web page content.')
    expect(translateProgressLabel('正在查阅网页与资料…', 'zh-CN')).toBe('正在查阅网页与资料…')
    expect(translateProgressLabel('检查用户仓库中的 package.json 依赖', 'en')).toBe('检查用户仓库中的 package.json 依赖')

    expect(translatePermissionAction('执行命令', 'en')).toBe('Run command')
    expect(translatePermissionAction('自定义动作', 'en')).toBe('自定义动作')

    expect(translatePermissionTarget('工作区文件', 'en')).toBe('Workspace file')
    expect(
      translatePermissionTarget('涉及工具：GITHUB_CREATE_ISSUE、SLACK_POST\n这些工具可以修改外部应用的数据。', 'en'),
    ).toBe('Tools involved: GITHUB_CREATE_ISSUE, SLACK_POST\nThese tools can modify data in external apps.')
    expect(translatePermissionTarget('/Users/alice/secret/notes.txt', 'en')).toBe('/Users/alice/secret/notes.txt')

    expect(translateDefaultTaskTitle('后台任务', 'en')).toBe('Background task')
    expect(translateDefaultTaskTitle('请求', 'en')).toBe('Request')
    expect(translateDefaultTaskTitle('新任务', 'en')).toBe('New task')
    expect(translateDefaultTaskTitle('帮我总结今天的新闻', 'en')).toBe('帮我总结今天的新闻')

    expect(isWaitingDesktopLabel('等待云电脑…')).toBe(true)
    expect(isWaitingDesktopLabel('正在后台处理…')).toBe(false)
    expect(isHeartbeatNotice('正在后台处理中…')).toBe(true)
    expect(isHeartbeatNotice('正在后台处理…')).toBe(true)
    expect(isHeartbeatNotice('仍在后台处理中 · 15s')).toBe(true)
    expect(isHeartbeatNotice('正在读取网页内容。')).toBe(false)
  })
})

describe('ConnectionSettings language selector rendering', () => {
  it('renders Appearance language picker and switches locale immediately on selection', async () => {
    const { storage } = setupBrowserEnv({ languages: ['en-US'] })
    const { initI18n } = await import('../src/framework/i18n/store.ts')
    initI18n()

    vi.doMock('../src/framework/sync/use-conversation.ts', () => ({
      conversationActions: { switchMode: vi.fn(), setTheme: vi.fn(), installAgy: vi.fn(), openThread: vi.fn() },
      useConversation: () => ({
        status: 'unconfigured',
        preferences: { theme: 'system', serverUrl: '', bearerToken: '' },
        connection: { serverUrl: '', bearerToken: '' },
        isDesktop: false,
        runtimeMode: 'remote',
        localGateway: { running: false, agyPath: null },
        agyInstall: { pending: false },
        remoteProfile: null,
      }),
    }))
    vi.doMock('../src/product/RemotePairing.tsx', () => ({
      RemotePairing: () => null,
    }))

    const { ConnectionSettings } = await import('../src/product/ConnectionSettings.tsx')
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(ConnectionSettings))
    })

    expect(host.textContent).toContain('Appearance')
    expect(host.textContent).toContain('Language')
    const select = host.querySelector('select[aria-label="Language"]') as HTMLSelectElement | null
    expect(select).not.toBeNull()
    expect(select!.value).toBe('system')
    expect([...select!.options].map((opt) => ({ value: opt.value, text: opt.text }))).toEqual([
      { value: 'system', text: 'System' },
      { value: 'zh-CN', text: '简体中文' },
      { value: 'en', text: 'English' },
    ])

    await act(async () => {
      select!.value = 'zh-CN'
      select!.dispatchEvent(new Event('change', { bubbles: true }))
    })

    expect(storage.get('hachimi.language')).toBe('zh-CN')
    expect(document.documentElement.lang).toBe('zh-CN')
    expect(host.textContent).toContain('外观')
    expect(host.textContent).toContain('语言')
    const zhSelect = host.querySelector('select[aria-label="语言"]') as HTMLSelectElement | null
    expect(zhSelect).toBe(select)
    expect(zhSelect!.options[0]?.text).toBe('跟随系统')

    await act(async () => {
      root.unmount()
    })
  })
})

describe('Slice 2 locale integrations (Accept-Language, scanner, voice, reactive errors)', () => {
  it('attaches Accept-Language matching resolved locale on gateway and pairing requests', async () => {
    setupBrowserEnv({ languages: ['en-US'] })
    const { initI18n, setLanguagePreference } = await import('../src/framework/i18n/store.ts')
    initI18n()

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const { createGatewayTransport } = await import('../src/framework/sync/gateway-transport.ts')
    const { transport } = createGatewayTransport('https://gw.example.test', 'tok-1')

    await transport('health', {}, async (r: Response) => r.json())
    const firstHeaders = (fetchMock.mock.calls[0] as unknown as [URL, RequestInit])[1].headers as Headers
    expect(firstHeaders.get('Accept-Language')).toBe('en')

    setLanguagePreference('zh-CN')
    await transport('health', {}, async (r: Response) => r.json())
    const secondHeaders = (fetchMock.mock.calls[1] as unknown as [URL, RequestInit])[1].headers as Headers
    expect(secondHeaders.get('Accept-Language')).toBe('zh-CN')

    const { redeemPairingCode } = await import('../src/framework/sync/pairing-api.ts')
    await redeemPairingCode('https://gw.example.test', 'CODE123', 'My iPhone').catch(() => undefined)
    const pairingHeaders = (fetchMock.mock.calls[2] as unknown as [URL, RequestInit])[1].headers as Record<string, string>
    expect(pairingHeaders['Accept-Language']).toBe('zh-CN')

    setLanguagePreference('en')
    vi.stubGlobal('location', { hostname: '127.0.0.1' })
    const { localVpsProvisionAvailable } = await import('../src/framework/sync/vps-provision-api.ts')
    await localVpsProvisionAvailable(new AbortController().signal)
    const vpsHeaders = (fetchMock.mock.calls[3] as unknown as [URL, RequestInit])[1].headers as Record<string, string>
    expect(vpsHeaders['Accept-Language']).toBe('en')
  })

  it('passes localized cancelLabel when invoking native pairing scanner', async () => {
    setupBrowserEnv({ languages: ['en-US'] })
    const { initI18n, setLanguagePreference } = await import('../src/framework/i18n/store.ts')
    initI18n()

    const scanPairingCode = vi.fn(async () => ({ value: null }))
    vi.doMock('@capacitor/core', () => ({
      registerPlugin: () => ({ scanPairingCode }),
    }))
    const { scanNativePairingCode } = await import('../src/framework/native/pairing-scanner.ts')

    await scanNativePairingCode()
    expect(scanPairingCode).toHaveBeenLastCalledWith({ cancelLabel: 'Cancel' })

    setLanguagePreference('zh-CN')
    await scanNativePairingCode()
    expect(scanPairingCode).toHaveBeenLastCalledWith({ cancelLabel: '取消' })

    vi.doUnmock('@capacitor/core')
  })

  it('sets recognition.lang and utterance.lang from explicit speechLocale or navigator.language on system', async () => {
    setupBrowserEnv({ languages: ['fr-FR'], language: 'fr-FR' })
    const { initI18n, setLanguagePreference } = await import('../src/framework/i18n/store.ts')
    initI18n()

    const recognitions: Array<{ lang: string; start: () => void; abort: () => void }> = []
    class MockRecognition {
      lang = ''
      continuous = false
      interimResults = false
      onerror = null
      onend = null
      onresult = null
      start = vi.fn()
      abort = vi.fn()
      constructor() {
        recognitions.push(this)
      }
    }
    const spoken: Array<{ lang: string; text: string }> = []
    class MockUtterance {
      lang = ''
      onend = null
      onerror = null
      text: string
      constructor(text: string) {
        this.text = text
      }
    }
    vi.stubGlobal('SpeechRecognition', MockRecognition)
    vi.stubGlobal('SpeechSynthesisUtterance', MockUtterance)
    Object.defineProperty(window, 'SpeechRecognition', { configurable: true, value: MockRecognition })
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: { speak: (u: MockUtterance) => spoken.push({ lang: u.lang, text: u.text }), cancel: vi.fn() },
    })

    const { useVoice } = await import('../src/framework/voice/use-voice.ts')
    let controls: ReturnType<typeof useVoice> | null = null
    function Harness() {
      controls = useVoice(1, vi.fn())
      return null
    }
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    await act(async () => { root.render(createElement(Harness)) })

    // System preference uses navigator.language ('fr-FR')
    act(() => {
      controls!.start()
      controls!.speak?.('msg-1', 'Bonjour')
    })
    expect(recognitions[0]?.lang).toBe('fr-FR')
    expect(spoken[0]?.lang).toBe('fr-FR')

    // Explicit preference uses mapped speechLocale ('zh-CN' / 'en-US')
    setLanguagePreference('zh-CN')
    act(() => {
      controls!.cancel()
      controls!.start()
      controls!.speak?.('msg-2', '你好')
    })
    expect(recognitions.at(-1)?.lang).toBe('zh-CN')
    expect(spoken.at(-1)?.lang).toBe('zh-CN')

    await act(async () => { root.unmount() })
  })

  it('recomputes active store status and error messages immediately on language change', async () => {
    setupBrowserEnv({ languages: ['en-US'] })
    const { initI18n, setLanguagePreference } = await import('../src/framework/i18n/store.ts')
    initI18n()

    const { createConversationStore } = await import('../src/framework/sync/conversation-store.ts')
    const store = createConversationStore({
      isDesktop: true,
      startLocalGateway: vi.fn(),
      stopLocalGateway: vi.fn(),
      getLocalGatewayStatus: vi.fn(async () => {
        throw new Error('keychain unavailable')
      }),
      readRemoteProfile: vi.fn(async () => null),
      writeRemoteProfile: vi.fn(),
      deleteRemoteProfile: vi.fn(),
      openExternalUrl: vi.fn(),
    })
    await store.restoreCredentials()
    expect(store.snapshot().error).toBe(enMessages['errors.restoreLocalConnectionFailed'])

    setLanguagePreference('zh-CN')
    expect(store.snapshot().error).toBe(zhCNMessages['errors.restoreLocalConnectionFailed'])
  })
})
