import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { cronJobSchema } from '@hachimi/protocol'
import type { CronJob } from '@hachimi/protocol'
import { isOneShotExpression } from '../proactive/cron-schedule.ts'
import { settleContextEntry } from './context-archive.ts'
import { transaction } from './database.ts'
import { insertOutbox } from './outbox.ts'
import { insertMessage } from './sessions.ts'

function fromRow(row: Record<string, SQLOutputValue>) {
  return cronJobSchema.parse({
    id: row.id, sessionId: row.session_id, expression: row.expression, timeZone: row.time_zone,
    message: row.message, enabled: row.enabled === 1, nextRunAtMs: row.next_run_at_ms,
    createdAtMs: row.created_at_ms, updatedAtMs: row.updated_at_ms,
  })
}

export function listCronJobs(db: DatabaseSync) {
  return db.prepare('SELECT * FROM cron_jobs WHERE deleted_at_ms IS NULL ORDER BY created_at_ms, id').all().map(fromRow)
}

export function findCronJob(db: DatabaseSync, id: string) {
  const row = db.prepare('SELECT * FROM cron_jobs WHERE id = ? AND deleted_at_ms IS NULL').get(id)
  if (row) return fromRow(row)
}

export function saveCronJob(db: DatabaseSync, job: CronJob) {
  db.prepare(`
    INSERT INTO cron_jobs (id, session_id, expression, time_zone, message, enabled, next_run_at_ms, created_at_ms, updated_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id, expression = excluded.expression,
      time_zone = excluded.time_zone, message = excluded.message, enabled = excluded.enabled,
      next_run_at_ms = excluded.next_run_at_ms, updated_at_ms = excluded.updated_at_ms
    WHERE cron_jobs.deleted_at_ms IS NULL
  `).run(job.id, job.sessionId, job.expression, job.timeZone, job.message, Number(job.enabled), job.nextRunAtMs,
    job.createdAtMs, job.updatedAtMs)
}

export function deleteCronJob(db: DatabaseSync, id: string, now: number) {
  return db.prepare(`
    UPDATE cron_jobs SET deleted_at_ms = ?, updated_at_ms = ?, enabled = 0, next_run_at_ms = NULL
    WHERE id = ? AND deleted_at_ms IS NULL
  `).run(now, now, id).changes === 1
}

export function nextCronAt(db: DatabaseSync) {
  const row = db.prepare(`
    SELECT next_run_at_ms FROM cron_jobs WHERE enabled = 1 AND deleted_at_ms IS NULL AND next_run_at_ms IS NOT NULL
    ORDER BY next_run_at_ms LIMIT 1
  `).get()
  return typeof row?.next_run_at_ms === 'number' ? row.next_run_at_ms : undefined
}

export function dueCronJobs(db: DatabaseSync, now: number) {
  return db.prepare(`
    SELECT * FROM cron_jobs WHERE enabled = 1 AND deleted_at_ms IS NULL AND next_run_at_ms <= ?
    ORDER BY next_run_at_ms, id
  `).all(now).map(fromRow)
}

export function setCronNextRun(db: DatabaseSync, jobId: string, next: number | null) {
  db.prepare('UPDATE cron_jobs SET next_run_at_ms = ? WHERE id = ?').run(next, jobId)
}

export function hasScheduledCronRun(db: DatabaseSync, jobId: string, scheduledAtMs: number) {
  const row = db.prepare(`
    SELECT 1 AS found FROM cron_runs WHERE job_id = ? AND scheduled_at_ms = ? AND scheduled_at_ms > 0 LIMIT 1
  `).get(jobId, scheduledAtMs)
  return Boolean(row)
}

export function recordCronRun(db: DatabaseSync, jobId: string, scheduledAtMs: number, nextRunAtMs: number | null, now: number) {
  return transaction(db, () => {
    const job = findCronJob(db, jobId)
    if (!job?.enabled || job.nextRunAtMs !== scheduledAtMs || scheduledAtMs > now) return
    const runId = randomUUID()
    const inserted = db.prepare(`
      INSERT INTO cron_runs(id, job_id, scheduled_at_ms, created_at_ms) VALUES (?, ?, ?, ?)
      ON CONFLICT(job_id, scheduled_at_ms) DO NOTHING
    `).run(runId, job.id, scheduledAtMs, now)
    if (isOneShotExpression(job.expression)) {
      db.prepare('UPDATE cron_jobs SET next_run_at_ms = NULL, enabled = 0, updated_at_ms = ? WHERE id = ?').run(now, job.id)
    } else {
      setCronNextRun(db, job.id, nextRunAtMs)
    }
    if (!inserted.changes) return
    return publishableRun(db, job, runId, now)
  })
}

export function recordManualCronRun(db: DatabaseSync, jobId: string, key: string, now: number) {
  return transaction(db, () => {
    const job = findCronJob(db, jobId)
    if (!job) return undefined
    const runId = createHash('sha256').update(JSON.stringify([jobId, key])).digest('hex')
    if (db.prepare('SELECT 1 FROM cron_runs WHERE id = ?').get(runId)) return { runId }
    const earliest = db.prepare('SELECT min(scheduled_at_ms) AS slot FROM cron_runs WHERE job_id = ?').get(jobId)?.slot
    const slot = Math.min(-now - 1, typeof earliest === 'number' ? earliest - 1 : 0)
    db.prepare('INSERT INTO cron_runs(id, job_id, scheduled_at_ms, created_at_ms) VALUES (?, ?, ?, ?)')
      .run(runId, jobId, slot, now)
    return publishableRun(db, job, runId, now)
  })
}

function publishableRun(db: DatabaseSync, job: CronJob, runId: string, now: number) {
  const message = insertMessage(db, {
    id: randomUUID(), sessionId: job.sessionId, turnId: null, localId: null, role: 'assistant',
    kind: 'scheduled_reminder', text: job.message, attachments: [], createdAtMs: now,
  })
  db.prepare('UPDATE cron_runs SET message_id = ? WHERE id = ?').run(message.id, runId)
  settleContextEntry(db, job.sessionId, message.id, now, 'reminder')
  insertOutbox(db, {
    kind: 'scheduled_reminder', sessionId: job.sessionId, dedupeKey: runId, now,
    payload: { messageId: message.id },
  })
  return { runId, message }
}
