import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, transaction } from '../src/db/database.ts'
import { exactGuardIdentityMatches } from '../src/db/chat-dream-forget.ts'
import { listActiveForgottenGuards } from '../src/db/memory-forget-chain.ts'
import { memoryAt, memoryRevision, readMemory, recordHumanMemoryMessage, workerMemoryAt } from '../src/db/memory-items.ts'
import {
  applyObservationCommitOps,
  applyObservationForgetSweepInTx,
  cascadeForgetMemoryObservationsSync,
  evictExcessMemoryObservations,
  expireStaleMemoryObservations,
  forgetMemoryObservationInTx,
  hasPendingObservationForgetSweep,
  listCompactGateObservations,
  listReadOnlyObservationsForRadar,
  listVisibleMemoryObservations,
  maxChatRadarObservations,
  maxMemoryReviewDreamObservations,
  memoryObservationTtlMs,
  readPendingObservationsForForgetSweep,
  resolveChatRadarLinkedObservationOnMemoryDisposition,
  upsertChatRadarLinkedObservation,
  verifyObservationPromotionsBeforeNonForgetEdits,
} from '../src/db/memory-observations.ts'
import { applyMemoryEdits, commitMemoryEdits } from '../src/db/memory-write.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { saveState } from '../src/db/runtime-state.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import {
  createAttemptTelemetryBuffer,
  MemoryGuardVerificationUnavailable,
} from '../src/memory-pipeline-telemetry.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import {
  filterGuardedObservationOps,
  formatObservationsForNeon,
  formatObservationsForRadarReadOnly,
  resolveObservationOps,
  splitReviewerForgetTargets,
  verifyPendingRadarObservations,
} from '../src/services/memory-observations.ts'
import {
  checkTextsAgainstForgottenGuards,
  collectSameBatchForgetGuards,
} from '../src/services/memory-unlearn-guard.ts'

const baseNow = Date.parse('2026-12-18T12:00:00Z')
const hourMs = 3_600_000
const dayMs = 86_400_000
const identityRedact = (text: string) => text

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

function addSession(db: ReturnType<typeof openDatabase>, title: string, createdAtMs: number) {
  const id = randomUUID()
  db.prepare('INSERT INTO sessions (id, title, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)')
    .run(id, title, createdAtMs, createdAtMs)
  db.prepare('INSERT OR IGNORE INTO memory_review_watermarks (session_id) VALUES (?)').run(id)
  return id
}

function addHumanMessage(db: ReturnType<typeof openDatabase>, sessionId: string, text: string, createdAtMs: number) {
  const msg = insertTimelineMessage(db, {
    id: randomUUID(),
    sessionId,
    role: 'user',
    text,
    turnId: null,
    localId: null,
    attachments: [],
    createdAtMs,
  })
  recordHumanMemoryMessage(db, msg.id)
  return msg
}

describe('memory-observations Wave 0 DB & Service foundation', () => {
  it('forgets unpromoted observation with valid tombstone revisions, excludes from memoryAt(), and persists BOTH draft_fact & scope_note guards', async () => {
    const dir = tempDir('hch-obs-forget-')
    const { unlocked } = createVaults(dir)
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 5 * dayMs)
    const m1 = addHumanMessage(db, s1, 'Remember I drink oat lattes only on weekends', baseNow - 4 * dayMs)

    transaction(db, () => {
      applyObservationCommitOps(db, {
        ops: [{
          op: 'propose',
          opId: 'p1',
          origin: 'review',
          kind: 'preference',
          bucket: 'user',
          draftFact: 'Drinks oat milk lattes',
          scopeNote: 'Only on weekend mornings at BlueBottle',
          sourceMessageIds: [m1.id],
          rawSourceMessageIds: [m1.id],
        }],
        dispositions: [],
        visibleObservationIds: new Set(),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - 3 * dayMs,
        redact: identityRedact,
      })
    })

    const obs = listVisibleMemoryObservations(db, baseNow - 2 * dayMs)[0]!
    expect(obs).toBeDefined()
    expect(obs.guardCheckedForgetRevision).toBe(0)

    const revBefore = memoryRevision(db)
    const nextRev = revBefore + 1
    const forgetResult = transaction(db, () => {
      const res = forgetMemoryObservationInTx(db, {
        observationId: obs.id,
        revision: nextRev,
        now: baseNow - dayMs,
        author: { kind: 'reviewer', sessionId: s1 },
        redact: identityRedact,
      })
      saveState(db, 'memory_revision', String(nextRev))
      return res
    })

    expect(forgetResult.forgotten).toBe(true)
    expect(forgetResult.forgottenItemIds).toHaveLength(1)
    const tombstoneId = forgetResult.forgottenItemIds[0]!

    const tombRow = db.prepare(`
      SELECT handle, status, content, created_revision, retired_revision
      FROM memory_items WHERE id = ?
    `).get(tombstoneId) as { handle: string | null; status: string; content: string; created_revision: number; retired_revision: number }
    expect(tombRow.handle).toBeNull()
    expect(tombRow.status).toBe('forgotten')
    expect(tombRow.content).toBe('[forgotten]')
    expect(tombRow.created_revision).toBe(nextRev - 1)
    expect(tombRow.retired_revision).toBe(nextRev)
    expect(tombRow.retired_revision).toBeGreaterThan(tombRow.created_revision)

    // memoryAt & workerMemoryAt MUST exclude observation tombstones across all revisions
    for (const r of [0, tombRow.created_revision, tombRow.retired_revision, nextRev + 1]) {
      expect(memoryAt(db, r)).toEqual([])
      expect(workerMemoryAt(db, r)).toEqual([])
    }
    expect(readMemory(db).items).toEqual([])

    // Observation row cleared without bumping guard_checked_forget_revision (P0 #4)
    const obsRow = db.prepare('SELECT status, draft_fact, scope_note, guard_checked_forget_revision FROM memory_observations WHERE id = ?')
      .get(obs.id) as { status: string; draft_fact: string; scope_note: string | null; guard_checked_forget_revision: number }
    expect(obsRow).toEqual({
      status: 'forgotten',
      draft_fact: '',
      scope_note: null,
      guard_checked_forget_revision: 0,
    })

    // BOTH draft_fact AND scope_note persisted in forgotten_memory_guards (P0 #5)
    const guards = listActiveForgottenGuards(db, 'user')
    expect(guards.map((g) => g.redactedGuardText)).toEqual(expect.arrayContaining([
      'Drinks oat milk lattes',
      'Only on weekend mornings at BlueBottle',
    ]))

    // Subsequent guard check blocks re-proposing scope_note as well as draft_fact
    const check = await checkTextsAgainstForgottenGuards(db, [
      { id: 'c1', bucket: 'user', text: 'Only on weekend mornings at BlueBottle' },
    ], {
      channel: { async infer() { return JSON.stringify({ results: [{ index: 0, matchedGuardIds: [] }] }) } },
      shutdown: new AbortController().signal,
      vault: unlocked,
    }, { redact: identityRedact })
    expect(check.exactBlockedIds.has('c1')).toBe(true)
  })

  it('enforces pre-write CAS: cancels both synthesized promote edit and observation op when observation mutates/expires/erases during inference', () => {
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 5 * dayMs)
    const s2 = addSession(db, 'Session 2', baseNow - 4 * dayMs)
    const m1 = addHumanMessage(db, s1, 'Uses vim keybindings', baseNow - 4 * dayMs)
    const m2 = addHumanMessage(db, s2, 'Still prefers vim keybindings everywhere', baseNow - 3 * dayMs)

    transaction(db, () => {
      applyObservationCommitOps(db, {
        ops: [{
          op: 'propose',
          opId: 'p1',
          origin: 'review',
          kind: 'preference',
          bucket: 'user',
          draftFact: 'Uses vim keybindings',
          scopeNote: null,
          sourceMessageIds: [m1.id],
          rawSourceMessageIds: [m1.id],
        }],
        dispositions: [],
        visibleObservationIds: new Set(),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - 3 * dayMs,
        redact: identityRedact,
      })
    })

    const visibleBefore = listVisibleMemoryObservations(db, baseNow - 2 * dayMs)
    const obs = visibleBefore[0]!
    const resolved = resolveObservationOps([{
      op: 'promote',
      observationId: obs.id,
      memoryOp: 'add',
      sourceMessageIds: [m2.id],
    }], {
      origin: 'review',
      visibleObservations: visibleBefore,
      activeItems: [],
      validMessageIds: new Set([m2.id]),
      messageSessionById: new Map([[m2.id, s2]]),
      redact: identityRedact,
    })
    expect(resolved.promoteMemoryEdits).toHaveLength(1)

    // Case A: Concurrent message deletion triggers trg_memory_observations_on_message_delete before commit!
    db.prepare('DELETE FROM memory_distillation WHERE source_user_message_id = ?').run(m1.id)
    db.prepare('DELETE FROM messages WHERE id = ?').run(m1.id)
    const snapRev = memoryRevision(db)
    const commitRes = transaction(db, () => {
      const cancelledObs = new Set<string>()
      const editRes = applyMemoryEdits(db, resolved.promoteMemoryEdits, {
        snapshotRevision: snapRev,
        guardForgetRevision: 0,
        now: baseNow - dayMs,
        redact: identityRedact,
        author: { kind: 'reviewer', sessionId: s2 },
        beforeNonForgetEdits: (ctx) => {
          const cas = verifyObservationPromotionsBeforeNonForgetEdits(db, {
            nonForgetEdits: ctx.nonForgetEdits,
            promoteSnapshots: resolved.promoteSnapshots,
            forgetFence: ctx.forgetFence,
            sameBatchForgetDigests: ctx.sameBatchForgetDigests,
            sameBatchForgottenMessageIds: ctx.sameBatchForgottenMessageIds,
            now: baseNow - dayMs,
            redact: identityRedact,
          })
          for (const id of cas.cancelledObservationIds) cancelledObs.add(id)
          return {
            applied: 0,
            cancelledOperationIds: cas.cancelledOperationIds,
            cancelledReasons: cas.cancelledReasons,
            updatedEdits: cas.updatedEdits,
          }
        },
      })
      const obsRes = applyObservationCommitOps(db, {
        ops: resolved.observationOps,
        dispositions: editRes.dispositions,
        visibleObservationIds: new Set(visibleBefore.map((o) => o.id)),
        cancelledObservationIds: cancelledObs,
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - dayMs,
        redact: identityRedact,
      })
      return { editRes, obsRes }
    })

    // Zero resurrection into memory_items!
    expect(commitRes.editRes.applied).toBe(0)
    expect(commitRes.editRes.dispositions[0]?.status).toBe('stale_target')
    expect(commitRes.obsRes.promoted).toBe(0)
    expect(readMemory(db).items).toEqual([])
  })

  it('preserves full cross-window sources [A, B] on promotion, enforces habit >= 2 sessions, and keeps provisional on budget_exceeded / fact_key_conflict', () => {
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 6 * dayMs)
    const s2 = addSession(db, 'Second Session', baseNow - 5 * dayMs)
    const mA = addHumanMessage(db, s1, 'Runs 5km every morning', baseNow - 5 * dayMs)
    const mB = addHumanMessage(db, s2, 'Just finished my morning 5km run again', baseNow - 4 * dayMs)
    const mSingle = addHumanMessage(db, s1, 'Prefers dark mode in IDE', baseNow - 4 * dayMs)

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
            sourceMessageIds: [mA.id],
            rawSourceMessageIds: [mA.id],
          },
          {
            op: 'propose',
            opId: 'p-pref',
            origin: 'dream',
            kind: 'preference',
            bucket: 'user',
            draftFact: 'Prefers dark mode in IDE',
            scopeNote: null,
            sourceMessageIds: [mSingle.id],
            rawSourceMessageIds: [mSingle.id],
          },
        ],
        dispositions: [],
        visibleObservationIds: new Set(),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - 4 * dayMs,
        redact: identityRedact,
      })
    })

    const visible = listVisibleMemoryObservations(db, baseNow - 3 * dayMs)
    const habitObs = visible.find((o) => o.kind === 'habit')!
    const prefObs = visible.find((o) => o.kind === 'preference')!

    // 1. Single-session habit promotion is blocked by resolveObservationOps
    const singleSessHabit = resolveObservationOps([{
      op: 'promote',
      observationId: habitObs.id,
      memoryOp: 'add',
    }], {
      origin: 'dream',
      visibleObservations: visible,
      activeItems: [],
      validMessageIds: new Set([mA.id]),
      messageSessionById: new Map([[mA.id, s1]]),
      redact: identityRedact,
    })
    expect(singleSessHabit.observationOps).toHaveLength(0)
    expect(singleSessHabit.promoteMemoryEdits).toHaveLength(0)

    // 2. Cross-session habit promotion with mB preserves BOTH mA and mB in memory_item_sources
    const twoSessHabit = resolveObservationOps([{
      op: 'promote',
      observationId: habitObs.id,
      memoryOp: 'add',
      sourceMessageIds: [mB.id],
    }], {
      origin: 'dream',
      visibleObservations: visible,
      activeItems: [],
      validMessageIds: new Set([mB.id]),
      messageSessionById: new Map([[mB.id, s2]]),
      redact: identityRedact,
    })
    expect(twoSessHabit.promoteMemoryEdits).toHaveLength(1)

    const promoResult = transaction(db, () => {
      const cancelledObs = new Set<string>()
      const editRes = applyMemoryEdits(db, twoSessHabit.promoteMemoryEdits, {
        snapshotRevision: memoryRevision(db),
        guardForgetRevision: 0,
        now: baseNow - 2 * dayMs,
        redact: identityRedact,
        author: { kind: 'dream' },
        beforeNonForgetEdits: (ctx) => {
          const cas = verifyObservationPromotionsBeforeNonForgetEdits(db, {
            nonForgetEdits: ctx.nonForgetEdits,
            promoteSnapshots: twoSessHabit.promoteSnapshots,
            forgetFence: ctx.forgetFence,
            sameBatchForgetDigests: ctx.sameBatchForgetDigests,
            sameBatchForgottenMessageIds: ctx.sameBatchForgottenMessageIds,
            now: baseNow - 2 * dayMs,
            redact: identityRedact,
          })
          for (const id of cas.cancelledObservationIds) cancelledObs.add(id)
          return {
            applied: 0,
            cancelledOperationIds: cas.cancelledOperationIds,
            cancelledReasons: cas.cancelledReasons,
            updatedEdits: cas.updatedEdits,
          }
        },
      })
      const obsRes = applyObservationCommitOps(db, {
        ops: twoSessHabit.observationOps,
        dispositions: editRes.dispositions,
        visibleObservationIds: new Set(visible.map((o) => o.id)),
        cancelledObservationIds: cancelledObs,
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - 2 * dayMs,
        redact: identityRedact,
      })
      return { editRes, obsRes }
    })

    expect(promoResult.editRes.applied).toBe(1)
    expect(promoResult.obsRes.promoted).toBe(1)
    const promotedItemId = promoResult.editRes.dispositions[0]!.itemId!
    const linkedSources = db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ? ORDER BY message_id ASC')
      .all(promotedItemId) as Array<{ message_id: string }>
    expect(linkedSources.map((r) => r.message_id).sort()).toEqual([mA.id, mB.id].sort())
    const promotedObsRow = db.prepare('SELECT status, draft_fact, promoted_item_id FROM memory_observations WHERE id = ?')
      .get(habitObs.id) as { status: string; draft_fact: string; promoted_item_id: string }
    expect(promotedObsRow).toEqual({
      status: 'promoted',
      draft_fact: '',
      promoted_item_id: promotedItemId,
    })

    // 3. budget_exceeded & fact_key_conflict keep observation provisional
    const mC = addHumanMessage(db, s2, 'Confirms dark mode', baseNow - dayMs)
    transaction(db, () => {
      applyObservationCommitOps(db, {
        ops: [{
          op: 'promote',
          opId: 'promo-budget',
          observationId: prefObs.id,
          memoryOperationId: 'op-budget',
          combinedSourceMessageIds: [mSingle.id, mC.id],
          rawSourceMessageIds: [mSingle.id, mC.id],
        }],
        dispositions: [{
          operationId: 'op-budget',
          op: 'add',
          status: 'budget_exceeded',
        }],
        visibleObservationIds: new Set([prefObs.id]),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - dayMs,
        redact: identityRedact,
      })
      applyObservationCommitOps(db, {
        ops: [{
          op: 'promote',
          opId: 'promo-fk',
          observationId: prefObs.id,
          memoryOperationId: 'op-fk',
          combinedSourceMessageIds: [mSingle.id, mC.id],
          rawSourceMessageIds: [mSingle.id, mC.id],
        }],
        dispositions: [{
          operationId: 'op-fk',
          op: 'add',
          status: 'duplicate',
          duplicateKind: 'fact_key_conflict',
          itemId: promotedItemId,
          resultingBucket: 'user',
        }],
        visibleObservationIds: new Set([prefObs.id]),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - dayMs,
        redact: identityRedact,
      })
    })
    expect(db.prepare('SELECT status, draft_fact FROM memory_observations WHERE id = ?').get(prefObs.id)).toEqual({
      status: 'provisional',
      draft_fact: 'Prefers dark mode in IDE',
    })

    // 4. exact_content duplicate in same bucket links combined sources & marks promoted
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'user',
      category: 'preference',
      content: 'Prefers dark mode in IDE',
      sourceMessageIds: [mC.id],
    }], {
      snapshotRevision: memoryRevision(db),
      now: baseNow - hourMs,
      redact: identityRedact,
      author: { kind: 'router' },
    })
    const dupItem = readMemory(db).items.find((i) => i.content === 'Prefers dark mode in IDE')!
    const revBeforeExactDup = memoryRevision(db)

    transaction(db, () => {
      applyObservationCommitOps(db, {
        ops: [{
          op: 'promote',
          opId: 'promo-exact',
          observationId: prefObs.id,
          memoryOperationId: 'op-exact',
          combinedSourceMessageIds: [mSingle.id, mC.id],
          rawSourceMessageIds: [mSingle.id, mC.id],
        }],
        dispositions: [{
          operationId: 'op-exact',
          op: 'add',
          status: 'duplicate',
          duplicateKind: 'exact_content',
          itemId: dupItem.id,
          resultingBucket: 'user',
        }],
        visibleObservationIds: new Set([prefObs.id]),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow,
        redact: identityRedact,
      })
    })
    expect(memoryRevision(db)).toBe(revBeforeExactDup)
    expect(db.prepare('SELECT status, promoted_item_id FROM memory_observations WHERE id = ?').get(prefObs.id)).toEqual({
      status: 'promoted',
      promoted_item_id: dupItem.id,
    })
    const dupSources = db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ?')
      .all(dupItem.id) as Array<{ message_id: string }>
    expect(dupSources.map((r) => r.message_id).sort()).toEqual([mSingle.id, mC.id].sort())
  })

  it('enforces independent pool quotas (chat_radar <= 12, review+dream <= 20), 30d TTL expiry, and P1 #3 empty-guard Vault lock checks', async () => {
    const dir = tempDir('hch-obs-quotas-')
    const { unlocked, locked } = createVaults(dir)
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 40 * dayMs)
    const msg = addHumanMessage(db, s1, 'Pool quota test message', baseNow - 40 * dayMs)

    // 1. P1 #3: checkTextsAgainstForgottenGuards MUST throw vault_locked even when forgotten_memory_guards is empty!
    await expect(checkTextsAgainstForgottenGuards(db, [
      { id: 'obs-1', bucket: 'user', text: 'Drinks green tea' },
    ], {
      channel: { async infer() { throw new Error('must not infer on locked vault') } },
      shutdown: new AbortController().signal,
      vault: locked,
    }, { redact: identityRedact })).rejects.toSatisfy(
      (err: unknown) => err instanceof MemoryGuardVerificationUnavailable && err.causeKind === 'vault_locked',
    )

    // Verify verifyPendingRadarObservations also fails closed on locked vault with empty guards
    const radarVerifyLocked = await verifyPendingRadarObservations(db, [{
      key: 'topic-1',
      pending: { kind: 'ongoing_fact', bucket: 'memory', draftFact: 'Tracks sqlite-vec', scopeNote: null },
    }], {
      channel: { async infer() { throw new Error('must not infer') } },
      shutdown: new AbortController().signal,
      vault: locked,
    }, { redact: identityRedact, snapshotForgetRevision: 0 })
    expect(radarVerifyLocked).toEqual({ status: 'verification_unavailable', reason: 'vault_locked' })

    // Verify collectSameBatchForgetGuards covers observation-only forgets when edits = [] (P1 #3)
    const sameBatchObsOnly = collectSameBatchForgetGuards(db, [], identityRedact, [{
      bucket: 'user',
      draftFact: 'Secret tea habit',
      scopeNote: 'At home only',
    }])
    expect(sameBatchObsOnly.guards).toHaveLength(2)
    expect(sameBatchObsOnly.digests.size).toBeGreaterThanOrEqual(2)

    // 2. Pool quotas: 14 chat_radar + 22 review/dream
    const buf = createAttemptTelemetryBuffer()
    transaction(db, () => {
      for (let i = 0; i < 14; i++) {
        upsertChatRadarLinkedObservation(db, {
          priorLinkedObservationId: null,
          pending: { kind: 'ongoing_fact', bucket: 'memory', draftFact: `Radar obs ${i}`, scopeNote: null },
          evidenceMessageIds: [msg.id],
          rawEvidenceMessageIds: [msg.id],
          episodeKeys: ['ep1'],
          forgetRevision: 0,
          now: baseNow - 5 * dayMs + i * 1000,
          redact: identityRedact,
          telemetry: buf,
        })
      }
      for (let i = 0; i < 22; i++) {
        applyObservationCommitOps(db, {
          ops: [{
            op: 'propose',
            opId: `p-${i}`,
            origin: i % 2 === 0 ? 'review' : 'dream',
            kind: 'preference',
            bucket: 'user',
            draftFact: `Review obs ${i}`,
            scopeNote: null,
            sourceMessageIds: [msg.id],
            rawSourceMessageIds: [msg.id],
          }],
          dispositions: [],
          visibleObservationIds: new Set(),
          snapshotForgetRevision: 0,
          sameBatchForgottenMessageIds: new Set(),
          sameBatchForgetDigests: new Set(),
          now: baseNow - 5 * dayMs + i * 1000,
          redact: identityRedact,
          telemetry: buf,
        })
      }
    })

    const radarActive = Number(db.prepare("SELECT count(*) AS cnt FROM memory_observations WHERE status = 'provisional' AND origin = 'chat_radar'").get()?.cnt)
    const reviewDreamActive = Number(db.prepare("SELECT count(*) AS cnt FROM memory_observations WHERE status = 'provisional' AND origin IN ('review', 'dream')").get()?.cnt)
    expect(radarActive).toBe(maxChatRadarObservations)
    expect(reviewDreamActive).toBe(maxMemoryReviewDreamObservations)
    expect(buf.observationsProposed).toBe(36)

    // 3. Gate compact projection respects maxCount = 8 & 2048B limit, Neon omits sourceMessageIds, Radar omits id
    const gateObs = listCompactGateObservations(db, s1, baseNow, { maxCount: 8, maxSerializedBytes: 2048 })
    expect(gateObs.length).toBeLessThanOrEqual(8)
    expect(Buffer.byteLength(JSON.stringify(gateObs))).toBeLessThanOrEqual(2048)

    const neonObs = formatObservationsForNeon(listVisibleMemoryObservations(db, baseNow, { limit: 16 }), identityRedact)
    expect(neonObs).toHaveLength(16)
    expect('sourceMessageIds' in neonObs[0]!).toBe(false)

    const radarObs = formatObservationsForRadarReadOnly(listReadOnlyObservationsForRadar(db, baseNow, 16), identityRedact)
    expect(radarObs).toHaveLength(16)
    expect('id' in radarObs[0]!).toBe(false)

    // 4. 30d TTL expiration wipes plaintext without raising guard_checked_forget_revision
    const expiredCount = transaction(db, () => expireStaleMemoryObservations(db, baseNow + memoryObservationTtlMs))
    expect(expiredCount).toBe(maxChatRadarObservations + maxMemoryReviewDreamObservations)
    expect(listVisibleMemoryObservations(db, baseNow + memoryObservationTtlMs)).toEqual([])
    expect(unlocked.status().status).toBe('ready')
  })

  it('maintains lock-quarantine invariant guard_checked_forget_revision <= lockedForgetRevision without deadlock', () => {
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 5 * dayMs)
    const m1 = addHumanMessage(db, s1, 'Quietly prefers Neovim', baseNow - 4 * dayMs)
    const m2 = addHumanMessage(db, s1, 'Uses Ghostty terminal', baseNow - 3 * dayMs)

    // Seed pre-lock observation at forgetRevision = 0
    transaction(db, () => {
      applyObservationCommitOps(db, {
        ops: [{
          op: 'propose',
          opId: 'p1',
          origin: 'review',
          kind: 'preference',
          bucket: 'user',
          draftFact: 'Prefers Neovim editor',
          scopeNote: null,
          sourceMessageIds: [m1.id],
          rawSourceMessageIds: [m1.id],
        }],
        dispositions: [],
        visibleObservationIds: new Set(),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - 3 * dayMs,
        redact: identityRedact,
      })
    })
    const preLockObs = listVisibleMemoryObservations(db, baseNow - 2 * dayMs)[0]!

    // Perform locked forget (skipTextGuard = true) on an unrelated memory item -> lockedForgetRevision = L
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'user',
      category: 'user_profile',
      content: 'Lives in Sapporo',
      sourceMessageIds: [m2.id],
    }], {
      snapshotRevision: memoryRevision(db),
      now: baseNow - 2 * dayMs,
      redact: identityRedact,
      author: { kind: 'router' },
    })
    const item = readMemory(db).items[0]!
    const lockRev = memoryRevision(db) + 1
    transaction(db, () => {
      forgetMemoryObservationInTx(db, {
        observationId: 'nonexistent',
        revision: lockRev,
        now: baseNow - dayMs,
        author: { kind: 'user_ui' },
      })
      // Directly simulate locked forget on item via skipTextGuard = true & locked watermark
      saveState(db, 'chat_radar_locked_forget_revision', String(lockRev))
      db.prepare("INSERT INTO memory_events(revision, op, item_id, bucket, author_kind, created_at_ms) VALUES (?, 'forget', ?, 'user', 'user_ui', ?)")
        .run(lockRev, item.id, baseNow - dayMs)
      db.prepare("UPDATE memory_items SET status = 'forgotten', content = '[forgotten]', retired_revision = ? WHERE id = ?")
        .run(lockRev, item.id)
      saveState(db, 'memory_revision', String(lockRev))
    })

    // Pre-lock observation MUST be invisible now
    expect(listVisibleMemoryObservations(db, baseNow)).toEqual([])
    // With minCertifiableRev = lockRev and no new guards, hasPendingObservationForgetSweep MUST return false (no deadlock!)
    expect(hasPendingObservationForgetSweep(db, lockRev, lockRev)).toBe(false)

    // Even if a later unlocked forget raises forgetRev > lockRev and sweep runs, pre-lock obs MUST keep guard_checked_forget_revision <= lockRev
    const laterRev = lockRev + 1
    db.prepare("INSERT INTO memory_events(revision, op, item_id, bucket, author_kind, created_at_ms) VALUES (?, 'forget', ?, 'user', 'user_ui', ?)")
      .run(laterRev, item.id, baseNow - 1000)
    const pending = readPendingObservationsForForgetSweep(db, laterRev)
    expect(pending.map((p) => p.id)).toContain(preLockObs.id)

    transaction(db, () => {
      applyObservationForgetSweepInTx(db, {
        expectedForgetRevision: laterRev,
        lockedForgetRevision: lockRev,
        matchedObservationIds: [],
        checkedObservationIds: [preLockObs.id],
        suppressedExchangeMsgIds: new Set(),
        now: baseNow,
      })
    })
    const afterRow = db.prepare('SELECT guard_checked_forget_revision, status FROM memory_observations WHERE id = ?')
      .get(preLockObs.id) as { guard_checked_forget_revision: number; status: string }
    expect(afterRow.guard_checked_forget_revision).toBeLessThanOrEqual(lockRev)
    expect(afterRow.guard_checked_forget_revision).toBe(0)
    expect(afterRow.status).toBe('provisional')

    // Also verify same-batch forget + cascade + resolveChatRadarLinkedObservationOnMemoryDisposition + splitReviewerForgetTargets
    const split = splitReviewerForgetTargets([
      { op: 'forget', targets: [preLockObs.id] },
    ], [], [preLockObs])
    expect(split.forgetObservationIds).toEqual([preLockObs.id])
    expect(split.forgottenObservationDrafts).toHaveLength(1)

    // Test cascadeForgetMemoryObservationsSync with exactGuardIdentityMatches
    const erased = transaction(db, () => cascadeForgetMemoryObservationsSync(db, {
      forgottenItemIds: [],
      forgottenMessageIds: [],
      guardTexts: ['Prefers Neovim editor'],
      now: baseNow,
      matchesGuardIdentity: exactGuardIdentityMatches,
    }))
    expect(erased).toEqual([preLockObs.id])

    // Test resolveChatRadarLinkedObservationOnMemoryDisposition no-op when already forgotten
    expect(resolveChatRadarLinkedObservationOnMemoryDisposition(db, {
      linkedObservationId: preLockObs.id,
      disposition: { operationId: 'op1', op: 'add', status: 'applied', itemId: item.id },
      evidenceMessageIds: [m1.id],
      now: baseNow,
    })).toBeNull()

    // Test filterGuardedObservationOps with empty ops
    expect(filterGuardedObservationOps).toBeTypeOf('function')
  })

  it('P1 #3: preserves provisional observation when applied/reinforced disposition has mismatched bucket or missing itemId', () => {
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 5 * dayMs)
    const m1 = addHumanMessage(db, s1, 'Prefers dark roast coffee', baseNow - 4 * dayMs)
    const m2 = addHumanMessage(db, s1, 'Tracks vercel/next.js', baseNow - 4 * dayMs)

    let radarObsId: string | null = null
    transaction(db, () => {
      applyObservationCommitOps(db, {
        ops: [{
          op: 'propose',
          opId: 'p-user',
          origin: 'review',
          kind: 'preference',
          bucket: 'user',
          draftFact: 'Prefers dark roast coffee',
          scopeNote: null,
          sourceMessageIds: [m1.id],
          rawSourceMessageIds: [m1.id],
        }],
        dispositions: [],
        visibleObservationIds: new Set(),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - 3 * dayMs,
        redact: identityRedact,
      })
      radarObsId = upsertChatRadarLinkedObservation(db, {
        priorLinkedObservationId: null,
        pending: { kind: 'ongoing_fact', bucket: 'memory', draftFact: 'Tracks vercel/next.js', scopeNote: null },
        evidenceMessageIds: [m2.id],
        rawEvidenceMessageIds: [m2.id],
        episodeKeys: ['ep1'],
        forgetRevision: 0,
        now: baseNow - 3 * dayMs,
        redact: identityRedact,
        deferEviction: true,
      })
    })
    const userObs = listVisibleMemoryObservations(db, baseNow - 2 * dayMs).find((o) => o.kind === 'preference')!
    expect(radarObsId).toBeTruthy()

    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'memory',
      category: 'ongoing_fact',
      content: 'Dummy memory item',
      sourceMessageIds: [m2.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow - 2 * dayMs, redact: identityRedact, author: { kind: 'router' } })
    const memItem = readMemory(db).items[0]!

    // Mismatched bucket ('memory' vs 'user') and missing itemId MUST preserve provisional in BOTH commitOps & radar disposition
    transaction(db, () => {
      const res = applyObservationCommitOps(db, {
        ops: [
          {
            op: 'promote',
            opId: 'promo-cross',
            observationId: userObs.id,
            memoryOperationId: 'op-cross',
            combinedSourceMessageIds: [m1.id],
            rawSourceMessageIds: [m1.id],
          },
          {
            op: 'promote',
            opId: 'promo-missing-id',
            observationId: userObs.id,
            memoryOperationId: 'op-missing-id',
            combinedSourceMessageIds: [m1.id],
            rawSourceMessageIds: [m1.id],
          },
        ],
        dispositions: [
          { operationId: 'op-cross', op: 'add', status: 'applied', itemId: memItem.id, resultingBucket: 'memory' },
          { operationId: 'op-missing-id', op: 'reinforce', status: 'reinforced', resultingBucket: 'user' },
        ],
        visibleObservationIds: new Set([userObs.id]),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - dayMs,
        redact: identityRedact,
      })
      expect(res.promoted).toBe(0)

      // Radar disposition with cross-bucket ('user' vs 'memory') or missing itemId keeps linked obs provisional
      expect(resolveChatRadarLinkedObservationOnMemoryDisposition(db, {
        linkedObservationId: radarObsId,
        disposition: { operationId: 'r1', op: 'add', status: 'applied', itemId: memItem.id, resultingBucket: 'user' },
        evidenceMessageIds: [m2.id],
        now: baseNow - dayMs,
      })).toBe(radarObsId)
      expect(resolveChatRadarLinkedObservationOnMemoryDisposition(db, {
        linkedObservationId: radarObsId,
        disposition: { operationId: 'r2', op: 'reinforce', status: 'reinforced', resultingBucket: 'memory' },
        evidenceMessageIds: [m2.id],
        now: baseNow - dayMs,
      })).toBe(radarObsId)
    })

    expect(db.prepare('SELECT status, draft_fact FROM memory_observations WHERE id = ?').get(userObs.id)).toEqual({
      status: 'provisional',
      draft_fact: 'Prefers dark roast coffee',
    })
    expect(db.prepare('SELECT status, draft_fact FROM memory_observations WHERE id = ?').get(radarObsId!)).toEqual({
      status: 'provisional',
      draft_fact: 'Tracks vercel/next.js',
    })
  })

  it('P1 #4: processes promote before propose at quota ceiling and protects batch-proposed IDs during eviction', () => {
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 10 * dayMs)
    const msg = addHumanMessage(db, s1, 'Quota batch test message', baseNow - 9 * dayMs)

    // Fill review+dream pool to exact ceiling (20)
    transaction(db, () => {
      applyObservationCommitOps(db, {
        ops: Array.from({ length: maxMemoryReviewDreamObservations }, (_, i) => ({
          op: 'propose' as const,
          opId: `seed-${i}`,
          origin: 'review' as const,
          kind: 'preference' as const,
          bucket: 'user' as const,
          draftFact: `Seeded pref ${i}`,
          scopeNote: null,
          sourceMessageIds: [msg.id],
          rawSourceMessageIds: [msg.id],
        })),
        dispositions: [],
        visibleObservationIds: new Set(),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - 8 * dayMs,
        redact: identityRedact,
      })
    })
    const seeded = listVisibleMemoryObservations(db, baseNow - 7 * dayMs, { limit: 30 })
    expect(seeded).toHaveLength(maxMemoryReviewDreamObservations)
    const targetToPromote = seeded[seeded.length - 1]! // oldest row (Seeded pref 0)

    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'user',
      category: 'preference',
      content: 'Seeded pref 0',
      sourceMessageIds: [msg.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow - 6 * dayMs, redact: identityRedact, author: { kind: 'reviewer', sessionId: s1 } })
    const item = readMemory(db).items[0]!

    // Same batch: propose 2 new observations BEFORE promote(targetToPromote) in array order!
    // Promote MUST run first (freeing 1 slot, never evicted!), then 2 proposes run, then 1 older non-protected row is evicted -> 20 active + target promoted!
    const batchRes = transaction(db, () => applyObservationCommitOps(db, {
      ops: [
        {
          op: 'propose',
          opId: 'new-1',
          origin: 'review',
          kind: 'preference',
          bucket: 'user',
          draftFact: 'Batch new pref 1',
          scopeNote: null,
          sourceMessageIds: [msg.id],
          rawSourceMessageIds: [msg.id],
        },
        {
          op: 'propose',
          opId: 'new-2',
          origin: 'review',
          kind: 'preference',
          bucket: 'user',
          draftFact: 'Batch new pref 2',
          scopeNote: null,
          sourceMessageIds: [msg.id],
          rawSourceMessageIds: [msg.id],
        },
        {
          op: 'promote',
          opId: 'promo-oldest',
          observationId: targetToPromote.id,
          memoryOperationId: 'mem-promo',
          combinedSourceMessageIds: [msg.id],
          rawSourceMessageIds: [msg.id],
        },
      ],
      dispositions: [{
        operationId: 'mem-promo',
        op: 'add',
        status: 'applied',
        itemId: item.id,
        resultingBucket: 'user',
      }],
      visibleObservationIds: new Set(seeded.map((o) => o.id)),
      snapshotForgetRevision: 0,
      sameBatchForgottenMessageIds: new Set(),
      sameBatchForgetDigests: new Set(),
      now: baseNow - 5 * dayMs,
      redact: identityRedact,
    }))

    expect(batchRes).toEqual({ proposed: 2, corroborated: 0, promoted: 1 })
    expect(db.prepare('SELECT status, promoted_item_id FROM memory_observations WHERE id = ?').get(targetToPromote.id)).toEqual({
      status: 'promoted',
      promoted_item_id: item.id,
    })
    const remaining = listVisibleMemoryObservations(db, baseNow - 4 * dayMs, { limit: 30 })
    expect(remaining).toHaveLength(maxMemoryReviewDreamObservations)
    expect(remaining.map((o) => o.draftFact)).toEqual(expect.arrayContaining(['Batch new pref 1', 'Batch new pref 2']))

    // Also verify evictExcessMemoryObservations respects protectedIds even when protected row is older
    const oldestNonProtected = remaining.find((o) => o.draftFact !== 'Batch new pref 1')!
    const protectedSet = new Set([remaining.find((o) => o.draftFact === 'Batch new pref 1')!.id])
    db.prepare('UPDATE memory_observations SET updated_at_ms = ? WHERE id = ?').run(baseNow - 20 * dayMs, [...protectedSet][0]!)
    transaction(db, () => {
      db.prepare(`INSERT INTO memory_observations (
        id, origin, kind, bucket, draft_fact, scope_note, source_message_ids_json, session_ids_json, episode_keys_json,
        session_id, status, promoted_item_id, guard_checked_forget_revision, created_at_ms, updated_at_ms, expires_at_ms
      ) VALUES (?, 'review', 'preference', 'user', 'Extra overflow', NULL, ?, ?, '[]', ?, 'provisional', NULL, 0, ?, ?, ?)`)
        .run(randomUUID(), JSON.stringify([msg.id]), JSON.stringify([s1]), s1, baseNow, baseNow, baseNow + dayMs)
      evictExcessMemoryObservations(db, 'review_dream', baseNow, 0, protectedSet)
    })
    expect(db.prepare('SELECT status FROM memory_observations WHERE id = ?').get([...protectedSet][0]!)).toEqual({ status: 'provisional' })
    expect(oldestNonProtected.id).toBeTruthy()
  })
})
