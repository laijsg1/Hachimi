import { expect, it } from 'vitest'
import { recordManualCronRun, saveCronJob, findCronJob } from '../src/db/cron.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { latestVersion } from '../src/db/migrations.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { importLegacyMemory, memoryAt, readMemory } from '../src/db/memory-items.ts'
import { createTaskThreadInTransaction, existingTaskThreadFromSource, taskThreadSource } from '../src/db/task-thread-admission.ts'
import { createSession, insertTimelineMessage } from '../src/db/sessions.ts'
import { attachmentFormat } from '../src/services/attachment-format.ts'

it('loads inherited source, preserves provenance, and enables title inference for new forks at SQLite v17', () => {
  using db = openDatabase(':memory:')
  const now = Date.now()
  const primary = createSession(db, '主会话', now)
  const unrelated = createSession(db, '另一会话', now)
  const source = insertTimelineMessage(db, { id: 'source-question', sessionId: primary.id, localId: null, turnId: null,
    role: 'user', text: '如何分批清点归档？', attachments: [], createdAtMs: now })
  const answer = insertTimelineMessage(db, { id: 'source-answer', sessionId: primary.id, localId: null, turnId: null,
    role: 'assistant', text: '按批次校验清单。', attachments: [], createdAtMs: now })
  const preview = taskThreadSource(db, primary.id, answer.id, true)
  expect(preview).toEqual({
    sessionId: null, selected: [{ role: 'user', text: source.text }, { role: 'assistant', text: answer.text }],
  })
  expect(taskThreadSource(db, unrelated.id, answer.id, true)).toBeUndefined()
  const created = transaction(db, () => createTaskThreadInTransaction(db, primary.id, {
    fromMessageId: answer.id, localId: 'fork-claim', text: '继续按月份归档。',
  }, { now, runEpoch: 'epoch', maxPromptBytes: 12 * 1024 * 1024 }, { key: 'client:fork-claim' }))
  if (created.result !== 'created') throw new Error(created.result)
  expect(db.prepare('SELECT needs_title FROM task_threads').get()).toEqual({ needs_title: 1 })
  expect(taskThreadSource(db, primary.id, created.taskThread.sessionId, false)).toEqual({
    ...preview, sessionId: created.taskThread.sessionId,
  })
  expect(existingTaskThreadFromSource(db, primary.id, answer.id, now)?.taskThread.sessionId).toBe(created.taskThread.sessionId)
  expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
})

it('forgets only the selected memory and preserves historical revisions', () => {
  using db = openDatabase(':memory:')
  const now = Date.now()
  importLegacyMemory(db, [{ key: 'user', content: '一条需要移除的偏好。', revision: 1, updatedAtMs: now }], 1)
  const [item] = readMemory(db).items
  if (!item) throw new Error('没有记忆条目')
  expect(forgetMemoryItem(db, item.id, now + 1)).toMatchObject({ revision: 2, items: [] })
  expect(forgetMemoryItem(db, item.id, now + 2)).toBeUndefined()
  expect(memoryAt(db, 1)).toEqual([{ category: item.category, factKey: item.factKey, content: item.content }])
  expect(memoryAt(db, 2)).toEqual([])
})

it('trial reminders publish one message and keep the regular schedule', () => {
  using db = openDatabase(':memory:')
  const now = Date.now()
  const session = createSession(db, '提醒会话', now)
  const job = { id: 'test-reminder', sessionId: session.id, expression: '0 9 * * *', timeZone: 'Asia/Shanghai',
    message: '早间提醒', enabled: false, nextRunAtMs: null, createdAtMs: now, updatedAtMs: now }
  saveCronJob(db, job)
  const trial = recordManualCronRun(db, job.id, 'first', now)
  expect(trial).toMatchObject({ message: { sessionId: session.id, text: job.message, kind: 'scheduled_reminder' } })
  expect(recordManualCronRun(db, job.id, 'first', now)).toEqual({ runId: trial?.runId })
  expect(recordManualCronRun(db, job.id, 'second', now)?.runId).not.toBe(trial?.runId)
  expect(findCronJob(db, job.id)).toEqual(job)
  expect(db.prepare('SELECT count(*) AS total FROM cron_runs').get()).toEqual({ total: 2 })
})

it('recognizes PDF and HEIC signatures while rejecting truncated or mislabeled uploads', () => {
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n')
  const heic = Buffer.from('000000186674797068656963000000006d69663168656963', 'hex')
  expect(attachmentFormat(pdf, 'application/pdf')).toMatchObject({ mediaType: 'application/pdf' })
  expect(attachmentFormat(heic, 'image/heic')).toMatchObject({ mediaType: 'image/heic' })
  expect(() => attachmentFormat(pdf.subarray(0, 8), 'application/pdf')).toThrow()
  expect(() => attachmentFormat(heic.subarray(0, 12), 'image/heic')).toThrow()
})
