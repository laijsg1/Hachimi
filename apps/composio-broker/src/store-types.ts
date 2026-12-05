export type Installation = { id: string; composioUserId: string }

export type InstallationStore = {
  insert(installation: Installation, tokenHash: string, now: number): void | Promise<void>
  authenticate(tokenHash: string, now: number): Installation | undefined | Promise<Installation | undefined>
}

export type TimingSafeEqual = (a: Uint8Array, b: Uint8Array) => boolean

export type RateLimiter = {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

export type RateLimiters = {
  registration?: RateLimiter
  api?: RateLimiter
  upstreamGlobal?: RateLimiter
}

export class StoreUnavailableError extends Error {}
