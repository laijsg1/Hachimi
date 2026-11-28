import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { ambientGrants, changeAmbientGrant, getAmbientGrant, reconcileAmbientSources } from '../src/db/ambient.ts'
import type { AmbientSource } from '../src/db/ambient.ts'
import { ambientNoticeGrant, changeWatch, claimAmbientWatch, commitAmbientCheck, commitAmbientPage, watchInterval } from '../src/db/ambient-watch.ts'
import type { AmbientPage } from '../src/db/ambient-watch.ts'
import { openDatabase } from '../src/db/database.ts'
import { getDelivery, insertOutbox } from '../src/db/outbox.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createAmbientScheduler } from '../src/proactive/ambient-scheduler.ts'
import { IngestWorker } from '../src/services/ambient-ingest.ts'
import type { AmbientReader } from '../src/services/ambient-ingest.ts'
import { PatrolWorker } from '../src/services/ambient-patrol.ts'
import type { PublicLookup } from '../src/services/ambient-patrol.ts'
import { resolvePublicQuery } from '../src/services/ambient-query.ts'
import { checkV14Reopen, removeAmbientSchema } from './support/schema.ts'

const start = Date.parse('2026-11-28T12:00:00Z')
const source: AmbientSource = {
  connectorKind: 'composio', accountId: 'gmail', connectedAccountId: 'mailbox-a', label: 'Test mailbox',
  tools: { GMAIL_FETCH_EMAILS: '20251103_00:version-a' }, scope: 'gmail_sent_v1', scopeHint: 'Sent mail',
}
const query = resolvePublicQuery({ entityKind: 'arxiv_paper', entityId: '2511.04321', queryTemplate: 'arxiv_latest' })!
const initial = { version: '1', text: 'The evaluation studies embedded systems.' }
const newSnapshot = { version: '2', text: 'Calibration reduces sensor drift by 30%.' }
const update = { snapshot: newSnapshot, fingerprint: 'new-fingerprint', text: 'A changed, B remains open' }
const page: AmbientPage = { cursor: '{"after":1}', objects: [{
  id: 'email-a', version: 'version-a', summary: 'Private summary',
  question: { ...query, kind: 'unanswered_question', title: 'Question', approvalStatus: 'pending_approval',
    anchor: ['Does calibration reduce sensor drift?', 'Can quantization preserve memory bandwidth?'] },
}] }

type Db = ReturnType<typeof openDatabase>
function grant(db: Db) {
  reconcileAmbientSources(db, [source], start)
  const invitation = ambientGrants(db)[0]!
  expect(changeAmbientGrant(db, invitation.id, { grantGeneration: invitation.grantGeneration, action: 'approve' }, start)).toBe(true)
  return getAmbientGrant(db, invitation.id)!
}

function seedWatch(db: Db) {
  const access = grant(db)
  expect(commitAmbientPage(db, access, page, start + 1)).toBe(true)
  const watchId = String(db.prepare('SELECT id FROM watch_items').get()?.id)
  expect(changeWatch(db, watchId, start + 1, query.resolvedPublicQuery)).toBe(true)
  const session = initializePrimary(db, start)
  const baseline = claimAmbientWatch(db, start + 1, 1)!
  expect(commitAmbientCheck(db, baseline, start + 1, session, { snapshot: initial, fingerprint: 'baseline' })).toEqual({})
  return { access, watchId, session }
}

async function databaseFile(work: (path: string) => Promise<void> | void) {
  const directory = await mkdtemp(join(tmpdir(), 'hachimi-ambient-db-'))
  try { await work(join(directory, 'ambient.sqlite')) }
  finally { await rm(directory, { recursive: true, force: true }) }
}

function scheduler(db: Db, now: () => number, lookup: PublicLookup, options?: {
  read?: AmbientReader; quota?: number; hours?: boolean; publish?: () => void
}) {
  const publish = options?.publish ?? vi.fn()
  const run = createAmbientScheduler({
    db, now, publish, live: () => true, changed: () => undefined, audit: () => undefined,
    sessionId: initializePrimary(db, start), signal: new AbortController().signal,
    ingest: new IngestWorker(options?.read ?? (async () => ({ rows: [], timestamp: Number }))),
    patrol: new PatrolWorker(lookup), cleanPublic: (value) => value,
    activeHours: { startMinute: options?.hours ? 0 : 720, endMinute: options?.hours ? 360 : 720, timeZone: 'UTC' },
    quota: async () => ({ groups: [{ name: 'Gemini', buckets: [{ id: 'gemini-5h', name: 'five', window: '5h',
      remainingFraction: options?.quota ?? 0.8 }] }], fetchedAtMs: now() }),
  })
  return { ...run, publish }
}

it('migrates a real v12 shape with deliveries and turn routing intact and reopens v14 twice', () => databaseFile((path) => {
  let primary: string
  {
    using db = openDatabase(path)
    primary = initializePrimary(db, start)
    insertOutbox(db, { kind: 'heartbeat', payload: { messageId: 'old-message' }, sessionId: primary, dedupeKey: 'old-message', now: start })
    removeAmbientSchema(db)
    db.exec('PRAGMA user_version = 12')
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 12 })
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'ambient_source_grants'").get()).toBeUndefined()
    expect(() => insertOutbox(db, { kind: 'ambient', payload: { messageId: 'invalid-v12' }, sessionId: primary,
      dedupeKey: 'invalid-v12', now: start })).toThrow(/CHECK constraint/u)
  }
  checkV14Reopen(path, (db) => {
    expect(initializePrimary(db, start)).toBe(primary)
    expect(getDelivery(db, 'heartbeat', 'old-message')?.status).toBe('pending')
    expect(db.prepare("SELECT strict FROM pragma_table_list WHERE name IN ('watch_items','ambient_source_grants')").all())
      .toEqual([{ strict: 1 }, { strict: 1 }])
    expect(db.prepare("SELECT name FROM pragma_table_info('turn_inputs') WHERE name = 'task_bucket'").get()?.name).toBe('task_bucket')
  })
}))

it('deduplicates repeated pages and rolls back the cursor and spill on watch insertion failure', () => {
  using db = openDatabase(':memory:')
  const access = grant(db)
  db.exec("CREATE TRIGGER fail_ambient_watch BEFORE INSERT ON watch_items BEGIN SELECT raise(ABORT, 'write failed'); END;")
  expect(() => commitAmbientPage(db, access, page, start + 1)).toThrow('write failed')
  expect(getAmbientGrant(db, access.id)?.cursor).toBe('{}')
  expect(db.prepare('SELECT * FROM ambient_spill').all()).toEqual([])
  db.exec('DROP TRIGGER fail_ambient_watch')
  expect(commitAmbientPage(db, access, page, start + 1)).toBe(true)
  expect(commitAmbientPage(db, access, page, start + 2)).toBe(false)
  const saved = getAmbientGrant(db, access.id)!
  expect(commitAmbientPage(db, saved, page, start + 2)).toBe(true)
  expect(db.prepare('SELECT * FROM watch_items').all()).toHaveLength(1)
  expect(db.prepare('SELECT * FROM ambient_spill').all()).toHaveLength(1)
})

it('admits a single public check across two schedulers and a single message and outbox entry', () => databaseFile(async (path) => {
  using first = openDatabase(path)
  using second = openDatabase(path)
  seedWatch(first)
  const time = start + 1 + watchInterval
  const entered = Promise.withResolvers<void>()
  const done = Promise.withResolvers<void>()
  const lookup = vi.fn(async () => {
    entered.resolve()
    await done.promise
    return newSnapshot
  })
  const left = scheduler(first, () => time, lookup)
  const right = scheduler(second, () => time, lookup)
  const inFlight = left.tick()
  await entered.promise
  await right.tick()
  expect(lookup).toHaveBeenCalledTimes(1)
  done.resolve()
  await inFlight
  expect(left.publish).toHaveBeenCalledTimes(1)
  expect(right.publish).not.toHaveBeenCalled()
  expect(first.prepare('SELECT * FROM ambient_notices').all()).toHaveLength(1)
  expect(first.prepare("SELECT * FROM delivery_outbox WHERE kind = 'ambient'").all()).toHaveLength(1)
}))

it('fences ingestion, patrol, and queued delivery across revoke, account replacement, scope and tool version changes', async () => {
  using db = openDatabase(':memory:')
  const now = start + watchInterval + 100
  const { access, watchId, session } = seedWatch(db)
  const claim = claimAmbientWatch(db, now, 1)!
  const entered = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const read = vi.fn(async () => {
    entered.resolve()
    await finish.promise
    return { rows: [], timestamp: Number }
  })
  const worker = scheduler(db, () => now, async () => newSnapshot, { read })
  const running = worker.tick()
  await entered.promise
  expect(changeAmbientGrant(db, access.id, { grantGeneration: access.grantGeneration, action: 'revoke' }, now)).toBe(true)
  finish.resolve()
  await running
  expect(commitAmbientPage(db, access, page, now)).toBe(false)
  expect(commitAmbientCheck(db, claim, now, session, update)).toBeUndefined()
  expect(db.prepare('SELECT * FROM ambient_spill').all()).toEqual([])
  expect(db.prepare('SELECT * FROM ambient_notices').all()).toEqual([])
  expect(db.prepare("SELECT * FROM delivery_outbox WHERE kind = 'ambient'").all()).toEqual([])
  expect(db.prepare('SELECT status FROM watch_items WHERE id = ?').get(watchId)?.status).toBe('dismissed')

  for (const changed of [
    { ...source, connectedAccountId: 'mailbox-b' },
    { ...source, connectedAccountId: 'mailbox-b', scope: 'narrow-scope' },
    { ...source, connectedAccountId: 'mailbox-b', scope: 'narrow-scope', tools: { GMAIL_FETCH_EMAILS: 'new' } },
  ]) {
    const before = getAmbientGrant(db, access.id)!
    expect(reconcileAmbientSources(db, [changed], now)).toBe(true)
    const after = getAmbientGrant(db, access.id)!
    expect(after).toMatchObject({ grantGeneration: before.grantGeneration + 1, enabled: false, lastStatus: 'invited' })
  }
})

it('rolls back message and fingerprint on outbox failure and does not replay after reopening', () => databaseFile(async (path) => {
  let now = start + watchInterval + 2
  let messageId: string
  {
    using db = openDatabase(path)
    const { access, session } = seedWatch(db)
    const claim = claimAmbientWatch(db, now, 1)!
    db.exec("CREATE TRIGGER fail_ambient_notice BEFORE INSERT ON delivery_outbox BEGIN SELECT raise(ABORT, 'outbox failed'); END;")
    expect(() => commitAmbientCheck(db, claim, now, session, update)).toThrow('outbox failed')
    expect(db.prepare('SELECT last_fingerprint FROM watch_items').get()?.last_fingerprint).toBe('baseline')
    expect(db.prepare('SELECT * FROM messages').all()).toEqual([])
    db.exec('DROP TRIGGER fail_ambient_notice')
    messageId = commitAmbientCheck(db, claim, now, session, update)!.message!.id
    expect(ambientNoticeGrant(db, messageId, now)?.id).toBe(access.id)
    expect(commitAmbientCheck(db, claim, now, session, update)).toBeUndefined()
  }
  using reopened = openDatabase(path)
  now += watchInterval
  const restarted = scheduler(reopened, () => now, async () => newSnapshot)
  await restarted.tick()
  expect(restarted.publish).not.toHaveBeenCalled()
  expect(reopened.prepare('SELECT * FROM messages').all()).toHaveLength(1)
  expect(getDelivery(reopened, 'ambient', messageId)?.status).toBe('pending')
  const access = ambientGrants(reopened)[0]!
  expect(changeAmbientGrant(reopened, access.id, { grantGeneration: access.grantGeneration, action: 'pause' }, now)).toBe(true)
  expect(ambientNoticeGrant(reopened, messageId, now)).toBeUndefined()
}))

it('defers quiet hours, active turns and low five-hour quota', async () => {
  using db = openDatabase(':memory:')
  const { session } = seedWatch(db)
  const now = start + 1 + watchInterval
  const lookup = vi.fn(async () => newSnapshot)
  const read = vi.fn(async () => ({ rows: [], timestamp: Number }))
  await scheduler(db, () => now, lookup, { hours: true, read }).tick()
  await scheduler(db, () => now, lookup, { quota: 0.24, read }).tick()
  expect(lookup).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
  db.exec('PRAGMA foreign_keys = OFF')
  db.prepare("INSERT INTO turns(id, session_id, user_message_id, execution_status, run_epoch, started_at_ms) VALUES ('active', ?, 'fake', 'running', 'epoch', ?)")
    .run(session, now)
  await scheduler(db, () => now, lookup, { read }).tick()
  expect(lookup).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
  db.exec("DELETE FROM turns WHERE id = 'active'; PRAGMA foreign_keys = ON")
  await scheduler(db, () => now, lookup, { read }).tick()
  expect(lookup).toHaveBeenCalledTimes(1)
  expect(read).toHaveBeenCalledTimes(1)
})

it('discards a real scheduler response after its grant is revoked in flight', async () => {
  using db = openDatabase(':memory:')
  const { access } = seedWatch(db)
  const entered = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const time = start + watchInterval + 100
  const worker = scheduler(db, () => time, async (_request, _signal, fence) => {
    fence()
    entered.resolve()
    await finish.promise
    return newSnapshot
  })
  const running = worker.tick()
  await entered.promise
  expect(changeAmbientGrant(db, access.id, { grantGeneration: access.grantGeneration, action: 'revoke' }, time)).toBe(true)
  finish.resolve()
  await running
  expect(worker.publish).not.toHaveBeenCalled()
  expect(db.prepare('SELECT * FROM messages').all()).toEqual([])
  expect(db.prepare('SELECT * FROM delivery_outbox').all()).toEqual([])
})
