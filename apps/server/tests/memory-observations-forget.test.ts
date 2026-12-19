import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { getAmbientGrant } from '../src/db/ambient.ts'
import { createAmbientWatch } from '../src/db/ambient-watch.ts'
import { planPublicSearch } from '../src/services/ambient-query.ts'
import {
  cascadeForgetChatRadarSync,
  commitChatForgetSweep,
  hasPendingChatForgetSweep,
  readLockedForgetRevision,
  readPendingChatForgetSweep,
} from '../src/db/chat-dream-forget.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { latestForgetRevision, listActiveForgottenGuards } from '../src/db/memory-forget-chain.ts'
import { forgetMemoryItem, forgetMemoryObservation } from '../src/db/memory-forget.ts'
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
  expireStaleMemoryObservations,
  listCompactGateObservations,
  listVisibleMemoryObservations,
  memoryObservationTtlMs,
  upsertChatRadarLinkedObservation,
} from '../src/db/memory-observations.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { CHAT_AMBIENT_GRANT_ID, chatDreamRadarSchemaAvailable } from '../src/db/migration-chat-dream-radar.ts'
import { memoryObservationsSchemaAvailable } from '../src/db/migration-memory-observations.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { sweepForgottenChatRadarDetailed } from '../src/services/chat-dream-forget-sweep.ts'
import {
  corroborateObservationSchema,
  promoteObservationSchema,
} from '../src/services/memory-observations.ts'
import { forgottenGuardPrompt } from '../src/services/memory-unlearn-guard.ts'
import { memoryReply, memoryReplyStep, readMemoryPrompt } from '../../../tools/fake-agy/src/memory-scenario.ts'

const baseNow = Date.UTC(2026, 11, 18, 12, 0, 0)
const hourMs = 3_600_000
const dayMs = 86_400_000
const identityRedact = (s: string) => s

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
  unlocked.write(
    { recordId: 'rec_1', kind: 'api_credential', bindingHash: 'a'.repeat(64) },
    Buffer.from('secret-val', 'utf8'),
    baseNow,
  )
  const locked = createVaultStore(dir, join(dir, 'missing-keys.json'))
  expect(locked.status().status).toBe('locked')
  return { unlocked, locked }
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

function proposeObservation(
  db: ReturnType<typeof openDatabase>,
  params: {
    msgId: string
    kind?: 'preference' | 'user_profile' | 'response_style' | 'ongoing_fact' | 'habit'
    draftFact: string
    scopeNote?: string | null
    snapshotForgetRevision: number
    now: number
  },
): string {
  const kind = params.kind ?? 'preference'
  const bucket = kind === 'ongoing_fact' ? 'memory' : 'user'
  const idsBefore = new Set(
    (db.prepare('SELECT id FROM memory_observations').all() as Array<{ id: string }>).map((r) => r.id),
  )
  transaction(db, () => {
    applyObservationCommitOps(db, {
      ops: [{
        op: 'propose',
        opId: 'p-' + randomUUID(),
        origin: 'review',
        kind,
        bucket,
        draftFact: params.draftFact,
        scopeNote: params.scopeNote ?? null,
        sourceMessageIds: [params.msgId],
        rawSourceMessageIds: [params.msgId],
      }],
      dispositions: [],
      visibleObservationIds: new Set(),
      snapshotForgetRevision: params.snapshotForgetRevision,
      sameBatchForgottenMessageIds: new Set(),
      sameBatchForgetDigests: new Set(),
      now: params.now,
      redact: identityRedact,
    })
  })
  const rows = db.prepare('SELECT id FROM memory_observations').all() as Array<{ id: string }>
  const created = rows.find((r) => !idsBefore.has(r.id))
  if (!created) throw new Error('Expected observation to be inserted')
  return created.id
}

function getObsRow(db: ReturnType<typeof openDatabase>, id: string) {
  return db.prepare(`
    SELECT id, status, draft_fact, scope_note, source_message_ids_json, session_ids_json, episode_keys_json,
           promoted_item_id, guard_checked_forget_revision
    FROM memory_observations WHERE id = ?
  `).get(id) as {
    id: string
    status: string
    draft_fact: string
    scope_note: string | null
    source_message_ids_json: string
    session_ids_json: string
    episode_keys_json: string
    promoted_item_id: string | null
    guard_checked_forget_revision: number
  }
}

describe('Lane 1C: Observation Forget Cascade, Async Sweep, Locked-Vault Quarantine & fake-agy', () => {
  it('1. handles observation-only pending sweep (no candidates/watches/exchanges), certifies safe rows, erases matched rows, and clears pending state', async () => {
    const dir = tempDir('hch-obs-only-sweep-')
    const { unlocked } = createVaults(dir)
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 5 * dayMs)
    const mForget = addHumanMessage(db, s1, 'Secret project Cobalt-9', baseNow - 4 * dayMs)
    const mObsMatch = addHumanMessage(db, s1, 'Remember note about Cobalt-9 alias', baseNow - 3 * dayMs)
    const mObsSafe = addHumanMessage(db, s1, 'Prefers mechanical keyboards', baseNow - 3 * dayMs + 1000)

    const obsMatchId = proposeObservation(db, {
      msgId: mObsMatch.id,
      draftFact: 'Working on secret internal tool',
      scopeNote: 'Related to Cobalt-9 alias',
      snapshotForgetRevision: 0,
      now: baseNow - 3 * dayMs,
    })
    const obsSafeId = proposeObservation(db, {
      msgId: mObsSafe.id,
      draftFact: 'Prefers tactile mechanical keyboards',
      snapshotForgetRevision: 0,
      now: baseNow - 3 * dayMs,
    })

    // Forget an unrelated item whose guard text matches obsMatch via semantic/substring check on scope_note
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'user',
      category: 'user_profile',
      content: 'Codename is Cobalt-9',
      sourceMessageIds: [mForget.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow - 2 * dayMs, redact: identityRedact, author: { kind: 'router' } })
    forgetMemoryItem(db, 'u1', baseNow - 2 * dayMs)

    const revBeforeSweep = memoryRevision(db)
    const privacyBeforeSweep = workerMemoryPrivacyRevision(db)

    expect(hasPendingChatForgetSweep(db)).toBe(true)
    const pending = readPendingChatForgetSweep(db)!
    expect(pending.watches).toEqual([])
    expect(pending.candidates).toEqual([])
    expect(pending.exchanges).toEqual([])
    expect(pending.observations.map((o) => o.id).sort()).toEqual([obsMatchId, obsSafeId].sort())

    // Deferred when guard channel returns invalid reply -> ZERO commit
    const deferredEvents: unknown[] = []
    const deferredRes = await sweepForgottenChatRadarDetailed(db, {
      vault: unlocked,
      now: () => baseNow - dayMs,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => deferredEvents.push(e),
      channel: {
        async infer() {
          return 'not valid json'
        },
      },
    })
    expect(deferredRes).toEqual({ status: 'deferred', stopReason: 'deferred' })
    expect(hasPendingChatForgetSweep(db)).toBe(true)
    expect(getObsRow(db, obsSafeId).guard_checked_forget_revision).toBe(0)
    expect(getObsRow(db, obsMatchId).status).toBe('provisional')

    // Real sweep matches obsMatch via scopeNote ('Cobalt-9') and certifies obsSafe
    const committedEvents: Array<Record<string, unknown>> = []
    let guardCalls = 0
    const res = await sweepForgottenChatRadarDetailed(db, {
      vault: unlocked,
      now: () => baseNow - dayMs + 5000,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => committedEvents.push(e as Record<string, unknown>),
      channel: {
        async infer(_tier, prompt) {
          expect(prompt.startsWith(forgottenGuardPrompt)).toBe(true)
          guardCalls++
          const payload = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as {
            candidates: Array<{ index: number; content: string }>
          }
          return JSON.stringify({
            results: payload.candidates.map((c) => ({
              index: c.index,
              matchedGuardIds: c.content.includes('Cobalt-9') ? [listActiveForgottenGuards(db)[0]!.id] : [],
            })),
          })
        },
      },
    })

    expect(res).toEqual({ status: 'swept', stopReason: 'done' })
    expect(guardCalls).toBe(1)
    expect(hasPendingChatForgetSweep(db)).toBe(false)
    expect(committedEvents[0]).toMatchObject({
      stage: 'chat_forget_sweep',
      outcome: 'committed',
      appliedCount: 1,
    })

    // Matched observation is erased WITHOUT bumping guard_checked_forget_revision; safe observation is certified
    const erasedRow = getObsRow(db, obsMatchId)
    expect(erasedRow.status).toBe('forgotten')
    expect(erasedRow.draft_fact).toBe('')
    expect(erasedRow.scope_note).toBeNull()
    expect(erasedRow.source_message_ids_json).toBe('[]')
    expect(erasedRow.guard_checked_forget_revision).toBe(0)

    const safeRow = getObsRow(db, obsSafeId)
    expect(safeRow.status).toBe('provisional')
    expect(safeRow.guard_checked_forget_revision).toBe(pending.forgetRevision)

    // Observation-only sweep never bumps memory_revision or memory_privacy_revision
    expect(memoryRevision(db)).toBe(revBeforeSweep)
    expect(workerMemoryPrivacyRevision(db)).toBe(privacyBeforeSweep)
  })

  it('2. certifies safe observations when guards.length === 0 and clears hasPendingChatForgetSweep', async () => {
    const dir = tempDir('hch-obs-zero-guards-')
    const { unlocked } = createVaults(dir)
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 4 * dayMs)
    const mObs = addHumanMessage(db, s1, 'Uses vim keybindings', baseNow - 3 * dayMs)
    const mMem = addHumanMessage(db, s1, 'Temporary secret token', baseNow - 3 * dayMs)

    const obsId = proposeObservation(db, {
      msgId: mObs.id,
      draftFact: 'Uses vim keybindings in editors',
      snapshotForgetRevision: 0,
      now: baseNow - 3 * dayMs,
    })

    // Simulate forget event without active guards (e.g. legacy or cleared guard where forgetRevision > 0 and guards.length === 0)
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'user',
      category: 'user_profile',
      content: 'Old temporary note',
      sourceMessageIds: [mMem.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow - 2 * dayMs, redact: identityRedact, author: { kind: 'router' } })
    forgetMemoryItem(db, 'u1', baseNow - 2 * dayMs)
    db.prepare('DELETE FROM forgotten_memory_guards').run()
    expect(listActiveForgottenGuards(db)).toEqual([])

    expect(hasPendingChatForgetSweep(db)).toBe(true)
    const pending = readPendingChatForgetSweep(db)!
    expect(pending.observations.map((o) => o.id)).toEqual([obsId])

    const res = await sweepForgottenChatRadarDetailed(db, {
      vault: unlocked,
      now: () => baseNow - dayMs,
      shutdown: new AbortController().signal,
      channel: { async infer() { throw new Error('Should not infer when guards.length === 0') } },
    })
    expect(res).toEqual({ status: 'swept', stopReason: 'done' })
    expect(hasPendingChatForgetSweep(db)).toBe(false)
    expect(getObsRow(db, obsId).guard_checked_forget_revision).toBe(pending.forgetRevision)
  })

  it('3. enforces Locked-Vault Quarantine invariant: pre-lock observations never certify above lockedForgetRevision, matched pre-lock rows erase cleanly without revision bump, zero deadlock, and TTL expires plaintext', async () => {
    const dir = tempDir('hch-obs-quarantine-')
    const { unlocked, locked } = createVaults(dir)
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 40 * dayMs)

    const mO1 = addHumanMessage(db, s1, 'Likes dark roast espresso', baseNow - 35 * dayMs)
    const mO3 = addHumanMessage(db, s1, 'Also tracks SecretAtlas project', baseNow - 35 * dayMs)
    const mLocked = addHumanMessage(db, s1, 'Locked vault secret fact', baseNow - 34 * dayMs)

    // 1) Create O1 and O3 at forgetRev = 0
    const o1Id = proposeObservation(db, {
      msgId: mO1.id,
      draftFact: 'Likes dark roast espresso',
      snapshotForgetRevision: 0,
      now: baseNow - 35 * dayMs,
    })
    const o3Id = proposeObservation(db, {
      msgId: mO3.id,
      draftFact: 'Interested in SecretAtlas architecture',
      snapshotForgetRevision: 0,
      now: baseNow - 35 * dayMs,
    })
    expect(getObsRow(db, o1Id).guard_checked_forget_revision).toBe(0)

    // 2) Locked-vault forget (skipTextGuard = true) -> lockedForgetRevision = forgetRev (3)
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'memory',
      category: 'ongoing_fact',
      content: 'Vault locked private note',
      sourceMessageIds: [mLocked.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow - 34 * dayMs, redact: identityRedact, author: { kind: 'router' } })
    forgetMemoryItem(db, 'm1', baseNow - 34 * dayMs, { skipTextGuard: true })

    const lockedRev = readLockedForgetRevision(db)
    expect(lockedRev).toBe(latestForgetRevision(db))
    expect(lockedRev).toBeGreaterThan(0)
    // O1 & O3 are quarantined: invisible to Neon and Gate, and NO sweep deadlock!
    expect(listVisibleMemoryObservations(db, baseNow - 33 * dayMs)).toEqual([])
    expect(listCompactGateObservations(db, s1, baseNow - 33 * dayMs)).toEqual([])
    expect(hasPendingChatForgetSweep(db)).toBe(false)

    // Even if sweep is called with locked vault when nothing certifiable exists, it returns clean
    const cleanSweep = await sweepForgottenChatRadarDetailed(db, {
      vault: locked,
      now: () => baseNow - 33 * dayMs,
      shutdown: new AbortController().signal,
      channel: { async infer() { throw new Error('Should not infer') } },
    })
    expect(cleanSweep).toEqual({ status: 'clean', stopReason: 'done' })

    // 3) Unlock vault, create O2 at lockedRev, then perform unlocked forget at higher forgetRev with guard matching O3
    const mO2 = addHumanMessage(db, s1, 'Prefers TypeScript strict mode', baseNow - 10 * dayMs)
    const o2Id = proposeObservation(db, {
      msgId: mO2.id,
      draftFact: 'Prefers TypeScript strict mode',
      snapshotForgetRevision: lockedRev,
      now: baseNow - 10 * dayMs,
    })
    expect(getObsRow(db, o2Id).guard_checked_forget_revision).toBe(lockedRev)

    const mUnlockedForget = addHumanMessage(db, s1, 'Forget SecretAtlas project', baseNow - 5 * dayMs)
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'memory',
      category: 'ongoing_fact',
      content: 'Works on SecretAtlas project',
      sourceMessageIds: [mUnlockedForget.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow - 5 * dayMs, redact: identityRedact, author: { kind: 'router' } })
    forgetMemoryItem(db, 'm2', baseNow - 5 * dayMs)

    const unlockedForgetRev = latestForgetRevision(db)
    expect(unlockedForgetRev).toBeGreaterThan(lockedRev)
    expect(readLockedForgetRevision(db)).toBe(lockedRev)
    expect(hasPendingChatForgetSweep(db)).toBe(true)

    // 4) Run sweep with unlocked vault
    const sweepRes = await sweepForgottenChatRadarDetailed(db, {
      vault: unlocked,
      now: () => baseNow - 4 * dayMs,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          const payload = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as {
            candidates: Array<{ index: number; content: string }>
          }
          const guardId = listActiveForgottenGuards(db)[0]!.id
          return JSON.stringify({
            results: payload.candidates.map((c) => ({
              index: c.index,
              matchedGuardIds: c.content.includes('SecretAtlas') ? [guardId] : [],
            })),
          })
        },
      },
    })

    expect(sweepRes).toEqual({ status: 'swept', stopReason: 'done' })
    expect(hasPendingChatForgetSweep(db)).toBe(false)

    // O2 certifies to unlockedForgetRev and becomes visible
    const o2Row = getObsRow(db, o2Id)
    expect(o2Row.status).toBe('provisional')
    expect(o2Row.guard_checked_forget_revision).toBe(unlockedForgetRev)

    // O1 NEVER certifies above lockedForgetRevision = 1 and stays invisible!
    const o1Row = getObsRow(db, o1Id)
    expect(o1Row.status).toBe('provisional')
    expect(o1Row.guard_checked_forget_revision).toBeLessThanOrEqual(lockedRev)
    expect(o1Row.guard_checked_forget_revision).toBe(0)
    expect(listVisibleMemoryObservations(db, baseNow - 4 * dayMs).map((o) => o.id)).toEqual([o2Id])

    // O3 matched the new guard -> erased immediately WITHOUT bumping its guard_checked_forget_revision
    const o3Row = getObsRow(db, o3Id)
    expect(o3Row.status).toBe('forgotten')
    expect(o3Row.draft_fact).toBe('')
    expect(o3Row.source_message_ids_json).toBe('[]')
    expect(o3Row.guard_checked_forget_revision).toBe(0)

    // 5) Advance past O1's 30d TTL -> expireStaleMemoryObservations erases O1 plaintext completely
    const expiredCount = expireStaleMemoryObservations(db, baseNow - 35 * dayMs + memoryObservationTtlMs + 1000)
    expect(expiredCount).toBe(1)
    const o1Expired = getObsRow(db, o1Id)
    expect(o1Expired.status).toBe('expired')
    expect(o1Expired.draft_fact).toBe('')
    expect(o1Expired.scope_note).toBeNull()
    expect(o1Expired.source_message_ids_json).toBe('[]')
    expect(o1Expired.session_ids_json).toBe('[]')
    expect(o1Expired.episode_keys_json).toBe('[]')
  })

  it('4. forgetMemoryObservation handles provisional (with scope_note guard, tombstone, sync cascade, skipTextGuard), promoted (full forgetMemoryItem flow), and terminal/missing no-ops', () => {
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 5 * dayMs)
    const mProv = addHumanMessage(db, s1, 'I drink matcha lattes at BlueBottle', baseNow - 4 * dayMs)
    const mProm = addHumanMessage(db, s1, 'I use Rust for CLI tools', baseNow - 4 * dayMs)
    const mSkipped = addHumanMessage(db, s1, 'Locked obs secret', baseNow - 3 * dayMs)

    // A. Provisional observation with BOTH draft_fact and scope_note
    const provId = proposeObservation(db, {
      msgId: mProv.id,
      draftFact: 'Drinks ceremonial matcha lattes',
      scopeNote: 'Only at BlueBottle Ferry Building',
      snapshotForgetRevision: 0,
      now: baseNow - 4 * dayMs,
    })

    // Also create a Radar-linked observation citing mProv to test sync cascade
    const radarLinkedId = transaction(db, () =>
      upsertChatRadarLinkedObservation(db, {
        priorLinkedObservationId: null,
        pending: { kind: 'ongoing_fact', bucket: 'memory', draftFact: 'BlueBottle weekend visits', scopeNote: null },
        evidenceMessageIds: [mProv.id],
        rawEvidenceMessageIds: [mProv.id],
        episodeKeys: ['ep-1'],
        forgetRevision: 0,
        now: baseNow - 4 * dayMs,
        redact: identityRedact,
      }),
    )!
    expect(radarLinkedId).toBeTruthy()

    const revBeforeProv = memoryRevision(db)
    const memAfterProv = forgetMemoryObservation(db, provId, baseNow - 3 * dayMs)
    expect(memAfterProv.revision).toBe(revBeforeProv + 1)

    const provRow = getObsRow(db, provId)
    expect(provRow.status).toBe('forgotten')
    expect(provRow.draft_fact).toBe('')
    expect(provRow.scope_note).toBeNull()
    expect(provRow.source_message_ids_json).toBe('[]')
    expect(provRow.guard_checked_forget_revision).toBe(0) // NOT bumped!

    // Tombstone created with valid revisions & excluded from memoryAt/workerMemoryAt
    const tombstone = db.prepare("SELECT id, handle, status, content, created_revision, retired_revision FROM memory_items WHERE fact_key = ?")
      .get(`forgotten_obs:${provId}`) as {
        id: string; handle: string | null; status: string; content: string; created_revision: number; retired_revision: number
      }
    expect(tombstone).toMatchObject({
      handle: null,
      status: 'forgotten',
      content: '[forgotten]',
      created_revision: revBeforeProv,
      retired_revision: revBeforeProv + 1,
    })
    expect(memoryAt(db, tombstone.created_revision)).toEqual([])
    expect(workerMemoryAt(db, tombstone.retired_revision)).toEqual([])

    const forgetEvent = db.prepare("SELECT op, item_id FROM memory_events WHERE revision = ?").get(revBeforeProv + 1) as { op: string; item_id: string }
    expect(forgetEvent).toEqual({ op: 'forget', item_id: tombstone.id })

    // BOTH draft_fact and scope_note persisted into forgotten_memory_guards
    const guards = listActiveForgottenGuards(db, 'user').map((g) => g.redactedGuardText)
    expect(guards).toEqual(expect.arrayContaining([
      'Drinks ceremonial matcha lattes',
      'Only at BlueBottle Ferry Building',
    ]))

    // Sync cascade erased radarLinkedId sharing mProv
    expect(getObsRow(db, radarLinkedId).status).toBe('forgotten')
    expect(getObsRow(db, radarLinkedId).draft_fact).toBe('')

    // B. Promoted observation -> runs full forgetMemoryItem flow & marks observation 'forgotten'
    const promId = proposeObservation(db, {
      msgId: mProm.id,
      draftFact: 'Uses Rust for CLI tools',
      snapshotForgetRevision: revBeforeProv + 1,
      now: baseNow - 2 * dayMs,
    })
    const disp = commitMemoryEdits(db, [{
      op: 'add',
      operationId: 'prom-op',
      bucket: 'user',
      category: 'preference',
      content: 'Uses Rust for CLI tools',
      sourceMessageIds: [mProm.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow - 2 * dayMs, redact: identityRedact, author: { kind: 'reviewer' } })
    transaction(db, () => {
      applyObservationCommitOps(db, {
        ops: [{
          op: 'promote',
          opId: 'p-prom',
          observationId: promId,
          memoryOperationId: 'prom-op',
          combinedSourceMessageIds: [mProm.id],
          rawSourceMessageIds: [mProm.id],
        }],
        dispositions: disp.dispositions,
        visibleObservationIds: new Set([promId]),
        snapshotForgetRevision: revBeforeProv + 1,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - 2 * dayMs,
        redact: identityRedact,
      })
    })
    const promotedObsBefore = getObsRow(db, promId)
    expect(promotedObsBefore.status).toBe('promoted')
    expect(promotedObsBefore.promoted_item_id).toBeTruthy()
    const promotedItemId = promotedObsBefore.promoted_item_id!

    const revBeforePromForget = memoryRevision(db)
    const memAfterProm = forgetMemoryObservation(db, promId, baseNow - dayMs)
    expect(memAfterProm.revision).toBe(revBeforePromForget + 1)
    expect(memAfterProm.items.find((i) => i.id === promotedItemId)).toBeUndefined()
    expect(listActiveForgottenGuards(db, 'user').some((g) => g.redactedGuardText === 'Uses Rust for CLI tools')).toBe(true)

    const promotedObsAfter = getObsRow(db, promId)
    expect(promotedObsAfter.status).toBe('forgotten')
    expect(promotedObsAfter.promoted_item_id).toBeNull()
    expect(promotedObsAfter.guard_checked_forget_revision).toBe(promotedObsBefore.guard_checked_forget_revision)

    // C. Safe no-op on already forgotten / missing observation
    const revBeforeNoop = memoryRevision(db)
    expect(forgetMemoryObservation(db, promId, baseNow).revision).toBe(revBeforeNoop)
    expect(forgetMemoryObservation(db, 'non-existent-id', baseNow).revision).toBe(revBeforeNoop)

    // D. Provisional forget with skipTextGuard updates lockedForgetRevision in KV
    const lockedObsId = proposeObservation(db, {
      msgId: mSkipped.id,
      draftFact: 'Locked vault observation text',
      snapshotForgetRevision: revBeforeNoop,
      now: baseNow - hourMs,
    })
    forgetMemoryObservation(db, lockedObsId, baseNow, { skipTextGuard: true })
    expect(readLockedForgetRevision(db)).toBe(revBeforeNoop + 1)
    expect(getObsRow(db, lockedObsId).status).toBe('forgotten')
  })

  it('5. cascades forget synchronously (including candidate linked_observation_id & no-radar fallback) and asynchronously via commitChatForgetSweep', () => {
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 5 * dayMs)
    const mCand = addHumanMessage(db, s1, 'Checking vitejs/vite updates', baseNow - 4 * dayMs)
    const mIdentity = addHumanMessage(db, s1, 'Unrelated message', baseNow - 4 * dayMs)
    const mWatchEx = addHumanMessage(db, s1, 'Watch-linked message', baseNow - 4 * dayMs)
    const mSweepCand = addHumanMessage(db, s1, 'Sweep candidate message', baseNow - 3 * dayMs)

    // A. Sync cascade via candidate identity match & linked_observation_id + guard identity match
    const obsLinkedSync = proposeObservation(db, {
      msgId: mIdentity.id,
      kind: 'ongoing_fact',
      draftFact: 'Monitoring release schedule',
      snapshotForgetRevision: 0,
      now: baseNow - 4 * dayMs,
    })
    const obsIdentitySync = proposeObservation(db, {
      msgId: mIdentity.id,
      draftFact: 'Prefers vitejs/vite bundler',
      snapshotForgetRevision: 0,
      now: baseNow - 4 * dayMs,
    })

    const candSyncId = randomUUID()
    db.prepare(`
      INSERT INTO chat_interest_candidates (
        id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
        evidence_message_ids_json, episode_keys_json,
        first_evidence_at_ms, last_evidence_at_ms, expires_at_ms,
        guard_checked_forget_revision, status, updated_at_ms, linked_observation_id
      ) VALUES (?, ?, ?, ?, 'repo', ?, ?, ?, '[]', ?, ?, ?, 0, 'active', ?, ?)
    `).run(
      candSyncId, 'repo:vitejs/vite', 'vitejs/vite', 'Track vite', 'vitejs/vite', 'vitejs/vite',
      JSON.stringify([mCand.id]), baseNow - 4 * dayMs, baseNow - 4 * dayMs, baseNow + 10 * dayMs,
      baseNow - 4 * dayMs, obsLinkedSync,
    )

    cascadeForgetChatRadarSync(db, {
      forgottenItemIds: [],
      forgottenMessageIds: [],
      guardTexts: ['Tracking vitejs/vite'],
      revision: 1,
      now: baseNow - 3 * dayMs,
    })
    expect(getObsRow(db, obsLinkedSync).status).toBe('forgotten')
    expect(getObsRow(db, obsIdentitySync).status).toBe('forgotten')
    expect(db.prepare('SELECT status, linked_observation_id FROM chat_interest_candidates WHERE id = ?').get(candSyncId))
      .toEqual({ status: 'suppressed', linked_observation_id: null })

    // B. Async commitChatForgetSweep erases observations linked to suppressedExchangeMsgIds (via watch) AND suppressedCandidateIds (linked_observation_id)
    const obsWatchExId = proposeObservation(db, {
      msgId: mWatchEx.id,
      draftFact: 'Follows watch exchange topic',
      snapshotForgetRevision: 0,
      now: baseNow - 3 * dayMs,
    })
    const obsSweepCandId = proposeObservation(db, {
      msgId: mSweepCand.id,
      kind: 'ongoing_fact',
      draftFact: 'Different wording observation under suppressed candidate',
      snapshotForgetRevision: 0,
      now: baseNow - 3 * dayMs,
    })

    const chatGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!
    const createdWatch = createAmbientWatch(db, chatGrant, {
      title: 'Watch X',
      ...planPublicSearch('topic', 'watch x')!,
    }, baseNow - 3 * dayMs)
    if (createdWatch.status !== 'created') throw new Error('Expected watch created')
    const watchId = createdWatch.watch.id
    db.prepare('UPDATE watch_items SET source_object_id = ? WHERE id = ?').run(`chat_msg:${mWatchEx.id}`, watchId)

    const candAsyncId = randomUUID()
    db.prepare(`
      INSERT INTO chat_interest_candidates (
        id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
        evidence_message_ids_json, episode_keys_json,
        first_evidence_at_ms, last_evidence_at_ms, expires_at_ms,
        guard_checked_forget_revision, status, updated_at_ms, linked_observation_id
      ) VALUES (?, ?, ?, ?, 'topic', ?, ?, ?, '[]', ?, ?, ?, 0, 'active', ?, ?)
    `).run(
      candAsyncId, 'topic:async-cand', 'Async Cand', 'Track async', 'async', 'async',
      JSON.stringify([mSweepCand.id]), baseNow - 3 * dayMs, baseNow - 3 * dayMs, baseNow + 10 * dayMs,
      baseNow - 3 * dayMs, obsSweepCandId,
    )

    // Create a forget event so commitChatForgetSweep's CAS matches latestForgetRevision(db)
    const mForForget = addHumanMessage(db, s1, 'Trigger forget rev', baseNow - 3 * dayMs)
    commitMemoryEdits(db, [{
      op: 'add', bucket: 'user', category: 'preference', content: 'Dummy forget item', sourceMessageIds: [mForForget.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow - 3 * dayMs, redact: identityRedact, author: { kind: 'router' } })
    forgetMemoryItem(db, 'u1', baseNow - 2 * dayMs)
    const forgetRev = latestForgetRevision(db)

    const commitRes = commitChatForgetSweep(db, {
      expectedForgetRevision: forgetRev,
      matchedWatchIds: [watchId],
      matchedCandidateIds: [candAsyncId],
      matchedExchangeIds: [],
      matchedObservationIds: [],
      checkedWatchIds: [],
      checkedCandidateIds: [],
      checkedObservationIds: [obsWatchExId, obsSweepCandId],
      now: baseNow - dayMs,
    })
    expect(commitRes.status).toBe('applied')
    expect(getObsRow(db, obsWatchExId).status).toBe('forgotten')
    expect(getObsRow(db, obsWatchExId).draft_fact).toBe('')
    expect(getObsRow(db, obsSweepCandId).status).toBe('forgotten')
    expect(getObsRow(db, obsSweepCandId).draft_fact).toBe('')
    expect(db.prepare('SELECT status, linked_observation_id FROM chat_interest_candidates WHERE id = ?').get(candAsyncId))
      .toEqual({ status: 'suppressed', linked_observation_id: null })

    // C. When chatDreamRadarSchemaAvailable(db) is false, cascadeForgetChatRadarSync still cascades observations if memory_observations exists
    const obsFallbackId = proposeObservation(db, {
      msgId: mIdentity.id,
      draftFact: 'Fallback cascade target fact',
      snapshotForgetRevision: forgetRev,
      now: baseNow - hourMs,
    })
    db.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TABLE IF EXISTS router_ambient_exposures;
      DROP TABLE IF EXISTS watch_links;
      DROP TABLE IF EXISTS watch_sources;
      DROP TABLE IF EXISTS ambient_notices;
      DROP TABLE IF EXISTS watch_items;
      PRAGMA foreign_keys = ON;
      PRAGMA user_version = 42;
    `)
    expect(chatDreamRadarSchemaAvailable(db)).toBe(false)
    expect(memoryObservationsSchemaAvailable(db)).toBe(true)
    cascadeForgetChatRadarSync(db, {
      forgottenItemIds: [],
      forgottenMessageIds: [],
      guardTexts: ['Fallback cascade target fact'],
      revision: forgetRev + 1,
      now: baseNow,
    })
    expect(getObsRow(db, obsFallbackId).status).toBe('forgotten')
  })

  it('6. fake-agy memory-scenario parses pendingObservations/provisionalObservations, resolves dynamic UUIDs, and preserves backward compatibility', () => {
    // A. Backward-compatible array & object triage prompt
    const legacyTriage = readMemoryPrompt('Triage this window of authenticated human messages\n["hello"]')
    expect(legacyTriage?.channel).toBe('memory_triage')
    expect(memoryReply(legacyTriage!)).toEqual({ decision: 'skip' })

    // B. Triage with pendingObservations + multiline static prompt
    const obsTriage = readMemoryPrompt(
      'Triage this window of authenticated human messages\nSecond static rule line\n' +
      JSON.stringify({
        messages: [{ human: 'Yes, I definitely prefer oat milk lattes' }],
        pendingObservations: [{ kind: 'preference', draftFact: 'Drinks oat milk lattes' }],
      }),
    )
    expect(obsTriage?.channel).toBe('memory_triage')
    expect(
      memoryReply(obsTriage!, memoryReplyStep.parse({
        type: 'memory_reply',
        decision: 'distill',
        contains: ['oat milk lattes'],
      })),
    ).toEqual({ decision: 'distill' })

    // C. Backward-compatible memory_extract without observations omits 'observations' key
    const obs1Id = randomUUID()
    const obs2Id = randomUUID()
    const obs3Id = randomUUID()
    const extractInput = readMemoryPrompt(
      'Review this completed conversation window.\n' +
      JSON.stringify({
        messages: [{ id: 'msg-1', human: 'Also forget that BlueBottle habit' }],
        snapshot: '(empty)',
        provisionalObservations: [
          { id: obs1Id, kind: 'preference', bucket: 'user', draftFact: 'Drinks oat milk lattes', scopeNote: 'Weekends' },
          { id: obs2Id, kind: 'habit', bucket: 'user', draftFact: 'Morning journaling habit' },
          { id: obs3Id, kind: 'preference', bucket: 'user', draftFact: 'BlueBottle coffee routine' },
        ],
      }),
    )!
    expect(extractInput.channel).toBe('memory_extract')
    expect(memoryReply(extractInput)).toEqual({ operations: [] })

    // D. Dynamic UUID resolution for corroborate (match), promote (index), and forget ('obs_match:...')
    const reply = memoryReply(extractInput, memoryReplyStep.parse({
      type: 'memory_reply',
      operations: [
        { op: 'forget', bucket: 'user', targets: ['obs_match:BlueBottle'] },
      ],
      observations: [
        { op: 'propose', kind: 'ongoing_fact', draftFact: 'Migrating server to Rust', sourceMessageIds: ['msg-1'] },
        { op: 'corroborate', observationMatch: 'oat milk', sourceMessageIds: ['msg-1'] },
        { op: 'promote', observationIndex: 1, memoryOp: 'add', sourceMessageIds: ['msg-1'] },
      ],
    })) as {
      operations: Array<{ op: string; targets?: string[] }>
      observations: Array<Record<string, unknown>>
    }

    expect(reply.operations).toEqual([{ op: 'forget', bucket: 'user', targets: [obs3Id] }])
    expect(reply.observations).toHaveLength(3)
    expect(reply.observations[1]).toEqual({
      op: 'corroborate',
      observationId: obs1Id,
      sourceMessageIds: ['msg-1'],
    })
    expect(reply.observations[2]).toEqual({
      op: 'promote',
      observationId: obs2Id,
      memoryOp: 'add',
      sourceMessageIds: ['msg-1'],
    })
    // Ensure strict Wave 0 Zod schemas accept the resolved objects (no leftover observationMatch/observationIndex)
    expect(() => corroborateObservationSchema.parse(reply.observations[1])).not.toThrow()
    expect(() => promoteObservationSchema.parse(reply.observations[2])).not.toThrow()

    // E. memory_dream & chat_radar_dream parse provisionalObservations cleanly
    const dreamInput = readMemoryPrompt(
      'Orient: inspect both memory buckets\n' +
      JSON.stringify({
        sessions: [],
        snapshot: '(empty)',
        provisionalObservations: [{ id: obs2Id, kind: 'habit', draftFact: 'Morning journaling habit' }],
      }),
    )!
    expect(dreamInput.channel).toBe('memory_dream')
    const dreamReply = memoryReply(dreamInput, memoryReplyStep.parse({
      type: 'memory_reply',
      observations: [{ op: 'promote', observationMatch: 'journaling', sourceMessageIds: ['msg-2'] }],
    })) as { observations: Array<Record<string, unknown>> }
    expect(dreamReply.observations[0]).toEqual({
      op: 'promote',
      observationId: obs2Id,
      sourceMessageIds: ['msg-2'],
    })

    const radarInput = readMemoryPrompt(
      'CHAT_RADAR_DREAM\nLine 2\n' +
      JSON.stringify({
        sessions: [],
        provisionalObservations: [{ kind: 'ongoing_fact', bucket: 'memory', draftFact: 'Investigating WebGPU' }],
      }),
    )!
    expect(radarInput.channel).toBe('chat_radar_dream')
    expect(memoryReply(radarInput, memoryReplyStep.parse({
      type: 'memory_reply',
      contains: ['Investigating WebGPU'],
    }))).toEqual({ candidateUpserts: [], resolutions: [] })
  })
})
