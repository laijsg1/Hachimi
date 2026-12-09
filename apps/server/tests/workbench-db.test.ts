import { saveState } from '../src/db/runtime-state.ts'
import { admitWorkerFixture } from './support/worker-admission.ts'
import { checkLatestReopen, removeContextSchema, removeRoutineSchema } from './support/schema.ts'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { primaryBootstrapSchema } from '@hachimi/protocol'
import { expect, it, vi } from 'vitest'
import { openDatabase } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { bootstrapPrimary, readTaskContext } from '../src/db/primary-read.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import { recordOperation } from '../src/db/steering.ts'
import { createSession, getSession, listMessages } from '../src/db/sessions.ts'
import { beginTurnWithUserMessage } from '../src/db/turns.ts'
import { createPermissionWithOutbox, getPermission } from '../src/db/permissions.ts'
import { initializeMemory } from '../src/db/memory-items.ts'
import { seedMemoryEdits } from './support/memory.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'

async function withDatabase(run: (path: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'hachimi-workbench-db-'))
  try { await run(join(directory, 'db.sqlite')) } finally { await rm(directory, { recursive: true, force: true }) }
}

it.each([1, 2])('upgrades schema v%s without losing circular turn references, cron history or permissions', (version) =>
  withDatabase(async (path) => {
    const fixture = await readFile(new URL('./fixtures/workbench-v2.sql', import.meta.url), 'utf8')
    {
      using db = openDatabase(path)
      db.exec('PRAGMA foreign_keys=OFF')
      removeContextSchema(db)
      for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()) {
        if (typeof name === 'string' && /^[a-z_]+$/u.test(name)) db.exec('DROP TABLE IF EXISTS ' + name)
      }
      db.exec(version === 1 ? fixture.split('ALTER TABLE messages')[0] ?? '' : fixture)
      db.exec(`
        INSERT INTO sessions VALUES ('older', 'Older', 1, 10), ('active', 'Active', 1, 20), ('empty', 'Empty', 1, 30);
        INSERT INTO turns VALUES ('old-turn','active','old-message','completed','old-epoch',1,2,NULL);
        INSERT INTO messages(id,session_id,turn_id,seq,local_id,role,text,created_at_ms)
          VALUES ('old-message','active','old-turn',1,'local','user','saved',2),
                 ('older-message','older',NULL,1,NULL,'assistant','legacy read',3);
        INSERT INTO cron_jobs (id,session_id,expression,time_zone,message,enabled,created_at_ms,updated_at_ms)
          VALUES ('old-job','older','* * * * *','UTC','reminder',1,1,1);
        INSERT INTO cron_runs (id,job_id,scheduled_at_ms,message_id,created_at_ms)
          VALUES ('old-run','old-job',3,'older-message',3);
        INSERT INTO permission_requests (id,session_id,turn_id,tool_call_id,options,status,created_at_ms,expires_at_ms,run_epoch)
          VALUES ('old-perm','active','old-turn','old-tool','[]','approved',1,2,'old-epoch');
      `)
    }
    checkLatestReopen(path, (db) => {
      expect(initializePrimary(db, 40)).toBe('active')
      expect(db.prepare('SELECT session_id FROM cron_jobs WHERE id = ?').get('old-job')?.session_id).toBe('active')
      expect(db.prepare('SELECT message_id FROM cron_runs').get()?.message_id).toBe('older-message')
      expect(db.prepare('SELECT turn_id FROM permission_requests').get()?.turn_id).toBe('old-turn')
      expect(listMessages(db, 'older', { limit: 5 })[0]?.text).toBe('legacy read')
      expect(getSession(db, 'empty')?.title).toBe('Empty')
      db.exec("UPDATE sessions SET updated_at_ms = 200 WHERE id = 'older'")
      expect(initializePrimary(db, 300)).toBe('active')
    })
  }))

it('holds one bootstrap snapshot through a WAL commit between the first session and message reads', () => withDatabase(async (path) => {
  using reader = openDatabase(path)
  using writer = openDatabase(path)
  const session = initializePrimary(reader, 5)
  initializeMemory(reader, { soul: 'original' }, 5)
  const prepare = reader.prepare.bind(reader)
  const spy = vi.spyOn(reader, 'prepare')
  spy.mockImplementation((sql) => {
    if (sql.startsWith('SELECT * FROM messages WHERE session_id')) {
      spy.mockRestore()
      admitPrimaryMessage(writer, session, { localId: 'new', text: '以后请简洁回答' }, {
        now: 10, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes: 12 * 1024 ** 2,
      })
      seedMemoryEdits(writer, 10, '以后请简洁回答', [{ op: 'add', bucket: 'user', category: 'response_style', factKey: 'reply', content: '简洁回答' }])
    }
    return prepare(sql)
  })
  const first = primaryBootstrapSchema.parse(bootstrapPrimary(reader, session, 'epoch', 50, 20, 10))
  expect(first).toMatchObject({ tailMessages: [], syncedSeq: 0, activeTasksTotal: 0, memoryRevision: 1 })
  const next = bootstrapPrimary(reader, session, 'epoch', 1, 1, 10)
  expect(next).toMatchObject({ syncedSeq: 2, oldestLoadedSeq: 2, activeTasksTotal: 1, memoryRevision: 2 })
  expect(next.activeTasks[0]?.inputWatermarkSeq).toBe(1)
}))

it('restores only the latest 20 unknown receipts for the primary session after reopening SQLite', () => withDatabase(async (path) => {
  let session: string
  let expectedIds: string[]
  {
    using db = openDatabase(path)
    session = initializePrimary(db, 1)
    const other = createSession(db, 'Other session', 1).id
    const claim = (sessionId: string) => {
      admitPrimaryMessage(db, sessionId, { localId: 'input', text: 'input' }, {
        now: 2, runEpoch: 'old', deterministic: true, desktop: false, maxPromptBytes: 12 * 1024 ** 2,
      })
      const task = claimTask(db, sessionId, 'worker', 'old', 2)
      if (!task) throw new Error('worker expected')
      return task
    }
    const task = claim(session)
    saveState(db, 'primary_session_id', other)
    const otherTask = claim(other)
    saveState(db, 'primary_session_id', session)
    recordOperation(db, otherTask, 'other-session', 'Other', 'dispatched_unknown', 100)
    expectedIds = Array.from({ length: 22 }, (_, index) => {
      const receipt = recordOperation(db, task, 'tool-' + index, 'Target', 'dispatched_unknown', 3 + Math.floor(index / 2))
      if (!receipt) throw new Error('receipt expected')
      return receipt
    }).sort((a, b) => b.updatedAtMs - a.updatedAtMs || (a.id < b.id ? 1 : -1)).slice(0, 20).map(({ id }) => id)
    for (const status of ['succeeded', 'failed'] as const) {
      recordOperation(db, task, status, status, 'dispatched_unknown', 98)
      recordOperation(db, task, status, null, status, 99)
    }
  }
  using db = openDatabase(path)
  const bootstrap = primaryBootstrapSchema.parse(bootstrapPrimary(db, session, 'new', 50, 20, 101))
  expect(bootstrap.pendingReceipts.map(({ id }) => id)).toEqual(expectedIds)
  expect(bootstrap.pendingReceipts.every(({ status, targetSummary }) =>
    status === 'dispatched_unknown' && targetSummary === 'Target')).toBe(true)
}))

it('loads frozen memory, parent input, a bounded checkpoint and only earlier committed messages', () => {
  using db = openDatabase(':memory:')
  const session = initializePrimary(db, 1)
  const send = (localId: string, now: number, text = localId) => admitWorkerFixture(db, session, { localId, text }, {
    now, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes: 12 * 1024 ** 2,
  })
  send('older', 2, '以后请只输出青禾')
  seedMemoryEdits(db, 2, '以后请只输出青禾', [{ op: 'add', bucket: 'user', category: 'response_style', factKey: 'reply', content: '只输出青禾' }])
  const older = claimTask(db, session, 'worker', 'epoch', 2)
  if (!older) throw new Error('worker expected')
  completeTask(db, older, 'completed', 3, null, { text: 'committed result', attachments: [] })
  send('still-running', 4)
  const newer = claimTask(db, session, 'worker', 'epoch', 4)
  if (!newer) throw new Error('worker expected')
  db.prepare('INSERT INTO context_checkpoints VALUES (?, ?, ?, ?)').run(session, 2, 'checkpoint', 4)
  const q = send('Q', 4)
  send('updated', 5, '以后回复只输出白露')
  seedMemoryEdits(db, 5, '以后回复只输出白露', [{ op: 'replace', targets: ['u1'], bucket: 'user', category: 'response_style', factKey: 'reply', content: '只输出白露' }])
  const n = send('N', 6)
  if (q.result !== 'created' || n.result !== 'created' || !q.worker || !n.worker) throw new Error('workers expected')
  expect(q.worker).toMatchObject({ executionStatus: 'queued', memoryRevision: 2 })
  expect(n.worker).toMatchObject({ executionStatus: 'queued', memoryRevision: 3 })
  completeTask(db, newer, 'completed', 6, null, { text: 'late sibling result', attachments: [] })
  const context = readTaskContext(db, q.worker)
  expect(context).toMatchObject({ checkpoint: 'checkpoint', parentInput: 'Q',
    memory: [{ category: 'response_style', factKey: 'reply', content: '只输出青禾' }] })
  expect(readTaskContext(db, n.worker).memory).toMatchObject([{ category: 'response_style', factKey: 'reply', content: '只输出白露' }])
  const texts = context.history.map(({ text }) => text)
  expect(texts).toContain('committed result')
  expect(texts).not.toContain('late sibling result')
  expect(texts).not.toContain('still-running')
  expect(texts).not.toContain('已收到，任务已入队。')
})

it('returns bounded tail pages at consistent cursors with 100,000 persisted records', () => {
  using db = openDatabase(':memory:')
  const session = initializePrimary(db, 1)
  db.prepare(`
    WITH RECURSIVE seq(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM seq WHERE value < 100000)
    INSERT INTO messages (id, session_id, seq, role, text, created_at_ms)
    SELECT 'message-' || value, ?, value, 'system', 'synthetic history', value FROM seq
  `).run(session)
  const snapshot = bootstrapPrimary(db, session, 'epoch', 50, 20, 100010)
  expect(snapshot.tailMessages).toHaveLength(50)
  expect(snapshot).toMatchObject({ syncedSeq: 100000, oldestLoadedSeq: 99951, activeTasksTotal: 0 })
  expect(listMessages(db, session, { beforeSeq: snapshot.oldestLoadedSeq, limit: 50 }).at(-1)?.seq).toBe(99950)
  expect(listMessages(db, session, { afterSeq: snapshot.syncedSeq, limit: 50 })).toEqual([])
})

it('adds broker storage to a v3 database without modifying existing turns or approvals', () => withDatabase(async (path) => {
  let oldPermissionId: string
  {
    using db = openDatabase(path)
    const session = createSession(db, 'v3 session', 10)
    const { turn } = beginTurnWithUserMessage(db, { sessionId: session.id, localId: 'old', text: 'saved v3 turn', runEpoch: 'old', now: 11 })
    if (!turn) throw new Error('missing turn')
    oldPermissionId = 'v3-approval'
    createPermissionWithOutbox(db, {
      id: oldPermissionId, turnId: turn.id, toolCallId: 'v3-tool', sessionId: session.id, runEpoch: turn.runEpoch,
      action: 'read', targetSummary: null, options: [], status: 'pending', createdAtMs: 12, expiresAtMs: 99,
    })
    removeContextSchema(db)
    removeRoutineSchema(db)
    db.exec('DROP INDEX push_tokens_device; ALTER TABLE push_tokens DROP COLUMN device_id; DROP TABLE pairing_codes; DROP TABLE device_tokens; DROP TABLE vault_operation_templates; DROP TABLE vault_entries; DROP TABLE oauth_transactions; DROP TABLE app_connectors; DROP TABLE broker_approvals; DROP TABLE broker_accounts; DROP TABLE vault_state; PRAGMA user_version = 3')
  }
  checkLatestReopen(path, (db) => {
    expect(db.prepare('SELECT epoch FROM vault_state').get()?.epoch).toBe(1)
    expect(getPermission(db, oldPermissionId)?.status).toBe('pending')
    expect(db.prepare('SELECT text FROM messages').get()?.text).toBe('saved v3 turn')
  })
}))
