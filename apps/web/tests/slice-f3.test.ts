import { createElement, createRef } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { syncI18nFromEnvironment } from '../src/framework/i18n/index.ts'

const iosBrowserOpen = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('@capacitor/core', () => ({
  registerPlugin: () => ({ open: iosBrowserOpen }),
}))

import { canPreviewImage, prepareAttachment, uploadType } from '../src/framework/components/attachment-files.ts'
import { scheduleKeyboardFocusRestore, VncKeyboard, vncKeys } from '../src/framework/components/VncKeyboard.tsx'
import type { DesktopRuntime } from '../src/framework/native/desktop-runtime.ts'
import { prepareOAuthWindow } from '../src/framework/native/oauth-window.ts'
import { appsApi } from '../src/framework/sync/apps-api.ts'
import { automationApi } from '../src/framework/sync/automation-api.ts'
import { deliverDownload } from '../src/framework/sync/use-download.ts'
import { AppOAuth } from '../src/product/AppConnectorControls.tsx'
import { ComposioAppsPanel } from '../src/product/ComposioAppsPanel.tsx'

beforeEach(() => {
  vi.stubGlobal('navigator', { languages: ['zh-CN'], language: 'zh-CN' })
  syncI18nFromEnvironment()
})

afterEach(() => {
  vi.unstubAllGlobals()
  syncI18nFromEnvironment()
})

describe('Slice F3 shell and interaction fixes', () => {
  it('routes OAuth authorization through openExternalUrl on Mac Tauri and iPhone Capacitor', async () => {
    const desktopOpen = vi.fn(async () => undefined)
    vi.stubGlobal('__HACHIMI_DESKTOP_RUNTIME__', {
      isDesktop: true,
      startLocalGateway: vi.fn(),
      stopLocalGateway: vi.fn(),
      getLocalGatewayStatus: vi.fn(),
      readRemoteProfile: vi.fn(),
      writeRemoteProfile: vi.fn(),
      deleteRemoteProfile: vi.fn(),
      openExternalUrl: desktopOpen,
    } satisfies DesktopRuntime)
    const windowOpen = vi.fn()
    vi.stubGlobal('open', windowOpen)

    const macTarget = prepareOAuthWindow()
    expect(await macTarget.open('https://connect.composio.dev/link/123')).toBe(true)
    expect(desktopOpen).toHaveBeenCalledWith('https://connect.composio.dev/link/123')
    expect(await macTarget.open('http://insecure.example/oauth')).toBe(false)
    expect(windowOpen).not.toHaveBeenCalled()

    vi.unstubAllGlobals()
    iosBrowserOpen.mockClear()
    vi.stubGlobal('open', windowOpen)
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
    })
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' })

    const iosTarget = prepareOAuthWindow()
    expect(await iosTarget.open('https://connect.composio.dev/link/456')).toBe(true)
    expect(iosBrowserOpen).toHaveBeenCalledWith({ url: 'https://connect.composio.dev/link/456' })
    expect(windowOpen).not.toHaveBeenCalled()
  })

  it('renders inline OAuth authorize buttons instead of target=_blank links', () => {
    const appOauthHtml = renderToStaticMarkup(createElement(AppOAuth, {
      busy: false,
      start: async () => undefined,
      complete: async () => undefined,
    }))
    expect(appOauthHtml).toContain('启动 OAuth')
    expect(appOauthHtml).not.toContain('target="_blank"')

    const composioHtml = renderToStaticMarkup(createElement(ComposioAppsPanel, {
      model: {
        data: {
          configured: false,
          catalogUnlocked: true,
          managedBroker: true,
          firstToolkit: 'gmail',
          accounts: [],
          budget: { bytes: 0, limit: 48000 },
        },
        error: '',
        busy: false,
        locked: false,
        manualLinks: new Map(),
        setManualLink: vi.fn(),
        clearManualLink: vi.fn(),
        run: vi.fn(),
        reload: vi.fn(),
        catalog: {
          query: '',
          setQuery: vi.fn(),
          toolkits: [{ slug: 'github', name: 'GitHub', managedAuth: true }],
          pending: false,
          failed: false,
          error: '',
          retry: vi.fn(),
        },
      },
    }))
    expect(composioHtml).toContain('连接')
    expect(composioHtml).not.toContain('target="_blank"')
  })

  it('hides ambient grant controls on disconnected Composio account cards', () => {
    const accountId = '22222222-2222-4222-8222-222222222222'
    const ambient = {
      data: {
        activeHours: '全天',
        grants: [{
          id: '11111111-1111-4111-8111-111111111111',
          connectorKind: 'composio' as const,
          accountId,
          label: 'Fuzz Slack',
          grantedReadTools: ['SLACK_LIST_MESSAGES'],
          scopeHint: 'Slack 本人参与的频道和私信中的近期消息。',
          grantGeneration: 2,
          intervalMs: 900_000,
          enabled: false,
          lastSyncAtMs: null,
          lastStatus: 'revoked' as const,
          canRestrict: false,
        }],
        watches: [],
      },
      busy: false,
      error: false,
      conflict: false,
      feedback: null,
      feedbackByKey: {},
      refresh: vi.fn(),
      retry: vi.fn(),
      dismissFeedback: vi.fn(),
      run: vi.fn(),
    }

    for (const managedBroker of [true, false]) {
      const html = renderToStaticMarkup(createElement(ComposioAppsPanel, {
        model: {
          data: {
            configured: !managedBroker,
            keyLast4Hint: managedBroker ? undefined : '1234',
            catalogUnlocked: true,
            managedBroker,
            firstToolkit: 'slack',
            accounts: [{
              id: accountId,
              label: 'Fuzz Slack',
              toolkit: 'slack',
              status: 'reconnect_required',
              tools: [],
            }],
            budget: { bytes: 0, limit: 48000 },
          },
          error: '',
          busy: false,
          locked: false,
          manualLinks: new Map(),
          setManualLink: vi.fn(),
          clearManualLink: vi.fn(),
          run: vi.fn(),
          reload: vi.fn(),
          catalog: {
            query: '',
            setQuery: vi.fn(),
            toolkits: [],
            pending: false,
            failed: false,
            error: '',
            retry: vi.fn(),
          },
        },
        ambient,
      }))
      expect(html).toContain('Fuzz Slack')
      expect(html).toContain('需重连')
      expect(html).not.toContain('数据源感知')
      expect(html).not.toContain('批准只读感知（含历史回扫）')
    }
  })

  it('wires MCP server actions and Heartbeat toggle API requests', async () => {
    const calls: { path: string; method?: string; body?: object }[] = []
    const mcpRow = {
      id: '11111111-1111-4111-8111-111111111111',
      label: 'Custom MCP',
      endpoint: 'https://mcp.example/mcp',
      enabled: false,
      hasCredential: false,
      status: 'draft' as const,
      tools: [],
    }
    const api = appsApi(async (path, options) => {
      calls.push({ path, method: options?.method, body: options?.body })
      if (path.endsWith('/oauth/start')) {
        return { authorizeUrl: 'https://oauth.example/auth', state: 'a'.repeat(43), expiresAtMs: Date.now() + 60_000 }
      }
      return mcpRow
    })
    await api.testServer(mcpRow.id)
    await api.startServerOauth(mcpRow.id)
    await api.removeServer(mcpRow.id)
    expect(calls).toEqual([
      { path: 'apps/mcp/' + mcpRow.id + '/test', method: 'POST', body: undefined },
      { path: 'apps/mcp/' + mcpRow.id + '/oauth/start', method: 'POST', body: undefined },
      { path: 'apps/mcp/' + mcpRow.id, method: 'DELETE', body: undefined },
    ])

    const autoCalls: { path: string; method?: string; body?: object }[] = []
    const autoApi = automationApi(async (path, options) => {
      autoCalls.push({ path, method: options?.method, body: options?.body })
      return {
        status: 'off_by_user',
        userEnabled: false,
        pauseReason: null,
        activeHours: { startMinute: 480, endMinute: 1320, timeZone: 'Asia/Shanghai' },
        intervalMs: 1_800_000,
        dailyLimit: 24,
        callsToday: 0,
        errorLimit: 3,
        errors: 0,
        lastCheck: null,
        lastCheckAtMs: null,
        activeTasksSummary: [],
      }
    })
    const updated = await autoApi.setHeartbeatEnabled(false)
    expect(updated.userEnabled).toBe(false)
    expect(autoCalls).toEqual([{ path: 'heartbeat', method: 'PATCH', body: { userEnabled: false } }])
  })

  it('renders VNC keyboard open/close, Tab, and Paste controls and restores focus in microtask', async () => {
    const closedHtml = renderToStaticMarkup(createElement(VncKeyboard, {
      sendKey: () => undefined,
      disabled: false,
      open: false,
      onOpenChange: () => undefined,
      inputRef: createRef<HTMLTextAreaElement>(),
    }))
    expect(closedHtml).toContain('唤起键盘')
    expect(closedHtml).toContain('Tab')
    expect(closedHtml).toContain('粘贴')
    expect(closedHtml).not.toContain('键盘已唤起')

    const openHtml = renderToStaticMarkup(createElement(VncKeyboard, {
      sendKey: () => undefined,
      disabled: false,
      open: true,
      onOpenChange: () => undefined,
      inputRef: createRef<HTMLTextAreaElement>(),
    }))
    expect(openHtml).toContain('收起键盘')
    expect(openHtml).toContain('键盘已唤起')

    const focus = vi.fn()
    const target = { focus } as unknown as HTMLTextAreaElement
    vi.stubGlobal('document', { activeElement: null })
    scheduleKeyboardFocusRestore({ current: target }, () => true)
    await Promise.resolve()
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })

    focus.mockClear()
    scheduleKeyboardFocusRestore({ current: target }, () => false)
    await Promise.resolve()
    expect(focus).not.toHaveBeenCalled()

    expect(vncKeys('pass\t1\n')).toEqual([112, 97, 115, 115, 9, 49, 0xff0d])
  })

  it('returns saved path from desktop deliverDownload and handles HEIC compression and fallback', async () => {
    vi.stubGlobal('__HACHIMI_DESKTOP_RUNTIME__', {
      isDesktop: true,
      saveDownloadFile: vi.fn(async () => '/Users/demo/Downloads/.env.example'),
      startLocalGateway: vi.fn(),
      stopLocalGateway: vi.fn(),
      getLocalGatewayStatus: vi.fn(),
      readRemoteProfile: vi.fn(),
      writeRemoteProfile: vi.fn(),
      deleteRemoteProfile: vi.fn(),
      openExternalUrl: vi.fn(),
    } satisfies DesktopRuntime)
    const saved = await deliverDownload(new Blob(['KEY=1']), '.env.example', new AbortController().signal)
    expect(saved).toBe('/Users/demo/Downloads/.env.example')

    const smallHeic = new File([new Uint8Array(64)], 'photo.heic', { type: '' })
    expect(uploadType(smallHeic)).toBe('image/heic')

    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:heic'), revokeObjectURL: vi.fn() })
    vi.stubGlobal('Image', class {
      src = ''
      naturalWidth = 2000
      naturalHeight = 1500
      decode = vi.fn(async () => { throw new Error('cannot decode heic') })
    })
    expect(await canPreviewImage(new File([new Uint8Array(64)], 'photo.heic', { type: 'image/heic' }))).toBe(false)

    const largeHeic = new File([new Uint8Array(3 * 1024 * 1024 + 16)], 'big.heic', { type: 'image/heic' })
    await expect(prepareAttachment(largeHeic, new AbortController().signal)).rejects.toThrow('文件大小超限')

    vi.stubGlobal('Image', class {
      src = ''
      naturalWidth = 2000
      naturalHeight = 1500
      decode = vi.fn(async () => undefined)
    })
    vi.stubGlobal('document', {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({ fillStyle: '', fillRect: vi.fn(), drawImage: vi.fn() }),
        toBlob: (cb: (blob: Blob | null) => void) => cb(new Blob([new Uint8Array(128)], { type: 'image/jpeg' })),
      }),
    })
    expect(await canPreviewImage(new File([new Uint8Array(64)], 'photo.heic', { type: 'image/heic' }))).toBe(true)
    const compressed = await prepareAttachment(largeHeic, new AbortController().signal)
    expect(compressed.type).toBe('image/jpeg')
    expect(compressed.name).toBe('big.jpg')
  })
})
