import { createApnsJwtSigner } from './apns-jwt.ts'
import {
  ApnsUnreachableError,
  resolveApnsOrigin,
  sendApnsFetch,
  validatePushRequest,
  type ApnsEnvironment,
  type SendApns,
} from './apns-upstream.ts'
import type { PushStore } from './db/store-types.ts'
import { StoreUnavailableError } from './db/store-types.ts'
import { BodyLimitError, object, readJson } from './json.ts'
import type { RateLimiter, RateLimiters, TimingSafeEqual } from './worker-types.ts'

const tokenPattern = /^Bearer ([a-f0-9]{64})$/iu
const maxBodyBytes = 8 * 1024
const defaultTopic = 'com.hachimiagent.app'
const defaultMaxDailyDevicePushes = 500
const defaultMaxDailyGlobalPushes = 25_000
const allowedRequestHeaders = new Set(['authorization', 'content-type', 'x-broker-registration-token'])

export type HandlerOptions = {
  store: PushStore
  timingSafeEqual: TimingSafeEqual
  apnsKeyId?: string
  apnsTeamId?: string
  apnsPrivateKey?: string
  apnsTopic?: string
  apnsEnv?: string
  apnsOrigin?: string
  maxDailyDevicePushes?: number
  maxDailyGlobalPushes?: number
  registrationClosed?: boolean
  registrationToken?: string
  allowedOrigins?: ReadonlySet<string>
  rateLimiters?: RateLimiters
  sendApns?: SendApns
  now?: () => number
}

class HttpError extends Error {
  readonly status: number
  readonly retryAfter?: string

  constructor(status: number, code: string, retryAfter?: string) {
    super(code)
    this.status = status
    this.retryAfter = retryAfter
  }
}

function json(data: unknown, status = 200, headers?: Record<string, string>) {
  return Response.json(data, { status, headers })
}

function errorResponse(code: string, status: number, headers?: Record<string, string>) {
  return json({ error: code }, status, headers)
}

async function checkRateLimit(limiter: RateLimiter | undefined, key: string) {
  if (!limiter) return
  const result = await limiter.limit({ key })
  if (!result.success) throw new HttpError(429, 'rate_limited', '60')
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function digest(value: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))))
}

async function jsonBody(request: Request, optional = false): Promise<Record<string, unknown>> {
  if (optional && !request.body) return {}
  const length = request.headers.get('content-length')
  const encoding = request.headers.get('content-encoding')
  if (optional && length === '0' && !request.headers.get('transfer-encoding') && (!encoding || encoding.toLowerCase() === 'identity')) {
    await request.body?.cancel()
    return {}
  }
  const contentType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (encoding && encoding.toLowerCase() !== 'identity') {
    throw new HttpError(415, 'unsupported_media_type')
  }
  if (optional && !contentType) {
    const reader = request.body!.getReader()
    try {
      const first = await reader.read()
      if (first.done || first.value.byteLength === 0) {
        const next = first.done ? first : await reader.read()
        if (next.done) return {}
      }
    } finally {
      void reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
    throw new HttpError(415, 'unsupported_media_type')
  }
  if (contentType !== 'application/json') {
    throw new HttpError(415, 'unsupported_media_type')
  }
  if (length !== null && (!/^\d+$/u.test(length) || Number(length) > maxBodyBytes)) {
    throw new HttpError(413, 'body_too_large')
  }
  try {
    const body = object(await readJson(request.body, maxBodyBytes))
    if (body) return body
  } catch (cause) {
    if (cause instanceof BodyLimitError) throw new HttpError(413, 'body_too_large')
  }
  throw new HttpError(400, 'invalid_json')
}

function preflight(request: Request, method: string): Response {
  const requested = request.headers.get('access-control-request-headers')
  const headers = requested?.split(',').map((name) => name.trim().toLowerCase()) ?? []
  if (request.headers.get('access-control-request-method') !== method ||
      headers.some((name) => !allowedRequestHeaders.has(name))) {
    return errorResponse('cors_preflight_denied', 403)
  }
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-methods': method,
      'access-control-allow-headers': 'authorization, content-type, x-broker-registration-token',
    },
  })
}

function withHeaders(response: Response, origin?: string): Response {
  response.headers.set('cache-control', 'no-store')
  response.headers.set('x-content-type-options', 'nosniff')
  response.headers.set('vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers')
  if (origin) response.headers.set('access-control-allow-origin', origin)
  return response
}

function routeMethodForPath(path: string): string | undefined {
  if (path === '/health') return 'GET'
  if (path === '/v1/installations') return 'POST'
  if (path === '/v1/push') return 'POST'
  return undefined
}

function parseApnsEnv(raw: string | undefined): ApnsEnvironment | undefined {
  const trimmed = raw?.trim() || 'production'
  if (trimmed === 'production' || trimmed === 'sandbox') return trimmed
  return undefined
}

export function createHandler(options: HandlerOptions) {
  const nowFn = options.now ?? (() => Date.now())
  const maxDailyDevicePushes = options.maxDailyDevicePushes ?? defaultMaxDailyDevicePushes
  const maxDailyGlobalPushes = options.maxDailyGlobalPushes ?? defaultMaxDailyGlobalPushes
  const sendApns = options.sendApns ?? sendApnsFetch

  const keyId = options.apnsKeyId?.trim() || undefined
  const teamId = options.apnsTeamId?.trim() || undefined
  const privateKey = options.apnsPrivateKey?.trim() || undefined
  const topic = options.apnsTopic?.trim() || defaultTopic
  const parsedEnv = parseApnsEnv(options.apnsEnv)
  const envLabel = parsedEnv ?? (options.apnsEnv?.trim() || 'invalid')

  let resolvedOrigin: string | undefined
  if (parsedEnv) {
    try {
      resolvedOrigin = resolveApnsOrigin(parsedEnv, options.apnsOrigin)
    } catch {
      resolvedOrigin = undefined
    }
  }

  const configured = Boolean(keyId && teamId && privateKey && parsedEnv && resolvedOrigin)
  const signer = keyId && teamId && privateKey
    ? createApnsJwtSigner({ keyId, teamId, privateKey })
    : undefined

  function clientIpKey(request: Request): string {
    return request.headers.get('cf-connecting-ip')?.trim() || 'unknown'
  }

  async function register(request: Request): Promise<Response> {
    if (options.registrationClosed) return errorResponse('registration_closed', 403)
    await checkRateLimit(options.rateLimiters?.registration, await digest('reg:' + clientIpKey(request)))
    if (options.registrationToken) {
      const encode = new TextEncoder()
      const expected = new Uint8Array(await crypto.subtle.digest('SHA-256', encode.encode(options.registrationToken)))
      const actual = new Uint8Array(await crypto.subtle.digest('SHA-256', encode.encode(request.headers.get('x-broker-registration-token') ?? '')))
      if (!options.timingSafeEqual(expected, actual)) return errorResponse('registration_forbidden', 403)
    }
    await jsonBody(request, true)
    const token = hex(crypto.getRandomValues(new Uint8Array(32)))
    const installationId = crypto.randomUUID()
    await options.store.insertInstallation(installationId, await digest(token), nowFn())
    return json({ installationId, token }, 201)
  }

  async function push(request: Request): Promise<Response> {
    await checkRateLimit(options.rateLimiters?.preauth, await digest('pre:' + clientIpKey(request)))
    const token = tokenPattern.exec(request.headers.get('authorization') ?? '')?.[1]
    if (!token) throw new HttpError(401, 'unauthorized')
    const auth = await options.store.authenticate(await digest(token), nowFn())
    if (auth.status === 'not_found') throw new HttpError(401, 'unauthorized')
    if (auth.status === 'disabled') throw new HttpError(403, 'installation_disabled')

    await checkRateLimit(options.rateLimiters?.api, auth.id)
    await checkRateLimit(options.rateLimiters?.upstreamEdge, 'edge')

    if (!configured || !resolvedOrigin || !signer || !(await signer.isKeyValid())) {
      throw new HttpError(503, 'not_configured')
    }

    const body = await jsonBody(request, false)
    const validated = validatePushRequest(body)
    if (!validated.ok) {
      return errorResponse(validated.error, validated.status)
    }

    const dayUtc = new Date(nowFn()).toISOString().slice(0, 10)
    const quota = await options.store.consumePushQuota({
      installationId: auth.id,
      dayUtc,
      maxDailyDevicePushes,
      maxDailyGlobalPushes,
    })
    if (!quota.ok) {
      return errorResponse('daily_limit_exceeded', 429, { 'retry-after': '3600' })
    }

    try {
      const jwt = await signer.getToken(nowFn())
      let upstream = await sendApns({
        ...validated.request,
        origin: resolvedOrigin,
        topic,
        jwt,
        signal: request.signal,
      })
      if (upstream.status === 429 && upstream.reason === 'TooManyProviderTokenUpdates') {
        signer.recordStormCooldown(nowFn())
      } else if (upstream.status === 403 && signer.canRefreshAfter403(nowFn(), upstream.reason)) {
        signer.invalidate(jwt)
        const freshJwt = await signer.getToken(nowFn())
        upstream = await sendApns({
          ...validated.request,
          origin: resolvedOrigin,
          topic,
          jwt: freshJwt,
          signal: request.signal,
        })
        if (upstream.status === 403 || (upstream.status === 429 && upstream.reason === 'TooManyProviderTokenUpdates')) {
          signer.recordStormCooldown(nowFn())
        }
      }
      if (upstream.status < 200 || upstream.status > 599 || upstream.status === 204 || upstream.status === 304) {
        return errorResponse('apns_unreachable', 502)
      }
      return json(
        { status: upstream.status, reason: upstream.reason },
        upstream.status,
        { 'x-push-relay-upstream': 'apns' },
      )
    } catch (error) {
      if (error instanceof ApnsUnreachableError) {
        return errorResponse('apns_unreachable', 502)
      }
      return errorResponse('apns_unreachable', 502)
    }
  }

  function mapCaughtError(cause: unknown, origin?: string): Response {
    const rateHeaders = cause instanceof HttpError && cause.status === 429
      ? { 'retry-after': cause.retryAfter ?? '60' }
      : undefined
    const authHeaders = cause instanceof HttpError && cause.status === 401
      ? { 'www-authenticate': 'Bearer' }
      : undefined
    const response = cause instanceof StoreUnavailableError
      ? errorResponse('store_unavailable', 503)
      : cause instanceof HttpError
        ? errorResponse(cause.message, cause.status, rateHeaders ?? authHeaders)
        : errorResponse('internal_error', 500)
    return withHeaders(response, origin)
  }

  async function fetch(request: Request): Promise<Response> {
    const origin = request.headers.get('origin')
    if (origin !== null && !options.allowedOrigins?.has(origin)) {
      return withHeaders(errorResponse('origin_denied', 403))
    }

    const url = new URL(request.url)
    const method = routeMethodForPath(url.pathname)
    let response: Response
    try {
      if (!method) response = errorResponse('not_found', 404)
      else if (request.method === 'OPTIONS' && origin) response = preflight(request, method)
      else if (request.method !== method) response = json({ error: 'method_not_allowed' }, 405, { allow: method })
      else if (url.pathname === '/health') {
        const keyValid = signer ? await signer.isKeyValid() : false
        response = json({ status: 'ok', configured, keyValid, env: envLabel, topic })
      } else if (url.pathname === '/v1/installations') {
        response = await register(request)
      } else {
        response = await push(request)
      }
    } catch (cause) {
      return mapCaughtError(cause, origin ?? undefined)
    }
    return withHeaders(response, origin ?? undefined)
  }

  return { fetch }
}
