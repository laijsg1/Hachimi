import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { cronJobSchema, idSchema, timestampMsSchema } from '@hachimi/protocol'
import type { CronJob } from '@hachimi/protocol'
import { findCronJob, recordCronRun, setCronNextRun } from '../src/db/cron.ts'
import { openDatabase } from '../src/db/database.ts'
import { getDelivery } from '../src/db/outbox.ts'
import { createSession, listMessages } from '../src/db/sessions.ts'
import { reminderRoute } from '../src/http/reminders.ts'
import { previewCron } from '../src/proactive/cron-schedule.ts'
import { createCronService, isOneShotExpression, nextCronRun, normalizeReminderExpression, parseOneShotAtMs } from '../src/proactive/cron-service.ts'

const at = Date.UTC(2026, 10, 26, 10)
const minute = 60_000
const hour = 60 * minute

describe('deterministic cron', () => {
  it('computes standard 5-field expressions in their IANA zone across dates and daylight saving, and rejects 6-field second cron', () => {
    expect(nextCronRun('0 9 * * *', 'Asia/Shanghai', at)).toBe(Date.UTC(2026, 10, 27, 1))
    expect(nextCronRun('0 9 * * *', 'America/New_York', Date.UTC(2026, 2, 7, 15))).toBe(Date.UTC(2026, 2, 8, 13))
    for (const expression of ['not cron', '0 26 * * *', 'H 9 * * *', '* * * * * *', '0 30 1 * * *']) {
      expect(() => nextCronRun(expression, 'UTC', at)).toThrow()
    }
    expect(() => nextCronRun('0 9 * * *', '+08:00', at)).toThrow()
  })

  it('supports one-shot at:<ISO-8601> expressions in target IANA zone, previews once, and disables after firing', async () => {
    vi.useFakeTimers({ now: at })
    using db = openDatabase(':memory:')
    const session = createSession(db, '一次性提醒', at)
    const runs: Array<{ runId: string; text: string }> = []
    const cron = createCronService(db, ({ runId, message }) => { runs.push({ runId, text: message.text }) })
    try {
      expect(isOneShotExpression('at:2026-12-01T15:00:00')).toBe(true)
      expect(isOneShotExpression('0 9 * * *')).toBe(false)
      expect(parseOneShotAtMs('at:2026-12-01T15:00:00', 'Asia/Shanghai')).toBe(Date.UTC(2026, 11, 1, 7, 0, 0))
      expect(parseOneShotAtMs('at:2026-12-01T15:00:00Z', 'Asia/Shanghai')).toBe(Date.UTC(2026, 11, 1, 15, 0, 0))
      expect(parseOneShotAtMs('at:2026-03-08T01:30:00', 'America/New_York')).toBe(Date.UTC(2026, 2, 8, 6, 30, 0))
      expect(() => parseOneShotAtMs('at:2026-03-08T02:30:00', 'America/New_York')).toThrow()
      expect(() => parseOneShotAtMs('at:2026-02-30T10:00:00', 'UTC')).toThrow()
      expect(nextCronRun('at:2026-11-26T10:05:00', 'UTC', at)).toBe(at + 5 * minute)
      expect(nextCronRun('at:2026-11-26T10:05:00', 'UTC', at + 5 * minute)).toBeNull()
      expect(previewCron({ expression: 'at:2026-11-26T10:05:00', timeZone: 'UTC' }, at)).toEqual({
        nextRuns: [at + 5 * minute],
        formattedRuns: ['2026-11-26T10:05:00.000Z'],
      })
      expect(normalizeReminderExpression({ runAt: '2026-11-26T18:05:00', timeZone: 'Asia/Shanghai' }, at)).toBe('at:2026-11-26T18:05:00')
      expect(() => normalizeReminderExpression({ runAt: '2026-11-26T09:59:00', timeZone: 'UTC' }, at)).toThrow()

      expect(cron.create({ sessionId: session.id, runAt: '2026-11-26T09:59:00', timeZone: 'UTC', message: '已过期' })).toEqual({ result: 'invalid' })
      expect(cron.create({ sessionId: session.id, timeZone: 'UTC', message: '缺少时间' })).toEqual({ result: 'invalid' })

      const created = cron.create({ sessionId: session.id, runAt: '2026-11-26T18:02:00', timeZone: 'Asia/Shanghai', message: '喝水' })
      if (created.result !== 'saved') throw new Error('未创建一次性提醒')
      expect(created.job).toMatchObject({ expression: 'at:2026-11-26T18:02:00', nextRunAtMs: at + 2 * minute, enabled: true })

      cron.start()
      await vi.advanceTimersByTimeAsync(2 * minute)
      expect(runs).toHaveLength(1)
      expect(runs[0]?.text).toBe('喝水')
      expect(findCronJob(db, created.job.id)).toMatchObject({ enabled: false, nextRunAtMs: null })

      // Re-enabling without updating time must reject an already-fired one-shot reminder; updating runAt reschedules cleanly
      expect(cron.update(created.job.id, { enabled: true })).toEqual({ result: 'invalid' })
      cron.stop()
      vi.setSystemTime(at + 2 * minute + 365 * 24 * hour)
      cron.start()
      expect(runs).toHaveLength(1)
      expect(findCronJob(db, created.job.id)).toMatchObject({ enabled: false, nextRunAtMs: null })
      expect(cron.list().find(({ id }) => id === created.job.id)).toMatchObject({
        status: 'completed',
        scheduledAtMs: at + 2 * minute,
        canToggle: false,
      })
    } finally {
      cron.stop()
      vi.useRealTimers()
    }
  })

  it('distinguishes fired one-shot (completed) from paused-then-expired (expired, ignoring manual runs) and paused recurring', async () => {
    vi.useFakeTimers({ now: at })
    using db = openDatabase(':memory:')
    const session = createSession(db, '一次性状态区分', at)
    const cron = createCronService(db, () => undefined)
    try {
      const pausedOneShot = cron.create({ sessionId: session.id, runAt: '2026-11-26T10:05:00Z', timeZone: 'UTC', message: '提前暂停的单次提醒' })
      const firedOneShot = cron.create({ sessionId: session.id, runAt: '2026-11-26T10:05:00Z', timeZone: 'UTC', message: '正常触发的单次提醒' })
      const recurring = cron.create({ sessionId: session.id, expression: '0 9 * * *', timeZone: 'UTC', message: '每日循环提醒' })
      if (pausedOneShot.result !== 'saved' || firedOneShot.result !== 'saved' || recurring.result !== 'saved') {
        throw new Error('未创建提醒')
      }

      // Pause one-shot BEFORE deadline -> still paused & resumable while deadline is in the future
      const paused = cron.update(pausedOneShot.job.id, { enabled: false })
      if (paused.result !== 'saved') throw new Error('暂停失败')
      expect(paused.job).toMatchObject({ status: 'paused', scheduledAtMs: at + 5 * minute, canToggle: true })

      // Pause recurring reminder -> paused & resumable
      const pausedRecurring = cron.update(recurring.job.id, { enabled: false })
      if (pausedRecurring.result !== 'saved') throw new Error('暂停循环失败')
      expect(pausedRecurring.job).toMatchObject({ status: 'paused', scheduledAtMs: null, canToggle: true })

      cron.start()
      // Manual trial run on paused one-shot (negative slot) must NOT turn it into completed
      expect(cron.runNow(pausedOneShot.job.id, 'manual-trial-1')).toBeTruthy()

      // Advance past deadline: firedOneShot runs and becomes completed; pausedOneShot becomes expired
      await vi.advanceTimersByTimeAsync(5 * minute)
      const list = cron.list()
      expect(list.find(({ id }) => id === firedOneShot.job.id)).toMatchObject({
        enabled: false,
        nextRunAtMs: null,
        status: 'completed',
        scheduledAtMs: at + 5 * minute,
        canToggle: false,
      })
      expect(list.find(({ id }) => id === pausedOneShot.job.id)).toMatchObject({
        enabled: false,
        nextRunAtMs: null,
        status: 'expired',
        scheduledAtMs: at + 5 * minute,
        canToggle: false,
      })
      expect(list.find(({ id }) => id === recurring.job.id)).toMatchObject({
        enabled: false,
        nextRunAtMs: null,
        status: 'paused',
        scheduledAtMs: null,
        canToggle: true,
      })
    } finally {
      cron.stop()
      vi.useRealTimers()
    }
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

  it('catches up missed reminders within 24h once, skips >24h recurring backlog, and catches up overdue one-shot once', async () => {
    vi.useFakeTimers({ now: at })
    using db = openDatabase(':memory:')
    const session = createSession(db, '提醒', at)
    const runs: Array<{ runId: string; text: string }> = []
    const cron = createCronService(db, ({ runId, message }) => { runs.push({ runId, text: message.text }) })
    try {
      const recurring = cron.create({ sessionId: session.id, expression: '* * * * *', timeZone: 'UTC', message: '预定检查' })
      const ancient = cron.create({ sessionId: session.id, expression: '0 * * * *', timeZone: 'UTC', message: '久远循环' })
      const oneShot = cron.create({ sessionId: session.id, expression: 'at:2026-11-26T10:05:00', timeZone: 'UTC', message: '一次性补发' })
      if (recurring.result !== 'saved' || ancient.result !== 'saved' || oneShot.result !== 'saved') throw new Error('未创建定时任务')
      const job: CronJob = recurring.job
      cron.start()
      cron.stop()

      // Downtime of 3 minutes: within 24h window -> recurring slot at +1m catches up ONCE and advances to +4m
      vi.setSystemTime(at + minute * 3)
      cron.start()
      expect(runs.map(({ text }) => text)).toEqual(['预定检查'])
      expect(findCronJob(db, job.id)?.nextRunAtMs).toBe(at + minute * 4)
      expect(listMessages(db, session.id, { limit: 10 })).toHaveLength(1)

      // Next scheduled slot fires normally
      await vi.advanceTimersByTimeAsync(minute)
      expect(runs).toHaveLength(2)

      // Downtime of 25 hours: ancient recurring skips backlog without firing; overdue one-shot catches up ONCE and disables itself
      cron.stop()
      vi.setSystemTime(at + 25 * hour + 10 * minute)
      cron.start()
      expect(runs.map(({ text }) => text)).toEqual(['预定检查', '预定检查', '一次性补发'])
      expect(findCronJob(db, oneShot.job.id)).toMatchObject({ enabled: false, nextRunAtMs: null })
      expect(findCronJob(db, ancient.job.id)?.nextRunAtMs).toBe(at + 26 * hour)

      // Idempotent on restart
      cron.stop()
      cron.start()
      expect(runs).toHaveLength(3)

      expect(cron.delete(job.id)).toBe(true)
      expect(cron.list().map(({ id }) => id)).not.toContain(job.id)
      expect(db.prepare('SELECT count(*) AS count FROM cron_runs WHERE job_id = ?').get(job.id)).toEqual({ count: 2 })
    } finally {
      cron.stop()
      vi.useRealTimers()
    }
  })

  it('negotiates legacy strictObject vs v2 reminder responses on GET, POST, and PATCH via ?v=2', async () => {
    const legacyCronJobSchema = z.strictObject({
      id: idSchema,
      sessionId: idSchema,
      expression: z.string().min(1),
      timeZone: z.string().min(1),
      message: z.string().min(1),
      enabled: z.boolean(),
      createdAtMs: timestampMsSchema,
      updatedAtMs: timestampMsSchema,
      nextRunAtMs: timestampMsSchema.nullable(),
    })

    async function invoke(reminders: ReturnType<typeof createCronService>, method: string, url: string, body?: object, id?: string) {
      const payload = body ? Buffer.from(JSON.stringify(body), 'utf8') : Buffer.alloc(0)
      const request = Object.assign(Readable.from(payload.length ? [payload] : []), {
        method,
        url,
        headers: body ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {},
      }) as unknown as IncomingMessage
      let status = 0
      let text = ''
      const response = {
        writeHead(code: number) { status = code; return this },
        end(chunk?: string | Buffer) { if (chunk) text += chunk.toString() },
      } as unknown as ServerResponse
      await reminderRoute(request, response, reminders, id)
      return { status, json: text ? JSON.parse(text) as unknown : undefined }
    }

    using db = openDatabase(':memory:')
    const session = createSession(db, '协议兼容', at)
    const cron = createCronService(db, () => undefined, () => at)

    // Legacy POST without ?v=2 must satisfy legacy z.strictObject AND current cronJobSchema
    const createdLegacy = await invoke(cron, 'POST', '/api/reminders', {
      sessionId: session.id, runAt: '2026-11-26T10:05:00Z', timeZone: 'UTC', message: '旧版客户端创建',
    })
    expect(createdLegacy.status).toBe(201)
    const legacyJob = legacyCronJobSchema.parse(createdLegacy.json)
    expect(cronJobSchema.parse(createdLegacy.json)).toEqual(legacyJob)

    // Legacy GET & PATCH without ?v=2 omit v2 metadata keys
    const listLegacy = await invoke(cron, 'GET', '/api/reminders')
    expect(listLegacy.status).toBe(200)
    expect(legacyCronJobSchema.array().parse((listLegacy.json as { reminders: unknown }).reminders)).toHaveLength(1)

    const patchedLegacy = await invoke(cron, 'PATCH', `/api/reminders/${legacyJob.id}`, { enabled: false }, legacyJob.id)
    expect(patchedLegacy.status).toBe(200)
    expect(legacyCronJobSchema.parse(patchedLegacy.json)).toMatchObject({ id: legacyJob.id, enabled: false })

    // v2 GET, POST, and PATCH with ?v=2 include authoritative status/scheduledAtMs/canToggle
    const listV2 = await invoke(cron, 'GET', '/api/reminders?v=2')
    expect(listV2.status).toBe(200)
    expect(cronJobSchema.array().parse((listV2.json as { reminders: unknown }).reminders)[0]).toMatchObject({
      id: legacyJob.id,
      status: 'paused',
      scheduledAtMs: at + 5 * minute,
      canToggle: true,
    })

    const createdV2 = await invoke(cron, 'POST', '/api/reminders?v=2', {
      sessionId: session.id, expression: '0 9 * * *', timeZone: 'UTC', message: '新版客户端创建',
    })
    expect(createdV2.status).toBe(201)
    const v2Job = cronJobSchema.parse(createdV2.json)
    expect(v2Job).toMatchObject({ status: 'enabled', scheduledAtMs: null, canToggle: true })

    const patchedV2 = await invoke(cron, 'PATCH', `/api/reminders/${v2Job.id}?v=2`, { enabled: false }, v2Job.id)
    expect(patchedV2.status).toBe(200)
    expect(cronJobSchema.parse(patchedV2.json)).toMatchObject({ id: v2Job.id, status: 'paused', scheduledAtMs: null, canToggle: true })
  })
})
