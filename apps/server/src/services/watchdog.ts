export function createWatchdog({ check, sweep, onError }: {
  check: (now: number) => void
  sweep: (now: number) => Promise<void>
  onError: () => void
}) {
  let running: Promise<void> | undefined
  let nextSweep = 0
  const timer = setInterval(() => {
    const now = Date.now()
    try {
      check(now)
      if (!running && now >= nextSweep) {
        nextSweep = now + 60 * 60 * 1000
        running = sweep(now).catch(onError).finally(() => { running = undefined })
      }
    } catch {
      onError()
    }
  }, 1000).unref()
  return async () => {
    clearInterval(timer)
    await running
  }
}
