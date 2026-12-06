import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { syncI18nFromEnvironment } from '../src/framework/i18n/index.ts'
import {
  cancelDesktopWait, fetchDesktopViews, fetchDesktopWaits, focusDesktopView,
  openDesktop, openDesktopV2, releaseDesktop, resumeDesktop,
} from '../src/framework/sync/desktop-connection.ts'

beforeEach(() => {
  vi.stubGlobal('navigator', { languages: ['zh-CN'], language: 'zh-CN' })
  syncI18nFromEnvironment()
})

afterEach(() => {
  vi.unstubAllGlobals()
  syncI18nFromEnvironment()
})

it('negotiates tickets, targets the selected identity and releases the captured lease on the same gateway', async () => {
  const connection = { serverUrl: 'https://gateway.example', bearerToken: 'device-token' }
  const worker = { scopeId: crypto.randomUUID(), expectedOwnerId: crypto.randomUUID(), expectedIncarnation: 3 }
  const snapshot = { views: [], focusedScopeId: 'main', leaseId: null, controlledByDeviceId: null,
    state: 'none', cdpConnected: true, browserEpoch: 2, revision: 4 }
  const ticket = { ticket: 'one-use', expiresAtMs: 100 }
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockResolvedValueOnce(Response.json(ticket))
    .mockResolvedValueOnce(Response.json({ ...ticket, scopeId: worker.scopeId, leaseId: 9, revision: 5 }))
    .mockResolvedValueOnce(Response.json({ ok: true, scopeId: 'main', revision: 6 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', fetch)
  expect(await fetchDesktopViews(connection)).toEqual(snapshot)
  expect(await openDesktop(connection, 'view')).toBe('wss://gateway.example/ws/vnc?ticket=one-use')
  const opened = await openDesktopV2(connection, 'takeover', worker)
  expect(opened).toEqual({ url: 'wss://gateway.example/ws/vnc?ticket=one-use', mode: 'takeover', leaseId: 9, scopeId: worker.scopeId, revision: 5, transport: 'vnc' })
  const target = { scopeId: 'main', expectedOwnerId: 'main', expectedIncarnation: 0, leaseId: 9, cutoverSeq: 2 }
  expect(await focusDesktopView(connection, target)).toEqual({ ok: true, scopeId: 'main', revision: 6 })
  await releaseDesktop(connection, opened.leaseId)
  const requests = fetch.mock.calls.map(([url, options]) => ({
    path: new URL(String(url)).pathname, method: options?.method,
    body: typeof options?.body === 'string' ? JSON.parse(options.body) as unknown : undefined,
  }))
  const deviceId = expect.any(String)
  expect(requests).toEqual([
    { path: '/api/desktop/views', method: 'GET', body: undefined },
    { path: '/api/desktop/ticket', method: 'POST', body: { mode: 'view', deviceId } },
    { path: '/api/desktop/ticket', method: 'POST', body: { protocol: 2, mode: 'takeover', deviceId, ...worker } },
    { path: '/api/desktop/focus', method: 'POST', body: { deviceId, ...target } },
    { path: '/api/desktop/release', method: 'POST', body: { deviceId, leaseId: 9 } },
  ])
})

it('rejects a takeover response that cannot be safely released', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ ticket: 'new', expiresAtMs: 10, scopeId: 'main', revision: 1 })))
  await expect(openDesktopV2({ serverUrl: 'https://gateway.example', bearerToken: 'token' }, 'takeover')).rejects.toThrow('缺少租约')
})

it('fetches, resumes, releases-with-resume, and cancels desktop takeover waits', async () => {
  const connection = { serverUrl: 'https://gateway.example', bearerToken: 'device-token' }
  const wait = {
    id: crypto.randomUUID(),
    scopeId: 'chain:abc',
    sessionId: 'primary',
    title: '登录网站',
    reason: 'login_required' as const,
    summary: '需要完成人工登录',
    createdAtMs: 10,
    expiresAtMs: 1000,
  }
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ waits: [wait], revision: 3 }))
    .mockResolvedValueOnce(Response.json({ ok: true, resumed: true, turnId: 'turn-2' }))
    .mockResolvedValueOnce(Response.json({ ok: true, resumed: true, turnId: 'turn-3' }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', fetch)

  expect(await fetchDesktopWaits(connection)).toEqual({ waits: [wait], revision: 3 })
  expect(await resumeDesktop(connection, { waitId: wait.id, scopeId: wait.scopeId })).toEqual({ ok: true, resumed: true, turnId: 'turn-2' })
  expect(await releaseDesktop(connection, 9, wait.id)).toEqual({ ok: true, resumed: true, turnId: 'turn-3' })
  await cancelDesktopWait(connection, wait.id)

  const requests = fetch.mock.calls.map(([url, options]) => ({
    path: new URL(String(url)).pathname,
    method: options?.method,
    body: typeof options?.body === 'string' ? JSON.parse(options.body) as unknown : undefined,
  }))
  expect(requests).toEqual([
    { path: '/api/desktop/waits', method: 'GET', body: undefined },
    { path: '/api/desktop/resume', method: 'POST', body: { deviceId: expect.any(String), waitId: wait.id, scopeId: wait.scopeId } },
    { path: '/api/desktop/release', method: 'POST', body: { deviceId: expect.any(String), leaseId: 9, resumeWaitId: wait.id } },
    { path: '/api/desktop/waits/cancel', method: 'POST', body: { waitId: wait.id } },
  ])
})
