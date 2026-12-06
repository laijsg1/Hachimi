import { openD1Store } from './db/d1-store.ts'
import type { D1DatabaseLike } from './db/d1-store.ts'
import type { ProviderName } from './db/store-types.ts'
import { createHandler } from './handler.ts'
import { parseAllowedOrigins } from './origins.ts'
import type { RateLimiter, TimingSafeEqual } from './worker-types.ts'

export type WorkerEnvironment = {
  DB: D1DatabaseLike
  OPENAI_API_KEY?: string
  GEMINI_API_KEY?: string
  OPENAI_WS_ORIGIN?: string
  GEMINI_WS_ORIGIN?: string
  PRIMARY_PROVIDER?: string
  OPENAI_MONTHLY_CAP_CENTS?: string
  GEMINI_MONTHLY_CAP_CENTS?: string
  OPENAI_CENTS_PER_MINUTE?: string
  GEMINI_CENTS_PER_MINUTE?: string
  MAX_SESSION_SECONDS?: string
  MAX_DAILY_DEVICE_SECONDS?: string
  MAX_DAILY_GLOBAL_SECONDS?: string
  BROKER_REGISTRATION_MODE?: string
  BROKER_REGISTRATION_TOKEN?: string
  BROKER_CORS_ORIGINS?: string
  REGISTRATION_LIMITER?: RateLimiter
  API_LIMITER?: RateLimiter
  UPSTREAM_GLOBAL_LIMITER?: RateLimiter
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 ? value : fallback
}

function parsePrimaryProvider(raw: string | undefined): ProviderName {
  return raw?.trim().toLowerCase() === 'gemini' ? 'gemini' : 'openai'
}

export default {
  fetch(
    request: Request,
    env: WorkerEnvironment,
    ctx: { waitUntil(promise: Promise<unknown>): void },
  ): Promise<Response> {
    const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual: TimingSafeEqual }
    const timingSafeEqual: TimingSafeEqual = (a, b) => subtle.timingSafeEqual(a, b)
    const waitUntil = (promise: Promise<unknown>) => ctx.waitUntil(promise.catch(() => undefined))
    const store = openD1Store(env.DB, { timingSafeEqual, schedule: waitUntil })
    const handler = createHandler({
      store,
      timingSafeEqual,
      openaiApiKey: env.OPENAI_API_KEY,
      geminiApiKey: env.GEMINI_API_KEY,
      openaiWsOrigin: env.OPENAI_WS_ORIGIN,
      geminiWsOrigin: env.GEMINI_WS_ORIGIN,
      primaryProvider: parsePrimaryProvider(env.PRIMARY_PROVIDER),
      openaiMonthlyCapCents: parseNonNegativeInt(env.OPENAI_MONTHLY_CAP_CENTS, 8500),
      geminiMonthlyCapCents: parseNonNegativeInt(env.GEMINI_MONTHLY_CAP_CENTS, 5000),
      openaiCentsPerMinute: parseNonNegativeInt(env.OPENAI_CENTS_PER_MINUTE, 1),
      geminiCentsPerMinute: parseNonNegativeInt(env.GEMINI_CENTS_PER_MINUTE, 1),
      maxSessionSeconds: parseNonNegativeInt(env.MAX_SESSION_SECONDS, 300),
      maxDailyDeviceSeconds: parseNonNegativeInt(env.MAX_DAILY_DEVICE_SECONDS, 3600),
      maxDailyGlobalSeconds: parseNonNegativeInt(env.MAX_DAILY_GLOBAL_SECONDS, 86400),
      registrationClosed: env.BROKER_REGISTRATION_MODE === 'closed',
      registrationToken: env.BROKER_REGISTRATION_TOKEN?.trim() || undefined,
      allowedOrigins: parseAllowedOrigins(env.BROKER_CORS_ORIGINS),
      rateLimiters: {
        registration: env.REGISTRATION_LIMITER,
        api: env.API_LIMITER,
        upstreamGlobal: env.UPSTREAM_GLOBAL_LIMITER,
      },
    })
    return handler.fetch(request, { waitUntil })
  },
}
