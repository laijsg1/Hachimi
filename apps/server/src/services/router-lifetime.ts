export const routerDrainMs = 4_000

export async function untilRouterAbort<T>(operation: Promise<T>, signal: AbortSignal) {
  const cancelled = Promise.withResolvers<undefined>()
  const abort = () => cancelled.resolve(undefined)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  try {
    return await Promise.race([operation, cancelled.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
