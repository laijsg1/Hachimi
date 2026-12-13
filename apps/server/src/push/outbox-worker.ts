import type { openDatabase } from '../db/database.ts'
import { claimDelivery, finishDelivery, nextDeliveryAt } from '../db/outbox.ts'
import type { ApnsClient } from './apns.ts'
import { dispatchPush } from './dispatch.ts'

export function retryDelay(attempts: number) {
  return Math.min(3_600_000, 1000 * 2 ** Math.max(0, attempts - 1))
}

export function createOutboxWorker(db: ReturnType<typeof openDatabase>, client: ApnsClient | 'disabled' | undefined,
  hasActiveApp: () => boolean, ambientLive?: (messageId: string) => boolean,
  now: () => number = Date.now,
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let running: Promise<void> | undefined
  let stopped = false

  function wake(minDelay = 0) {
    if (stopped || running) return
    clearTimeout(timer)
    timer = undefined
    let delay: number
    try {
      const next = nextDeliveryAt(db)
      if (next === undefined) return
      delay = Math.min(3_600_000, Math.max(minDelay, next - now()))
    } catch {
      timer = setTimeout(wake, 1000).unref()
      return
    }
    timer = setTimeout(() => {
      timer = undefined
      let delay = 0
      running = drain().catch(() => {
        process.stderr.write('推送发件箱处理失败\n')
        delay = 1000
      }).finally(() => {
        running = undefined
        wake(delay)
      })
    }, delay).unref()
  }

  async function drain() {
    while (!stopped) {
      const delivery = claimDelivery(db, now())
      if (!delivery) return
      const { outcome, retry } = await dispatchPush(db, client, delivery, hasActiveApp, ambientLive, now)
      const currentTime = now()
      finishDelivery(db, delivery, outcome, currentTime, retry ? currentTime + retryDelay(delivery.attempts) : undefined)
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }

  async function flush() {
    while (!stopped) {
      if (running) {
        await running
        continue
      }
      const next = nextDeliveryAt(db)
      if (next === undefined || next > now()) return
      clearTimeout(timer)
      timer = undefined
      let failed: unknown
      let hasError = false
      running = drain().catch((error: unknown) => {
        hasError = true
        failed = error
        process.stderr.write('推送发件箱处理失败\n')
      }).finally(() => {
        running = undefined
        wake(hasError ? 1000 : 0)
      })
      await running
      if (hasError) throw failed
    }
    await running
  }

  return { wake, flush, async close() {
    stopped = true
    clearTimeout(timer)
    timer = undefined
    await running
    if (client && client !== 'disabled') client.close()
  } }
}
