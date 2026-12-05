import { z } from 'zod'

export const desktopModeSchema = z.enum(['view', 'takeover'])
export const desktopDeviceSchema = z.strictObject({ deviceId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u) })
const scopeId = z.string().min(1).max(128)
const counter = z.number().int().min(0)
const targetIdentity = { expectedOwnerId: scopeId.optional(), expectedIncarnation: counter.optional() }
const leaseId = z.number().int().positive()

export const desktopTicketRequestSchema = desktopDeviceSchema.extend({
  mode: desktopModeSchema, protocol: z.literal(2).optional(), scopeId: scopeId.optional(), ...targetIdentity,
})
export const desktopViewSchema = z.strictObject({
  scopeId, label: z.string(), kind: z.enum(['main', 'worker']), ownerId: z.string().min(1),
  incarnation: counter, tabCount: counter, activeUrl: z.string(), activeTitle: z.string(),
  needsAttention: z.boolean(), windowAlive: z.boolean(), lastActiveAtMs: counter,
})
export const desktopViewsResponseSchema = z.strictObject({
  views: z.array(desktopViewSchema), focusedScopeId: z.string().min(1), leaseId: z.number().int().nullable(),
  controlledByDeviceId: z.string().nullable(),
  state: z.enum(['none', 'acquiring', 'ticketed', 'consumed', 'connected', 'switching', 'grace']),
  cdpConnected: z.boolean(), browserEpoch: counter, revision: counter,
})
export const desktopTicketV2ResponseSchema = z.strictObject({
  ticket: z.string().min(1), expiresAtMs: z.number().int().positive(),
  leaseId: leaseId.optional(), scopeId: z.string().min(1), revision: counter,
})
export const desktopFocusRequestSchema = desktopDeviceSchema.extend({
  leaseId, scopeId, ...targetIdentity, cutoverSeq: z.number().int().positive().optional(),
})
export const desktopFocusResponseSchema = z.strictObject({ ok: z.literal(true), scopeId: z.string().min(1), revision: counter })
export const desktopReleaseRequestSchema = desktopDeviceSchema.extend({
  leaseId: leaseId.optional(),
  resumeWaitId: z.uuid().optional(),
})
export const desktopTakeoverReasonSchema = z.enum([
  'login_required',
  'human_verification',
  'mfa_or_hardware_key',
  'manual_interaction',
])
export const desktopTakeoverWaitSchema = z.strictObject({
  id: z.string().min(1),
  scopeId,
  sessionId: z.string().min(1),
  title: z.string(),
  reason: desktopTakeoverReasonSchema,
  summary: z.string().nullable(),
  createdAtMs: counter,
  expiresAtMs: counter,
})
export const desktopWaitsResponseSchema = z.strictObject({
  waits: z.array(desktopTakeoverWaitSchema),
  revision: counter,
})
export const desktopResumeRequestSchema = desktopDeviceSchema.extend({
  waitId: z.uuid(),
  scopeId,
})
export const desktopResumeResponseSchema = z.strictObject({
  ok: z.literal(true),
  resumed: z.boolean(),
  turnId: z.string().min(1).optional(),
})
export const desktopCancelWaitRequestSchema = z.strictObject({
  waitId: z.uuid(),
})
export const capabilitiesSchema = z.strictObject({ desktopEnabled: z.boolean() })

export const desktopTransportSchema = z.enum(['vnc', 'screencast'])
export const desktopBrowserModeSchema = z.enum(['headless', 'headed', 'external'])
export const desktopCapabilitiesSchema = z.strictObject({
  transport: desktopTransportSchema,
  nativeWindowSupported: z.boolean(),
  browserMode: desktopBrowserModeSchema.optional(),
})
export const desktopBrowserModeRequestSchema = z.strictObject({ mode: z.enum(['headless', 'headed']) })
export const desktopBrowserModeResponseSchema = z.strictObject({
  mode: desktopBrowserModeSchema,
  browserEpoch: counter,
})

const mouseButtonSchema = z.enum(['none', 'left', 'middle', 'right'])
export const humanInputActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('mouse'),
    type: z.enum(['mousePressed', 'mouseReleased', 'mouseMoved']),
    x: z.number().finite(),
    y: z.number().finite(),
    button: mouseButtonSchema.optional(),
    clickCount: z.number().int().min(0).max(10).optional(),
    modifiers: counter.optional(),
    buttons: counter.optional(),
  }),
  z.strictObject({
    kind: z.literal('wheel'),
    x: z.number().finite(),
    y: z.number().finite(),
    deltaX: z.number().finite(),
    deltaY: z.number().finite(),
    modifiers: counter.optional(),
  }),
  z.strictObject({
    kind: z.literal('key'),
    type: z.enum(['keyDown', 'keyUp', 'rawKeyDown']),
    key: z.string().optional(),
    code: z.string().optional(),
    text: z.string().optional(),
    unmodifiedText: z.string().optional(),
    windowsVirtualKeyCode: z.number().int().optional(),
    nativeVirtualKeyCode: z.number().int().optional(),
    modifiers: counter.optional(),
    autoRepeat: z.boolean().optional(),
    isKeypad: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('ime_composition'),
    text: z.string(),
    selectionStart: counter.optional(),
    selectionEnd: counter.optional(),
  }),
  z.strictObject({
    kind: z.literal('insert_text'),
    text: z.string(),
  }),
  z.strictObject({
    kind: z.literal('copy'),
  }),
  z.strictObject({
    kind: z.literal('navigate'),
    url: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal('back'),
  }),
  z.strictObject({
    kind: z.literal('reload'),
    ignoreCache: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('select_inspect'),
    x: z.number().finite(),
    y: z.number().finite(),
  }),
  z.strictObject({
    kind: z.literal('select_set'),
    x: z.number().finite(),
    y: z.number().finite(),
    values: z.array(z.string()),
  }),
])

export const browserStreamClientFrameSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('subscribe'),
    scopeId,
    maxWidth: z.number().int().min(200).max(2560).optional(),
    maxHeight: z.number().int().min(200).max(2560).optional(),
    quality: z.number().int().min(10).max(95).optional(),
  }),
  z.strictObject({
    type: z.literal('input'),
    seq: counter,
    action: humanInputActionSchema,
  }),
])

export type DesktopMode = z.infer<typeof desktopModeSchema>
export type DesktopView = z.infer<typeof desktopViewSchema>
export type DesktopViewsResponse = z.infer<typeof desktopViewsResponseSchema>
export type DesktopFocusRequest = z.infer<typeof desktopFocusRequestSchema>
export type DesktopTicketRequest = z.infer<typeof desktopTicketRequestSchema>
export type DesktopTransport = z.infer<typeof desktopTransportSchema>
export type DesktopBrowserMode = z.infer<typeof desktopBrowserModeSchema>
export type DesktopCapabilities = z.infer<typeof desktopCapabilitiesSchema>
export type DesktopBrowserModeRequest = z.infer<typeof desktopBrowserModeRequestSchema>
export type DesktopBrowserModeResponse = z.infer<typeof desktopBrowserModeResponseSchema>
export type HumanInputAction = z.infer<typeof humanInputActionSchema>
export type BrowserStreamClientFrame = z.infer<typeof browserStreamClientFrameSchema>
export type DesktopTakeoverReason = z.infer<typeof desktopTakeoverReasonSchema>
export type DesktopTakeoverWait = z.infer<typeof desktopTakeoverWaitSchema>
export type DesktopWaitsResponse = z.infer<typeof desktopWaitsResponseSchema>
export type DesktopResumeRequest = z.infer<typeof desktopResumeRequestSchema>
export type DesktopResumeResponse = z.infer<typeof desktopResumeResponseSchema>
export type DesktopCancelWaitRequest = z.infer<typeof desktopCancelWaitRequestSchema>
