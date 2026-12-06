import type { ProviderName, SttStore } from './db/store-types.ts'
import { StoreUnavailableError } from './db/store-types.ts'
import { BodyLimitError, object, readJson } from './json.ts'
import type { ConnectUpstream } from './upstream.ts'
import { runVoiceSession, type VoiceSessionEnv } from './voice-session.ts'
import {
  createDefaultWebSocketPair,
  createWorkerUpgradeResponse,
  type RateLimiter,
  type RateLimiters,
  type TimingSafeEqual,
  type WebSocketPairLike,
  type WorkerWebSocket,
} from './worker-types.ts'

const tokenPattern = /^Bearer ([a-f0-9]{64})$/iu
const maxBodyBytes = 64 * 1024
const allowedRequestHeaders = new Set(['authorization', 'content-type', 'x-broker-registration-token'])

export type HandlerOptions = {
  store: SttStore
  timingSafeEqual: TimingSafeEqual
  openaiApiKey?: string
  geminiApiKey?: string
  openaiWsOrigin?: string
  geminiWsOrigin?: string
  primaryProvider?: ProviderName
  openaiMonthlyCapCents?: number
  geminiMonthlyCapCents?: number
  openaiCentsPerMinute?: number
  geminiCentsPerMinute?: number
  maxSessionSeconds?: number
  maxDailyDeviceSeconds?: number
  maxDailyGlobalSeconds?: number
  leaseTtlMs?: number
  registrationClosed?: boolean
  registrationToken?: string
  allowedOrigins?: ReadonlySet<string>
  rateLimiters?: RateLimiters
  connectUpstream?: ConnectUpstream
  createWebSocketPair?: () => WebSocketPairLike
  now?: () => number
}

export type UpgradeAuthResult =
  | { ok: true; installationId: string }
  | { ok: false; response: Response }

class HttpError extends Error {
  readonly status: number

  constructor(status: number, code: string) {
    super(code)
    this.status = status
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
  if (!result.success) throw new HttpError(429, 'rate_limited')
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function digest(value: string) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))))
}

async function jsonBody(request: Request, optional = false) {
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

function preflight(request: Request, method: string) {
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

function withHeaders(response: Response, origin?: string) {
  if (response.status === 101) return response
  response.headers.set('cache-control', 'no-store')
  response.headers.set('x-content-type-options', 'nosniff')
  response.headers.set('vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers')
  if (origin) response.headers.set('access-control-allow-origin', origin)
  return response
}

function routeMethodForPath(path: string): string | undefined {
  if (path === '/health') return 'GET'
  if (path === '/v1/installations') return 'POST'
  if (path === '/v1/voice/stream') return 'GET'
  return undefined
}

export function createHandler(options: HandlerOptions) {
  const nowFn = options.now ?? (() => Date.now())
  const maxSessionSeconds = options.maxSessionSeconds ?? 300
  const maxDailyDeviceSeconds = options.maxDailyDeviceSeconds ?? 3600
  const maxDailyGlobalSeconds = options.maxDailyGlobalSeconds ?? 86400
  const leaseTtlMs = options.leaseTtlMs ?? (maxSessionSeconds + 30) * 1000

  const openaiKey = options.openaiApiKey?.trim() || undefined
  const geminiKey = options.geminiApiKey?.trim() || undefined
  const preferred: ProviderName = options.primaryProvider ?? 'openai'
  const secondary: ProviderName = preferred === 'openai' ? 'gemini' : 'openai'
  const keyByProvider: Record<ProviderName, string | undefined> = { openai: openaiKey, gemini: geminiKey }
  const providers: ProviderName[] = [preferred, secondary].filter((provider) => Boolean(keyByProvider[provider]))
  const primaryProvider: ProviderName | null = providers[0] ?? null
  const configured = providers.length > 0

  const sessionEnv: VoiceSessionEnv = {
    store: options.store,
    providers,
    providerConfig: {
      openai: {
        apiKey: openaiKey,
        origin: options.openaiWsOrigin,
        monthlyCapCents: options.openaiMonthlyCapCents ?? 8500,
        centsPerMinute: options.openaiCentsPerMinute ?? 1,
      },
      gemini: {
        apiKey: geminiKey,
        origin: options.geminiWsOrigin,
        monthlyCapCents: options.geminiMonthlyCapCents ?? 5000,
        centsPerMinute: options.geminiCentsPerMinute ?? 1,
      },
    },
    maxSessionSeconds,
    maxDailyDeviceSeconds,
    maxDailyGlobalSeconds,
    leaseTtlMs,
    connectUpstream: options.connectUpstream,
    now: nowFn,
  }

  async function register(request: Request) {
    if (options.registrationClosed) return errorResponse('registration_closed', 403)
    const clientIp = request.headers.get('cf-connecting-ip')?.trim() || 'unknown'
    await checkRateLimit(options.rateLimiters?.registration, await digest('reg:' + clientIp))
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

  async function authorizeStreamUpgrade(request: Request): Promise<string> {
    const token = tokenPattern.exec(request.headers.get('authorization') ?? '')?.[1]
    const installation = token ? await options.store.authenticate(await digest(token), nowFn()) : undefined
    if (!installation) throw new HttpError(401, 'unauthorized')
    await checkRateLimit(options.rateLimiters?.api, installation.id)
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      throw new HttpError(426, 'upgrade_required')
    }
    if (!configured) throw new HttpError(503, 'not_configured')
    await checkRateLimit(options.rateLimiters?.upstreamGlobal, 'global')
    return installation.id
  }

  function mapCaughtError(cause: unknown, origin?: string): Response {
    const rateHeaders = cause instanceof HttpError && cause.status === 429 ? { 'retry-after': '60' } : undefined
    const authHeaders = cause instanceof HttpError && cause.status === 401 ? { 'www-authenticate': 'Bearer' } : undefined
    const response = cause instanceof StoreUnavailableError
      ? errorResponse('store_unavailable', 503)
      : cause instanceof HttpError
        ? errorResponse(cause.message, cause.status, rateHeaders ?? authHeaders)
        : errorResponse('internal_error', 500)
    return withHeaders(response, origin)
  }

  function startVoiceSession(
    clientWs: WorkerWebSocket,
    installationId: string,
    waitUntil?: (promise: Promise<unknown>) => void,
  ): Promise<void> {
    return runVoiceSession(sessionEnv, clientWs, installationId, waitUntil)
  }

  async function authorizeUpgrade(request: Request): Promise<UpgradeAuthResult> {
    const origin = request.headers.get('origin')
    if (origin !== null && !options.allowedOrigins?.has(origin)) {
      return { ok: false, response: withHeaders(errorResponse('origin_denied', 403)) }
    }
    const url = new URL(request.url)
    const method = routeMethodForPath(url.pathname)
    if (!method || url.pathname !== '/v1/voice/stream') {
      return {
        ok: false,
        response: withHeaders(errorResponse('not_found', 404), origin ?? undefined),
      }
    }
    if (request.method !== method) {
      return {
        ok: false,
        response: withHeaders(json({ error: 'method_not_allowed' }, 405, { allow: method }), origin ?? undefined),
      }
    }
    try {
      const installationId = await authorizeStreamUpgrade(request)
      return { ok: true, installationId }
    } catch (cause) {
      return { ok: false, response: mapCaughtError(cause, origin ?? undefined) }
    }
  }

  async function fetch(request: Request, runtime?: { waitUntil?: (promise: Promise<unknown>) => void }): Promise<Response> {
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
        response = json({ status: 'ok', configured, primaryProvider, providers })
      } else if (url.pathname === '/v1/installations') {
        response = await register(request)
      } else {
        const installationId = await authorizeStreamUpgrade(request)
        const pair = (options.createWebSocketPair ?? createDefaultWebSocketPair)()
        const sessionPromise = startVoiceSession(pair[1], installationId, runtime?.waitUntil)
        runtime?.waitUntil?.(sessionPromise.catch(() => undefined))
        return createWorkerUpgradeResponse(pair[0])
      }
    } catch (cause) {
      return mapCaughtError(cause, origin ?? undefined)
    }
    return withHeaders(response, origin ?? undefined)
  }

  return { fetch, authorizeUpgrade, startVoiceSession }
}
