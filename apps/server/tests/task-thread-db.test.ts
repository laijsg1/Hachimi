import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { openDatabase, transaction } from '../src/db/database.ts'
import { latestVersion } from '../src/db/migrations.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { findTaskThread, listTaskThreads, readThreadForRouter, recentTaskDirectories, recordTaskThreadOutput, setTaskThreadStatusLabel } from '../src/db/task-threads.ts'
import { insertRouterDecision } from '../src/db/router-decisions.ts'
import { claimTask, completeTask, insertTask } from '../src/db/primary-tasks.ts'
import { createSession, insertTimelineMessage, listMessagesV2 } from '../src/db/sessions.ts'

const now = 1_000_000_000
const options = { now, runEpoch: 'epoch', deterministic: false, desktop: false, maxPromptBytes: 10 * 1024 ** 2 }

it('migrates real v13 data, self-references, Router decisions and uniqueness to v14 and reopens the database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hachimi-schema-v14-'))
  const database = join(dir, 'hachimi.sqlite')
  try {
    const primary = (() => {
      using db = openDatabase(database, 13)
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 13 })
      expect(db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'messages'").get()?.sql).not.toContain('task_thread_anchor')
      const session = createSession(db, 'primary', now)
      return transaction(db, () => {
        const turn = insertTask(db, { sessionId: session.id, userMessageId: 'one', source: 'router',
          title: 'Router', inputWatermarkSeq: 1, memoryRevision: 1, runEpoch: 'epoch', now })
        const original = insertTimelineMessage(db, { id: 'one', sessionId: session.id, turnId: turn.id,
          localId: 'one', role: 'user', text: 'Original question', createdAtMs: now, attachments: [] })
        const reply = insertTimelineMessage(db, { id: 'two', sessionId: session.id, turnId: null,
          localId: 'two', role: 'user', text: 'Followup', createdAtMs: now, attachments: [] }, undefined, original.id)
        insertRouterDecision(db, turn, true, now)
        db.prepare("UPDATE router_decisions SET phase = 'committed', committed_action = 'direct_reply' WHERE router_turn_id = ?").run(turn.id)
        return { session, original, reply }
      })
    })()
    for (let reopen = 0; reopen < 2; reopen++) {
      using db = openDatabase(database, 14)
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 14 })
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'messages_reply_to'").get()?.sql).toContain('reply_to_message_id')
      expect(listMessagesV2(db, primary.session.id, { limit: 10 })).toEqual([primary.original, primary.reply])
      expect(db.prepare("SELECT committed_action FROM router_decisions WHERE committed_action = 'direct_reply'").get()).toBeTruthy()
      expect(() => db.prepare('UPDATE messages SET seq = 1 WHERE id = ?').run(primary.reply.id)).toThrow(/UNIQUE/u)
      expect(() => db.prepare("UPDATE messages SET local_id = 'one' WHERE id = ?").run(primary.reply.id)).toThrow(/UNIQUE/u)
      expect(() => db.prepare("UPDATE messages SET reply_to_message_id = 'missing' WHERE id = ?").run(primary.reply.id)).toThrow(/FOREIGN KEY/u)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('starts fresh at v17, filters by ownership, and retains the 20 most recently used canonical directories', () => {
  using db = openDatabase(':memory:')
  const primary = createSession(db, 'primary', now)
  const foreign = createSession(db, 'other primary', now)
  for (let i = 0; i < 24; i++) {
    const owner = i < 23 ? primary : foreign
    const cwd = '/projects/' + (i === 22 ? 11 : i)
    const opened = transaction(db, () => createTaskThreadInTransaction(db, owner.id, { localId: 'a' + i, text: 'test', cwd },
      { ...options, now: now + i }, { key: 'client:' + i }))
    if (opened.result !== 'created') throw new Error(opened.result)
    expect(opened.anchor.taskThread).toMatchObject({ sessionId: opened.turn.sessionId, cwd })
    if (owner.id === primary.id) {
      const task = claimTask(db, primary.id, 'worker', options.runEpoch, now + i)
      if (!task) throw new Error('task did not start')
      completeTask(db, task, 'completed', now + i, null, { text: 'done', attachments: [] })
    }
  }
  expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  const recent = recentTaskDirectories(db, primary.id)
  expect(recent).toHaveLength(20)
  expect(recent.slice(0, 3)).toEqual(['/projects/11', '/projects/21', '/projects/20'])
  expect(new Set(recent).size).toBe(20)
  expect(recent).not.toContain('/projects/23')
  expect(listTaskThreads(db, primary.id, now + 23)).toHaveLength(23)
  expect(listTaskThreads(db, primary.id, now + 22 + (7 * 86_400_000))).toEqual([])
  expect(listTaskThreads(db, foreign.id, now + 30 * 86_400_000)).toMatchObject([{ status: 'queued' }])
})

it('bounds Router thread reads by UTF-8 bytes and preserves the latest message role and sequence', () => {
  using db = openDatabase(':memory:')
  const primary = createSession(db, 'primary', now)
  const opened = transaction(db, () => createTaskThreadInTransaction(db, primary.id, { localId: 'size', text: 'test' },
    options, { key: 'client:size' }))
  if (opened.result !== 'created') throw new Error(opened.result)
  const turn = claimTask(db, primary.id, 'worker', options.runEpoch, now)
  if (!turn) throw new Error('task did not start')
  completeTask(db, turn, 'completed', now + 1, null, { text: '🧪'.repeat(15_000), attachments: [] })
  const result = readThreadForRouter(db, turn.sessionId, 12)
  expect(result).toMatchObject({
    dataOnly: true, source: 'task_thread', watermarkSeq: 2,
    messages: [{ seq: 2, role: 'assistant', provenance: 'assistant_output' }],
  })
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(16 * 1024)
  expect(result.messages[0]?.text).toMatch(/^(?:🧪)+\n…\[已省略中间内容\]…\n(?:🧪)+$/u)
})

it('skips leading progress and pure report link lines in latestPreview and updates statusLabel cleanly', () => {
  using db = openDatabase(':memory:')
  const primary = createSession(db, 'primary', now)
  const opened = transaction(db, () => createTaskThreadInTransaction(db, primary.id, { localId: 'preview', text: 'research' },
    options, { key: 'client:preview' }))
  if (opened.result !== 'created') throw new Error(opened.result)
  const sessionId = opened.taskThread.sessionId
  expect(setTaskThreadStatusLabel(db, sessionId, '正在检索网页资料。', now + 1)).toBe(true)
  expect(setTaskThreadStatusLabel(db, sessionId, '正在检索网页资料。', now + 2)).toBe(false)
  expect(findTaskThread(db, sessionId)?.statusLabel).toBe('正在检索网页资料。')

  recordTaskThreadOutput(db, sessionId, now + 3, '正在获取网页...\n[报告](reports/summary.md)\n## 核心结论\n- 第一点：已核实原始出处\n- 第二点：时间线一致')
  expect(findTaskThread(db, sessionId)?.latestPreview).toBe('核心结论\n第一点：已核实原始出处\n第二点：时间线一致')

  recordTaskThreadOutput(db, sessionId, now + 4, '正在整理...')
  expect(findTaskThread(db, sessionId)?.latestPreview).toBeNull()

  expect(setTaskThreadStatusLabel(db, sessionId, null, now + 5)).toBe(true)
  expect(findTaskThread(db, sessionId)?.statusLabel).toBeNull()
})
