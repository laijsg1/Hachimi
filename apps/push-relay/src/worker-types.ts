export type TimingSafeEqual = (a: Uint8Array, b: Uint8Array) => boolean

export type RateLimiter = {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

export type RateLimiters = {
  registration?: RateLimiter
  preauth?: RateLimiter
  api?: RateLimiter
  upstreamEdge?: RateLimiter
}
