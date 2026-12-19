// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AmbientSourceGrant, WatchItem } from '@hachimi/protocol'
import { setLanguagePreference } from '../src/framework/i18n/store.ts'
import { AmbientAccountGrant } from '../src/product/AmbientAccountGrant.tsx'
import { AmbientInviteCard } from '../src/product/AmbientInviteCard.tsx'
import { AmbientWatchesSection } from '../src/product/AmbientWatchesSection.tsx'
import { ComposioAppsPanel } from '../src/product/ComposioAppsPanel.tsx'

function chatGrantFixture(overrides: Partial<AmbientSourceGrant> = {}): AmbientSourceGrant {
  return {
    id: 'chat-grant-1111-4111-8111-111111111111',
    connectorKind: 'chat',
    accountId: 'chat-acct-1111-4111-8111-111111111111',
    label: '对话记录',
    grantedReadTools: [],
    scopeHint: '从你的日常对话中自动提炼持续关注的公开主题。',
    grantGeneration: 3,
    intervalMs: 900_000,
    enabled: true,
    lastSyncAtMs: null,
    lastStatus: 'ready',
    canRestrict: false,
    ...overrides,
  }
}

function composioGrantFixture(overrides: Partial<AmbientSourceGrant> = {}): AmbientSourceGrant {
  return {
    id: 'gmail-grant-2222-4222-8222-222222222222',
    connectorKind: 'composio',
    accountId: 'gmail-acct-2222-4222-8222-222222222222',
    label: 'Work Gmail',
    grantedReadTools: ['GMAIL_FETCH_EMAILS'],
    scopeHint: '只读最近邮件。',
    grantGeneration: 1,
    intervalMs: 900_000,
    enabled: true,
    lastSyncAtMs: null,
    lastStatus: 'ready',
    canRestrict: false,
    ...overrides,
  }
}

function watchFixture(overrides: Partial<WatchItem> = {}): WatchItem {
  return {
    id: 'watch-1111-4111-8111-111111111111',
    sourceGrantId: 'chat-grant-1111-4111-8111-111111111111',
    kind: 'pain_point_watch',
    title: 'Rust 1.88 发布动态',
    entityKind: 'topic',
    entityId: 'rust-release',
    queryTemplate: 'public_search',
    resolvedPublicQuery: 'https://hn.algolia.com/api/v1/search?query=Rust+1.88',
    publicSearchQuery: 'Rust 1.88 release notes',
    approvalStatus: 'approved',
    status: 'watching',
    origin: 'chat_fast',
    nextCheckAtMs: 1_700_000_000_000,
    lastCheckedAtMs: null,
    expiresAtMs: 1_800_000_000_000,
    ...overrides,
  }
}

function ambientModelStub(grants: AmbientSourceGrant[]) {
  return {
    data: { activeHours: '全天', grants, watches: [] },
    busy: false,
    error: false,
    conflict: false,
    feedbackByKey: {},
    refresh: vi.fn(),
    retry: vi.fn(),
    dismissFeedback: vi.fn(),
    run: vi.fn(),
  }
}

function composioAppsModelStub() {
  return {
    data: {
      configured: true,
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
      toolkits: [],
      pending: false,
      failed: false,
      error: '',
      retry: vi.fn(),
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  setLanguagePreference('zh-CN')
  document.body.innerHTML = ''
})

describe('Built-in chat discovery UI and third-party filtering', () => {
  it('excludes connectorKind=chat from ComposioAppsPanel, AmbientAccountGrant, and AmbientInviteCard', async () => {
    setLanguagePreference('zh-CN')
    const chatGrant = chatGrantFixture({ lastStatus: 'invited', label: '内置对话来源' })
    const gmailGrant = composioGrantFixture({ label: 'Research Gmail' })

    const composioHtml = renderToStaticMarkup(createElement(ComposioAppsPanel, {
      model: composioAppsModelStub(),
      ambient: ambientModelStub([chatGrant, gmailGrant]),
    }))
    expect(composioHtml).toContain('Research Gmail')
    expect(composioHtml).not.toContain('内置对话来源')
    expect(composioHtml).not.toContain(chatGrant.scopeHint)

    const onlyChatHtml = renderToStaticMarkup(createElement(ComposioAppsPanel, {
      model: composioAppsModelStub(),
      ambient: ambientModelStub([chatGrant]),
    }))
    expect(onlyChatHtml).not.toContain('已连接应用')
    expect(onlyChatHtml).not.toContain('内置对话来源')

    const grantHtml = renderToStaticMarkup(createElement(AmbientAccountGrant, {
      model: ambientModelStub([chatGrant]),
      grant: chatGrant,
    }))
    expect(grantHtml).toBe('')

    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/ambient') {
        return new Response(JSON.stringify({
          activeHours: '全天',
          grants: [chatGrant, composioGrantFixture({ lastStatus: 'invited', label: 'Invite Gmail' })],
          watches: [],
        }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }))

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(AmbientInviteCard, {
        connection: { serverUrl: 'http://127.0.0.1:9971', bearerToken: 'tok-invite-chat' },
        revision: 1,
        connected: true,
        viewingHistory: false,
      }))
    })
    await vi.waitFor(() => expect(host.textContent).toContain('Invite Gmail'))
    expect(host.textContent).not.toContain('内置对话来源')
    await act(async () => { root.unmount() })
    host.remove()
  })

  it('renders chat discovery toggle, toggles pause/enable with grantGeneration, and displays source badges and public queries', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    setLanguagePreference('zh-CN')

    const chatGrantId = 'chat-grant-1111-4111-8111-111111111111'
    const gmailGrantId = 'gmail-grant-2222-4222-8222-222222222222'
    let currentEnabled = true
    let currentGeneration = 3
    const patchCalls: Array<{ path: string; body: unknown }> = []
    const approveCalls: Array<{ path: string; body: unknown }> = []
    const deleteCalls: string[] = []
    const getUrls: string[] = []

    let watches: WatchItem[] = [
      watchFixture({
        id: 'watch-chat-approved',
        sourceGrantId: chatGrantId,
        title: 'WebGPU 浏览器支持进展',
        publicSearchQuery: 'WebGPU browser support 2026',
        approvalStatus: 'approved',
        origin: 'chat_fast',
      }),
      watchFixture({
        id: 'watch-gmail-approved-url-only',
        sourceGrantId: gmailGrantId,
        title: 'arXiv 论文更新',
        resolvedPublicQuery: 'https://export.arxiv.org/api/query?id_list=2511.04321',
        publicSearchQuery: undefined,
        approvalStatus: 'approved',
        origin: 'connector',
      }),
      watchFixture({
        id: 'watch-pending',
        sourceGrantId: gmailGrantId,
        title: '待审批主题',
        resolvedPublicQuery: 'https://api.github.com/repos/acme/demo/releases/latest',
        publicSearchQuery: undefined,
        approvalStatus: 'pending_approval',
        origin: 'connector',
      }),
    ]

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const path = url.pathname
      if (path === '/api/ambient') {
        getUrls.push(url.pathname + url.search)
        return new Response(JSON.stringify({
          activeHours: '全天',
          grants: [
            chatGrantFixture({
              id: chatGrantId,
              enabled: currentEnabled,
              lastStatus: currentEnabled ? 'ready' : 'paused',
              grantGeneration: currentGeneration,
            }),
            composioGrantFixture({ id: gmailGrantId, label: 'Work Gmail' }),
          ],
          watches,
        }), { status: 200 })
      }
      if (init?.method === 'PATCH' && path === `/api/ambient/sources/${chatGrantId}`) {
        const body = JSON.parse(String(init.body)) as { action: string; grantGeneration: number }
        patchCalls.push({ path, body })
        currentEnabled = body.action === 'enable'
        currentGeneration += 1
        return new Response(null, { status: 204 })
      }
      if (init?.method === 'POST' && path.startsWith('/api/ambient/watches/')) {
        approveCalls.push({ path, body: JSON.parse(String(init.body)) })
        watches = watches.map((item) => item.id === 'watch-pending' ? { ...item, approvalStatus: 'approved' } : item)
        return new Response(null, { status: 204 })
      }
      if (init?.method === 'DELETE' && path.startsWith('/api/ambient/watches/')) {
        deleteCalls.push(path)
        const targetId = path.split('/').pop()
        watches = watches.filter((item) => item.id !== targetId)
        return new Response(null, { status: 204 })
      }
      return new Response('{}', { status: 404 })
    }))

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(AmbientWatchesSection, {
        connection: { serverUrl: 'http://127.0.0.1:9972', bearerToken: 'tok-watches-chat' },
        connected: true,
        revision: 1,
      }))
    })

    await vi.waitFor(() => expect(host.textContent).toContain('对话记录自动发现'))
    expect(getUrls[0]).toBe('/api/ambient?v=2')

    const toggle = () => host.querySelector('button[role="switch"]') as HTMLButtonElement | null
    expect(toggle()?.getAttribute('aria-checked')).toBe('true')
    expect(host.textContent).toContain('已开启')
    expect(host.textContent).toContain('从你的日常对话中自动提炼持续关注的公开主题。')

    // Source badges & public query visibility
    const items = [...host.querySelectorAll('li')]
    expect(items).toHaveLength(3)
    expect(items[0]?.textContent).toContain('对话记录')
    expect(items[0]?.textContent).toContain('公开检索词')
    expect(items[0]?.textContent).toContain('WebGPU browser support 2026')
    expect(items[0]?.querySelector('code')?.textContent).toBe('WebGPU browser support 2026')

    // Raw URL resolvedPublicQuery on an approved watch without publicSearchQuery is NOT displayed
    expect(items[1]?.textContent).toContain('Work Gmail')
    expect(items[1]?.textContent).not.toContain('公开检索词')
    expect(items[1]?.querySelector('code')).toBeNull()

    // Pending approval watch preserves approval block
    expect(items[2]?.textContent).toContain('Work Gmail')
    expect(items[2]?.textContent).toContain('批准公开查询')

    // Toggle chat discovery off (pause)
    await act(async () => { toggle()!.click() })
    await vi.waitFor(() => expect(toggle()?.getAttribute('aria-checked')).toBe('false'))
    expect(patchCalls[0]).toEqual({
      path: `/api/ambient/sources/${chatGrantId}`,
      body: { action: 'pause', grantGeneration: 3 },
    })
    expect(host.textContent).toContain('已暂停')

    // Toggle chat discovery back on (enable) with updated grantGeneration
    await act(async () => { toggle()!.click() })
    await vi.waitFor(() => expect(toggle()?.getAttribute('aria-checked')).toBe('true'))
    expect(patchCalls[1]).toEqual({
      path: `/api/ambient/sources/${chatGrantId}`,
      body: { action: 'enable', grantGeneration: 4 },
    })
    expect(host.textContent).toContain('已开启')

    // Approve pending watch
    const approveBtn = [...items[2]!.querySelectorAll('button')].find((btn) => btn.textContent?.includes('批准公开查询'))!
    await act(async () => { approveBtn.click() })
    await vi.waitFor(() => expect(approveCalls).toHaveLength(1))
    expect(approveCalls[0]).toEqual({
      path: '/api/ambient/watches/watch-pending',
      body: { resolvedPublicQuery: 'https://api.github.com/repos/acme/demo/releases/latest' },
    })

    // Dismiss first watch
    const firstDismiss = [...host.querySelectorAll('li')[0]!.querySelectorAll('button')]
      .find((btn) => btn.textContent?.includes('取消追踪'))!
    await act(async () => { firstDismiss.click() })
    await vi.waitFor(() => expect(host.querySelectorAll('li')).toHaveLength(2))
    expect(deleteCalls).toEqual(['/api/ambient/watches/watch-chat-approved'])

    // Verify English locale rendering as well
    await act(async () => { setLanguagePreference('en') })
    await vi.waitFor(() => expect(host.textContent).toContain('Auto-discover from conversations'))
    expect(host.textContent).toContain('Enabled')

    await act(async () => { root.unmount() })
    host.remove()
  })

  it('falls back to localized description when chatGrant.scopeHint is empty and uses chat origin fallback badge', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    setLanguagePreference('en')

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/ambient') {
        return new Response(JSON.stringify({
          activeHours: 'All day',
          grants: [chatGrantFixture({ enabled: false, lastStatus: 'paused', scopeHint: '' })],
          watches: [watchFixture({
            sourceGrantId: 'missing-grant-id',
            origin: 'chat_dream',
            publicSearchQuery: undefined,
            resolvedPublicQuery: 'local LLM quantization benchmarks',
          })],
        }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }))

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(AmbientWatchesSection, {
        connection: { serverUrl: 'http://127.0.0.1:9973', bearerToken: 'tok-en-fallback' },
        connected: true,
        revision: 1,
      }))
    })

    await vi.waitFor(() => expect(host.textContent).toContain('Auto-discover from conversations'))
    expect(host.textContent).toContain('Paused')
    expect(host.textContent).toContain('Automatically discover public topics and updates worth following from your conversations')
    expect(host.textContent).toContain('Conversations')
    expect(host.textContent).toContain('Public query')
    expect(host.textContent).toContain('local LLM quantization benchmarks')

    await act(async () => { root.unmount() })
    host.remove()
  })
})
