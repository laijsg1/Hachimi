import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { openDatabase } from '../src/db/database.ts'
import { latestVersion } from '../src/db/migrations.ts'
import { memoryRevision, readMemory, recordHumanMemoryMessage, workerMemoryPrivacyRevision } from '../src/db/memory-items.ts'
import { claimReview, defaultReviewWindowMessages, finishReview, legacyReviewWindowMessages } from '../src/db/memory-review.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { hasExternalForget } from '../src/db/memory-privacy.ts'
import { expectLatestSchema } from './support/schema.ts'
import { migrate } from '../src/db/migrations.ts'
import { memoryChanges } from '../src/db/memory-diff.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import type { MemoryEdit } from '../src/db/memory-write.ts'
import { createSession, insertTimelineMessage } from '../src/db/sessions.ts'
import { routerSeedMemory } from '../src/router-seed-memory.ts'
import { memoryBlocks } from '../src/services/prompt-blocks.ts'
import { consolidateLegacyMemory, migrateWorkspaceMemory } from '../src/services/memory-migration.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import type { ModelTierChannel } from '../src/acp/model-tier-channel.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask } from '../src/db/primary-tasks.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { writeToolMemory } from '../src/services/memory-tool.ts'

type DB = ReturnType<typeof openDatabase>
const add = (content: string): MemoryEdit => ({ op: 'add', bucket: 'user', content })
const merge = (targets: string[], content: string): MemoryEdit => ({ op: 'replace', bucket: 'user', targets, content })
const options = (snapshotRevision: number) => ({
  snapshotRevision, now: 5, author: { kind: 'reviewer' as const }, redact: (text: string) => text,
})
const write = (db: DB, edits: MemoryEdit[]) => commitMemoryEdits(db, edits, options(memoryRevision(db)))

it('preserves a conflicted merge group across two database connections and commits independent edits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-cas-'))
  try {
    using db = openDatabase(join(dir, 'memory.sqlite'))
    using concurrent = openDatabase(join(dir, 'memory.sqlite'))
    write(db, [add('alpha'), add('beta'), add('gamma')])
    const snapshot = memoryRevision(db)
    write(concurrent, [merge(['u1'], 'changed')])
    expect(commitMemoryEdits(db, [merge(['u1', 'u2'], 'stale'), merge(['u3'], 'independent')], options(snapshot)).applied).toBe(1)
    expect(readMemory(db).items.map(f => f.content).sort()).toEqual(['beta', 'changed', 'independent'])
    const call = { ...options(memoryRevision(db)), author: { kind: 'router', turnId: 'turn', toolCallId: 'call' } } as const
    const targets = readMemory(db).items.filter(f => f.content !== 'independent').map(f => f.handle!)
    expect(commitMemoryEdits(db, [merge(targets, 'combined')], call).applied).toBe(1)
    expect(commitMemoryEdits(concurrent, [add('replay')], call).status).toBe('duplicate')
    const head = readMemory(db).items.find(f => f.content === 'combined')!
    const delta = memoryChanges(db, new Set(['u1', 'u2', 'u3']), readMemory(db).items)
    expect(delta).toContain('~ [u1, u2 -> ' + head.handle + '] combined')
    expect(delta.join(' ')).not.toContain('u4]')
    write(db, [{ op: 'retire', bucket: 'user', targets: [head.id] }])
    expect(workerMemoryPrivacyRevision(db)).toBe(0)
    const beforeForget = memoryRevision(concurrent)
    forgetMemoryItem(db, 'u1', 6)
    expect(commitMemoryEdits(concurrent, [add('resurrect'), add('unrelated')], options(beforeForget))).toMatchObject({
      status: 'forgotten',
      applied: 0,
      reinforced: 0,
      dispositions: [],
    })
    expect(db.prepare("SELECT min_created_revision FROM memory_events WHERE op='forget'").get()?.min_created_revision).toBe(snapshot)
    expect(db.prepare("SELECT count(*) AS n FROM memory_items WHERE content='[forgotten]'").get()?.n).toBe(4)
    expect(readMemory(db).items.map(f => f.content)).toEqual(['independent'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('keeps no-op tool retries idempotent across retirement without inventing a memory event', () => {
  using db = openDatabase(':memory:')
  write(db, [add('one')])
  const call = { ...options(memoryRevision(db)), author: { kind: 'thread', turnId: 't', toolCallId: 'c' } } as const
  expect(commitMemoryEdits(db, [add('one')], call)).toMatchObject({ status: 'processed', applied: 0, reinforced: 0 })
  write(db, [{ op: 'retire', bucket: 'user', targets: ['u1'] }])
  expect(commitMemoryEdits(db, [add('one')], call).status).toBe('duplicate')
  expect(readMemory(db).items).toHaveLength(0)
  expect(db.prepare('SELECT count(*) AS total FROM memory_events').get()?.total).toBe(2)
})

it('charges both Chinese buckets for escaped UTF-8 lines and deduplicates normalized redacted content', () => {
  using db = openDatabase(':memory:')
  const edits = (['user', 'memory'] as const).flatMap(bucket => Array.from({ length: 22 }, (_, i) => ({
    op: 'add' as const, bucket, content: String(i) + '中<&'.repeat(105),
  })))
  const result = write(db, edits)
  expect(result.applied).toBeGreaterThan(2)
  expect(result.applied).toBeLessThan(edits.length)
  const { items, budgets } = readMemory(db)
  for (const bucket of ['user', 'memory'] as const) {
    const budget = budgets![bucket]
    expect(budget.usedBytes).toBeLessThanOrEqual(budget.limitBytes)
    expect(budget.usedBytes).toBeGreaterThan(budget.limitBytes / 2)
  }
  expect(routerSeedMemory(items).memoryIndex).toEqual([])
  expect(Buffer.byteLength(memoryBlocks(items)[0]!.text)).toBeLessThanOrEqual(11 * 1024)
  const opts = { ...options(memoryRevision(db)), redact: (s: string) => s.replaceAll('secret', 'A') }
  expect(commitMemoryEdits(db, [add('secret'), add(' Ａ ')], opts).applied).toBe(1)
  expect(readMemory(db).items.map(f => f.content)).not.toContain('secret')
})

function historical(db: DB, count: number, category = 'preference') {
  const insert = db.prepare(`INSERT INTO memory_items(id,category,fact_key,content,status,created_revision,created_at_ms,updated_at_ms)
    VALUES(?,?,?,?,'active',1,1,1)`)
  for (let i = 0; i < count; i++) insert.run(category + i, category, 'key' + i, '旧资料'.repeat(146) + i)
}

it('shrinks grandfathered buckets across multiple bounded Neon calls without changing privacy', async () => {
  using db = openDatabase(':memory:')
  historical(db, 18)
  historical(db, 19, 'ongoing_fact')
  expect(write(db, [add('more')]).applied).toBe(0)
  const stableSize = readMemory(db).items.find(f => f.handle === 'u10')!.content.replace('旧', '新')
  expect(write(db, [merge(['u10'], stableSize)]).applied).toBe(1)
  expect(write(db, [merge(['u1', 'u2'], 'first summary')]).applied).toBe(1)
  expect(readMemory(db).budgets!.user.usedBytes).toBeGreaterThan(3584)
  const dir = mkdtempSync(join(tmpdir(), 'memory-neon-'))
  try {
    const infer = vi.fn<ModelTierChannel['infer']>(async (tier, prompt, _signal, _usage, lane) => {
      expect([tier, lane]).toEqual(['neon', 'background'])
      const items = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { handle: string; content: string }[]
      expect(items.length).toBeLessThanOrEqual(8)
      expect(new Set(items.map(f => f.handle[0])).size).toBe(1)
      return JSON.stringify({ merges: [{ targets: items.map(f => f.handle), content: items[0]!.handle + ' 合并' }] })
    })
    infer.mockResolvedValueOnce('malformed JSON')
    const result = await consolidateLegacyMemory(db, { channel: { infer }, vault: createVaultStore(dir, join(dir, 'keys')), shutdown: new AbortController().signal })
    expect(result.status).toBe('complete')
    expect(infer.mock.calls.length).toBeGreaterThan(3)
    const { budgets } = readMemory(db)
    expect(budgets!.memory.usedBytes).toBeLessThanOrEqual(7168)
    expect(budgets!.user.usedBytes).toBeLessThanOrEqual(3584)
    expect(workerMemoryPrivacyRevision(db)).toBe(0)
    expect(db.prepare("SELECT count(*) AS n FROM memory_items WHERE status='superseded'").get()!.n).toBeGreaterThan(20)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('bootstraps v31 watermarks at the latest sequence except for pending human messages, allocating stable handles once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-v33-'))
  const path = join(dir, 'memory.sqlite')
  try {
    const ids: string[] = []
    {
      using prior = openDatabase(path, 31)
      expect(prior.prepare("SELECT 1 FROM sqlite_schema WHERE name='ambient_alerts'").get()).toBeDefined()
      expect(prior.prepare("SELECT 1 FROM pragma_table_info('session_bindings') WHERE name='memory_reseed_pending'").get()).toBeUndefined()
      historical(prior, 2)
      historical(prior, 1, 'ongoing_fact')
      for (const kind of ['empty', 'done', 'pending']) {
        const session = createSession(prior, kind, 1)
        ids.push(session.id)
        if (kind === 'empty') continue
        for (let i = 1; i <= 4; i++) {
          const id = kind + i
          insertTimelineMessage(prior, { id, sessionId: session.id, role: 'user', text: id, turnId: null, localId: null, createdAtMs: i, attachments: [] })
          prior.prepare('INSERT INTO memory_distillation(source_user_message_id,processed) VALUES(?,?)').run(id, Number(kind === 'done' || i === 1))
        }
      }
    }
    using db = openDatabase(path)
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(latestVersion)
    for (const [i, id] of ids.entries()) {
      const seq = [0, 4, 1][i]
      expect(db.prepare('SELECT * FROM memory_review_watermarks WHERE session_id=?').get(id)).toMatchObject({ reviewed_through_seq: seq, dreamed_through_seq: seq })
    }
    expect(readMemory(db).items.map(f => f.handle).sort()).toEqual(['m1', 'u1', 'u2'])
    db.exec('VACUUM')
    write(db, [add('next')])
    expect(readMemory(db).items.filter(f => f.content === 'next')[0]?.handle).toBe('u3')
    const job = db.prepare("INSERT INTO memory_review_jobs(session_id,from_seq,to_seq,trigger_reason,status,created_at_ms,updated_at_ms) VALUES(?,0,4,'idle',?,1,1)")
    job.run(ids[0]!, 'pending')
    expect(() => job.run(ids[0]!, 'running')).toThrow(/UNIQUE/u)
    expect(db.prepare("SELECT name FROM pragma_table_info('memory_events') WHERE name='content'").get()).toBeUndefined()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('redacts workspace imports before rendering or budgeting them', async () => {
  using db = openDatabase(':memory:')
  const dir = mkdtempSync(join(tmpdir(), 'memory-import-'))
  try {
    const token = 'legacy-secret'
    writeFileSync(join(dir, 'USER.md'), '默认账号 ' + token)
    await migrateWorkspaceMemory(db, dir, createVaultStore(dir, join(dir, 'keys')), [token])
    const { items, budgets } = readMemory(db)
    expect(items).toMatchObject([{ handle: 'u1', content: '默认账号 [已隐藏]' }])
    expect(budgets!.user.usedBytes).toBe(Buffer.byteLength('- [u1] 默认账号 [已隐藏]\n'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('allocates a new stable handle when the next default fact key already belongs to a legacy row', () => {
  using db = openDatabase(':memory:')
  write(db, [{ op: 'add', bucket: 'user', factKey: 'u2', content: 'legacy' }])
  expect(write(db, [add('new')]).applied).toBe(1)
  expect(readMemory(db).items.map(f => [f.handle, f.factKey])).toEqual([['u1', 'u2'], ['u3', 'u3']])
})

it('keeps independent writes when a forget through an old ancestor conflicts with a new chain head', () => {
  using db = openDatabase(':memory:')
  write(db, [add('first')])
  write(db, [merge(['u1'], 'second')])
  const beforeHeadAdvance = memoryRevision(db)
  write(db, [merge(['u2'], 'third')])
  expect(commitMemoryEdits(db, [{ op: 'forget', bucket: 'user', targets: ['u1'] }, add('independent')], options(beforeHeadAdvance)).applied).toBe(1)
  expect(readMemory(db).items.map(f => f.content)).toEqual(['third', 'independent'])
  expect(workerMemoryPrivacyRevision(db)).toBe(0)
  expect(write(db, [{ op: 'forget', bucket: 'user', targets: ['u1'] }]).applied).toBe(1)
  expect(readMemory(db).items.map(f => f.content)).toEqual(['independent'])
})

it.each([30, 31])('scrubs the complete forgotten chain when upgrading v%i', version => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-migrate-'))
  const path = join(dir, 'db')
  try {
    {
      using old = openDatabase(path, version)
      historical(old, 3)
      old.exec(`UPDATE memory_items SET status='superseded',retired_revision=2,superseded_by_id='preference1' WHERE id='preference0';
        UPDATE memory_items SET status='forgotten',retired_revision=3 WHERE id='preference1'`)
    }
    for (let i = 0; i < 2; i++) {
      using db = openDatabase(path)
      expectLatestSchema(db)
      expect(db.prepare("SELECT count(*) AS n FROM memory_items WHERE status='forgotten' AND content='[forgotten]'").get()?.n).toBe(2)
      expect(readMemory(db).items).toHaveLength(1)
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('distinguishes cold snapshots before and after retirement when a historical id is forgotten', () => {
  using db = openDatabase(':memory:')
  write(db, [add('old')])
  const before = memoryRevision(db)
  write(db, [merge(['u1'], 'updated')])
  write(db, [{ op: 'retire', bucket: 'user', targets: ['u2'] }])
  const after = memoryRevision(db)
  forgetMemoryItem(db, 'u1', 12)
  expect(hasExternalForget(db, 0, 'early-home', before)).toBe(true)
  expect(hasExternalForget(db, 0, 'later-home', after)).toBe(false)
})

it('repairs an existing v33 memory schema without reassigning handles or rewinding their counters', () => {
  using db = openDatabase(':memory:')
  write(db, [add('existing'), add('missing handle')])
  db.exec(`UPDATE memory_items SET handle=NULL WHERE handle='u2';
    UPDATE kv_state SET value='12' WHERE key='memory_handle_seq_user';
    DROP TABLE memory_review_jobs;
    PRAGMA user_version=33;`)
  migrate(db)
  expectLatestSchema(db)
  expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_review_jobs'").get()).toBeDefined()
  expect(readMemory(db).items.map(i => i.handle)).toEqual(['u1', 'u13'])
  expect(write(db, [add('next')]).applied).toBe(1)
  expect(readMemory(db).items.map(i => i.handle)).toContain('u14')
})

it('supports optional category in writeToolMemory with bucket alignment and remove rejection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-tool-cat-'))
  try {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, 1)
    const admitted = admitPrimaryMessage(db, sessionId, { localId: 'tool-cat', text: 'I maintain a distributed build cache in Rust' },
      { now: 1, runEpoch: 'e', deterministic: false, desktop: false, maxPromptBytes: 32_768 })
    expect(admitted.result).toBe('created')
    const task = claimTask(db, sessionId, 'router', 'e', 2)!
    db.prepare('INSERT INTO router_sessions(primary_session_id) VALUES(?)').run(sessionId)
    db.prepare(`INSERT INTO session_bindings(home_scope,router_id,account_id,credential_fingerprint,storage_backend,cwd,tool_profile,mcp_signature,environment_digest,version,status,owner_turn_id,owner_generation,owner_epoch)
      VALUES('scope-1',?,'acct-1','fp-1','local','/tmp','router','mcp','env',1,'busy',?,?,?)`)
      .run(sessionId, task.id, task.generation, task.runEpoch)
    db.prepare(`INSERT INTO session_deliveries(id,home_scope,turn_id,generation,attempt_no,run_epoch,fence,origin_message_id,members_json,target_json,state)
      VALUES('del-1','scope-1',?,?,1,?,1,?,'[]','{"revision":1,"privacy":0}','sending')`)
      .run(task.id, task.generation, task.runEpoch, task.userMessageId)
    const ctx = { db, vault: createVaultStore(dir, join(dir, 'keys')), events: createGatewayEvents() }

    const profile = await writeToolMemory(ctx, task, 'router', 'memory:1', {
      action: 'add', target: 'user', category: 'user_profile', content: 'Maintains distributed build systems in Rust',
    })
    expect(profile).toMatchObject({ ok: true, handle: 'u1' })
    expect(readMemory(db).items.find(i => i.handle === 'u1')?.category).toBe('user_profile')

    // Adding an ongoing_fact even with target='user' aligns bucket to 'memory' instead of silently dropping.
    const ongoing = await writeToolMemory(ctx, task, 'router', 'memory:2', {
      action: 'add', target: 'user', category: 'ongoing_fact', content: 'Benchmarking SQLite WAL checkpoint latency',
    })
    expect(ongoing).toMatchObject({ ok: true, handle: 'm1' })
    expect(readMemory(db).items.find(i => i.handle === 'm1')).toMatchObject({ bucket: 'memory', category: 'ongoing_fact' })

    // Replacing with a cross-bucket category preserves the target's bucket/category instead of dropping.
    const replaced = await writeToolMemory(ctx, task, 'router', 'memory:3', {
      action: 'replace', target: 'memory', targetId: 'm1', category: 'preference', content: 'Benchmarking SQLite mmap page-cache latency',
    })
    expect(replaced).toMatchObject({ ok: true, handle: 'm2' })
    expect(readMemory(db).items.find(i => i.handle === 'm2')).toMatchObject({ bucket: 'memory', category: 'ongoing_fact' })

    // Category is invalid on remove.
    const badRemove = await writeToolMemory(ctx, task, 'router', 'memory:4', {
      action: 'remove', target: 'user', targetId: 'u1', category: 'user_profile',
    })
    expect(badRemove).toEqual({ ok: false, error: 'invalid_memory_arguments' })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('upgrades cleanly across restart when a persisted 30-message review job exists on disk while capping new windows at 10 messages', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-review-upgrade-'))
  const dbPath = join(dir, 'memory.sqlite')
  try {
    let sessionId = ''
    let legacyToSeq = 0
    {
      using before = openDatabase(dbPath)
      sessionId = initializePrimary(before, 1)
      const msgIds: string[] = []
      for (let i = 0; i < 42; i++) {
        const id = 'upgrade-msg-' + i
        insertTimelineMessage(before, {
          id,
          sessionId,
          role: 'user',
          text: 'Persisted turn ' + i,
          turnId: null,
          localId: null,
          attachments: [],
          createdAtMs: 1_700_000_000_000 + i * 1_000,
        })
        recordHumanMemoryMessage(before, id)
        msgIds.push(id)
      }
      legacyToSeq = Number(
        before.prepare('SELECT seq FROM messages WHERE id=?').get(msgIds[legacyReviewWindowMessages - 1]!)?.seq,
      )
      before.prepare(`INSERT INTO memory_review_jobs(session_id,from_seq,to_seq,trigger_reason,status,created_at_ms,updated_at_ms)
        VALUES(?,0,?,'turns','pending',100,100)`).run(sessionId, legacyToSeq)
    }

    // Reopen database after simulated upgrade/restart.
    using after = openDatabase(dbPath)
    const legacyWindow = claimReview(after, sessionId, 1_700_000_900_000)!
    expect(legacyWindow).toBeDefined()
    expect(legacyWindow.job.to_seq).toBe(legacyToSeq)
    expect(legacyWindow.messages).toHaveLength(legacyReviewWindowMessages)
    expect(legacyWindow.messages[0]!.createdAtMs).toBe(1_700_000_000_000)
    expect(finishReview(after, legacyWindow, [], 1_700_000_900_100, s => s)).toBe(0)

    // Subsequent windows created after upgrade cap at 10 messages, ending with a 2-message partial tail.
    const nextWindow = claimReview(after, sessionId, 1_700_000_900_200)!
    expect(nextWindow.messages).toHaveLength(defaultReviewWindowMessages)
    expect(nextWindow.messages[0]!.text).toBe('Persisted turn 30')
    expect(finishReview(after, nextWindow, [], 1_700_000_900_300, s => s)).toBe(0)

    const finalTail = claimReview(after, sessionId, 1_700_000_900_400)!
    expect(finalTail.messages.map(m => m.text)).toEqual(['Persisted turn 40', 'Persisted turn 41'])
    expect(finishReview(after, finalTail, [], 1_700_000_900_500, s => s)).toBe(0)
    expect(claimReview(after, sessionId, 1_700_000_900_600)).toBeUndefined()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
