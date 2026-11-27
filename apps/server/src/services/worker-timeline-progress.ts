import type { MessageV2, TurnV2 } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { appendWorkerProgress } from '../db/primary-progress.ts'

export function startWorkerTimelineProgress(db: ReturnType<typeof openDatabase>, task: TurnV2, signal: AbortSignal,
  publish: (message: MessageV2) => void, interval = 15_000) {
  const seen = new Set<string>()
  let stopped = task.source !== 'worker' || !task.parentTurnId || signal.aborted || !Number.isSafeInteger(interval)
    || interval < 1 || interval > 2_147_483_647
  let pending: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  function stop() {
    stopped = true
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  }

  function flush() {
    timer = undefined
    if (stopped || !pending) return
    try {
      const next = appendWorkerProgress(db, task, pending, Date.now(), interval)
      if (next?.remaining) {
        timer = setTimeout(flush, Math.min(interval, next.remaining)).unref()
        return
      }
      pending = undefined
      if (next?.message) publish(next.message)
      if (next === null || next?.exhausted) stop()
    } catch {
      stop()
      process.stderr.write('无法写入后台进度消息\n')
    }
  }

  if (!stopped) signal.addEventListener('abort', stop, { once: true })
  return {
    observe(summary: string) {
      if (stopped || seen.has(summary)) return
      seen.add(summary)
      pending = summary
      if (!timer) flush()
    },
    stop,
  }
}
