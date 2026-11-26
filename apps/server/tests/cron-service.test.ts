import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import type { CronJob } from '@hachimi/protocol'
import { findCronJob, recordCronRun, setCronNextRun } from '../src/db/cron.ts'
import { openDatabase } from '../src/db/database.ts'
import { getDelivery } from '../src/db/outbox.ts'
import { createSession, listMessages } from '../src/db/sessions.ts'
import { createCronService, nextCronRun } from '../src/proactive/cron-service.ts'

const at = Date.UTC(2026, 10, 26, 10)
const minute = 60_000

describe('deterministic cron', () => {
  it('computes standard expressions in their IANA zone across dates and daylight saving', () => {
    expect(nextCronRun('0 9 * * *', 'Asia/Shanghai', at)).toBe(Date.UTC(2026, 10, 27, 1))
    expect(nextCronRun('0 9 * * *', 'America/New_York', Date.UTC(2026, 2, 7, 15))).toBe(Date.UTC(2026, 2, 8, 13))
    for (const expression of ['not cron', '0 26 * * *', 'H 9 * * *']) {
      expect(() => nextCronRun(expression, 'UTC', at)).toThrow()
    }
    expect(() => nextCronRun('0 9 * * *', '+08:00', at)).toThrow()
  })

  it('records a slot, message and outbox together and cannot duplicate a replayed slot', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 10_000 }), (offset) => {
      using db = openDatabase(':memory:')
      const session = createSession(db, '提醒', at)
      const cron = createCronService(db, () => undefined, () => at + offset)
      const added = cron.create({ sessionId: session.id, expression: '* * * * *', timeZone: 'UTC', message: '检查备份' })
      if (added.result !== 'saved' || !added.job.nextRunAtMs) throw new Error('未创建定时任务')
      const { id, nextRunAtMs: scheduled } = added.job
      const result = recordCronRun(db, id, scheduled, scheduled + minute, scheduled)
      expect(result?.message).toMatchObject({ role: 'assistant', kind: 'scheduled_reminder', seq: 1, text: '检查备份' })
      expect(getDelivery(db, 'scheduled_reminder', result?.runId ?? '')).toMatchObject({ status: 'pending' })
      setCronNextRun(db, id, scheduled)
      expect(recordCronRun(db, id, scheduled, scheduled + minute, scheduled)).toBeUndefined()
      expect(listMessages(db, session.id, { limit: 10 })).toHaveLength(1)
      expect(findCronJob(db, id)?.nextRunAtMs).toBe(scheduled + minute)
      expect(db.prepare('SELECT message_id FROM cron_runs WHERE job_id = ? AND scheduled_at_ms = ?').all(id, scheduled))
        .toEqual([{ message_id: result?.message.id }])
    }), { numRuns: 30 })
  })

  it('recomputes the next slot on restart and only runs future slots', async () => {
    vi.useFakeTimers({ now: at })
    using db = openDatabase(':memory:')
    const session = createSession(db, '提醒', at)
    const runs: string[] = []
    const cron = createCronService(db, ({ runId }) => { runs.push(runId) })
    try {
      const created = cron.create({ sessionId: session.id, expression: '* * * * *', timeZone: 'UTC', message: '预定检查' })
      if (created.result !== 'saved') throw new Error('未创建定时任务')
      const job: CronJob = created.job
      cron.start()
      cron.stop()
      vi.setSystemTime(at + minute * 3)
      cron.start()
      expect(findCronJob(db, job.id)?.nextRunAtMs).toBe(at + minute * 4)
      await vi.advanceTimersByTimeAsync(minute - 1)
      expect(runs).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(runs).toHaveLength(1)
      expect(listMessages(db, session.id, { limit: 10 })).toHaveLength(1)
      expect(cron.delete(job.id)).toBe(true)
      expect(cron.list()).toEqual([])
      expect(db.prepare('SELECT id FROM cron_runs WHERE job_id = ?').all(job.id)).toEqual([{ id: runs[0] }])
    } finally {
      cron.stop()
      vi.useRealTimers()
    }
  })
})
