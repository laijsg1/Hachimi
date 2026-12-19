import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { memoryReply, memoryReplyStep, readMemoryPrompt } from '../../../tools/fake-agy/src/memory-scenario.ts'
import { getAmbientGrant } from '../src/db/ambient.ts'
import { openDatabase } from '../src/db/database.ts'
import { claimDream, commitDream, dreamDue, memoryPressureRatio, releaseDream } from '../src/db/memory-dream.ts'
import { readMemory, readTieredMemory, recordHumanMemoryMessage } from '../src/db/memory-items.ts'
import { claimReview, finishReview } from '../src/db/memory-review.ts'
import {
  clearMemoryPressureReliefNeeded,
  coreMemoryPressure,
  isMemoryPressureReliefNeeded,
  markMemoryPressureReliefNeeded,
} from '../src/db/memory-tier-helpers.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { CHAT_AMBIENT_GRANT_ID } from '../src/db/migration-chat-dream-radar.ts'
import { createSession, insertTimelineMessage } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { memoryLineBytes, memoryLimits, tieredMemorySnapshot } from '../src/memory-format.ts'
import { createAttemptTelemetryBuffer } from '../src/memory-pipeline-telemetry.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { buildChatRadarDreamPayload, resolveRadarMemoryAction } from '../src/services/chat-dream-helpers.ts'
import { runChatRadarDream } from '../src/services/chat-dream-radar.ts'
import { createMemoryCoordinator } from '../src/services/memory-coordinator.ts'
import { runDream } from '../src/services/memory-dream.ts'
import { resolveWindowEdits, reviewWindow } from '../src/services/memory-reviewer.ts'

const now = Date.UTC(2026, 11, 18, 12, 0, 0)
const redact = (s: string) => s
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
  writeFileSync(keysPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
  return createVaultStore(dir, keysPath)
}

function addHumanMessage(
  db: ReturnType<typeof openDatabase>,
  sessionId: string,
  text: string,
  atMs = now - 900_000,
  reviewed = true,
) {
  const msg = insertTimelineMessage(db, {
    id: randomUUID(),
    sessionId,
    role: 'user',
    text,
    turnId: null,
    localId: null,
    attachments: [],
    createdAtMs: atMs,
  })
  recordHumanMemoryMessage(db, msg.id)
  if (reviewed) {
    db.prepare('UPDATE memory_review_watermarks SET reviewed_through_seq = max(reviewed_through_seq, ?) WHERE session_id = ?')
      .run(msg.seq, sessionId)
  }
  return msg
}

function fillCoreMemoryToRatio(
  db: ReturnType<typeof openDatabase>,
  targetRatio: number,
  prefix = 'Historical ongoing project note ',
) {
  const targetBytes = Math.ceil(memoryLimits.memory * targetRatio)
  let idx = 0
  while ((readTieredMemory(db).budgets?.memory.usedBytes ?? 0) < targetBytes) {
    const remaining = targetBytes - (readTieredMemory(db).budgets?.memory.usedBytes ?? 0)
    const contentLen = Math.min(460, Math.max(80, remaining + 40))
    const label = `${prefix}${String(idx++).padStart(2, '0')} `
    const content = label + 'x'.repeat(Math.max(10, contentLen - label.length))
    const res = commitMemoryEdits(
      db,
      [{ op: 'add', bucket: 'memory', category: 'ongoing_fact', content }],
      { snapshotRevision: readMemory(db).revision, now: now - 1_000_000 + idx, author: { kind: 'router' }, redact },
    )
    if (res.applied === 0) break
  }
}

describe('Track 3b Wave 1.1 Lane 1C — Dream 85% Pressure Valve, Tier Awareness & fake-agy', () => {
  it('below 85% Core pressure: omits empty archival marker, never triggers pressure valve, and rejects archival demotion', async () => {
    using db = openDatabase(':memory:')
    const dir = tempDir('hch-dream-below85-')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 2_000_000)

    // Fill Core memory between 80% and 84.9% -> no competing 80% threshold.
    for (let i = 0; i < 12; i++) {
      commitMemoryEdits(
        db,
        [{ op: 'add', bucket: 'memory', category: 'ongoing_fact', content: `Core fact ${i}: ` + 'k'.repeat(465) }],
        { snapshotRevision: readMemory(db).revision, now: now - 1_000_000 + i, author: { kind: 'router' }, redact },
      )
    }
    const memBudget = readTieredMemory(db).budgets!.memory
    expect(memBudget.usedBytes / memBudget.limitBytes).toBeGreaterThan(0.8)
    expect(memBudget.usedBytes / memBudget.limitBytes).toBeLessThan(memoryPressureRatio)
    expect(dreamDue(db, now)).toBe(false)

    addHumanMessage(db, sessionId, 'Just a routine check-in note', now - 900_000, true)
    let seenPrompt = ''
    const applied = await runDream(db, {
      now: () => now,
      shutdown: new AbortController().signal,
      vault,
      channel: {
        async infer(_tier, prompt) {
          seenPrompt = prompt
          return JSON.stringify({
            operations: [
              { op: 'replace', bucket: 'memory', targets: ['m1'], content: 'Core fact 0: ' + 'k'.repeat(465), tier: 'archival' },
            ],
          })
        },
      },
    })

    // Demotion below 85% is dropped cleanly and all items remain strictly 'core'.
    expect(applied).toBe(0)
    const payload = JSON.parse(seenPrompt.slice(seenPrompt.indexOf('\n') + 1)) as {
      pressureBuckets: string[]
      snapshot: string
    }
    expect(payload.pressureBuckets).toEqual([])
    expect(payload.snapshot).not.toContain('[archival ')
    expect(readTieredMemory(db).items.every((item) => item.tier === 'core')).toBe(true)
  })

  it('at >= 85% Core pressure: Reviewer budget_exceeded preserves deferred observation, Dream runs on 15m pressure backoff, demotes ongoing_fact -> archival, drops Core < 85%, and clears pressure flag', async () => {
    using db = openDatabase(':memory:')
    const dir = tempDir('hch-dream-above85-')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 10_000_000)

    // Seed Core memory to ~96% so a 450-byte Reviewer add hits budget_exceeded.
    fillCoreMemoryToRatio(db, 0.96, 'Cold historical fact ')
    commitMemoryEdits(
      db,
      [{ op: 'add', bucket: 'user', category: 'preference', content: 'User prefers concise TypeScript diffs' }],
      { snapshotRevision: readMemory(db).revision, now: now - 900_000, author: { kind: 'router' }, redact },
    )
    const initialTiered = readTieredMemory(db)
    expect(coreMemoryPressure(initialTiered.items).pressured).toBe(true)
    const coldFacts = initialTiered.items.filter((i) => i.category === 'ongoing_fact')
    expect(coldFacts.length).toBeGreaterThanOrEqual(4)

    // Simulate a Dream run 20m ago (within 24h daily interval, past 15m backoff).
    const firstDream = claimDream(db, now - 20 * 60_000)!
    expect(commitDream(db, firstDream, [], now - 20 * 60_000, redact)).toBe(0)
    releaseDream(db, firstDream.token)
    expect(dreamDue(db, now)).toBe(false)

    // Reviewer attempts to add a 450-char ongoing_fact -> budget_exceeded -> preserved as deferred observation & sets pressure flag.
    const msg = addHumanMessage(db, sessionId, 'Please remember active Q4 migration deadline is 2026-12-31.', now - 950_000, false)
    const review = claimReview(db, sessionId, now - 900_000, 'consolidate')!
    const blockedAddRes = finishReview(
      db,
      review,
      [{
        op: 'add',
        bucket: 'memory',
        category: 'ongoing_fact',
        content: 'Active Q4 migration deadline is 2026-12-31 ' + 'd'.repeat(380),
        sourceMessageIds: [msg.id],
      }],
      now - 900_000,
      redact,
    )
    expect(blockedAddRes).toBe(0)
    expect(isMemoryPressureReliefNeeded(db)).toBe(true)

    const obsRow = db.prepare("SELECT scope_note, draft_fact, status FROM memory_observations WHERE scope_note = 'deferred:budget_exceeded'").get() as
      | { scope_note?: string; draft_fact?: string; status?: string }
      | undefined
    expect(obsRow?.status).toBe('provisional')
    expect(obsRow?.draft_fact).toContain('Active Q4 migration deadline')

    // Now dreamDue returns true even inside 24h because memory_pressure_relief_needed is set and 15m elapsed.
    expect(dreamDue(db, now - 10 * 60_000)).toBe(false)
    expect(dreamDue(db, now)).toBe(true)

    // Coordinator idle tick prioritizes running Dream to relieve pressure!
    let dreamPromptSeen = ''
    let idle = false
    const coordinator = createMemoryCoordinator(db, {
      now: () => now,
      shutdown: new AbortController().signal,
      isIdle: () => idle,
      publish() {},
      vault,
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return '{"decision":"skip"}'
          if (prompt.startsWith('CHAT_RADAR_DREAM')) return '{"candidateUpserts":[],"resolutions":[]}'
          if (prompt.startsWith('Orient: inspect both memory buckets')) {
            dreamPromptSeen = prompt
            return JSON.stringify({
              operations: [
                // User bucket demotion MUST be dropped even under memory pressure!
                { op: 'replace', bucket: 'user', targets: ['u1'], content: 'User prefers concise TypeScript diffs', tier: 'archival' },
                // Demote 3 cold ongoing_fact items to archival to drop Core < 85%.
                { op: 'replace', bucket: 'memory', targets: [coldFacts[0]!.handle!], content: coldFacts[0]!.content, tier: 'archival' },
                { op: 'replace', bucket: 'memory', targets: [coldFacts[1]!.handle!], content: coldFacts[1]!.content, tier: 'archival' },
                { op: 'replace', bucket: 'memory', targets: [coldFacts[2]!.handle!], content: coldFacts[2]!.content, tier: 'archival' },
              ],
            })
          }
          return '{"operations":[]}'
        },
      },
    })

    try {
      await coordinator.tickIdle()
      idle = true
      const maintainOut = await coordinator.tickIdle()
      expect(maintainOut.result.dream).toBe(2)
    } finally {
      await coordinator.close()
    }

    const payload = JSON.parse(dreamPromptSeen.slice(dreamPromptSeen.indexOf('\n') + 1)) as {
      pressureBuckets: string[]
      snapshot: string
      provisionalObservations?: Array<{ draftFact: string }>
    }
    expect(payload.pressureBuckets).toEqual(['memory'])
    expect(payload.snapshot).toContain('[archival 0/')
    expect(payload.provisionalObservations?.some((o) => o.draftFact.includes('Active Q4 migration deadline'))).toBe(true)

    const afterTiered = readTieredMemory(db)
    expect(coreMemoryPressure(afterTiered.items).pressured).toBe(false)
    expect(afterTiered.budgets!.memory.usedBytes).toBeLessThan(afterTiered.budgets!.memory.limitBytes * memoryPressureRatio)
    expect(afterTiered.items.filter((i) => i.tier === 'archival')).toHaveLength(2)
    expect(afterTiered.items.find((i) => i.content === 'User prefers concise TypeScript diffs')?.tier).toBe('core')
    expect(isMemoryPressureReliefNeeded(db)).toBe(false)

    // Verify commitDream does NOT clear memory_pressure_relief_needed if Core stays pressured:
    // (a) no-op edits while pressured
    fillCoreMemoryToRatio(db, 0.96, 'Refill pressure ')
    markMemoryPressureReliefNeeded(db)
    const noopDream = claimDream(db, now + 900_000)!
    expect(commitDream(db, noopDream, [], now + 900_000, redact)).toBe(0)
    releaseDream(db, noopDream.token)
    expect(isMemoryPressureReliefNeeded(db)).toBe(true)

    // (b) archival-only edit OR archival->core promotion while Core remains >= 85% MUST NOT clear pressure flag!
    const archivedItem = readTieredMemory(db).items.find((i) => i.tier === 'archival')!
    expect(archivedItem).toBeDefined()
    const archEditDream = claimDream(db, now + 1_800_000)!
    expect(
      commitDream(
        db,
        archEditDream,
        [{ op: 'replace', bucket: 'memory', targets: [archivedItem.handle!], content: archivedItem.content + ' (edited)' }],
        now + 1_800_000,
        redact,
      ),
    ).toBe(1)
    releaseDream(db, archEditDream.token)
    expect(coreMemoryPressure(readTieredMemory(db).items).pressured).toBe(true)
    expect(isMemoryPressureReliefNeeded(db)).toBe(true)

    // (c) partial Core demotion that still leaves Core >= 85% MUST NOT clear pressure flag!
    const stillPressuredCore = readTieredMemory(db).items.filter((i) => i.tier === 'core' && i.category === 'ongoing_fact')
    const partialDream = claimDream(db, now + 2_700_000)!
    expect(
      commitDream(
        db,
        partialDream,
        [{ op: 'replace', bucket: 'memory', targets: [stillPressuredCore[0]!.handle!], content: stillPressuredCore[0]!.content, tier: 'archival' }],
        now + 2_700_000,
        redact,
      ),
    ).toBe(1)
    releaseDream(db, partialDream.token)
    expect(coreMemoryPressure(readTieredMemory(db).items).pressured).toBe(true)
    expect(isMemoryPressureReliefNeeded(db)).toBe(true)

    // (d) demoting enough Core items to actually drop Core < 85% DOES clear pressure flag!
    const dropBelowDream = claimDream(db, now + 3_600_000)!
    const toDrop = readTieredMemory(db).items.filter((i) => i.tier === 'core' && i.category === 'ongoing_fact').slice(0, 2)
    expect(
      commitDream(
        db,
        dropBelowDream,
        toDrop.map((item) => ({ op: 'replace' as const, bucket: 'memory' as const, targets: [item.handle!], content: item.content, tier: 'archival' as const })),
        now + 3_600_000,
        redact,
      ),
    ).toBeGreaterThanOrEqual(1)
    releaseDream(db, dropBelowDream.token)
    expect(coreMemoryPressure(readTieredMemory(db).items).pressured).toBe(false)
    expect(isMemoryPressureReliefNeeded(db)).toBe(false)
    clearMemoryPressureReliefNeeded(db)
  })

  it('Reviewer sees archived items in snapshot, can reinforce or promote archival -> core, and NEVER demotes to archival', async () => {
    using db = openDatabase(':memory:')
    const dir = tempDir('hch-reviewer-tier-')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 5_000_000)

    // Seed pressure, demote m1 to archival, then drop Core < 85%
    fillCoreMemoryToRatio(db, 0.88, 'Archive candidate ')
    const targetSeed = readTieredMemory(db).items[0]!
    const dreamSnap = claimDream(db, now - 2_000_000)!
    expect(
      commitDream(
        db,
        dreamSnap,
        [{ op: 'replace', bucket: 'memory', targets: [targetSeed.handle!], content: targetSeed.content, tier: 'archival' }],
        now - 2_000_000,
        redact,
      ),
    ).toBe(1)
    releaseDream(db, dreamSnap.token)

    const archived = readTieredMemory(db).items.find((i) => i.tier === 'archival')!
    expect(archived).toBeDefined()
    const coreKeep = readTieredMemory(db).items.find((i) => i.tier === 'core')!
    expect(coreKeep).toBeDefined()

    // 1. Reviewer schema rejects demotion to archival (tier: 'archival').
    const msgDemote = addHumanMessage(db, sessionId, 'Testing reviewer demotion rejection', now - 1_000_000, false)
    const winDemote = claimReview(db, sessionId, now - 900_000, 'consolidate')!
    let reviewerSnapshot = ''
    const demoteRes = await reviewWindow(db, winDemote, {
      now: () => now - 900_000,
      shutdown: new AbortController().signal,
      vault,
      channel: {
        async infer(tier, prompt) {
          if (tier === 'hydrogen') return '{"decision":"distill"}'
          reviewerSnapshot = (JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { snapshot: string }).snapshot
          return JSON.stringify({
            operations: [
              { op: 'replace', bucket: 'memory', targets: [coreKeep.handle!], content: coreKeep.content, tier: 'archival', sourceMessageIds: [msgDemote.id] },
            ],
          })
        },
      },
    })
    expect(demoteRes).toBe('retry')
    expect(reviewerSnapshot).toContain('[archival ')
    expect(reviewerSnapshot).toContain(`[${archived.handle}]`)

    // Also verify resolveWindowEdits drops any direct archival demotion attempt when allowArchivalDemotion is false.
    expect(
      resolveWindowEdits(
        [{ op: 'replace', bucket: 'memory', targets: [coreKeep.handle!], content: coreKeep.content, tier: 'archival', sourceMessageIds: [msgDemote.id] }],
        readTieredMemory(db).items,
        new Set([msgDemote.id]),
      ),
    ).toEqual([])

    // 2. Reviewer can reinforce an archived item (stays archival) and promote an archived item back to 'core' on new evidence!
    const winPromote = claimReview(db, sessionId, now - 800_000, 'consolidate')!
    const promoteRes = await reviewWindow(db, winPromote, {
      now: () => now - 800_000,
      shutdown: new AbortController().signal,
      vault,
      channel: {
        async infer(tier) {
          if (tier === 'hydrogen') return '{"decision":"distill"}'
          return JSON.stringify({
            operations: [
              { op: 'reinforce', bucket: 'memory', targets: [archived.handle!], sourceMessageIds: [msgDemote.id] },
              { op: 'replace', bucket: 'memory', targets: [archived.handle!], content: archived.content, tier: 'core', sourceMessageIds: [msgDemote.id] },
            ],
          })
        },
      },
    })
    expect(promoteRes).toBe(1)
    const promoted = readTieredMemory(db).items.find((i) => i.factKey === archived.factKey)!
    expect(promoted.tier).toBe('core')
    expect(readTieredMemory(db).items.filter((i) => i.tier === 'archival')).toHaveLength(0)

    // Verify rendered tieredMemorySnapshot omits [archival ...] once archival is empty.
    expect(tieredMemorySnapshot(readTieredMemory(db).items)).not.toContain('[archival ')
  })

  it('Chat Dream Radar sees archival items in activeMemory, promotes archival -> core via replace, keeps add strictly core, and never demotes', async () => {
    using db = openDatabase(':memory:')
    const dir = tempDir('hch-radar-tier-')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 5_000_000)
    expect(getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)?.enabled).toBe(true)

    fillCoreMemoryToRatio(db, 0.96, 'Radar archived baseline ')
    const items = readTieredMemory(db).items
    const toArchive = items[0]!
    const secondToArchive = items[1]!
    const coreTarget = items[2]!

    const dreamSnap = claimDream(db, now - 2_000_000)!
    expect(
      commitDream(
        db,
        dreamSnap,
        [
          { op: 'replace', bucket: 'memory', targets: [toArchive.handle!], content: toArchive.content, tier: 'archival' },
          { op: 'replace', bucket: 'memory', targets: [secondToArchive.handle!], content: secondToArchive.content, tier: 'archival' },
        ],
        now - 2_000_000,
        redact,
      ),
    ).toBe(2)
    releaseDream(db, dreamSnap.token)

    // Unit check on resolveRadarMemoryAction & buildChatRadarDreamPayload
    const tieredNow = readTieredMemory(db)
    const archivedOne = tieredNow.items.find((i) => i.factKey === toArchive.factKey)!
    const archivedTwo = tieredNow.items.find((i) => i.factKey === secondToArchive.factKey)!
    const coreOne = tieredNow.items.find((i) => i.factKey === coreTarget.factKey)!
    expect(archivedOne.tier).toBe('archival')

    const payload = buildChatRadarDreamPayload({
      deps: {
        now: () => now,
        shutdown: new AbortController().signal,
        vault,
        channel: { async infer() { return '{}' } },
      },
      semanticDate: '2026-12-18',
      nonEmptyGroups: [],
      visibleCandidates: [],
      existingWatches: [],
      activeMemory: tieredNow.items,
      recentDismissals: [],
    })
    expect(payload.activeMemory.find((m) => m.handle === archivedOne.handle)?.tier).toBe('archival')
    expect(payload.activeMemory.find((m) => m.handle === coreOne.handle)?.tier).toBeUndefined()

    const byRef = new Map(tieredNow.items.map((m) => [m.handle!, m]))
    const buf = createAttemptTelemetryBuffer()
    // Reject memoryTier: 'archival' in Radar!
    expect(
      resolveRadarMemoryAction({
        opId: 'op:bad-demote',
        upsert: {
          topicKey: 'bad-demote',
          title: 'Bad',
          anchor: 'Bad',
          entityKind: null,
          entityId: null,
          publicSearchQuery: null,
          basis: 'deep_single_episode_investigation',
          shouldSaveInterestMemory: true,
          memoryOp: 'replace',
          memoryTargets: [coreOne.handle!],
          memoryFact: coreOne.content,
          memoryTier: 'archival',
          shouldTrackPublicWatch: false,
          checkFirstPoll: false,
          evidenceMessageIds: ['m1'],
        },
        activeMemByRef: byRef,
        mergedEvidenceIds: ['m1'],
        rawEvidenceIds: ['m1'],
        qualifies: true,
        hasValidOrDismissedWatchIntent: false,
        redact,
        buffer: buf,
      }),
    ).toEqual({})

    // Radar promotes archivedTwo -> core via replace!
    const promoteAction = resolveRadarMemoryAction({
      opId: 'op:promote',
      upsert: {
        topicKey: 'revived-topic',
        title: 'Revived',
        anchor: 'Revived',
        entityKind: null,
        entityId: null,
        publicSearchQuery: null,
        basis: 'independent_recurring_interest',
        shouldSaveInterestMemory: true,
        memoryOp: 'replace',
        memoryTargets: [archivedTwo.handle!],
        memoryFact: archivedTwo.content,
        memoryTier: 'core',
        shouldTrackPublicWatch: false,
        checkFirstPoll: false,
        evidenceMessageIds: ['m1'],
      },
      activeMemByRef: byRef,
      mergedEvidenceIds: ['m1'],
      rawEvidenceIds: ['m1'],
      qualifies: true,
      hasValidOrDismissedWatchIntent: false,
      redact,
      buffer: buf,
    })
    expect(promoteAction.memoryEdit).toMatchObject({
      op: 'replace',
      targets: [archivedTwo.handle!],
      tier: 'core',
    })

    // End-to-end runChatRadarDream sees archival in activeMemory, promotes archivedOne -> core, and adds user preference as core.
    const msg = addHumanMessage(db, sessionId, 'Reviving my interest in that topic, and please keep replies brief.', now - 900_000, true)
    let radarPayloadActiveMem: Array<{ handle: string; tier?: string }> = []
    const radarApplied = await runChatRadarDream(db, {
      now: () => now,
      shutdown: new AbortController().signal,
      vault,
      channel: {
        async infer(_tier, prompt) {
          const parsed = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)) as {
            activeMemory: Array<{ handle: string; tier?: string }>
          }
          radarPayloadActiveMem = parsed.activeMemory
          return JSON.stringify({
            candidateUpserts: [
              {
                topicKey: 'revived-interest',
                title: 'Revived interest',
                anchor: 'Alert on updates',
                entityKind: null,
                entityId: null,
                publicSearchQuery: null,
                basis: 'independent_recurring_interest',
                shouldSaveInterestMemory: true,
                memoryOp: 'replace',
                memoryTargets: [archivedOne.handle!],
                memoryFact: archivedOne.content,
                shouldTrackPublicWatch: false,
                evidenceMessageIds: [msg.id],
              },
              {
                topicKey: 'brief-replies',
                title: 'Brief replies preference',
                anchor: 'User preference',
                entityKind: null,
                entityId: null,
                publicSearchQuery: null,
                basis: 'explicit_tracking_request',
                shouldSaveInterestMemory: true,
                memoryOp: 'add',
                memoryCategory: 'response_style',
                memoryBucket: 'user',
                memoryFact: 'Prefers brief replies',
                shouldTrackPublicWatch: false,
                evidenceMessageIds: [msg.id],
              },
            ],
            resolutions: [],
          })
        },
      },
    })

    expect(radarApplied).toBe(2)
    expect(radarPayloadActiveMem.find((m) => m.handle === archivedOne.handle)?.tier).toBe('archival')
    const postRadar = readTieredMemory(db).items
    expect(postRadar.find((i) => i.factKey === archivedOne.factKey)?.tier).toBe('core')
    expect(postRadar.find((i) => i.content === 'Prefers brief replies')?.tier).toBe('core')
    // archivedTwo remained untouched in archival!
    expect(postRadar.find((i) => i.factKey === archivedTwo.factKey)?.tier).toBe('archival')
    expect(memoryLineBytes(postRadar.find((i) => i.factKey === archivedOne.factKey)!)).toBeGreaterThan(0)
  })

  it('fake-agy memoryReplyStep & memoryReply parse and emit optional tier cleanly for Dream and Reviewer/Radar', () => {
    const step = memoryReplyStep.parse({
      type: 'memory_reply',
      operations: [
        { op: 'replace', bucket: 'memory', targets: ['m1'], content: 'Cold item', tier: 'archival' },
        { op: 'replace', bucket: 'memory', targets: ['m2'], content: 'Revived item', tier: 'core' },
      ],
    })
    const promptInput = readMemoryPrompt(
      'Orient: inspect both memory buckets\n' + JSON.stringify({ sessions: [], snapshot: '[memory 6200/7168B (86%)]\n- [m1] Cold item' }),
    )!
    const reply = memoryReply(promptInput, step) as { operations: Array<{ tier?: string; targets?: string[] }> }
    expect(reply.operations).toEqual([
      { op: 'replace', bucket: 'memory', targets: ['m1'], content: 'Cold item', tier: 'archival' },
      { op: 'replace', bucket: 'memory', targets: ['m2'], content: 'Revived item', tier: 'core' },
    ])
  })
})
