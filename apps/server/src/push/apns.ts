import { createPrivateKey, sign } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import { connect } from 'node:http2'
import type { ClientHttp2Session } from 'node:http2'
import { createOutboundHttp } from '../security/outbound-http.ts'
import type { OutboundHttp } from '../security/outbound-http.ts'
import { pushPayload } from './payload.ts'
import type { PushNotification } from './payload.ts'

export type ApnsCredentials = { keyId: string; teamId: string; privateKey: string }
export type ApnsResult = { status: number; reason: string }

const refreshMs = 50 * 60_000
const production = 'https://api.push.apple.com'
const sandbox = 'https://api.sandbox.push.apple.com'

export function validateLocalApnsUrl(url: string) {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/u.exec(url)
  if (!match || Number(match[1]) > 65535) throw new Error('隔离模式仅接受 http://127.0.0.1:<port> APNs 替身')
  return url
}

export function createApnsJwt(credentials: ApnsCredentials) {
  const key: KeyObject = createPrivateKey(credentials.privateKey)
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('APNs 密钥必须使用 P-256')
  }
  let cached: { token: string; issuedAt: number } | undefined
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const header = encode({ alg: 'ES256', kid: credentials.keyId })
  return {
    get(now: number) {
      if (cached && now >= cached.issuedAt && now - cached.issuedAt < refreshMs) return cached.token
      const claims = encode({ iss: credentials.teamId, iat: Math.floor(now / 1000) })
      const input = header + '.' + claims
      const signature = sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' })
      const token = input + '.' + signature.toString('base64url')
      cached = { token, issuedAt: now }
      return token
    },
    invalidate(token: string) {
      if (cached?.token === token) cached = undefined
    },
  }
}

type ApnsOptions = { topic: string; credentials?: ApnsCredentials } & (
  { mode: 'isolated'; url: string } | { mode: 'production' | 'sandbox'; credentials: ApnsCredentials }
)

export function createApnsClient(options: ApnsOptions, clock = Date.now, outbound: OutboundHttp = createOutboundHttp()) {
  const host = options.mode === 'isolated' ? validateLocalApnsUrl(options.url)
    : options.mode === 'sandbox' ? sandbox : production
  const jwt = options.credentials && createApnsJwt(options.credentials)
  let session: ClientHttp2Session | undefined

  function connection() {
    if (session && !session.closed && !session.destroyed) return session
    const current = connect(host)
    session = current
    current.on('error', () => current.destroy())
    current.on('goaway', () => current.close())
    current.once('close', () => { if (session === current) session = undefined })
    return current
  }

  async function send(token: string, notification: PushNotification, signal: AbortSignal, canSend?: () => boolean) {
    const { id, expiresAtMs } = notification
    const payload = pushPayload(notification)
    if (!payload) return { status: 413, reason: 'PayloadTooLarge' }
    const body: string = payload
    function fence() {
      if (canSend && !canSend()) throw new Error('ambient_inactive')
    }
    async function request(authorization?: string) {
      fence()
      const path = '/3/device/' + encodeURIComponent(token)
      const headers = {
        'apns-topic': options.topic, 'apns-push-type': 'alert', 'apns-priority': '10',
        'apns-id': id, 'content-type': 'application/json',
        ...(expiresAtMs !== undefined && { 'apns-expiration': String(Math.floor(expiresAtMs / 1000)) }),
        ...(authorization && { authorization: 'bearer ' + authorization }),
      }
      if (options.mode === 'isolated') return sendRequest(connection(), { ...headers, ':method': 'POST', ':path': path }, body, signal)
      const response = await outbound(new URL(path, host).href, { http2: true, method: 'POST', headers, body, signal, beforeSend: () => { fence(); return undefined } })
      return { status: response.status, reason: readReason(response.body.toString('utf8', 0, 1024)) }
    }
    signal.throwIfAborted()
    const authorization = jwt?.get(clock())
    const result = await request(authorization)
    if (result.status !== 403 || !jwt || !authorization) return result
    jwt.invalidate(authorization)
    signal.throwIfAborted()
    const replacement = jwt.get(clock())
    const retried = await request(replacement)
    if (retried.status === 403) jwt.invalidate(replacement)
    return retried
  }

  return { send, close() { session?.destroy() } }
}

function sendRequest(session: ClientHttp2Session, headers: Record<string, string>, body: string, signal: AbortSignal) {
  return new Promise<ApnsResult>((resolve, reject) => {
    signal.throwIfAborted()
    const stream = session.request(headers, { signal })
    let status = 0
    let response = ''
    stream.setEncoding('utf8')
    stream.on('response', (headers) => { status = headers[':status'] ?? 0 })
    stream.on('data', (chunk: string) => {
      if (response.length < 1024) response = (response + chunk).slice(0, 1024)
    })
    stream.once('error', reject)
    stream.once('close', () => reject(new Error('APNs stream closed')))
    stream.once('end', () => {
      if (!status) return reject(new Error('APNs response missing'))
      resolve({ status, reason: readReason(response) })
    })
    stream.end(body)
  })
}

function readReason(body: string) {
  try {
    const value: unknown = JSON.parse(body)
    if (typeof value === 'object' && value && 'reason' in value && typeof value.reason === 'string'
      && /^[A-Za-z]{1,64}$/u.test(value.reason)) return value.reason
  } catch {
    return ''
  }
  return ''
}

export type ApnsClient = Pick<ReturnType<typeof createApnsClient>, 'send' | 'close'>
