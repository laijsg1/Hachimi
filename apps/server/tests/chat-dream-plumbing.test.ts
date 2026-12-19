import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ambientResponseSchema } from '@hachimi/protocol'
import {
  ambientGrants,
  changeAmbientGrant,
  ensureChatAmbientGrant,
  getAmbientGrant,
  isChatAmbientGrant,
  readChatRadarDecisionRevision,
  reconcileAmbientSources,
} from '../src/db/ambient.ts'
import type { AmbientSource } from '../src/db/ambient.ts'
import {
  ambientClusters,
  ambientCrossSourcePublicQueries,
  ambientNoticeGrant,
  ambientWatches,
  changeWatch,
  claimAmbientWatch,
  commitAmbientCheck,
  commitAmbientPage,
  createAmbientWatch,
  hasDueWatch,
  readAmbientWatchWithLinks,
  watchInterval,
} from '../src/db/ambient-watch.ts'
import {
  activeChatInferredCount,
  chatInferredWatchLimit,
  chatRadarSlotLimit,
  eraseForgottenWatchRow,
  normalizeChatSuppressionFingerprint,
} from '../src/db/ambient-watch-chat.ts'
import { maxSettledOrder, settleContextEntry } from '../src/db/context-archive.ts'
import { recallContext, recallSource } from '../src/db/context-recall.ts'
import { commitChatFastWatches } from '../src/db/chat-dream-radar.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import {
  seedEvaluationChatHistoryInDb,
  seedEvaluationChatWatchesInDb,
  readEvaluationChatDreamStateFromDb,
} from '../src/db/eval-readback-chat-dream.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { memoryRevision } from '../src/db/memory-items.ts'
import { applyMemoryEdits } from '../src/db/memory-write.ts'
import {
  CHAT_AMBIENT_GRANT_ID,
  CHAT_AMBIENT_LABEL,
  CHAT_AMBIENT_SCOPE,
  CHAT_AMBIENT_SCOPE_HINT,
  chatDreamRadarSchema,
  chatDreamRadarSchemaAvailable,
  chatDreamRadarVersion,
} from '../src/db/migration-chat-dream-radar.ts'
import {
  chatFastRadarSchema,
  chatFastRadarSchemaAvailable,
  chatFastRadarVersion,
} from '../src/db/migration-chat-fast-radar.ts'
import {
  chatDreamIdentitySchema,
  chatDreamIdentitySchemaAvailable,
  chatDreamIdentityVersion,
} from '../src/db/migration-chat-dream-identity.ts'
import {
  memoryObservationsSchema,
  memoryObservationsSchemaAvailable,
  memoryObservationsVersion,
} from '../src/db/migration-memory-observations.ts'
import {
  patrolLifecycleSchemaAvailable,
  patrolLifecycleVersion,
} from '../src/db/migration-patrol-lifecycle.ts'
import {
  memoryTiersSchemaAvailable,
  memoryTiersVersion,
} from '../src/db/migration-memory-tiers.ts'
import {
  createSuppressedTombstoneTopicKey,
  formatTopicHashSuppression,
  hashChatTopicKey,
  mergePrecomputedTopicHashes,
  mergeTopicHashesFromRawKeys,
  normalizeChatTopicKey,
  parseMergedTopicHashes,
} from '../src/db/chat-dream-topic-hash.ts'
import {
  createAttemptTelemetryBuffer,
  isEffectiveRedactedGuardText,
  MemoryGuardVerificationUnavailable,
  mergeAttemptTelemetryBuffer,
  recordMemoriesReinforced,
  recordObservationsCorroborated,
  recordObservationsPromoted,
  recordObservationsProposed,
  recordRadarReconciledOps,
} from '../src/memory-pipeline-telemetry.ts'
import { latestVersion, migrate } from '../src/db/migrations.ts'
import { readAmbientRadar } from '../src/db/primary-read.ts'
import {
  recordRouterTopLevelAmbientExposures,
  routerAmbientRevision,
  routerRadarPermissions,
} from '../src/db/router-ambient.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { automationRoute } from '../src/http/automation.ts'
import { createAmbientScheduler, effectiveLiveInterval } from '../src/proactive/ambient-scheduler.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { bindAmbientComposio } from '../src/services/ambient-composio.ts'
import { IngestWorker } from '../src/services/ambient-ingest.ts'
import { PatrolWorker } from '../src/services/ambient-patrol.ts'
import { planPublicSearch } from '../src/services/ambient-query.ts'
import { ambientAdapter } from '../src/services/ambient-sources.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { gatewayAmbient } from '../src/services/gateway-ambient.ts'
import { primaryAmbientContext } from '../src/services/primary-context.ts'
import { buildRouterEnvironmentProjection, hasRevokedAmbientExposure, routerPrivacy, routerPrivacyReduced } from '../src/services/router-projection.ts'
import { ambientOnboarding } from '../src/services/ambient-onboarding.ts'
import { syncConnectorTools } from '../src/services/connector-tools.ts'
import { createWorkbenchTools } from '../src/services/workbench-tools.ts'

const now = Date.parse('2026-12-16T12:00:00Z')
const dayMs = 86_400_000

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()?.()
  }
})

function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function createReadyVault(dir: string) {
  const keysPath = join(dir, 'keys.json')
  writeFileSync(keysPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
  return createVaultStore(dir, keysPath)
}

const gmailSource: AmbientSource = {
  connectorKind: 'composio',
  accountId: 'gmail-1',
  connectedAccountId: 'conn-gmail-1',
  label: 'Gmail',
  scope: 'gmail_inbox_sent_v3',
  scopeHint: 'Gmail 收件箱和已发送邮件，排除垃圾邮件和已删除邮件。',
  tools: { GMAIL_FETCH_EMAILS: 'v1:hash' },
}

const githubSource: AmbientSource = {
  connectorKind: 'composio',
  accountId: 'github-1',
  connectedAccountId: 'conn-github-1',
  label: 'GitHub',
  scope: 'github_account_v3',
  scopeHint: 'GitHub 账号可见的星标、仓库与 Issue。',
  tools: { GITHUB_ACTIVITY_LIST_REPO_S_STARRED_BY_AUTHENTICATED_USER: 'v1:hash' },
}

function seedChatWatch(
  db: ReturnType<typeof openDatabase>,
  opts: {
    title: string
    entityKind?: 'topic' | 'paper' | 'repo' | 'release' | 'discussion' | 'news'
    entityId?: string
    publicSearchQuery?: string
    origin?: 'explicit' | 'chat_fast' | 'chat_dream'
    status?: 'watching' | 'notified' | 'resolved' | 'dismissed'
    createdAtMs?: number
    lastEvidenceAtMs?: number
    expiresAtMs?: number
    nextCheckAtMs?: number
    guardCheckedForgetRevision?: number
  },
) {
  const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!
  const id = randomUUID()
  const plan = planPublicSearch(opts.entityKind ?? 'topic', opts.publicSearchQuery ?? opts.entityId ?? opts.title)!
  const created = opts.createdAtMs ?? now
  const lastEvidence = opts.lastEvidenceAtMs ?? created
  const expires = opts.expiresAtMs ?? created + 30 * dayMs
  const nextCheck = opts.nextCheckAtMs ?? created
  const sourceObjectId = (opts.origin === 'explicit' ? 'workbench:' : 'chat:') + id
  const guardRev = opts.guardCheckedForgetRevision ?? 0
  db.prepare(`
    INSERT INTO watch_items (
      id, source_grant_id, source_object_id, source_object_version, grant_generation, kind, title,
      user_context_anchor, entity_kind, entity_id, query_template, resolved_public_query, public_search_query,
      approval_status, check_interval_ms, next_check_at_ms, status, expires_at_ms, created_at_ms, updated_at_ms,
      last_evidence_at_ms, origin, guard_checked_forget_revision
    ) VALUES (?, ?, ?, '1', ?, 'pain_point_watch', ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, grant.id, sourceObjectId, grant.grantGeneration, opts.title, JSON.stringify(opts.title),
    plan.entityKind, opts.entityId ?? plan.entityId, plan.queryTemplate, plan.resolvedPublicQuery, plan.publicSearchQuery ?? null,
    watchInterval, nextCheck, opts.status ?? 'watching', expires, created, created, lastEvidence,
    opts.origin ?? 'chat_dream', guardRev,
  )
  db.prepare('INSERT INTO watch_sources VALUES (?, ?, ?, ?, ?, ?)').run(grant.id, sourceObjectId, id, '1', grant.grantGeneration, created)
  return id
}

describe('Chat Dream & Radar Stage C Wave 1 Plumbing', () => {
  it('migrates populated v42 DB to v43 cleanly with FK integrity, chat grant, watermarks, triggers, and eval helpers', () => {
    const dir = tempDir('hch-v43-mig-')
    const dbPath = join(dir, 'hachimi.sqlite')
    let sessionId: string
    let manualWatchId: string
    let connectorWatchId: string
    let noticeMsgId: string
    {
      using v42 = openDatabase(dbPath, 42)
      expect(v42.prepare('PRAGMA user_version').get()).toEqual({ user_version: 42 })
      expect(chatDreamRadarSchemaAvailable(v42)).toBe(false)
      sessionId = initializePrimary(v42, now - 60 * dayMs)

      // Seed old (>30d) and recent (<30d) messages + watermark
      for (const [idx, ts] of [[1, now - 45 * dayMs], [2, now - 35 * dayMs], [3, now - 10 * dayMs], [4, now - 2 * dayMs]] as const) {
        v42.prepare('INSERT INTO messages (id, session_id, seq, role, text, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)')
          .run(`m-${idx}`, sessionId, idx, 'user', `message ${idx}`, ts)
      }
      v42.prepare(`
        INSERT INTO memory_review_watermarks (session_id, reviewed_through_seq, dreamed_through_seq, last_reviewed_at_ms, last_dreamed_at_ms)
        VALUES (?, 3, 2, ?, ?)
      `).run(sessionId, now - 5 * dayMs, now - 5 * dayMs)

      // Seed forget event revision = 3
      applyMemoryEdits(v42, [{ op: 'add', bucket: 'user', category: 'preference', content: 'Prefer dark mode' }], {
        snapshotRevision: memoryRevision(v42), author: { kind: 'router' }, now: now - 50 * dayMs, redact: (t) => t,
      })
      const itemId = String(v42.prepare("SELECT id FROM memory_items WHERE status = 'active' LIMIT 1").get()?.id)
      forgetMemoryItem(v42, itemId, now - 40 * dayMs)
      expect(memoryRevision(v42)).toBe(3)

      // Seed v42 grant + explicit & connector watches + notice
      reconcileAmbientSources(v42, [gmailSource], now - 20 * dayMs)
      const g = ambientGrants(v42)[0]!
      changeAmbientGrant(v42, g.id, { action: 'approve', grantGeneration: g.grantGeneration }, now - 20 * dayMs)
      const liveG = getAmbientGrant(v42, g.id)!
      const plan = planPublicSearch('topic', 'quic draft')!
      manualWatchId = createAmbientWatch(v42, liveG, { title: 'Manual Watch', ...plan }, now - 15 * dayMs).watch!.id
      commitAmbientPage(v42, liveG, {
        cursor: '{"after":1}',
        objects: [{
          id: 'obj-1', version: 'v1', summary: 'Connector summary',
          question: { ...plan, kind: 'unanswered_question', title: 'Connector Watch', userContextAnchor: 'Anchor', approvalStatus: 'approved' },
        }],
      }, now - 14 * dayMs)
      connectorWatchId = ambientWatches(v42, now).find((w) => w.id !== manualWatchId)!.id
      noticeMsgId = 'legacy-notice-msg'
      v42.prepare('INSERT INTO messages (id, session_id, seq, role, text, created_at_ms) VALUES (?, ?, 5, ?, ?, ?)')
        .run(noticeMsgId, sessionId, 'assistant', 'Legacy patrol notice', now - 5 * dayMs)
      v42.prepare('INSERT INTO ambient_notices VALUES (?, ?, ?, ?)').run(noticeMsgId, connectorWatchId, liveG.grantGeneration, 'fp-legacy')
    }

    using db = openDatabase(dbPath)
    expect(latestVersion).toBeGreaterThanOrEqual(memoryTiersVersion)
    expect(chatDreamRadarVersion).toBe(44)
    expect(chatFastRadarVersion).toBe(45)
    expect(chatDreamIdentityVersion).toBe(46)
    expect(memoryObservationsVersion).toBe(47)
    expect(patrolLifecycleVersion).toBe(48)
    expect(memoryTiersVersion).toBe(49)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })
    expect(chatDreamRadarSchemaAvailable(db)).toBe(true)
    expect(chatFastRadarSchemaAvailable(db)).toBe(true)
    expect(chatDreamIdentitySchemaAvailable(db)).toBe(true)
    expect(memoryObservationsSchemaAvailable(db)).toBe(true)
    expect(patrolLifecycleSchemaAvailable(db)).toBe(true)
    expect(memoryTiersSchemaAvailable(db)).toBe(true)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

    const chatGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!
    expect(chatGrant).toMatchObject({
      id: CHAT_AMBIENT_GRANT_ID,
      connectorKind: 'chat',
      accountId: 'chat',
      connectedAccountId: 'chat',
      label: CHAT_AMBIENT_LABEL,
      scope: CHAT_AMBIENT_SCOPE,
      scopeHint: CHAT_AMBIENT_SCOPE_HINT,
      grantGeneration: 1,
      intervalMs: 900_000,
      enabled: true,
      lastStatus: 'ready',
    })

    // Existing watch backfill
    const manualRow = db.prepare('SELECT origin, guard_checked_forget_revision, forgotten_at_ms FROM watch_items WHERE id = ?').get(manualWatchId)
    expect(manualRow).toEqual({ origin: 'explicit', guard_checked_forget_revision: 3, forgotten_at_ms: null })
    const connRow = db.prepare('SELECT origin, guard_checked_forget_revision, forgotten_at_ms FROM watch_items WHERE id = ?').get(connectorWatchId)
    expect(connRow).toEqual({ origin: 'connector', guard_checked_forget_revision: 3, forgotten_at_ms: null })

    // Watermark 30-day window initialization: seq 1 & 2 are < (max - 30d), seq 3 is within 30d -> radar_dreamed_through_seq = 2
    const wm = db.prepare('SELECT radar_dreamed_through_seq, last_radar_dreamed_at_ms FROM memory_review_watermarks WHERE session_id = ?').get(sessionId)
    expect(wm).toEqual({ radar_dreamed_through_seq: 2, last_radar_dreamed_at_ms: 0 })

    // STRICT tables exist
    expect(db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'chat_interest_candidates'").get()).toEqual({ strict: 1 })
    expect(db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'chat_radar_suppressions'").get()).toEqual({ strict: 1 })

    // Idempotent re-run preserves rows and triggers still fire after table rebuild
    const revBefore = routerAmbientRevision(db)
    chatDreamRadarSchema(db)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    const chatWatchId = seedChatWatch(db, { title: 'Trigger Test Watch', publicSearchQuery: 'rust async' })
    expect(routerAmbientRevision(db)).toBeGreaterThan(revBefore)

    // Relaxed CHECK constraint allows forgotten public_search watch to null public_search_query
    expect(eraseForgottenWatchRow(db, chatWatchId, now)).toBe(true)
    const erased = db.prepare('SELECT public_search_query, forgotten_at_ms, status, title FROM watch_items WHERE id = ?').get(chatWatchId)
    expect(erased).toEqual({ public_search_query: null, forgotten_at_ms: now, status: 'dismissed', title: '' })

    // Eval helpers work cleanly with v43
    const evalSeed = seedEvaluationChatHistoryInDb(db, {
      nowMs: now,
      sessions: [{ sessionKey: 'main', isPrimary: true, turns: [{ messageRef: 'u1', recordedAt: new Date(now).toISOString(), user: 'Track Tokio releases' }] }],
    })
    expect(evalSeed.userMessageIdsByRef.u1).toBeTruthy()
    const watchSeed = seedEvaluationChatWatchesInDb(db, [{
      title: 'tokio-rs/tokio', entityKind: 'repo', entityId: 'tokio-rs/tokio', publicSearchQuery: 'tokio-rs/tokio', origin: 'chat_dream',
    }], now)
    expect(watchSeed.degraded).toBe(false)
    expect(watchSeed.seededIds).toHaveLength(1)
    const evalState = readEvaluationChatDreamStateFromDb(db, now)
    expect(evalState.chatGrantPresent).toBe(true)
    expect(evalState.watches.some((w) => w.id === watchSeed.seededIds[0] && w.origin === 'chat_dream')).toBe(true)
  })

  it('keeps chat grant stable on reconcile, handles pause/enable watermark fast-forward, legacy /api/ambient filter, allowPublic URLs, and pushLive', async () => {
    const dir = tempDir('hch-chat-grant-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now)

    // reconcileAmbientSources preserves chat grant even with empty sources list
    expect(reconcileAmbientSources(db, [], now)).toBe(false)
    const chatGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!
    expect(isChatAmbientGrant(chatGrant)).toBe(true)
    expect(chatGrant.lastStatus).toBe('ready')

    // Rejects invalid actions on chat grant
    for (const action of ['approve', 'approve_with_backfill', 'approve_restricted', 'upgrade', 'backfill', 'revoke', 'restrict'] as const) {
      expect(changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action, grantGeneration: chatGrant.grantGeneration }, now)).toBe(false)
    }

    // Seed messages & watermark before pause
    db.prepare('INSERT INTO messages (id, session_id, seq, role, text, created_at_ms) VALUES (?, ?, 1, ?, ?, ?)').run('m1', sessionId, 'user', 'one', now)
    db.prepare('INSERT INTO messages (id, session_id, seq, role, text, created_at_ms) VALUES (?, ?, 2, ?, ?, ?)').run('m2', sessionId, 'user', 'two', now + 1000)
    db.prepare('INSERT INTO memory_review_watermarks (session_id, reviewed_through_seq, dreamed_through_seq, radar_dreamed_through_seq) VALUES (?, 1, 1, 1)')
      .run(sessionId)

    const rev0 = readChatRadarDecisionRevision(db)
    expect(changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action: 'pause', grantGeneration: 1 }, now + 2000)).toBe(true)
    expect(readChatRadarDecisionRevision(db)).toBe(rev0 + 1)
    expect(getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)).toMatchObject({ enabled: false, lastStatus: 'paused', grantGeneration: 2 })

    // Messages reviewed during pause advance reviewed_through_seq to 2
    db.prepare('UPDATE memory_review_watermarks SET reviewed_through_seq = 2 WHERE session_id = ?').run(sessionId)
    expect(changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action: 'enable', grantGeneration: 2 }, now + 3000)).toBe(true)
    expect(readChatRadarDecisionRevision(db)).toBe(rev0 + 2)
    expect(db.prepare('SELECT radar_dreamed_through_seq FROM memory_review_watermarks WHERE session_id = ?').get(sessionId))
      .toEqual({ radar_dreamed_through_seq: 2 })

    // Gateway ambient: onboarding + allowPublic + pushLive + HTTP v1/v2 compat
    const composioBind = bindAmbientComposio({
      id: randomUUID(),
      toolkit: 'gmail',
      label: 'Gmail',
      connectedAccountId: randomUUID(),
      tools: syncConnectorTools([{ name: 'GMAIL_FETCH_EMAILS', version: '20251103_00', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } }], [], (v) => v),
    }, async () => ({ ok: true, data: {} }))!
    const canary = 'sk-proj-' + randomBytes(12).toString('hex')
    const ambient = gatewayAmbient({
      db,
      events: createGatewayEvents(),
      outbound: vi.fn(async () => ({ status: 200, headers: {}, body: Buffer.from('{}') })),
      vault,
      sessionId,
      composio: { ambientAccounts: () => [composioBind], observeAmbient() {} },
      signal: new AbortController().signal,
      wake() {},
      quota: async () => undefined,
      credentials: [canary],
      options: { now: () => now + 4000, activeHours: { startMinute: 0, endMinute: 0, timeZone: 'UTC' } },
    })
    cleanups.push(ambient.close)

    // Create explicit watch on chat grant
    const created = ambient.createWatch(CHAT_AMBIENT_GRANT_ID, 'Rust news from https://news.google.com/rss/search?q=Rust+compiler', {
      entityKind: 'news',
      query: 'Rust compiler',
    })
    expect(created.origin).toBe('explicit')
    expect(readChatRadarDecisionRevision(db)).toBe(rev0 + 3)

    // allowPublic still blocks secrets, sensitive query params, fragments, and private hosts
    for (const bad of [
      'https://example.com/?token=secret',
      'https://example.com/?q=' + canary,
      'https://example.com/#frag',
      'https://host.internal/?q=test',
      '[链接已隐藏]',
    ]) {
      expect(() => ambient.createWatch(CHAT_AMBIENT_GRANT_ID, 'Bad ' + bad, { entityKind: 'topic', query: 'rust' }))
        .toThrow('关注标题不能包含私有内容')
    }

    // Legacy vs v2 HTTP compatibility
    const srv = createServer((req, res) => {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
      void automationRoute(req, res, parsed.pathname, { ambient } as never)
    })
    srv.listen(0, '127.0.0.1')
    await once(srv, 'listening')
    cleanups.push(async () => {
      const closed = once(srv, 'close')
      srv.close()
      srv.closeAllConnections()
      await closed
    })
    const port = (srv.address() as { port: number }).port

    const v1Resp = await (await fetch(`http://127.0.0.1:${port}/api/ambient`)).json() as {
      grants: Array<{ connectorKind: string }>; watches: Array<{ id: string }>
    }
    expect(v1Resp.grants.some((g) => g.connectorKind === 'chat')).toBe(false)
    expect(v1Resp.watches).toEqual([])

    const v2Zh = ambientResponseSchema.parse(await (await fetch(`http://127.0.0.1:${port}/api/ambient?v=2`, {
      headers: { 'accept-language': 'zh-CN' },
    })).json())
    const chatGrantZh = v2Zh.grants.find((g) => g.connectorKind === 'chat')!
    expect(chatGrantZh).toMatchObject({ label: CHAT_AMBIENT_LABEL, scopeHint: CHAT_AMBIENT_SCOPE_HINT })
    expect(v2Zh.watches.map((w) => w.id)).toEqual([created.id])

    const v2En = ambientResponseSchema.parse(await (await fetch(`http://127.0.0.1:${port}/api/ambient`, {
      headers: { 'x-hachimi-ambient-version': '2', 'accept-language': 'en-US' },
    })).json())
    expect(v2En.grants.find((g) => g.connectorKind === 'chat')).toMatchObject({
      label: 'Conversations',
      scopeHint: 'Extracts trackable public focus topics during background review of multi-turn conversations.',
    })

    // pushLive returns true for chat patrol notice
    const claim = claimAmbientWatch(db, now + 4000, 1)!
    commitAmbientCheck(db, claim, now + 4000, sessionId, { snapshot: { version: '1', text: 'base' }, fingerprint: 'fp1' })
    const claim2 = claimAmbientWatch(db, now + 4000 + watchInterval, 1)!
    const noticeMsg = commitAmbientCheck(db, claim2, now + 4000 + watchInterval, sessionId, {
      snapshot: { version: '2', text: 'updated' }, fingerprint: 'fp2', text: '关注雷达 · Rust compiler updated',
    })!.message!
    expect(ambient.pushLive(noticeMsg.id)).toBe(true)

    // Dismissing chat watch records suppression & bumps decision revision
    const revBeforeDismiss = readChatRadarDecisionRevision(db)
    ambient.watch(created.id)
    expect(readChatRadarDecisionRevision(db)).toBe(revBeforeDismiss + 1)
    const suppressions = db.prepare('SELECT kind, fingerprint, title_hint FROM chat_radar_suppressions').all()
    expect(suppressions).toEqual([{
      kind: 'dismiss',
      fingerprint: normalizeChatSuppressionFingerprint('Rust compiler'),
      title_hint: 'Rust news from https://news.google.com/rss/search?q=Rust+compiler',
    }])
    expect(ambient.pushLive(noticeMsg.id)).toBe(false)

    // Pause & enable via onboarding.grant works for chat grant
    const liveChat = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!
    ambient.grant(CHAT_AMBIENT_GRANT_ID, { action: 'pause', grantGeneration: liveChat.grantGeneration })
    expect(getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)?.enabled).toBe(false)
    ambient.grant(CHAT_AMBIENT_GRANT_ID, { action: 'enable', grantGeneration: liveChat.grantGeneration + 1 })
    expect(getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)?.enabled).toBe(true)

    // Re-create via ensureChatAmbientGrant if deleted
    db.exec('PRAGMA foreign_keys = OFF')
    db.prepare('DELETE FROM ambient_source_grants WHERE id = ?').run(CHAT_AMBIENT_GRANT_ID)
    db.exec('PRAGMA foreign_keys = ON')
    expect(ensureChatAmbientGrant(db, now)?.id).toBe(CHAT_AMBIENT_GRANT_ID)
  })

  it('uses 15-min polling for priority sources, skips chat in live/backfill while patrolling chat watches, and preserves Mesa RADV ray-query shader in IngestWorker', async () => {
    expect(ambientAdapter('gmail')?.liveIntervalMs).toBe(900_000)
    expect(ambientAdapter('slack')?.liveIntervalMs).toBe(900_000)
    expect(ambientAdapter('outlook')?.liveIntervalMs).toBe(900_000)

    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now)
    reconcileAmbientSources(db, [gmailSource, githubSource], now)
    for (const g of ambientGrants(db).filter((entry) => entry.connectorKind !== 'chat')) {
      changeAmbientGrant(db, g.id, { action: 'approve', grantGeneration: g.grantGeneration }, now)
    }
    const gmGrant = ambientGrants(db).find((g) => g.accountId === 'gmail-1')!
    const ghGrant = ambientGrants(db).find((g) => g.accountId === 'github-1')!
    expect(effectiveLiveInterval(gmGrant, 1, true)).toBe(900_000)
    expect(effectiveLiveInterval(gmGrant, 4, true)).toBe(1_800_000) // priority caps at 2x
    expect(effectiveLiveInterval(ghGrant, 4, true)).toBe(3_600_000) // non-priority uses 4x

    // Scheduler skips chat grant for live & backfill while still patrolling due chat watch
    const chatWatchId = seedChatWatch(db, { title: 'Mesa RADV ray-query shader', publicSearchQuery: 'Mesa RADV ray-query shader' })
    const liveReadCalls: string[] = []
    const patrolRequests: string[] = []
    // Mark gmail & github already synced recently so only chat could run if it weren't skipped
    db.prepare("UPDATE ambient_source_grants SET last_sync_at_ms = ?, next_live_at_ms = ? WHERE connector_kind <> 'chat'")
      .run(now, now + 900_000)
    const sched = createAmbientScheduler({
      db,
      sessionId,
      now: () => now,
      activeHours: { startMinute: 0, endMinute: 0, timeZone: 'UTC' },
      live: () => true,
      changed() {},
      quota: async () => ({ groups: [{ name: 'G', buckets: [{ id: '5h', name: '5h', window: '5h', remainingFraction: 0.9 }] }], fetchedAtMs: now }),
      signal: new AbortController().signal,
      publish() {},
      allowPublic: () => true,
      compare: async () => ({ snapshot: { version: '1', text: 'Mesa RADV progress' }, fingerprint: 'fp-mesa' }),
      audit() {},
      ingest: new IngestWorker(async (grant) => {
        liveReadCalls.push(grant.id)
        return { rows: [], timestamp: Number }
      }, { channel: { infer: async () => '{"keep":[]}' }, memory: () => [], scrub: (use) => use((t) => t) }),
      patrol: new PatrolWorker(async (req) => {
        patrolRequests.push(req.publicSearchQuery ?? req.entityId)
        return { version: '1', text: 'Mesa RADV ray-query shader patch merged' }
      }),
    })
    await sched.tick()
    expect(liveReadCalls).toEqual([])
    expect(patrolRequests).toEqual(['Mesa RADV ray-query shader'])
    expect(db.prepare('SELECT last_fingerprint FROM watch_items WHERE id = ?').get(chatWatchId)).toEqual({ last_fingerprint: 'fp-mesa' })

    // IngestWorker no longer drops "Mesa RADV ray-query shader" via copiesPrivateText, while still blocking Vault secrets
    const canarySecret = 'sk-proj-' + randomBytes(12).toString('hex')
    const worker = new IngestWorker(async () => ({
      rows: [{
        id: 'mail-mesa',
        subject: 'Graphics driver regression',
        snippet: 'Notes on Mesa RADV ray-query shader bug in upstream driver.',
        updatedAt: new Date(now).toISOString(),
      }],
      timestamp: Date.parse,
      detail: async (r) => r.snippet,
    }), {
      channel: {
        infer: async (_tier, prompt) => prompt.startsWith('AMBIENT_TRIAGE')
          ? '{"keep":[0]}'
          : JSON.stringify({
            watches: [
              {
                slot: 0, kind: 'pain_point_watch', confidence: 'high', entityKind: 'topic',
                title: 'Mesa RADV ray-query shader', userContextAnchor: 'Driver bug tracking',
                publicSearchQuery: 'Mesa RADV ray-query shader',
              },
              {
                slot: 0, kind: 'pain_point_watch', confidence: 'high', entityKind: 'topic',
                title: 'Leaked secret', userContextAnchor: 'Should be blocked',
                publicSearchQuery: 'debug ' + canarySecret,
              },
            ],
          }),
      },
      memory: () => [],
      scrub: (use) => use((t) => t.replaceAll(canarySecret, '[已隐藏]')),
    })
    const page = await worker.window(gmGrant, { after: now - 1000, until: now + 1000 }, now, new AbortController().signal, () => {})
    expect(page.objects.map((o) => o.question?.publicSearchQuery)).toEqual(['Mesa RADV ray-query shader'])
  })

  it('enforces Fail-Closed forget revision, physical erasure, recallContext suppression, cross-source dedup, capacity priority, Worker excludeChat, and Prompt Cache exemption', () => {
    const dir = tempDir('hch-cache-forget-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now)
    reconcileAmbientSources(db, [githubSource], now)
    const ghInvite = ambientGrants(db).find((g) => g.accountId === 'github-1')!
    changeAmbientGrant(db, ghInvite.id, { action: 'approve', grantGeneration: ghInvite.grantGeneration }, now)
    const ghGrant = getAmbientGrant(db, ghInvite.id)!

    // Seed a github watch + linked chat watch for cross-source dedup
    commitAmbientPage(db, ghGrant, {
      cursor: '{}',
      objects: [{
        id: 'gh-obj',
        version: 'v1',
        summary: 'Upstream compiler repo',
        question: {
          ...planPublicSearch('repo', 'org/compiler-kit')!,
          kind: 'unanswered_question',
          title: 'Compiler Kit (GitHub)',
          userContextAnchor: 'Starred repo',
          approvalStatus: 'approved',
        },
      }],
    }, now)
    const ghWatchId = ambientWatches(db, now).find((w) => w.sourceGrantId === ghGrant.id)!.id
    const chatWatchId = seedChatWatch(db, {
      title: 'Compiler Kit (Chat)',
      entityKind: 'repo',
      entityId: 'org/compiler-kit',
      publicSearchQuery: 'org/compiler-kit',
      origin: 'chat_dream',
      createdAtMs: now + 10,
    })
    db.prepare(`
      INSERT INTO watch_links (from_watch_id, to_watch_id, from_grant_id, from_grant_generation, to_grant_id, to_grant_generation, reason, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, 'same_entity', ?)
    `).run(chatWatchId, ghWatchId, CHAT_AMBIENT_GRANT_ID, 1, ghGrant.id, ghGrant.grantGeneration, now + 10)

    // Cross-source patrol notice dedup in commitAmbientCheck
    const claimGh1 = claimAmbientWatch(db, now + 20, 1)!
    commitAmbientCheck(db, claimGh1, now + 20, sessionId, { snapshot: { version: 'v1', text: 'base' }, fingerprint: 'fp-base' })
    const claimChat1 = claimAmbientWatch(db, now + 20, 1)!
    expect(claimChat1.watch.id).toBe(chatWatchId)
    commitAmbientCheck(db, claimChat1, now + 20, sessionId, { snapshot: { version: 'v1', text: 'base' }, fingerprint: 'fp-base' })

    // First linked watch emits notice (ensure ghWatchId is due slightly earlier so ordering is deterministic)
    db.prepare('UPDATE watch_items SET next_check_at_ms = ? WHERE id = ?').run(now + 25 + watchInterval, chatWatchId)
    const claimGh2 = claimAmbientWatch(db, now + 20 + watchInterval, 1)!
    expect(claimGh2.watch.id).toBe(ghWatchId)
    const emitted = commitAmbientCheck(db, claimGh2, now + 20 + watchInterval, sessionId, {
      snapshot: { version: 'v2', text: 'v2.0.0 released' },
      fingerprint: 'fp-v2',
      text: '关注雷达 · Compiler Kit v2.0.0 released',
    })
    expect(emitted?.message?.id).toBeTruthy()
    expect(db.prepare('SELECT count(*) AS n FROM ambient_notices').get()?.n).toBe(1)

    // Second linked watch sees same fingerprint -> suppresses duplicate message/outbox while updating snapshot/fingerprint!
    const claimChat2 = claimAmbientWatch(db, now + 25 + watchInterval, 1)!
    expect(claimChat2.watch.id).toBe(chatWatchId)
    const deduped = commitAmbientCheck(db, claimChat2, now + 25 + watchInterval, sessionId, {
      snapshot: { version: 'v2', text: 'v2.0.0 released' },
      fingerprint: 'fp-v2',
      text: '关注雷达 · Duplicate notice',
    })
    expect(deduped).toEqual({})
    expect(db.prepare('SELECT count(*) AS n FROM ambient_notices').get()?.n).toBe(1)
    expect(db.prepare('SELECT last_fingerprint, last_checked_at_ms FROM watch_items WHERE id = ?').get(chatWatchId))
      .toEqual({ last_fingerprint: 'fp-v2', last_checked_at_ms: now + 25 + watchInterval })

    // Within 12h with different fingerprint for same canonical entity -> allowed to emit genuinely new update
    db.prepare('UPDATE watch_items SET next_check_at_ms = ? WHERE id = ?').run(now + 20 + 5 * watchInterval, ghWatchId)
    const claimChat3 = claimAmbientWatch(db, now + 25 + 2 * watchInterval, 1)!
    expect(claimChat3.watch.id).toBe(chatWatchId)
    const distinct12h = commitAmbientCheck(db, claimChat3, now + 25 + 2 * watchInterval, sessionId, {
      snapshot: { version: 'v2.1', text: 'v2.0.0 notes' },
      fingerprint: 'fp-v2-different',
      text: '关注雷达 · Compiler Kit v2.1 update',
    })
    expect(distinct12h?.message?.id).toBeTruthy()
    expect(db.prepare('SELECT count(*) AS n FROM ambient_notices').get()?.n).toBe(2)

    // Worker excludeChat vs Router context
    const routerCtx = primaryAmbientContext(db, vault, [], () => now + 3 * watchInterval)
    const workerCtx = primaryAmbientContext(db, vault, [], () => now + 3 * watchInterval, { excludeChat: true })
    const routerText = routerCtx(sessionId).map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    const workerText = workerCtx(sessionId).map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    expect(routerText).toContain('对话记录／Compiler Kit (Chat)')
    expect(workerText).not.toContain('Compiler Kit (Chat)')
    expect(workerText).toContain('GitHub／Compiler Kit (GitHub)')

    // Prompt Cache Exemption: non-privacy resolve/dismiss/expiry keeps permission in routerRadarPermissions -> routerPrivacyReduced = false
    const exposedChatWatchId = seedChatWatch(db, {
      title: 'Exposed Chat Watch',
      entityKind: 'topic',
      entityId: 'zig build system',
      publicSearchQuery: 'zig build system',
      origin: 'chat_dream',
      createdAtMs: now + 30,
    })
    const envBefore = buildRouterEnvironmentProjection(db, sessionId, 0, memoryRevision(db), now + 3 * watchInterval, vault)
    expect(envBefore.ambientExposures.some((e) => e.watchId === exposedChatWatchId)).toBe(true)
    transaction(db, () => {
      db.prepare('INSERT INTO messages (id, session_id, seq, role, text, created_at_ms) VALUES (?, ?, 50, ?, ?, ?)')
        .run('u-router-1', sessionId, 'user', 'hi', now)
      db.prepare(`
        INSERT INTO turns (id, session_id, user_message_id, execution_status, run_epoch, started_at_ms)
        VALUES ('t-router-1', ?, 'u-router-1', 'running', 'epoch-1', ?)
      `).run(sessionId, now)
      db.prepare(`
        INSERT INTO router_sessions (primary_session_id, last_consumed_seq, settled_order, memory_revision, ambient_revision, projection_json)
        VALUES (?, 1, 0, ?, ?, ?)
      `).run(sessionId, memoryRevision(db), envBefore.ambientRevision, JSON.stringify(envBefore.projection))
      db.prepare(`
        INSERT INTO session_bindings (home_scope, router_id, account_id, credential_fingerprint, storage_backend, cwd,
          tool_profile, mcp_signature, environment_digest, status, version, owner_turn_id, owner_generation, owner_epoch)
        VALUES ('scope-1', ?, 'acct', 'cred', 'local', '/tmp', 'router', 'mcp', 'dig', 'busy', 1, 't-router-1', 1, 'epoch-1')
      `).run(sessionId)
    })
    expect(recordRouterTopLevelAmbientExposures(db, 'scope-1', envBefore.ambientExposures, [], now)).toBe(true)
    db.prepare(`
      UPDATE session_bindings
      SET status = 'ready', agy_session_id = 'agy-1', negotiated_model = 'gemini',
          owner_turn_id = NULL, owner_generation = NULL, owner_epoch = NULL
      WHERE home_scope = 'scope-1'
    `).run()

    // Non-privacy resolve of exposedChatWatchId -> leaves readAmbientRadar, stays in routerRadarPermissions!
    db.prepare("UPDATE watch_items SET status = 'resolved' WHERE id = ?").run(exposedChatWatchId)
    expect(readAmbientRadar(db, now + 3 * watchInterval).some((r) => r.id === exposedChatWatchId)).toBe(false)
    const privacyAfterResolve = routerPrivacy(db, vault, now + 3 * watchInterval)
    expect(privacyAfterResolve.permissions.some((p) => p.watch === exposedChatWatchId)).toBe(true)
    expect(routerPrivacyReduced(db, 'scope-1', memoryRevision(db), envBefore.projection, privacyAfterResolve)).toBe(false)
    expect(hasRevokedAmbientExposure(db, 'scope-1', privacyAfterResolve)).toBe(false)

    // Privacy forget (forgetMemoryItem bumps latestForgetRevision) -> Fail-Closed hides chat watches even if already resolved/removed from top radar!
    applyMemoryEdits(db, [{ op: 'add', bucket: 'user', category: 'preference', content: 'Sensitive topic compiler-kit' }], {
      snapshotRevision: memoryRevision(db), author: { kind: 'router' }, now: now + 3 * watchInterval, redact: (t) => t,
    })
    const memId = String(db.prepare("SELECT id FROM memory_items WHERE status = 'active' LIMIT 1").get()?.id)
    forgetMemoryItem(db, memId, now + 3 * watchInterval + 1)

    // Fail-Closed hides chatWatchId from ALL query paths (while external ghWatchId stays visible!)
    expect(ambientWatches(db, now + 3 * watchInterval).map((w) => w.id)).toEqual([ghWatchId])
    expect(readAmbientRadar(db, now + 3 * watchInterval).map((w) => w.id)).toEqual([ghWatchId])
    expect(ambientClusters(db, getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!, now + 3 * watchInterval)).toEqual([])
    expect(ambientCrossSourcePublicQueries(db, ghGrant.id, now + 3 * watchInterval)).toEqual([])
    expect(readAmbientWatchWithLinks(db, chatWatchId, now + 3 * watchInterval)).toBeUndefined()
    expect(readAmbientWatchWithLinks(db, ghWatchId, now + 3 * watchInterval)?.linked).toEqual([])
    expect(hasDueWatch(db, now + 6 * watchInterval)).toBe(true) // ghWatchId is due
    expect(claimAmbientWatch(db, now + 6 * watchInterval, 1)?.watch.id).toBe(ghWatchId)
    // Un-due ghWatchId to confirm chatWatchId is NOT due
    db.prepare('UPDATE watch_items SET claim_token = NULL, claim_until_ms = NULL, next_check_at_ms = ? WHERE id = ?')
      .run(now + 10 * watchInterval, ghWatchId)
    expect(hasDueWatch(db, now + 6 * watchInterval)).toBe(false)

    // Router privacy invalidation fires on forget!
    const privacyAfterForget = routerPrivacy(db, vault, now + 3 * watchInterval)
    expect(privacyAfterForget.permissions.some((p) => p.watch === exposedChatWatchId)).toBe(false)
    expect(privacyAfterForget.permissions.some((p) => p.watch === chatWatchId)).toBe(false)
    expect(routerPrivacyReduced(db, 'scope-1', memoryRevision(db), envBefore.projection, privacyAfterForget)).toBe(true)
    expect(hasRevokedAmbientExposure(db, 'scope-1', privacyAfterForget)).toBe(true)

    // Physical erasure & recallContext suppression of patrol notice
    const chatNoticeId = 'chat-notice-1'
    db.prepare('INSERT INTO messages (id, session_id, seq, role, text, created_at_ms) VALUES (?, ?, 99, ?, ?, ?)')
      .run(chatNoticeId, sessionId, 'assistant', '关注雷达 · Compiler Kit secret update', now + 3 * watchInterval)
    db.prepare('INSERT INTO ambient_notices (message_id, watch_id, grant_generation, fingerprint) VALUES (?, ?, 1, ?)')
      .run(chatNoticeId, chatWatchId, 'fp-chat-secret')
    settleContextEntry(db, sessionId, chatNoticeId, now + 3 * watchInterval, 'heartbeat')

    const boundary = { sessionId, watermarkSeq: 99, maxSettledOrder: maxSettledOrder(db) }
    expect(recallContext(db, boundary, { query: 'secret' })).toHaveLength(1)
    expect(recallContext(db, boundary, { query: 'Compiler Kit secret' }).some((r) => r.id === chatNoticeId)).toBe(true)
    expect(recallSource(db, boundary, 'exchange', chatNoticeId)).toBeDefined()

    expect(eraseForgottenWatchRow(db, chatWatchId, now + 4 * watchInterval)).toBe(true)
    expect(ambientNoticeGrant(db, chatNoticeId, now + 4 * watchInterval)).toBeUndefined()
    expect(recallContext(db, boundary, { query: 'secret' })).toEqual([])
    expect(recallContext(db, boundary, { query: 'Compiler Kit secret' }).some((r) => r.id === chatNoticeId)).toBe(false)
    expect(recallContext(db, boundary, { aroundSeq: 99 }).some((r) => r.id === chatNoticeId)).toBe(false)
    expect(recallSource(db, boundary, 'exchange', chatNoticeId)).toBeUndefined()
    expect(db.prepare('SELECT * FROM watch_sources WHERE watch_id = ?').all(chatWatchId)).toEqual([])
    expect(db.prepare('SELECT * FROM watch_links WHERE from_watch_id = ? OR to_watch_id = ?').all(chatWatchId, chatWatchId)).toEqual([])

    // Capacity priority: explicit watches are never evicted; inferred watches capped at 5; explicit can displace inferred; radar caps chat slots at 4
    const currentForgetRev = Number(db.prepare("SELECT coalesce(max(revision), 0) AS rev FROM memory_events WHERE op = 'forget'").get()?.rev ?? 0)
    const chatGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!
    const explicitIds: string[] = []
    for (let i = 0; i < 3; i++) {
      const res = createAmbientWatch(db, chatGrant, {
        title: `Explicit Watch ${i}`,
        ...planPublicSearch('topic', `explicit topic ${i}`)!,
      }, now + 5 * watchInterval + i)
      expect(res.status).toBe('created')
      explicitIds.push(res.watch!.id)
    }
    const inferredIds: string[] = []
    for (let i = 0; i < 6; i++) {
      if (activeChatInferredCount(db, now + 6 * watchInterval) < chatInferredWatchLimit) {
        inferredIds.push(seedChatWatch(db, {
          title: `Inferred Watch ${i}`,
          publicSearchQuery: `inferred topic ${i}`,
          origin: 'chat_dream',
          createdAtMs: now + 6 * watchInterval + i,
          guardCheckedForgetRevision: currentForgetRev,
        }))
      }
    }
    expect(inferredIds).toHaveLength(5)
    expect(activeChatInferredCount(db, now + 6 * watchInterval)).toBe(5)

    // Grant now has 3 explicit + 5 inferred = 8 (watchLimitPerGrant).
    // Creating another explicit watch at grant limit (8) succeeds by evicting oldest inferred watch (never explicit!)
    const extraExplicit = createAmbientWatch(db, chatGrant, {
      title: 'Explicit Override',
      ...planPublicSearch('topic', 'explicit override topic')!,
    }, now + 7 * watchInterval)
    expect(extraExplicit.status).toBe('created')
    expect(db.prepare('SELECT status FROM watch_items WHERE id = ?').get(inferredIds[0]!)).toEqual({ status: 'dismissed' })
    for (const eid of explicitIds) {
      expect(db.prepare('SELECT status FROM watch_items WHERE id = ?').get(eid)).toEqual({ status: 'watching' })
    }

    // readAmbientRadar caps chat watches to chatRadarSlotLimit (4) while preserving external connector watches
    const radarRows = readAmbientRadar(db, now + 7 * watchInterval)
    expect(radarRows.filter((r) => r.connectorKind === 'chat')).toHaveLength(chatRadarSlotLimit)
    expect(radarRows.some((r) => r.id === ghWatchId)).toBe(true)
  })

  it('resolves watches via delete_radar_watch(reason=resolve) with title intact and 0 router rebuilds, auto-links canonical external watches, and resolves seeded eval watch queries', async () => {
    const dir = tempDir('hch-resolve-seed-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - dayMs)
    const chatGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    // 1. delete_radar_watch({ id, reason: 'resolve' }) preserves title, avoids dismiss suppression, and causes 0 router rebuilds
    const watchRes = createAmbientWatch(db, chatGrant, {
      title: 'Pinecrane Echotls Bug',
      ...planPublicSearch('repo', 'pinecrane/echotls')!,
    }, now - 10_000)
    expect(watchRes.status).toBe('created')
    const watchId = watchRes.watch!.id

    const envBefore = buildRouterEnvironmentProjection(db, sessionId, 0, memoryRevision(db), now, vault)
    transaction(db, () => {
      db.prepare('INSERT INTO messages (id, session_id, seq, role, text, created_at_ms) VALUES (?, ?, 10, ?, ?, ?)')
        .run('u-resolve-1', sessionId, 'user', 'hi', now)
      db.prepare("INSERT INTO turns (id, session_id, user_message_id, execution_status, run_epoch, started_at_ms) VALUES ('t-res-wb', ?, 'u-resolve-1', 'running', 'ep', ?)")
        .run(sessionId, now)
      db.prepare(`
        INSERT INTO router_sessions (primary_session_id, last_consumed_seq, settled_order, memory_revision, ambient_revision, projection_json)
        VALUES (?, 1, 0, ?, ?, ?)
      `).run(sessionId, memoryRevision(db), envBefore.ambientRevision, JSON.stringify(envBefore.projection))
      db.prepare("INSERT INTO session_bindings (home_scope, router_id, account_id, credential_fingerprint, storage_backend, cwd, tool_profile, mcp_signature, environment_digest, status, version, owner_turn_id, owner_generation, owner_epoch) VALUES ('scope-wb', ?, 'a', 'c', 'local', '/tmp', 'router', 'm', 'd', 'busy', 1, 't-res-wb', 1, 'ep')")
        .run(sessionId)
    })
    expect(recordRouterTopLevelAmbientExposures(db, 'scope-wb', envBefore.ambientExposures, [], now)).toBe(true)

    const onboarding = ambientOnboarding(db, () => [], () => undefined, () => now + 1000, '全天', () => {}, () => false, () => true)
    const tools = createWorkbenchTools(
      { reminders: { list: () => [] }, routines: { list: () => [] }, heartbeat: { status: async () => ({}), tasks: async () => [] } } as never,
      { mcp: {}, composio: {} } as never,
      sessionId,
      createGatewayEvents(),
      onboarding,
      {} as never,
    )
    const delTool = tools.get('delete_radar_watch')!
    await expect(Promise.resolve(delTool.prepare({ id: watchId, reason: 'resolve' }).run(new AbortController().signal)))
      .resolves.toMatchObject({ resolved: true })

    expect(db.prepare('SELECT status, title FROM watch_items WHERE id = ?').get(watchId))
      .toEqual({ status: 'resolved', title: 'Pinecrane Echotls Bug' })
    expect(db.prepare("SELECT count(*) AS cnt FROM chat_radar_suppressions WHERE kind = 'dismiss'").get()?.cnt).toBe(0)
    const privacyAfter = routerPrivacy(db, vault, now + 1000)
    expect(routerPrivacyReduced(db, 'scope-wb', memoryRevision(db), envBefore.projection, privacyAfter)).toBe(false)

    // 2. Deterministic cross-source auto-linking (github_repo / arxiv_paper canonical matching without linkToWatchId)
    reconcileAmbientSources(db, [githubSource], now)
    const ghInvite = ambientGrants(db).find((g) => g.accountId === 'github-1')!
    changeAmbientGrant(db, ghInvite.id, { action: 'approve', grantGeneration: ghInvite.grantGeneration }, now)
    const ghGrant = getAmbientGrant(db, ghInvite.id)!
    commitAmbientPage(db, ghGrant, {
      cursor: '{}',
      objects: [
        {
          id: 'gh-legacy-repo',
          version: 'v1',
          summary: 'External GitHub repo',
          question: {
            entityKind: 'github_repo',
            entityId: 'Pinecrane/EchoTLS',
            queryTemplate: 'github_latest_release',
            resolvedPublicQuery: 'https://api.github.com/repos/pinecrane/echotls/releases/latest',
            kind: 'unanswered_question',
            title: 'EchoTLS (GitHub)',
            userContextAnchor: 'Starred repo',
            approvalStatus: 'approved',
          },
        },
        {
          id: 'arxiv-legacy-paper',
          version: 'v1',
          summary: 'External arXiv paper',
          question: {
            entityKind: 'arxiv_paper',
            entityId: '2611.98716v1',
            queryTemplate: 'arxiv_latest',
            resolvedPublicQuery: 'https://export.arxiv.org/api/query?id_list=2611.98716',
            kind: 'unanswered_question',
            title: 'Saltglass Paper',
            userContextAnchor: 'Saved paper',
            approvalStatus: 'approved',
          },
        },
      ],
    }, now + 2000)
    const ghExtWatch = ambientWatches(db, now + 2000).find((w) => w.entityId === 'Pinecrane/EchoTLS')!
    const arxivExtWatch = ambientWatches(db, now + 2000).find((w) => w.entityId === '2611.98716v1')!

    const fastCommit = commitChatFastWatches(db, {
      chatGrantGeneration: chatGrant.grantGeneration,
      forgetRevision: Number(db.prepare("SELECT coalesce(max(revision), 0) AS rev FROM memory_events WHERE op = 'forget'").get()?.rev ?? 0),
      decisionRevision: readChatRadarDecisionRevision(db),
    }, {
      watches: [
        {
          topicKey: 'repo:pinecrane/echotls',
          basis: 'explicit_tracking_request',
          plan: { ...planPublicSearch('repo', 'pinecrane/echotls')!, kind: 'unanswered_question', title: 'EchoTLS Chat', userContextAnchor: 'Track EchoTLS' },
          evidenceMessageIds: ['msg-auto-1'],
          lastEvidenceAtMs: now + 3000,
          episodeKeys: ['ep-1'],
        },
        {
          topicKey: 'paper:2611.98716',
          basis: 'explicit_tracking_request',
          plan: { ...planPublicSearch('paper', 'arXiv:2611.98716')!, kind: 'unanswered_question', title: 'Saltglass Chat', userContextAnchor: 'Track Saltglass' },
          evidenceMessageIds: ['msg-auto-2'],
          lastEvidenceAtMs: now + 3000,
          episodeKeys: ['ep-1'],
        },
      ],
      resolutions: [],
      now: now + 3000,
    })
    expect(fastCommit.watchesCreated).toBe(2)
    const chatEcho = ambientWatches(db, now + 3000).find((w) => w.entityId === 'pinecrane/echotls')!
    const chatPaper = ambientWatches(db, now + 3000).find((w) => w.entityId === '2611.98716')!
    expect(db.prepare('SELECT to_watch_id FROM watch_links WHERE from_watch_id = ?').get(chatEcho.id)).toEqual({ to_watch_id: ghExtWatch.id })
    expect(db.prepare('SELECT to_watch_id FROM watch_links WHERE from_watch_id = ?').get(chatPaper.id)).toEqual({ to_watch_id: arxivExtWatch.id })

    // 3. seedEvaluationChatWatchesInDb resolves repo/paper queries (not news.google.com) and makes them immediately due when createdAtMs <= nowMs
    const seeded = seedEvaluationChatWatchesInDb(db, [
      {
        title: 'Seeded Repo',
        entityKind: 'repo',
        entityId: 'astral-sh/uv',
        publicSearchQuery: 'astral-sh/uv',
        createdAt: new Date(now - 60_000).toISOString(),
      },
      {
        title: 'Seeded Paper',
        entityKind: 'paper',
        entityId: '2611.55555',
        publicSearchQuery: 'arXiv:2611.55555',
        createdAt: new Date(now).toISOString(),
      },
    ], now + 4000)
    expect(seeded.seededIds).toHaveLength(2)
    const repoRow = db.prepare('SELECT resolved_public_query, next_check_at_ms FROM watch_items WHERE id = ?').get(seeded.seededIds[0]!) as {
      resolved_public_query: string; next_check_at_ms: number
    }
    const paperRow = db.prepare('SELECT resolved_public_query, next_check_at_ms FROM watch_items WHERE id = ?').get(seeded.seededIds[1]!) as {
      resolved_public_query: string; next_check_at_ms: number
    }
    expect(repoRow.resolved_public_query).toBe('https://api.github.com/repos/astral-sh/uv/releases/latest')
    expect(repoRow.next_check_at_ms).toBeLessThanOrEqual(now + 4000)
    expect(paperRow.resolved_public_query).toBe('https://export.arxiv.org/api/query?search_query=id%3A2611.55555&sortBy=lastUpdatedDate&sortOrder=descending&max_results=3')
    expect(paperRow.next_check_at_ms).toBeLessThanOrEqual(now + 4000)
  })

  it('upgrades populated v44 DB to v45 idempotently with STRICT chat_fast_radar_jobs, partial unique index, and session FK cascade', () => {
    const dir = tempDir('hch-v45-mig-')
    const dbPath = join(dir, 'hachimi.sqlite')
    let sessionId: string
    {
      using v43 = openDatabase(dbPath, chatDreamRadarVersion)
      expect(v43.prepare('PRAGMA user_version').get()).toEqual({ user_version: chatDreamRadarVersion })
      expect(chatFastRadarSchemaAvailable(v43)).toBe(false)
      sessionId = initializePrimary(v43, now - dayMs)
    }

    {
      using db = openDatabase(dbPath, chatFastRadarVersion)
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: chatFastRadarVersion })
      expect(chatFastRadarSchemaAvailable(db)).toBe(true)
      expect(db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'chat_fast_radar_jobs'").get()).toEqual({ strict: 1 })
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

      // Idempotent re-run of schema function
      chatFastRadarSchema(db)
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: chatFastRadarVersion })

      const job1 = randomUUID()
      const job2 = randomUUID()
      db.prepare(`
        INSERT INTO chat_fast_radar_jobs (id, session_id, seq_start, seq_end, status, retry_count, next_attempt_at_ms, created_at_ms, updated_at_ms)
        VALUES (?, ?, 0, 3, 'pending', 0, 0, ?, ?)
      `).run(job1, sessionId, now, now)

      // Partial unique index rejects duplicate active job on same (session_id, seq_start, seq_end)
      expect(() => {
        db.prepare(`
          INSERT INTO chat_fast_radar_jobs (id, session_id, seq_start, seq_end, status, retry_count, next_attempt_at_ms, created_at_ms, updated_at_ms)
          VALUES (?, ?, 0, 3, 'pending', 0, 0, ?, ?)
        `).run(job2, sessionId, now, now)
      }).toThrow()

      // Completed jobs do not collide with new active jobs on the same range
      db.prepare("UPDATE chat_fast_radar_jobs SET status = 'completed', updated_at_ms = ? WHERE id = ?").run(now + 1000, job1)
      db.prepare(`
        INSERT INTO chat_fast_radar_jobs (id, session_id, seq_start, seq_end, status, retry_count, next_attempt_at_ms, created_at_ms, updated_at_ms)
        VALUES (?, ?, 0, 3, 'pending', 0, 0, ?, ?)
      `).run(job2, sessionId, now + 1000, now + 1000)

      // ON DELETE CASCADE removes child fast radar jobs when session is deleted
      db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId)
      expect(db.prepare('SELECT count(*) AS cnt FROM chat_fast_radar_jobs WHERE session_id = ?').get(sessionId)?.cnt).toBe(0)
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    }

    // Re-open idempotency
    using reopened = openDatabase(dbPath, chatFastRadarVersion)
    expect(reopened.prepare('PRAGMA user_version').get()).toEqual({ user_version: chatFastRadarVersion })
    expect(reopened.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('upgrades populated v45 DB to v46 idempotently, adds merged_topic_hashes_json + visible partial index, and backfills ALL suppressed rows including suppressed:* slugs', () => {
    const dir = tempDir('hch-v46-mig-')
    const dbPath = join(dir, 'hachimi.sqlite')
    const suppressedPlainId = randomUUID()
    const suppressedPrefixedId = randomUUID()
    const activeId = randomUUID()
    const promotedId = randomUUID()

    {
      using v44 = openDatabase(dbPath, chatFastRadarVersion)
      expect(v44.prepare('PRAGMA user_version').get()).toEqual({ user_version: chatFastRadarVersion })
      expect(chatDreamIdentitySchemaAvailable(v44)).toBe(false)

      const insertStmt = v44.prepare(`
        INSERT INTO chat_interest_candidates (
          id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
          evidence_message_ids_json, episode_keys_json, first_evidence_at_ms, last_evidence_at_ms,
          expires_at_ms, guard_checked_forget_revision, status, updated_at_ms
        ) VALUES (?, ?, ?, ?, NULL, NULL, NULL, '[]', '[]', ?, ?, ?, 0, ?, ?)
      `)
      insertStmt.run(suppressedPlainId, 'secret-project-x', '', '', now - dayMs, now - dayMs, now + dayMs, 'suppressed', now - 1000)
      insertStmt.run(suppressedPrefixedId, 'suppressed:secret', '', '', now - dayMs, now - dayMs, now + dayMs, 'suppressed', now - 500)
      insertStmt.run(activeId, 'topic:rust-async', 'Rust Async', 'Anchor', now - dayMs, now - dayMs, now + dayMs, 'active', now - 200)
      insertStmt.run(promotedId, 'topic:sqlite-wal', 'SQLite WAL', 'Anchor', now - dayMs, now - dayMs, now + dayMs, 'promoted_memory', now - 100)
    }

    let tombPlain = ''
    let tombPrefixed = ''
    {
      using db = openDatabase(dbPath, chatDreamIdentityVersion)
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: chatDreamIdentityVersion })
      expect(chatDreamIdentitySchemaAvailable(db)).toBe(true)
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

      // (a) merged_topic_hashes_json column + visible partial index
      const cols = db.prepare("SELECT name FROM pragma_table_xinfo('chat_interest_candidates')").all().map((r) => r.name)
      expect(cols).toContain('merged_topic_hashes_json')
      const idx = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'chat_interest_candidates_visible'").get() as { sql: string } | undefined
      expect(idx?.sql).toContain('updated_at_ms DESC')
      expect(idx?.sql).toContain("'active'")
      expect(idx?.sql).toContain("'promoted_memory'")

      // (b) ALL suppressed rows converted to suppressed:<uuid>, including suppressed:secret
      const plainRow = db.prepare('SELECT topic_key, merged_topic_hashes_json FROM chat_interest_candidates WHERE id = ?').get(suppressedPlainId) as { topic_key: string; merged_topic_hashes_json: string }
      const prefixedRow = db.prepare('SELECT topic_key, merged_topic_hashes_json FROM chat_interest_candidates WHERE id = ?').get(suppressedPrefixedId) as { topic_key: string; merged_topic_hashes_json: string }
      tombPlain = plainRow.topic_key
      tombPrefixed = prefixedRow.topic_key

      expect(tombPlain).toMatch(/^suppressed:[0-9a-f-]{36}$/)
      expect(tombPrefixed).toMatch(/^suppressed:[0-9a-f-]{36}$/)
      expect(tombPrefixed).not.toBe('suppressed:secret')
      expect(tombPlain).not.toBe(tombPrefixed)
      expect(plainRow.merged_topic_hashes_json).toBe('[]')
      expect(prefixedRow.merged_topic_hashes_json).toBe('[]')

      const supRows = db.prepare("SELECT kind, fingerprint, entity_key, title_hint, created_at_ms FROM chat_radar_suppressions WHERE kind = 'forget'").all() as Array<{ kind: string; fingerprint: string; entity_key: string | null; title_hint: string; created_at_ms: number }>
      expect(supRows).toEqual(expect.arrayContaining([
        { kind: 'forget', fingerprint: formatTopicHashSuppression('secret-project-x'), entity_key: null, title_hint: '', created_at_ms: now - 1000 },
        { kind: 'forget', fingerprint: formatTopicHashSuppression('suppressed:secret'), entity_key: null, title_hint: '', created_at_ms: now - 500 },
      ]))

      // Non-suppressed rows keep their topic_key and default merged_topic_hashes_json
      expect(db.prepare('SELECT topic_key, merged_topic_hashes_json FROM chat_interest_candidates WHERE id = ?').get(activeId)).toEqual({
        topic_key: 'topic:rust-async',
        merged_topic_hashes_json: '[]',
      })
      expect(db.prepare('SELECT topic_key, merged_topic_hashes_json FROM chat_interest_candidates WHERE id = ?').get(promotedId)).toEqual({
        topic_key: 'topic:sqlite-wal',
        merged_topic_hashes_json: '[]',
      })

      // Direct schema re-run is idempotent and does not alter existing tombstones or add extra suppressions
      chatDreamIdentitySchema(db)
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: chatDreamIdentityVersion })
      expect(db.prepare('SELECT topic_key FROM chat_interest_candidates WHERE id = ?').get(suppressedPlainId)).toEqual({ topic_key: tombPlain })
      expect(db.prepare('SELECT topic_key FROM chat_interest_candidates WHERE id = ?').get(suppressedPrefixedId)).toEqual({ topic_key: tombPrefixed })
      expect(db.prepare("SELECT count(*) AS cnt FROM chat_radar_suppressions WHERE kind = 'forget'").get()?.cnt).toBe(2)
    }

    // (c) Re-open DB is idempotent and preserves user_version = 46
    using reopened = openDatabase(dbPath, chatDreamIdentityVersion)
    expect(reopened.prepare('PRAGMA user_version').get()).toEqual({ user_version: chatDreamIdentityVersion })
    expect(reopened.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(reopened.prepare('SELECT topic_key FROM chat_interest_candidates WHERE id = ?').get(suppressedPlainId)).toEqual({ topic_key: tombPlain })
    expect(reopened.prepare('SELECT topic_key FROM chat_interest_candidates WHERE id = ?').get(suppressedPrefixedId)).toEqual({ topic_key: tombPrefixed })
  })

  it('normalizes, hashes, and merges topic hashes without silent eviction, and provides leaf telemetry/guard helpers', () => {
    const longTopic = `  ＲＵＳＴ\u3000Async  ${'x'.repeat(200)}  `
    const norm = normalizeChatTopicKey(longTopic)
    expect(norm.length).toBeLessThanOrEqual(180)
    expect(norm.startsWith('rust async ')).toBe(true)
    expect(normalizeChatTopicKey(norm)).toBe(norm)

    expect(normalizeChatTopicKey('  \u3000 ')).toBe('')
    expect(hashChatTopicKey('  \u3000 ')).toBe('')
    expect(formatTopicHashSuppression('  \u3000 ')).toBe('')

    const h1 = hashChatTopicKey('Topic: Rust')
    expect(h1).toMatch(/^[0-9a-f]{64}$/)
    expect(formatTopicHashSuppression('Topic: Rust')).toBe(`topic_hash:${h1}`)
    expect(createSuppressedTombstoneTopicKey()).toMatch(/^suppressed:[0-9a-f-]{36}$/)

    // Keeps all deduplicated hashes (> 16 aliases, zero silent eviction) and never treats raw 64-hex slugs as precomputed hashes
    const aliases = Array.from({ length: 24 }, (_, i) => `alias-topic-${i}`)
    const mergedRaw = mergeTopicHashesFromRawKeys('["bad", "' + h1.toUpperCase() + '"]', ...aliases, 'alias-topic-0', h1)
    expect(mergedRaw).toHaveLength(26)
    expect(mergedRaw).toContain(hashChatTopicKey(h1))
    const mergedPre = mergePrecomputedTopicHashes(JSON.stringify(mergedRaw), h1, 'not-a-hex-hash')
    expect(mergedPre).toEqual(mergedRaw)
    expect(parseMergedTopicHashes(JSON.stringify(mergedPre))).toEqual(mergedPre)
    expect(parseMergedTopicHashes('not-json')).toEqual([])

    // Telemetry non-enum counters & leaf guard helpers
    const bufA = createAttemptTelemetryBuffer()
    const bufB = createAttemptTelemetryBuffer()
    recordMemoriesReinforced(bufA, 2)
    recordRadarReconciledOps(bufA, 1)
    recordObservationsProposed(bufA, 1)
    recordObservationsCorroborated(bufA, 2)
    recordObservationsPromoted(bufA, 1)
    recordMemoriesReinforced(bufB, 3)
    recordRadarReconciledOps(bufB, 4)
    recordObservationsProposed(bufB, 2)
    recordObservationsCorroborated(bufB, 1)
    recordObservationsPromoted(bufB, 3)
    mergeAttemptTelemetryBuffer(bufA, bufB)
    expect(bufA.memoriesReinforced).toBe(5)
    expect(bufA.radarReconciledOps).toBe(5)
    expect(bufA.observationsProposed).toBe(3)
    expect(bufA.observationsCorroborated).toBe(3)
    expect(bufA.observationsPromoted).toBe(4)

    const guardErr = new MemoryGuardVerificationUnavailable('guard_unreadable', 'unreadable')
    expect(guardErr).toBeInstanceOf(Error)
    expect(guardErr.causeKind).toBe('guard_unreadable')

    expect(isEffectiveRedactedGuardText('')).toBe(false)
    expect(isEffectiveRedactedGuardText('[已隐藏]')).toBe(false)
    expect(isEffectiveRedactedGuardText('  [已隐藏] ，。！ ')).toBe(false)
    expect(isEffectiveRedactedGuardText('[已隐藏] likes Rust')).toBe(true)
    expect(isEffectiveRedactedGuardText('uses Neovim')).toBe(true)
  })

  it('upgrades populated v46 DB to v47 idempotently with STRICT memory_observations, CHECK constraints, candidate FK, and message-delete erasure trigger', () => {
    const dir = tempDir('hch-v47-mig-')
    const dbPath = join(dir, 'hachimi.sqlite')
    const hourMs = 3_600_000
    let primarySessionId = ''
    let secondarySessionId = ''
    const primaryMsgId = randomUUID()
    const secondaryMsgId = randomUUID()
    const candId = randomUUID()

    {
      using v45 = openDatabase(dbPath, chatDreamIdentityVersion)
      expect(v45.prepare('PRAGMA user_version').get()).toEqual({ user_version: chatDreamIdentityVersion })
      expect(memoryObservationsSchemaAvailable(v45)).toBe(false)
      primarySessionId = initializePrimary(v45, now - dayMs)
      secondarySessionId = randomUUID()
      v45.prepare('INSERT INTO sessions (id, title, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)')
        .run(secondarySessionId, 'Side Chat', now - dayMs, now - dayMs)
      v45.prepare('INSERT INTO messages (id, session_id, seq, role, text, created_at_ms) VALUES (?, ?, 1, ?, ?, ?)')
        .run(primaryMsgId, primarySessionId, 'user', 'Prefers dark roast coffee', now - 2 * hourMs)
      v45.prepare('INSERT INTO messages (id, session_id, seq, role, text, created_at_ms) VALUES (?, ?, 1, ?, ?, ?)')
        .run(secondaryMsgId, secondarySessionId, 'user', 'Tracking sqlite-vec releases', now - hourMs)
      v45.prepare(`
        INSERT INTO chat_interest_candidates (
          id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
          evidence_message_ids_json, episode_keys_json, first_evidence_at_ms, last_evidence_at_ms,
          expires_at_ms, guard_checked_forget_revision, status, updated_at_ms
        ) VALUES (?, 'sqlite-vec', 'sqlite-vec', 'Anchor', 'repo', 'asg017/sqlite-vec', 'sqlite-vec', ?, '[]', ?, ?, ?, 0, 'active', ?)
      `).run(candId, JSON.stringify([secondaryMsgId]), now - hourMs, now - hourMs, now + dayMs, now - hourMs)
    }

    const obsId = randomUUID()
    {
      using db = openDatabase(dbPath)
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })
      expect(memoryObservationsSchemaAvailable(db)).toBe(true)
      expect(db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'memory_observations'").get()).toEqual({ strict: 1 })
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

      // Idempotent re-run
      memoryObservationsSchema(db)
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: memoryObservationsVersion })

      // CHECK(kind, bucket) rejects mismatched pairs
      expect(() => {
        db.prepare(`
          INSERT INTO memory_observations (
            id, origin, kind, bucket, draft_fact, source_message_ids_json, session_ids_json, episode_keys_json,
            session_id, status, guard_checked_forget_revision, created_at_ms, updated_at_ms, expires_at_ms
          ) VALUES (?, 'review', 'ongoing_fact', 'user', 'Bad bucket', '[]', '[]', '[]', ?, 'provisional', 0, ?, ?, ?)
        `).run(randomUUID(), primarySessionId, now, now, now + dayMs)
      }).toThrow()

      // CHECK(status <> 'provisional' OR length(draft_fact) >= 1) rejects empty provisional draft
      expect(() => {
        db.prepare(`
          INSERT INTO memory_observations (
            id, origin, kind, bucket, draft_fact, source_message_ids_json, session_ids_json, episode_keys_json,
            session_id, status, guard_checked_forget_revision, created_at_ms, updated_at_ms, expires_at_ms
          ) VALUES (?, 'review', 'preference', 'user', '', '[]', '[]', '[]', ?, 'provisional', 0, ?, ?, ?)
        `).run(randomUUID(), primarySessionId, now, now, now + dayMs)
      }).toThrow()

      // CHECK(status = 'provisional' OR plaintext cleared) rejects forgotten row with residual plaintext
      expect(() => {
        db.prepare(`
          INSERT INTO memory_observations (
            id, origin, kind, bucket, draft_fact, scope_note, source_message_ids_json, session_ids_json, episode_keys_json,
            session_id, status, guard_checked_forget_revision, created_at_ms, updated_at_ms, expires_at_ms
          ) VALUES (?, 'review', 'preference', 'user', 'Leaked draft', NULL, '[]', '[]', '[]', ?, 'forgotten', 0, ?, ?, ?)
        `).run(randomUUID(), primarySessionId, now, now, now + dayMs)
      }).toThrow()

      // Insert valid radar observation citing secondaryMsgId and link candidate
      db.prepare(`
        INSERT INTO memory_observations (
          id, origin, kind, bucket, draft_fact, scope_note,
          source_message_ids_json, session_ids_json, episode_keys_json,
          session_id, status, guard_checked_forget_revision, created_at_ms, updated_at_ms, expires_at_ms
        ) VALUES (?, 'chat_radar', 'ongoing_fact', 'memory', 'Tracking asg017/sqlite-vec', 'Vector search extension', ?, ?, '["ep1"]', ?, 'provisional', 2, ?, ?, ?)
      `).run(obsId, JSON.stringify([secondaryMsgId]), JSON.stringify([secondarySessionId]), primarySessionId, now, now, now + dayMs)
      db.prepare('UPDATE chat_interest_candidates SET linked_observation_id = ? WHERE id = ?').run(obsId, candId)

      // Deleting cited message fires trg_memory_observations_on_message_delete:
      // erases plaintext + clears linked_observation_id WITHOUT raising guard_checked_forget_revision!
      db.prepare('DELETE FROM messages WHERE id = ?').run(secondaryMsgId)
      const erasedRow = db.prepare('SELECT status, draft_fact, scope_note, source_message_ids_json, session_ids_json, episode_keys_json, guard_checked_forget_revision FROM memory_observations WHERE id = ?')
        .get(obsId) as Record<string, unknown>
      expect(erasedRow).toEqual({
        status: 'forgotten',
        draft_fact: '',
        scope_note: null,
        source_message_ids_json: '[]',
        session_ids_json: '[]',
        episode_keys_json: '[]',
        guard_checked_forget_revision: 2,
      })
      expect(db.prepare('SELECT linked_observation_id FROM chat_interest_candidates WHERE id = ?').get(candId)).toEqual({
        linked_observation_id: null,
      })
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

      // Session ON DELETE CASCADE deletes child observations and clears candidate FK
      const cascadeObsId = randomUUID()
      db.prepare(`
        INSERT INTO memory_observations (
          id, origin, kind, bucket, draft_fact, source_message_ids_json, session_ids_json, episode_keys_json,
          session_id, status, guard_checked_forget_revision, created_at_ms, updated_at_ms, expires_at_ms
        ) VALUES (?, 'review', 'habit', 'user', 'Reviews PRs every morning', ?, ?, '[]', ?, 'provisional', 0, ?, ?, ?)
      `).run(cascadeObsId, JSON.stringify([primaryMsgId]), JSON.stringify([primarySessionId]), secondarySessionId, now, now, now + dayMs)
      db.prepare('UPDATE chat_interest_candidates SET linked_observation_id = ? WHERE id = ?').run(cascadeObsId, candId)
      db.prepare('DELETE FROM sessions WHERE id = ?').run(secondarySessionId)
      expect(db.prepare('SELECT 1 FROM memory_observations WHERE id = ?').get(cascadeObsId)).toBeUndefined()
      expect(db.prepare('SELECT linked_observation_id FROM chat_interest_candidates WHERE id = ?').get(candId)).toEqual({
        linked_observation_id: null,
      })
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    }

    // Re-open idempotency
    using reopened = openDatabase(dbPath)
    expect(reopened.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })
    expect(memoryObservationsSchemaAvailable(reopened)).toBe(true)
    expect(reopened.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })
})
