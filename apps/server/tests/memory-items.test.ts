import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { openDatabase } from '../src/db/database.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { workerMemoryAt, workerMemoryPrivacyRevision, initializeMemory, memoryAt, readMemory, readPendingMemory, recordInvalidMemoryReply } from '../src/db/memory-items.ts'
import { admitWorkerFixture } from './support/worker-admission.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { createSession, insertTimelineMessage } from '../src/db/sessions.ts'
import { saveState } from '../src/db/runtime-state.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { drainMemory } from './support/memory.ts'
import { checkLatestReopen, expectLatestSchema, removeMemoryItemsSchema } from './support/schema.ts'

const options = { now: 5, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes: 100_000 }
type DB = ReturnType<typeof openDatabase>

function admit(db: DB, session: string, localId: string, text: string) {
  const result = admitWorkerFixture(db, session, { localId, text }, options)
  if (result.result !== 'created' || !result.worker) throw new Error('worker expected')
  return result.worker
}

async function withDatabase(run: (path: string) => void) {
  const directory = await mkdtemp(join(tmpdir(), 'hachimi-memory-v10-'))
  try { run(join(directory, 'db.sqlite')) } finally { await rm(directory, { recursive: true, force: true }) }
}

it('upgrades v9 with lossless Unicode chunks and preserves queued snapshots on both sides of the cutover', () => withDatabase((path) => {
  const long = '汉'.repeat(433) + '。第二段内容。\n\n' + '\0' + '🍵'.repeat(550) + '已保留。'
  const before = '先列出来源'
  let queued: ReturnType<typeof admit>
  let atCutover: ReturnType<typeof admit>
  let session: string
  {
    using db = openDatabase(path)
    session = initializePrimary(db, 1)
    saveState(db, 'memory_revision', '2')
    queued = admit(db, session, 'Q', '旧任务 Q')
    saveState(db, 'memory_revision', '3')
    atCutover = admit(db, session, 'N', '切换时任务 N')
    removeMemoryItemsSchema(db)
    db.exec("PRAGMA user_version = 9; INSERT INTO memory_docs VALUES ('soul', '已更新', 3, 3), ('memory', '', 3, 3), ('user', '', 1, 1);")
    db.prepare("UPDATE memory_docs SET content = ? WHERE key = 'memory'").run(long)
    db.prepare("INSERT INTO memory_history VALUES ('soul', 2, ?), ('soul', 3, '已更新'), ('memory', 3, ?)").run(before, long)
    saveState(db, 'memory_migrated', '1')
  }
  using db = openDatabase(path)
  expectLatestSchema(db)
  expect(db.prepare("SELECT value FROM kv_state WHERE key = 'memory_items_start_revision'").get()).toEqual({ value: '3' })
  expect(queued.memoryRevision).toBe(2)
  expect(readTaskContext(db, queued).memory).toEqual([{ category: 'response_style', factKey: 'legacy_soul_000000', content: before }])
  expect(atCutover.memoryRevision).toBe(3)
  const migrated = readTaskContext(db, atCutover).memory
  const chunks = migrated.filter(({ category }) => category === 'ongoing_fact')
  expect(chunks.map(({ content }) => content).join('')).toBe(long)
  expect(chunks[0]?.content.endsWith('\n\n')).toBe(true)
  expect(chunks.every(({ content }) => Array.from(content).length <= 500)).toBe(true)
  expect(readMemory(db).docs.find(({ key }) => key === 'memory')?.content).toBe(long)
  admit(db, session, 'forget', '忘掉已更新')
  drainMemory(db, 6, '忘掉已更新', [{ op: 'forget', targetIds: ['legacy_soul_000000'] }])
  expect(readMemory(db).revision).toBe(4)
  expect(memoryAt(db, 4).every(({ category }) => category !== 'response_style')).toBe(true)
  expect(readTaskContext(db, queued).memory).toEqual([])
  expect(readTaskContext(db, atCutover).memory).toEqual(chunks)
  using reopened = openDatabase(path)
  expectLatestSchema(reopened)
  expect(readMemory(reopened)).toEqual(readMemory(db))
  expect(readTaskContext(reopened, atCutover).memory).toEqual(chunks)
}))

it('keeps every v9 overflow chunk active for v32 consolidation without turning overflow into a forget', () => withDatabase((path) => {
  const long = '字'.repeat(32768)
  {
    using db = openDatabase(path)
    removeMemoryItemsSchema(db)
    db.exec('PRAGMA user_version = 9')
    const insert = db.prepare('INSERT INTO memory_docs VALUES (?, ?, 1, 1)')
    for (const key of ['soul', 'user', 'memory']) insert.run(key, long)
    saveState(db, 'memory_migrated', '1')
  }
  checkLatestReopen(path, (db) => {
    const current = readMemory(db)
    expect(current.revision).toBe(1)
    expect(current.items).toHaveLength(3 * Math.ceil(long.length / 500))
    expect(new Set(current.items.map(row => row.handle)).size).toBe(current.items.length)
    expect(current.budgets!.user.usedBytes).toBeGreaterThan(3584)
    expect(current.budgets!.memory.usedBytes).toBeGreaterThan(7168)
    const original = memoryAt(db, 1)
    for (const category of ['response_style', 'user_profile', 'ongoing_fact']) {
      expect(original.filter((item) => item.category === category).map(({ content }) => content).join('')).toBe(long)
    }
    expect(db.prepare("SELECT count(*) AS n FROM memory_items WHERE status='forgotten'").get()?.n).toBe(0)
  })
}))

it('marks an empty workspace import once and rolls the marker back when an insert fails', () => {
  using db = openDatabase(':memory:')
  db.exec("CREATE TRIGGER reject_memory BEFORE INSERT ON memory_items BEGIN SELECT raise(ABORT, 'test failure'); END;")
  expect(() => initializeMemory(db, { soul: 'custom' }, 1)).toThrow('test failure')
  expect(db.prepare("SELECT value FROM kv_state WHERE key = 'memory_migrated'").get()).toBeUndefined()
  db.exec('DROP TRIGGER reject_memory')
  initializeMemory(db, {}, 2)
  initializeMemory(db, { soul: 'late file' }, 3)
  expect(db.prepare("SELECT value FROM kv_state WHERE key = 'memory_migrated'").get()).toEqual({ value: '1' })
  expect(readMemory(db).items).toEqual([])
})

it('preserves unrelated facts beyond 120 items and tombstones explicitly forgotten versions', () => {
  using db = openDatabase(':memory:')
  const session = initializePrimary(db, 1)
  const insert = db.prepare(`
    INSERT INTO memory_items (id, category, fact_key, content, status, created_revision, created_at_ms, updated_at_ms)
    VALUES (?, ?, ?, ?, 'active', 1, ?, ?)
  `)
  insert.run('older', 'ongoing_fact', 'older', 'the oldest ongoing fact', 2, 2)
  insert.run('newer', 'ongoing_fact', 'newer', 'a newer ongoing fact', 3, 3)
  for (let i = 0; i < 118; i++) insert.run('profile-' + i, 'user_profile', 'field-' + i, 'profile data', 1, 1)
  admit(db, session, 'person', '我叫青禾')
  drainMemory(db, 5, '我叫青禾', [{ op: 'upsert', category: 'user_profile', factKey: 'name', content: '姓名：青禾' }])
  expect(memoryAt(db, 1).map(({ factKey }) => factKey)).toContain('older')
  expect(readMemory(db).items).toHaveLength(121)
  expect(readMemory(db).items.some(({ factKey }) => factKey === 'older')).toBe(true)
  admit(db, session, 'replace', 'remember that my name is 白露')
  const original = readMemory(db).items.find(({ factKey }) => factKey === 'name')
  drainMemory(db, 6, 'remember that my name is 白露', [
    { op: 'upsert', category: 'user_profile', factKey: 'name', content: '姓名：白露', replacesId: original!.id },
  ])
  const replaced = readMemory(db).items.find(({ factKey }) => factKey === 'name')
  expect(replaced).toMatchObject({ content: '姓名：白露' })
  expect(db.prepare("SELECT retired_revision, superseded_by_id FROM memory_items WHERE status = 'superseded'").get())
    .toEqual({ retired_revision: 3, superseded_by_id: replaced?.id })
  admit(db, session, 'forget', 'forget my name')
  drainMemory(db, 7, 'forget my name', [{ op: 'forget', targetIds: [replaced!.id] }])
  expect(readMemory(db)).toMatchObject({ revision: 4, items: expect.not.arrayContaining([expect.objectContaining({ factKey: 'name' })]) })
  for (const revision of [2, 3]) {
    expect(workerMemoryAt(db, revision)).not.toContainEqual(expect.objectContaining({ factKey: 'name' }))
    expect(memoryAt(db, revision)).toContainEqual({ category: 'user_profile', factKey: 'name', content: '[forgotten]' })
  }
  expect(memoryAt(db, 4)).not.toContainEqual(expect.objectContaining({ factKey: 'name' }))
})

it('includes only the adjacent assistant message from the same session within 1024 UTF-8 bytes', () => {
  using db = openDatabase(':memory:')
  const session = initializePrimary(db, 1)
  const another = createSession(db, 'Another session', 1)
  const assistant = (sessionId: string, id: string, text: string) => insertTimelineMessage(db, {
    id, sessionId, role: 'assistant', text, turnId: null, localId: null, createdAtMs: 3, attachments: [],
  })
  const previous = '选 npm 还是 pnpm？' + '🍵'.repeat(400)
  assistant(session, 'adjacent', previous)
  assistant(another.id, 'other', 'Unrelated answer')
  admit(db, session, 'short', '用 pnpm')
  const pending = readPendingMemory(db)!
  expect(pending.adjacentAssistantText).toMatch(/^选 npm 还是 pnpm？🍵/u)
  expect(previous.startsWith(pending.adjacentAssistantText)).toBe(true)
  expect(Buffer.byteLength(pending.adjacentAssistantText)).toBeGreaterThan(1020)
  expect(Buffer.byteLength(pending.adjacentAssistantText)).toBeLessThanOrEqual(1024)
})

it('skips invalid replacements and duplicate fact keys without evicting unrelated facts', () => {
  using db = openDatabase(':memory:')
  const session = initializePrimary(db, 1)
  const insert = db.prepare(`
    INSERT INTO memory_items (id, category, fact_key, content, status, created_revision, created_at_ms, updated_at_ms)
    VALUES (?, ?, ?, ?, 'active', 1, 1, ?)
  `)
  for (let i = 0; i < 115; i++) insert.run('profile-' + i, 'user_profile', 'profile-' + i, 'profile', 1)
  insert.run('fact', 'ongoing_fact', 'fact', 'fact', 100)
  insert.run('older-pref', 'preference', 'older-pref', 'preference', 20)
  insert.run('newer-pref', 'preference', 'newer-pref', 'preference', 30)
  insert.run('older-style', 'response_style', 'older-style', 'style', 2)
  insert.run('newer-style', 'response_style', 'newer-style', 'style', 4)
  admit(db, session, 'batch', '保存新资料')
  const upsert = (factKey: string, content: string, replacesId?: string) =>
    ({ op: 'upsert', category: 'user_profile', factKey, content, replacesId } as const)
  drainMemory(db, 110, '保存新资料', [
    upsert('invalid', 'missing', 'missing-id'),
    upsert('new-a', 'first'), upsert('new-a', 'duplicate'),
    upsert('new-b', 'second'), upsert('new-c', 'third'), upsert('new-d', 'fourth'),
  ])
  const keys = readMemory(db).items.map(({ factKey }) => factKey)
  expect(keys).toHaveLength(124)
  expect(keys).toEqual(expect.arrayContaining(['newer-style', 'new-a', 'new-b', 'new-c', 'new-d']))
  expect(keys).toEqual(expect.arrayContaining(['fact', 'older-pref', 'newer-pref', 'older-style']))
  expect(keys).not.toContain('invalid')
  expect(readMemory(db).items.find(({ factKey }) => factKey === 'new-a')?.content).toBe('first')
  expect(memoryAt(db, 1)).toHaveLength(120)
})

it('retains the first invalid reply across restart and skips only that message on its second failure', () => withDatabase((path) => {
  {
    using db = openDatabase(path)
    const session = initializePrimary(db, 1)
    admit(db, session, 'one', 'first queued message')
    admit(db, session, 'two', 'next queued message')
    const pending = readPendingMemory(db)!
    expect(recordInvalidMemoryReply(db, pending)).toBe('retry')
    expect(readPendingMemory(db)?.source).toBe(pending.source)
  }
  using db = openDatabase(path)
  const pending = readPendingMemory(db)!
  expect(recordInvalidMemoryReply(db, pending)).toBe('processed')
  expect(readPendingMemory(db)?.text).toBe('next queued message')
  expect(recordInvalidMemoryReply(db, pending)).toBe('gone')
  expect(readMemory(db).items).toEqual([])
  expectLatestSchema(db)
}))

it.each(['active', 'superseded'])('forgets a branched chain from an ancestor with a %s head', status => {
  using db = openDatabase(':memory:')
  const session = initializePrimary(db, 1)
  const insert = db.prepare(`INSERT INTO memory_items
    (id, category, fact_key, content, status, created_revision, retired_revision, superseded_by_id, created_at_ms, updated_at_ms)
    VALUES (?, 'preference', ?, ?, ?, ?, ?, ?, 1, 1)`)
  insert.run('head', 'key', 'fourth value', status, 4, status === 'active' ? null : 5, null)
  insert.run('middle', 'key', 'third value', 'superseded', 3, 4, 'head')
  insert.run('sibling', 'other-key', 'second value', 'superseded', 2, 4, 'head')
  insert.run('root', 'key', 'first value', 'superseded', 1, 3, 'middle')
  insert.run('keep', 'keep', 'unrelated', 'active', 1, null, null)
  const queued = admit(db, session, 'queued', 'ordinary request')
  expect(readTaskContext(db, queued).memory.map(f => f.content)).toContain('first value')
  saveState(db, 'memory_revision', '7')
  expect(forgetMemoryItem(db, 'root', 10)?.revision).toBe(8)
  expect(workerMemoryPrivacyRevision(db)).toBe(8)
  expect(db.prepare("SELECT id, retired_revision FROM memory_items WHERE content='[forgotten]' AND status='forgotten' ORDER BY id").all())
    .toEqual([{ id: 'head', retired_revision: status === 'active' ? 8 : 5 }, { id: 'middle', retired_revision: 4 },
      { id: 'root', retired_revision: 3 }, { id: 'sibling', retired_revision: 4 }])
  expect(readTaskContext(db, queued).memory).toMatchObject([{ category: 'preference', factKey: 'keep', content: 'unrelated' }])
  expect(forgetMemoryItem(db, 'sibling', 11)).toBeUndefined()
  expect(readMemory(db).revision).toBe(8)
})
