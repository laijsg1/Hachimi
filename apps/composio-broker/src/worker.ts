import { ComposioError, createComposioClient } from './composio.ts'
import { openD1Store } from './db/d1-store.ts'
import type { D1DatabaseLike } from './db/d1-store.ts'
import { createHandler } from './handler.ts'
import { parseAllowedOrigins } from './origins.ts'
import type { RateLimiter, TimingSafeEqual } from './store-types.ts'

type Environment = {
  DB: D1DatabaseLike
  COMPOSIO_API_KEY?: string
  COMPOSIO_API_BASE?: string
  BROKER_REGISTRATION_MODE?: string
  BROKER_REGISTRATION_TOKEN?: string
  BROKER_CORS_ORIGINS?: string
  REGISTRATION_LIMITER?: RateLimiter
  API_LIMITER?: RateLimiter
  UPSTREAM_GLOBAL_LIMITER?: RateLimiter
}

type ComposioClient = ReturnType<typeof createComposioClient>
type ToolkitItems = Awaited<ReturnType<ComposioClient['toolkits']>>
type CacheLike = { match(request: string): Promise<Response | undefined>; put(request: string, response: Response): Promise<void> }

const catalogCacheSeconds = 30 * 60
const catalogCacheMaxEntries = 32
const catalogMemory = new Map<string, { at: number; toolkits: ToolkitItems }>()

function edgeCache(): CacheLike | undefined {
  return typeof caches === 'undefined' ? undefined : (caches as unknown as { default?: CacheLike }).default
}

function rememberCatalog(key: string, toolkits: ToolkitItems, at = Date.now()) {
  catalogMemory.delete(key)
  catalogMemory.set(key, { at, toolkits })
  if (catalogMemory.size > catalogCacheMaxEntries) {
    const oldest = catalogMemory.keys().next().value
    if (oldest !== undefined) catalogMemory.delete(oldest)
  }
}

async function guardUpstream(limiter: RateLimiter | undefined) {
  if (!limiter) return
  const result = await limiter.limit({ key: 'global' })
  if (!result.success) throw new ComposioError(429, 'rate_limited')
}

function wrapComposio(
  upstream: ComposioClient,
  upstreamBase: string,
  globalLimiter: RateLimiter | undefined,
  waitUntil: (promise: Promise<unknown>) => void,
): ComposioClient {
  return {
    configured: upstream.configured,
    async toolkits(search, limit, userId) {
      const key = JSON.stringify([upstreamBase, search, limit])
      const now = Date.now()
      const kept = catalogMemory.get(key)
      if (kept && now - kept.at < catalogCacheSeconds * 1_000) return kept.toolkits
      const edge = edgeCache()
      const edgeUrl = 'https://catalog.invalid/v1/toolkits?' + new URLSearchParams({ base: upstreamBase, q: search, limit: String(limit) })
      const stored = await edge?.match(edgeUrl).catch(() => undefined)
      if (stored) {
        try {
          const parsed = await stored.json() as ToolkitItems
          if (Array.isArray(parsed) && parsed.length > 0) {
            const age = Number(stored.headers.get('age'))
            rememberCatalog(key, parsed, now - (Number.isFinite(age) ? age * 1_000 : 0))
            return parsed
          }
        } catch { /* Fall through to upstream on corrupt edge cache entry. */ }
      }
      await guardUpstream(globalLimiter)
      const items = await upstream.toolkits(search, limit, userId)
      if (items.length > 0) {
        rememberCatalog(key, items, now)
        const put = edge?.put(edgeUrl, Response.json(items, {
          headers: { 'cache-control': `public, max-age=${catalogCacheSeconds}` },
        })).catch(() => undefined)
        if (put) waitUntil(put)
      }
      return items
    },
    async connect(toolkit, userId, callbackUrl, alias) {
      await guardUpstream(globalLimiter)
      return upstream.connect(toolkit, userId, callbackUrl, alias)
    },
    async accounts(userId) {
      await guardUpstream(globalLimiter)
      return upstream.accounts(userId)
    },
    async disconnect(id, userId) {
      await guardUpstream(globalLimiter)
      return upstream.disconnect(id, userId)
    },
    async tools(id, userId) {
      await guardUpstream(globalLimiter)
      return upstream.tools(id, userId)
    },
    async preflight(id, userId, toolSlug) {
      await guardUpstream(globalLimiter)
      return upstream.preflight(id, userId, toolSlug)
    },
    async execute(id, userId, toolSlug, args, expectedVersion) {
      await guardUpstream(globalLimiter)
      return upstream.execute(id, userId, toolSlug, args, expectedVersion)
    },
  }
}

export function clearWorkerCatalogCache() {
  catalogMemory.clear()
}

export default {
  fetch(request: Request, env: Environment, ctx: { waitUntil(promise: Promise<unknown>): void }) {
    const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual: TimingSafeEqual }
    const timingSafeEqual: TimingSafeEqual = (a, b) => subtle.timingSafeEqual(a, b)
    const store = openD1Store(env.DB, { timingSafeEqual, schedule: (promise) => ctx.waitUntil(promise.catch(() => undefined)) })
    const upstreamBase = env.COMPOSIO_API_BASE ?? ''
    const composio = wrapComposio(
      createComposioClient(env.COMPOSIO_API_KEY?.trim(), env.COMPOSIO_API_BASE),
      upstreamBase,
      env.UPSTREAM_GLOBAL_LIMITER,
      (promise) => ctx.waitUntil(promise.catch(() => undefined)),
    )
    return createHandler({
      store,
      timingSafeEqual,
      composio,
      registrationClosed: env.BROKER_REGISTRATION_MODE === 'closed',
      registrationToken: env.BROKER_REGISTRATION_TOKEN?.trim() || undefined,
      allowedOrigins: parseAllowedOrigins(env.BROKER_CORS_ORIGINS),
      rateLimiters: {
        registration: env.REGISTRATION_LIMITER,
        api: env.API_LIMITER,
        upstreamGlobal: env.UPSTREAM_GLOBAL_LIMITER,
      },
    })(request)
  },
}
