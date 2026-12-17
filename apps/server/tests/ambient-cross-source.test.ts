import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ambientGrants, changeAmbientGrant, getAmbientGrant, reconcileAmbientSources } from '../src/db/ambient.ts'
import type { AmbientSource } from '../src/db/ambient.ts'
import { namesPrivateRepository, rememberPrivateRepositories } from '../src/db/ambient-repositories.ts'
import {
  ambientCrossSourcePublicQueries, ambientWatches, changeWatch, commitAmbientPage, createAmbientWatch,
  readAmbientWatchWithLinks, summarizeLiveWatchLinks,
} from '../src/db/ambient-watch.ts'
import { eraseForgottenWatchRow } from '../src/db/ambient-watch-chat.ts'
import { commitChatFastWatches } from '../src/db/chat-dream-radar.ts'
import { CHAT_AMBIENT_GRANT_ID } from '../src/db/migration-chat-dream-radar.ts'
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
import { hasNonInventoryWatchEvidence, IngestWorker, isBareGithubOwnRepoInventory } from '../src/services/ambient-ingest.ts'
import { planPublicSearch } from '../src/services/ambient-query.ts'
import { gatewaySessionCache } from '../src/services/gateway-session-cache.ts'
import { createRouterContinuation } from '../src/services/router-continuation.ts'
import { createRouterChannel } from '../src/services/router-channel.ts'
import { routerToolDeclarations } from '../src/services/router-coord-server.ts'
import { primaryAmbientContext } from '../src/services/primary-context.ts'
import { buildRouterEnvironmentProjection, projectRouterInput, routerDigest, routerPrivacy, routerPrivacyReduced } from '../src/services/router-projection.ts'
import { createRouterTools } from '../src/services/router-tools.ts'
import { insertTask, readTurnInput } from '../src/db/primary-tasks.ts'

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
    using db = openDatabase(':memory:', ambientV5Version)
    ambientV5Schema(db)
    expect(ambientV5SchemaAvailable(db)).toBe(true)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: ambientV5Version })
    installRouterAmbientRevision(db)

    reconcileAmbientSources(db, [sourceA, sourceB], now)
    const grants = ambientGrants(db).filter((g) => g.connectorKind !== 'chat')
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
    using db = openDatabase(':memory:', ambientV5Version)
    ambientV5Schema(db)
    reconcileAmbientSources(db, [sourceA, sourceB], now)
    for (const grant of ambientGrants(db).filter((g) => g.connectorKind !== 'chat')) {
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
      for (const grant of ambientGrants(db).filter((g) => g.connectorKind !== 'chat')) {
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

  it('monotonically records top-level ambient-radar exposures so Grant B eviction/folding from top-12 still triggers revocation retirement', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-top-radar-'))
    try {
      using db = openDatabase(':memory:')
      const vault = createReadyVault(dir)
      const sessionId = initializePrimary(db, now)

      reconcileAmbientSources(db, [sourceA, sourceB], now)
      for (const grant of ambientGrants(db).filter((g) => g.connectorKind !== 'chat')) {
        changeAmbientGrant(db, grant.id, { action: 'approve', grantGeneration: 1 }, now, grant.accountId === 'github-a' ? sourceA : sourceB)
      }
      const grantA = ambientGrants(db).find((g) => g.accountId === 'github-a')!
      const grantB = ambientGrants(db).find((g) => g.accountId === 'gmail-b')!

      // Initially watchB (Grant B) is UNLINKED and enters the warm Router via top-level ambient-radar projection (no ambient_watch readback!).
      commitAmbientPage(db, grantA, {
        cursor: '{"after":1}',
        objects: [makeWatchObj('a-top', 'v1', 'repo', 'org/top-lib', 'Top Lib (GitHub)', 'Tracking GitHub')],
      }, now)
      commitAmbientPage(db, grantB, {
        cursor: '{"after":1}',
        objects: [makeWatchObj('b-top', 'v1', 'topic', 'separate-topic', 'Separate Topic (Gmail)', 'Top-level Gmail context')],
      }, now + 10)
      const watchA = ambientWatches(db, now + 10).find((w) => w.sourceGrantId === grantA.id)!
      const watchB = ambientWatches(db, now + 10).find((w) => w.sourceGrantId === grantB.id)!

      const cache = await gatewaySessionCache(db, dir, {
        path: ':memory:',
        token: '',
        launch: { cwd: dir, executable: process.execPath, args: [], home: dir, fakeAgy: { scenarioPath: '', gateDir: dir, dumpPath: '' } },
      })
      const invalidatedScopes: Array<{ homeScope?: string; reason?: string }> = []
      cache.registerRouterInvalidator(async (homeScope, reason) => {
        invalidatedScopes.push({ homeScope, reason })
      })
      const platform = { cwd: dir, backend: 'local' as const, fingerprint: 'fp-top', available: () => true, hasResident: () => true }
      const continueTurn = createRouterContinuation(db, { cache, platform, vault })
      const epoch = randomUUID()

      // Turn 1: cold seed delivers BOTH watchA and watchB in top-level ambient-radar -> monotonically recorded in router_ambient_exposures!
      const msg1 = admitPrimaryMessage(db, sessionId, { localId: 't1', text: 'status' }, {
        now: now + 20, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes: 1_000_000,
      })
      if (msg1.result !== 'created') throw new Error(msg1.result)
      const turn1 = claimTask(db, sessionId, 'router', epoch, now + 21)!
      let homeScope = ''
      const status1 = await continueTurn(turn1, readTaskContext(db, turn1), new AbortController().signal, [], false, async ({ continuation }) => {
        homeScope = continuation.scope.homeScope
        continuation.activated?.('p-top', 1)
        continuation.beforePrompt({ sessionId: 'agy-top', providerVersion: '1', model: 'm', thought: 'low', processId: 'p-top', processGeneration: 1 })
        continuation.captured({ outcome: 'completed', calls: [{ rowid: 1, inputTotal: 100, output: 20 }], acp: { input: 100, output: 20, read: 0 } } as never)
        continuation.settled(true, true)
        return 'completed'
      })
      expect(status1).toBe('completed')
      settleRouterDelivery(db, turn1, 'completed')
      completeTask(db, turn1, 'completed', now + 25, null, { text: 'ok1', attachments: [] })
      expect(readRouterBinding(db, sessionId)?.status).toBe('ready')
      expect(Object.keys(readRouterSession(db, sessionId).projection!.radar).sort()).toEqual([watchA.id, watchB.id].sort())
      expect(listRouterAmbientExposures(db, homeScope).map((e) => e.watchId).sort()).toEqual([watchA.id, watchB.id].sort())

      // Now fold watchB behind watchA via watch_links so top-level ambient-radar drops watchB on Turn 2!
      db.prepare(`
        INSERT INTO watch_links (
          from_watch_id, to_watch_id, from_grant_id, from_grant_generation, to_grant_id, to_grant_generation, reason, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, 'late_link', ?)
      `).run(watchB.id, watchA.id, grantB.id, grantB.grantGeneration, grantA.id, grantA.grantGeneration, now + 30)

      // Turn 2: warm continuation overwrites projection_json.radar WITHOUT watchB!
      const msg2 = admitPrimaryMessage(db, sessionId, { localId: 't2', text: 'follow up' }, {
        now: now + 31, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes: 1_000_000,
      })
      if (msg2.result !== 'created') throw new Error(msg2.result)
      const turn2 = claimTask(db, sessionId, 'router', epoch, now + 32)!
      const status2 = await continueTurn(turn2, readTaskContext(db, turn2), new AbortController().signal, [], false, async ({ continuation }) => {
        expect(continuation.scope.homeScope).toBe(homeScope)
        continuation.activated?.('p-top', 2)
        continuation.beforePrompt({ sessionId: 'agy-top', providerVersion: '1', model: 'm', thought: 'low', processId: 'p-top', processGeneration: 2 })
        continuation.captured({ outcome: 'completed', calls: [{ rowid: 2, inputTotal: 150, output: 20 }], acp: { input: 150, output: 20, read: 0 } } as never)
        continuation.settled(true, true)
        return 'completed'
      })
      expect(status2).toBe('completed')
      settleRouterDelivery(db, turn2, 'completed')
      completeTask(db, turn2, 'completed', now + 35, null, { text: 'ok2', attachments: [] })
      expect(readRouterBinding(db, sessionId)?.status).toBe('ready')
      // projection_json.radar NO LONGER contains watchB!
      expect(Object.keys(readRouterSession(db, sessionId).projection!.radar)).toEqual([watchA.id])
      // Yet router_ambient_exposures monotonically retains BOTH watchA and watchB!
      expect(listRouterAmbientExposures(db, homeScope).map((e) => e.watchId).sort()).toEqual([watchA.id, watchB.id].sort())

      // Revoking Grant B MUST still retire the warm Router immediately even though watchB was evicted from projection_json!
      expect(changeAmbientGrant(db, grantB.id, { action: 'revoke', grantGeneration: grantB.grantGeneration }, now + 40)).toBe(true)
      cache.ambientChanged()
      expect(db.prepare('SELECT status, invalidation_reason FROM session_bindings WHERE home_scope = ?').get(homeScope)).toEqual({
        status: 'invalid',
        invalidation_reason: 'router_privacy_changed',
      })
      expect(invalidatedScopes).toContainEqual({ homeScope, reason: 'router_privacy_changed' })

      // Also verify top-12 overflow eviction (12 newer watches pushing watchB out of top-12) + ON CONFLICT exposed_turn_id update!
      expect(changeAmbientGrant(db, grantB.id, { action: 'approve', grantGeneration: getAmbientGrant(db, grantB.id)!.grantGeneration }, now + 50, sourceB)).toBe(true)
      const grantB2 = getAmbientGrant(db, grantB.id)!
      commitAmbientPage(db, grantB2, {
        cursor: '{"after":2}',
        objects: [makeWatchObj('b-top-2', 'v1', 'topic', 'overflow-topic', 'Overflow Topic (Gmail)', 'Top-level Gmail before overflow')],
      }, now + 51)
      const watchB2 = ambientWatches(db, now + 51).find((w) => w.sourceGrantId === grantB2.id)!

      const msg3 = admitPrimaryMessage(db, sessionId, { localId: 't3', text: 'seed overflow' }, {
        now: now + 52, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes: 1_000_000,
      })
      if (msg3.result !== 'created') throw new Error(msg3.result)
      const turn3 = claimTask(db, sessionId, 'router', epoch, now + 53)!
      let scope3 = ''
      expect(await continueTurn(turn3, readTaskContext(db, turn3), new AbortController().signal, [], false, async ({ continuation }) => {
        scope3 = continuation.scope.homeScope
        continuation.activated?.('p-top-3', 1)
        continuation.beforePrompt({ sessionId: 'agy-top-3', providerVersion: '1', model: 'm', thought: 'low', processId: 'p-top-3', processGeneration: 1 })
        continuation.captured({ outcome: 'completed', calls: [{ rowid: 3, inputTotal: 100, output: 20 }], acp: { input: 100, output: 20, read: 0 } } as never)
        continuation.settled(true, true)
        return 'completed'
      })).toBe('completed')
      settleRouterDelivery(db, turn3, 'completed')
      completeTask(db, turn3, 'completed', now + 54, null, { text: 'ok3', attachments: [] })
      expect(listRouterAmbientExposures(db, scope3).find((e) => e.watchId === watchB2.id)?.exposedTurnId).toBe(turn3.id)

      // Insert 12 newer approved watches on Grant A so watchB2 is pushed completely out of top-12 radar!
      for (let i = 0; i < 12; i++) {
        const wId = randomUUID()
        db.prepare(`
          INSERT INTO watch_items (
            id, source_grant_id, source_object_id, source_object_version, grant_generation, kind, title,
            user_context_anchor, entity_kind, entity_id, query_template, resolved_public_query, public_search_query,
            approval_status, check_interval_ms, next_check_at_ms, status, expires_at_ms, created_at_ms, updated_at_ms, last_evidence_at_ms
          ) VALUES (?, ?, ?, 'v1', ?, 'unanswered_question', ?, '"anchor"', 'topic', ?, 'public_search', 'q', 'q',
            'approved', 1800000, ?, 'watching', ?, ?, ?, ?)
        `).run(wId, grantA.id, `overflow-${i}`, grantA.grantGeneration, `Newer Watch ${i}`, `topic-${i}`, now + 1000, now + 30 * 86_400_000, now + 60 + i, now + 60 + i, now + 60 + i)
      }

      const msg4 = admitPrimaryMessage(db, sessionId, { localId: 't4', text: 'after overflow' }, {
        now: now + 80, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes: 1_000_000,
      })
      if (msg4.result !== 'created') throw new Error(msg4.result)
      const turn4 = claimTask(db, sessionId, 'router', epoch, now + 81)!
      expect(await continueTurn(turn4, readTaskContext(db, turn4), new AbortController().signal, [], false, async ({ continuation }) => {
        expect(continuation.scope.homeScope).toBe(scope3)
        continuation.activated?.('p-top-3', 2)
        continuation.beforePrompt({ sessionId: 'agy-top-3', providerVersion: '1', model: 'm', thought: 'low', processId: 'p-top-3', processGeneration: 2 })
        // Re-reading watchB2 on turn4 updates exposed_turn_id ON CONFLICT from turn3.id -> turn4.id!
        const tools4 = createRouterTools(db, turn4, {
          maxSettledOrder: 0,
          homeScope: scope3,
          vault,
          signal: new AbortController().signal,
          opening: () => '',
          onMutation: () => {},
        })
        const reread = await tools4.tool({
          name: 'recall_context',
          callId: 'reread-b2',
          input: { pointer: { kind: 'ambient_watch', watchId: watchB2.id } },
        }) as { dataOnly?: boolean }
        expect(reread.dataOnly).toBe(true)
        continuation.captured({ outcome: 'completed', calls: [{ rowid: 4, inputTotal: 160, output: 20 }], acp: { input: 160, output: 20, read: 0 } } as never)
        continuation.settled(true, true)
        return 'completed'
      })).toBe('completed')
      settleRouterDelivery(db, turn4, 'completed')
      completeTask(db, turn4, 'completed', now + 82, null, { text: 'ok4', attachments: [] })
      // projection_json.radar no longer contains watchB2 (pushed out of top-12!), yet exposed_turn_id updated to turn4.id!
      expect(Object.hasOwn(readRouterSession(db, sessionId).projection!.radar, watchB2.id)).toBe(false)
      expect(listRouterAmbientExposures(db, scope3).find((e) => e.watchId === watchB2.id)?.exposedTurnId).toBe(turn4.id)

      // Revoking Grant B retires scope3 immediately!
      expect(changeAmbientGrant(db, grantB2.id, { action: 'revoke', grantGeneration: grantB2.grantGeneration }, now + 85)).toBe(true)
      cache.ambientChanged()
      expect(db.prepare('SELECT status, invalidation_reason FROM session_bindings WHERE home_scope = ?').get(scope3)).toEqual({
        status: 'invalid',
        invalidation_reason: 'router_privacy_changed',
      })

      await cache.prune()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('tracks turn-level ambient dependencies on stateless Router turns (incl. handback watermark fallback) and blocks output/settlement after revocation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-stateless-rev-'))
    try {
      using db = openDatabase(':memory:')
      const vault = createReadyVault(dir)
      const sessionId = initializePrimary(db, now)

      reconcileAmbientSources(db, [sourceA, sourceB], now)
      for (const grant of ambientGrants(db).filter((g) => g.connectorKind !== 'chat')) {
        changeAmbientGrant(db, grant.id, { action: 'approve', grantGeneration: 1 }, now, grant.accountId === 'github-a' ? sourceA : sourceB)
      }
      const grantA = ambientGrants(db).find((g) => g.accountId === 'github-a')!
      const grantB = ambientGrants(db).find((g) => g.accountId === 'gmail-b')!

      commitAmbientPage(db, grantA, {
        cursor: '{"after":1}',
        objects: [makeWatchObj('sa-1', 'v1', 'repo', 'org/stateless-lib', 'Stateless Lib (GitHub)', 'GitHub context')],
      }, now)
      const watchA = ambientWatches(db, now)[0]!
      commitAmbientPage(db, grantB, {
        cursor: '{"after":1}',
        objects: [makeWatchObj('sb-1', 'v1', 'repo', 'org/stateless-lib', 'Stateless Lib (Gmail)', 'Sensitive Gmail evidence', {
          linkToWatchId: watchA.id,
          linkReason: 'Cross-source email',
        })],
      }, now + 10)

      const epoch = randomUUID()
      // Force stateless fallback via handback watermark conflict: seed router_sessions with higher watermark than turn!
      const msg = admitPrimaryMessage(db, sessionId, { localId: 'sl-1', text: 'check linked ambient' }, {
        now: now + 20, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes: 1_000_000,
      })
      if (msg.result !== 'created') throw new Error(msg.result)
      const turn = claimTask(db, sessionId, 'router', epoch, now + 21)!
      db.prepare(`
        INSERT INTO router_sessions (primary_session_id, last_consumed_seq, settled_order, memory_revision, ambient_revision, active_tasks_digest, projection_json)
        VALUES (?, 99, 0, 1, 0, 'd', '{}')
        ON CONFLICT(primary_session_id) DO UPDATE SET last_consumed_seq = 99
      `).run(sessionId)
      const workerTurn = insertTask(db, {
        id: randomUUID(),
        sessionId,
        userMessageId: turn.userMessageId,
        source: 'worker',
        title: 'handback worker',
        inputWatermarkSeq: turn.inputWatermarkSeq,
        memoryRevision: turn.memoryRevision,
        runEpoch: epoch,
        now: now + 21,
      })
      db.prepare(`
        INSERT INTO worker_handbacks (
          id, worker_turn_id, worker_generation, chain_id, primary_session_id,
          origin_user_message_id, reason, summary, suggested_action, suggested_chain_id, router_turn_id, created_at_ms
        ) VALUES (?, ?, 1, NULL, ?, ?, 'wrong_chain', 'handback test', NULL, NULL, ?, ?)
      `).run(randomUUID(), workerTurn.id, sessionId, turn.userMessageId, turn.id, now + 21)

      const cache = await gatewaySessionCache(db, dir, {
        path: ':memory:',
        token: '',
        launch: { cwd: dir, executable: process.execPath, args: [], home: dir, fakeAgy: { scenarioPath: '', gateDir: dir, dumpPath: '' } },
      })
      const platform = { cwd: dir, backend: 'local' as const, fingerprint: 'fp-sl', available: () => true }
      const continueTurn = createRouterContinuation(db, { cache, platform, vault })

      const emittedText: string[] = []
      let secondToolRes: unknown
      const channel = createRouterChannel(db, async ({ continuation, tool, text }) => {
        // Must have fallen back to stateless mode (no continuation / homeScope)!
        expect(continuation).toBeUndefined()
        const first = await tool({
          name: 'recall_context',
          callId: 'sl-read-1',
          input: { pointer: { kind: 'ambient_watch', watchId: watchA.id } },
        }) as { dataOnly: boolean; linked: Array<{ grantId: string }> }
        expect(first.dataOnly).toBe(true)
        expect(first.linked).toHaveLength(1)
        expect(first.linked[0]!.grantId).toBe(grantB.id)

        // Revoke Grant B mid-turn!
        expect(changeAmbientGrant(db, grantB.id, { action: 'revoke', grantGeneration: grantB.grantGeneration }, now + 25)).toBe(true)

        // Any subsequent text delta MUST be suppressed and subsequent tool calls MUST be rejected!
        text('LEAKED GRANT B ANSWER')
        secondToolRes = await tool({
          name: 'list_workers',
          callId: 'sl-after-revoke',
          input: {},
        })
        return 'completed'
      }, {
        vault,
        ambient: primaryAmbientContext(db, vault),
        continueSession: continueTurn,
      })

      const outcome = await channel.execute(turn, readTurnInput(db, turn.id), new AbortController().signal, undefined, {
        opening: () => '',
        onMutation: () => {},
        text: (delta) => emittedText.push(delta),
        disconnected: () => {},
      })

      // Stateless turn MUST NOT return 'completed' and MUST NOT emit text after revocation!
      expect(outcome).toBe('interrupted_unknown')
      expect(emittedText).toEqual([])
      expect(secondToolRes).toEqual({ error: '任务已取消或代次已更新' })

      // Also verify top-level ambient-radar on stateless turn detects Grant A revocation!
      completeTask(db, turn, 'interrupted_unknown', now + 26, 'revoked')
      const msg2 = admitPrimaryMessage(db, sessionId, { localId: 'sl-2', text: 'top radar stateless' }, {
        now: now + 30, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes: 1_000_000,
      })
      if (msg2.result !== 'created') throw new Error(msg2.result)
      const turn2 = claimTask(db, sessionId, 'router', epoch, now + 31)!
      const emitted2: string[] = []
      const statelessOnlyChannel = createRouterChannel(db, async ({ text }) => {
        // Revoke Grant A (which was injected via top-level primaryAmbientContext!)
        expect(changeAmbientGrant(db, grantA.id, { action: 'revoke', grantGeneration: grantA.grantGeneration }, now + 32)).toBe(true)
        text('LEAKED GRANT A TOP RADAR')
        return 'completed'
      }, {
        vault,
        ambient: primaryAmbientContext(db, vault),
      })
      const outcome2 = await statelessOnlyChannel.execute(turn2, readTurnInput(db, turn2.id), new AbortController().signal, undefined, {
        opening: () => '',
        onMutation: () => {},
        text: (delta) => emitted2.push(delta),
        disconnected: () => {},
      })
      expect(outcome2).toBe('interrupted_unknown')
      expect(emitted2).toEqual([])

      await cache.prune()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('R1-0B: skips bare github_own_repo inventory without blocking upstream projects or private repository protection', async () => {
    using db = openDatabase(':memory:', ambientV5Version)
    ambientV5Schema(db)
    reconcileAmbientSources(db, [sourceA, sourceB], now)
    for (const grant of ambientGrants(db).filter((g) => g.connectorKind !== 'chat')) {
      expect(changeAmbientGrant(db, grant.id, { action: 'approve', grantGeneration: 1 }, now, grant.accountId === 'github-a' ? sourceA : sourceB)).toBe(true)
    }
    const grantGithub = ambientGrants(db).find((g) => g.accountId === 'github-a')!
    const grantGmail = ambientGrants(db).find((g) => g.accountId === 'gmail-b')!

    // 1. Bare github_own_repo (private: false & private: true) produces 0 watches, 0 LLM calls, 0 outbound patrols,
    //    while STILL recording privateRepositories for private-repo protection and NOT polluting private blocklist with public repos!
    const ownRepoInfer = vi.fn(async () => '{"keep":[0]}')
    const ownRepoWorker = new IngestWorker(async () => ({
      rows: [
        {
          id: 'repo:101',
          subject: 'dev-quartz-b13/OpenMausBot',
          snippet: 'Personal public fork · TypeScript',
          updatedAt: new Date(now + 1000).toISOString(),
        },
        {
          id: 'repo:102',
          subject: 'dev-quartz-b13/secret-internal',
          snippet: 'Internal prototype · TypeScript',
          updatedAt: new Date(now + 1500).toISOString(),
        },
      ],
      timestamp: Date.parse,
      privateRepositories: ['dev-quartz-b13/secret-internal'],
      publicRepositories: ['dev-quartz-b13/OpenMausBot'],
      metadata: () => ({ sourceKind: 'github_own_repo' }),
      repository: (row) => row.id === 'repo:101'
        ? { isPrivate: false, publicRepository: 'dev-quartz-b13/OpenMausBot' }
        : { isPrivate: true },
    }), {
      channel: { infer: ownRepoInfer },
      memory: () => [],
      scrub: (use) => use((text) => text),
      observeRepositories: (grant, priv, pub) => rememberPrivateRepositories(db, grant.id, priv, pub),
      blocksRepository: (query) => namesPrivateRepository(db, query),
    })

    const ownRepoPage = await ownRepoWorker.window(
      grantGithub,
      { after: now - 60_000, until: now + 10_000 },
      now + 2000,
      new AbortController().signal,
      () => {},
    )
    expect(ownRepoPage.objects).toEqual([])
    expect(ownRepoInfer).not.toHaveBeenCalled()
    expect(ambientWatches(db, now + 2000)).toEqual([])

    // Private repo protection stays intact, while public account repo does NOT block upstream OpenMausBot basename!
    expect(namesPrivateRepository(db, 'dev-quartz-b13/secret-internal')).toBe(true)
    expect(namesPrivateRepository(db, 'secret-internal')).toBe(true)
    expect(namesPrivateRepository(db, 'nova_labs/OpenMausBot')).toBe(false)
    expect(namesPrivateRepository(db, 'OpenMausBot')).toBe(false)

    // 2. Watch-creation guard enforces inventory-only rejection including merged additionalSlots.
    expect(isBareGithubOwnRepoInventory({ sourceKind: 'github_own_repo' })).toBe(true)
    expect(isBareGithubOwnRepoInventory({ sourceKind: 'github_issue' })).toBe(false)
    expect(isBareGithubOwnRepoInventory(undefined)).toBe(false)
    const sampleRecords = [
      { meta: { sourceKind: 'github_own_repo' as const } },
      { meta: { sourceKind: 'github_own_repo' as const } },
      { meta: { sourceKind: 'github_issue' as const } },
      { meta: undefined },
    ]
    expect(hasNonInventoryWatchEvidence([0], sampleRecords)).toBe(false)
    expect(hasNonInventoryWatchEvidence([0, 1], sampleRecords)).toBe(false)
    expect(hasNonInventoryWatchEvidence([0, 2], sampleRecords)).toBe(true)
    expect(hasNonInventoryWatchEvidence([3], sampleRecords)).toBe(true)

    // 3. Mixed GitHub batch (bare github_own_repo + github_issue) skips the bare inventory record
    //    and still extracts a watch for the external issue (langfuse/langfuse).
    const seenTriagePayloads: string[] = []
    const mixedGithubWorker = new IngestWorker(async () => ({
      rows: [
        {
          id: 'repo:201',
          subject: 'dev-quartz-b13/OpenMausBot',
          snippet: 'Public fork',
          updatedAt: new Date(now + 2100).toISOString(),
        },
        {
          id: 'issue:301',
          subject: 'langfuse/langfuse: OTLP trace batching issue',
          snippet: 'Tracking upstream fix in langfuse/langfuse',
          updatedAt: new Date(now + 2200).toISOString(),
        },
      ],
      timestamp: Date.parse,
      publicRepositories: ['dev-quartz-b13/OpenMausBot', 'langfuse/langfuse'],
      metadata: (row) => row.id?.startsWith('repo:') ? { sourceKind: 'github_own_repo' } : { sourceKind: 'github_issue' },
    }), {
      channel: {
        infer: async (_tier, prompt) => {
          if (prompt.startsWith('AMBIENT_TRIAGE')) {
            seenTriagePayloads.push(prompt)
            return '{"keep":[0]}'
          }
          return JSON.stringify({
            watches: [{
              slot: 0,
              kind: 'pain_point_watch',
              confidence: 'high',
              entityKind: 'repo',
              title: 'Langfuse OTLP batching',
              userContextAnchor: 'GitHub issue tracks upstream OTLP batching fix',
              publicSearchQuery: 'langfuse/langfuse',
            }],
          })
        },
      },
      memory: () => [],
      scrub: (use) => use((text) => text),
      observeRepositories: (grant, priv, pub) => rememberPrivateRepositories(db, grant.id, priv, pub),
      blocksRepository: (query) => namesPrivateRepository(db, query),
    })

    const mixedPage = await mixedGithubWorker.window(
      grantGithub,
      { after: now - 60_000, until: now + 10_000 },
      now + 3000,
      new AbortController().signal,
      () => {},
    )
    expect(seenTriagePayloads).toHaveLength(1)
    expect(seenTriagePayloads[0]).not.toContain('dev-quartz-b13/OpenMausBot')
    expect(seenTriagePayloads[0]).toContain('langfuse/langfuse')
    expect(mixedPage.objects).toHaveLength(1)
    expect(mixedPage.objects[0]?.question?.publicSearchQuery).toBe('langfuse/langfuse')
    expect(commitAmbientPage(db, getAmbientGrant(db, grantGithub.id)!, { cursor: '{"after":1}', objects: mixedPage.objects }, now + 3000)).toBe(true)

    // 4. External Gmail/Confluence evidence referencing upstream nova_labs/OpenMausBot (same basename as public fork)
    //    or dev-quartz-b13/hachimi STILL creates watches normally while private repo queries stay blocked!
    const gmailWorker = new IngestWorker(async () => ({
      rows: [
        {
          id: 'mail-upstream-1',
          subject: 'OpenMausBot v2 release notes',
          snippet: 'Please watch nova_labs/OpenMausBot for the upcoming v2 release and dev-quartz-b13/hachimi updates',
          updatedAt: new Date(now + 3100).toISOString(),
        },
        {
          id: 'mail-private-1',
          subject: 'Internal prototype discussion',
          snippet: 'Check dev-quartz-b13/secret-internal rollout',
          updatedAt: new Date(now + 3200).toISOString(),
        },
      ],
      timestamp: Date.parse,
      detail: async (r) => r.snippet,
    }), {
      channel: {
        infer: async (_tier, prompt) => {
          if (prompt.startsWith('AMBIENT_TRIAGE')) return '{"keep":[0,1]}'
          return JSON.stringify({
            watches: [
              {
                slot: 0,
                kind: 'unanswered_question',
                confidence: 'high',
                entityKind: 'repo',
                title: 'OpenMausBot upstream releases',
                userContextAnchor: 'Email asks to follow upstream nova_labs/OpenMausBot v2 release',
                publicSearchQuery: 'nova_labs/OpenMausBot',
              },
              {
                slot: 0,
                kind: 'unanswered_question',
                confidence: 'high',
                entityKind: 'repo',
                title: 'Hachimi updates',
                userContextAnchor: 'Email follows dev-quartz-b13/hachimi updates',
                publicSearchQuery: 'dev-quartz-b13/hachimi',
              },
              {
                slot: 1,
                kind: 'unanswered_question',
                confidence: 'high',
                entityKind: 'repo',
                title: 'Leaked private repo attempt',
                userContextAnchor: 'Must be blocked by private repository guard',
                publicSearchQuery: 'dev-quartz-b13/secret-internal',
              },
            ],
          })
        },
      },
      memory: () => [],
      scrub: (use) => use((text) => text),
      blocksRepository: (query) => namesPrivateRepository(db, query),
    })

    const gmailPage = await gmailWorker.window(
      grantGmail,
      { after: now - 60_000, until: now + 10_000 },
      now + 4000,
      new AbortController().signal,
      () => {},
    )
    expect(gmailPage.objects.map((o) => o.question?.publicSearchQuery).sort()).toEqual([
      'dev-quartz-b13/hachimi',
      'nova_labs/OpenMausBot',
    ])
    expect(commitAmbientPage(db, getAmbientGrant(db, grantGmail.id)!, { cursor: '{"after":1}', objects: gmailPage.objects }, now + 4000)).toBe(true)
    expect(ambientWatches(db, now + 4000).map((w) => w.publicSearchQuery).sort()).toEqual([
      'dev-quartz-b13/hachimi',
      'langfuse/langfuse',
      'nova_labs/OpenMausBot',
    ])
  })

  it('symmetrically auto-links cross-source watches in both creation orders, across repo/release & case variants, respects approval visibility, and never links dismissed/forgotten watches', () => {
    using db = openDatabase(':memory:')
    reconcileAmbientSources(db, [sourceA, sourceB], now)
    for (const grant of ambientGrants(db).filter((g) => g.connectorKind !== 'chat')) {
      expect(changeAmbientGrant(db, grant.id, { action: 'approve', grantGeneration: 1 }, now, grant.accountId === 'github-a' ? sourceA : sourceB)).toBe(true)
    }
    const grantA = ambientGrants(db).find((g) => g.accountId === 'github-a')!
    const grantB = ambientGrants(db).find((g) => g.accountId === 'gmail-b')!
    const chatGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    // 1. Chat watch created BEFORE external watch (mixed case + repo vs release)
    const chatFirstRes = commitChatFastWatches(db, {
      chatGrantGeneration: chatGrant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: 0,
    }, {
      watches: [{
        topicKey: 'repo:OrgA/Alpha-Kit',
        basis: 'fast_unresolved_issue',
        plan: {
          ...planPublicSearch('release', 'OrgA/Alpha-Kit')!,
          kind: 'unanswered_question',
          title: 'Alpha Kit 发布追踪',
          userContextAnchor: '关注 Alpha-Kit 新版本',
        },
        evidenceMessageIds: ['m-chat-1'],
        lastEvidenceAtMs: now + 100,
        episodeKeys: ['ep1'],
      }],
      resolutions: [],
      now: now + 100,
    })
    expect(chatFirstRes.watchesCreated).toBe(1)
    const chatWatch1 = ambientWatches(db, now + 100).find((w) => w.sourceGrantId === CHAT_AMBIENT_GRANT_ID)!

    // Pending external watch created AFTER chat watch -> links in watch_links, hidden on read until approved!
    const extPlan1 = planPublicSearch('repo', 'orga/alpha-kit')!
    expect(commitAmbientPage(db, grantA, {
      cursor: '{"after":1}',
      objects: [{
        id: 'ext-a-1',
        version: 'v1',
        summary: 'Alpha Kit repo',
        question: {
          ...extPlan1,
          kind: 'unanswered_question',
          title: 'External Alpha Kit',
          userContextAnchor: 'Starred repo',
          approvalStatus: 'pending_approval',
        },
      }],
    }, now + 200)).toBe(true)
    const extPendingRow = db.prepare("SELECT id FROM watch_items WHERE source_grant_id = ? AND source_object_id = 'ext-a-1'").get(grantA.id) as { id: string }
    const linksBeforeApprove = db.prepare('SELECT from_watch_id, to_watch_id FROM watch_links').all()
    expect(linksBeforeApprove).toEqual([{ from_watch_id: extPendingRow.id, to_watch_id: chatWatch1.id }])

    // Unapproved external watch MUST NOT leak into readAmbientWatchWithLinks or summarizeLiveWatchLinks
    expect(readAmbientWatchWithLinks(db, chatWatch1.id, now + 200)?.linked).toEqual([])
    expect(summarizeLiveWatchLinks(db, [chatWatch1.id, extPendingRow.id], now + 200).secondaryWatchIds.size).toBe(0)

    // Approve external watch -> now surfaced symmetrically!
    expect(changeWatch(db, extPendingRow.id, now + 250, extPlan1.resolvedPublicQuery)).toBe(true)
    expect(readAmbientWatchWithLinks(db, chatWatch1.id, now + 250)?.linked.map((l) => l.id)).toEqual([extPendingRow.id])
    expect(readAmbientWatchWithLinks(db, extPendingRow.id, now + 250)?.linked.map((l) => l.id)).toEqual([chatWatch1.id])

    // 2. External watch created BEFORE chat watch, AND manual createAmbientWatch also links!
    expect(commitAmbientPage(db, grantB, {
      cursor: '{"after":1}',
      objects: [makeWatchObj('ext-b-1', 'v1', 'repo', 'OrgB/Beta-Core', 'Beta Core Email', 'Tracking Beta-Core')],
    }, now + 300)).toBe(true)
    const extB = ambientWatches(db, now + 300).find((w) => w.sourceGrantId === grantB.id)!
    const manualChat = createAmbientWatch(db, chatGrant, {
      title: 'Beta Core Manual',
      ...planPublicSearch('release', 'orgb/beta-core')!,
    }, now + 350).watch!
    expect(readAmbientWatchWithLinks(db, manualChat.id, now + 350)?.linked.map((l) => l.id)).toEqual([extB.id])

    // 3. Dismissed / forgotten chat watches are NEVER linked by subsequent external watches
    expect(changeWatch(db, chatWatch1.id, now + 400)).toBe(true)
    eraseForgottenWatchRow(db, manualChat.id, now + 400)
    expect(commitAmbientPage(db, getAmbientGrant(db, grantB.id)!, {
      cursor: '{"after":2}',
      objects: [
        makeWatchObj('ext-b-2', 'v1', 'repo', 'orga/alpha-kit', 'Alpha Kit Email 2', 'Should not link dismissed'),
        makeWatchObj('ext-b-3', 'v1', 'repo', 'orgb/beta-core', 'Beta Core Email 2', 'Should not link forgotten'),
      ],
    }, now + 450)).toBe(true)
    const linkTargets = db.prepare('SELECT from_watch_id, to_watch_id FROM watch_links').all() as Array<{ from_watch_id: string; to_watch_id: string }>
    expect(linkTargets.some((l) => l.from_watch_id === chatWatch1.id || l.to_watch_id === chatWatch1.id)).toBe(false)
    expect(linkTargets.some((l) => l.from_watch_id === manualChat.id || l.to_watch_id === manualChat.id)).toBe(false)
  })
})
