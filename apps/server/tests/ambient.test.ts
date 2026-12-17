import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { ambientGrants, changeAmbientGrant, getAmbientGrant, reconcileAmbientSources } from '../src/db/ambient.ts'
import type { AmbientSource } from '../src/db/ambient.ts'
import { ambientNoticeGrant, ambientWatches, changeWatch, claimAmbientWatch, commitAmbientCheck, commitAmbientPage, watchInterval } from '../src/db/ambient-watch.ts'
import type { AmbientPage } from '../src/db/ambient-watch.ts'
import { createOutboundHttp } from '../src/security/outbound-http.ts'
import { openDatabase } from '../src/db/database.ts'
import { getDelivery, insertOutbox } from '../src/db/outbox.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createAmbientScheduler } from '../src/proactive/ambient-scheduler.ts'
import { IngestWorker } from '../src/services/ambient-ingest.ts'
import type { AmbientReader } from '../src/services/ambient-ingest.ts'
import { PatrolWorker, publicLookup } from '../src/services/ambient-patrol.ts'
import type { PublicLookup } from '../src/services/ambient-patrol.ts'
import { planPublicSearch, resolvePublicQuery } from '../src/services/ambient-query.ts'
import { checkLatestReopen, expectLatestSchema, removeAmbientSchema } from './support/schema.ts'
import { serveTls, tlsFixture } from './support/tls.ts'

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
    userContextAnchor: 'Does calibration reduce sensor drift?\nCan quantization preserve memory bandwidth?' },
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
  compare?: Parameters<typeof createAmbientScheduler>[0]['compare']; read?: AmbientReader; quota?: number; hours?: boolean; publish?: () => void
}) {
  const publish = options?.publish ?? vi.fn()
  const run = createAmbientScheduler({
    db, now, publish, live: () => true, changed: () => undefined, audit: () => undefined,
    sessionId: initializePrimary(db, start), signal: new AbortController().signal,
    ingest: new IngestWorker(options?.read ?? (async () => ({ rows: [], timestamp: Number })), {
      channel: { infer: async () => undefined }, memory: () => [], scrub: (use) => use((text) => text),
    }),
    patrol: new PatrolWorker(lookup), allowPublic: () => true, compare: options?.compare ?? (async () => update),
    activeHours: { startMinute: options?.hours ? 0 : 720, endMinute: options?.hours ? 360 : 720, timeZone: 'UTC' },
    quota: async () => ({ groups: [{ name: 'Gemini', buckets: [{ id: 'gemini-5h', name: 'five', window: '5h',
      remainingFraction: options?.quota ?? 0.8 }] }], fetchedAtMs: now() }),
  })
  return { ...run, publish }
}

it('migrates a real v12 shape with deliveries and turn routing intact and reopens v17 twice', () => databaseFile((path) => {
  let primary: string
  {
    using db = openDatabase(path, 13)
    primary = initializePrimary(db, start)
    insertOutbox(db, { kind: 'heartbeat', payload: { messageId: 'old-message' }, sessionId: primary, dedupeKey: 'old-message', now: start })
    removeAmbientSchema(db)
    db.exec('PRAGMA user_version = 12')
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 12 })
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'ambient_source_grants'").get()).toBeUndefined()
    expect(() => insertOutbox(db, { kind: 'ambient', payload: { messageId: 'invalid-v12' }, sessionId: primary,
      dedupeKey: 'invalid-v12', now: start })).toThrow(/CHECK constraint/u)
  }
  checkLatestReopen(path, (db) => {
    expect(initializePrimary(db, start)).toBe(primary)
    expect(getDelivery(db, 'heartbeat', 'old-message')?.status).toBe('pending')
    expect(db.prepare("SELECT strict FROM pragma_table_list WHERE name IN ('watch_items','ambient_source_grants')").all())
      .toEqual([{ strict: 1 }, { strict: 1 }])
    const routingColumns = db.prepare("SELECT name FROM pragma_table_info('turn_inputs') WHERE name IN ('task_bucket', 'complexity_score')").all()
    expect(routingColumns).toEqual([{ name: 'complexity_score' }])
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
  db.prepare('UPDATE ambient_source_grants SET last_sync_at_ms = ?').run(now - 16 * 60_000)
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

it.each([13, 14, 15])('preserves version %i legacy plans, snapshots, notice references and delivery through v17', (version) => databaseFile((path) => {
  let grantId: string
  {
    using db = openDatabase(path, version)
    grantId = 'legacy-source'
    db.prepare(`
      INSERT INTO ambient_source_grants (id, connector_kind, account_id, connected_account_id, label, granted_read_tools, tool_versions_json,
        allowed_scope_json, scope_hint, grant_generation, scope_started_at_ms, interval_ms, enabled, last_status, created_at_ms, updated_at_ms)
      VALUES (?, 'composio', ?, ?, ?, ?, ?, ?, ?, 2, ?, 900000, 1, 'ready', ?, ?)
    `).run(grantId, source.accountId, source.connectedAccountId, source.label, JSON.stringify(Object.keys(source.tools)),
      JSON.stringify(source.tools), JSON.stringify(source.scope), source.scopeHint, start, start, start)
    const session = initializePrimary(db, start)
    db.prepare("INSERT INTO messages (id, session_id, seq, role, text, created_at_ms) VALUES ('old-notice', ?, 1, 'assistant', 'old insight', ?)")
      .run(session, start)
    const write = db.prepare(`
      INSERT INTO watch_items (id, source_grant_id, source_object_id, source_object_version, grant_generation,
        kind, title, user_context_anchor, entity_kind, entity_id, query_template, resolved_public_query,
        approval_status, check_interval_ms, next_check_at_ms, last_checked_at_ms, last_fingerprint, public_snapshot_json,
        status, expires_at_ms, created_at_ms, updated_at_ms)
      VALUES (?, ?, ?, 'version-a', ?, 'unanswered_question', 'Legacy watch', '["private legacy anchor"]', ?, ?, ?, ?, ?,
        ?, ?, ?, 'old-fingerprint', ?, 'notified', ?, ?, ?)
    `)
    const github = resolvePublicQuery({ entityKind: 'github_repo', entityId: 'nodejs/node', queryTemplate: 'github_latest_release' })!
    for (const [id, plan, approval] of [['approved-watch', query, 'approved'], ['pending-watch', github, 'pending_approval']] as const) {
      write.run(id, grantId, id, 2, plan.entityKind, plan.entityId, plan.queryTemplate, plan.resolvedPublicQuery, approval,
        watchInterval, start + watchInterval, start, JSON.stringify(initial), start + 30 * 86_400_000, start, start)
    }
    write.run('dismissed-watch', grantId, 'dismissed', 2, github.entityKind, github.entityId, github.queryTemplate, github.resolvedPublicQuery,
      'approved', watchInterval, start, start, JSON.stringify(initial), start + 30 * 86_400_000, start, start)
    db.prepare("UPDATE watch_items SET status = 'dismissed', claim_token = 'transient', claim_until_ms = ? WHERE id = 'dismissed-watch'").run(start + 1000)
    if (version === 15) {
      write.run('search-watch', grantId, 'runtime-search', 2, github.entityKind, github.entityId, github.queryTemplate, github.resolvedPublicQuery,
        'approved', watchInterval, start + watchInterval, start, JSON.stringify(initial), start + 30 * 86_400_000, start, start)
      const search = planPublicSearch('topic', 'Embedded thermal management')!
      db.prepare(`
        UPDATE watch_items SET entity_kind = 'topic', entity_id = ?, public_search_query = ?, resolved_public_query = ?,
          query_template = 'public_search', claim_token = 'transient', claim_until_ms = ? WHERE id = 'search-watch'
      `).run(search.entityId, search.publicSearchQuery!, search.resolvedPublicQuery, start + 10_000)
    }
    db.prepare("INSERT INTO ambient_notices VALUES ('old-notice', 'approved-watch', ?, 'old-fingerprint')").run(2)
    insertOutbox(db, { kind: 'ambient', sessionId: session, dedupeKey: 'old-notice', now: start, payload: { messageId: 'old-notice' } })
  }
  if (version === 13) {
    using db = openDatabase(path, 14)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 14 })
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  }
  checkLatestReopen(path, (db) => {
    expect(ambientWatches(db, start)).toMatchObject([
      { ...query, id: 'approved-watch', approvalStatus: 'approved' },
      { id: 'pending-watch', queryTemplate: 'github_latest_release', approvalStatus: 'pending_approval' },
      ...(version === 15 ? [{ id: 'search-watch', publicSearchQuery: 'Embedded thermal management' }] : []),
    ])
    expect(db.prepare('SELECT watch_id FROM watch_sources ORDER BY watch_id').all()).toEqual([
      { watch_id: 'approved-watch' }, { watch_id: 'pending-watch' }, ...(version === 15 ? [{ watch_id: 'search-watch' }] : []),
    ])
    expect(db.prepare('SELECT claim_token, last_evidence_at_ms FROM watch_items WHERE id = ?').get('dismissed-watch'))
      .toEqual({ claim_token: null, last_evidence_at_ms: start })
    const claim = claimAmbientWatch(db, start + watchInterval, 1)!
    expect(claim).toMatchObject({ userContextAnchor: 'private legacy anchor', priorSnapshot: initial, priorFingerprint: 'old-fingerprint' })
    expect(ambientNoticeGrant(db, 'old-notice', start)?.id).toBe(grantId)
    expect(getDelivery(db, 'ambient', 'old-notice')?.status).toBe('pending')
    expect(() => db.prepare("DELETE FROM watch_items WHERE id = 'approved-watch'").run()).toThrow(/FOREIGN KEY/u)
    db.prepare('UPDATE watch_items SET claim_token = NULL, claim_until_ms = NULL').run()
  })
}))

it('opens v17 with separate public query and private anchor and rejects forged public plans', async () => {
  using db = openDatabase(':memory:')
  expectLatestSchema(db)
  const access = grant(db)
  const plan = planPublicSearch('topic', 'sensor calibration')!
  expect(commitAmbientPage(db, access, { cursor: page.cursor, objects: [{
    id: 'new-observation', version: 'version-a', summary: 'Calibration',
    question: { ...plan, kind: 'unanswered_question', title: 'Calibration', approvalStatus: 'approved', userContextAnchor: 'private anchor' },
  }] }, start + 1)).toBe(true)
  expect(db.prepare('SELECT public_search_query, user_context_anchor FROM watch_items').get()).toEqual({
    public_search_query: 'sensor calibration', user_context_anchor: JSON.stringify('private anchor'),
  })
  expect(JSON.stringify(ambientWatches(db, start))).not.toContain('private anchor')
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  const outbound = vi.fn()
  const lookup = publicLookup(outbound)
  const signal = new AbortController().signal
  await expect(lookup({ ...plan, publicSearchQuery: 'private account query' }, signal, vi.fn())).rejects.toThrow('ambient_public_query_denied')
  await expect(lookup({ ...plan, resolvedPublicQuery: plan.resolvedPublicQuery + '&secret=private' }, signal, vi.fn()))
    .rejects.toThrow('ambient_public_query_denied')
  expect(outbound).not.toHaveBeenCalled()
})

it.each(['revoke', 'expiry', 'fingerprint'] as const)('discards a private model result on %s while comparison is pending', async (invalidate) => {
  using db = openDatabase(':memory:')
  const { access, watchId } = seedWatch(db)
  const entered = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  let now = start + watchInterval + 100
  const compare = vi.fn(async () => {
    entered.resolve()
    await finish.promise
    return update
  })
  const worker = scheduler(db, () => now, async () => newSnapshot, { compare })
  const running = worker.tick()
  await entered.promise
  if (invalidate === 'revoke') changeAmbientGrant(db, access.id, { grantGeneration: access.grantGeneration, action: 'revoke' }, now)
  if (invalidate === 'expiry') now += 60_000
  if (invalidate === 'fingerprint') db.prepare("UPDATE watch_items SET last_fingerprint = 'concurrent' WHERE id = ?").run(watchId)
  finish.resolve()
  await running
  expect(worker.publish).not.toHaveBeenCalled()
  expect(db.prepare('SELECT count(*) AS count FROM ambient_notices').get()?.count).toBe(0)
  expect(db.prepare('SELECT claim_token FROM watch_items').get()?.claim_token).toBeNull()
})

it('reads legacy Atom and GitHub snapshots through the same credential-free HTTPS transport', async () => {
  const released = resolvePublicQuery({ entityKind: 'github_repo', entityId: 'sveltejs/svelte', queryTemplate: 'github_latest_release' })!
  const requests: { path?: string; auth?: string; accept?: string }[] = []
  const server = await serveTls((req, res) => {
    requests.push({ path: req.url, auth: req.headers.authorization, accept: req.headers.accept })
    if (req.url?.startsWith('/api/query?')) {
      res.end('<feed><entry><id>https://arxiv.org/abs/2511.04321v2</id><summary>A public finding.</summary></entry></feed>')
    } else {
      res.end(JSON.stringify({ tag_name: 'v1.2.3', body: 'A public release.', draft: false }))
    }
  })
  try {
    const outbound = createOutboundHttp({ isolated: true, resolve: async () => ['127.0.0.1'], testLoopback: { hostname: 'mcp.test', ca: tlsFixture.cert } })
    const lookup = publicLookup((input, options) => {
      const { pathname, search } = new URL(input)
      return outbound(server.url + pathname + search, options)
    })
    const signal = new AbortController().signal
    const fence = vi.fn()
    await expect(lookup(query, signal, fence)).resolves.toEqual({ version: '2511.04321v2', text: 'A public finding.' })
    await expect(lookup(released, signal, fence)).resolves.toEqual({ version: 'v1.2.3', text: 'A public release.' })
    expect(fence).toHaveBeenCalledTimes(6)
    expect(requests).toEqual([
      { path: '/api/query?id_list=2511.04321', auth: undefined, accept: 'application/atom+xml' },
      { path: '/repos/sveltejs/svelte/releases/latest', auth: undefined, accept: 'application/vnd.github+json' },
    ])
  } finally {
    await server.close()
  }
})

it('auto-advances empty catalog pages during live collect and schedules non-empty paginated continuations immediately', async () => {
  using db = openDatabase(':memory:')
  const access = grant(db)
  const tokensSeen: (string | undefined)[] = []
  const reader: AmbientReader = async (_grant, _tool, window) => {
    tokensSeen.push(window.token)
    if (!window.token) return { rows: [], next: 'catalog:part2', timestamp: Date.parse }
    if (window.token === 'catalog:part2') return { rows: [], next: 'catalog:part3', timestamp: Date.parse }
    if (window.token === 'catalog:part3') {
      return {
        rows: [{ id: 'item-p3', subject: 'Live item on page 3', snippet: 'Tracking upstream release', updatedAt: new Date(start + 500).toISOString() }],
        next: 'catalog:part4',
        timestamp: Date.parse,
      }
    }
    return {
      rows: [{ id: 'item-p4', subject: 'Live item on page 4', snippet: 'Follow-up release note', updatedAt: new Date(start + 700).toISOString() }],
      next: undefined,
      timestamp: Date.parse,
    }
  }
  const worker = new IngestWorker(reader, {
    channel: {
      infer: async (tier, prompt) => {
        if (tier === 'hydrogen') return '{"keep":[0]}'
        const isPage4 = prompt.includes('item-p4') || prompt.includes('Follow-up release note')
        return JSON.stringify({
          watches: [{
            slot: 0, kind: 'unanswered_question', confidence: 'high', entityKind: 'topic',
            title: isPage4 ? 'Page 4 topic' : 'Page 3 topic',
            userContextAnchor: isPage4 ? 'Anchor 4' : 'Anchor 3',
            publicSearchQuery: isPage4 ? 'runtime scheduling release' : 'storage engine checkpoint',
          }],
        })
      },
    },
    memory: () => [],
    scrub: (use) => use((value) => value),
  })

  // First collect skips 2 empty catalog pages and stops on non-empty page 3 with token='catalog:part4'
  const firstPage = await worker.collect(access, start + 1000, new AbortController().signal, vi.fn())
  expect(tokensSeen).toEqual([undefined, 'catalog:part2', 'catalog:part3'])
  expect(JSON.parse(firstPage.cursor)).toMatchObject({ token: 'catalog:part4' })
  expect(firstPage.objects).toHaveLength(1)

  // Committing a page that still has a continuation token sets next_live_at_ms = now (not now + interval)
  expect(commitAmbientPage(db, access, firstPage, start + 1000)).toBe(true)
  expect(db.prepare('SELECT next_live_at_ms FROM ambient_source_grants WHERE id = ?').get(access.id))
    .toEqual({ next_live_at_ms: start + 1000 })

  // Scheduler immediately continues to page 4 on the next tick without waiting full interval
  const clock = start + 1001
  const sched = createAmbientScheduler({
    db, now: () => clock, publish: vi.fn(), live: () => true, changed: () => undefined, audit: () => undefined,
    sessionId: initializePrimary(db, start), signal: new AbortController().signal,
    ingest: worker,
    patrol: new PatrolWorker(async () => undefined),
    allowPublic: () => true,
    compare: async () => update,
    activeHours: { startMinute: 720, endMinute: 720, timeZone: 'UTC' },
    quota: async () => ({ groups: [{ name: 'Gemini', buckets: [{ id: 'gemini-5h', name: 'five', window: '5h', remainingFraction: 0.8 }] }], fetchedAtMs: clock }),
  })
  await sched.tick()
  expect(tokensSeen).toEqual([undefined, 'catalog:part2', 'catalog:part3', 'catalog:part4'])
  expect(ambientWatches(db, clock)).toHaveLength(2)
  const completedGrant = getAmbientGrant(db, access.id)!
  expect(JSON.parse(completedGrant.cursor)).not.toHaveProperty('token')
  const nextLive = Number(db.prepare('SELECT next_live_at_ms FROM ambient_source_grants WHERE id = ?').get(access.id)?.next_live_at_ms)
  expect(nextLive).toBeGreaterThan(clock)
  expect(nextLive).toBe(clock + 900_000)
})

it('bounds consecutive live pagination continuations to 3 pages per cycle so one busy grant never starves others', async () => {
  using db = openDatabase(':memory:')
  const busySource: AmbientSource = { ...source, accountId: 'busy-mail', connectedAccountId: 'busy-box' }
  const quietSource: AmbientSource = { ...source, accountId: 'quiet-mail', connectedAccountId: 'quiet-box' }
  reconcileAmbientSources(db, [busySource, quietSource], start)
  const grants = ambientGrants(db)
  const busyInvite = grants.find((g) => g.accountId === 'busy-mail')!
  const quietInvite = grants.find((g) => g.accountId === 'quiet-mail')!
  changeAmbientGrant(db, busyInvite.id, { grantGeneration: busyInvite.grantGeneration, action: 'approve' }, start)
  changeAmbientGrant(db, quietInvite.id, { grantGeneration: quietInvite.grantGeneration, action: 'approve' }, start)
  // busy-mail is due immediately; quiet-mail becomes due right after busy-mail finishes its 3-page continuation budget
  db.prepare('UPDATE ambient_source_grants SET next_live_at_ms = ? WHERE id = ?').run(start + 100, busyInvite.id)
  db.prepare('UPDATE ambient_source_grants SET next_live_at_ms = ? WHERE id = ?').run(start + 1004, quietInvite.id)

  const readLog: { accountId: string; token?: string }[] = []
  const reader: AmbientReader = async (currentGrant, _tool, window) => {
    readLog.push({ accountId: currentGrant.accountId, token: window.token })
    if (currentGrant.accountId === 'quiet-mail') {
      return { rows: [{ id: 'q-1', subject: 'Quiet', snippet: 'Quiet item', updatedAt: new Date(start + 500).toISOString() }], timestamp: Date.parse }
    }
    const pageNum = window.token ? Number(window.token.slice(1)) : 1
    return {
      rows: [{ id: 'b-' + pageNum, subject: 'Busy ' + pageNum, snippet: 'Busy item ' + pageNum, updatedAt: new Date(start + 500 + pageNum).toISOString() }],
      next: pageNum < 6 ? 'p' + (pageNum + 1) : undefined,
      timestamp: Date.parse,
    }
  }

  let clock = start + 1000
  const worker = new IngestWorker(reader, {
    channel: { infer: async () => '{"keep":[]}' },
    memory: () => [],
    scrub: (use) => use((value) => value),
  })
  const sched = createAmbientScheduler({
    db, now: () => clock, publish: vi.fn(), live: () => true, changed: () => undefined, audit: () => undefined,
    sessionId: initializePrimary(db, start), signal: new AbortController().signal,
    ingest: worker,
    patrol: new PatrolWorker(async () => undefined),
    allowPublic: () => true,
    compare: async () => update,
    activeHours: { startMinute: 720, endMinute: 720, timeZone: 'UTC' },
    quota: async () => ({ groups: [{ name: 'Gemini', buckets: [{ id: 'gemini-5h', name: 'five', window: '5h', remainingFraction: 0.8 }] }], fetchedAtMs: clock }),
  })

  // Ticks 1..4: busy-mail runs initial page (p1) + 3 consecutive continuations (p2, p3, p4), then yields with token p5
  for (let i = 0; i < 4; i++) {
    await sched.tick()
    clock += 1
  }
  expect(readLog).toEqual([
    { accountId: 'busy-mail', token: undefined },
    { accountId: 'busy-mail', token: 'p2' },
    { accountId: 'busy-mail', token: 'p3' },
    { accountId: 'busy-mail', token: 'p4' },
  ])
  const busyAfterYield = getAmbientGrant(db, busyInvite.id)!
  expect(JSON.parse(busyAfterYield.cursor)).toMatchObject({ token: 'p5' })
  const busyNextLive = Number(db.prepare('SELECT next_live_at_ms FROM ambient_source_grants WHERE id = ?').get(busyInvite.id)?.next_live_at_ms)
  expect(busyNextLive).toBeGreaterThan(clock)

  // Tick 5 (clock = start + 1004): quiet-mail runs cleanly instead of starving behind busy-mail's p5/p6
  await sched.tick()
  expect(readLog).toHaveLength(5)
  expect(readLog[4]).toEqual({ accountId: 'quiet-mail', token: undefined })

  // Tick 6: busy-mail still yielded (neither grant runs)
  clock += 1
  await sched.tick()
  expect(readLog).toHaveLength(5)

  // After normal poll interval passes, busy-mail resumes p5 and p6 cleanly
  clock = busyNextLive
  await sched.tick()
  clock += 1
  await sched.tick()
  expect(readLog.slice(5)).toEqual([
    { accountId: 'busy-mail', token: 'p5' },
    { accountId: 'busy-mail', token: 'p6' },
  ])
  expect(JSON.parse(getAmbientGrant(db, busyInvite.id)!.cursor)).not.toHaveProperty('token')
})
