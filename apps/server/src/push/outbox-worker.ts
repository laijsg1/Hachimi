import type { openDatabase } from '../db/database.ts'
import { claimDelivery, finishDelivery, nextDeliveryAt } from '../db/outbox.ts'
import type { ApnsClient } from './apns.ts'
import { dispatchPush } from './dispatch.ts'

export function retryDelay(attempts: number) {
  return Math.min(3_600_000, 1000 * 2 ** Math.max(0, attempts - 1))
}

export function createOutboxWorker(db: ReturnType<typeof openDatabase>, client: ApnsClient | undefined,
  hasActiveApp: () => boolean, ambientLive?: (messageId: string) => boolean,
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let running: Promise<void> | undefined
  let stopped = false

  function wake(minDelay = 0) {
    if (stopped || running) return
    clearTimeout(timer)
    let delay: number
    try {
      const next = nextDeliveryAt(db)
      if (next === undefined) return
      delay = Math.min(3_600_000, Math.max(minDelay, next - Date.now()))
    } catch {
      timer = setTimeout(wake, 1000).unref()
      return
    }
    timer = setTimeout(() => {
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
      const delivery = claimDelivery(db, Date.now())
      if (!delivery) return
      const { outcome, retry } = await dispatchPush(db, client, delivery, hasActiveApp, ambientLive)
      const now = Date.now()
      finishDelivery(db, delivery, outcome, now, retry ? now + retryDelay(delivery.attempts) : undefined)
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }

  return { wake, async close() {
    stopped = true
    clearTimeout(timer)
    await running
    client?.close()
  } }
}
