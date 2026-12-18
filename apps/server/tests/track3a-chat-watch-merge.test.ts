import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { WatchItem } from '@hachimi/protocol'
import { changeAmbientGrant, getAmbientGrant, readChatRadarDecisionRevision } from '../src/db/ambient.ts'
import { claimChatFastRadarJob, enqueueChatFastRadarJob } from '../src/db/chat-fast-radar-jobs.ts'
import { parseAnchorText } from '../src/db/chat-dream-corpus.ts'
import {
  collectChatDreamCorpus,
  commitChatFastWatches,
  commitChatRadarDream,
  listExistingWatchesForChatDream,
} from '../src/db/chat-dream-radar.ts'
import { openDatabase } from '../src/db/database.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { memoryRevision, readMemory, recordHumanMemoryMessage } from '../src/db/memory-items.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { CHAT_AMBIENT_GRANT_ID } from '../src/db/migration-chat-dream-radar.ts'
import { saveState } from '../src/db/runtime-state.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { watchAnchorMaxBytes } from '../src/db/watch-anchor-merge.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { planPublicSearch } from '../src/services/ambient-query.ts'
import { buildChatRadarDreamPayload } from '../src/services/chat-dream-helpers.ts'
import { validatePublicWatchPlanWithReason } from '../src/services/chat-dream-plan-validation.ts'
import {
  chatDreamCandidateUpsertSchema,
  chatDreamPrompt,
  chatFastExtractPrompt,
  chatFastExtractSchema,
} from '../src/services/chat-dream-prompts.ts'
import { executeChatFastRadar, runChatFastRadarJob, runChatRadarDream } from '../src/services/chat-dream-radar.ts'

const now = Date.parse('2026-12-18T12:00:00Z')
const hourMs = 3_600_000
const dayMs = 86_400_000

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function createReadyVault(dir: string) {
  const keysPath = join(dir, 'keys.json')
  writeFileSync(
    keysPath,
    JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
    { mode: 0o600 },
  )
  return createVaultStore(dir, keysPath)
}

function addHumanTurn(
  db: ReturnType<typeof openDatabase>,
  sessionId: string,
  text: string,
  createdAtMs: number,
  options?: { reviewed?: boolean },
) {
  const userId = randomUUID()
  const turnId = randomUUID()
  const msg = insertTimelineMessage(db, {
    id: userId,
    sessionId,
    role: 'user',
    text,
    turnId: null,
    localId: null,
    attachments: [],
    createdAtMs,
  })
  db.prepare(`
    INSERT INTO turns (id, session_id, user_message_id, execution_status, run_epoch, started_at_ms, ended_at_ms)
    VALUES (?, ?, ?, 'completed', 'test-epoch', ?, ?)
  `).run(turnId, sessionId, userId, createdAtMs, createdAtMs)
  db.prepare('UPDATE messages SET turn_id = ? WHERE id = ?').run(turnId, userId)
  recordHumanMemoryMessage(db, userId)
  if (options?.reviewed !== false) {
    const maxSeq = Number(db.prepare('SELECT max(seq) AS seq FROM messages WHERE session_id = ?').get(sessionId)?.seq ?? msg.seq)
    db.prepare('UPDATE memory_review_watermarks SET reviewed_through_seq = max(reviewed_through_seq, ?) WHERE session_id = ?')
      .run(maxSeq, sessionId)
  }
  return msg
}

function readWatchRow(db: ReturnType<typeof openDatabase>, watchId: string) {
  return db.prepare(`
    SELECT id, kind, user_context_anchor, first_poll_policy, query_template, public_search_query, grant_generation
    FROM watch_items WHERE id = ?
  `).get(watchId) as {
    id: string
    kind: string
    user_context_anchor: string
    first_poll_policy: 'baseline_only' | 'check_once'
    query_template: string
    public_search_query: string | null
    grant_generation: number
  } | undefined
}

describe('Track 3a Lane 1B — Chat Slow/Fast Radar First-Poll Opt-In & Guarded Anchor Rewrite', () => {
  it('schemas & prompts support conservative checkFirstPoll opt-in and mergeIntoWatchId anchor rewrite guidance', () => {
    const slowDefault = chatDreamCandidateUpsertSchema.parse({
      topicKey: 'repo:rust-lang/rust',
      title: 'rust-lang/rust',
      anchor: 'Alert on release',
      entityKind: 'repo',
      entityId: 'rust-lang/rust',
      publicSearchQuery: 'rust-lang/rust',
      basis: 'explicit_tracking_request',
      shouldSaveInterestMemory: false,
      shouldTrackPublicWatch: true,
      evidenceMessageIds: ['m1'],
    })
    expect(slowDefault.checkFirstPoll).toBe(false)

    const slowTrue = chatDreamCandidateUpsertSchema.parse({
      topicKey: 'release:rust-lang/rust',
      title: 'rust-lang/rust 1.85',
      anchor: 'Alert if 1.85 is already published',
      entityKind: 'release',
      entityId: 'rust-lang/rust',
      publicSearchQuery: 'rust-lang/rust',
      watchKind: 'event_prep',
      basis: 'explicit_tracking_request',
      shouldSaveInterestMemory: false,
      shouldTrackPublicWatch: true,
      checkFirstPoll: true,
      evidenceMessageIds: ['m1'],
    })
    expect(slowTrue.checkFirstPoll).toBe(true)

    const fastNonBool = chatFastExtractSchema.parse({
      watches: [{
        topicKey: 'topic:rfc-9999',
        title: 'RFC 9999',
        anchor: 'Alert on publication',
        entityKind: 'topic',
        publicSearchQuery: 'RFC 9999',
        basis: 'fast_unresolved_issue',
        checkFirstPoll: 'yes',
        evidenceMessageIds: ['m1'],
      }],
      resolutions: [],
    })
    expect(fastNonBool.watches[0]!.checkFirstPoll).toBe(false)

    expect(chatDreamPrompt).toContain('"checkFirstPoll":false')
    expect(chatDreamPrompt).toContain('1024 UTF-8 bytes')
    expect(chatFastExtractPrompt).toContain('"checkFirstPoll":false')
    expect(chatFastExtractPrompt).toContain('1024 UTF-8 bytes')
  })

  it('persists checkFirstPoll=true as check_once for ANY valid watchKind on new watches, defaults to baseline_only, and never rearms on merge', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - dayMs)
    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!
    const kinds: Array<WatchItem['kind']> = ['unanswered_question', 'pending_commitment', 'pain_point_watch', 'event_prep']

    const createdIds: string[] = []
    for (let i = 0; i < kinds.length; i++) {
      const kind = kinds[i]!
      const msg = addHumanTurn(db, sessionId, `Watch ${kind} ${i}`, now - hourMs + i * 1000)
      const plan = planPublicSearch('topic', `milestone-${kind}-${i}`)!
      const res = commitChatFastWatches(db, {
        chatGrantGeneration: grant.grantGeneration,
        forgetRevision: 0,
        decisionRevision: readChatRadarDecisionRevision(db),
      }, {
        watches: [{
          topicKey: `topic:milestone-${kind}-${i}`,
          basis: 'explicit_tracking_request',
          plan: {
            ...plan,
            kind,
            title: `Watch ${kind}`,
            userContextAnchor: `Check milestone for ${kind}`,
            checkFirstPoll: true,
          },
          evidenceMessageIds: [msg.id],
          lastEvidenceAtMs: now,
          episodeKeys: ['ep1'],
        }],
        resolutions: [],
        now,
        maxNewInferredWatches: 10,
      })
      expect(res.watchesCreated).toBe(1)
      const row = db.prepare('SELECT id, kind, first_poll_policy FROM watch_items WHERE title = ?')
        .get(`Watch ${kind}`) as { id: string; kind: string; first_poll_policy: string }
      expect(row.kind).toBe(kind)
      expect(row.first_poll_policy).toBe('check_once')
      createdIds.push(row.id)
    }

    // Default/omitted checkFirstPoll creates 'baseline_only', and merging with checkFirstPoll=true NEVER rearms it!
    const mBase = addHumanTurn(db, sessionId, 'Ongoing interest in rust-lang/cargo', now - 5000)
    const baseRes = commitChatFastWatches(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
    }, {
      watches: [{
        topicKey: 'repo:rust-lang/cargo',
        basis: 'fast_unresolved_issue',
        plan: {
          ...planPublicSearch('repo', 'rust-lang/cargo')!,
          kind: 'pain_point_watch',
          title: 'rust-lang/cargo',
          userContextAnchor: 'Initial ongoing anchor',
        },
        evidenceMessageIds: [mBase.id],
        lastEvidenceAtMs: now - 5000,
        episodeKeys: ['ep1'],
      }],
      resolutions: [],
      now: now - 5000,
    })
    expect(baseRes.watchesCreated).toBe(1)
    const baseRow = db.prepare('SELECT id, first_poll_policy FROM watch_items WHERE title = ?')
      .get('rust-lang/cargo') as { id: string; first_poll_policy: string }
    expect(baseRow.first_poll_policy).toBe('baseline_only')

    // Validation strips checkFirstPoll when merging into an existing chat watch
    const existing = listExistingWatchesForChatDream(db, now)
    const validatedMerge = validatePublicWatchPlanWithReason(db, (s) => s, {
      entityKind: 'repo',
      publicSearchQuery: 'rust-lang/cargo',
      title: 'rust-lang/cargo',
      anchor: 'Rewritten criteria',
      watchKind: 'event_prep',
      checkFirstPoll: true,
      mergeIntoWatchId: baseRow.id,
    }, existing)
    expect(validatedMerge.ok).toBe(true)
    if (validatedMerge.ok) {
      expect(validatedMerge.plan.checkFirstPoll).toBeUndefined()
      expect(validatedMerge.plan.mergeIntoWatchId).toBe(baseRow.id)
    }

    // Even if checkFirstPoll: true is forced directly into commitChatFastWatches on merge, DB column remains 'baseline_only'
    const mFollow = addHumanTurn(db, sessionId, 'Follow-up on rust-lang/cargo', now - 1000)
    const mergeRes = commitChatFastWatches(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
    }, {
      watches: [{
        topicKey: 'repo:rust-lang/cargo',
        basis: 'explicit_tracking_request',
        plan: {
          ...planPublicSearch('repo', 'rust-lang/cargo')!,
          kind: 'event_prep',
          title: 'rust-lang/cargo',
          userContextAnchor: 'Updated criteria',
          checkFirstPoll: true,
          mergeIntoWatchId: baseRow.id,
        },
        evidenceMessageIds: [mFollow.id],
        lastEvidenceAtMs: now,
        episodeKeys: ['ep2'],
      }],
      resolutions: [],
      now,
    })
    expect(mergeRes.watchesMerged).toBe(1)
    expect(readWatchRow(db, baseRow.id)?.first_poll_policy).toBe('baseline_only')
  })

  it('exposes full <= 1024 B existingWatches[].anchor previews in Slow & Fast Radar payloads and clips > 1024 B at 1024 B', async () => {
    const dir = tempDir('hch-preview-cap-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 2 * dayMs)
    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    const mSeed = addHumanTurn(db, sessionId, 'Seed two watches', now - dayMs)
    const anchor700 = 'Keep tracking RFC 9901 status: ' + 'A'.repeat(700 - 'Keep tracking RFC 9901 status: '.length)
    const anchor1300 = 'Long legacy anchor start: ' + 'B'.repeat(1300)
    expect(Buffer.byteLength(anchor700, 'utf8')).toBe(700)

    const w700Id = randomUUID()
    const w1300Id = randomUUID()
    const q1 = planPublicSearch('topic', 'RFC 9901')!
    const q2 = planPublicSearch('topic', 'RFC 9902')!
    db.prepare(`
      INSERT INTO watch_items (
        id, source_grant_id, source_object_id, source_object_version, grant_generation,
        kind, title, user_context_anchor, entity_kind, entity_id, query_template,
        resolved_public_query, public_search_query, approval_status, check_interval_ms,
        next_check_at_ms, status, expires_at_ms, created_at_ms, updated_at_ms,
        last_evidence_at_ms, origin, guard_checked_forget_revision
      ) VALUES
      (?, ?, 'chat_msg:s1', '1', ?, 'unanswered_question', 'RFC 9901', ?, ?, ?, ?, ?, ?, 'approved', 1800000, ?, 'watching', ?, ?, ?, ?, 'chat_dream', 0),
      (?, ?, 'chat_msg:s2', '1', ?, 'unanswered_question', 'RFC 9902', ?, ?, ?, ?, ?, ?, 'approved', 1800000, ?, 'watching', ?, ?, ?, ?, 'chat_dream', 0)
    `).run(
      w700Id, grant.id, grant.grantGeneration, JSON.stringify(anchor700), q1.entityKind, q1.entityId, q1.queryTemplate, q1.resolvedPublicQuery, q1.publicSearchQuery ?? null, now, now + 10 * dayMs, now, now, now - dayMs,
      w1300Id, grant.id, grant.grantGeneration, JSON.stringify(anchor1300), q2.entityKind, q2.entityId, q2.queryTemplate, q2.resolvedPublicQuery, q2.publicSearchQuery ?? null, now, now + 10 * dayMs, now, now, now - dayMs - 1000,
    )
    expect(mSeed.id).toBeTruthy()

    const existing = listExistingWatchesForChatDream(db, now)
    const slowPayload = buildChatRadarDreamPayload({
      deps: { vault, now: () => now, shutdown: new AbortController().signal, channel: { async infer() { return '{}' } } },
      semanticDate: '2026-12-18',
      nonEmptyGroups: [],
      visibleCandidates: [],
      existingWatches: existing,
      activeMemory: [],
      recentDismissals: [],
    })
    const slow700 = slowPayload.existingWatches.find((w) => w.id === w700Id)!
    const slow1300 = slowPayload.existingWatches.find((w) => w.id === w1300Id)!
    expect(slow700.anchor).toBe(anchor700)
    expect(Buffer.byteLength(slow1300.anchor, 'utf8')).toBeLessThanOrEqual(watchAnchorMaxBytes)
    expect(Buffer.byteLength(slow1300.anchor, 'utf8')).toBeGreaterThan(320)

    const mFast = addHumanTurn(db, sessionId, 'Check RFC 9901 again', now - 1000)
    let fastSaw700 = ''
    let fastSaw1300 = ''
    const fastRes = await executeChatFastRadar(db, {
      sessionId,
      messages: [{ id: mFast.id, seq: mFast.seq, createdAtMs: mFast.createdAtMs, text: mFast.text }],
    }, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) {
            const input = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)) as {
              existingWatches: Array<{ id: string; anchor: string }>
            }
            fastSaw700 = input.existingWatches.find((w) => w.id === w700Id)?.anchor ?? ''
            fastSaw1300 = input.existingWatches.find((w) => w.id === w1300Id)?.anchor ?? ''
            return JSON.stringify({ decision: 'skip' })
          }
          return JSON.stringify({ watches: [], resolutions: [] })
        },
      },
    })
    expect(fastRes.status).toBe('skipped')
    expect(fastSaw700).toBe(anchor700)
    expect(Buffer.byteLength(fastSaw1300, 'utf8')).toBeLessThanOrEqual(watchAnchorMaxBytes)
    expect(Buffer.byteLength(fastSaw1300, 'utf8')).toBeGreaterThan(320)
  })

  it('replaces anchor cleanly via direct Neon mergeIntoWatchId nomination when <= 1024 B in Slow & Fast Radar, and uses bounded append on partial/2nd-merge/anchor-drift', async () => {
    const dir = tempDir('hch-anchor-replace-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 3 * dayMs)
    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    // 1. Seed a watch with <= 1024 B anchor (520 B) -> Slow Radar direct mergeIntoWatchId replaces cleanly!
    const m1 = addHumanTurn(db, sessionId, 'Track rust-lang/cargo stabilization', now - 2 * dayMs)
    const prior520 = 'Initial cargo intent: alert on stabilization. ' + 'x'.repeat(520 - 'Initial cargo intent: alert on stabilization. '.length)
    const seedRes = commitChatFastWatches(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
    }, {
      watches: [{
        topicKey: 'repo:rust-lang/cargo',
        basis: 'explicit_tracking_request',
        plan: {
          ...planPublicSearch('repo', 'rust-lang/cargo')!,
          kind: 'unanswered_question',
          title: 'rust-lang/cargo',
          userContextAnchor: prior520,
        },
        evidenceMessageIds: [m1.id],
        lastEvidenceAtMs: now - 2 * dayMs,
        episodeKeys: ['ep1'],
      }],
      resolutions: [],
      now: now - 2 * dayMs,
    })
    expect(seedRes.watchesCreated).toBe(1)
    const cargoWatchId = (db.prepare('SELECT id FROM watch_items WHERE entity_id = ?').get('rust-lang/cargo') as { id: string }).id

    const m2 = addHumanTurn(db, sessionId, 'Also alert if cargo adds sparse-index v2', now - hourMs)
    const slowRewritten = 'Alert when rust-lang/cargo stabilizes the feature or ships sparse-index v2; ignore routine bumps.'
    const slowApplied = await runChatRadarDream(db, {
      vault,
      now: () => now - 30 * 60_000,
      shutdown: new AbortController().signal,
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'repo:rust-lang/cargo',
              title: 'rust-lang/cargo',
              anchor: slowRewritten,
              entityKind: 'repo',
              entityId: 'rust-lang/cargo',
              publicSearchQuery: 'rust-lang/cargo',
              basis: 'existing_watch_reinforcement',
              shouldSaveInterestMemory: false,
              shouldTrackPublicWatch: true,
              mergeIntoWatchId: cargoWatchId,
              evidenceMessageIds: [m2.id],
            }],
            resolutions: [],
          })
        },
      },
    })
    expect(slowApplied).toBe(1)
    expect(parseAnchorText(readWatchRow(db, cargoWatchId)!.user_context_anchor)).toBe(slowRewritten)

    // 2. Fast Radar direct mergeIntoWatchId replaces cleanly!
    const m3 = addHumanTurn(db, sessionId, 'Narrow cargo watch to Windows build fixes too', now - 10 * 60_000)
    const fastRewritten = 'Alert on rust-lang/cargo sparse-index v2 or Windows build fixes; ignore routine PR noise.'
    const fastRes = await executeChatFastRadar(db, {
      sessionId,
      messages: [{ id: m3.id, seq: m3.seq, createdAtMs: m3.createdAtMs, text: m3.text }],
    }, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return JSON.stringify({ decision: 'extract' })
          return JSON.stringify({
            watches: [{
              topicKey: 'repo:rust-lang/cargo',
              title: 'rust-lang/cargo',
              anchor: fastRewritten,
              entityKind: 'repo',
              publicSearchQuery: 'rust-lang/cargo',
              basis: 'explicit_tracking_request',
              mergeIntoWatchId: cargoWatchId,
              evidenceMessageIds: [m3.id],
            }],
            resolutions: [],
          })
        },
      },
    })
    expect(fastRes.status).toBe('committed')
    expect(parseAnchorText(readWatchRow(db, cargoWatchId)!.user_context_anchor)).toBe(fastRewritten)

    // 3. 2nd merge of same watch in the same tx falls back to appendWatchAnchorBounded instead of overwriting 1st replace
    const m4 = addHumanTurn(db, sessionId, 'Batch double merge check', now + 1000)
    const existingNow = listExistingWatchesForChatDream(db, now + 1000)
    const previewMap = new Map(existingNow.map((w) => [w.id, w.anchor]))
    const p1 = validatePublicWatchPlanWithReason(db, (s) => s, {
      entityKind: 'repo',
      publicSearchQuery: 'rust-lang/cargo',
      title: 'rust-lang/cargo',
      anchor: 'First merge in tx wins replace',
      mergeIntoWatchId: cargoWatchId,
    }, existingNow, { previewByWatchId: previewMap })
    const p2 = validatePublicWatchPlanWithReason(db, (s) => s, {
      entityKind: 'repo',
      publicSearchQuery: 'rust-lang/cargo',
      title: 'rust-lang/cargo',
      anchor: 'Second merge in tx appends safely',
      mergeIntoWatchId: cargoWatchId,
    }, existingNow, { previewByWatchId: previewMap })
    expect(p1.ok && p2.ok).toBe(true)
    if (p1.ok && p2.ok) {
      expect(p1.plan.anchorRewrite).toBeDefined()
      expect(p2.plan.anchorRewrite).toBeDefined()
      const doubleRes = commitChatFastWatches(db, {
        chatGrantGeneration: grant.grantGeneration,
        forgetRevision: 0,
        decisionRevision: readChatRadarDecisionRevision(db),
      }, {
        watches: [
          { topicKey: 'repo:rust-lang/cargo-1', basis: 'explicit_tracking_request', plan: p1.plan, evidenceMessageIds: [m4.id], lastEvidenceAtMs: now + 1000, episodeKeys: ['ep3'] },
          { topicKey: 'repo:rust-lang/cargo-2', basis: 'explicit_tracking_request', plan: p2.plan, evidenceMessageIds: [m4.id], lastEvidenceAtMs: now + 1000, episodeKeys: ['ep3'] },
        ],
        resolutions: [],
        now: now + 1000,
      })
      expect(doubleRes.watchesMerged).toBe(2)
      expect(parseAnchorText(readWatchRow(db, cargoWatchId)!.user_context_anchor)).toBe(
        'First merge in tx wins replace\nSecond merge in tx appends safely',
      )
    }

    // 4. Partial preview (> 1024 B legacy anchor) falls back to start-preserving bounded append (never replaces!)
    const legacyLongAnchor = 'HEAD_PRESERVED: ' + 'H'.repeat(1150)
    db.prepare('UPDATE watch_items SET user_context_anchor = ? WHERE id = ?').run(JSON.stringify(legacyLongAnchor), cargoWatchId)
    const m5 = addHumanTurn(db, sessionId, 'Another update for long anchor', now + 2000)
    const longExisting = listExistingWatchesForChatDream(db, now + 2000)
    const longPreview = new Map(longExisting.map((w) => [w.id, w.anchor.slice(0, watchAnchorMaxBytes)]))
    const pLong = validatePublicWatchPlanWithReason(db, (s) => s, {
      entityKind: 'repo',
      publicSearchQuery: 'rust-lang/cargo',
      title: 'rust-lang/cargo',
      anchor: 'Fresh criterion line',
      mergeIntoWatchId: cargoWatchId,
    }, longExisting, { previewByWatchId: longPreview })
    expect(pLong.ok).toBe(true)
    if (pLong.ok) {
      expect(pLong.plan.anchorRewrite).toBeUndefined()
      expect(pLong.plan.targetWatchIdentity).toBeDefined()
      commitChatFastWatches(db, {
        chatGrantGeneration: grant.grantGeneration,
        forgetRevision: 0,
        decisionRevision: readChatRadarDecisionRevision(db),
      }, {
        watches: [{ topicKey: 'repo:rust-lang/cargo-long', basis: 'explicit_tracking_request', plan: pLong.plan, evidenceMessageIds: [m5.id], lastEvidenceAtMs: now + 2000, episodeKeys: ['ep4'] }],
        resolutions: [],
        now: now + 2000,
      })
      const afterLong = parseAnchorText(readWatchRow(db, cargoWatchId)!.user_context_anchor)
      expect(Buffer.byteLength(afterLong, 'utf8')).toBeLessThanOrEqual(watchAnchorMaxBytes)
      expect(afterLong.startsWith('HEAD_PRESERVED: ')).toBe(true)
      expect(afterLong).toContain('Fresh criterion line')
    }

    // 5. Concurrent anchor drift (privacy & query identity unchanged) falls back to appendWatchAnchorBounded
    const baseAnchor = 'Concurrent base criterion'
    db.prepare('UPDATE watch_items SET user_context_anchor = ? WHERE id = ?').run(JSON.stringify(baseAnchor), cargoWatchId)
    const driftExisting = listExistingWatchesForChatDream(db, now + 3000)
    const driftPreview = new Map(driftExisting.map((w) => [w.id, w.anchor]))
    const pDrift = validatePublicWatchPlanWithReason(db, (s) => s, {
      entityKind: 'repo',
      publicSearchQuery: 'rust-lang/cargo',
      title: 'rust-lang/cargo',
      anchor: 'New merged criterion',
      mergeIntoWatchId: cargoWatchId,
    }, driftExisting, { previewByWatchId: driftPreview })
    expect(pDrift.ok).toBe(true)
    if (pDrift.ok) {
      expect(pDrift.plan.anchorRewrite).toBeDefined()
      // Concurrent anchor edit happens after snapshot capture:
      db.prepare('UPDATE watch_items SET user_context_anchor = ? WHERE id = ?').run(
        JSON.stringify('Concurrent edit criterion'),
        cargoWatchId,
      )
      commitChatFastWatches(db, {
        chatGrantGeneration: grant.grantGeneration,
        forgetRevision: 0,
        decisionRevision: readChatRadarDecisionRevision(db),
      }, {
        watches: [{ topicKey: 'repo:rust-lang/cargo-drift', basis: 'explicit_tracking_request', plan: pDrift.plan, evidenceMessageIds: [m5.id], lastEvidenceAtMs: now + 3000, episodeKeys: ['ep5'] }],
        resolutions: [],
        now: now + 3000,
      })
      const afterDrift = parseAnchorText(readWatchRow(db, cargoWatchId)!.user_context_anchor)
      expect(afterDrift).toBe('Concurrent edit criterion\nNew merged criterion')
    }

    // 6. Redacted preview mismatch (e.g. secret masked in preview) falls back to appendWatchAnchorBounded
    const secret = 'sk-secret-' + randomBytes(6).toString('hex')
    const anchorWithSecret = `Preserve secret ${secret} criterion`
    db.prepare('UPDATE watch_items SET user_context_anchor = ? WHERE id = ?').run(JSON.stringify(anchorWithSecret), cargoWatchId)
    const redactExisting = listExistingWatchesForChatDream(db, now + 4000)
    const redactedPreview = new Map(redactExisting.map((w) => [w.id, w.anchor.replace(secret, '[已隐藏]')]))
    const pRedacted = validatePublicWatchPlanWithReason(db, (s) => s.replaceAll(secret, '[已隐藏]'), {
      entityKind: 'repo',
      publicSearchQuery: 'rust-lang/cargo',
      title: 'rust-lang/cargo',
      anchor: 'Additional non-secret criterion',
      mergeIntoWatchId: cargoWatchId,
    }, redactExisting, { previewByWatchId: redactedPreview })
    expect(pRedacted.ok).toBe(true)
    if (pRedacted.ok) {
      expect(pRedacted.plan.anchorRewrite).toBeUndefined()
      expect(pRedacted.plan.targetWatchIdentity).toBeDefined()
      commitChatFastWatches(db, {
        chatGrantGeneration: grant.grantGeneration,
        forgetRevision: 0,
        decisionRevision: readChatRadarDecisionRevision(db),
      }, {
        watches: [{ topicKey: 'repo:rust-lang/cargo-redact', basis: 'explicit_tracking_request', plan: pRedacted.plan, evidenceMessageIds: [m5.id], lastEvidenceAtMs: now + 4000, episodeKeys: ['ep6'] }],
        resolutions: [],
        now: now + 4000,
      })
      const afterRedacted = parseAnchorText(readWatchRow(db, cargoWatchId)!.user_context_anchor)
      expect(afterRedacted).toBe(`${anchorWithSecret}\nAdditional non-secret criterion`)
    }
  })

  it('aborts with stale_abort on query-identity drift (even without anchorRewrite) or privacy drift during Slow/Fast Radar inference', async () => {
    const dir = tempDir('hch-stale-abort-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 2 * dayMs)
    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    // Seed a > 1024 B watch so anchorRewrite is undefined, proving P0-4 independent targetWatchIdentity CAS!
    const mSeed = addHumanTurn(db, sessionId, 'Seed tokio-rs/tokio watch', now - dayMs)
    const longAnchor = 'Tokio initial anchor: ' + 'T'.repeat(1100)
    commitChatFastWatches(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
    }, {
      watches: [{
        topicKey: 'repo:tokio-rs/tokio',
        basis: 'explicit_tracking_request',
        plan: {
          ...planPublicSearch('repo', 'tokio-rs/tokio')!,
          kind: 'unanswered_question',
          title: 'tokio-rs/tokio',
          userContextAnchor: longAnchor,
        },
        evidenceMessageIds: [mSeed.id],
        lastEvidenceAtMs: now - dayMs,
        episodeKeys: ['ep1'],
      }],
      resolutions: [],
      now: now - dayMs,
    })
    const tokioWatchId = (db.prepare('SELECT id FROM watch_items WHERE entity_id = ?').get('tokio-rs/tokio') as { id: string }).id
    // Restore > 1024 B anchor directly to simulate legacy long anchor
    db.prepare('UPDATE watch_items SET user_context_anchor = ? WHERE id = ?').run(JSON.stringify(longAnchor), tokioWatchId)

    // A. Query-identity drift during Fast Radar inference -> stale_abort, anchor untouched!
    const mFast = addHumanTurn(db, sessionId, 'Update tokio watch', now - 2000)
    const fastDriftRes = await executeChatFastRadar(db, {
      sessionId,
      messages: [{ id: mFast.id, seq: mFast.seq, createdAtMs: mFast.createdAtMs, text: mFast.text }],
    }, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return JSON.stringify({ decision: 'extract' })
          // Mutate watch query identity mid-inference (simulating concurrent requery)
          db.prepare('UPDATE watch_items SET public_search_query = ? WHERE id = ?').run('tokio-rs/tokio-uring', tokioWatchId)
          return JSON.stringify({
            watches: [{
              topicKey: 'repo:tokio-rs/tokio',
              title: 'tokio-rs/tokio',
              anchor: 'Stale synthesis should not append',
              entityKind: 'repo',
              publicSearchQuery: 'tokio-rs/tokio',
              basis: 'explicit_tracking_request',
              mergeIntoWatchId: tokioWatchId,
              evidenceMessageIds: [mFast.id],
            }],
            resolutions: [],
          })
        },
      },
    })
    expect(fastDriftRes.status).toBe('stale')
    expect(parseAnchorText(readWatchRow(db, tokioWatchId)!.user_context_anchor)).toBe(longAnchor)

    // B. Privacy sweep revision drift during Slow Radar inference -> stale_abort, watermarks NOT advanced, anchor untouched!
    const wmBefore = db.prepare('SELECT radar_dreamed_through_seq FROM memory_review_watermarks WHERE session_id = ?')
      .get(sessionId) as { radar_dreamed_through_seq: number }
    let slowCalls = 0
    const slowDriftApplied = await runChatRadarDream(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      channel: {
        async infer() {
          slowCalls++
          // Mutate privacy sweep revision mid-inference on every attempt
          saveState(db, 'chat_radar_sweep_privacy_revision', String(100 + slowCalls))
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'repo:tokio-rs/tokio',
              title: 'tokio-rs/tokio',
              anchor: 'Stale slow synthesis must abort',
              entityKind: 'repo',
              entityId: 'tokio-rs/tokio',
              publicSearchQuery: 'tokio-rs/tokio',
              basis: 'existing_watch_reinforcement',
              shouldSaveInterestMemory: false,
              shouldTrackPublicWatch: true,
              mergeIntoWatchId: tokioWatchId,
              evidenceMessageIds: [mFast.id],
            }],
            resolutions: [],
          })
        },
      },
    })
    expect(slowCalls).toBe(2)
    expect(slowDriftApplied).toBe(0)
    expect(parseAnchorText(readWatchRow(db, tokioWatchId)!.user_context_anchor)).toBe(longAnchor)
    const wmAfter = db.prepare('SELECT radar_dreamed_through_seq FROM memory_review_watermarks WHERE session_id = ?')
      .get(sessionId) as { radar_dreamed_through_seq: number }
    expect(wmAfter.radar_dreamed_through_seq).toBe(wmBefore.radar_dreamed_through_seq)

    // B2. Query-identity drift in Slow Radar commitChatRadarDream (even when anchorRewrite is undefined) -> stale_abort!
    const corpusForDrift = collectChatDreamCorpus(db, now)
    const tokioTarget = listExistingWatchesForChatDream(db, now).find((w) => w.id === tokioWatchId)!
    expect(tokioTarget).toBeDefined()
    const driftPlan = validatePublicWatchPlanWithReason(db, (s) => s, {
      entityKind: 'repo',
      publicSearchQuery: 'tokio-rs/tokio-uring',
      title: 'tokio-rs/tokio',
      anchor: 'Stale slow identity synthesis',
      mergeIntoWatchId: tokioWatchId,
    }, [tokioTarget])
    expect(driftPlan.ok).toBe(true)
    if (driftPlan.ok) {
      expect(driftPlan.plan.anchorRewrite).toBeUndefined()
      expect(driftPlan.plan.targetWatchIdentity).toBeDefined()
      db.prepare('UPDATE watch_items SET query_template = ?, public_search_query = NULL WHERE id = ?').run('github_latest_release', tokioWatchId)
      const slowIdentityDriftRes = commitChatRadarDream(db, {
        chatGrantGeneration: grant.grantGeneration,
        forgetRevision: 0,
        decisionRevision: readChatRadarDecisionRevision(db),
        memoryRevision: memoryRevision(db),
        groups: corpusForDrift,
      }, {
        candidates: [{
          topicKey: 'repo:tokio-rs/tokio-drift',
          title: 'tokio-rs/tokio',
          anchor: 'Stale slow identity synthesis',
          entityKind: 'repo',
          entityId: 'tokio-rs/tokio',
          publicSearchQuery: 'tokio-rs/tokio-uring',
          basis: 'existing_watch_reinforcement',
          evidenceMessageIds: [mFast.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: driftPlan.plan,
        }],
        memoryEdits: [],
        resolutions: [],
        now,
        redact: (t) => t,
      })
      expect(slowIdentityDriftRes.status).toBe('stale')
      expect(parseAnchorText(readWatchRow(db, tokioWatchId)!.user_context_anchor)).toBe(longAnchor)
    }

    // C. Legacy commitChatRadarDream fixtures omitting optional snapshot.privacyRevision still commit cleanly (GPT P1-7)
    const corpus = collectChatDreamCorpus(db, now)
    const legacyCommit = commitChatRadarDream(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
      memoryRevision: memoryRevision(db),
      groups: corpus,
    }, {
      candidates: [{
        topicKey: 'topic:legacy-fixture',
        title: 'Legacy Fixture Topic',
        anchor: 'Alert on legacy fixture',
        entityKind: 'topic',
        entityId: 'legacy-fixture',
        publicSearchQuery: 'legacy fixture',
        basis: 'explicit_tracking_request',
        evidenceMessageIds: [mFast.id],
        shouldSaveInterestMemory: false,
        shouldTrackPublicWatch: true,
        watchPlan: {
          ...planPublicSearch('topic', 'legacy fixture')!,
          kind: 'unanswered_question',
          title: 'Legacy Fixture Topic',
          userContextAnchor: 'Alert on legacy fixture',
        },
      }],
      memoryEdits: [],
      resolutions: [],
      now,
      redact: (t) => t,
    })
    expect(legacyCommit.status).toBe('committed')
    expect(legacyCommit.watchesCreated).toBe(1)
    expect(readMemory(db).items).toEqual([])
  })

  it('P0-3: beforePrompt fence aborts Slow & Fast Radar BEFORE Neon dispatch on forget/revocation/vault-lock (even when ACP swallows throws into undefined)', async () => {
    const dir = tempDir('hch-p0-3-fence-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 2 * dayMs)
    const m1 = addHumanTurn(db, sessionId, 'Track rust-lang/rust release 1.90', now - hourMs)

    // 1. Slow Radar: privacy sweep drift while queued before Neon client.prompt (ACP swallows beforePrompt throw -> undefined)
    let slowNeonDispatched = 0
    const slowFailureCodes: string[] = []
    const slowOutcomes: Array<{ outcome: string; reason?: string }> = []
    const wmBefore = Number((db.prepare('SELECT radar_dreamed_through_seq FROM memory_review_watermarks WHERE session_id = ?').get(sessionId) as { radar_dreamed_through_seq: number }).radar_dreamed_through_seq)
    const slowPrivacyRes = await runChatRadarDream(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      failureObserver: (d) => slowFailureCodes.push('code' in d ? d.code : d.cause),
      memoryPipelineObserver: (e) => {
        if (e.stage === 'chat_radar_dream') slowOutcomes.push({ outcome: e.outcome, reason: e.reason })
      },
      channel: {
        async infer(_tier, _prompt, _signal, _usage, _lane, options) {
          saveState(db, 'chat_radar_sweep_privacy_revision', '42')
          try {
            options?.beforePrompt?.()
          } catch {
            return undefined
          }
          slowNeonDispatched++
          return '{}'
        },
      },
    })
    expect(slowPrivacyRes).toBe(0)
    expect(slowNeonDispatched).toBe(0)
    expect(slowFailureCodes).toEqual([])
    expect(slowOutcomes).toEqual([{ outcome: 'stale', reason: undefined }])
    const wmAfter = Number((db.prepare('SELECT radar_dreamed_through_seq FROM memory_review_watermarks WHERE session_id = ?').get(sessionId) as { radar_dreamed_through_seq: number }).radar_dreamed_through_seq)
    expect(wmAfter).toBe(wmBefore)

    // 2. Slow Radar: vault lock while queued before Neon client.prompt -> deferred without dispatching Neon
    let slowLocked = false
    const lockableVault: typeof vault = {
      ...vault,
      status: () => (slowLocked ? { status: 'locked' as const, records: [] } : vault.status()),
    }
    const slowVaultRes = await runChatRadarDream(db, {
      vault: lockableVault,
      now: () => now,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, _prompt, _signal, _usage, _lane, options) {
          slowLocked = true
          try {
            options?.beforePrompt?.()
          } catch {
            return undefined
          }
          slowNeonDispatched++
          return '{}'
        },
      },
    })
    expect(slowVaultRes).toBe('deferred')
    expect(slowNeonDispatched).toBe(0)

    // 3. Fast Radar via runChatFastRadarJob: Hydrogen gate passes, then privacy sweep drifts before Neon beforePrompt
    enqueueChatFastRadarJob(db, { sessionId, seqStart: 0, seqEnd: m1.seq, now: now - 500 })
    const job1 = claimChatFastRadarJob(db, now)!
    expect(job1).toBeDefined()
    let fastNeonDispatched = 0
    const fastFailureCodes: string[] = []
    const jobRes1 = await runChatFastRadarJob(db, job1, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      failureObserver: (d) => fastFailureCodes.push('code' in d ? d.code : d.cause),
      channel: {
        async infer(tier, _prompt, _signal, _usage, _lane, options) {
          if (tier === 'hydrogen') {
            options?.beforePrompt?.()
            return JSON.stringify({ decision: 'extract' })
          }
          saveState(db, 'chat_radar_sweep_privacy_revision', '77')
          try {
            options?.beforePrompt?.()
          } catch {
            return undefined
          }
          fastNeonDispatched++
          return '{}'
        },
      },
    })
    expect(jobRes1.status).toBe('stale')
    expect(fastNeonDispatched).toBe(0)
    expect(fastFailureCodes).toEqual([])
    const jobRow1 = db.prepare('SELECT status, retry_count FROM chat_fast_radar_jobs WHERE id = ?').get(job1.id) as { status: string; retry_count: number }
    expect(jobRow1).toEqual({ status: 'pending', retry_count: 0 })

    // 4. Fast Radar: vault lock during Hydrogen gate beforePrompt -> never calls Neon, defers with attempts=0
    const job2 = claimChatFastRadarJob(db, now + 60_000)!
    expect(job2).toBeDefined()
    let fastLocked = false
    const fastLockableVault: typeof vault = {
      ...vault,
      status: () => (fastLocked ? { status: 'locked' as const, records: [] } : vault.status()),
    }
    const jobRes2 = await runChatFastRadarJob(db, job2, {
      vault: fastLockableVault,
      now: () => now + 60_000,
      shutdown: new AbortController().signal,
      channel: {
        async infer(tier, _prompt, _signal, _usage, _lane, options) {
          if (tier === 'hydrogen') {
            fastLocked = true
            try {
              options?.beforePrompt?.()
            } catch {
              return undefined
            }
          }
          fastNeonDispatched++
          return '{}'
        },
      },
    })
    expect(jobRes2.status).toBe('deferred')
    expect(jobRes2.reason).toBe('vault_locked')
    expect(fastNeonDispatched).toBe(0)
    const jobRow2 = db.prepare('SELECT status, retry_count FROM chat_fast_radar_jobs WHERE id = ?').get(job2.id) as { status: string; retry_count: number }
    expect(jobRow2).toEqual({ status: 'pending', retry_count: 0 })

    // 5. Fast Radar via executeChatFastRadar: chat grant paused between Hydrogen gate & Neon beforePrompt -> aborts stale before Neon dispatch
    const execPauseRes = await executeChatFastRadar(db, {
      sessionId,
      messages: [{ id: m1.id, seq: m1.seq, createdAtMs: m1.createdAtMs, text: m1.text }],
    }, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      channel: {
        async infer(tier, _prompt, _signal, _usage, _lane, options) {
          if (tier === 'hydrogen') {
            options?.beforePrompt?.()
            return JSON.stringify({ decision: 'extract' })
          }
          const liveG = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!
          expect(changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action: 'pause', grantGeneration: liveG.grantGeneration }, now + 30)).toBe(true)
          try {
            options?.beforePrompt?.()
          } catch {
            return undefined
          }
          fastNeonDispatched++
          return '{}'
        },
      },
    })
    expect(execPauseRes.status).toBe('stale')
    expect(fastNeonDispatched).toBe(0)

    // 6. Fast & Slow Radar follow-up guard inference (CHAT_FORGET_SWEEP) is ALSO fenced by beforePrompt
    const pausedAgain = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!
    expect(changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action: 'enable', grantGeneration: pausedAgain.grantGeneration }, now + 40)).toBe(true)
    commitMemoryEdits(db, [{ op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Old forgotten topic Z' }], {
      snapshotRevision: memoryRevision(db),
      author: { kind: 'dream' },
      now: now + 45,
      redact: (t) => t,
    })
    const itemId = readMemory(db).items[0]!.id
    expect(itemId).toBeTruthy()
    forgetMemoryItem(db, itemId, now + 46, (t) => t)
    const m2 = addHumanTurn(db, sessionId, 'Track rust-lang/rust 1.91 release', now + 48)

    let fastGuardDispatched = 0
    const fastGuardFenceRes = await executeChatFastRadar(db, {
      sessionId,
      messages: [{ id: m2.id, seq: m2.seq, createdAtMs: m2.createdAtMs, text: m2.text }],
    }, {
      vault,
      now: () => now + 50,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt, _signal, _usage, _lane, options) {
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) {
            options?.beforePrompt?.()
            return JSON.stringify({ decision: 'extract' })
          }
          if (prompt.startsWith('CHAT_FAST_RADAR_EXTRACT')) {
            options?.beforePrompt?.()
            return JSON.stringify({
              watches: [{
                topicKey: 'repo:rust-lang/rust',
                title: 'rust-lang/rust 1.91',
                anchor: 'Alert on 1.91 release',
                entityKind: 'repo',
                publicSearchQuery: 'rust-lang/rust',
                basis: 'explicit_tracking_request',
                evidenceMessageIds: [m2.id],
              }],
              resolutions: [],
            })
          }
          // Follow-up CHAT_FORGET_SWEEP Hydrogen call: drift privacy right before beforePrompt
          saveState(db, 'chat_radar_sweep_privacy_revision', '188')
          try {
            options?.beforePrompt?.()
          } catch {
            return undefined
          }
          fastGuardDispatched++
          return JSON.stringify({ matchedWatchIds: [], matchedCandidateIds: [], matchedExchangeIds: [] })
        },
      },
    })
    expect(fastGuardFenceRes.status).toBe('stale')
    expect(fastGuardDispatched).toBe(0)

    let slowGuardDispatched = 0
    const slowGuardOutcomes: string[] = []
    const slowGuardFenceRes = await runChatRadarDream(db, {
      vault,
      now: () => now + 60,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => {
        if (e.stage === 'chat_radar_dream') slowGuardOutcomes.push(e.outcome)
      },
      channel: {
        async infer(_tier, prompt, _signal, _usage, _lane, options) {
          if (prompt.startsWith('CHAT_RADAR_DREAM')) {
            options?.beforePrompt?.()
            return JSON.stringify({
              candidateUpserts: [{
                topicKey: 'repo:rust-lang/rust',
                title: 'rust-lang/rust 1.91',
                anchor: 'Alert on 1.91 release',
                entityKind: 'repo',
                entityId: 'rust-lang/rust',
                publicSearchQuery: 'rust-lang/rust',
                basis: 'explicit_tracking_request',
                shouldSaveInterestMemory: false,
                shouldTrackPublicWatch: true,
                evidenceMessageIds: [m2.id],
              }],
              resolutions: [],
            })
          }
          // Follow-up CHAT_FORGET_SWEEP Hydrogen call: pause grant right before beforePrompt
          const gLive = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!
          expect(changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action: 'pause', grantGeneration: gLive.grantGeneration }, now + 65)).toBe(true)
          try {
            options?.beforePrompt?.()
          } catch {
            return undefined
          }
          slowGuardDispatched++
          return JSON.stringify({ matchedWatchIds: [], matchedCandidateIds: [], matchedExchangeIds: [] })
        },
      },
    })
    expect(slowGuardFenceRes).toBe(0)
    expect(slowGuardDispatched).toBe(0)
    expect(slowGuardOutcomes).toEqual(['stale'])
  })

  it('P1-4: multiline > 1024 B incoming anchor preserves line boundaries for complete-line dedup and newest evidence suffix on merge while clamping new inserts to 1024 B', async () => {
    const dir = tempDir('hch-p1-4-multiline-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 2 * dayMs)
    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    // Seed an existing watch with > 1024 B multiline anchor so merge falls back to appendWatchAnchorBounded
    const m1 = addHumanTurn(db, sessionId, 'Track rust-lang/rust release blockers', now - dayMs)
    const existingAnchor = [
      'HEAD_LINE_1: Track rust-lang/rust release blockers',
      'DUP_LINE_2: Ignore routine dependency bumps',
      'LONG_PAD: ' + 'P'.repeat(980),
    ].join('\n')
    expect(Buffer.byteLength(existingAnchor, 'utf8')).toBeGreaterThan(watchAnchorMaxBytes)
    const wId = randomUUID()
    const q = planPublicSearch('repo', 'rust-lang/rust')!
    db.prepare(`
      INSERT INTO watch_items (
        id, source_grant_id, source_object_id, source_object_version, grant_generation,
        kind, title, user_context_anchor, entity_kind, entity_id, query_template,
        resolved_public_query, public_search_query, approval_status, check_interval_ms,
        next_check_at_ms, status, expires_at_ms, created_at_ms, updated_at_ms,
        last_evidence_at_ms, origin, guard_checked_forget_revision
      ) VALUES (?, ?, ?, '1', ?, 'unanswered_question', 'rust-lang/rust', ?, ?, ?, ?, ?, ?, 'approved', 1800000, ?, 'watching', ?, ?, ?, ?, 'chat_dream', 0)
    `).run(
      wId, grant.id, `chat_msg:${m1.id}`, grant.grantGeneration, JSON.stringify(existingAnchor),
      q.entityKind, q.entityId, q.queryTemplate, q.resolvedPublicQuery, q.publicSearchQuery ?? null,
      now, now + 10 * dayMs, now, now, now - dayMs,
    )

    // Multiline incoming anchor (> 1024 B) with a duplicate line + filler + newest evidence suffix
    const multilineIncoming = [
      'DUP_LINE_2: Ignore routine dependency bumps',
      'MIDDLE_FILLER: ' + 'M'.repeat(960),
      'NEWEST_EVIDENCE_SUFFIX: Alert on 1.90.0 regression fix',
    ].join('\n')
    expect(Buffer.byteLength(multilineIncoming, 'utf8')).toBeGreaterThan(watchAnchorMaxBytes)

    // 1. validatePublicWatchPlanWithReason preserves line boundaries and does NOT prefix-clamp to 1024 B before merge
    const existing = listExistingWatchesForChatDream(db, now)
    const validated = validatePublicWatchPlanWithReason(db, (s) => s, {
      entityKind: 'repo',
      publicSearchQuery: 'rust-lang/rust',
      title: 'rust-lang/rust',
      anchor: multilineIncoming,
      mergeIntoWatchId: wId,
    }, existing)
    expect(validated.ok).toBe(true)
    if (validated.ok) {
      expect(validated.plan.userContextAnchor).toContain('\n')
      expect(validated.plan.userContextAnchor).toContain('NEWEST_EVIDENCE_SUFFIX: Alert on 1.90.0 regression fix')
    }

    // 2. End-to-end Slow Radar merge stores <= 1024 B, deduplicates DUP_LINE_2, keeps head, and keeps NEWEST_EVIDENCE_SUFFIX!
    const m2 = addHumanTurn(db, sessionId, 'Also alert if 1.90.0 regression fix ships', now - 1000)
    const applied = await runChatRadarDream(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'repo:rust-lang/rust',
              title: 'rust-lang/rust',
              anchor: multilineIncoming,
              entityKind: 'repo',
              entityId: 'rust-lang/rust',
              publicSearchQuery: 'rust-lang/rust',
              basis: 'existing_watch_reinforcement',
              shouldSaveInterestMemory: false,
              shouldTrackPublicWatch: true,
              mergeIntoWatchId: wId,
              evidenceMessageIds: [m2.id],
            }],
            resolutions: [],
          })
        },
      },
    })
    expect(applied).toBe(1)
    const mergedAnchor = parseAnchorText(readWatchRow(db, wId)!.user_context_anchor)
    expect(Buffer.byteLength(mergedAnchor, 'utf8')).toBeLessThanOrEqual(watchAnchorMaxBytes)
    expect(mergedAnchor.startsWith('HEAD_LINE_1: Track rust-lang/rust release blockers')).toBe(true)
    expect(mergedAnchor.match(/DUP_LINE_2: Ignore routine dependency bumps/g)?.length).toBe(1)
    expect(mergedAnchor).toContain('NEWEST_EVIDENCE_SUFFIX: Alert on 1.90.0 regression fix')

    // 3. New watch insert with > 1024 B multiline anchor still clamps stored anchor to <= 1024 B
    const newInsertPlan = validatePublicWatchPlanWithReason(db, (s) => s, {
      entityKind: 'repo',
      publicSearchQuery: 'python/cpython',
      title: 'python/cpython',
      anchor: multilineIncoming,
    }, existing)
    expect(newInsertPlan.ok).toBe(true)
    if (newInsertPlan.ok) {
      const m3 = addHumanTurn(db, sessionId, 'Track python/cpython too', now)
      const insertRes = commitChatFastWatches(db, {
        chatGrantGeneration: grant.grantGeneration,
        forgetRevision: 0,
        decisionRevision: readChatRadarDecisionRevision(db),
      }, {
        watches: [{
          topicKey: 'repo:python/cpython',
          basis: 'explicit_tracking_request',
          plan: newInsertPlan.plan,
          evidenceMessageIds: [m3.id],
          lastEvidenceAtMs: now,
          episodeKeys: ['ep-new'],
        }],
        resolutions: [],
        now,
      })
      expect(insertRes.watchesCreated).toBe(1)
      const cpythonRow = db.prepare('SELECT id FROM watch_items WHERE entity_id = ?').get('python/cpython') as { id: string }
      const storedNewAnchor = parseAnchorText(readWatchRow(db, cpythonRow.id)!.user_context_anchor)
      expect(Buffer.byteLength(storedNewAnchor, 'utf8')).toBeLessThanOrEqual(watchAnchorMaxBytes)
    }
  })
})
