import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { changeAmbientGrant } from '../src/db/ambient.ts'
import { CHAT_AMBIENT_GRANT_ID } from '../src/db/migration-chat-dream-radar.ts'
import { openDatabase } from '../src/db/database.ts'
import { claimDream, commitDream, releaseDream } from '../src/db/memory-dream.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { memoryRevision, readMemory, recordHumanMemoryMessage } from '../src/db/memory-items.ts'
import { claimReview, finishReview } from '../src/db/memory-review.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { createSession, insertTimelineMessage } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import type { MemoryPipelineEvent } from '../src/memory-pipeline-telemetry.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { createMemoryCoordinator } from '../src/services/memory-coordinator.ts'
import { runDream } from '../src/services/memory-dream.ts'
import { MemoryGuardVerificationUnavailable, reviewWindow } from '../src/services/memory-reviewer.ts'

type Db = ReturnType<typeof openDatabase>
const now = Date.UTC(2026, 11, 16)
const redact = (text: string) => text
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function addUserMessage(db: Db, sessionId: string, text: string, at = now, reviewed = false) {
  const msg = insertTimelineMessage(db, {
    id: randomUUID(),
    sessionId,
    role: 'user',
    text,
    turnId: null,
    localId: null,
    attachments: [],
    createdAtMs: at,
  })
  recordHumanMemoryMessage(db, msg.id)
  if (reviewed) {
    db.prepare('UPDATE memory_review_watermarks SET reviewed_through_seq = ? WHERE session_id = ?').run(msg.seq, sessionId)
  }
  return msg
}

function seedForgottenGuard(db: Db, sessionId: string, secretText: string, at = now - 50_000) {
  const msg = addUserMessage(db, sessionId, secretText, at, true)
  commitMemoryEdits(db, [{
    op: 'add',
    bucket: 'user',
    category: 'user_profile',
    content: secretText,
    sourceMessageIds: [msg.id],
  }], {
    snapshotRevision: memoryRevision(db),
    now: at + 1,
    redact,
    author: { kind: 'router', sourceMessageId: msg.id },
  })
  forgetMemoryItem(db, 'u1', at + 2)
  return msg
}

function createUnlockedVault(dir: string) {
  const keysPath = join(dir, 'vault.keys')
  writeFileSync(keysPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
  const vault = createVaultStore(dir, keysPath)
  vault.write({ recordId: 'rec_1', kind: 'api_credential', bindingHash: 'a'.repeat(64) }, Buffer.from('vault-secret-val', 'utf8'), now)
  return vault
}

afterEach(() => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Lane 2A: guard deferral, reinforce, and rawSourceMessageIds preservation', () => {
  it('isolates MemoryGuardVerificationUnavailable in reviewWindow across all 4 causes without incrementing invalid_replies, skipping, or advancing watermark', async () => {
    const dir = makeTempDir('guard-def-review-')
    const unlockedVault = createUnlockedVault(dir)
    const lockedVault = createVaultStore(dir, join(dir, 'missing.keys'))
    expect(lockedVault.status().status).toBe('locked')

    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - 100_000)
    seedForgottenGuard(db, sessionId, 'Secret code Crimson-9', now - 60_000)
    const mWin = addUserMessage(db, sessionId, 'I prefer using vitest for unit tests.', now - 10_000, false)
    const beforeWatermark = Number(
      db.prepare('SELECT reviewed_through_seq FROM memory_review_watermarks WHERE session_id = ?').get(sessionId)?.reviewed_through_seq,
    )

    const validNeonReply = JSON.stringify({
      operations: [{
        op: 'add',
        bucket: 'user',
        category: 'preference',
        content: 'Prefers vitest for unit tests',
        sourceMessageIds: [mWin.id],
      }],
    })

    // 1. Locked vault (triggered mid-review when guard verification checks vault status)
    {
      const events: MemoryPipelineEvent[] = []
      const window = claimReview(db, sessionId, now, 'consolidate')!
      let vaultLocked = false
      const vaultProxy = {
        status: () => (vaultLocked ? lockedVault.status() : unlockedVault.status()),
        withSecrets: unlockedVault.withSecrets.bind(unlockedVault),
      } as unknown as ReturnType<typeof createVaultStore>

      await expect(reviewWindow(db, window, {
        now: () => now,
        shutdown: new AbortController().signal,
        vault: vaultProxy,
        memoryPipelineObserver: (e) => events.push(e),
        channel: {
          async infer(tier) {
            if (tier === 'hydrogen') return '{"decision":"distill"}'
            vaultLocked = true
            return validNeonReply
          },
        },
      })).rejects.toSatisfy(
        (err: unknown) => err instanceof MemoryGuardVerificationUnavailable && err.causeKind === 'vault_locked',
      )
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        stage: 'memory_review',
        outcome: 'deferred',
        reason: 'verification_deferred',
        stopReason: 'deferred',
        sessionId,
        drops: { guard_verification_unavailable: 1 },
      })
    }

    // 2. Unreadable redacted guard (3 consecutive attempts MUST NOT increment invalid_replies or skip window)
    for (let attempt = 0; attempt < 3; attempt++) {
      const events: MemoryPipelineEvent[] = []
      const window = claimReview(db, sessionId, now + attempt + 10, 'consolidate')!
      await expect(reviewWindow(db, window, {
        now: () => now + attempt + 10,
        shutdown: new AbortController().signal,
        vault: unlockedVault,
        credentials: ['Secret code Crimson-9'],
        memoryPipelineObserver: (e) => events.push(e),
        channel: {
          async infer(tier) {
            if (tier === 'hydrogen') return '{"decision":"distill"}'
            return validNeonReply
          },
        },
      })).rejects.toSatisfy(
        (err: unknown) => err instanceof MemoryGuardVerificationUnavailable && err.causeKind === 'guard_unreadable',
      )
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        stage: 'memory_review',
        outcome: 'deferred',
        reason: 'verification_deferred',
        stopReason: 'deferred',
        drops: { guard_verification_unavailable: 1 },
      })
    }

    // 3. Guard invalid reply (3 consecutive attempts MUST NOT increment invalid_replies or skip window)
    for (let attempt = 0; attempt < 3; attempt++) {
      const events: MemoryPipelineEvent[] = []
      const window = claimReview(db, sessionId, now + attempt + 20, 'consolidate')!
      await expect(reviewWindow(db, window, {
        now: () => now + attempt + 20,
        shutdown: new AbortController().signal,
        vault: unlockedVault,
        memoryPipelineObserver: (e) => events.push(e),
        channel: {
          async infer(tier, prompt) {
            if (tier === 'hydrogen') {
              if (prompt.startsWith('You are a backend memory unlearning safety verifier.')) {
                return 'NOT_VALID_JSON'
              }
              return '{"decision":"distill"}'
            }
            return validNeonReply
          },
        },
      })).rejects.toSatisfy(
        (err: unknown) => err instanceof MemoryGuardVerificationUnavailable && err.causeKind === 'guard_invalid_reply',
      )
      expect(events[0]).toMatchObject({
        stage: 'memory_review',
        outcome: 'deferred',
        reason: 'verification_deferred',
        stopReason: 'deferred',
        drops: { guard_verification_unavailable: 1 },
      })
    }

    // 4. Guard model unavailable -> stopReason: 'unavailable'
    {
      const events: MemoryPipelineEvent[] = []
      const window = claimReview(db, sessionId, now + 30, 'consolidate')!
      await expect(reviewWindow(db, window, {
        now: () => now + 30,
        shutdown: new AbortController().signal,
        vault: unlockedVault,
        memoryPipelineObserver: (e) => events.push(e),
        channel: {
          async infer(tier, prompt) {
            if (tier === 'hydrogen') {
              if (prompt.startsWith('You are a backend memory unlearning safety verifier.')) {
                return undefined
              }
              return '{"decision":"distill"}'
            }
            return validNeonReply
          },
        },
      })).rejects.toSatisfy(
        (err: unknown) => err instanceof MemoryGuardVerificationUnavailable && err.causeKind === 'guard_model_unavailable',
      )
      expect(events[0]).toMatchObject({
        stage: 'memory_review',
        outcome: 'deferred',
        reason: 'verification_deferred',
        stopReason: 'unavailable',
        drops: { guard_verification_unavailable: 1 },
      })
    }

    // After 8 guard deferrals: job is still pending, invalid_replies === 0, watermark unchanged!
    expect(db.prepare('SELECT status, invalid_replies, lease_until_ms FROM memory_review_jobs WHERE session_id = ?').get(sessionId))
      .toEqual({ status: 'pending', invalid_replies: 0, lease_until_ms: null })
    expect(
      db.prepare('SELECT reviewed_through_seq FROM memory_review_watermarks WHERE session_id = ?').get(sessionId)?.reviewed_through_seq,
    ).toBe(beforeWatermark)
    expect(readMemory(db).items).toEqual([])
  })

  it('halts memory-coordinator tickIdle on review guard deferral without running Dream/Radar, and propagates in manual consolidate()', async () => {
    const dir = makeTempDir('guard-def-coord-review-')
    const vault = createUnlockedVault(dir)
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - 2_000_000)
    changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action: 'enable', grantGeneration: 1 }, now - 1_900_000)
    seedForgottenGuard(db, sessionId, 'Secret project Obsidian', now - 1_800_000)
    // Add 15 reviewed messages so Dream & Chat Radar would both be due if review didn't halt!
    for (let i = 0; i < 15; i++) {
      addUserMessage(db, sessionId, `Reviewed background message ${i}`, now - 1_500_000 + i * 100, true)
    }
    const mWin = addUserMessage(db, sessionId, 'Always format SQL keywords in uppercase.', now - 950_000, false)

    let dreamCalls = 0
    let radarCalls = 0
    let allowGuardPass = false
    const coordinator = createMemoryCoordinator(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      isIdle: () => true,
      publish() {},
      channel: {
        async infer(tier, prompt) {
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return '{"decision":"skip"}'
          if (prompt.startsWith('CHAT_RADAR_DREAM')) {
            radarCalls++
            return '{"candidateUpserts":[],"resolutions":[]}'
          }
          if (prompt.startsWith('You are a backend memory unlearning safety verifier.')) {
            if (!allowGuardPass) return undefined
            return JSON.stringify({ results: [{ index: 0, matchedGuardIds: [] }] })
          }
          if (tier === 'hydrogen') return '{"decision":"distill"}'
          if (prompt.includes('Orient:')) {
            dreamCalls++
            return '{"operations":[]}'
          }
          return JSON.stringify({
            operations: [{
              op: 'add',
              bucket: 'user',
              category: 'response_style',
              content: 'Format SQL keywords in uppercase',
              sourceMessageIds: [mWin.id],
            }],
          })
        },
      },
    })

    try {
      const idleRes = await coordinator.tickIdle()
      expect(idleRes.result.stopReason).toBe('unavailable')
      expect(dreamCalls).toBe(0)
      expect(radarCalls).toBe(0)
      expect(db.prepare('SELECT status, invalid_replies FROM memory_review_jobs WHERE session_id = ?').get(sessionId))
        .toEqual({ status: 'pending', invalid_replies: 0 })

      // Manual consolidate() must NOT drop MemoryGuardVerificationUnavailable silently or misclassify it as InvalidMemoryReply
      await expect(coordinator.consolidate()).rejects.toSatisfy(
        (err: unknown) => err instanceof MemoryGuardVerificationUnavailable && err.causeKind === 'guard_model_unavailable',
      )
      expect(dreamCalls).toBe(0)
      expect(radarCalls).toBe(0)

      // Once guard succeeds, tickIdle finishes review cleanly!
      allowGuardPass = true
      const okRes = await coordinator.tickIdle()
      expect(okRes.result.stopReason).toBe('done')
      expect(okRes.result.applied).toBe(1)
      expect(readMemory(db).items.map(i => i.content)).toEqual(['Format SQL keywords in uppercase'])
    } finally {
      await coordinator.close()
    }
  })

  it('isolates MemoryGuardVerificationUnavailable in runDream without advancing dreamed_through_seq and halts coordinator before Radar', async () => {
    const dir = makeTempDir('guard-def-dream-')
    const vault = createUnlockedVault(dir)
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - 2_000_000)
    changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action: 'enable', grantGeneration: 1 }, now - 1_900_000)
    seedForgottenGuard(db, sessionId, 'Secret code Amber-4', now - 1_800_000)
    const m1 = addUserMessage(db, sessionId, 'Remind me of TypeScript strict mode.', now - 1_500_000, true)
    for (let i = 0; i < 15; i++) {
      addUserMessage(db, sessionId, `Extra reviewed turn ${i}`, now - 1_400_000 + i * 10, true)
    }

    const beforeDreamSeq = Number(
      db.prepare('SELECT dreamed_through_seq FROM memory_review_watermarks WHERE session_id = ?').get(sessionId)?.dreamed_through_seq,
    )
    expect(beforeDreamSeq).toBe(0)

    // Direct runDream deferral test
    const dreamEvents: MemoryPipelineEvent[] = []
    await expect(runDream(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => dreamEvents.push(e),
      channel: {
        async infer(tier, prompt) {
          if (tier === 'hydrogen' && prompt.startsWith('You are a backend memory unlearning safety verifier.')) {
            return 'MALFORMED_GUARD_JSON'
          }
          return JSON.stringify({
            operations: [{
              op: 'add',
              bucket: 'user',
              category: 'preference',
              content: 'Uses TypeScript strict mode',
              sourceMessageIds: [m1.id],
            }],
          })
        },
      },
    })).rejects.toSatisfy(
      (err: unknown) => err instanceof MemoryGuardVerificationUnavailable && err.causeKind === 'guard_invalid_reply',
    )

    expect(dreamEvents).toHaveLength(1)
    expect(dreamEvents[0]).toMatchObject({
      stage: 'memory_dream',
      outcome: 'deferred',
      reason: 'verification_deferred',
      stopReason: 'deferred',
      drops: { guard_verification_unavailable: 1 },
    })
    expect(
      db.prepare('SELECT dreamed_through_seq FROM memory_review_watermarks WHERE session_id = ?').get(sessionId)?.dreamed_through_seq,
    ).toBe(beforeDreamSeq)
    // Lease was released cleanly so claimDream succeeds immediately
    const leaseCheck = claimDream(db, now)!
    expect(leaseCheck).toBeDefined()
    releaseDream(db, leaseCheck.token)

    // Coordinator tickIdle() & consolidate(): Dream guard failure halts BEFORE Chat Radar Dream and preserves stopReason!
    let radarCalls = 0
    let dreamGuardMode: 'unavailable' | 'invalid_reply' = 'unavailable'
    const coordinator = createMemoryCoordinator(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      isIdle: () => true,
      publish() {},
      channel: {
        async infer(tier, prompt) {
          if (prompt.startsWith('CHAT_RADAR_DREAM')) {
            radarCalls++
            return '{"candidateUpserts":[],"resolutions":[]}'
          }
          if (tier === 'hydrogen' && prompt.startsWith('You are a backend memory unlearning safety verifier.')) {
            return dreamGuardMode === 'unavailable' ? undefined : 'NOT_JSON'
          }
          return JSON.stringify({
            operations: [{
              op: 'add',
              bucket: 'user',
              category: 'preference',
              content: 'Uses TypeScript strict mode',
              sourceMessageIds: [m1.id],
            }],
          })
        },
      },
    })

    try {
      const tickUnavailable = await coordinator.tickIdle()
      expect(tickUnavailable.result.dream).toBe('deferred')
      expect(tickUnavailable.result.stopReason).toBe('unavailable')
      expect(tickUnavailable.result.chatRadar).toBe('idle')
      expect(radarCalls).toBe(0)

      dreamGuardMode = 'invalid_reply'
      const manualDeferred = await coordinator.consolidate()
      expect(manualDeferred.result.dream).toBe('deferred')
      expect(manualDeferred.result.stopReason).toBe('deferred')
      expect(manualDeferred.result.chatRadar).toBe('idle')
      expect(radarCalls).toBe(0)
      expect(
        db.prepare('SELECT dreamed_through_seq FROM memory_review_watermarks WHERE session_id = ?').get(sessionId)?.dreamed_through_seq,
      ).toBe(beforeDreamSeq)
    } finally {
      await coordinator.close()
    }
  })

  it('supports op=reinforce end-to-end in reviewWindow and runDream, leaving memory_revision and updated_at_ms untouched and emitting memoriesReinforced', async () => {
    const dir = makeTempDir('guard-def-reinforce-')
    const vault = createUnlockedVault(dir)
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, now - 50_000)
    const s2 = createSession(db, 'second', now - 40_000).id
    const mSeed = addUserMessage(db, s1, 'I always drink black coffee.', now - 30_000, true)
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'user',
      category: 'preference',
      content: 'Drinks black coffee',
      sourceMessageIds: [mSeed.id],
    }], {
      snapshotRevision: memoryRevision(db),
      now: now - 25_000,
      redact,
      author: { kind: 'router', sourceMessageId: mSeed.id },
    })

    const itemBefore = db.prepare('SELECT id, handle, updated_at_ms FROM memory_items WHERE handle = ?').get('u1') as {
      id: string
      handle: string
      updated_at_ms: number
    }
    const revBefore = memoryRevision(db)
    const eventsBefore = Number(db.prepare('SELECT count(*) AS n FROM memory_events').get()?.n)

    // 1. reviewWindow reinforce
    const mReview = addUserMessage(db, s1, 'Black coffee again this morning.', now - 10_000, false)
    const window = claimReview(db, s1, now, 'consolidate')!
    const reviewEvents: MemoryPipelineEvent[] = []
    const reviewApplied = await reviewWindow(db, window, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => reviewEvents.push(e),
      channel: {
        async infer(tier, prompt) {
          if (tier === 'hydrogen') return '{"decision":"distill"}'
          expect(prompt).toContain('reinforce')
          return JSON.stringify({
            operations: [{
              op: 'reinforce',
              bucket: 'user',
              targets: ['u1'],
              sourceMessageIds: [mReview.id],
            }],
          })
        },
      },
    })

    expect(reviewApplied).toBe(0)
    expect(memoryRevision(db)).toBe(revBefore)
    expect(Number(db.prepare('SELECT count(*) AS n FROM memory_events').get()?.n)).toBe(eventsBefore)
    expect(db.prepare('SELECT updated_at_ms FROM memory_items WHERE id = ?').get(itemBefore.id)?.updated_at_ms).toBe(itemBefore.updated_at_ms)
    expect(db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ? ORDER BY message_id').all(itemBefore.id))
      .toEqual([{ message_id: mSeed.id }, { message_id: mReview.id }].sort((a, b) => a.message_id.localeCompare(b.message_id)))
    expect(reviewEvents[0]).toMatchObject({
      stage: 'memory_review',
      outcome: 'committed',
      appliedCount: 0,
      memoriesReinforced: 1,
      watermarksAdvanced: 1,
    })

    // 2. runDream reinforce across another session
    const mDream = addUserMessage(db, s2, 'Still sticking to black coffee only.', now - 5_000, true)
    const dreamEvents: MemoryPipelineEvent[] = []
    const dreamApplied = await runDream(db, {
      vault,
      now: () => now + 100,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => dreamEvents.push(e),
      channel: {
        async infer(_tier, prompt) {
          expect(prompt).toContain('reinforce')
          return JSON.stringify({
            operations: [{
              op: 'reinforce',
              targets: ['u1'],
              sourceMessageIds: [mDream.id],
            }],
          })
        },
      },
    })

    expect(dreamApplied).toBe(0)
    expect(memoryRevision(db)).toBe(revBefore)
    expect(Number(db.prepare('SELECT count(*) AS n FROM memory_events').get()?.n)).toBe(eventsBefore)
    expect(db.prepare('SELECT updated_at_ms FROM memory_items WHERE id = ?').get(itemBefore.id)?.updated_at_ms).toBe(itemBefore.updated_at_ms)
    expect(db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ? ORDER BY message_id').all(itemBefore.id))
      .toEqual([
        { message_id: mSeed.id },
        { message_id: mReview.id },
        { message_id: mDream.id },
      ].sort((a, b) => a.message_id.localeCompare(b.message_id)))
    expect(dreamEvents[0]).toMatchObject({
      stage: 'memory_dream',
      outcome: 'committed',
      appliedCount: 0,
      memoriesReinforced: 1,
      watermarksAdvanced: 2,
    })
  })

  it('P0 #1: preserves rawSourceMessageIds before window/session filtering so forgotten out-of-window IDs reject the entire edit with guard_blocked', async () => {
    const dir = makeTempDir('guard-def-p0-1-')
    const vault = createUnlockedVault(dir)
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, now - 50_000)
    const s2 = createSession(db, 'other-session', now - 45_000).id

    // Forgotten message in s1 (prior window, already watermarked) and active target to test replace/reinforce too
    const mForgotten = seedForgottenGuard(db, s1, 'Forgotten project Falcon', now - 40_000)
    const mActiveSeed = addUserMessage(db, s1, 'Prefers dark mode in editor.', now - 30_000, true)
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'user',
      category: 'preference',
      content: 'Prefers dark mode in editor',
      sourceMessageIds: [mActiveSeed.id],
    }], {
      snapshotRevision: memoryRevision(db),
      now: now - 25_000,
      redact,
      author: { kind: 'router', sourceMessageId: mActiveSeed.id },
    })

    // 1. reviewWindow: model cites valid in-window ID + out-of-window forgotten ID -> MUST be guard_blocked in full!
    const mInWindow = addUserMessage(db, s1, 'Please keep responses brief and crisp.', now - 10_000, false)
    const reviewEvents: MemoryPipelineEvent[] = []
    const window = claimReview(db, s1, now, 'consolidate')!
    const reviewApplied = await reviewWindow(db, window, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => reviewEvents.push(e),
      channel: {
        async infer(tier, prompt) {
          if (tier === 'hydrogen') {
            if (prompt.startsWith('You are a backend memory unlearning safety verifier.')) {
              const payload = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { candidates: Array<{ index: number }> }
              return JSON.stringify({ results: payload.candidates.map(c => ({ index: c.index, matchedGuardIds: [] })) })
            }
            return '{"decision":"distill"}'
          }
          return JSON.stringify({
            operations: [
              {
                op: 'add',
                bucket: 'user',
                category: 'response_style',
                content: 'Prefers brief and crisp responses',
                sourceMessageIds: [mInWindow.id, mForgotten.id],
              },
              {
                op: 'replace',
                bucket: 'user',
                targets: ['u2'],
                content: 'Prefers dark mode in editor and terminal',
                sourceMessageIds: [mInWindow.id, mForgotten.id],
              },
              {
                op: 'reinforce',
                bucket: 'user',
                targets: ['u2'],
                sourceMessageIds: [mInWindow.id, mForgotten.id],
              },
            ],
          })
        },
      },
    })

    expect(reviewApplied).toBe(0)
    expect(readMemory(db).items.map(i => i.content)).toEqual(['Prefers dark mode in editor'])
    expect(db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ?').all(readMemory(db).items[0]!.id))
      .toEqual([{ message_id: mActiveSeed.id }])
    expect(reviewEvents[0]).toMatchObject({
      stage: 'memory_review',
      outcome: 'committed',
      appliedCount: 0,
      drops: { memory_write_guard_blocked: 3 },
    })

    // 2. Direct finishReview & commitDream also preserve rawSourceMessageIds before filtering to validIds
    const mInWindow2 = addUserMessage(db, s1, 'Uses pnpm exclusively.', now - 5_000, false)
    const directWindow = claimReview(db, s1, now + 10, 'consolidate')!
    expect(finishReview(db, directWindow, [{
      op: 'add',
      bucket: 'user',
      category: 'preference',
      content: 'Uses pnpm exclusively',
      sourceMessageIds: [mInWindow2.id, mForgotten.id],
    }], now + 10, redact)).toBe(0)
    expect(readMemory(db).items.map(i => i.content)).toEqual(['Prefers dark mode in editor'])

    // 3. runDream: s2 has clean reviewed message, while s1's mForgotten is outside Dream corpus -> MUST be guard_blocked in full!
    const mDreamS2 = addUserMessage(db, s2, 'Always runs typecheck before PR.', now - 2_000, true)
    const dreamEvents: MemoryPipelineEvent[] = []
    const dreamApplied = await runDream(db, {
      vault,
      now: () => now + 20,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => dreamEvents.push(e),
      channel: {
        async infer(tier, prompt) {
          if (tier === 'hydrogen' && prompt.startsWith('You are a backend memory unlearning safety verifier.')) {
            const payload = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { candidates: Array<{ index: number }> }
            return JSON.stringify({ results: payload.candidates.map(c => ({ index: c.index, matchedGuardIds: [] })) })
          }
          return JSON.stringify({
            operations: [{
              op: 'add',
              bucket: 'user',
              category: 'preference',
              content: 'Runs typecheck before PR',
              sourceMessageIds: [mDreamS2.id, mForgotten.id],
            }],
          })
        },
      },
    })
    expect(dreamApplied).toBe(0)
    expect(readMemory(db).items.map(i => i.content)).toEqual(['Prefers dark mode in editor'])
    expect(dreamEvents[0]).toMatchObject({
      stage: 'memory_dream',
      outcome: 'committed',
      appliedCount: 0,
      drops: { memory_write_guard_blocked: 1 },
    })

    // Direct commitDream with empty groups vs valid message + forgotten out-of-window message
    const mDreamS2b = addUserMessage(db, s2, 'Keeps PR diffs minimal.', now - 1_000, true)
    const dreamSnap = claimDream(db, now + 30)!
    expect(commitDream(db, dreamSnap, [{
      op: 'add',
      bucket: 'user',
      category: 'preference',
      content: 'Keeps PR diffs minimal',
      sourceMessageIds: [mDreamS2b.id, mForgotten.id],
    }], now + 30, redact)).toBe(0)
    releaseDream(db, dreamSnap.token)
    expect(readMemory(db).items.map(i => i.content)).toEqual(['Prefers dark mode in editor'])
  })
})
