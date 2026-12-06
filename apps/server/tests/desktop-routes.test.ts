import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import {
  desktopFocusResponseSchema, desktopTicketV2ResponseSchema, desktopViewFocusResponseSchema,
  desktopViewsResponseSchema, wsTicketSchema,
} from '@hachimi/protocol'
import { expect, it, vi } from 'vitest'
import { createRestHandler } from '../src/http/rest.ts'
import { createAuth } from '../src/services/auth.ts'
import { createDesktopLease } from '../src/services/desktop-lease.ts'
import type { Gateway } from '../src/services/gateway.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'

it('routes legacy and scoped requests and publishes lease changes only to v2 subscribers', async () => {
  const auth = createAuth('owner')
  const events = createGatewayEvents()
  const legacyEvents = vi.fn()
  const updates = vi.fn()
  events.subscribe(legacyEvents, 'active', () => true, 1)
  events.subscribe(updates, 'active', () => true, 2)
  const desktop = createDesktopLease({ host: '127.0.0.1', port: 5901 }, {
    onStateChanged: revision => events.ephemeral({ type: 'desktop.updated', revision }),
  })
  const handler = createRestHandler({ auth, desktop } as Gateway)
  async function request(path: string, body?: object, token = 'owner') {
    const req = new IncomingMessage(new Socket())
    req.url = '/api/desktop/' + path
    req.method = body ? 'POST' : 'GET'
    req.headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
    if (body) req.push(Buffer.from(JSON.stringify(body)))
    req.push(null)
    const res = new ServerResponse(req)
    const finished = Promise.withResolvers<void>()
    const end = vi.spyOn(res, 'end').mockImplementation(() => { finished.resolve(); return res })
    handler(req, res)
    await finished.promise
    const raw: unknown = end.mock.calls[0]?.[0]
    return { status: res.statusCode, data: typeof raw === 'string' ? JSON.parse(raw) as unknown : undefined }
  }

  try {
    expect((await request('views', undefined, 'revoked')).status).toBe(401)
    const device = { deviceId: 'phone' }
    const takeover = { ...device, mode: 'takeover' }
    const legacy = await request('ticket', takeover)
    expect(legacy.status).toBe(200)
    expect(wsTicketSchema.parse(legacy.data)).toEqual(legacy.data)
    expect((await request('release', device)).status).toBe(204)
    const ticket = desktopTicketV2ResponseSchema.parse((await request('ticket', { ...takeover, scopeId: 'main' })).data)
    expect(ticket.leaseId).toBeGreaterThan(0)
    expect((await request('release', device)).status).toBe(409)
    const grant = desktop.consume(ticket.ticket)
    if (grant?.mode !== 'takeover') throw new Error('Expected takeover ticket')
    const gate = { isOpen: () => true, open: vi.fn(), close: vi.fn(), releaseHeldInputs: vi.fn(),
      latestCutover: vi.fn(() => 0), awaitCutoverMarker: vi.fn(async () => true), drainServerFence: async () => 'ok' as const }
    grant.attach(vi.fn(), { gate })
    const focus = { ...device, scopeId: 'main', leaseId: grant.leaseId, expectedOwnerId: 'main', expectedIncarnation: 0, cutoverSeq: 1 }
    expect((await request('focus', { ...focus, deviceId: 'other' })).status).toBe(409)
    const focused = await request('focus', focus)
    expect(focused.status).toBe(200)
    const result = desktopFocusResponseSchema.parse(focused.data)
    expect(gate.awaitCutoverMarker).toHaveBeenCalledWith(1, expect.any(Number))
    const views = await request('views')
    expect(views.status).toBe(200)
    expect(desktopViewsResponseSchema.parse(views.data)).toMatchObject({ state: 'connected', leaseId: grant.leaseId,
      focusedScopeId: result.scopeId, revision: result.revision, views: [{ kind: 'main' }] })
    expect(updates).toHaveBeenLastCalledWith({ version: 2, kind: 'ephemeral', type: 'desktop.updated', revision: result.revision })
    expect(legacyEvents).not.toHaveBeenCalled()
    expect((await request('release', { ...device, leaseId: grant.leaseId })).status).toBe(204)
    expect((await request('views')).data).toMatchObject({ leaseId: null })
    const paired = { id: 'paired-device', kind: 'device' as const, name: 'Phone', role: 'device' as const }
    vi.spyOn(auth, 'authenticate').mockReturnValue(paired)
    vi.spyOn(auth, 'active').mockImplementation(id => id === paired.id)
    const next = desktopTicketV2ResponseSchema.parse((await request('ticket', { ...takeover, protocol: 2 })).data)
    expect(next.leaseId).toBeGreaterThan(grant.leaseId)
    expect((await request('release', { ...device, leaseId: grant.leaseId })).status).toBe(204)
    expect((await request('views')).data).toMatchObject({ leaseId: next.leaseId, controlledByDeviceId: paired.id })
    const focusV2 = vi.spyOn(desktop, 'focusV2').mockResolvedValueOnce({ ok: false, status: 503, error: 'desktop_focus_failed' })
    const target = { scopeId: crypto.randomUUID(), expectedOwnerId: crypto.randomUUID(), expectedIncarnation: 7 }
    const failed = await request('focus', { ...focus, ...target, leaseId: next.leaseId })
    expect(failed).toEqual({ status: 503, data: { error: 'desktop_focus_failed' } })
    expect(focusV2).toHaveBeenCalledWith(expect.objectContaining({ principalId: paired.id, deviceId: paired.id,
      targetScopeId: target.scopeId, expectedOwnerId: target.expectedOwnerId, expectedIncarnation: 7, leaseId: next.leaseId, cutoverSeq: 1 }))
    expect(desktopTicketV2ResponseSchema.parse((await request('ticket', { ...device, mode: 'view', protocol: 2 })).data)).not.toHaveProperty('leaseId')

    // Read-only view-focus fails with 409 while takeover lease is active, and succeeds after release without creating a lease.
    expect((await request('view-focus', { scopeId: 'main' })).status).toBe(409)
    expect((await request('release', { ...device, leaseId: next.leaseId })).status).toBe(204)
    const viewFocused = await request('view-focus', { scopeId: 'main', expectedOwnerId: 'main', expectedIncarnation: 0 })
    expect(viewFocused.status).toBe(200)
    expect(desktopViewFocusResponseSchema.parse(viewFocused.data)).toMatchObject({ ok: true, scopeId: 'main' })
    expect((await request('views')).data).toMatchObject({ leaseId: null, state: 'none', focusedScopeId: 'main' })
    expect((await request('capabilities')).data).toEqual({ transport: 'vnc', nativeWindowSupported: false, browserMode: 'external' })
    expect((await request('browser-mode', { mode: 'headless' })).status).toBe(404)
  } finally { desktop.close() }
})
