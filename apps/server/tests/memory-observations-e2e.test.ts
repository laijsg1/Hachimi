import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ModelTierChannel } from '../src/acp/model-tier-channel.ts'
import { launchAcpProcess } from '../src/acp/process-launcher.ts'
import { RouterAcpExecutor } from '../src/acp/router-acp-executor.ts'
import { prepareRouterCwd } from '../src/acp/router-profile.ts'
import { routerArgs, zeroToolAgentArgs } from '../src/acp/scoped-router.ts'
import { ambientWatches } from '../src/db/ambient-watch.ts'
import { changeAmbientGrant } from '../src/db/ambient.ts'
import { isCandidateTopicKeySuppressed, listActiveChatCandidates } from '../src/db/chat-dream-radar.ts'
import { indexRecall } from '../src/db/context-recall.ts'
import { classifyArchivedExchangeContamination } from '../src/db/context-suppression.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { listActiveForgottenGuards } from '../src/db/memory-forget-chain.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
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
  evictExcessMemoryObservations,
  expireStaleMemoryObservations,
  listVisibleMemoryObservations,
  maxMemoryReviewDreamObservations,
  memoryObservationTtlMs,
} from '../src/db/memory-observations.ts'
import { claimReview } from '../src/db/memory-review.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { CHAT_AMBIENT_GRANT_ID } from '../src/db/migration-chat-dream-radar.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { claimTask } from '../src/db/primary-tasks.ts'
import { insertRouterDecision } from '../src/db/router-decisions.ts'
import { readRouterSession } from '../src/db/router-sessions.ts'
import { createSession, insertTimelineMessage } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import type { MemoryPipelineEvent } from '../src/memory-pipeline-telemetry.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { sweepForgottenChatRadarDetailed } from '../src/services/chat-dream-forget-sweep.ts'
import { runChatRadarDream } from '../src/services/chat-dream-radar.ts'
import { createMemoryBudget } from '../src/services/memory-budget.ts'
import { runDream } from '../src/services/memory-dream.ts'
import { reviewWindow } from '../src/services/memory-reviewer.ts'
import { projectRouterInput } from '../src/services/router-projection.ts'
import { routerPrompt, routerSessionPrompt } from '../src/services/router-prompt.ts'
import { forgottenGuardPrompt } from '../src/services/memory-unlearn-guard.ts'

const baseNow = Date.UTC(2026, 11, 18, 12, 0, 0)
const hourMs = 3_600_000
const dayMs = 86_400_000
const identityRedact = (text: string) => text

const fakeAgyPath = fileURLToPath(new URL('../../../tools/fake-agy/src/main.ts', import.meta.url))

async function createFakeAgyChannel(dir: string, spec: object) {
  const scenarioPath = join(dir, 'scenario.json')
  const dumpPath = join(dir, 'dump')
  const wireLog = join(dir, 'wire')
  writeFileSync(scenarioPath, JSON.stringify({ steps: [], ...spec }))
  const cwd = await prepareRouterCwd(dir)
  const executor = new RouterAcpExecutor({
    cwd,
    port: 18077,
    available: () => true,
    cleanup: async () => {},
    launch: async () => launchAcpProcess({
      cwd,
      home: dir,
      executable: process.execPath,
      args: [fakeAgyPath, ...routerArgs, ...zeroToolAgentArgs],
      fakeAgy: { scenarioPath, gateDir: dir, dumpPath, wireLog },
    }, true),
  }, createMemoryBudget().reserveRouterResident)
  const channel = new ModelTierChannel(executor)
  return {
    channel,
    close: () => channel.close(),
  }
}

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()?.()
  }
})

function tempDir(prefix: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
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
  const vault = createVaultStore(dir, keysPath)
  vault.write(
    { recordId: 'rec_1', kind: 'api_credential', bindingHash: 'a'.repeat(64) },
    Buffer.from('secret-val', 'utf8'),
    baseNow,
  )
  return vault
}

let settledOrderCounter = 1
function addHumanTurn(
  db: ReturnType<typeof openDatabase>,
  sessionId: string,
  text: string,
  createdAtMs: number,
  options?: { id?: string; reviewed?: boolean; archiveExchange?: boolean },
) {
  const userId = options?.id ?? randomUUID()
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
  if (options?.archiveExchange) {
    const settledOrder = settledOrderCounter++
    db.prepare(`
      INSERT INTO archived_exchanges (
        user_message_id, session_id, user_seq, settled_seq, settled_order,
        entry_kind, user_excerpt, assistant_excerpt, attachment_summary, report_names, settled_at_ms
      ) VALUES (?, ?, ?, ?, ?, 'exchange', ?, 'noted', '', '[]', ?)
    `).run(userId, sessionId, msg.seq, msg.seq, settledOrder, text, createdAtMs + 1000)
    indexRecall(db, 'exchange', userId, sessionId, msg.seq, text, `${text}\nnoted`)
  }
  return msg
}

describe('Track 2b Wave 2: Memory Observations Cross-Lane E2E & Prompt Cache Invariance', () => {
  it('Scenario 1: Radar !memoryEligible ongoing_fact -> Dream promote(add) preserves [old, new] sources -> Forget Cascade clears obs, candidate & archived exchanges', async () => {
    const dir = tempDir('hch-2b-e2e-s1-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 10 * dayMs)
    const s2 = createSession(db, 'Vector Search Thread', baseNow - 9 * dayMs).id
    changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action: 'enable', grantGeneration: 1 }, baseNow - 10 * dayMs)

    // Radar Episode 1: !memoryEligible (single episode + watch intent) ongoing_fact -> chat_radar observation
    const t1 = baseNow - 7 * dayMs
    const m1 = addHumanTurn(db, s1, 'Evaluating qdrant/qdrant for local vector indexing', t1 - hourMs, {
      reviewed: true,
      archiveExchange: true,
    })
    const radarEvents: MemoryPipelineEvent[] = []
    await runChatRadarDream(db, {
      vault,
      now: () => t1,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => radarEvents.push(e),
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'repo:qdrant/qdrant',
              title: 'qdrant/qdrant',
              anchor: 'Track v1.13 quantization updates',
              entityKind: 'repo',
              entityId: 'qdrant/qdrant',
              publicSearchQuery: 'qdrant/qdrant',
              basis: 'independent_recurring_interest',
              shouldSaveInterestMemory: true,
              memoryCategory: 'ongoing_fact',
              memoryFact: 'Evaluating qdrant/qdrant for local vector indexing',
              shouldTrackPublicWatch: true,
              evidenceMessageIds: [m1.id],
            }],
            resolutions: [],
          })
        },
      },
    })

    expect(readMemory(db).items).toEqual([])
    expect(ambientWatches(db, t1)).toEqual([])
    expect(radarEvents.at(-1)?.observationsProposed).toBe(1)

    const candsAfter1 = listActiveChatCandidates(db, t1)
    expect(candsAfter1).toHaveLength(1)
    const cand1 = candsAfter1[0]!
    const obsId = cand1.linkedObservationId!
    expect(obsId).toBeTruthy()
    const obsAfter1 = db.prepare('SELECT origin, kind, status, source_message_ids_json FROM memory_observations WHERE id = ?')
      .get(obsId) as { origin: string; kind: string; status: string; source_message_ids_json: string }
    expect(obsAfter1).toEqual({
      origin: 'chat_radar',
      kind: 'ongoing_fact',
      status: 'provisional',
      source_message_ids_json: JSON.stringify([m1.id]),
    })

    // Episode 2: Dream receives chat_radar observation in provisionalObservations and promotes(add) with new m2 evidence
    const t2 = baseNow - 3 * dayMs
    const m2 = addHumanTurn(db, s2, 'Confirmed we are deploying qdrant/qdrant in staging', t2 - hourMs, {
      reviewed: true,
      archiveExchange: true,
    })

    let dreamPayloadObs: Array<{ id: string; origin?: string; kind: string; draftFact: string }> = []
    const dreamEvents: MemoryPipelineEvent[] = []
    const promotedCount = await runDream(db, {
      vault,
      now: () => t2,
      semanticNow: () => t2,
      semanticTimeZone: 'UTC',
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => dreamEvents.push(e),
      channel: {
        async infer(_tier, prompt) {
          const payload = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as {
            provisionalObservations?: Array<{ id: string; origin?: string; kind: string; draftFact: string }>
          }
          dreamPayloadObs = payload.provisionalObservations ?? []
          return JSON.stringify({
            operations: [],
            observations: [{
              op: 'promote',
              observationId: obsId,
              memoryOp: 'add',
              content: 'Deploying qdrant/qdrant in staging for vector indexing',
              sourceMessageIds: [m2.id],
            }],
          })
        },
      },
    })

    expect(promotedCount).toBe(1)
    expect(dreamPayloadObs.some((o) => o.id === obsId && o.draftFact.includes('qdrant/qdrant'))).toBe(true)
    expect(dreamEvents.at(-1)).toMatchObject({
      stage: 'memory_dream',
      outcome: 'committed',
      appliedCount: 1,
      observationsPromoted: 1,
    })

    const promotedItems = readMemory(db).items
    expect(promotedItems).toHaveLength(1)
    const promotedItem = promotedItems[0]!
    expect(promotedItem.category).toBe('ongoing_fact')
    expect(promotedItem.content).toBe('Deploying qdrant/qdrant in staging for vector indexing')

    // Both old Radar evidence (m1) and new Dream Episode 2 evidence (m2) are preserved in memory_item_sources
    const itemSources = (db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ?').all(promotedItem.id) as Array<{ message_id: string }>)
      .map((r) => r.message_id)
      .sort()
    expect(itemSources).toEqual([m1.id, m2.id].sort())

    // Observation is promoted with plaintext erased & candidate linked_observation_id cleared to NULL
    const obsAfterPromote = db.prepare(`
      SELECT status, promoted_item_id, draft_fact, scope_note, source_message_ids_json
      FROM memory_observations WHERE id = ?
    `).get(obsId) as {
      status: string
      promoted_item_id: string | null
      draft_fact: string
      scope_note: string | null
      source_message_ids_json: string
    }
    expect(obsAfterPromote).toEqual({
      status: 'promoted',
      promoted_item_id: promotedItem.id,
      draft_fact: '',
      scope_note: null,
      source_message_ids_json: '[]',
    })
    expect(db.prepare('SELECT linked_observation_id FROM chat_interest_candidates WHERE id = ?').get(cand1.id))
      .toEqual({ linked_observation_id: null })

    // Pre-forget sanity check on archived exchanges
    expect(classifyArchivedExchangeContamination(db, m1.id)).toBe('clean')
    expect(classifyArchivedExchangeContamination(db, m2.id)).toBe('clean')

    // User forgets the promoted memory item -> sync cascade forgets observation, suppresses candidate with opaque tombstone, clears archived exchanges
    const t3 = baseNow - dayMs
    forgetMemoryItem(db, promotedItem.id, t3)

    expect(readMemory(db).items).toEqual([])
    expect(db.prepare('SELECT status, promoted_item_id FROM memory_observations WHERE id = ?').get(obsId))
      .toEqual({ status: 'forgotten', promoted_item_id: null })

    const candAfterForget = db.prepare(`
      SELECT status, topic_key, title, anchor, linked_observation_id
      FROM chat_interest_candidates WHERE id = ?
    `).get(cand1.id) as {
      status: string
      topic_key: string
      title: string
      anchor: string
      linked_observation_id: string | null
    }
    expect(candAfterForget.status).toBe('suppressed')
    expect(candAfterForget.topic_key).toMatch(/^suppressed:[0-9a-f-]{36}$/u)
    expect(candAfterForget.title).toBe('')
    expect(candAfterForget.anchor).toBe('')
    expect(candAfterForget.linked_observation_id).toBeNull()
    expect(isCandidateTopicKeySuppressed(db, 'repo:qdrant/qdrant')).toBe(true)

    expect(classifyArchivedExchangeContamination(db, m1.id)).toBe('exclude')
    expect(classifyArchivedExchangeContamination(db, m2.id)).toBe('exclude')
    expect(
      db.prepare("SELECT count(*) AS n FROM recall_fts WHERE doc_kind = 'exchange' AND doc_id IN (?, ?)").get(m1.id, m2.id),
    ).toEqual({ n: 0 })
    expect(
      db.prepare("SELECT entity_key FROM chat_radar_suppressions WHERE kind = 'forget' AND entity_key IN (?, ?)")
        .all(`exchange:${m1.id}`, `exchange:${m2.id}`),
    ).toHaveLength(2)
  })

  it('Scenario 2: fake-agy full pipeline (propose -> Gate pendingObservations -> corroborate -> promote(reinforce) -> explicit forget(obsId) -> guard blocks re-propose)', async () => {
    const dir = tempDir('hch-2b-e2e-s2-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 10 * dayMs)

    // Seed an existing active user preference item u1 to test promote(reinforce)
    const mSeed = addHumanTurn(db, s1, 'I love manual pour-over coffee every morning', baseNow - 9 * dayMs)
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'user',
      category: 'preference',
      content: 'Enjoys pour-over coffee',
      sourceMessageIds: [mSeed.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow - 9 * dayMs, redact: identityRedact, author: { kind: 'router' } })
    const u1Before = readMemory(db).items[0]!

    // Pre-generate message IDs so fake-agy scenario JSON can reference exact IDs, while inserting each message per episode.
    const m1Id = randomUUID()
    const m2Id = randomUUID()
    const m3Id = randomUUID()
    const m4Id = randomUUID()
    const m5Id = randomUUID()

    const fixture = await createFakeAgyChannel(dir, {
      variants: [
        // Episode 1: Gate distill -> Reviewer proposes obs1 (split keyboards) & obs2 (NoonCafe with draft_fact + scope_note)
        {
          channel: 'memory_triage',
          contains: 'EP1:',
          steps: [{ type: 'memory_reply', decision: 'distill' }],
        },
        {
          channel: 'memory_extract',
          contains: 'EP1:',
          steps: [{
            type: 'memory_reply',
            observations: [
              {
                op: 'propose',
                kind: 'preference',
                draftFact: 'Uses ergonomic split keyboards',
                scopeNote: 'Prefers tactile switches',
                sourceMessageIds: [m1Id],
              },
              {
                op: 'propose',
                kind: 'preference',
                draftFact: 'Drinks matcha lattes at NoonCafe',
                scopeNote: 'Every Thursday at Sunset Blvd',
                sourceMessageIds: [m1Id],
              },
            ],
          }],
        },
        // Episode 2: Gate receives pendingObservations -> distill -> Reviewer corroborates via observationMatch
        {
          channel: 'memory_triage',
          contains: 'EP2:',
          steps: [{
            type: 'memory_reply',
            decision: 'distill',
            contains: ['Uses ergonomic split keyboards'],
          }],
        },
        {
          channel: 'memory_extract',
          contains: 'EP2:',
          steps: [{
            type: 'memory_reply',
            observations: [{
              op: 'corroborate',
              observationMatch: 'ergonomic split keyboards',
              draftFact: 'Uses ergonomic split keyboards with tactile switches',
              sourceMessageIds: [m2Id],
            }],
          }],
        },
        // Episode 3: Reviewer skips EP3 so Dream runs and promotes(reinforce) onto u1 via observationMatch
        {
          channel: 'memory_triage',
          contains: 'EP3:',
          steps: [{ type: 'memory_reply', decision: 'skip' }],
        },
        {
          channel: 'memory_dream',
          contains: 'EP3:',
          steps: [{
            type: 'memory_reply',
            contains: ['Uses ergonomic split keyboards with tactile switches'],
            observations: [{
              op: 'promote',
              observationMatch: 'ergonomic split keyboards',
              memoryOp: 'reinforce',
              targets: [u1Before.handle ?? 'u1'],
              sourceMessageIds: [m3Id],
            }],
          }],
        },
        // Episode 4: Reviewer explicitly forgets obs2 via obs_match:NoonCafe
        {
          channel: 'memory_triage',
          contains: 'EP4:',
          steps: [{ type: 'memory_reply', decision: 'distill' }],
        },
        {
          channel: 'memory_extract',
          contains: 'EP4:',
          steps: [{
            type: 'memory_reply',
            operations: [{
              op: 'forget',
              bucket: 'user',
              targets: ['obs_match:NoonCafe'],
            }],
          }],
        },
        // Episode 5: Reviewer tries to re-propose text matching scope_note -> memory_guard blocks fail-closed
        {
          channel: 'memory_triage',
          contains: 'EP5:',
          steps: [{ type: 'memory_reply', decision: 'distill' }],
        },
        {
          channel: 'memory_extract',
          contains: 'EP5:',
          steps: [{
            type: 'memory_reply',
            observations: [{
              op: 'propose',
              kind: 'preference',
              draftFact: 'Visits Sunset Blvd cafe',
              scopeNote: 'Every Thursday at Sunset Blvd',
              sourceMessageIds: [m5Id],
            }],
          }],
        },
        {
          channel: 'memory_guard',
          steps: [{ type: 'memory_reply' }],
        },
      ],
    })
    cleanups.push(() => fixture.close())

    const makeChannelDeps = (nowMs: number, events: MemoryPipelineEvent[]) => ({
      vault,
      now: () => nowMs,
      semanticNow: () => nowMs,
      semanticTimeZone: 'UTC',
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e: MemoryPipelineEvent) => events.push(e),
      channel: fixture.channel,
    })

    // --- Episode 1: propose ---
    const m1 = addHumanTurn(db, s1, 'EP1: Switched to split ergonomic keyboards; also went to NoonCafe', baseNow - 7 * dayMs, { id: m1Id, reviewed: false })
    const ep1Events: MemoryPipelineEvent[] = []
    const w1 = claimReview(db, s1, baseNow - 7 * dayMs + 1000, 'consolidate')!
    expect(w1.messages.map((m) => m.id)).toEqual([m1.id])
    await reviewWindow(db, w1, makeChannelDeps(baseNow - 7 * dayMs + 1000, ep1Events))
    expect(ep1Events[0]).toMatchObject({ stage: 'memory_review', outcome: 'committed', observationsProposed: 2 })
    const obsAfterEp1 = listVisibleMemoryObservations(db, baseNow - 6 * dayMs)
    expect(obsAfterEp1).toHaveLength(2)
    const obsKeyboard = obsAfterEp1.find((o) => o.draftFact.includes('ergonomic split keyboards'))!
    const obsCafe = obsAfterEp1.find((o) => o.draftFact.includes('NoonCafe'))!

    // --- Episode 2: Gate receives pendingObservations -> distill -> corroborate ---
    const m2 = addHumanTurn(db, s1, 'EP2: Confirmed split ergonomic keyboards save my wrists', baseNow - 6 * dayMs, { id: m2Id, reviewed: false })
    const ep2Events: MemoryPipelineEvent[] = []
    const w2 = claimReview(db, s1, baseNow - 6 * dayMs + 1000, 'consolidate')!
    expect(w2.messages.map((m) => m.id)).toEqual([m2.id])
    await reviewWindow(db, w2, makeChannelDeps(baseNow - 6 * dayMs + 1000, ep2Events))
    expect(ep2Events[0]).toMatchObject({ stage: 'memory_review', outcome: 'committed', observationsCorroborated: 1 })
    const obsKeyboardAfter2 = listVisibleMemoryObservations(db, baseNow - 5 * dayMs).find((o) => o.id === obsKeyboard.id)!
    expect(obsKeyboardAfter2.draftFact).toBe('Uses ergonomic split keyboards with tactile switches')
    expect(obsKeyboardAfter2.sourceMessageIds).toEqual([m1.id, m2.id])

    // --- Episode 3: Dream promotes(reinforce) onto u1 ---
    const m3 = addHumanTurn(db, s1, 'EP3: Brewing morning pour-over coffee on my split desk', baseNow - 5 * dayMs, { id: m3Id, reviewed: false })
    const w3 = claimReview(db, s1, baseNow - 5 * dayMs + 1000, 'consolidate')!
    await reviewWindow(db, w3, makeChannelDeps(baseNow - 5 * dayMs + 1000, []))
    const revBeforeReinforce = memoryRevision(db)
    const dreamEvents: MemoryPipelineEvent[] = []
    const dreamApplied = await runDream(db, makeChannelDeps(baseNow - 5 * dayMs + 2000, dreamEvents))
    expect(dreamApplied).toBe(0) // reinforce does NOT bump revision
    expect(dreamEvents.at(-1)).toMatchObject({
      stage: 'memory_dream',
      outcome: 'committed',
      memoriesReinforced: 1,
      observationsPromoted: 1,
    })
    expect(memoryRevision(db)).toBe(revBeforeReinforce)
    const u1AfterReinforce = readMemory(db).items.find((i) => i.id === u1Before.id)!
    expect(u1AfterReinforce.updatedAtMs).toBe(u1Before.updatedAtMs)
    const u1Sources = (db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ?').all(u1Before.id) as Array<{ message_id: string }>)
      .map((r) => r.message_id)
      .sort()
    expect(u1Sources).toEqual([mSeed.id, m1.id, m2.id, m3.id].sort())

    // --- Episode 4: Reviewer explicitly forgets obsCafe (with both draft_fact & scope_note) ---
    addHumanTurn(db, s1, 'EP4: Please forget that NoonCafe detail completely', baseNow - 4 * dayMs, { id: m4Id, reviewed: false })
    const revBeforeForget = memoryRevision(db)
    const ep4Events: MemoryPipelineEvent[] = []
    const w4 = claimReview(db, s1, baseNow - 4 * dayMs + 1000, 'consolidate')!
    const appliedForget = await reviewWindow(db, w4, makeChannelDeps(baseNow - 4 * dayMs + 1000, ep4Events))
    expect(appliedForget).toBe(1)
    const revAfterForget = memoryRevision(db)
    expect(revAfterForget).toBe(revBeforeForget + 1)

    const tombRow = db.prepare('SELECT created_revision, retired_revision, status, content FROM memory_items WHERE fact_key = ?')
      .get(`forgotten_obs:${obsCafe.id}`) as { created_revision: number; retired_revision: number; status: string; content: string }
    expect(tombRow).toEqual({
      created_revision: revAfterForget - 1,
      retired_revision: revAfterForget,
      status: 'forgotten',
      content: '[forgotten]',
    })
    expect(memoryAt(db, tombRow.created_revision).map((i) => i.content)).toEqual([u1Before.content])
    expect(memoryAt(db, tombRow.retired_revision).map((i) => i.content)).toEqual([u1Before.content])

    const guards = listActiveForgottenGuards(db, 'user').map((g) => g.redactedGuardText)
    expect(guards).toEqual(expect.arrayContaining(['Drinks matcha lattes at NoonCafe', 'Every Thursday at Sunset Blvd']))

    // --- Episode 5: Subsequent propose matching forgotten scope_note is Fail-Closed blocked by memory_guard ---
    addHumanTurn(db, s1, 'EP5: Hanging out at Sunset Blvd today', baseNow - 3 * dayMs, { id: m5Id, reviewed: false })
    const ep5Events: MemoryPipelineEvent[] = []
    const w5 = claimReview(db, s1, baseNow - 3 * dayMs + 1000, 'consolidate')!
    const appliedEp5 = await reviewWindow(db, w5, makeChannelDeps(baseNow - 3 * dayMs + 1000, ep5Events))
    expect(appliedEp5).toBe(0)
    expect(
      (ep5Events[0]?.drops?.guard_blocked_exact ?? 0) + (ep5Events[0]?.drops?.guard_blocked_semantic ?? 0),
    ).toBeGreaterThanOrEqual(1)
    expect(listVisibleMemoryObservations(db, baseNow)).toEqual([])
  }, 30_000)

  it('Scenario 3: Prompt Cache byte-level invariance across propose, corroborate, 30d expiry, quota eviction, and observation-only forget sweep', async () => {
    const dir = tempDir('hch-2b-e2e-s3-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const s1 = initializePrimary(db, baseNow - 10 * dayMs)
    const s2 = createSession(db, 'Observation Review Session', baseNow - 10 * dayMs).id
    const fixedClockNow = baseNow
    const fixedSemanticClock = { now: () => fixedClockNow, timeZone: 'UTC' }

    // Seed active memory + an initial observation-only pending forget sweep in s2 BEFORE capturing baseline on s1
    const mSeed = addHumanTurn(db, s2, 'Seed baseline memory and pre-existing uncertified observations', baseNow - 9 * dayMs)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'preference', content: 'Prefers concise diffs', sourceMessageIds: [mSeed.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Temporary secret Cobalt-9', sourceMessageIds: [mSeed.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 9 * dayMs, redact: identityRedact, author: { kind: 'router' } })

    const mObsSweepMatch = addHumanTurn(db, s2, 'Note referencing Cobalt-9 project', baseNow - 8 * dayMs)
    const mObsSweepSafe = addHumanTurn(db, s2, 'Uses mechanical keyboard at desk', baseNow - 8 * dayMs)
    transaction(db, () => {
      applyObservationCommitOps(db, {
        ops: [
          {
            op: 'propose',
            opId: 'pre-match',
            origin: 'review',
            kind: 'preference',
            bucket: 'user',
            draftFact: 'Working on internal tool',
            scopeNote: 'Related to Cobalt-9 project',
            sourceMessageIds: [mObsSweepMatch.id],
            rawSourceMessageIds: [mObsSweepMatch.id],
          },
          {
            op: 'propose',
            opId: 'pre-safe',
            origin: 'review',
            kind: 'preference',
            bucket: 'user',
            draftFact: 'Uses mechanical keyboard at desk',
            scopeNote: null,
            sourceMessageIds: [mObsSweepSafe.id],
            rawSourceMessageIds: [mObsSweepSafe.id],
          },
        ],
        dispositions: [],
        visibleObservationIds: new Set(),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - 8 * dayMs,
        redact: identityRedact,
      })
    })
    const secretItem = readMemory(db).items.find((i) => i.content.includes('Cobalt-9'))!
    forgetMemoryItem(db, secretItem.id, baseNow - 7 * dayMs)

    // Admit a deterministic primary router task so we can render BOTH routerPrompt and routerSessionPrompt
    admitPrimaryMessage(db, s1, { localId: 'cache-check-1', text: 'Summarize my open workspace notes' }, {
      now: fixedClockNow,
      runEpoch: 'cache-epoch',
      deterministic: false,
      desktop: false,
      maxPromptBytes: 1_000_000,
    })
    const task = claimTask(db, s1, 'router', 'cache-epoch', fixedClockNow + 2000)!
    insertRouterDecision(db, task, true, fixedClockNow)
    db.prepare("UPDATE turns SET execution_status = 'completed', ended_at_ms = ? WHERE id = ?").run(fixedClockNow + 2000, task.id)
    db.prepare('UPDATE memory_review_watermarks SET reviewed_through_seq = ? WHERE session_id = ?').run(mObsSweepSafe.seq, s2)

    const renderRouterPrompts = async () => {
      const rev = memoryRevision(db)
      const snapshot = readTaskContext(db, task)
      const coldBlocks = await routerPrompt(
        { ...snapshot, memory: workerMemoryAt(db, rev) },
        undefined,
        [],
        'Summarize my open workspace notes',
        true,
        [],
        [],
        [],
        undefined,
        undefined,
        fixedSemanticClock,
      )
      const projected = projectRouterInput(db, task, snapshot, readRouterSession(db, s1), fixedClockNow, vault)
      const sessionBlocks = await routerSessionPrompt({
        snapshot,
        material: projected.material(true),
        sessionId: s1,
        seed: true,
        controlTargets: [],
        recall: true,
        semanticClock: fixedSemanticClock,
      })
      return {
        coldBytes: JSON.stringify(coldBlocks),
        sessionBytes: JSON.stringify(sessionBlocks),
      }
    }

    const baselineRev = memoryRevision(db)
    const baselinePrivacyRev = workerMemoryPrivacyRevision(db)
    const baselineReadMemory = JSON.stringify(readMemory(db))
    const baselineWorkerMem = JSON.stringify(workerMemoryAt(db, baselineRev))
    const baselinePrompts = await renderRouterPrompts()

    const assertByteIdentical = async () => {
      expect(memoryRevision(db)).toBe(baselineRev)
      expect(workerMemoryPrivacyRevision(db)).toBe(baselinePrivacyRev)
      expect(JSON.stringify(readMemory(db))).toBe(baselineReadMemory)
      expect(JSON.stringify(workerMemoryAt(db, baselineRev))).toBe(baselineWorkerMem)
      const currentPrompts = await renderRouterPrompts()
      expect(currentPrompts.coldBytes).toBe(baselinePrompts.coldBytes)
      expect(currentPrompts.sessionBytes).toBe(baselinePrompts.sessionBytes)
    }

    // 1. Propose via Reviewer
    const mPropose = addHumanTurn(db, s2, 'I prefer 2-space indentation in TS', baseNow - 6 * dayMs, { reviewed: false })
    const wPropose = claimReview(db, s2, baseNow - 6 * dayMs + 1000, 'consolidate')!
    await reviewWindow(db, wPropose, {
      vault,
      now: () => baseNow - 6 * dayMs + 1000,
      shutdown: new AbortController().signal,
      channel: {
        async infer(tier, prompt) {
          if (prompt.startsWith(forgottenGuardPrompt)) {
            const p = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { candidates: Array<{ index: number }> }
            return JSON.stringify({ results: p.candidates.map((c) => ({ index: c.index, matchedGuardIds: [] })) })
          }
          if (tier === 'hydrogen') return '{"decision":"distill"}'
          return JSON.stringify({
            operations: [],
            observations: [{
              op: 'propose',
              kind: 'preference',
              draftFact: 'Prefers 2-space indentation in TS',
              sourceMessageIds: [mPropose.id],
            }],
          })
        },
      },
    })
    const obsProposed = listVisibleMemoryObservations(db, baseNow - 5 * dayMs).find((o) => o.draftFact.includes('2-space'))!
    expect(obsProposed).toBeDefined()
    await assertByteIdentical()

    // 2. Corroborate via Reviewer
    const mCorrob = addHumanTurn(db, s2, 'Yes keep 2-space indentation everywhere', baseNow - 5 * dayMs, { reviewed: false })
    const wCorrob = claimReview(db, s2, baseNow - 5 * dayMs + 1000, 'consolidate')!
    await reviewWindow(db, wCorrob, {
      vault,
      now: () => baseNow - 5 * dayMs + 1000,
      shutdown: new AbortController().signal,
      channel: {
        async infer(tier, prompt) {
          if (prompt.startsWith(forgottenGuardPrompt)) {
            const p = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { candidates: Array<{ index: number }> }
            return JSON.stringify({ results: p.candidates.map((c) => ({ index: c.index, matchedGuardIds: [] })) })
          }
          if (tier === 'hydrogen') return '{"decision":"distill"}'
          return JSON.stringify({
            operations: [],
            observations: [{
              op: 'corroborate',
              observationId: obsProposed.id,
              draftFact: 'Always uses 2-space indentation in TypeScript',
              sourceMessageIds: [mCorrob.id],
            }],
          })
        },
      },
    })
    await assertByteIdentical()

    // 3. Observation-only sweepForgottenChatRadarDetailed (no watches/candidates/exchanges pending -> privacyChanged = false)
    const sweepRes = await sweepForgottenChatRadarDetailed(db, {
      vault,
      now: () => baseNow - 4 * dayMs,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          const p = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as {
            candidates: Array<{ index: number; content: string }>
          }
          const guardId = listActiveForgottenGuards(db)[0]!.id
          return JSON.stringify({
            results: p.candidates.map((c) => ({
              index: c.index,
              matchedGuardIds: c.content.includes('Cobalt-9') ? [guardId] : [],
            })),
          })
        },
      },
    })
    expect(sweepRes).toEqual({ status: 'swept', stopReason: 'done' })
    await assertByteIdentical()

    // 4. Quota eviction (seed > maxMemoryReviewDreamObservations = 20 directly and call evictExcessMemoryObservations)
    const mQuota = addHumanTurn(db, s2, 'Quota observation source', baseNow - 3 * dayMs)
    const latestForgetRev = Number((db.prepare('SELECT max(forget_revision) AS rev FROM forgotten_memory_guards').get() as { rev: number | null })?.rev ?? 0)
    const currentCount = Number(
      (db.prepare("SELECT count(*) AS n FROM memory_observations WHERE status = 'provisional' AND origin IN ('review', 'dream')").get() as { n: number }).n,
    )
    const toInsert = maxMemoryReviewDreamObservations - currentCount + 2
    const insertObs = db.prepare(`
      INSERT INTO memory_observations (
        id, origin, kind, bucket, draft_fact, scope_note, source_message_ids_json,
        session_ids_json, episode_keys_json, session_id, status, promoted_item_id,
        guard_checked_forget_revision, created_at_ms, updated_at_ms, expires_at_ms
      ) VALUES (?, 'review', 'preference', 'user', ?, NULL, ?, ?, '["ep-q"]', ?, 'provisional', NULL, ?, ?, ?, ?)
    `)
    for (let i = 0; i < toInsert; i++) {
      insertObs.run(
        randomUUID(),
        `Quota pref ${i}`,
        JSON.stringify([mQuota.id]),
        JSON.stringify([s2]),
        s2,
        latestForgetRev,
        baseNow - 2 * dayMs + i,
        baseNow - 2 * dayMs + i,
        baseNow + memoryObservationTtlMs,
      )
    }
    const evicted = evictExcessMemoryObservations(db, 'review_dream', baseNow - dayMs, latestForgetRev)
    expect(evicted).toBe(2)
    await assertByteIdentical()

    // 5. 30d TTL expiration via expireStaleMemoryObservations
    const expired = expireStaleMemoryObservations(db, baseNow + memoryObservationTtlMs + 1)
    expect(expired).toBeGreaterThan(0)
    expect(listVisibleMemoryObservations(db, baseNow + memoryObservationTtlMs + 1)).toEqual([])
    await assertByteIdentical()
  })
})
