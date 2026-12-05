import {
  browserStreamClientFrameSchema, desktopBrowserModeRequestSchema, desktopBrowserModeResponseSchema,
  desktopCapabilitiesSchema, desktopFocusRequestSchema, desktopFocusResponseSchema, desktopReleaseRequestSchema,
  desktopTicketRequestSchema, desktopTicketV2ResponseSchema, desktopViewsResponseSchema, projectFrameV1,
  v2CapabilitiesSchema, wsEphemeralFrameV2Schema, wsTicketSchema,
} from '../src/index.ts'

it('negotiates v2 while preserving strict legacy tickets', () => {
  const request = { mode: 'takeover', deviceId: 'phone' }
  const ticket = { ticket: 'one-use', expiresAtMs: 123 }
  const target = { scopeId: 'window', expectedOwnerId: 'worker', expectedIncarnation: 0 }
  expect(desktopTicketRequestSchema.parse(request)).toEqual(request)
  expect(desktopTicketRequestSchema.parse({ ...request, protocol: 2, ...target })).toMatchObject(target)
  expect(desktopTicketRequestSchema.safeParse({ ...request, protocol: 1 }).success).toBe(false)
  expect(wsTicketSchema.parse(ticket)).toEqual(ticket)
  const v2 = { ...ticket, scopeId: 'window', leaseId: 1, revision: 0 }
  expect(desktopTicketV2ResponseSchema.parse(v2)).toEqual(v2)
  expect(wsTicketSchema.safeParse(v2).success).toBe(false)
  expect(desktopTicketV2ResponseSchema.safeParse({ ...v2, leaseId: 0 }).success).toBe(false)
  const focus = { deviceId: 'phone', leaseId: 1, ...target, cutoverSeq: 1 }
  expect(desktopFocusRequestSchema.parse(focus)).toEqual(focus)
  for (const invalid of [{ scopeId: 'x'.repeat(129) }, { expectedOwnerId: '' }, { expectedIncarnation: -1 }, { cutoverSeq: 0 }]) {
    expect(desktopFocusRequestSchema.safeParse({ ...focus, ...invalid }).success).toBe(false)
  }
  expect(desktopFocusResponseSchema.parse({ ok: true, scopeId: 'window', revision: 4 })).toHaveProperty('ok', true)
  expect(desktopReleaseRequestSchema.safeParse({ deviceId: 'phone', leaseId: 0 }).success).toBe(false)
  expect(desktopReleaseRequestSchema.parse({ deviceId: 'phone' })).toEqual({ deviceId: 'phone' })
})

it('validates strict view snapshots and projects desktop notifications only to v2', () => {
  const view = { scopeId: 'main', label: '主浏览器', kind: 'main', ownerId: 'main', incarnation: 0,
    tabCount: 1, activeUrl: '', activeTitle: '', needsAttention: false, windowAlive: true, lastActiveAtMs: 0 }
  const snapshot = { views: [view], focusedScopeId: 'main', leaseId: null, controlledByDeviceId: null,
    state: 'none', cdpConnected: true, browserEpoch: 1, revision: 7 }
  expect(desktopViewsResponseSchema.parse(snapshot)).toEqual(snapshot)
  expect(desktopViewsResponseSchema.safeParse({ ...snapshot, views: [{ ...view, extra: 1 }] }).success).toBe(false)
  const frame = wsEphemeralFrameV2Schema.parse({ version: 2, kind: 'ephemeral', type: 'desktop.updated', revision: 7 })
  expect(projectFrameV1(frame)).toBeUndefined()
  expect(wsEphemeralFrameV2Schema.safeParse({ ...frame, revision: -1 }).success).toBe(false)
})

it('preserves strict v2CapabilitiesSchema and validates desktop capabilities and browser-mode schemas', () => {
  const validV2Caps = {
    desktopEnabled: true,
    desktopAutomationEnabled: true,
    attachmentsEnabled: true,
    voiceBrowserHint: false,
    modelConfig: null,
    thoughtLevelConfig: null,
    physicalWorkerSlots: 2,
    routerModelCoordinationEnabled: true,
    memoryEnabled: true,
    vaultStatus: 'ready',
    protocolVersions: [1, 2],
  }
  expect(v2CapabilitiesSchema.parse(validV2Caps)).toEqual(validV2Caps)
  expect(v2CapabilitiesSchema.safeParse({ ...validV2Caps, transport: 'screencast' }).success).toBe(false)

  expect(desktopCapabilitiesSchema.parse({
    transport: 'screencast',
    nativeWindowSupported: true,
    browserMode: 'headless',
  })).toEqual({
    transport: 'screencast',
    nativeWindowSupported: true,
    browserMode: 'headless',
  })
  expect(desktopCapabilitiesSchema.parse({
    transport: 'vnc',
    nativeWindowSupported: false,
  })).toEqual({
    transport: 'vnc',
    nativeWindowSupported: false,
  })
  expect(desktopCapabilitiesSchema.safeParse({
    transport: 'screencast',
    nativeWindowSupported: true,
    extra: 1,
  }).success).toBe(false)

  expect(desktopBrowserModeRequestSchema.parse({ mode: 'headed' })).toEqual({ mode: 'headed' })
  expect(desktopBrowserModeRequestSchema.safeParse({ mode: 'external' }).success).toBe(false)
  expect(desktopBrowserModeResponseSchema.parse({ mode: 'headless', browserEpoch: 2 })).toEqual({
    mode: 'headless',
    browserEpoch: 2,
  })

  expect(browserStreamClientFrameSchema.parse({ type: 'subscribe', scopeId: 'main', maxWidth: 1280, quality: 75 })).toMatchObject({
    type: 'subscribe',
    scopeId: 'main',
  })
  expect(browserStreamClientFrameSchema.parse({
    type: 'input',
    seq: 1,
    action: { kind: 'insert_text', text: '你好' },
  })).toMatchObject({ type: 'input', seq: 1 })
  expect(browserStreamClientFrameSchema.safeParse({
    type: 'input',
    seq: 2,
    action: { kind: 'mouse', type: 'mousePressed', x: Number.NaN, y: 10 },
  }).success).toBe(false)
})
