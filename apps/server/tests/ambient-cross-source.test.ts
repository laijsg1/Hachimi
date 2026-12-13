import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ambientGrants, changeAmbientGrant, getAmbientGrant, reconcileAmbientSources } from '../src/db/ambient.ts'
import type { AmbientSource } from '../src/db/ambient.ts'
import {
  ambientCrossSourcePublicQueries, ambientWatches, changeWatch, commitAmbientPage, readAmbientWatchWithLinks,
} from '../src/db/ambient-watch.ts'
import { openDatabase } from '../src/db/database.ts'
import { ambientV5Schema, ambientV5SchemaAvailable, ambientV5Version } from '../src/db/migration-ambient-v5.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import { installRouterAmbientRevision, listRouterAmbientExposures, routerAmbientRevision } from '../src/db/router-ambient.ts'
import { insertRouterDecision } from '../src/db/router-decisions.ts'
import {
  confirmRouterDelivery, prepareRouterDelivery, readRouterBinding, readRouterSession,
  settleCancelledRouter, settleRouterDelivery, startRouterDelivery,
} from '../src/db/router-sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { IngestWorker } from '../src/services/ambient-ingest.ts'
import { planPublicSearch } from '../src/services/ambient-query.ts'
import { gatewaySessionCache } from '../src/services/gateway-session-cache.ts'
import { createRouterContinuation } from '../src/services/router-continuation.ts'
import { routerToolDeclarations } from '../src/services/router-coord-server.ts'
import { buildRouterEnvironmentProjection, projectRouterInput, routerDigest, routerPrivacy, routerPrivacyReduced } from '../src/services/router-projection.ts'
import { createRouterTools } from '../src/services/router-tools.ts'

const now = Date.parse('2026-12-10T10:00:00Z')

const sourceA: AmbientSource = {
  connectorKind: 'composio',
  accountId: 'github-a',
  connectedAccountId: 'conn-github-a',
  label: 'GitHub A',
  scope: 'github_stars_v1',
  scopeHint: 'GitHub Stars',
  tools: { GITHUB_ACTIVITY_LIST_REPO_S_STARRED_BY_AUTHENTICATED_USER: 'v1' },
  narrower: { scope: 'github_stars_recent_v1', hint: 'Recent GitHub Stars' },
}

const sourceB: AmbientSource = {
  connectorKind: 'composio',
  accountId: 'gmail-b',
  connectedAccountId: 'conn-gmail-b',
  label: 'Gmail B',
  scope: 'gmail_inbox_sent_v3',
  scopeHint: 'Gmail Inbox',
  tools: { GMAIL_FETCH_EMAILS: 'v1' },
  narrower: { scope: 'gmail_starred_sent_v1', hint: 'Starred Gmail' },
}

function createReadyVault(dir: string) {
  const keysPath = join(dir, 'keys.json')
  writeFileSync(keysPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
  return createVaultStore(dir, keysPath)
}

function makeWatchObj(
  id: string,
  version: string,
  entityKind: 'repo' | 'topic',
  query: string,
  title: string,
  anchor: string,
  extra?: { linkToWatchId?: string; linkReason?: string },
) {
  return {
    id,
    version,
    summary: title,
    ...extra,
    question: {
      ...planPublicSearch(entityKind, query)!,
      kind: 'unanswered_question' as const,
      title,
      userContextAnchor: anchor,
      approvalStatus: 'approved' as const,
    },
  }
}

describe('ambient v41 cross-source evidence linking and warm Router exposure tracking', () => {
  it('persists Grant B independent watches with watch_links instead of dropping cross-source evidence and removes Jaccard fuzzy merging', async () => {
    using db = openDatabase(':memory:')
    ambientV5Schema(db)
    expect(ambientV5SchemaAvailable(db)).toBe(true)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: ambientV5Version })
    installRouterAmbientRevision(db)

    reconcileAmbientSources(db, [sourceA, sourceB], now)
    const grants = ambientGrants(db)
    for (const grant of grants) {
      expect(changeAmbientGrant(db, grant.id, { action: 'approve', grantGeneration: 1 }, now, grant.accountId === 'github-a' ? sourceA : sourceB)).toBe(true)
    }
    const grantA = ambientGrants(db).find((g) => g.accountId === 'github-a')!
    const grantB = ambientGrants(db).find((g) => g.accountId === 'gmail-b')!

    // 1. Grant A creates watchA for example-org/runtime-kit
    expect(commitAmbientPage(db, grantA, {
      cursor: '{"after":1}',
      objects: [makeWatchObj('gh-1', 'v1', 'repo', 'example-org/runtime-kit', 'GitHub Runtime Kit', 'Starred repo for migration evaluation')],
    }, now)).toBe(true)
    const watchA = ambientWatches(db, now).find((w) => w.sourceGrantId === grantA.id)!
    expect(watchA).toBeDefined()

    // ambientCrossSourcePublicQueries exposes watchId + public query (NEVER private titles/anchors!)
    const otherQueries = ambientCrossSourcePublicQueries(db, grantB.id, now)
    expect(otherQueries).toEqual([{
      watchId: watchA.id,
      entityKind: 'repo',
      entityId: 'example-org/runtime-kit',
      publicSearchQuery: 'example-org/runtime-kit',
    }])

    // 2. Grant B ingests independent email evidence via model-driven linkToWatchId -> MUST NOT drop Grant B!
    const worker = new IngestWorker(async () => ({
      rows: [{
        id: 'mail-1',
        subject: 'Runtime Kit benchmark thread',
        snippet: 'Team asked whether example-org/runtime-kit v3 fixes latency',
        updatedAt: new Date(now + 1000).toISOString(),
      }],
      timestamp: Date.parse,
      detail: async (r) => r.snippet,
    }), {
      channel: {
        infer: async (_tier, prompt) => {
          if (prompt.startsWith('AMBIENT_TRIAGE')) return '{"keep":[0]}'
          expect(prompt).toContain('linkToWatchId')
          return JSON.stringify({
            watches: [{
              slot: 0,
              kind: 'unanswered_question',
              confidence: 'high',
              entityKind: 'repo',
              title: 'Email Runtime Kit Latency Question',
              userContextAnchor: 'Engineering email asks if v3 fixes tail latency',
              publicSearchQuery: 'example-org/runtime-kit',
              linkToWatchId: watchA.id,
              linkReason: 'Tracks same upstream repository',
            }],
          })
        },
      },
      memory: () => [],
      scrub: (use) => use((text) => text),
      otherSources: (grant, time) => ambientCrossSourcePublicQueries(db, grant.id, time),
    })

    const ingested = await worker.window(grantB, { after: now - 60_000, until: now + 10_000 }, now + 2000, new AbortController().signal, () => {})
    expect(ingested.objects).toHaveLength(1)
    expect(ingested.objects[0]).toMatchObject({
      linkToWatchId: watchA.id,
      linkReason: 'Tracks same upstream repository',
    })

    const revBefore = routerAmbientRevision(db)
    expect(commitAmbientPage(db, getAmbientGrant(db, grantB.id)!, { cursor: '{"after":2}', objects: ingested.objects }, now + 2000)).toBe(true)
    expect(routerAmbientRevision(db)).toBeGreaterThan(revBefore)

    // Both independent watches persist with isolated per-grant anchors (ZERO cross-source derived summaries!)
    const watches = ambientWatches(db, now + 2000)
    expect(watches).toHaveLength(2)
    const watchB = watches.find((w) => w.sourceGrantId === grantB.id)!
    expect(watchB.title).toBe('Email Runtime Kit Latency Question')
    const anchorA = String(db.prepare('SELECT user_context_anchor FROM watch_items WHERE id = ?').get(watchA.id)?.user_context_anchor)
    const anchorB = String(db.prepare('SELECT user_context_anchor FROM watch_items WHERE id = ?').get(watchB.id)?.user_context_anchor)
    expect(anchorA).not.toContain('tail latency')
    expect(anchorB).not.toContain('Starred repo')

    // Strict watch_links row recorded with both grant IDs & generations
    const links = db.prepare('SELECT * FROM watch_links').all()
    expect(links).toEqual([expect.objectContaining({
      from_watch_id: watchB.id,
      to_watch_id: watchA.id,
      from_grant_id: grantB.id,
      from_grant_generation: grantB.grantGeneration,
      to_grant_id: grantA.id,
      to_grant_generation: grantA.grantGeneration,
      reason: 'Tracks same upstream repository',
    })])

    // On-read aggregation works symmetrically from both watchA and watchB
    const fromA = readAmbientWatchWithLinks(db, watchA.id, now + 2000)!
    expect(fromA.watch.id).toBe(watchA.id)
    expect(fromA.linked.map((l) => l.id)).toEqual([watchB.id])
    expect(fromA.linked[0]?.linkReason).toBe('Tracks same upstream repository')

    const fromB = readAmbientWatchWithLinks(db, watchB.id, now + 2000)!
    expect(fromB.watch.id).toBe(watchB.id)
    expect(fromB.linked.map((l) => l.id)).toEqual([watchA.id])

    // 3. Verify Jaccard >= 0.6 heuristic is removed in findReconciledWatch:
    // Re-editing a multi-watch doc with a distinct title & slightly overlapping query tokens creates a distinct watch instead of fuzzy-merging!
    expect(commitAmbientPage(db, getAmbientGrant(db, grantA.id)!, {
      cursor: '{"after":3}',
      objects: [
        makeWatchObj('doc-j', 'v1', 'topic', 'sqlite wal checkpoint', 'SQLite WAL Checkpoint', 'Initial checkpoint note'),
        makeWatchObj('doc-j', 'v1', 'topic', 'postgres vacuum analyze', 'Postgres Vacuum', 'Initial vacuum note'),
      ],
    }, now + 3000)).toBe(true)
    const beforeEdit = ambientWatches(db, now + 3000).filter((w) => w.sourceGrantId === grantA.id)
    expect(beforeEdit).toHaveLength(3)

    expect(commitAmbientPage(db, getAmbientGrant(db, grantA.id)!, {
      cursor: '{"after":4}',
      objects: [
        // Shares 3/4 tokens (Jaccard = 0.75 >= 0.6) with 'sqlite wal checkpoint', but different entityId, query, and title -> NOT fuzzy-merged!
        makeWatchObj('doc-j', 'v2', 'topic', 'sqlite wal checkpoint locking', 'SQLite Lock Contention', 'Distinct lock contention question'),
        makeWatchObj('doc-j', 'v2', 'topic', 'postgres vacuum analyze', 'Postgres Vacuum', 'Follow-up vacuum note'),
      ],
    }, now + 4000)).toBe(true)
    const afterEdit = ambientWatches(db, now + 4000).filter((w) => w.sourceGrantId === grantA.id)
    expect(afterEdit.map((w) => w.title)).toEqual(expect.arrayContaining([
      'SQLite WAL Checkpoint',
      'SQLite Lock Contention',
      'Postgres Vacuum',
    ]))
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('atomically deletes watch_links on revoke, restrict, account-invalidate, and dismiss while honoring pause/enable generations', () => {
    using db = openDatabase(':memory:')
    ambientV5Schema(db)
    reconcileAmbientSources(db, [sourceA, sourceB], now)
    for (const grant of ambientGrants(db)) {
      changeAmbientGrant(db, grant.id, { action: 'approve', grantGeneration: 1 }, now, grant.accountId === 'github-a' ? sourceA : sourceB)
    }
    const grantA = () => ambientGrants(db).find((g) => g.accountId === 'github-a')!
    const grantB = () => ambientGrants(db).find((g) => g.accountId === 'gmail-b')!

    const linkPair = (suffix: string, at: number) => {
      commitAmbientPage(db, grantA(), {
        cursor: `{"after":${at}}`,
        objects: [makeWatchObj('a-' + suffix, 'v1', 'repo', 'org/repo-' + suffix, 'Repo A ' + suffix, 'Anchor A ' + suffix)],
      }, at)
      commitAmbientPage(db, grantB(), {
        cursor: `{"after":${at + 1}}`,
        objects: [makeWatchObj('b-' + suffix, 'v1', 'repo', 'org/repo-' + suffix, 'Repo B ' + suffix, 'Anchor B ' + suffix)],
      }, at + 1)
      const wA = ambientWatches(db, at + 1).find((w) => w.title === 'Repo A ' + suffix)!
      const wB = ambientWatches(db, at + 1).find((w) => w.title === 'Repo B ' + suffix)!
      return { wA, wB }
    }

    // Pause hides linked evidence on read, advances link generation, and re-enabling restores it cleanly
    const pair1 = linkPair('one', now)
    expect(readAmbientWatchWithLinks(db, pair1.wA.id, now + 10)?.linked.map((l) => l.id)).toEqual([pair1.wB.id])
    expect(changeAmbientGrant(db, grantB().id, { action: 'pause', grantGeneration: grantB().grantGeneration }, now + 20)).toBe(true)
    expect(readAmbientWatchWithLinks(db, pair1.wA.id, now + 20)?.linked).toEqual([])
    expect(changeAmbientGrant(db, grantB().id, { action: 'enable', grantGeneration: grantB().grantGeneration }, now + 30)).toBe(true)
    expect(readAmbientWatchWithLinks(db, pair1.wA.id, now + 30)?.linked.map((l) => l.id)).toEqual([pair1.wB.id])

    // 1. Revoke Grant B -> atomically deletes watch_links while keeping Grant A's watch intact
    expect(changeAmbientGrant(db, grantB().id, { action: 'revoke', grantGeneration: grantB().grantGeneration }, now + 40)).toBe(true)
    expect(db.prepare('SELECT * FROM watch_links').all()).toEqual([])
    expect(readAmbientWatchWithLinks(db, pair1.wA.id, now + 40)?.linked).toEqual([])
    expect(ambientWatches(db, now + 40).map((w) => w.id)).toEqual([pair1.wA.id])

    // 2. Re-approve Grant B, create link, then restrict Grant B -> atomically deletes watch_links
    expect(changeAmbientGrant(db, grantB().id, { action: 'approve', grantGeneration: grantB().grantGeneration }, now + 50, sourceB)).toBe(true)
    const pair2 = linkPair('two', now + 60)
    expect(db.prepare('SELECT count(*) AS n FROM watch_links').get()?.n).toBe(1)
    expect(changeAmbientGrant(db, grantB().id, { action: 'restrict', grantGeneration: grantB().grantGeneration }, now + 70, sourceB)).toBe(true)
    expect(db.prepare('SELECT * FROM watch_links').all()).toEqual([])
    expect(readAmbientWatchWithLinks(db, pair2.wA.id, now + 70)?.linked).toEqual([])

    // 3. Re-approve Grant B, create link, then account-invalidate via reconcileAmbientSources -> atomically deletes watch_links
    expect(changeAmbientGrant(db, grantB().id, { action: 'approve', grantGeneration: grantB().grantGeneration }, now + 80, sourceB)).toBe(true)
    const pair3 = linkPair('three', now + 90)
    expect(db.prepare('SELECT count(*) AS n FROM watch_links').get()?.n).toBe(1)
    expect(reconcileAmbientSources(db, [sourceA, { ...sourceB, connectedAccountId: 'conn-gmail-b-rotated' }], now + 100)).toBe(true)
    expect(db.prepare('SELECT * FROM watch_links').all()).toEqual([])
    expect(readAmbientWatchWithLinks(db, pair3.wA.id, now + 100)?.linked).toEqual([])

    // 4. Dismissing one watch removes its watch_links
    expect(changeAmbientGrant(db, grantB().id, { action: 'approve', grantGeneration: grantB().grantGeneration }, now + 110, { ...sourceB, connectedAccountId: 'conn-gmail-b-rotated' })).toBe(true)
    const pair4 = linkPair('four', now + 120)
    expect(db.prepare('SELECT count(*) AS n FROM watch_links').get()?.n).toBe(1)
    expect(changeWatch(db, pair4.wB.id, now + 130)).toBe(true)
    expect(db.prepare('SELECT * FROM watch_links').all()).toEqual([])
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('tracks cross-source recall_context exposure transactionally and retires ONLY exposed warm Router sessions upon Grant B revoke', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-cross-router-'))
    try {
      using db = openDatabase(':memory:')
      ambientV5Schema(db)
      const vault = createReadyVault(dir)
      const sessionA = initializePrimary(db, now)
      // Create a second independent session to verify unaffected warm Router keeps its KV cache
      const sessionB = randomUUID()
      db.prepare('INSERT INTO sessions (id, title, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)').run(sessionB, 'Second Session', now, now)

      reconcileAmbientSources(db, [sourceA, sourceB], now)
      for (const grant of ambientGrants(db)) {
        changeAmbientGrant(db, grant.id, { action: 'approve', grantGeneration: 1 }, now, grant.accountId === 'github-a' ? sourceA : sourceB)
      }
      const grantA = ambientGrants(db).find((g) => g.accountId === 'github-a')!
      const grantB = ambientGrants(db).find((g) => g.accountId === 'gmail-b')!

      // Grant A creates watchA; Grant B creates watchB linked -> watchA
      const secretToken = 'secret-grant-b-marker'
      commitAmbientPage(db, grantA, {
        cursor: '{"after":1}',
        objects: [makeWatchObj('a-1', 'v1', 'repo', 'org/shared-lib', 'Shared Lib (GitHub)', 'Tracking GitHub releases')],
      }, now)
      const watchA = ambientWatches(db, now)[0]!
      commitAmbientPage(db, grantB, {
        cursor: '{"after":1}',
        objects: [makeWatchObj('b-1', 'v1', 'repo', 'org/shared-lib', 'Shared Lib (Gmail)', `Private Gmail context ${secretToken}`, {
          linkToWatchId: watchA.id,
          linkReason: 'Correlated email thread',
        })],
      }, now + 10)
      const watchB = ambientWatches(db, now + 10).find((w) => w.sourceGrantId === grantB.id)!

      // Router ambient projection collapses secondary watchB behind watchA (linkedWatchCount=1) so unexposed sessions NEVER load Grant B into KV cache
      const envA = buildRouterEnvironmentProjection(db, sessionA, 0, 1, now + 20, vault, [secretToken])
      expect(envA.ambient).toHaveLength(1)
      expect(envA.ambient[0]).toMatchObject({ watch: watchA.id, linkedWatchCount: 1 })
      expect(Object.keys(envA.projection.radar)).toEqual([watchA.id])

      const cache = await gatewaySessionCache(db, dir, {
        path: ':memory:',
        token: '',
        launch: { cwd: dir, executable: process.execPath, args: [], home: dir },
      })
      const invalidatedScopes: Array<{ homeScope?: string; reason?: string }> = []
      cache.registerRouterInvalidator(async (homeScope, reason) => {
        invalidatedScopes.push({ homeScope, reason })
      })
      const platform = { cwd: dir, backend: 'local' as const, fingerprint: 'fp-test', available: () => true }
      createRouterContinuation(db, { cache, platform, vault, credentials: [secretToken] })

      const mcp = routerDigest(routerToolDeclarations)
      const env = { account: 'acct', credential: 'cred', backend: 'local', cwd: dir, digest: 'dig', mcp }
      const epoch = randomUUID()

      // Warm up Session A (which WILL read Grant B via recall_context)
      const msgA = admitPrimaryMessage(db, sessionA, { localId: 'a1', text: 'check linked watch' }, {
        now: now + 30, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes: 1_000_000,
      })
      if (msgA.result !== 'created') throw new Error(msgA.result)
      const turnA = claimTask(db, sessionA, 'router', epoch, now + 31)!
      const snapA = readTaskContext(db, turnA)
      const projA = projectRouterInput(db, turnA, snapA, readRouterSession(db, sessionA), now + 31, vault, [secretToken])
      const leaseA = prepareRouterDelivery(db, turnA, env, projA.members, projA.target, undefined)!
      expect(startRouterDelivery(db, leaseA, { sessionId: 'agy-a', providerVersion: '1', model: 'm', thought: 'low', processId: 'p-a', processGeneration: 1 })).toBe(true)

      // Session A calls recall_context({ pointer: { kind: 'ambient_watch', watchId: watchA.id } })
      const toolsA = createRouterTools(db, turnA, {
        maxSettledOrder: snapA.maxSettledOrder,
        homeScope: leaseA.homeScope,
        vault,
        credentials: [secretToken],
        signal: new AbortController().signal,
        opening: () => '',
        onMutation: () => {},
      })
      const recalled = await toolsA.tool({
        name: 'recall_context',
        callId: 'rc-ambient-1',
        input: { pointer: { kind: 'ambient_watch', watchId: watchA.id } },
      }) as { dataOnly: boolean; watch: { watchId: string }; linked: Array<{ watchId: string; grantId: string; anchor: string }> }
      expect(recalled.dataOnly).toBe(true)
      expect(recalled.watch.watchId).toBe(watchA.id)
      expect(recalled.linked).toHaveLength(1)
      expect(recalled.linked[0]).toMatchObject({ watchId: watchB.id, grantId: grantB.id })
      // Credential redaction applied on returned cross-source text!
      expect(recalled.linked[0]!.anchor).not.toContain(secretToken)

      // Exposure of BOTH (grantA, genA) and (grantB, genB) recorded atomically for leaseA.homeScope!
      const exposuresA = listRouterAmbientExposures(db, leaseA.homeScope)
      expect(exposuresA.map((e) => [e.watchId, e.grantId, e.grantGeneration])).toEqual(expect.arrayContaining([
        [watchA.id, grantA.id, grantA.grantGeneration],
        [watchB.id, grantB.id, grantB.grantGeneration],
      ]))

      // Settle Session A to warm 'ready'
      expect(confirmRouterDelivery(db, leaseA, { processId: 'p-a', processGeneration: 1, modelCallMs: 50, contextTokens: 1000 })).toBe(true)
      settleRouterDelivery(db, turnA, 'completed')
      completeTask(db, turnA, 'completed', now + 35, null, { text: 'ok', attachments: [] })
      expect(readRouterBinding(db, sessionA)?.status).toBe('ready')

      // Warm up Session B (NEVER calls recall_context for Grant B!)
      db.prepare("UPDATE kv_state SET value = ? WHERE key = 'primary_session_id'").run(sessionB)
      const msgB = admitPrimaryMessage(db, sessionB, { localId: 'b1', text: 'hello only' }, {
        now: now + 40, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes: 1_000_000,
      })
      if (msgB.result !== 'created') throw new Error(msgB.result)
      const turnB = claimTask(db, sessionB, 'router', epoch, now + 41)!
      const snapB = readTaskContext(db, turnB)
      const projB = projectRouterInput(db, turnB, snapB, readRouterSession(db, sessionB), now + 41, vault, [secretToken])
      const leaseB = prepareRouterDelivery(db, turnB, env, projB.members, projB.target, undefined)!
      expect(startRouterDelivery(db, leaseB, { sessionId: 'agy-b', providerVersion: '1', model: 'm', thought: 'low', processId: 'p-b', processGeneration: 1 })).toBe(true)
      expect(confirmRouterDelivery(db, leaseB, { processId: 'p-b', processGeneration: 1, modelCallMs: 50, contextTokens: 1000 })).toBe(true)
      settleRouterDelivery(db, turnB, 'completed')
      completeTask(db, turnB, 'completed', now + 45, null, { text: 'ok', attachments: [] })
      expect(readRouterBinding(db, sessionB)?.status).toBe('ready')
      expect(listRouterAmbientExposures(db, leaseB.homeScope)).toEqual([])

      // Restore primary_session_id to sessionA and verify both bindings are currently warm & unaffected before revoke
      db.prepare("UPDATE kv_state SET value = ? WHERE key = 'primary_session_id'").run(sessionA)
      const currentBefore = routerPrivacy(db, vault, now + 50)
      expect(routerPrivacyReduced(db, leaseA.homeScope, 1, readRouterSession(db, sessionA).projection!, currentBefore)).toBe(false)
      expect(routerPrivacyReduced(db, leaseB.homeScope, 1, readRouterSession(db, sessionB).projection!, currentBefore)).toBe(false)

      // Revoke Grant B and trigger gatewaySessionCache.ambientChanged()!
      expect(changeAmbientGrant(db, grantB.id, { action: 'revoke', grantGeneration: grantB.grantGeneration }, now + 60)).toBe(true)
      cache.ambientChanged()

      // Session A (exposed to Grant B via recall_context) MUST be immediately invalidated & retired!
      expect(db.prepare('SELECT status, invalidation_reason FROM session_bindings WHERE home_scope = ?').get(leaseA.homeScope)).toEqual({
        status: 'invalid',
        invalidation_reason: 'router_privacy_changed',
      })
      expect(invalidatedScopes).toContainEqual({ homeScope: leaseA.homeScope, reason: 'router_privacy_changed' })

      // Session B (NEVER read Grant B!) MUST keep its warm KV cache untouched!
      expect(db.prepare('SELECT status, invalidation_reason FROM session_bindings WHERE home_scope = ?').get(leaseB.homeScope)).toEqual({
        status: 'ready',
        invalidation_reason: null,
      })
      expect(invalidatedScopes.some((entry) => entry.homeScope === leaseB.homeScope)).toBe(false)

      // Also verify cancelled turn after new ambient exposure is NOT kept warm by settleCancelledRouter!
      expect(changeAmbientGrant(db, grantB.id, { action: 'approve', grantGeneration: getAmbientGrant(db, grantB.id)!.grantGeneration }, now + 70, sourceB)).toBe(true)
      const freshGrantB = getAmbientGrant(db, grantB.id)!
      commitAmbientPage(db, freshGrantB, {
        cursor: '{"after":2}',
        objects: [makeWatchObj('b-2', 'v1', 'repo', 'org/shared-lib', 'Shared Lib (Gmail 2)', 'Second Gmail context', {
          linkToWatchId: watchA.id,
          linkReason: 'Re-linked email thread',
        })],
      }, now + 75)

      db.prepare("UPDATE kv_state SET value = ? WHERE key = 'primary_session_id'").run(sessionB)
      const msgB2 = admitPrimaryMessage(db, sessionB, { localId: 'b2', text: 'cancel after read' }, {
        now: now + 80, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes: 1_000_000,
      })
      if (msgB2.result !== 'created') throw new Error(msgB2.result)
      const turnB2 = claimTask(db, sessionB, 'router', epoch, now + 81)!
      const snapB2 = readTaskContext(db, turnB2)
      const projB2 = projectRouterInput(db, turnB2, snapB2, readRouterSession(db, sessionB), now + 81, vault, [secretToken])
      const leaseB2 = prepareRouterDelivery(db, turnB2, env, projB2.members, projB2.target, readRouterBinding(db, sessionB))!
      expect(startRouterDelivery(db, leaseB2, { sessionId: 'agy-b', providerVersion: '1', model: 'm', thought: 'low', processId: 'p-b', processGeneration: 2 })).toBe(true)

      const watchSpy = vi.fn()
      const unwatch = cache.watchRouter(leaseB2.homeScope, watchSpy)
      try {
        const toolsB2 = createRouterTools(db, turnB2, {
          maxSettledOrder: snapB2.maxSettledOrder,
          homeScope: leaseB2.homeScope,
          vault,
          signal: new AbortController().signal,
          opening: () => '',
          onMutation: () => {},
        })
        const resB2 = await toolsB2.tool({
          name: 'recall_context',
          callId: 'rc-ambient-b2',
          input: { pointer: { kind: 'ambient_watch', watchId: watchA.id } },
        }) as { dataOnly: boolean; linked: Array<{ grantId: string }> }
        expect(resB2.dataOnly).toBe(true)
        expect(resB2.linked).toHaveLength(1)

        // In-flight revoke check: revoking Grant B while turnB2 is busy MUST trigger watchRouter AND routerPrivacyReduced -> true!
        const inflightBefore = routerPrivacyReduced(db, leaseB2.homeScope, 1, readRouterSession(db, sessionB).projection!, routerPrivacy(db, vault, now + 82))
        expect(inflightBefore).toBe(false)
        expect(watchSpy).not.toHaveBeenCalled()

        // User cancels turnB2 -> settleCancelledRouter MUST retire leaseB2 because turnB2 exposed new ambient data!
        insertRouterDecision(db, turnB2, true, now + 82)
        settleCancelledRouter(db, turnB2, {
          source: 'user_cancel',
          lease: leaseB2,
          processId: 'p-b',
          processGeneration: 2,
          live: () => true,
          discard: async () => {},
        }, true)
        expect(db.prepare('SELECT status, invalidation_reason FROM session_bindings WHERE home_scope = ?').get(leaseB2.homeScope)).toEqual({
          status: 'invalid',
          invalidation_reason: 'router_cancelled',
        })

        // Trigger ambientChanged() after revoking Grant B -> watchRouter fires AND routerPrivacyReduced detects the exposure immediately!
        expect(changeAmbientGrant(db, freshGrantB.id, { action: 'revoke', grantGeneration: freshGrantB.grantGeneration }, now + 83)).toBe(true)
        cache.ambientChanged()
        expect(watchSpy).toHaveBeenCalled()
        expect(routerPrivacyReduced(db, leaseB2.homeScope, 1, readRouterSession(db, sessionB).projection!, routerPrivacy(db, vault, now + 83))).toBe(true)
      } finally {
        unwatch()
      }

      // Also verify locked/unavailable vault fails closed on ambient_watch recall_context!
      const lockedVault = createVaultStore(dir, join(dir, 'missing-keys.json'))
      const lockedTools = createRouterTools(db, turnB2, {
        maxSettledOrder: 0,
        vault: lockedVault,
        signal: new AbortController().signal,
        opening: () => '',
        onMutation: () => {},
      })
      expect(await lockedTools.tool({
        name: 'recall_context',
        callId: 'rc-locked',
        input: { pointer: { kind: 'ambient_watch', watchId: watchA.id } },
      })).toHaveProperty('error')

      await cache.prune()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
