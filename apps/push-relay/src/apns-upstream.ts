import { object, string } from './json.ts'

const maxApnsPayloadBytes = 4096
const apnsTimeoutMs = 6000
const maxApnsResponseBytes = 1024

const deviceTokenPattern = /^(?:[a-fA-F0-9]{2}){16,256}$/u
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const routingIdPattern = /^[A-Za-z0-9_-]{1,128}$/u
const reasonPattern = /^[A-Za-z]{1,64}$/u

const allowedTopLevelKeys = new Set(['deviceToken', 'apnsId', 'expiration', 'payload'])
const allowedPayloadKeys = new Set(['aps', 'body'])
const allowedApsKeys = new Set(['alert', 'sound', 'thread-id'])
const allowedAlertKeys = new Set(['title', 'body'])
const allowedBodyKeys = new Set(['kind', 'sessionId', 'permissionId', 'runId', 'turnId', 'taskSessionId'])
const allowedKinds = new Set(['permission', 'done', 'scheduled_reminder', 'ambient', 'heartbeat'])

const appleOrigins = {
  production: 'https://api.push.apple.com',
  sandbox: 'https://api.sandbox.push.apple.com',
} as const

export type ApnsEnvironment = keyof typeof appleOrigins

export type ValidatedPushRequest = {
  deviceToken: string
  apnsId?: string
  expiration?: number
  serializedPayload: string
}

export type ValidatePushResult =
  | { ok: true; request: ValidatedPushRequest }
  | { ok: false; status: 400 | 413; error: 'invalid_payload' | 'payload_too_large' }

export type ApnsSendInput = ValidatedPushRequest & {
  origin: string
  topic: string
  jwt: string
  signal?: AbortSignal
}

export type ApnsUpstreamResult = {
  status: number
  reason: string
}

export type SendApns = (input: ApnsSendInput) => Promise<ApnsUpstreamResult>

export class ApnsUnreachableError extends Error {
  constructor() {
    super('apns_unreachable')
  }
}

function hasOnlyAllowedKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return false
  }
  return true
}

function optionalRoutingId(record: Record<string, unknown>, key: string): string | undefined | null {
  const raw = record[key]
  if (raw === undefined) return undefined
  const value = string(raw)
  if (!value || !routingIdPattern.test(value)) return null
  return value
}

export function validatePushRequest(raw: unknown): ValidatePushResult {
  const fail = (): ValidatePushResult => ({ ok: false, status: 400, error: 'invalid_payload' })

  const root = object(raw)
  if (!root || !hasOnlyAllowedKeys(root, allowedTopLevelKeys)) return fail()

  const rawToken = string(root.deviceToken)
  if (!rawToken || !deviceTokenPattern.test(rawToken)) return fail()
  const deviceToken = rawToken.toLowerCase()

  let apnsId: string | undefined
  if (root.apnsId !== undefined) {
    const rawId = string(root.apnsId)
    if (!rawId || !uuidPattern.test(rawId)) return fail()
    apnsId = rawId.toLowerCase()
  }

  let expiration: number | undefined
  if (root.expiration !== undefined) {
    if (typeof root.expiration !== 'number' || !Number.isSafeInteger(root.expiration) || root.expiration < 0) {
      return fail()
    }
    expiration = root.expiration
  }

  const payload = object(root.payload)
  if (!payload || !hasOnlyAllowedKeys(payload, allowedPayloadKeys)) return fail()

  const aps = object(payload.aps)
  if (!aps || !hasOnlyAllowedKeys(aps, allowedApsKeys)) return fail()

  const alert = object(aps.alert)
  if (!alert || !hasOnlyAllowedKeys(alert, allowedAlertKeys)) return fail()
  const title = string(alert.title)
  const bodyText = string(alert.body)
  if (!title || title.trim().length === 0 || title.length > 256) return fail()
  if (!bodyText || bodyText.trim().length === 0 || bodyText.length > 1024) return fail()

  if (aps.sound !== undefined && aps.sound !== 'default') return fail()
  const threadId = optionalRoutingId(aps, 'thread-id')
  if (threadId === null) return fail()

  const cleanAps: {
    alert: { title: string; body: string }
    sound?: 'default'
    'thread-id'?: string
  } = {
    alert: { title, body: bodyText },
  }
  if (aps.sound === 'default') cleanAps.sound = 'default'
  if (threadId !== undefined) cleanAps['thread-id'] = threadId

  let cleanBody: Record<string, string> | undefined
  if (payload.body !== undefined) {
    const rawBody = object(payload.body)
    if (!rawBody || !hasOnlyAllowedKeys(rawBody, allowedBodyKeys)) return fail()
    const kind = string(rawBody.kind)
    if (!kind || !allowedKinds.has(kind)) return fail()
    const sessionId = string(rawBody.sessionId)
    if (!sessionId || !routingIdPattern.test(sessionId)) return fail()
    const permissionId = optionalRoutingId(rawBody, 'permissionId')
    const runId = optionalRoutingId(rawBody, 'runId')
    const turnId = optionalRoutingId(rawBody, 'turnId')
    const taskSessionId = optionalRoutingId(rawBody, 'taskSessionId')
    if (permissionId === null || runId === null || turnId === null || taskSessionId === null) return fail()

    cleanBody = { kind, sessionId }
    if (permissionId !== undefined) cleanBody.permissionId = permissionId
    if (runId !== undefined) cleanBody.runId = runId
    if (turnId !== undefined) cleanBody.turnId = turnId
    if (taskSessionId !== undefined) cleanBody.taskSessionId = taskSessionId
  }

  const serializedPayload = JSON.stringify(cleanBody ? { aps: cleanAps, body: cleanBody } : { aps: cleanAps })
  if (new TextEncoder().encode(serializedPayload).byteLength > maxApnsPayloadBytes) {
    return { ok: false, status: 413, error: 'payload_too_large' }
  }

  return {
    ok: true,
    request: {
      deviceToken,
      ...(apnsId !== undefined && { apnsId }),
      ...(expiration !== undefined && { expiration }),
      serializedPayload,
    },
  }
}

export function resolveApnsOrigin(env: ApnsEnvironment, overrideOrigin?: string): string {
  const trimmed = overrideOrigin?.trim()
  if (trimmed) {
    const parsed = URL.parse(trimmed)
    if (!parsed || parsed.origin !== trimmed || !['https:', 'http:'].includes(parsed.protocol)
      || parsed.username || parsed.password) {
      throw new Error('invalid_apns_origin')
    }
    return parsed.origin
  }
  return appleOrigins[env]
}

export function readApnsReason(rawBody: string): string {
  if (!rawBody) return ''
  try {
    const parsed = object(JSON.parse(rawBody))
    const reason = parsed ? string(parsed.reason) : undefined
    return reason && reasonPattern.test(reason) ? reason : ''
  } catch {
    return ''
  }
}

export function buildApnsHeaders(input: ApnsSendInput): Record<string, string> {
  return {
    authorization: `bearer ${input.jwt}`,
    'apns-topic': input.topic,
    'apns-push-type': 'alert',
    'apns-priority': '10',
    'content-type': 'application/json',
    ...(input.apnsId !== undefined && { 'apns-id': input.apnsId }),
    ...(input.expiration !== undefined && { 'apns-expiration': String(input.expiration) }),
  }
}

async function readBoundedText(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string> {
  if (!body) return ''
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let total = 0
  let out = ''
  try {
    while (total < maxBytes) {
      const chunk = await reader.read()
      if (chunk.done) break
      const remaining = maxBytes - total
      const slice = chunk.value.byteLength > remaining ? chunk.value.subarray(0, remaining) : chunk.value
      total += slice.byteLength
      out += decoder.decode(slice, { stream: true })
      if (total >= maxBytes) break
    }
    return out + decoder.decode()
  } finally {
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export async function sendApnsFetch(input: ApnsSendInput): Promise<ApnsUpstreamResult> {
  const timeout = AbortSignal.timeout(apnsTimeoutMs)
  const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout
  let response: Response
  try {
    response = await fetch(`${input.origin}/3/device/${input.deviceToken}`, {
      method: 'POST',
      headers: buildApnsHeaders(input),
      body: input.serializedPayload,
      redirect: 'manual',
      signal,
    })
  } catch {
    throw new ApnsUnreachableError()
  }
  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel().catch(() => undefined)
    throw new ApnsUnreachableError()
  }
  const text = await readBoundedText(response.body, maxApnsResponseBytes).catch(() => '')
  return {
    status: response.status,
    reason: readApnsReason(text),
  }
}
