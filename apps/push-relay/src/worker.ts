import { openD1Store } from './db/d1-store.ts'
import type { D1DatabaseLike } from './db/d1-store.ts'
import { createHandler } from './handler.ts'
import { parseAllowedOrigins } from './origins.ts'
import type { RateLimiter, TimingSafeEqual } from './worker-types.ts'

export type WorkerEnvironment = {
  DB: D1DatabaseLike
  APNS_KEY_ID?: string
  APNS_TEAM_ID?: string
  APNS_PRIVATE_KEY?: string
  APNS_TOPIC?: string
  APNS_ENV?: string
  MAX_DAILY_DEVICE_PUSHES?: string
  MAX_DAILY_GLOBAL_PUSHES?: string
  BROKER_REGISTRATION_MODE?: string
  BROKER_REGISTRATION_TOKEN?: string
  BROKER_CORS_ORIGINS?: string
  REGISTRATION_LIMITER?: RateLimiter
  PREAUTH_LIMITER?: RateLimiter
  API_LIMITER?: RateLimiter
  UPSTREAM_EDGE_LIMITER?: RateLimiter
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 ? value : fallback
}

export default {
  fetch(
    request: Request,
    env: WorkerEnvironment,
    ctx: { waitUntil(promise: Promise<unknown>): void },
  ): Promise<Response> {
    const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: TimingSafeEqual }
    const timingSafeEqual: TimingSafeEqual = typeof subtle.timingSafeEqual === 'function'
      ? (a, b) => subtle.timingSafeEqual!(a, b)
      : (a, b) => {
        if (a.byteLength !== b.byteLength) return false
        let diff = 0
        for (let i = 0; i < a.byteLength; i += 1) diff |= a[i]! ^ b[i]!
        return diff === 0
      }
    const waitUntil = (promise: Promise<unknown>) => ctx.waitUntil(promise.catch(() => undefined))
    const store = openD1Store(env.DB, { timingSafeEqual, schedule: waitUntil })
    const handler = createHandler({
      store,
      timingSafeEqual,
      apnsKeyId: env.APNS_KEY_ID,
      apnsTeamId: env.APNS_TEAM_ID,
      apnsPrivateKey: env.APNS_PRIVATE_KEY,
      apnsTopic: env.APNS_TOPIC,
      apnsEnv: env.APNS_ENV,
      maxDailyDevicePushes: parseNonNegativeInt(env.MAX_DAILY_DEVICE_PUSHES, 500),
      maxDailyGlobalPushes: parseNonNegativeInt(env.MAX_DAILY_GLOBAL_PUSHES, 25_000),
      registrationClosed: env.BROKER_REGISTRATION_MODE === 'closed',
      registrationToken: env.BROKER_REGISTRATION_TOKEN?.trim() || undefined,
      allowedOrigins: parseAllowedOrigins(env.BROKER_CORS_ORIGINS),
      rateLimiters: {
        registration: env.REGISTRATION_LIMITER,
        preauth: env.PREAUTH_LIMITER,
        api: env.API_LIMITER,
        upstreamEdge: env.UPSTREAM_EDGE_LIMITER,
      },
    })
    return handler.fetch(request)
  },
}
