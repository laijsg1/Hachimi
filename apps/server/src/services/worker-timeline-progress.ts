import type { MessageV2, TurnV2 } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { appendWorkerProgress } from '../db/primary-progress.ts'

export function startWorkerTimelineProgress(db: ReturnType<typeof openDatabase>, task: TurnV2, signal: AbortSignal,
  publish: (message: MessageV2) => void, interval = 15_000) {
  if (task.source !== 'worker' || !task.parentTurnId || signal.aborted || !Number.isSafeInteger(interval)
    || interval < 1 || interval > 2_147_483_647) return () => {}
  const timer = setInterval(() => {
    if (signal.aborted) return
    try {
      const next = appendWorkerProgress(db, task, Date.now(), interval)
      if (next?.message) publish(next.message)
      if (next === null || next?.exhausted) stop()
    } catch {
      stop()
      process.stderr.write('无法写入后台进度消息\n')
    }
  }, interval).unref()
  function stop() {
    clearInterval(timer)
    signal.removeEventListener('abort', stop)
  }
  signal.addEventListener('abort', stop, { once: true })
  return stop
}
