import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ModelTierChannel } from '../src/acp/model-tier-channel.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { claimDream, commitDream, releaseDream } from '../src/db/memory-dream.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { listActiveForgottenGuards } from '../src/db/memory-forget-chain.ts'
import {
  memoryAt,
  memoryRevision,
  readMemory,
  recordHumanMemoryMessage,
  workerMemoryAt,
  workerMemoryPrivacyRevision,
} from '../src/db/memory-items.ts'
import {
  applyObservationCommitOps,
  listVisibleMemoryObservations,
  maxGateObservationsBytes,
  maxMemoryReviewDreamObservations,
  maxVisibleObservationsForGate,
  memoryObservationTtlMs,
} from '../src/db/memory-observations.ts'
import { claimReview, finishReview } from '../src/db/memory-review.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { createSession, insertTimelineMessage } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import type { MemoryPipelineEvent } from '../src/memory-pipeline-telemetry.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { runDream } from '../src/services/memory-dream.ts'
import {
  MemoryGuardVerificationUnavailable,
  reviewWindow,
} from '../src/services/memory-reviewer.ts'

const baseNow = Date.parse('2026-12-18T12:00:00Z')
const hourMs = 3_600_000
const dayMs = 86_400_000
const redact = (s: string) => s

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function createVaults(dir: string) {
  const keysPath = join(dir, 'keys.json')
  writeFileSync(
    keysPath,
    JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
    { mode: 0o600 },
  )
  const unlocked = createVaultStore(dir, keysPath)
  unlocked.write({ recordId: 'rec_1', kind: 'api_credential', bindingHash: 'a'.repeat(64) }, Buffer.from('secret-val', 'utf8'), baseNow)
  const locked = createVaultStore(dir, join(dir, 'missing-keys.json'))
  expect(locked.status().status).toBe('locked')
  return { unlocked, locked }
}

function addHuman(db: ReturnType<typeof openDatabase>, sessionId: string, text: string, createdAtMs: number) {
  const m = insertTimelineMessage(db, {
    id: randomUUID(),
    sessionId,
    role: 'user',
    text,
    turnId: null,
    localId: null,
    attachments: [],
    createdAtMs,
  })
  recordHumanMemoryMessage(db, m.id)
  return m
}

function makeDeps(
  vault: ReturnType<typeof createVaultStore>,
  infer: ModelTierChannel['infer'],
  nowMs = baseNow,
  events?: MemoryPipelineEvent[],
) {
  return {
    now: () => nowMs,
    semanticNow: () => nowMs,
    semanticTimeZone: 'UTC',
    shutdown: new AbortController().signal,
    vault,
    memoryPipelineObserver: events ? (e: MemoryPipelineEvent) => events.push(e) : undefined,
    channel: { infer },
  }
}

describe('Track 2b Wave 1 Lane 1A: Reviewer & Dream Observations Pipeline', () => {
  it('injects Gate pendingObservations (<=8, current session first, <=2048B, after messages) and keeps static prompts single-line', async () => {
    const dir = tempDir('hch-1a-gate-')
    const { unlocked } = createVaults(dir)
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 10 * dayMs)
    const s2 = createSession(db, 'other', baseNow - 9 * dayMs).id
    const mOther = addHuman(db, s2, 'Other session observation source', baseNow - 8 * dayMs)
    const mCurrent = addHuman(db, s1, 'Current session observation source', baseNow - 7 * dayMs)

    // Seed 9 other-session observations (more recent updatedAtMs) + 2 current-session observations (slightly older)
    // plus 1 huge observation that would exceed 2048 B if included with everything else.
    transaction(db, () => {
      const ops = [
        ...Array.from({ length: 9 }, (_, i) => ({
          op: 'propose' as const,
          opId: `other-${i}`,
          origin: 'review' as const,
          kind: 'preference' as const,
          bucket: 'user' as const,
          draftFact: `Other session pref ${i} ` + 'x'.repeat(220),
          scopeNote: null,
          sourceMessageIds: [mOther.id],
          rawSourceMessageIds: [mOther.id],
        })),
        {
          op: 'propose' as const,
          opId: 'cur-0',
          origin: 'review' as const,
          kind: 'preference' as const,
          bucket: 'user' as const,
          draftFact: 'Current session prefers dark mode',
          scopeNote: 'In all editors',
          sourceMessageIds: [mCurrent.id],
          rawSourceMessageIds: [mCurrent.id],
        },
        {
          op: 'propose' as const,
          opId: 'cur-1',
          origin: 'review' as const,
          kind: 'habit' as const,
          bucket: 'user' as const,
          draftFact: 'Current session runs vitest before commit',
          scopeNote: null,
          sourceMessageIds: [mCurrent.id],
          rawSourceMessageIds: [mCurrent.id],
        },
      ]
      applyObservationCommitOps(db, {
        ops,
        dispositions: [],
        visibleObservationIds: new Set(),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - 2 * dayMs,
        redact,
      })
    })

    const mWin = addHuman(db, s1, 'Also I always prefer dark mode everywhere', baseNow - hourMs)
    const window = claimReview(db, s1, baseNow, 'consolidate')!
    expect(window.provisionalObservations.length).toBeGreaterThanOrEqual(2)

    let capturedGatePrefix = ''
    let capturedGatePayloadKeys: string[] = []
    let capturedGateObs: Array<{ kind: string; draftFact: string }> = []
    let capturedNeonPrefix = ''
    let capturedNeonPayload: { provisionalObservations?: Array<Record<string, unknown>> } = {}

    await reviewWindow(db, window, makeDeps(unlocked, async (tier, prompt) => {
      const nlIdx = prompt.indexOf('\n')
      expect(nlIdx).toBeGreaterThan(0)
      const prefix = prompt.slice(0, nlIdx)
      const rawJson = prompt.slice(nlIdx + 1)
      expect(rawJson).not.toContain('\n')
      if (tier === 'hydrogen') {
        capturedGatePrefix = prefix
        const parsed = JSON.parse(rawJson) as {
          messages: unknown[]
          pendingObservations?: Array<{ kind: string; draftFact: string }>
        }
        capturedGatePayloadKeys = Object.keys(parsed)
        capturedGateObs = parsed.pendingObservations ?? []
        return '{"decision":"distill"}'
      }
      capturedNeonPrefix = prefix
      capturedNeonPayload = JSON.parse(rawJson) as typeof capturedNeonPayload
      return '{"operations":[],"observations":[]}'
    }))

    expect(capturedGatePrefix).not.toContain('\n')
    expect(capturedNeonPrefix).not.toContain('\n')
    // pendingObservations appears strictly AFTER messages
    expect(capturedGatePayloadKeys.indexOf('pendingObservations')).toBeGreaterThan(capturedGatePayloadKeys.indexOf('messages'))
    expect(capturedGateObs.length).toBeGreaterThanOrEqual(2)
    expect(capturedGateObs.length).toBeLessThanOrEqual(maxVisibleObservationsForGate)
    expect(Buffer.byteLength(JSON.stringify(capturedGateObs))).toBeLessThanOrEqual(maxGateObservationsBytes)
    // Current session observations prioritized first
    expect(capturedGateObs.slice(0, 2).map((o) => o.draftFact).sort()).toEqual([
      'Current session prefers dark mode',
      'Current session runs vitest before commit',
    ])
    // Neon projection NEVER includes sourceMessageIds
    expect(capturedNeonPayload.provisionalObservations?.length).toBeGreaterThanOrEqual(2)
    for (const obs of capturedNeonPayload.provisionalObservations!) {
      expect('sourceMessageIds' in obs).toBe(false)
      expect('id' in obs).toBe(true)
    }
  })

  it('completes Reviewer propose -> corroborate -> promote (add, replace, reinforce) with full [old, new] source preservation and cache isolation', async () => {
    const dir = tempDir('hch-1a-rev-flow-')
    const { unlocked } = createVaults(dir)
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 10 * dayMs)
    const s2 = createSession(db, 'Second Session', baseNow - 8 * dayMs).id

    // Seed an existing active item u1 to test promote(replace) and u2 to test promote(reinforce)
    const mSeed = addHuman(db, s1, 'Seed messages', baseNow - 9 * dayMs)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'preference', content: 'Uses npm for JS packages', sourceMessageIds: [mSeed.id] },
      { op: 'add', bucket: 'user', category: 'preference', content: 'Likes green tea', sourceMessageIds: [mSeed.id] },
    ], { snapshotRevision: 1, now: baseNow - 9 * dayMs, redact, author: { kind: 'router' } })
    db.prepare('UPDATE memory_review_watermarks SET reviewed_through_seq = ? WHERE session_id = ?').run(mSeed.seq, s1)

    const revBeforeObs = memoryRevision(db)
    const privBeforeObs = workerMemoryPrivacyRevision(db)
    const snapBeforeObs = readMemory(db).items.map((i) => i.content)

    // Window 1: propose 2 observations (one preference to add/replace, one preference to reinforce)
    const m1 = addHuman(db, s1, 'Actually switching to pnpm now; also green tea helps focus', baseNow - 5 * dayMs)
    const w1 = claimReview(db, s1, baseNow - 5 * dayMs, 'consolidate')!
    const events1: MemoryPipelineEvent[] = []
    const applied1 = await reviewWindow(db, w1, makeDeps(unlocked, async (tier) => {
      if (tier === 'hydrogen') return '{"decision":"distill"}'
      return JSON.stringify({
        operations: [],
        observations: [
          {
            op: 'propose',
            kind: 'preference',
            draftFact: 'Prefers pnpm over npm',
            scopeNote: 'For JS/TS projects',
            sourceMessageIds: [m1.id],
          },
          {
            op: 'propose',
            kind: 'preference',
            draftFact: 'Drinks green tea for focus',
            sourceMessageIds: [m1.id],
          },
        ],
      })
    }, baseNow - 5 * dayMs, events1))
    expect(applied1).toBe(0)
    expect(events1[0]).toMatchObject({ stage: 'memory_review', outcome: 'committed', observationsProposed: 2 })
    // Propose MUST NOT touch memoryRevision, readMemory(), workerMemoryAt(), or workerMemoryPrivacyRevision()
    expect(memoryRevision(db)).toBe(revBeforeObs)
    expect(workerMemoryPrivacyRevision(db)).toBe(privBeforeObs)
    expect(readMemory(db).items.map((i) => i.content)).toEqual(snapBeforeObs)
    expect(workerMemoryAt(db, revBeforeObs).map((i) => i.content)).toEqual(snapBeforeObs)

    const visibleAfterPropose = listVisibleMemoryObservations(db, baseNow - 4 * dayMs)
    expect(visibleAfterPropose).toHaveLength(2)
    const obsPnpm = visibleAfterPropose.find((o) => o.draftFact === 'Prefers pnpm over npm')!
    const obsTea = visibleAfterPropose.find((o) => o.draftFact === 'Drinks green tea for focus')!

    // Window 2: corroborate obsPnpm with duplicate old ID fails; with fresh m2 succeeds & leaves revision untouched
    const m2 = addHuman(db, s1, 'Confirmed pnpm works great in monorepos', baseNow - 3 * dayMs)
    const w2 = claimReview(db, s1, baseNow - 3 * dayMs, 'consolidate')!
    const events2: MemoryPipelineEvent[] = []
    const applied2 = await reviewWindow(db, w2, makeDeps(unlocked, async (tier) => {
      if (tier === 'hydrogen') return '{"decision":"distill"}'
      return JSON.stringify({
        operations: [],
        observations: [
          // Duplicate old ID only -> rejected!
          { op: 'corroborate', observationId: obsTea.id, sourceMessageIds: [m1.id] },
          // Fresh m2 -> accepted!
          { op: 'corroborate', observationId: obsPnpm.id, draftFact: 'Prefers pnpm in monorepos', sourceMessageIds: [m2.id] },
        ],
      })
    }, baseNow - 3 * dayMs, events2))
    expect(applied2).toBe(0)
    expect(events2[0]).toMatchObject({ stage: 'memory_review', outcome: 'committed', observationsCorroborated: 1 })
    expect(events2[0]!.drops?.review_invalid_source_ids).toBeGreaterThanOrEqual(1)
    expect(memoryRevision(db)).toBe(revBeforeObs)

    const obsPnpmUpdated = listVisibleMemoryObservations(db, baseNow - 2 * dayMs).find((o) => o.id === obsPnpm.id)!
    expect(obsPnpmUpdated.sourceMessageIds).toEqual([m1.id, m2.id])
    expect(obsPnpmUpdated.draftFact).toBe('Prefers pnpm in monorepos')

    // Window 3: cross-window promote(replace u1) for obsPnpm AND promote(reinforce u2) for obsTea across s2
    const m3 = addHuman(db, s2, 'Using pnpm everywhere now and having green tea again', baseNow - hourMs)
    const w3 = claimReview(db, s2, baseNow - hourMs, 'consolidate')!
    const u2Before = readMemory(db).items.find((i) => i.handle === 'u2')!
    const events3: MemoryPipelineEvent[] = []
    const applied3 = await reviewWindow(db, w3, makeDeps(unlocked, async (tier) => {
      if (tier === 'hydrogen') return '{"decision":"distill"}'
      return JSON.stringify({
        operations: [],
        observations: [
          {
            op: 'promote',
            observationId: obsPnpm.id,
            memoryOp: 'replace',
            targets: ['u1'],
            content: 'Prefers pnpm over npm in monorepos',
            sourceMessageIds: [m3.id],
          },
          {
            op: 'promote',
            observationId: obsTea.id,
            memoryOp: 'reinforce',
            targets: ['u2'],
            sourceMessageIds: [m3.id],
          },
        ],
      })
    }, baseNow - hourMs, events3))

    expect(applied3).toBe(1) // replace increments applied; reinforce does not
    expect(events3[0]).toMatchObject({
      stage: 'memory_review',
      outcome: 'committed',
      appliedCount: 1,
      memoriesReinforced: 1,
      observationsPromoted: 2,
    })

    const finalMem = readMemory(db)
    const replacedItem = finalMem.items.find((i) => i.content === 'Prefers pnpm over npm in monorepos')!
    expect(replacedItem).toBeDefined()
    // Full cross-window sources [m1, m2, m3] preserved in memory_item_sources!
    const replacedSources = (db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ?').all(replacedItem.id) as Array<{ message_id: string }>)
      .map((r) => r.message_id)
      .sort()
    expect(replacedSources).toEqual([m1.id, m2.id, m3.id].sort())

    // Reinforced item u2 has [mSeed, m1, m3] sources and untouched updatedAtMs
    const u2After = finalMem.items.find((i) => i.id === u2Before.id)!
    expect(u2After.updatedAtMs).toBe(u2Before.updatedAtMs)
    const teaSources = (db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ?').all(u2After.id) as Array<{ message_id: string }>)
      .map((r) => r.message_id)
      .sort()
    expect(teaSources).toEqual([mSeed.id, m1.id, m3.id].sort())

    // Both observations are now promoted and plaintext-wiped
    expect(listVisibleMemoryObservations(db, baseNow)).toEqual([])
    const rows = db.prepare('SELECT id, status, draft_fact, scope_note, source_message_ids_json, promoted_item_id FROM memory_observations')
      .all() as Array<{ id: string; status: string; draft_fact: string; scope_note: string | null; source_message_ids_json: string; promoted_item_id: string }>
    expect(rows).toEqual(expect.arrayContaining([
      { id: obsPnpm.id, status: 'promoted', draft_fact: '', scope_note: null, source_message_ids_json: '[]', promoted_item_id: replacedItem.id },
      { id: obsTea.id, status: 'promoted', draft_fact: '', scope_note: null, source_message_ids_json: '[]', promoted_item_id: u2After.id },
    ]))
  })

  it('enforces habit distinctSessionCount >= 2 and non-habit restraint across Reviewer & Dream, and supports Dream propose/corroborate/promote', async () => {
    const dir = tempDir('hch-1a-dream-')
    const { unlocked } = createVaults(dir)
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 10 * dayMs)
    const s2 = createSession(db, 'Second Session', baseNow - 9 * dayMs).id

    const m1 = addHuman(db, s1, 'Runs 5k every morning', baseNow - 8 * dayMs)
    const m1b = addHuman(db, s1, 'Ran 5k again today', baseNow - 7 * dayMs)
    const m2 = addHuman(db, s2, 'Also finished my morning 5k run', baseNow - 6 * dayMs)

    // Seed 1 habit (s1 only) and 1 preference (s1 only)
    transaction(db, () => {
      applyObservationCommitOps(db, {
        ops: [
          {
            op: 'propose',
            opId: 'p-habit',
            origin: 'review',
            kind: 'habit',
            bucket: 'user',
            draftFact: 'Runs 5km every morning',
            scopeNote: null,
            sourceMessageIds: [m1.id],
            rawSourceMessageIds: [m1.id],
          },
          {
            op: 'propose',
            opId: 'p-pref',
            origin: 'review',
            kind: 'preference',
            bucket: 'user',
            draftFact: 'Prefers dark terminal themes',
            scopeNote: null,
            sourceMessageIds: [m1.id],
            rawSourceMessageIds: [m1.id],
          },
        ],
        dispositions: [],
        visibleObservationIds: new Set(),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - 7 * dayMs,
        redact,
      })
    })
    const visible1 = listVisibleMemoryObservations(db, baseNow - 6 * dayMs)
    const habitObs = visible1.find((o) => o.kind === 'habit')!
    const prefObs = visible1.find((o) => o.kind === 'preference')!

    // Mark s1 reviewed up to m1b, s2 reviewed up to m2
    db.prepare('UPDATE memory_review_watermarks SET reviewed_through_seq = ? WHERE session_id = ?').run(m1b.seq, s1)
    db.prepare('UPDATE memory_review_watermarks SET reviewed_through_seq = ? WHERE session_id = ?').run(m2.seq, s2)

    // Attempt 1 in Dream:
    // - promote habitObs using ONLY s1 message m1b (distinctSessions = 1 < 2) -> rejected!
    // - promote prefObs with NO fresh message and distinctSessions = 1 -> rejected!
    // - propose a new ongoing_fact from m2 -> accepted!
    const events1: MemoryPipelineEvent[] = []
    let dreamPromptLine = ''
    let dreamPayload: { provisionalObservations?: unknown[] } = {}
    const res1 = await runDream(db, makeDeps(unlocked, async (_tier, prompt) => {
      const nlIdx = prompt.indexOf('\n')
      dreamPromptLine = prompt.slice(0, nlIdx)
      dreamPayload = JSON.parse(prompt.slice(nlIdx + 1)) as typeof dreamPayload
      return JSON.stringify({
        operations: [],
        observations: [
          { op: 'promote', observationId: habitObs.id, memoryOp: 'add', sourceMessageIds: [m1b.id] },
          { op: 'promote', observationId: prefObs.id, memoryOp: 'add' },
          { op: 'propose', kind: 'ongoing_fact', draftFact: 'Migrating database to SQLite', sourceMessageIds: [m2.id] },
        ],
      })
    }, baseNow - 5 * dayMs, events1))

    expect(dreamPromptLine).not.toContain('\n')
    expect(dreamPromptLine).toContain('provisionalObservations')
    expect(dreamPayload.provisionalObservations).toHaveLength(2)
    expect(res1).toBe(0)
    expect(readMemory(db).items).toEqual([])
    expect(events1[0]).toMatchObject({ stage: 'memory_dream', outcome: 'committed', observationsProposed: 1 })
    expect(events1[0]!.drops?.review_invalid_source_ids).toBe(2)

    // Now add fresh s2 message and run Dream again: cross-session habit promotion with m2 succeeds and preserves [m1, m2]!
    const m3 = addHuman(db, s2, 'Morning 5k run done', baseNow - 2 * dayMs)
    db.prepare('UPDATE memory_review_watermarks SET reviewed_through_seq = ? WHERE session_id = ?').run(m3.seq, s2)
    const events2: MemoryPipelineEvent[] = []
    const res2 = await runDream(db, makeDeps(unlocked, async () => JSON.stringify({
      operations: [],
      observations: [
        { op: 'promote', observationId: habitObs.id, memoryOp: 'add', sourceMessageIds: [m3.id] },
      ],
    }), baseNow - dayMs, events2))

    expect(res2).toBe(1)
    expect(events2[0]).toMatchObject({ stage: 'memory_dream', outcome: 'committed', appliedCount: 1, observationsPromoted: 1 })
    const promotedItem = readMemory(db).items.find((i) => i.content === 'Runs 5km every morning')!
    expect(promotedItem).toBeDefined()
    const habitSources = (db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ?').all(promotedItem.id) as Array<{ message_id: string }>)
      .map((r) => r.message_id)
      .sort()
    expect(habitSources).toEqual([m1.id, m3.id].sort())
  })

  it('keeps observation provisional on budget_exceeded / fact_key_conflict and marks promoted + relinks on exact_content same-bucket duplicate', async () => {
    const dir = tempDir('hch-1a-disp-')
    const { unlocked } = createVaults(dir)
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 10 * dayMs)
    const s2 = createSession(db, 's2', baseNow - 9 * dayMs).id
    const m1 = addHuman(db, s1, 'Prefers black coffee', baseNow - 8 * dayMs)
    const m2 = addHuman(db, s2, 'Still drinks black coffee', baseNow - 7 * dayMs)

    // Pre-populate active memory u1 with explicit factKey 'coffee_pref' and different content
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'user',
      category: 'preference',
      factKey: 'coffee_pref',
      content: 'Prefers espresso shots',
      sourceMessageIds: [m1.id],
    }], { snapshotRevision: 1, now: baseNow - 8 * dayMs, redact, author: { kind: 'router' } })

    transaction(db, () => {
      applyObservationCommitOps(db, {
        ops: [{
          op: 'propose',
          opId: 'p1',
          origin: 'review',
          kind: 'preference',
          bucket: 'user',
          draftFact: 'Prefers black coffee',
          scopeNote: null,
          sourceMessageIds: [m1.id],
          rawSourceMessageIds: [m1.id],
        }],
        dispositions: [],
        visibleObservationIds: new Set(),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - 7 * dayMs,
        redact,
      })
    })
    const obs = listVisibleMemoryObservations(db, baseNow - 6 * dayMs)[0]!

    // 1. fact_key_conflict via factKey='coffee_pref' -> keeps observation provisional!
    const wConflict = claimReview(db, s2, baseNow - 6 * dayMs, 'consolidate')!
    const appliedConflict = await reviewWindow(db, wConflict, makeDeps(unlocked, async (tier) => {
      if (tier === 'hydrogen') return '{"decision":"distill"}'
      return JSON.stringify({
        operations: [],
        observations: [{
          op: 'promote',
          observationId: obs.id,
          memoryOp: 'add',
          factKey: 'coffee_pref',
          sourceMessageIds: [m2.id],
        }],
      })
    }, baseNow - 6 * dayMs))
    expect(appliedConflict).toBe(0)
    expect(listVisibleMemoryObservations(db, baseNow - 5 * dayMs).map((o) => o.id)).toEqual([obs.id])

    // 2. Now add exact_content memory in same bucket, then promote obs -> relinks [m1, m3] without bumping memoryRevision and marks promoted!
    const m3 = addHuman(db, s2, 'Yes black coffee every day', baseNow - 4 * dayMs)
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'user',
      category: 'preference',
      content: 'Prefers black coffee',
      sourceMessageIds: [m3.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow - 4 * dayMs, redact, author: { kind: 'router' } })
    const revBeforeExact = memoryRevision(db)
    const coffeeItem = readMemory(db).items.find((i) => i.content === 'Prefers black coffee')!

    const wExact = claimReview(db, s2, baseNow - 3 * dayMs, 'consolidate')!
    const eventsExact: MemoryPipelineEvent[] = []
    const appliedExact = await reviewWindow(db, wExact, makeDeps(unlocked, async (tier) => {
      if (tier === 'hydrogen') return '{"decision":"distill"}'
      return JSON.stringify({
        operations: [],
        observations: [{
          op: 'promote',
          observationId: obs.id,
          memoryOp: 'add',
          sourceMessageIds: [m3.id],
        }],
      })
    }, baseNow - 3 * dayMs, eventsExact))

    expect(appliedExact).toBe(0)
    expect(memoryRevision(db)).toBe(revBeforeExact)
    expect(eventsExact[0]).toMatchObject({ stage: 'memory_review', outcome: 'committed', observationsPromoted: 1 })
    expect(listVisibleMemoryObservations(db, baseNow)).toEqual([])
    const linked = (db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ?').all(coffeeItem.id) as Array<{ message_id: string }>)
      .map((r) => r.message_id)
      .sort()
    expect(linked).toEqual([m1.id, m3.id].sort())
  })

  it('enforces P0 #3 pre-write CAS and concurrent forget fence across claim and commit', async () => {
    const dir = tempDir('hch-1a-cas-')
    const { unlocked } = createVaults(dir)
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 10 * dayMs)
    const s2 = createSession(db, 's2', baseNow - 9 * dayMs).id
    const m1 = addHuman(db, s1, 'Prefers Rust for CLI tools', baseNow - 8 * dayMs)
    const m2 = addHuman(db, s2, 'Confirmed Rust for CLIs', baseNow - 7 * dayMs)

    transaction(db, () => {
      applyObservationCommitOps(db, {
        ops: [{
          op: 'propose',
          opId: 'p1',
          origin: 'review',
          kind: 'preference',
          bucket: 'user',
          draftFact: 'Prefers Rust for CLI tools',
          scopeNote: null,
          sourceMessageIds: [m1.id],
          rawSourceMessageIds: [m1.id],
        }],
        dispositions: [],
        visibleObservationIds: new Set(),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - 7 * dayMs,
        redact,
      })
    })
    const obs = listVisibleMemoryObservations(db, baseNow - 6 * dayMs)[0]!

    // Case A: Mid-flight expiration/erasure of observation between claimReview and finishReview
    const w = claimReview(db, s2, baseNow - 5 * dayMs, 'consolidate')!
    const casResult = await reviewWindow(db, w, makeDeps(unlocked, async (tier) => {
      if (tier === 'hydrogen') return '{"decision":"distill"}'
      // Mutate observation mid-inference so updated_at_ms & status drift
      db.prepare(`UPDATE memory_observations SET status = 'expired', draft_fact = '', scope_note = NULL,
        source_message_ids_json = '[]', session_ids_json = '[]', episode_keys_json = '[]' WHERE id = ?`).run(obs.id)
      return JSON.stringify({
        operations: [],
        observations: [{ op: 'promote', observationId: obs.id, memoryOp: 'add', sourceMessageIds: [m2.id] }],
      })
    }, baseNow - 5 * dayMs))
    expect(casResult).toBe(0)
    expect(readMemory(db).items).toEqual([])

    // Case B: Concurrent forget between claimDream and commitDream aborts with 'retry' and leaves observations & watermarks untouched
    const m3 = addHuman(db, s1, 'Seed active item', baseNow - 4 * dayMs)
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'user',
      category: 'preference',
      content: 'Unrelated active item',
      sourceMessageIds: [m3.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow - 4 * dayMs, redact, author: { kind: 'router' } })
    db.prepare('UPDATE memory_review_watermarks SET reviewed_through_seq = ? WHERE session_id = ?').run(m3.seq, s1)
    db.prepare('UPDATE memory_review_watermarks SET dreamed_through_seq = 0 WHERE session_id = ?').run(s1)

    const dreamSnap = claimDream(db, baseNow - 3 * dayMs)!
    forgetMemoryItem(db, 'u1', baseNow - 3 * dayMs + 10_000)
    const m4 = addHuman(db, s1, 'Should not be proposed after concurrent forget', baseNow - 3 * dayMs + 20_000)
    const dreamRetry = commitDream(db, dreamSnap, [], baseNow - 3 * dayMs + 30_000, redact, undefined, {
      observationOps: [{
        op: 'propose',
        opId: 'p-stale',
        origin: 'dream',
        kind: 'preference',
        bucket: 'user',
        draftFact: 'Should not be proposed after concurrent forget',
        scopeNote: null,
        sourceMessageIds: [m4.id],
        rawSourceMessageIds: [m4.id],
      }],
    })
    releaseDream(db, dreamSnap.token)
    expect(dreamRetry).toBe('retry')
    expect(listVisibleMemoryObservations(db, baseNow)).toEqual([])
    expect(db.prepare('SELECT dreamed_through_seq FROM memory_review_watermarks WHERE session_id = ?').get(s1)?.dreamed_through_seq).toBe(0)
  })

  it('handles Reviewer explicit forget(obsId) solo and mixed, builds guards for draft_fact & scope_note, blocks same-batch derived writes, and excludes tombstones from memoryAt()', async () => {
    const dir = tempDir('hch-1a-forget-')
    const { unlocked } = createVaults(dir)
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 10 * dayMs)
    const m1 = addHuman(db, s1, 'I drink espresso at midnight', baseNow - 8 * dayMs)
    const m2 = addHuman(db, s1, 'Also I use Neovim', baseNow - 7 * dayMs)

    transaction(db, () => {
      applyObservationCommitOps(db, {
        ops: [
          {
            op: 'propose',
            opId: 'p1',
            origin: 'review',
            kind: 'preference',
            bucket: 'user',
            draftFact: 'Drinks espresso shots',
            scopeNote: 'Only at BlueMountain Cafe after midnight',
            sourceMessageIds: [m1.id],
            rawSourceMessageIds: [m1.id],
          },
          {
            op: 'propose',
            opId: 'p2',
            origin: 'review',
            kind: 'preference',
            bucket: 'user',
            draftFact: 'Uses Neovim editor',
            scopeNote: 'With LazyVim config',
            sourceMessageIds: [m2.id],
            rawSourceMessageIds: [m2.id],
          },
        ],
        dispositions: [],
        visibleObservationIds: new Set(),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - 6 * dayMs,
        redact,
      })
    })
    const [obs1, obs2] = listVisibleMemoryObservations(db, baseNow - 5 * dayMs)
    const obsEspresso = obs1!.draftFact.includes('espresso') ? obs1! : obs2!
    const obsNeovim = obs1!.draftFact.includes('Neovim') ? obs1! : obs2!

    // 1. Solo forget(obsEspresso) with empty regular memory ops + blocked same-batch derived add/propose of scopeNote!
    const mForget = addHuman(db, s1, 'Forget that I drink espresso at BlueMountain Cafe after midnight', baseNow - 4 * dayMs)
    const revBeforeSolo = memoryRevision(db)
    const wSolo = claimReview(db, s1, baseNow - 4 * dayMs, 'consolidate')!
    const appliedSolo = await reviewWindow(db, wSolo, makeDeps(unlocked, async (tier) => {
      if (tier === 'hydrogen') return '{"decision":"distill"}'
      if (tier === 'neon') {
        return JSON.stringify({
          operations: [
            { op: 'forget', targets: [obsEspresso.id] },
            // Same-batch derived add reintroducing scopeNote -> MUST be blocked!
            { op: 'add', bucket: 'user', category: 'preference', content: 'Only at BlueMountain Cafe after midnight', sourceMessageIds: [mForget.id] },
          ],
          observations: [
            // Same-batch derived propose reintroducing draftFact -> MUST be blocked!
            { op: 'propose', kind: 'preference', draftFact: 'Drinks espresso shots', sourceMessageIds: [mForget.id] },
          ],
        })
      }
      return JSON.stringify({ results: [{ index: 0, matchedGuardIds: [] }] })
    }, baseNow - 4 * dayMs))

    expect(appliedSolo).toBe(1)
    expect(memoryRevision(db)).toBe(revBeforeSolo + 1)
    const tombRow = db.prepare(`SELECT created_revision, retired_revision, status, content FROM memory_items WHERE fact_key = ?`)
      .get(`forgotten_obs:${obsEspresso.id}`) as { created_revision: number; retired_revision: number; status: string; content: string }
    expect(tombRow).toEqual({
      created_revision: revBeforeSolo,
      retired_revision: revBeforeSolo + 1,
      status: 'forgotten',
      content: '[forgotten]',
    })
    for (const r of [0, tombRow.created_revision, tombRow.retired_revision]) {
      expect(memoryAt(db, r)).toEqual([])
      expect(workerMemoryAt(db, r)).toEqual([])
    }
    const guards = listActiveForgottenGuards(db, 'user').map((g) => g.redactedGuardText)
    expect(guards).toEqual(expect.arrayContaining(['Drinks espresso shots', 'Only at BlueMountain Cafe after midnight']))
    // Unrelated obsNeovim remains provisional in DB (needs sweep certification for new forgetRevision before becoming visible again)
    expect(db.prepare('SELECT status FROM memory_observations WHERE id = ?').get(obsNeovim.id)?.status).toBe('provisional')
    db.prepare('UPDATE memory_observations SET guard_checked_forget_revision = ? WHERE id = ?').run(latestForgetRev(db), obsNeovim.id)
    expect(listVisibleMemoryObservations(db, baseNow - 3 * dayMs).map((o) => o.id)).toEqual([obsNeovim.id])

    // 2. Mixed forget(obsNeovim) + unrelated valid add in the same batch
    const mMix = addHuman(db, s1, 'Forget Neovim, remember I use Zed now', baseNow - 2 * dayMs)
    const wMix = claimReview(db, s1, baseNow - 2 * dayMs, 'consolidate')!
    const appliedMix = await reviewWindow(db, wMix, makeDeps(unlocked, async (tier, prompt) => {
      if (tier === 'hydrogen') {
        if (prompt.startsWith('You are a backend memory unlearning safety verifier.')) {
          return JSON.stringify({ results: [{ index: 0, matchedGuardIds: [] }] })
        }
        return '{"decision":"distill"}'
      }
      return JSON.stringify({
        operations: [
          { op: 'forget', targets: [obsNeovim.id] },
          { op: 'add', bucket: 'user', category: 'preference', content: 'Uses Zed editor', sourceMessageIds: [mMix.id] },
        ],
      })
    }, baseNow - 2 * dayMs))
    expect(appliedMix).toBe(2)
    expect(readMemory(db).items.map((i) => i.content)).toEqual(['Uses Zed editor'])
    expect(listVisibleMemoryObservations(db, baseNow)).toEqual([])
  })

  it('enforces bidirectional promote guard consistency and defers cleanly on MemoryGuardVerificationUnavailable without bumping invalid_replies', async () => {
    const dir = tempDir('hch-1a-guard-def-')
    const { unlocked, locked } = createVaults(dir)
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 10 * dayMs)
    const s2 = createSession(db, 's2', baseNow - 9 * dayMs).id
    const m1 = addHuman(db, s1, 'Secret preference', baseNow - 8 * dayMs)
    const m2 = addHuman(db, s2, 'Confirms preference', baseNow - 7 * dayMs)

    // Seed forgotten guard matching scopeNote of obs1
    const mGuard = addHuman(db, s1, 'Lives in Shibuya', baseNow - 9 * dayMs)
    commitMemoryEdits(db, [{ op: 'add', bucket: 'user', category: 'user_profile', content: 'Lives in Shibuya', sourceMessageIds: [mGuard.id] }], {
      snapshotRevision: 1, now: baseNow - 9 * dayMs, redact, author: { kind: 'router' },
    })
    forgetMemoryItem(db, 'u1', baseNow - 9 * dayMs)
    db.prepare('UPDATE memory_review_watermarks SET reviewed_through_seq = ? WHERE session_id = ?').run(mGuard.seq, s1)

    transaction(db, () => {
      applyObservationCommitOps(db, {
        ops: [{
          op: 'propose',
          opId: 'p1',
          origin: 'review',
          kind: 'preference',
          bucket: 'user',
          draftFact: 'Likes cozy cafes',
          scopeNote: 'In central Shibuya',
          sourceMessageIds: [m1.id],
          rawSourceMessageIds: [m1.id],
        }],
        dispositions: [],
        visibleObservationIds: new Set(),
        snapshotForgetRevision: latestForgetRev(db),
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - 7 * dayMs,
        redact,
      })
    })
    const obs = listVisibleMemoryObservations(db, baseNow - 6 * dayMs)[0]!

    // 1. Locked vault during observation guard check defers cleanly without bumping invalid_replies or advancing watermark
    const wLocked = claimReview(db, s2, baseNow - 6 * dayMs, 'consolidate')!
    let lockNow = false
    const vaultProxy = {
      status: () => (lockNow ? locked.status() : unlocked.status()),
      withSecrets: unlocked.withSecrets.bind(unlocked),
    } as unknown as ReturnType<typeof createVaultStore>
    const lockEvents: MemoryPipelineEvent[] = []

    await expect(reviewWindow(db, wLocked, makeDeps(vaultProxy, async (tier) => {
      if (tier === 'hydrogen') return '{"decision":"distill"}'
      lockNow = true
      return JSON.stringify({
        operations: [],
        observations: [{ op: 'propose', kind: 'preference', draftFact: 'Prefers matchas', sourceMessageIds: [m2.id] }],
      })
    }, baseNow - 6 * dayMs, lockEvents))).rejects.toBeInstanceOf(MemoryGuardVerificationUnavailable)

    expect(lockEvents[0]).toMatchObject({ stage: 'memory_review', outcome: 'deferred', reason: 'verification_deferred', stopReason: 'deferred' })
    expect(db.prepare('SELECT status, invalid_replies FROM memory_review_jobs WHERE id = ?').get(wLocked.job.id))
      .toEqual({ status: 'pending', invalid_replies: 0 })

    // 2. Bidirectional promote guard consistency: guard blocks obs via scopeNote -> BOTH promote obs op AND synthesized promoteMemoryEdit are dropped!
    const wBidirectional = claimReview(db, s2, baseNow - 5 * dayMs, 'consolidate')!
    const guardCalls: string[] = []
    const appliedBi = await reviewWindow(db, wBidirectional, makeDeps(unlocked, async (tier, prompt) => {
      if (tier === 'hydrogen') {
        if (prompt.startsWith('You are a backend memory unlearning safety verifier.')) {
          guardCalls.push(prompt)
          // Block candidate containing 'In central Shibuya' (from filterGuardedObservationOps), allow 'Likes cozy cafes' if checked alone
          const payload = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as {
            guards: Array<{ id: string }>
            candidates: Array<{ index: number; content: string }>
          }
          return JSON.stringify({
            results: payload.candidates.map((c) => ({
              index: c.index,
              matchedGuardIds: c.content.includes('Shibuya') ? [payload.guards[0]!.id] : [],
            })),
          })
        }
        return '{"decision":"distill"}'
      }
      return JSON.stringify({
        operations: [],
        observations: [{
          op: 'promote',
          observationId: obs.id,
          memoryOp: 'add',
          content: 'Likes cozy cafes',
          sourceMessageIds: [m2.id],
        }],
      })
    }, baseNow - 5 * dayMs))

    expect(guardCalls.length).toBeGreaterThanOrEqual(1)
    expect(appliedBi).toBe(0)
    expect(readMemory(db).items).toEqual([])
    expect(listVisibleMemoryObservations(db, baseNow - 4 * dayMs).map((o) => o.id)).toEqual([obs.id])

    // 3. Dream MemoryGuardVerificationUnavailable defers cleanly without advancing dream watermark
    db.prepare('UPDATE memory_review_watermarks SET reviewed_through_seq = ? WHERE session_id = ?').run(m2.seq, s2)
    const dreamEvents: MemoryPipelineEvent[] = []
    await expect(runDream(db, makeDeps(unlocked, async (tier, prompt) => {
      if (tier === 'hydrogen' && prompt.startsWith('You are a backend memory unlearning safety verifier.')) {
        return 'INVALID_JSON'
      }
      return JSON.stringify({
        operations: [],
        observations: [{ op: 'propose', kind: 'preference', draftFact: 'Prefers Uji matcha', sourceMessageIds: [m2.id] }],
      })
    }, baseNow - 3 * dayMs, dreamEvents))).rejects.toBeInstanceOf(MemoryGuardVerificationUnavailable)
    expect(dreamEvents[0]).toMatchObject({ stage: 'memory_dream', outcome: 'deferred', reason: 'verification_deferred' })
    expect(db.prepare('SELECT dreamed_through_seq FROM memory_review_watermarks WHERE session_id = ?').get(s2)?.dreamed_through_seq).toBe(0)
  })

  it('expires 30d TTL observations on claim and enforces review+dream pool quota <= 20 without changing memoryRevision', async () => {
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 40 * dayMs)
    const mOld = addHuman(db, s1, 'Old message', baseNow - 40 * dayMs)
    const rev0 = memoryRevision(db)

    transaction(db, () => {
      for (let i = 0; i < 22; i++) {
        applyObservationCommitOps(db, {
          ops: [{
            op: 'propose',
            opId: `p-${i}`,
            origin: i % 2 === 0 ? 'review' : 'dream',
            kind: 'preference',
            bucket: 'user',
            draftFact: `Pool pref ${i}`,
            scopeNote: null,
            sourceMessageIds: [mOld.id],
            rawSourceMessageIds: [mOld.id],
          }],
          dispositions: [],
          visibleObservationIds: new Set(),
          snapshotForgetRevision: 0,
          sameBatchForgottenMessageIds: new Set(),
          sameBatchForgetDigests: new Set(),
          now: baseNow - 35 * dayMs + i * 1000,
          redact,
        })
      }
    })
    expect(listVisibleMemoryObservations(db, baseNow - 34 * dayMs, { limit: 30 })).toHaveLength(maxMemoryReviewDreamObservations)
    expect(memoryRevision(db)).toBe(rev0)

    // Claiming review past 30d TTL expires all stale observations inside claimReview tx
    const mNew = addHuman(db, s1, 'Fresh message', baseNow)
    const claimed = claimReview(db, s1, baseNow + memoryObservationTtlMs, 'consolidate')!
    expect(claimed.provisionalObservations).toEqual([])
    expect(memoryRevision(db)).toBe(rev0)
    expect(mNew.id).toBeTruthy()
  })

  it('P0: mixed explicit forget of a memory item AND a provisional observation sharing a source preserves observation tombstone, scope_note guard, and extra source cascade', async () => {
    const dir = tempDir('hch-1a-mixed-forget-')
    const { unlocked } = createVaults(dir)
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 10 * dayMs)
    const s2 = createSession(db, 's2', baseNow - 9 * dayMs).id
    const mShared = addHuman(db, s1, 'Shared message mentioning Kyoto trip and oat milk', baseNow - 8 * dayMs)
    const mExtra = addHuman(db, s1, 'Extra unique source for oat milk observation', baseNow - 7 * dayMs)
    const mForgetReq = addHuman(db, s2, 'Forget both Kyoto trip and the oat milk observation', baseNow - 6 * dayMs)

    // 1. Active memory item citing mShared
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'memory',
      category: 'ongoing_fact',
      content: 'Planning autumn trip to Kyoto',
      sourceMessageIds: [mShared.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow - 8 * dayMs, redact, author: { kind: 'router' } })
    const memItem = readMemory(db).items[0]!

    // 2. Provisional observation citing [mShared, mExtra] with an independent scope_note, plus a second observation citing ONLY mExtra
    transaction(db, () => {
      applyObservationCommitOps(db, {
        ops: [
          {
            op: 'propose',
            opId: 'p-obs',
            origin: 'review',
            kind: 'preference',
            bucket: 'user',
            draftFact: 'Drinks iced oat milk lattes',
            scopeNote: 'At Kurasu Cafe near Shijo',
            sourceMessageIds: [mShared.id, mExtra.id],
            rawSourceMessageIds: [mShared.id, mExtra.id],
          },
          {
            op: 'propose',
            opId: 'p-bystander',
            origin: 'dream',
            kind: 'habit',
            bucket: 'user',
            draftFact: 'Takes morning walks along Kamogawa',
            scopeNote: null,
            sourceMessageIds: [mExtra.id],
            rawSourceMessageIds: [mExtra.id],
          },
        ],
        dispositions: [],
        visibleObservationIds: new Set(),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - 7 * dayMs,
        redact,
      })
    })
    const visible = listVisibleMemoryObservations(db, baseNow - 6 * dayMs)
    const targetObs = visible.find((o) => o.draftFact === 'Drinks iced oat milk lattes')!
    const bystanderObs = visible.find((o) => o.draftFact === 'Takes morning walks along Kamogawa')!

    // 3. Single Reviewer batch explicitly forgets BOTH memItem (handle) AND targetObs (id)
    const w = claimReview(db, s2, baseNow - 5 * dayMs, 'consolidate')!
    const applied = await reviewWindow(db, w, makeDeps(unlocked, async (tier) => {
      if (tier === 'hydrogen') return '{"decision":"distill"}'
      return JSON.stringify({
        operations: [
          { op: 'forget', targets: [memItem.handle!, targetObs.id] },
        ],
        observations: [],
      })
    }, baseNow - 5 * dayMs))

    expect(applied).toBe(2)
    expect(readMemory(db).items).toEqual([])
    expect(mForgetReq.id).toBeTruthy()

    // Independent observation tombstone MUST exist with created_revision = retired_revision - 1
    const tomb = db.prepare("SELECT status, created_revision, retired_revision, handle FROM memory_items WHERE fact_key = ?")
      .get(`forgotten_obs:${targetObs.id}`) as { status: string; created_revision: number; retired_revision: number; handle: string | null } | undefined
    expect(tomb).toBeDefined()
    expect(tomb!.status).toBe('forgotten')
    expect(tomb!.handle).toBeNull()
    expect(tomb!.retired_revision).toBe(tomb!.created_revision + 1)

    // BOTH memory item guard AND observation draft_fact + scope_note guards MUST be persisted
    const allGuards = listActiveForgottenGuards(db).map((g) => g.redactedGuardText)
    expect(allGuards).toEqual(expect.arrayContaining([
      'Planning autumn trip to Kyoto',
      'Drinks iced oat milk lattes',
      'At Kurasu Cafe near Shijo',
    ]))

    // Extra unique source message mExtra MUST be propagated into the combined cascade (wiping bystanderObs!)
    expect(db.prepare('SELECT status, draft_fact FROM memory_observations WHERE id = ?').get(bystanderObs.id)).toEqual({
      status: 'forgotten',
      draft_fact: '',
    })
    expect(listVisibleMemoryObservations(db, baseNow)).toEqual([])
  })
})

function latestForgetRev(db: ReturnType<typeof openDatabase>) {
  return Number((db.prepare("SELECT max(revision) AS r FROM memory_events WHERE op = 'forget'").get() as { r: number | null })?.r ?? 0)
}
