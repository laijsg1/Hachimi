import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { openDatabase } from '../src/db/database.ts'
import { archivedExchangeExclusionSql, isMessageForgottenOrSuppressedSql } from '../src/db/context-suppression.ts'
import { isMessageWhollyForgotten, listActiveForgottenGuards } from '../src/db/memory-forget-chain.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { memoryRevision, readMemory, recordHumanMemoryMessage } from '../src/db/memory-items.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createAttemptTelemetryBuffer, dropHandler } from '../src/memory-pipeline-telemetry.ts'
import { createVaultStore, VaultError } from '../src/security/vault-store.ts'
import {
  filterGuardedEdits,
  InvalidMemoryReply,
  MemoryGuardVerificationUnavailable,
  MemoryModelUnavailable,
  MemoryPreempted,
} from '../src/services/memory-unlearn-guard.ts'

type Db = ReturnType<typeof openDatabase>
const now = Date.UTC(2026, 11, 15)
const redact = (text: string) => text

function addUserMessage(db: Db, sessionId: string, text: string, at = now) {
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
  return msg
}

describe('memory-write reconcile & reinforce + unlearn guard error isolation', () => {
  it('reinforce links new memory_item_sources without bumping memory_revision, memory_events, or updated_at_ms, and preserves readMemory() byte-identically', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - 10_000)
    const m1 = addUserMessage(db, sessionId, 'I prefer espresso without sugar.', now - 5_000)
    const m2 = addUserMessage(db, sessionId, 'Still drinking black espresso every morning.', now - 2_000)
    const m3 = addUserMessage(db, sessionId, 'Double espresso only, no sugar.', now - 1_000)

    const initial = commitMemoryEdits(db, [
      {
        op: 'add',
        operationId: 'seed-1',
        bucket: 'user',
        category: 'preference',
        content: 'Prefers unsweetened espresso',
        sourceMessageIds: [m1.id],
      },
    ], {
      snapshotRevision: memoryRevision(db),
      now: now - 4_000,
      redact,
      author: { kind: 'reviewer', sessionId },
    })
    expect(initial).toMatchObject({
      status: 'processed',
      applied: 1,
      reinforced: 0,
      dispositions: [{
        operationId: 'seed-1',
        op: 'add',
        status: 'applied',
        handle: 'u1',
        resultingBucket: 'user',
      }],
    })

    const beforeReadJson = JSON.stringify(readMemory(db))
    const beforeRevision = memoryRevision(db)
    const beforeEventsCount = Number(db.prepare('SELECT count(*) AS n FROM memory_events').get()?.n)
    const itemBefore = db.prepare('SELECT id, updated_at_ms FROM memory_items WHERE handle = ?').get('u1') as {
      id: string
      updated_at_ms: number
    }

    const telemetry = createAttemptTelemetryBuffer()
    const reinforcedRes = commitMemoryEdits(db, [
      {
        op: 'reinforce',
        operationId: 'reinf-1',
        bucket: 'user',
        targets: ['u1'],
        sourceMessageIds: [m2.id, m3.id],
      },
    ], {
      snapshotRevision: beforeRevision,
      now: now + 5_000,
      redact,
      author: { kind: 'dream' },
      onDrop: dropHandler(telemetry),
      telemetry,
    })

    expect(reinforcedRes).toEqual({
      status: 'processed',
      applied: 0,
      reinforced: 1,
      dispositions: [{
        operationId: 'reinf-1',
        op: 'reinforce',
        status: 'reinforced',
        itemId: itemBefore.id,
        handle: 'u1',
        resultingBucket: 'user',
        reinforcedSourceCount: 2,
      }],
    })
    expect(telemetry.memoriesReinforced).toBe(1)

    // Byte-identical readMemory(), unchanged revision, zero new memory_events, unchanged updated_at_ms
    expect(JSON.stringify(readMemory(db))).toBe(beforeReadJson)
    expect(memoryRevision(db)).toBe(beforeRevision)
    expect(Number(db.prepare('SELECT count(*) AS n FROM memory_events').get()?.n)).toBe(beforeEventsCount)
    const itemAfter = db.prepare('SELECT updated_at_ms FROM memory_items WHERE id = ?').get(itemBefore.id) as {
      updated_at_ms: number
    }
    expect(itemAfter.updated_at_ms).toBe(itemBefore.updated_at_ms)

    const linkedIds = (
      db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ? ORDER BY message_id').all(itemBefore.id) as {
        message_id: string
      }[]
    ).map(r => r.message_id)
    expect(linkedIds).toEqual([m1.id, m2.id, m3.id].sort())
  })

  it('reinforce widens subsequent forget cascade to suppress newly reinforced source messages', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - 20_000)
    const mOrig = addUserMessage(db, sessionId, 'My internal project code is Onyx-9.', now - 10_000)
    const mExtra = addUserMessage(db, sessionId, 'Confirming the Onyx-9 code is still active.', now - 5_000)

    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'memory',
      category: 'ongoing_fact',
      content: 'Internal project code is Onyx-9',
      sourceMessageIds: [mOrig.id],
    }], { snapshotRevision: memoryRevision(db), now: now - 9_000, redact, author: { kind: 'reviewer', sessionId } })

    db.prepare(`
      INSERT INTO archived_exchanges(user_message_id, session_id, user_seq, settled_seq, settled_order, user_excerpt, assistant_excerpt, settled_at_ms)
      VALUES (?, ?, ?, ?, 1, 'Confirming the Onyx-9 code', 'Acknowledged.', ?)
    `).run(mExtra.id, sessionId, mExtra.seq, mExtra.seq, now - 5_000)

    const reinf = commitMemoryEdits(db, [{
      op: 'reinforce',
      bucket: 'memory',
      targets: ['m1'],
      sourceMessageIds: [mExtra.id],
    }], { snapshotRevision: memoryRevision(db), now: now - 4_000, redact, author: { kind: 'reviewer', sessionId } })
    expect(reinf.reinforced).toBe(1)

    forgetMemoryItem(db, 'm1', now)

    const forgottenSources = (
      db.prepare('SELECT message_id FROM forgotten_memory_sources ORDER BY message_id').all() as { message_id: string }[]
    ).map(r => r.message_id)
    expect(forgottenSources).toContain(mOrig.id)
    expect(forgottenSources).toContain(mExtra.id)

    expect(
      db.prepare("SELECT 1 FROM chat_radar_suppressions WHERE kind = 'forget' AND entity_key = ?").get(`exchange:${mExtra.id}`),
    ).toBeDefined()
    const visibleArchived = db.prepare(`
      SELECT e.user_message_id FROM archived_exchanges e
      WHERE e.session_id = ? ${archivedExchangeExclusionSql(db, 'e')}
    `).all(sessionId)
    expect(visibleArchived).toEqual([])
  })

  it('distinguishes duplicateKind (exact_content, fact_key_conflict, already_linked) and all DB disposition statuses', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - 20_000)
    const m1 = addUserMessage(db, sessionId, 'Uses dark theme everywhere', now - 10_000)
    const m2 = addUserMessage(db, sessionId, 'Prefers compact layout', now - 9_000)

    const seed = commitMemoryEdits(db, [{
      op: 'add',
      operationId: 'add-1',
      bucket: 'user',
      category: 'preference',
      factKey: 'editor_theme',
      content: 'Uses dark theme in editors',
      sourceMessageIds: [m1.id],
    }], { snapshotRevision: memoryRevision(db), now: now - 8_000, redact, author: { kind: 'reviewer', sessionId } })
    const itemId = seed.dispositions[0]!.itemId!

    // Fill user bucket (limit 3584 bytes) using <=500-char CJK items so the final add hits budget_exceeded
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'preference', content: '甲'.repeat(450) },
      { op: 'add', bucket: 'user', category: 'preference', content: '乙'.repeat(450) },
    ], { snapshotRevision: memoryRevision(db), now: now - 7_500, redact, author: { kind: 'reviewer', sessionId } })
    const overBudgetContent = '丙'.repeat(450)
    const batch = commitMemoryEdits(db, [
      {
        op: 'add',
        operationId: 'dup-exact',
        bucket: 'user',
        category: 'preference',
        content: '  Ｕｓｅｓ dark theme in editors  ',
      },
      {
        op: 'add',
        operationId: 'dup-fact-key',
        bucket: 'user',
        category: 'preference',
        factKey: 'editor_theme',
        content: 'Uses high-contrast light theme in editors',
      },
      {
        op: 'reinforce',
        operationId: 'dup-linked',
        bucket: 'user',
        targets: ['u1'],
        sourceMessageIds: [m1.id],
      },
      {
        op: 'reinforce',
        operationId: 'ok-reinforce',
        bucket: 'user',
        targets: ['u1'],
        sourceMessageIds: [m2.id],
      },
      {
        op: 'reinforce',
        operationId: 'stale-target',
        bucket: 'user',
        targets: ['u999'],
        sourceMessageIds: [m2.id],
      },
      {
        op: 'reinforce',
        operationId: 'bad-evidence',
        bucket: 'user',
        targets: ['u1'],
        sourceMessageIds: ['nonexistent-msg-id'],
      },
      {
        op: 'add',
        operationId: 'over-budget',
        bucket: 'user',
        category: 'preference',
        content: overBudgetContent,
      },
    ], { snapshotRevision: memoryRevision(db), now: now - 7_000, redact, author: { kind: 'dream' } })

    expect(batch.applied).toBe(0)
    expect(batch.reinforced).toBe(1)
    expect(batch.dispositions).toEqual([
      {
        operationId: 'dup-exact',
        op: 'add',
        status: 'duplicate',
        duplicateKind: 'exact_content',
        itemId,
        handle: 'u1',
        resultingBucket: 'user',
        dropReason: 'memory_write_exact_duplicate',
      },
      {
        operationId: 'dup-fact-key',
        op: 'add',
        status: 'duplicate',
        duplicateKind: 'fact_key_conflict',
        itemId,
        handle: 'u1',
        resultingBucket: 'user',
        dropReason: 'memory_write_exact_duplicate',
      },
      {
        operationId: 'dup-linked',
        op: 'reinforce',
        status: 'duplicate',
        duplicateKind: 'already_linked',
        itemId,
        handle: 'u1',
        resultingBucket: 'user',
        dropReason: 'memory_write_exact_duplicate',
      },
      {
        operationId: 'ok-reinforce',
        op: 'reinforce',
        status: 'reinforced',
        itemId,
        handle: 'u1',
        resultingBucket: 'user',
        reinforcedSourceCount: 1,
      },
      {
        operationId: 'stale-target',
        op: 'reinforce',
        status: 'stale_target',
        resultingBucket: 'user',
        dropReason: 'memory_write_invalid_or_stale_target',
      },
      {
        operationId: 'bad-evidence',
        op: 'reinforce',
        status: 'invalid_evidence',
        itemId,
        handle: 'u1',
        resultingBucket: 'user',
        dropReason: 'review_invalid_source_ids',
      },
      {
        operationId: 'over-budget',
        op: 'add',
        status: 'budget_exceeded',
        resultingBucket: 'user',
        dropReason: 'memory_write_budget_or_shrink_blocked',
      },
    ])

    // Live authors (router/thread) cannot execute reinforce
    const liveAttempt = commitMemoryEdits(db, [{
      op: 'reinforce',
      operationId: 'live-reinf',
      bucket: 'user',
      targets: ['u1'],
      sourceMessageIds: [m2.id],
    }], { snapshotRevision: memoryRevision(db), now: now - 6_000, redact, author: { kind: 'router' } })
    expect(liveAttempt.reinforced).toBe(0)
    expect(liveAttempt.dispositions[0]).toMatchObject({
      operationId: 'live-reinf',
      status: 'stale_target',
      dropReason: 'memory_write_invalid_or_stale_target',
    })
  })

  it('executes same-batch forget FIRST, blocks dependent add/replace/reinforce, and rejects entire edit on contaminated rawSourceMessageIds without stripping', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - 30_000)
    const mOrig = addUserMessage(db, sessionId, 'Private token alias is Topaz-4', now - 20_000)
    const mReinforced = addUserMessage(db, sessionId, 'Still using Topaz-4 in staging', now - 19_000)
    const mClean = addUserMessage(db, sessionId, 'Prefers TypeScript strict mode', now - 18_000)
    const mWhollyForgotten = addUserMessage(db, sessionId, 'Lives in Reykjavik', now - 17_000)

    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'user_profile', content: 'Private token alias is Topaz-4', sourceMessageIds: [mOrig.id] },
      { op: 'add', bucket: 'user', category: 'preference', content: 'Uses pnpm workspaces', sourceMessageIds: [mClean.id] },
      { op: 'add', bucket: 'user', category: 'user_profile', content: 'Lives in Reykjavik', sourceMessageIds: [mWhollyForgotten.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 16_000, redact, author: { kind: 'reviewer', sessionId } })
    commitMemoryEdits(db, [{
      op: 'reinforce',
      bucket: 'user',
      targets: ['u1'],
      sourceMessageIds: [mReinforced.id],
    }], { snapshotRevision: memoryRevision(db), now: now - 15_000, redact, author: { kind: 'dream' } })

    // Same-batch forget on u1 is placed AFTER dependent add/replace/reinforce, yet MUST execute FIRST.
    const sameBatch = commitMemoryEdits(db, [
      {
        op: 'add',
        operationId: 'after-forget-add',
        bucket: 'user',
        category: 'preference',
        content: 'Derived staging workflow',
        sourceMessageIds: [mClean.id, mReinforced.id],
      },
      {
        op: 'replace',
        operationId: 'replace-forgotten-target',
        bucket: 'user',
        targets: ['u1'],
        content: 'Renamed alias Topaz-5',
        sourceMessageIds: [mClean.id],
      },
      {
        op: 'reinforce',
        operationId: 'reinf-contaminated',
        bucket: 'user',
        targets: ['u2'],
        sourceMessageIds: [mReinforced.id],
      },
      {
        op: 'forget',
        operationId: 'batch-forget',
        bucket: 'user',
        targets: ['u1'],
      },
    ], { snapshotRevision: memoryRevision(db), now: now - 10_000, redact, author: { kind: 'reviewer', sessionId } })

    expect(sameBatch.applied).toBe(1)
    expect(sameBatch.reinforced).toBe(0)
    expect(sameBatch.dispositions).toEqual([
      {
        operationId: 'after-forget-add',
        op: 'add',
        status: 'guard_blocked',
        resultingBucket: 'user',
        dropReason: 'memory_write_guard_blocked',
      },
      {
        operationId: 'replace-forgotten-target',
        op: 'replace',
        status: 'guard_blocked',
        resultingBucket: 'user',
        dropReason: 'memory_write_guard_blocked',
      },
      {
        operationId: 'reinf-contaminated',
        op: 'reinforce',
        status: 'guard_blocked',
        itemId: readMemory(db).items.find(i => i.handle === 'u2')!.id,
        handle: 'u2',
        resultingBucket: 'user',
        dropReason: 'memory_write_guard_blocked',
      },
      {
        operationId: 'batch-forget',
        op: 'forget',
        status: 'applied',
        itemId: expect.any(String),
        handle: 'u1',
        resultingBucket: 'user',
      },
    ])
    expect(readMemory(db).items.map(i => i.content)).toEqual(['Uses pnpm workspaces', 'Lives in Reykjavik'])

    // Prior forget of mWhollyForgotten -> contaminated rawSourceMessageIds rejects ENTIRE edit (never strips & proceeds),
    // even with relearnOverride: true! While ordinary nonexistent rawSourceMessageIds remains allowed.
    forgetMemoryItem(db, 'u3', now - 9_000)
    const activeGuardsBefore = listActiveForgottenGuards(db, 'user').map(g => g.id)
    expect(
      db.prepare(`SELECT 1 FROM messages m WHERE m.id = ? AND ${isMessageForgottenOrSuppressedSql(db, 'm.id')}`).get(mWhollyForgotten.id),
    ).toBeDefined()

    const rawContam = commitMemoryEdits(db, [
      {
        op: 'add',
        operationId: 'raw-contam-add',
        bucket: 'user',
        category: 'preference',
        content: 'Brand new note from mixed sources',
        sourceMessageIds: [mClean.id],
        rawSourceMessageIds: [mClean.id, mWhollyForgotten.id],
      },
      {
        op: 'add',
        operationId: 'raw-contam-relearn',
        bucket: 'user',
        category: 'user_profile',
        content: 'Lives in Reykjavik',
        sourceMessageIds: [mClean.id],
        rawSourceMessageIds: [mClean.id, mWhollyForgotten.id],
        relearnOverride: true,
      },
      {
        op: 'reinforce',
        operationId: 'raw-contam-reinf',
        bucket: 'user',
        targets: ['u2'],
        sourceMessageIds: [mClean.id],
        rawSourceMessageIds: [mClean.id, mWhollyForgotten.id],
      },
      {
        op: 'add',
        operationId: 'mixed-nonexistent-ok',
        bucket: 'user',
        category: 'preference',
        content: 'Prefers TypeScript strict mode',
        sourceMessageIds: [mClean.id],
        rawSourceMessageIds: [mClean.id, 'ordinary-nonexistent-id'],
      },
    ], {
      snapshotRevision: memoryRevision(db),
      relearnAfterRevision: memoryRevision(db),
      clearGuardIds: activeGuardsBefore,
      now: now - 8_000,
      redact,
      author: { kind: 'router' },
    })

    expect(rawContam.dispositions.slice(0, 3)).toEqual([
      {
        operationId: 'raw-contam-add',
        op: 'add',
        status: 'guard_blocked',
        resultingBucket: 'user',
        dropReason: 'memory_write_guard_blocked',
      },
      {
        operationId: 'raw-contam-relearn',
        op: 'add',
        status: 'guard_blocked',
        resultingBucket: 'user',
        dropReason: 'memory_write_guard_blocked',
      },
      {
        operationId: 'raw-contam-reinf',
        op: 'reinforce',
        status: 'stale_target', // router cannot call reinforce
        resultingBucket: 'user',
        dropReason: 'memory_write_invalid_or_stale_target',
      },
    ])
    expect(rawContam.dispositions[3]).toMatchObject({
      operationId: 'mixed-nonexistent-ok',
      op: 'add',
      status: 'applied',
    })
    // Relearn guard was NOT cleared by the contaminated relearnOverride attempt
    expect(listActiveForgottenGuards(db, 'user').map(g => g.id)).toEqual(activeGuardsBefore)
  })

  it('filterGuardedEdits throws MemoryGuardVerificationUnavailable with exact causeKind while preserving AbortError semantics', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reconcile-guard-'))
    try {
      using db = openDatabase(':memory:')
      const sessionId = initializePrimary(db, now - 20_000)
      const msg = addUserMessage(db, sessionId, 'My secret project is Cobalt-7', now - 10_000)
      commitMemoryEdits(db, [{
        op: 'add',
        bucket: 'user',
        category: 'user_profile',
        content: 'Secret project is Cobalt-7',
        sourceMessageIds: [msg.id],
      }], { snapshotRevision: memoryRevision(db), now: now - 9_000, redact, author: { kind: 'router' } })
      forgetMemoryItem(db, 'u1', now - 8_000)

      const candidateEdits = [{
        op: 'add' as const,
        bucket: 'user' as const,
        category: 'preference' as const,
        content: 'Unrelated safe preference',
        sourceMessageIds: [msg.id],
      }]

      const keysPath = join(dir, 'vault.keys')
      writeFileSync(keysPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
      const unlockedVault = createVaultStore(dir, keysPath)
      unlockedVault.write({ recordId: 'rec_1', kind: 'api_credential', bindingHash: 'a'.repeat(64) }, Buffer.from('secret-val', 'utf8'), now)
      const lockedVault = createVaultStore(dir, join(dir, 'missing-keys.json'))
      expect(lockedVault.status().status).toBe('locked')

      // 1. Locked vault via deps.vault.status()
      await expect(filterGuardedEdits(db, candidateEdits, {
        channel: { async infer() { throw new Error('must not call model when vault locked') } },
        shutdown: new AbortController().signal,
        vault: lockedVault,
      }, { redact })).rejects.toSatisfy(
        (err: unknown) => err instanceof MemoryGuardVerificationUnavailable && err.causeKind === 'vault_locked',
      )

      // 2. Locked vault via VaultError('vault_locked') from redact
      await expect(filterGuardedEdits(db, candidateEdits, {
        channel: { async infer() { throw new Error('must not call model when redact throws vault_locked') } },
        shutdown: new AbortController().signal,
      }, {
        redact: () => { throw new VaultError('vault_locked') },
      })).rejects.toSatisfy(
        (err: unknown) => err instanceof MemoryGuardVerificationUnavailable && err.causeKind === 'vault_locked',
      )

      // 3. Unreadable redacted guard -> 'guard_unreadable'
      await expect(filterGuardedEdits(db, candidateEdits, {
        channel: { async infer() { throw new Error('must not call model when guard is unreadable') } },
        shutdown: new AbortController().signal,
      }, {
        redact: (text) => text.replace('Secret project is Cobalt-7', '[已隐藏]'),
      })).rejects.toSatisfy(
        (err: unknown) => err instanceof MemoryGuardVerificationUnavailable && err.causeKind === 'guard_unreadable',
      )

      // 4. Model unavailable (available() false, undefined reply, or MemoryModelUnavailable thrown) -> 'guard_model_unavailable'
      await expect(filterGuardedEdits(db, candidateEdits, {
        channel: { available: () => false, async infer() { return undefined } },
        shutdown: new AbortController().signal,
      }, { redact })).rejects.toSatisfy(
        (err: unknown) => err instanceof MemoryGuardVerificationUnavailable && err.causeKind === 'guard_model_unavailable',
      )
      await expect(filterGuardedEdits(db, candidateEdits, {
        channel: { async infer() { return undefined } },
        shutdown: new AbortController().signal,
      }, { redact })).rejects.toSatisfy(
        (err: unknown) => err instanceof MemoryGuardVerificationUnavailable && err.causeKind === 'guard_model_unavailable',
      )
      await expect(filterGuardedEdits(db, candidateEdits, {
        channel: { async infer() { throw new MemoryModelUnavailable('offline') } },
        shutdown: new AbortController().signal,
      }, { redact })).rejects.toSatisfy(
        (err: unknown) => err instanceof MemoryGuardVerificationUnavailable && err.causeKind === 'guard_model_unavailable',
      )

      // 5. Preempted (inferResult preempted or MemoryPreempted thrown) -> 'guard_preempted'
      await expect(filterGuardedEdits(db, candidateEdits, {
        channel: {
          async infer() { return undefined },
          async inferResult() { return { outcome: 'preempted' } },
        },
        shutdown: new AbortController().signal,
      }, { redact })).rejects.toSatisfy(
        (err: unknown) => err instanceof MemoryGuardVerificationUnavailable && err.causeKind === 'guard_preempted',
      )
      await expect(filterGuardedEdits(db, candidateEdits, {
        channel: { async infer() { throw new MemoryPreempted('busy') } },
        shutdown: new AbortController().signal,
      }, { redact })).rejects.toSatisfy(
        (err: unknown) => err instanceof MemoryGuardVerificationUnavailable && err.causeKind === 'guard_preempted',
      )

      // 6. Invalid reply (malformed JSON / wrong schema / unknown guard id / InvalidMemoryReply thrown) -> 'guard_invalid_reply' (NEVER InvalidMemoryReply)
      for (const badInfer of [
        async () => 'not-json',
        async () => JSON.stringify({ results: [] }),
        async () => JSON.stringify({ results: [{ index: 0, matchedGuardIds: ['unknown-guard'] }] }),
        async () => { throw new InvalidMemoryReply('bad') },
      ]) {
        let caught: unknown
        try {
          await filterGuardedEdits(db, candidateEdits, {
            channel: { infer: badInfer },
            shutdown: new AbortController().signal,
          }, { redact })
        } catch (err) {
          caught = err
        }
        expect(caught).toBeInstanceOf(MemoryGuardVerificationUnavailable)
        expect(caught).not.toBeInstanceOf(InvalidMemoryReply)
        expect((caught as MemoryGuardVerificationUnavailable).causeKind).toBe('guard_invalid_reply')
      }

      // 7. Shutdown AbortError MUST be preserved, not wrapped in MemoryGuardVerificationUnavailable
      const abortController = new AbortController()
      abortController.abort()
      let abortCaught: unknown
      try {
        await filterGuardedEdits(db, candidateEdits, {
          channel: { async infer() { return undefined } },
          shutdown: abortController.signal,
        }, { redact })
      } catch (err) {
        abortCaught = err
      }
      expect(abortCaught).toBeInstanceOf(Error)
      expect((abortCaught as Error).name).toBe('AbortError')
      expect(abortCaught).not.toBeInstanceOf(MemoryGuardVerificationUnavailable)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('blocks out-of-window partially forgotten rawSourceMessageIds on add/replace (including relearnOverride) while preserving in-window partial-forget and ordinary nonexistent IDs', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - 30_000)
    const mPartial = addUserMessage(db, sessionId, 'My secret codename is Cobalt-7, and I always drink green tea.', now - 20_000)
    const mClean = addUserMessage(db, sessionId, 'Uses pnpm workspaces', now - 15_000)

    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'user_profile', content: 'Secret codename is Cobalt-7', sourceMessageIds: [mPartial.id] },
      { op: 'add', bucket: 'user', category: 'preference', content: 'Uses pnpm workspaces', sourceMessageIds: [mClean.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 14_000, redact, author: { kind: 'router' } })
    forgetMemoryItem(db, 'u1', now - 13_000)

    // mPartial is only partially forgotten (isMessageWhollyForgotten === false), yet has forgotten_memory_sources + exchange suppression.
    expect(isMessageWhollyForgotten(db, mPartial.id, mPartial.text)).toBe(false)
    const guardsBefore = listActiveForgottenGuards(db, 'user').map(g => g.id)
    expect(guardsBefore).toHaveLength(1)

    const res = commitMemoryEdits(db, [
      {
        op: 'add',
        operationId: 'out-of-window-partial-add',
        bucket: 'user',
        category: 'preference',
        content: 'New preference citing out-of-window partial forget',
        sourceMessageIds: [mClean.id],
        rawSourceMessageIds: [mClean.id, mPartial.id],
      },
      {
        op: 'add',
        operationId: 'out-of-window-partial-relearn',
        bucket: 'user',
        category: 'user_profile',
        content: 'Secret codename is Cobalt-7',
        sourceMessageIds: [mClean.id],
        rawSourceMessageIds: [mClean.id, mPartial.id],
        relearnOverride: true,
      },
      {
        op: 'replace',
        operationId: 'out-of-window-partial-replace',
        bucket: 'user',
        targets: ['u2'],
        content: 'Uses pnpm and Turborepo workspaces',
        sourceMessageIds: [mClean.id],
        rawSourceMessageIds: [mClean.id, mPartial.id],
      },
      {
        op: 'add',
        operationId: 'in-window-partial-and-nonexistent-ok',
        bucket: 'user',
        category: 'preference',
        content: 'Always drinks green tea',
        sourceMessageIds: [mPartial.id],
        rawSourceMessageIds: [mPartial.id, 'ordinary-nonexistent-id'],
      },
    ], {
      snapshotRevision: memoryRevision(db),
      relearnAfterRevision: memoryRevision(db),
      clearGuardIds: guardsBefore,
      now: now - 10_000,
      redact,
      author: { kind: 'router' },
    })

    expect(res.applied).toBe(1)
    expect(res.dispositions).toEqual([
      {
        operationId: 'out-of-window-partial-add',
        op: 'add',
        status: 'guard_blocked',
        resultingBucket: 'user',
        dropReason: 'memory_write_guard_blocked',
      },
      {
        operationId: 'out-of-window-partial-relearn',
        op: 'add',
        status: 'guard_blocked',
        resultingBucket: 'user',
        dropReason: 'memory_write_guard_blocked',
      },
      {
        operationId: 'out-of-window-partial-replace',
        op: 'replace',
        status: 'guard_blocked',
        resultingBucket: 'user',
        dropReason: 'memory_write_guard_blocked',
      },
      expect.objectContaining({
        operationId: 'in-window-partial-and-nonexistent-ok',
        op: 'add',
        status: 'applied',
        resultingBucket: 'user',
      }),
    ])
    expect(listActiveForgottenGuards(db, 'user').map(g => g.id)).toEqual(guardsBefore)
    expect(readMemory(db).items.map(i => i.content).sort()).toEqual([
      'Always drinks green tea',
      'Uses pnpm workspaces',
    ])
  })

  it('forgets all targets in same-batch overlapping forget ops without skipping later targets as stale_target', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - 20_000)
    const m1 = addUserMessage(db, sessionId, 'Fact one secret Alpha', now - 10_000)
    const m2 = addUserMessage(db, sessionId, 'Fact two secret Beta', now - 9_000)
    const m3 = addUserMessage(db, sessionId, 'Fact three keep Gamma', now - 8_000)

    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'user_profile', content: 'Fact one secret Alpha', sourceMessageIds: [m1.id] },
      { op: 'add', bucket: 'user', category: 'user_profile', content: 'Fact two secret Beta', sourceMessageIds: [m2.id] },
      { op: 'add', bucket: 'user', category: 'preference', content: 'Fact three keep Gamma', sourceMessageIds: [m3.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 7_000, redact, author: { kind: 'reviewer', sessionId } })

    const overlapRes = commitMemoryEdits(db, [
      { op: 'forget', operationId: 'forget-u1', bucket: 'user', targets: ['u1'] },
      { op: 'forget', operationId: 'forget-u1-u2', bucket: 'user', targets: ['u1', 'u2'] },
    ], { snapshotRevision: memoryRevision(db), now: now - 6_000, redact, author: { kind: 'reviewer', sessionId } })

    expect(overlapRes.applied).toBe(2)
    expect(overlapRes.dispositions).toEqual([
      {
        operationId: 'forget-u1',
        op: 'forget',
        status: 'applied',
        itemId: expect.any(String),
        handle: 'u1',
        resultingBucket: 'user',
      },
      {
        operationId: 'forget-u1-u2',
        op: 'forget',
        status: 'applied',
        itemId: expect.any(String),
        handle: 'u2',
        resultingBucket: 'user',
      },
    ])
    expect(readMemory(db).items.map(i => i.content)).toEqual(['Fact three keep Gamma'])

    const pureOverlapRes = commitMemoryEdits(db, [
      { op: 'forget', operationId: 'forget-u3-a', bucket: 'user', targets: ['u3'] },
      { op: 'forget', operationId: 'forget-u3-b', bucket: 'user', targets: ['u3'] },
    ], { snapshotRevision: memoryRevision(db), now: now - 5_000, redact, author: { kind: 'reviewer', sessionId } })

    expect(pureOverlapRes.applied).toBe(1)
    expect(pureOverlapRes.dispositions).toEqual([
      expect.objectContaining({ operationId: 'forget-u3-a', op: 'forget', status: 'applied', handle: 'u3' }),
      expect.objectContaining({ operationId: 'forget-u3-b', op: 'forget', status: 'applied', handle: 'u3' }),
    ])
    expect(readMemory(db).items).toEqual([])
  })
})
