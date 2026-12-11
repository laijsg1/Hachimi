import { ComposioError } from './composio.ts'
import type { createComposioClient } from './composio.ts'
import { BodyLimitError, identifier, object, readJson } from './json.ts'
import { StoreUnavailableError } from './store-types.ts'
import type { InstallationStore, RateLimiter, RateLimiters, TimingSafeEqual } from './store-types.ts'

const tokenPattern = /^Bearer ([a-f0-9]{64})$/iu
const maxBodyBytes = 64 * 1024
const routeMethods = new Map([
  ['/health', 'GET'],
  ['/v1/installations', 'POST'],
  ['/v1/me', 'GET'],
  ['/v1/toolkits', 'GET'],
  ['/v1/accounts', 'GET'],
  ['/v1/accounts/connect', 'POST'],
  ['/v1/tools/preflight', 'POST'],
  ['/v1/tools/execute', 'POST'],
])
const allowedRequestHeaders = new Set(['authorization', 'content-type', 'x-broker-registration-token'])

type HandlerOptions = {
  store: InstallationStore
  composio: ReturnType<typeof createComposioClient>
  timingSafeEqual: TimingSafeEqual
  registrationClosed?: boolean
  registrationToken?: string
  allowedOrigins?: ReadonlySet<string>
  rateLimiters?: RateLimiters
}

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

function error(code: string, status: number, headers?: Record<string, string>, detail?: string) {
  return json(detail ? { error: code, detail } : { error: code }, status, headers)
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

function id(value: unknown) {
  if (typeof value !== 'string' || !identifier.test(value)) throw new HttpError(400, 'invalid_identifier')
  return value
}

function callback(value: unknown) {
  if (value === undefined) return
  const url = typeof value === 'string' && value.length <= 4096 ? URL.parse(value) : null
  const local = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (!url || (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || url.hash) {
    throw new HttpError(400, 'invalid_callback_url')
  }
  return url.href
}

function preflight(request: Request, method: string) {
  const requested = request.headers.get('access-control-request-headers')
  const headers = requested?.split(',').map((name) => name.trim().toLowerCase()) ?? []
  if (request.headers.get('access-control-request-method') !== method ||
      headers.some((name) => !allowedRequestHeaders.has(name))) {
    return error('cors_preflight_denied', 403)
  }
  return new Response(null, { status: 204, headers: {
    'access-control-allow-methods': method,
    'access-control-allow-headers': 'authorization, content-type, x-broker-registration-token',
  } })
}

function withHeaders(response: Response, origin?: string) {
  response.headers.set('cache-control', 'no-store')
  response.headers.set('x-content-type-options', 'nosniff')
  response.headers.set('vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers')
  if (origin) response.headers.set('access-control-allow-origin', origin)
  return response
}

export function createHandler({ store, composio, timingSafeEqual, registrationClosed = false, registrationToken, allowedOrigins, rateLimiters }: HandlerOptions) {
  async function register(request: Request) {
    if (registrationClosed) return error('registration_closed', 403)
    const clientIp = request.headers.get('cf-connecting-ip')?.trim() || 'unknown'
    await checkRateLimit(rateLimiters?.registration, await digest('reg:' + clientIp))
    if (registrationToken) {
      const encode = new TextEncoder()
      const expected = new Uint8Array(await crypto.subtle.digest('SHA-256', encode.encode(registrationToken)))
      const actual = new Uint8Array(await crypto.subtle.digest('SHA-256', encode.encode(request.headers.get('x-broker-registration-token') ?? '')))
      if (!timingSafeEqual(expected, actual)) return error('registration_forbidden', 403)
    }
    await jsonBody(request, true)
    const token = hex(crypto.getRandomValues(new Uint8Array(32)))
    const installation = { id: crypto.randomUUID(), composioUserId: 'hachimi_' + crypto.randomUUID() }
    await store.insert(installation, await digest(token), Date.now())
    return json({ installationId: installation.id, token }, 201)
  }

  async function route(request: Request, url: URL, accountId?: string) {
    const path = url.pathname
    if (path === '/health') return json({ status: 'ok', configured: composio.configured })
    if (path === '/v1/installations') return register(request)

    const token = tokenPattern.exec(request.headers.get('authorization') ?? '')?.[1]
    const installation = token && await store.authenticate(await digest(token), Date.now())
    if (!installation) return json({ error: 'unauthorized' }, 401, { 'www-authenticate': 'Bearer' })
    await checkRateLimit(rateLimiters?.api, installation.id)

    const userId = installation.composioUserId
    switch (path) {
      case '/v1/me':
        return json({ installationId: installation.id, userDigest: await digest(userId) })
      case '/v1/toolkits': {
        const search = url.searchParams.get('q')?.trim() ?? ''
        const rawLimit = url.searchParams.get('limit') ?? '30'
        const limit = Number(rawLimit)
        if (search.length > 200 || !/^[1-9]\d{0,2}$/u.test(rawLimit) || limit > 100) {
          return error('invalid_toolkit_query', 400)
        }
        return json({ toolkits: await composio.toolkits(search, limit, userId) })
      }
      case '/v1/accounts':
        return json({ accounts: await composio.accounts(userId) })
      case '/v1/accounts/connect': {
        const body = await jsonBody(request)
        const alias = body.alias === undefined ? undefined : id(body.alias)
        return json(await composio.connect(id(body.toolkit).toLowerCase(), userId, callback(body.callbackUrl), alias), 201)
      }
      case '/v1/tools/preflight': {
        const body = await jsonBody(request)
        return json(await composio.preflight(id(body.connectedAccountId), userId, id(body.toolSlug)))
      }
      case '/v1/tools/execute': {
        const body = await jsonBody(request)
        const args = object(body.arguments)
        if (!args) return error('invalid_arguments', 400)
        const version = body.version === undefined ? undefined : id(body.version)
        return json(await composio.execute(id(body.connectedAccountId), userId, id(body.toolSlug), args, version))
      }
      default:
        if (!accountId) return error('not_found', 404)
        if (request.method === 'GET') return json({ tools: await composio.tools(accountId, userId) })
        await composio.disconnect(accountId, userId)
        return new Response(null, { status: 204 })
    }
  }

  return async (request: Request) => {
    const origin = request.headers.get('origin')
    if (origin !== null && !allowedOrigins?.has(origin)) return withHeaders(error('origin_denied', 403))

    const url = new URL(request.url)
    const accountPath = /^\/v1\/accounts\/([A-Za-z0-9_-]{1,128})(\/tools)?$/u.exec(url.pathname)
    const method = routeMethods.get(url.pathname) ?? (accountPath && (accountPath[2] ? 'GET' : 'DELETE'))
    let response: Response
    try {
      if (!method) response = error('not_found', 404)
      else if (request.method === 'OPTIONS' && origin) response = preflight(request, method)
      else if (request.method !== method) response = json({ error: 'method_not_allowed' }, 405, { allow: method })
      else response = await route(request, url, accountPath?.[1])
    } catch (cause) {
      const rateHeaders = (cause instanceof HttpError || cause instanceof ComposioError) && cause.status === 429
        ? { 'retry-after': '60' } : undefined
      response = cause instanceof StoreUnavailableError ? error('store_unavailable', 503)
        : cause instanceof HttpError ? error(cause.message, cause.status, rateHeaders)
        : cause instanceof ComposioError ? error(cause.code, cause.status, rateHeaders, cause.detail)
        : error('internal_error', 500)
    }
    return withHeaders(response, origin ?? undefined)
  }
}
