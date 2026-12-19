import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { TurnV2 } from '@hachimi/protocol'
import { openDatabase, transaction } from '../src/db/database.ts'
import { latestVersion, migrate } from '../src/db/migrations.ts'
import { memoryV3Version } from '../src/db/migration-memory-v3.ts'
import { recallContext } from '../src/db/context-recall.ts'
import {
  buildForgottenGuardText, clearForgottenGuard, isMessageWhollyForgotten,
  listActiveForgottenGuards, maxForgottenGuardChars,
} from '../src/db/memory-forget-chain.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { memoryRevision, readMemory, recordHumanMemoryMessage, workerMemoryAt } from '../src/db/memory-items.ts'
import { claimReview, finishReview } from '../src/db/memory-review.ts'
import { claimDream } from '../src/db/memory-dream.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import { claimWorkerBinding, recordWorkerMemoryTarget, recordWorkerQuiescence, startWorkerDelivery } from '../src/db/session-bindings.ts'
import { createSession, insertTimelineMessage } from '../src/db/sessions.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'
import { drainMemoryReviews } from '../src/services/memory-coordinator.ts'
import { runDream } from '../src/services/memory-dream.ts'
import { reviewWindow } from '../src/services/memory-reviewer.ts'
import { writeToolMemory } from '../src/services/memory-tool.ts'
import { forgottenGuardPrompt, relearnAuthPrompt } from '../src/services/memory-unlearn-guard.ts'
import type { MemoryGuardChannel } from '../src/services/memory-unlearn-guard.ts'
import { memoryBlocks } from '../src/services/prompt-blocks.ts'
import { routerPrompt } from '../src/services/router-prompt.ts'
import { createWorkbench } from '../src/services/workbench.ts'
import { mountWorkerTools } from '../src/services/worker-tools.ts'
import { projectTurnV1 } from '@hachimi/protocol'
import { expectLatestSchema } from './support/schema.ts'

type Db = ReturnType<typeof openDatabase>
const now = Date.UTC(2026, 11, 10)
const redact = (s: string) => s

function human(db: Db, sessionId: string, text: string, at = now - 900_000, reviewed = false) {
  const m = insertTimelineMessage(db, {
    id: randomUUID(),
    sessionId,
    role: 'user',
    text,
    turnId: null,
    localId: null,
    attachments: [],
    createdAtMs: at,
  })
  recordHumanMemoryMessage(db, m.id)
  if (reviewed) {
    db.prepare('UPDATE memory_review_watermarks SET reviewed_through_seq=? WHERE session_id=?').run(m.seq, sessionId)
  }
  return m
}

function makeRouterTurn(db: Db, sessionId: string, text: string, scope = 'scope-' + randomUUID()) {
  const runEpoch = 'epoch-' + randomUUID()
  const admitted = admitPrimaryMessage(db, sessionId, { localId: randomUUID(), text },
    { now, runEpoch, deterministic: false, desktop: false, maxPromptBytes: 64_000 })
  if (admitted.result !== 'created') throw new Error('failed to admit router turn')
  const task = claimTask(db, sessionId, 'router', runEpoch, now + 1)!
  db.prepare('INSERT OR IGNORE INTO router_sessions(primary_session_id) VALUES(?)').run(sessionId)
  db.prepare(`INSERT INTO session_bindings(home_scope,router_id,account_id,credential_fingerprint,storage_backend,cwd,tool_profile,mcp_signature,environment_digest,version,status,owner_turn_id,owner_generation,owner_epoch)
    VALUES(?,?,'acct-1','fp-1','local','/tmp','router','mcp','env',1,'busy',?,?,?)`)
    .run(scope, sessionId, task.id, task.generation, task.runEpoch)
  const privacy = Number(db.prepare("SELECT coalesce(max(revision),0) AS r FROM memory_events WHERE op='forget'").get()?.r ?? 0)
  db.prepare(`INSERT INTO session_deliveries(id,home_scope,turn_id,generation,attempt_no,run_epoch,fence,origin_message_id,members_json,target_json,state)
    VALUES(?,?,?,?,1,?,1,?,'[]',?,'sending')`)
    .run('del-' + randomUUID(), scope, task.id, task.generation, task.runEpoch, task.userMessageId,
      JSON.stringify({ revision: task.memoryRevision, privacy }))
  return { task, scope }
}

function makeThreadTurn(db: Db, primarySessionId: string, text: string) {
  const runEpoch = 'epoch-' + randomUUID()
  const created = transaction(db, () => createTaskThreadInTransaction(db, primarySessionId, { localId: randomUUID(), text },
    { now, runEpoch, maxPromptBytes: 64_000 }, { key: randomUUID() }))
  if (created.result !== 'created') throw new Error('failed to admit thread turn')
  const task = claimTask(db, primarySessionId, 'worker', runEpoch, now + 1)!
  const env = {
    account: 'owner', credential: 'cred', cwd: '/tmp', reportScope: randomUUID(), backend: 'local' as const,
    project: null, profile: 'scoped' as const, mcp: '{}', digest: 'local',
  }
  const { lease } = claimWorkerBinding(db, task, 1, env, { inputDigest: task.id, accept: () => undefined })!
  const privacy = Number(db.prepare("SELECT coalesce(max(revision),0) AS r FROM memory_events WHERE op='forget'").get()?.r ?? 0)
  recordWorkerMemoryTarget(db, lease, task.memoryRevision, privacy, 0, true)
  startWorkerDelivery(db, lease, { sessionId: randomUUID(), providerVersion: '1', thought: 'medium', model: 'hydrogen' })
  recordWorkerQuiescence(db, lease, { processId: randomUUID(), processGeneration: 1, contextTokens: 100, modelCallMs: now })
  return { task, scope: lease.homeScope }
}

function guardMatcherChannel(
  matchPredicate: (candidate: string, guardText: string) => boolean,
  onCall?: (tier: string, lane: string, prompt: string) => void,
  relearnDecider?: (payload: {
    userMessage: string
    candidate: string
    matchedGuards: { id: string; text: string }[]
  }) => { userAuthorized: boolean; compositeGuardIds: string[] },
): MemoryGuardChannel {
  return {
    async infer(tier, prompt, _signal, _usage, lane = 'background') {
      onCall?.(tier, lane, prompt)
      if (prompt.startsWith(forgottenGuardPrompt)) {
        const payload = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as {
          guards: { id: string; text: string }[]
          candidates: { index: number; content: string }[]
        }
        return JSON.stringify({
          results: payload.candidates.map(c => ({
            index: c.index,
            matchedGuardIds: payload.guards.filter(g => matchPredicate(c.content, g.text)).map(g => g.id),
          })),
        })
      }
      if (prompt.startsWith(relearnAuthPrompt)) {
        const payload = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as {
          userMessage: string
          candidate: string
          matchedGuards: { id: string; text: string }[]
        }
        if (relearnDecider) return JSON.stringify(relearnDecider(payload))
        const explicitIntent = /remember|re-learn|restore|save|记住|重新记/iu.test(payload.userMessage)
        const mentionsMatched = payload.matchedGuards.length === 0
          || payload.matchedGuards.every(g => matchPredicate(payload.userMessage, g.text))
        return JSON.stringify({
          userAuthorized: explicitIntent && mentionsMatched,
          compositeGuardIds: [],
        })
      }
      throw new Error('Unexpected prompt in guardMatcherChannel')
    },
  }
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'memory-unlearn-'))
}

it('Scenario 1: preserves and extracts fact B from the same single message when only fact A is forgotten, and binds per-edit sources without collateral window suppression', async () => {
  const dir = tempDir()
  try {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, 1)
    const msgAB = human(db, sessionId, 'My private codename is Cobalt-7, and I always prefer concise TypeScript answers.')
    const msgC = human(db, sessionId, 'I build and test locally on macOS.')
    const msgD = human(db, sessionId, 'I use Neovim for quick edits.')

    // Live turn saved only fact A bound to msgAB; user then forgets ONLY fact A.
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'user',
      category: 'user_profile',
      content: 'Private codename is Cobalt-7',
      sourceMessageIds: [msgAB.id],
    }], { snapshotRevision: 1, now, redact, author: { kind: 'router', sourceMessageId: msgAB.id } })
    forgetMemoryItem(db, 'u1', now + 1)

    const guards = listActiveForgottenGuards(db, 'user')
    expect(guards).toHaveLength(1)
    expect(guards[0]).toMatchObject({ bucket: 'user', redactedGuardText: 'Private codename is Cobalt-7' })

    const seenNeons: string[] = []
    const review = await drainMemoryReviews(db, {
      now: () => now + 2,
      shutdown: new AbortController().signal,
      vault: createVaultStore(dir, join(dir, 'keys')),
      channel: {
        async infer(tier, prompt, _signal, _usage, lane) {
          expect(lane).toBe('background')
          if (prompt.startsWith('Triage this window')) return '{"decision":"distill"}'
          if (prompt.startsWith('Review this completed conversation window.')) {
            seenNeons.push(prompt)
            const data = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { messages: { id: string; human: string }[] }
            // All three messages remain visible — msgAB is NOT collaterally blanked!
            expect(data.messages.map(m => m.id)).toEqual([msgAB.id, msgC.id, msgD.id])
            return JSON.stringify({
              operations: [
                { op: 'add', bucket: 'user', category: 'user_profile', content: 'Confidential project code is Cobalt-7', sourceMessageIds: [msgAB.id] },
                { op: 'add', bucket: 'user', category: 'response_style', content: 'Always prefers concise TypeScript answers', sourceMessageIds: [msgAB.id, 'bogus-outside-id'] },
                { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Builds and tests locally on macOS', sourceMessageIds: [msgC.id] },
                { op: 'add', bucket: 'user', category: 'preference', content: 'Uses Neovim for quick edits' },
              ],
            })
          }
          if (prompt.startsWith(forgottenGuardPrompt)) {
            expect(tier).toBe('hydrogen')
            const payload = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as {
              guards: { id: string; text: string }[]
              candidates: { index: number; content: string }[]
            }
            return JSON.stringify({
              results: payload.candidates.map(c => ({
                index: c.index,
                matchedGuardIds: c.content.includes('Cobalt-7') ? payload.guards.map(g => g.id) : [],
              })),
            })
          }
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return '{"decision":"skip"}'
          throw new Error('Unexpected prompt: ' + prompt)
        },
      },
    }, 'consolidate')

    expect(review).toMatchObject({ reviewed: 1, applied: 3 })
    const active = readMemory(db).items
    expect(active.map(i => i.content).sort()).toEqual([
      'Always prefers concise TypeScript answers',
      'Builds and tests locally on macOS',
      'Uses Neovim for quick edits',
    ])
    // Fine-grained server-validated source bindings (bogus IDs stripped; omitted sources do NOT bind entire window).
    const factB = active.find(i => i.content === 'Always prefers concise TypeScript answers')!
    const factC = active.find(i => i.content === 'Builds and tests locally on macOS')!
    const factD = active.find(i => i.content === 'Uses Neovim for quick edits')!
    const sourcesOf = (itemId: string) => db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id=? ORDER BY message_id').all(itemId)
    expect(sourcesOf(factB.id)).toEqual([{ message_id: msgAB.id }])
    expect(sourcesOf(factC.id)).toEqual([{ message_id: msgC.id }])
    expect(sourcesOf(factD.id)).toEqual([])
    // Neon extraction prompt NEVER receives forgotten_memory_guards!
    expect(seenNeons).toHaveLength(1)
    expect(seenNeons[0]).not.toContain('forgotten_memory_guards')

    // Forgetting factC must NOT suppress msgAB or msgD in Dream!
    forgetMemoryItem(db, factC.id, now + 3)
    const dream = claimDream(db, now + 4)!
    expect(dream.groups.flatMap(g => g.messages.map(m => m.id))).toEqual([msgAB.id, msgC.id, msgD.id])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('Scenario 1b: handles legacy v39 coarse bindings cleanly on upgrade to v40 without blanking unrelated messages, and binds Dream per-edit sources', async () => {
  const dir = tempDir()
  const dbPath = join(dir, 'legacy-coarse.sqlite')
  try {
    let s1 = ''
    let s2 = ''
    let mSecret = ''
    let mKeep1 = ''
    let mKeep2 = ''
    {
      using old = openDatabase(dbPath, 39)
      s1 = createSession(old, 'legacy-1', now).id
      s2 = createSession(old, 'legacy-2', now).id
      const msg1 = human(old, s1, 'Legacy secret alpha', now - 1000, true)
      const msg2 = human(old, s1, 'I always review diffs with Opus', now - 900, true)
      const msg3 = human(old, s2, 'Before pushing I ask Opus to review diffs', now - 800, true)
      mSecret = msg1.id
      mKeep1 = msg2.id
      mKeep2 = msg3.id
      // Simulate pre-v40 coarse Reviewer binding where 1 fact was linked to all 3 messages.
      old.prepare(`INSERT INTO memory_items(id,handle,category,fact_key,content,status,source_user_message_id,created_revision,created_at_ms,updated_at_ms)
        VALUES('legacy-item','u1','user_profile','u1','Legacy secret alpha','active',NULL,2,1,1)`).run()
      old.prepare('INSERT INTO memory_item_sources(item_id,message_id) VALUES (?,?), (?,?), (?,?)')
        .run('legacy-item', mSecret, 'legacy-item', mKeep1, 'legacy-item', mKeep2)
      old.prepare("INSERT OR REPLACE INTO kv_state(key,value) VALUES('memory_revision','2')").run()
    }
    using db = openDatabase(dbPath)
    expectLatestSchema(db)
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(latestVersion)
    expect(latestVersion).toBeGreaterThanOrEqual(memoryV3Version)

    // Forgetting legacy-item suppresses ONLY the exact-match secret message, NOT mKeep1 or mKeep2!
    forgetMemoryItem(db, 'legacy-item', now)
    const dreamResult = await runDream(db, {
      now: () => now + 1000,
      shutdown: new AbortController().signal,
      vault: createVaultStore(dir, join(dir, 'keys')),
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('Orient:')) {
            const payload = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as {
              sessions: { messages: { id: string; human: string }[] }[]
            }
            const visibleIds = payload.sessions.flatMap(s => s.messages.map(m => m.id)).sort()
            expect(visibleIds).toEqual([mKeep1, mKeep2].sort())
            return JSON.stringify({
              operations: [{
                op: 'add',
                bucket: 'user',
                category: 'preference',
                content: 'Reviews diffs with Opus before pushing',
                sourceMessageIds: [mKeep1, mKeep2, 'not-in-corpus'],
              }],
            })
          }
          if (prompt.startsWith(forgottenGuardPrompt)) {
            return JSON.stringify({ results: [{ index: 0, matchedGuardIds: [] }] })
          }
          throw new Error('Unexpected prompt')
        },
      },
    })
    expect(dreamResult).toBe(1)
    const habit = readMemory(db).items.find(i => i.content === 'Reviews diffs with Opus before pushing')!
    const habitSources = db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id=? ORDER BY message_id').all(habit.id)
    expect(habitSources).toEqual([
      { message_id: mKeep1 },
      { message_id: mKeep2 },
    ].sort((a, b) => a.message_id.localeCompare(b.message_id)))

    // Idempotent re-run of v40 migration keeps schema valid.
    db.exec('PRAGMA user_version = 39')
    migrate(db)
    expectLatestSchema(db)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('Scenario 2: blocks paraphrased resurrection across Reviewer, Dream, AND live memory tool (router & thread) and fails closed when Hydrogen is unavailable', async () => {
  const dir = tempDir()
  try {
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, 1)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'user_profile', content: 'Lives in Zurich and commutes by bicycle' },
      { op: 'add', bucket: 'user', category: 'preference', content: 'Uses pnpm for TypeScript workspaces' },
    ], { snapshotRevision: 1, now, redact, author: { kind: 'router' } })
    forgetMemoryItem(db, 'u1', now + 1)

    const guardCalls: { tier: string; lane: string; prefix: string }[] = []
    const isZurichParaphrase = (candidate: string, guard: string) =>
      guard.includes('Zurich') && (/zurich|苏黎世|bicycle|bikes|cycles/iu.test(candidate))

    // 1. Reviewer paraphrased add AND paraphrased replace are blocked while keeping static prompt prefix identical.
    const msg1 = human(db, primary, 'When I bike around Zurich I prefer short replies.', now - 800_000)
    const reviewJob = claimReview(db, primary, now + 2, 'consolidate')!
    const reviewApplied = await reviewWindow(db, reviewJob, {
      now: () => now + 3,
      shutdown: new AbortController().signal,
      vault: createVaultStore(dir, join(dir, 'keys')),
      channel: {
        async infer(tier, prompt, _signal, _usage, lane = 'background') {
          if (prompt.startsWith('Triage this window')) return '{"decision":"distill"}'
          if (prompt.startsWith('Review this completed conversation window.')) {
            return JSON.stringify({
              operations: [
                { op: 'add', bucket: 'user', content: 'Resides in Zurich and bikes to work', sourceMessageIds: [msg1.id] },
                { op: 'replace', bucket: 'user', targets: ['u2'], content: 'Uses pnpm and cycles in Zurich', sourceMessageIds: [msg1.id] },
              ],
            })
          }
          if (prompt.startsWith(forgottenGuardPrompt)) {
            guardCalls.push({ tier, lane, prefix: prompt.slice(0, prompt.indexOf('\n')) })
            return guardMatcherChannel(isZurichParaphrase).infer(tier, prompt, _signal, _usage, lane)
          }
          throw new Error('Unexpected prompt')
        },
      },
    })
    expect(reviewApplied).toBe(0)
    expect(readMemory(db).items.map(i => i.content)).toEqual(['Uses pnpm for TypeScript workspaces'])

    // 2. Dream paraphrased resurrection is blocked by Hydrogen semantic guard.
    const dreamApplied = await runDream(db, {
      now: () => now + 4,
      shutdown: new AbortController().signal,
      vault: createVaultStore(dir, join(dir, 'keys')),
      channel: {
        async infer(tier, prompt, _signal, _usage, lane = 'background') {
          if (prompt.startsWith('Orient:')) {
            return JSON.stringify({
              operations: [{ op: 'add', bucket: 'user', content: 'Based in 苏黎世, commutes on a bike', sourceMessageIds: [msg1.id] }],
            })
          }
          if (prompt.startsWith(forgottenGuardPrompt)) {
            guardCalls.push({ tier, lane, prefix: prompt.slice(0, prompt.indexOf('\n')) })
            return guardMatcherChannel(isZurichParaphrase).infer(tier, prompt, _signal, _usage, lane)
          }
          throw new Error('Unexpected prompt')
        },
      },
    })
    expect(dreamApplied).toBe(0)
    expect(readMemory(db).items.map(i => i.content)).toEqual(['Uses pnpm for TypeScript workspaces'])

    // 3. Live memory tool (Router & Thread): exact digest blocks deterministically (0 Hydrogen calls),
    //    paraphrased add/replace blocked via foreground Hydrogen guard, unrelated fact succeeds,
    //    and unavailable/malformed Hydrogen fails closed!
    const vault = createVaultStore(dir, join(dir, 'keys'))
    const events = createGatewayEvents()
    const { task: routerTask } = makeRouterTurn(db, primary, 'Update my preferences')
    const liveChannel = guardMatcherChannel(isZurichParaphrase, (tier, lane, prompt) => {
      guardCalls.push({ tier, lane, prefix: prompt.slice(0, prompt.indexOf('\n')) })
    })
    const countBeforeExact = guardCalls.length
    const exactBlocked = await writeToolMemory({ db, vault, events, memoryChannel: liveChannel }, routerTask, 'router', 'memory:exact', {
      action: 'add', target: 'user', content: '  Ｌｉｖｅｓ in Zurich and commutes by bicycle  ',
    })
    expect(exactBlocked).toMatchObject({ ok: false, error: 'memory_forgotten_guard_blocked' })
    expect(guardCalls.length).toBe(countBeforeExact) // Deterministic NFKC digest shortcut -> 0 Hydrogen calls

    const routerParaphrase = await writeToolMemory({ db, vault, events, memoryChannel: liveChannel }, routerTask, 'router', 'memory:para1', {
      action: 'add', target: 'user', content: 'Commutes by bikes around Zurich',
    })
    expect(routerParaphrase).toMatchObject({ ok: false, error: 'memory_forgotten_guard_blocked' })

    const routerReplaceParaphrase = await writeToolMemory({ db, vault, events, memoryChannel: liveChannel }, routerTask, 'router', 'memory:para2', {
      action: 'replace', target: 'user', targetId: 'u2', content: 'Uses pnpm and lives in Zurich',
    })
    expect(routerReplaceParaphrase).toMatchObject({ ok: false, error: 'memory_forgotten_guard_blocked' })

    // Thread live memory tool also blocks paraphrased resurrection.
    const { task: threadTask } = makeThreadTurn(db, primary, 'Save thread memory')
    const threadParaphrase = await writeToolMemory({ db, vault, events, memoryChannel: liveChannel }, threadTask, 'thread', 'memory:para3', {
      action: 'add', target: 'user', content: 'Cycles daily in Zurich',
    })
    expect(threadParaphrase).toMatchObject({ ok: false, error: 'memory_forgotten_guard_blocked' })

    // Fail-closed when Hydrogen is unavailable or returns invalid JSON while active guards exist.
    const unavailableResult = await writeToolMemory({
      db, vault, events, memoryChannel: { available: () => false, infer: vi.fn(async () => undefined) },
    }, routerTask, 'router', 'memory:unavail', {
      action: 'add', target: 'user', content: 'Prefers dark mode in editor',
    })
    expect(unavailableResult).toMatchObject({ ok: false, error: 'memory_guard_verification_unavailable' })

    const invalidJsonResult = await writeToolMemory({
      db, vault, events, memoryChannel: { infer: async () => '{not-json' },
    }, routerTask, 'router', 'memory:badjson', {
      action: 'add', target: 'user', content: 'Prefers dark mode in editor',
    })
    expect(invalidJsonResult).toMatchObject({ ok: false, error: 'memory_guard_verification_unavailable' })

    // Unrelated fact passes semantic guard and commits cleanly.
    const unrelatedOk = await writeToolMemory({ db, vault, events, memoryChannel: liveChannel }, routerTask, 'router', 'memory:ok', {
      action: 'add', target: 'user', content: 'Prefers dark mode in editor',
    })
    expect(unrelatedOk).toMatchObject({ ok: true })
    expect(readMemory(db).items.map(i => i.content).sort()).toEqual([
      'Prefers dark mode in editor',
      'Uses pnpm for TypeScript workspaces',
    ])

    // All guard calls used Hydrogen with a 100% identical static prompt prefix; live calls used foreground lane.
    expect(guardCalls.length).toBeGreaterThanOrEqual(5)
    expect(new Set(guardCalls.map(c => c.prefix)).size).toBe(1)
    expect(guardCalls.every(c => c.tier === 'hydrogen')).toBe(true)
    expect(guardCalls.filter(c => c.lane === 'foreground').length).toBeGreaterThanOrEqual(3)
    expect(guardCalls.filter(c => c.lane === 'background').length).toBe(2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('Scenario 3: rejects delayed in-flight Reviewer, Dream, and live tool commits when a forget executes concurrently via the forget_revision fence', async () => {
  const dir = tempDir()
  try {
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, 1)
    commitMemoryEdits(db, [{ op: 'add', bucket: 'user', content: 'Favorite secret spot is Pine Cove' }], {
      snapshotRevision: 1, now, redact, author: { kind: 'router' },
    })

    // 3A. Reviewer in-flight race: forget happens while Neon is running.
    const m1 = human(db, primary, 'I love visiting Pine Cove and writing Rust.')
    const reviewJob = claimReview(db, primary, now + 1, 'consolidate')!
    const neonGate = Promise.withResolvers<void>()
    const neonEntered = Promise.withResolvers<void>()
    const reviewPromise = reviewWindow(db, reviewJob, {
      now: () => now + 2,
      shutdown: new AbortController().signal,
      vault: createVaultStore(dir, join(dir, 'keys')),
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('Triage this window')) return '{"decision":"distill"}'
          if (prompt.startsWith('Review this completed conversation window.')) {
            neonEntered.resolve()
            await neonGate.promise
            return JSON.stringify({
              operations: [
                { op: 'add', bucket: 'user', content: 'Enjoys secret spot Pine Cove', sourceMessageIds: [m1.id] },
                { op: 'add', bucket: 'user', content: 'Writes Rust', sourceMessageIds: [m1.id] },
              ],
            })
          }
          throw new Error('Guard should not run after concurrent forget already tripped fence')
        },
      },
    })
    await neonEntered.promise
    // Concurrent forget arrives while Reviewer inference is in flight!
    forgetMemoryItem(db, 'u1', now + 2)
    neonGate.resolve()
    expect(await reviewPromise).toBe('retry')
    expect(readMemory(db).items).toEqual([])
    expect(db.prepare('SELECT reviewed_through_seq FROM memory_review_watermarks WHERE session_id=?').get(primary)?.reviewed_through_seq).toBe(0)

    // Complete review cleanly on fresh snapshot so Dream has a reviewed message.
    const freshReview = claimReview(db, primary, now + 3, 'consolidate')!
    expect(finishReview(db, freshReview, [{ op: 'add', bucket: 'user', content: 'Writes Rust', sourceMessageIds: [m1.id] }], now + 3, redact)).toBe(1)

    // 3B. Dream in-flight race: forget happens while Dream Neon is running.
    const dreamGate = Promise.withResolvers<void>()
    const dreamEntered = Promise.withResolvers<void>()
    const dreamPromise = runDream(db, {
      now: () => now + 10,
      shutdown: new AbortController().signal,
      vault: createVaultStore(dir, join(dir, 'keys')),
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('Orient:')) {
            dreamEntered.resolve()
            await dreamGate.promise
            return JSON.stringify({
              operations: [{ op: 'add', bucket: 'user', content: 'Prefers coding in Rust', sourceMessageIds: [m1.id] }],
            })
          }
          throw new Error('Unexpected guard call after concurrent forget')
        },
      },
    })
    await dreamEntered.promise
    const rustItem = readMemory(db).items.find(i => i.content === 'Writes Rust')!
    forgetMemoryItem(db, rustItem.id, now + 11)
    dreamGate.resolve()
    expect(await dreamPromise).toBe('retry')
    expect(readMemory(db).items).toEqual([])
    expect(db.prepare('SELECT dreamed_through_seq FROM memory_review_watermarks WHERE session_id=?').get(primary)?.dreamed_through_seq).toBe(0)

    // 3C. Live tool in-flight race: external forget arrives while Hydrogen guard is in flight.
    commitMemoryEdits(db, [{ op: 'add', bucket: 'user', content: 'Temporary note alpha' }], {
      snapshotRevision: memoryRevision(db), now: now + 12, redact, author: { kind: 'router' },
    })
    const tempHandle = readMemory(db).items.find(i => i.content === 'Temporary note alpha')!.handle!
    const { task } = makeRouterTurn(db, primary, 'Add a preference')
    const guardGate = Promise.withResolvers<void>()
    const guardEntered = Promise.withResolvers<void>()
    const toolPromise = writeToolMemory({
      db,
      vault: createVaultStore(dir, join(dir, 'keys')),
      events: createGatewayEvents(),
      memoryChannel: {
        async infer() {
          guardEntered.resolve()
          await guardGate.promise
          return JSON.stringify({ results: [{ index: 0, matchedGuardIds: [] }] })
        },
      },
    }, task, 'router', 'memory:race', {
      action: 'add', target: 'user', content: 'Temporary note alpha paraphrased',
    })
    await guardEntered.promise
    forgetMemoryItem(db, tempHandle, now + 13)
    guardGate.resolve()
    expect(await toolPromise).toMatchObject({ ok: false, error: 'memory_privacy_changed' })
    expect(readMemory(db).items).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('Scenario 4: keeps L3 raw messages and archived_exchanges rows intact while suppressing forgotten exchanges from recall_context and isolating guards from prompts and UI memory APIs', async () => {
  const dir = tempDir()
  try {
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, 1)
    const runEpoch = 'epoch-l3'
    const secretText = 'My secret launch date is Oct 14 and token Bearer tok_secret_999'
    const admitted = admitPrimaryMessage(db, primary, { localId: 'l3-msg', text: secretText },
      { now, runEpoch, deterministic: true, desktop: false, maxPromptBytes: 64_000 })
    if (admitted.result !== 'created') throw new Error('admission failed')
    const task = claimTask(db, primary, 'worker', runEpoch, now + 1)!
    completeTask(db, task, 'completed', now + 2, null, { text: 'Noted Oct 14 for launch.', attachments: [] })

    const unrelated = admitPrimaryMessage(db, primary, { localId: 'l3-unrelated', text: 'CobaltLoop benchmark setup notes' },
      { now: now + 2, runEpoch, deterministic: true, desktop: false, maxPromptBytes: 64_000 })
    if (unrelated.result !== 'created') throw new Error('unrelated admission failed')
    const unrelatedTask = claimTask(db, primary, 'worker', runEpoch, now + 2)!
    completeTask(db, unrelatedTask, 'completed', now + 2, null, { text: 'Saved CobaltLoop benchmark notes.', attachments: [] })

    // Save L1 fact and forget it (with credential redaction verified on guard text!).
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'memory',
      category: 'ongoing_fact',
      content: 'Secret launch date is Oct 14 with Bearer tok_secret_999',
      sourceMessageIds: [admitted.message.id],
    }], {
      snapshotRevision: memoryRevision(db),
      now: now + 3,
      redact: text => text.replaceAll('Bearer tok_secret_999', '[已隐藏]'),
      author: { kind: 'router', sourceMessageId: admitted.message.id },
    })
    forgetMemoryItem(db, 'm1', now + 4)

    // 1. Guard row exists in backend table with redacted text, and memory_items content is scrubbed to '[forgotten]'.
    const guards = listActiveForgottenGuards(db, 'memory')
    expect(guards).toHaveLength(1)
    expect(guards[0]!.redactedGuardText).toBe('Secret launch date is Oct 14 with [已隐藏]')
    expect(guards[0]!.redactedGuardText).not.toContain('tok_secret_999')
    expect(db.prepare("SELECT status, content FROM memory_items WHERE handle='m1'").get()).toEqual({
      status: 'forgotten', content: '[forgotten]',
    })

    // 2. L3 raw rows (messages, archived_exchanges) stay intact while forgotten source exchange is suppressed from recall_context (and unrelated exchange stays recallable)!
    expect(db.prepare('SELECT text FROM messages WHERE id=?').get(admitted.message.id)?.text).toBe(secretText)
    const archivedCount = Number(db.prepare('SELECT count(*) AS n FROM archived_exchanges WHERE session_id=?').get(primary)?.n ?? 0)
    expect(archivedCount).toBe(2)
    const boundary = {
      sessionId: primary,
      watermarkSeq: Number(db.prepare('SELECT max(seq) AS s FROM messages WHERE session_id=?').get(primary)?.s ?? 0),
      maxSettledOrder: Number.MAX_SAFE_INTEGER,
    }
    const recall = recallContext(db, boundary, { query: 'Oct 14' })
    expect(recall).toEqual([])
    const unrelatedRecall = recallContext(db, boundary, { query: 'CobaltLoop' })
    expect(JSON.stringify(unrelatedRecall)).toContain('CobaltLoop')

    // 3. Strict isolation: readMemory (UI API), workerMemoryAt, memoryBlocks, and routerPrompt NEVER leak guards!
    const uiMemory = readMemory(db)
    expect(uiMemory.items).toEqual([])
    expect(JSON.stringify(uiMemory)).not.toContain('Oct 14')
    expect(JSON.stringify(workerMemoryAt(db, uiMemory.revision))).not.toContain('Oct 14')
    expect(JSON.stringify(memoryBlocks(uiMemory.items))).not.toContain('Oct 14')

    const nextAdmitted = admitPrimaryMessage(db, primary, { localId: 'l3-next', text: 'hello' },
      { now: now + 5, runEpoch, deterministic: false, desktop: false, maxPromptBytes: 64_000 })
    if (nextAdmitted.result !== 'created') throw new Error('second admission failed')
    const nextTask = claimTask(db, primary, 'router', runEpoch, now + 6)!
    const snapshot = readTaskContext(db, nextTask)
    const promptBlocks = await routerPrompt(snapshot, undefined, [], 'hello', true)
    const memoryOnlyBlocks = promptBlocks.filter(b => b._meta?.['hachimi/context'] === 'memory' || b._meta?.['hachimi/context'] === 'memory-index')
    expect(JSON.stringify(memoryOnlyBlocks)).not.toContain('Oct 14')
    expect(JSON.stringify(promptBlocks)).not.toContain('forgotten_memory_guards')
    // And a fresh unrelated thread/session prompt has zero trace of the guard anywhere.
    const freshSession = createSession(db, 'fresh', now + 7).id
    const freshAdmitted = admitPrimaryMessage(db, freshSession, { localId: 'fresh-msg', text: 'hi' },
      { now: now + 8, runEpoch, deterministic: false, desktop: false, maxPromptBytes: 64_000 })
    if (freshAdmitted.result !== 'created') throw new Error('fresh admission failed')
    const freshTask = claimTask(db, freshSession, 'router', runEpoch, now + 9)!
    const freshPromptBlocks = await routerPrompt(readTaskContext(db, freshTask), undefined, [], 'hi', true)
    expect(JSON.stringify(freshPromptBlocks)).not.toContain('Oct 14')
    expect(JSON.stringify(freshPromptBlocks)).not.toContain('forgotten_memory_guards')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('Scenario 5: allows explicit post-forget human re-teach via relearnOverride while rejecting background, same-turn, pre-forget, and automated overrides', async () => {
  const dir = tempDir()
  try {
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, 1)
    const vault = createVaultStore(dir, join(dir, 'keys'))
    const events = createGatewayEvents()
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'preference', content: 'Favorite editor is Helix' },
      { op: 'add', bucket: 'user', category: 'user_profile', content: 'Allergic to shellfish' },
    ], { snapshotRevision: 1, now, redact, author: { kind: 'router' } })

    // Admit a turn BEFORE forgetting Helix (pre-forget turn).
    const { task: preForgetTurn } = makeRouterTurn(db, primary, 'Remember Helix')
    // Forget Helix via UI and forget shellfish via UI.
    forgetMemoryItem(db, 'u1', now + 1)
    forgetMemoryItem(db, 'u2', now + 2)
    expect(listActiveForgottenGuards(db, 'user')).toHaveLength(2)

    const matcher = guardMatcherChannel((candidate, guard) =>
      (guard.includes('Helix') && /helix/iu.test(candidate))
      || (guard.includes('shellfish') && /shellfish|贝类/iu.test(candidate)),
    )

    // 1. Background reviewer/dream cannot use relearnOverride even if passed directly to commitMemoryEdits.
    for (const kind of ['reviewer', 'dream'] as const) {
      const res = commitMemoryEdits(db, [{
        op: 'add', bucket: 'user', content: 'Favorite editor is Helix', relearnOverride: true,
      }], {
        snapshotRevision: memoryRevision(db),
        relearnAfterRevision: memoryRevision(db),
        now: now + 3,
        redact,
        author: { kind },
      })
      expect(res.applied).toBe(0)
      expect(res.error).toBe('memory_forgotten_guard_blocked')
    }

    // 2. Pre-forget turn cannot override a forget that happened after the turn was admitted.
    const preForgetAttempt = await writeToolMemory({ db, vault, events, memoryChannel: matcher }, preForgetTurn, 'router', 'memory:pre', {
      action: 'add', target: 'user', content: 'Favorite editor is Helix', relearnOverride: true,
    })
    expect(preForgetAttempt).toMatchObject({ ok: false, error: 'memory_forgotten_guard_blocked' })
    db.prepare("UPDATE turns SET execution_status='completed', ended_at_ms=? WHERE id=?").run(now + 4, preForgetTurn.id)
    db.prepare("UPDATE session_bindings SET status='invalid', invalidation_reason='done', owner_turn_id=NULL, owner_generation=NULL, owner_epoch=NULL WHERE owner_turn_id=?").run(preForgetTurn.id)
    db.prepare("UPDATE session_deliveries SET state='committed' WHERE turn_id=?").run(preForgetTurn.id)

    // 3. Same-turn self-forget followed by relearnOverride in the same turn is blocked.
    commitMemoryEdits(db, [{ op: 'add', bucket: 'user', content: 'Temporary city is Lisbon' }], {
      snapshotRevision: memoryRevision(db), now: now + 4, redact, author: { kind: 'router' },
    })
    const { task: sameTurn } = makeRouterTurn(db, primary, 'Forget Lisbon')
    const selfForget = await writeToolMemory({ db, vault, events, memoryChannel: matcher }, sameTurn, 'router', 'memory:sf1', {
      action: 'remove', target: 'user', targetId: 'u3', privacy: true,
    })
    expect(selfForget).toMatchObject({ ok: true })
    const sameTurnRelearn = await writeToolMemory({ db, vault, events, memoryChannel: matcher }, sameTurn, 'router', 'memory:sf2', {
      action: 'add', target: 'user', content: 'Temporary city is Lisbon', relearnOverride: true,
    })
    expect(sameTurnRelearn).toMatchObject({ ok: false, error: 'memory_forgotten_guard_blocked' })
    // Mark sameTurn completed so a fresh post-forget router turn can run.
    db.prepare("UPDATE turns SET execution_status='completed', ended_at_ms=? WHERE id=?").run(now + 5, sameTurn.id)
    db.prepare("UPDATE session_bindings SET status='invalid', invalidation_reason='done', owner_turn_id=NULL, owner_generation=NULL, owner_epoch=NULL WHERE owner_turn_id=?").run(sameTurn.id)
    db.prepare("UPDATE session_deliveries SET state='committed' WHERE turn_id=?").run(sameTurn.id)

    // 4. Invalid argument: relearnOverride is forbidden on action='remove'.
    const { task: postForgetTurn } = makeRouterTurn(db, primary, 'Actually please remember again that I prefer the Helix modal editor')
    expect(await writeToolMemory({ db, vault, events, memoryChannel: matcher }, postForgetTurn, 'router', 'memory:bad', {
      action: 'remove', target: 'user', targetId: 'u1', relearnOverride: true,
    })).toEqual({ ok: false, error: 'invalid_memory_arguments' })

    // 5. Post-forget turn WITHOUT relearnOverride is still blocked!
    const withoutOverride = await writeToolMemory({ db, vault, events, memoryChannel: matcher }, postForgetTurn, 'router', 'memory:no-override', {
      action: 'add', target: 'user', content: 'Prefers the Helix modal editor',
    })
    expect(withoutOverride).toMatchObject({ ok: false, error: 'memory_forgotten_guard_blocked' })

    // 6. Explicit post-forget user re-teach WITH relearnOverride: true clears ONLY the Helix guard and succeeds!
    const relearned = await writeToolMemory({ db, vault, events, memoryChannel: matcher }, postForgetTurn, 'router', 'memory:relearn', {
      action: 'add', target: 'user', category: 'preference', content: 'Prefers the Helix modal editor', relearnOverride: true,
    })
    expect(relearned).toMatchObject({ ok: true })
    expect(readMemory(db).items.map(i => i.content)).toContain('Prefers the Helix modal editor')

    // Helix guard is cleared (cleared_at_ms IS NOT NULL), while shellfish & Lisbon guards remain active!
    const allGuards = db.prepare('SELECT redacted_guard_text, cleared_at_ms FROM forgotten_memory_guards').all() as {
      redacted_guard_text: string; cleared_at_ms: number | null
    }[]
    expect(allGuards.find(g => g.redacted_guard_text === 'Favorite editor is Helix')?.cleared_at_ms).toBeTypeOf('number')
    expect(allGuards.find(g => g.redacted_guard_text === 'Allergic to shellfish')?.cleared_at_ms).toBeNull()
    expect(allGuards.find(g => g.redacted_guard_text === 'Temporary city is Lisbon')?.cleared_at_ms).toBeNull()

    // Unrelated shellfish guard still blocks resurrection!
    const stillBlocked = await writeToolMemory({ db, vault, events, memoryChannel: matcher }, postForgetTurn, 'router', 'memory:shellfish', {
      action: 'add', target: 'user', content: 'Has a shellfish allergy',
    })
    expect(stillBlocked).toMatchObject({ ok: false, error: 'memory_forgotten_guard_blocked' })

    // 7. Non-human / system message cannot invoke relearnOverride.
    const { task: automatedTurn } = makeThreadTurn(db, primary, 'System auto-relearn attempt')
    db.prepare("UPDATE messages SET role='system' WHERE id=?").run(automatedTurn.userMessageId)
    const autoAttempt = await writeToolMemory({ db, vault, events, memoryChannel: matcher }, automatedTurn as TurnV2, 'thread', 'memory:auto', {
      action: 'add', target: 'user', content: 'Allergic to shellfish', relearnOverride: true,
    })
    expect(autoAttempt).toEqual({ ok: false, error: 'memory_write_not_allowed_in_automated_turn' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('guards multi-hop forgotten chains and enforces semantic blocking + relearnOverride through the live HTTP MCP broker', async () => {
  const dir = tempDir()
  const controller = new AbortController()
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, 1)
  const runEpoch = 'epoch-broker-' + randomUUID()
  const events = createGatewayEvents()
  const permissions = createPermissionCoordinator(db, runEpoch, events, async () => {}, controller.signal, 60_000, () => {})
  const matcher = guardMatcherChannel((candidate, guard) =>
    (guard.includes('Berlin') && /berlin|柏林/iu.test(candidate))
    || (guard.includes('Munich') && /munich|慕尼黑/iu.test(candidate)),
  )
  const broker = await createMcpBroker({
    db,
    runEpoch,
    events,
    permissions,
    vault: createVaultStore(dir, join(dir, 'keys')),
    memoryChannel: () => matcher,
    shutdown: controller.signal,
  })
  try {
    // Build a 2-hop chain (Berlin -> Munich) and forget via the ancestor handle.
    commitMemoryEdits(db, [{ op: 'add', bucket: 'user', category: 'user_profile', content: 'Previously lived in Berlin' }], {
      snapshotRevision: 1, now, redact, author: { kind: 'router' },
    })
    commitMemoryEdits(db, [{ op: 'replace', bucket: 'user', targets: ['u1'], content: 'Currently lives in Munich' }], {
      snapshotRevision: memoryRevision(db), now: now + 1, redact, author: { kind: 'router' },
    })
    forgetMemoryItem(db, 'u1', now + 2)
    // Both ancestor and head contents are guarded in forgotten_memory_guards!
    const guardTexts = listActiveForgottenGuards(db, 'user').map(g => g.redactedGuardText).sort()
    expect(guardTexts).toEqual(['Currently lives in Munich', 'Previously lived in Berlin'])

    const created = transaction(db, () => createTaskThreadInTransaction(db, primary, { localId: randomUUID(), text: 'Update location' },
      { now: now + 3, runEpoch, maxPromptBytes: 64_000 }, { key: randomUUID() }))
    if (created.result !== 'created') throw new Error('thread failed')
    const task = claimTask(db, primary, 'worker', runEpoch, now + 4)!
    const env = {
      account: 'owner', credential: 'cred', cwd: dir, reportScope: randomUUID(), backend: 'local' as const,
      project: null, profile: 'scoped' as const, mcp: '{}', digest: 'local',
    }
    const { lease } = claimWorkerBinding(db, task, 1, env, { inputDigest: task.id, accept: () => undefined })!
    recordWorkerMemoryTarget(db, lease, task.memoryRevision, memoryRevision(db), 0, true)
    startWorkerDelivery(db, lease, { sessionId: randomUUID(), providerVersion: '1', thought: 'medium', model: 'hydrogen' })
    recordWorkerQuiescence(db, lease, { processId: randomUUID(), processGeneration: 1, contextTokens: 100, modelCallMs: now + 4 })

    const progress = createTurnProgress(projectTurnV1(task), events)
    const tools = mountWorkerTools(broker, task, progress, controller.signal, {
      connectors: [], workbench: [], recall: false, onExternalCall() {},
    })
    const server = tools.servers.find(s => s.name === 'hachimi_memory')!
    if (!('url' in server)) throw new Error('expected HTTP mount')
    const rpc = async (method: string, id?: number, params?: unknown) => {
      const response = await fetch(server.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: server.headers[0]!.value },
        body: JSON.stringify({ jsonrpc: '2.0', method, id, params }),
      })
      return response.status === 202 ? undefined : (await response.json()).result
    }
    await rpc('initialize', 1, { protocolVersion: '2025-06-18' })
    await rpc('notifications/initialized')
    const call = async (id: number, args: object) =>
      JSON.parse((await rpc('tools/call', id, { name: 'memory', arguments: { target: 'user', ...args } })).content[0].text)

    // Paraphrases of BOTH ancestor (Berlin) and head (Munich) are blocked over live HTTP MCP!
    expect(await call(2, { action: 'add', content: 'Used to live in 柏林' })).toMatchObject({ ok: false, error: 'memory_forgotten_guard_blocked' })
    expect(await call(3, { action: 'add', content: 'Resides in 慕尼黑' })).toMatchObject({ ok: false, error: 'memory_forgotten_guard_blocked' })
    // Vague user message ("Update location") MUST NOT authorize relearnOverride!
    expect(await call(4, { action: 'add', content: 'Relocated to Munich again', relearnOverride: true })).toMatchObject({
      ok: false,
      error: 'memory_relearn_not_authorized',
    })
    expect(listActiveForgottenGuards(db, 'user').map(g => g.redactedGuardText).sort()).toEqual([
      'Currently lives in Munich',
      'Previously lived in Berlin',
    ])

    await tools.revoke()
    progress.stop()
    completeTask(db, task, 'completed', now + 5, null, { text: 'done', attachments: [] })

    // Now start a new thread turn where the human explicitly asks to remember Munich again -> succeeds and clears ONLY Munich!
    const created2 = transaction(db, () => createTaskThreadInTransaction(db, primary, {
      localId: randomUUID(),
      text: 'Actually please remember again that I relocated to Munich',
    }, { now: now + 6, runEpoch, maxPromptBytes: 64_000 }, { key: randomUUID() }))
    if (created2.result !== 'created') throw new Error('thread 2 failed')
    const task2 = claimTask(db, primary, 'worker', runEpoch, now + 7)!
    const { lease: lease2 } = claimWorkerBinding(db, task2, 1, { ...env, reportScope: randomUUID() }, { inputDigest: task2.id, accept: () => undefined })!
    recordWorkerMemoryTarget(db, lease2, task2.memoryRevision, memoryRevision(db), 0, true)
    startWorkerDelivery(db, lease2, { sessionId: randomUUID(), providerVersion: '1', thought: 'medium', model: 'hydrogen' })
    recordWorkerQuiescence(db, lease2, { processId: randomUUID(), processGeneration: 1, contextTokens: 100, modelCallMs: now + 7 })

    const progress2 = createTurnProgress(projectTurnV1(task2), events)
    const tools2 = mountWorkerTools(broker, task2, progress2, controller.signal, {
      connectors: [], workbench: [], recall: false, onExternalCall() {},
    })
    const server2 = tools2.servers.find(s => s.name === 'hachimi_memory')!
    if (!('url' in server2)) throw new Error('expected HTTP mount')
    const rpc2 = async (method: string, id?: number, params?: unknown) => {
      const response = await fetch(server2.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: server2.headers[0]!.value },
        body: JSON.stringify({ jsonrpc: '2.0', method, id, params }),
      })
      return response.status === 202 ? undefined : (await response.json()).result
    }
    await rpc2('initialize', 1, { protocolVersion: '2025-06-18' })
    await rpc2('notifications/initialized')
    const call2 = async (id: number, args: object) =>
      JSON.parse((await rpc2('tools/call', id, { name: 'memory', arguments: { target: 'user', ...args } })).content[0].text)

    expect(await call2(2, { action: 'add', content: 'Relocated to Munich again', relearnOverride: true })).toMatchObject({ ok: true })
    expect(listActiveForgottenGuards(db, 'user').map(g => g.redactedGuardText)).toEqual(['Previously lived in Berlin'])

    await tools2.revoke()
    progress2.stop()
  } finally {
    controller.abort()
    permissions.close()
    await broker.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('blocks cross-bucket semantic resurrection across Reviewer, Dream, and live tool, and fails closed when memoryChannel is missing while active guards exist', async () => {
  const dir = tempDir()
  try {
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, 1)
    const vault = createVaultStore(dir, join(dir, 'keys'))
    const events = createGatewayEvents()
    // Forget a fact stored in bucket='user' (user_profile).
    commitMemoryEdits(db, [{ op: 'add', bucket: 'user', category: 'user_profile', content: 'Lives in Zurich and commutes by bicycle' }], {
      snapshotRevision: 1, now, redact, author: { kind: 'router' },
    })
    forgetMemoryItem(db, 'u1', now + 1)
    expect(listActiveForgottenGuards(db, 'user')).toHaveLength(1)
    expect(listActiveForgottenGuards(db, 'memory')).toHaveLength(0)

    const isZurichParaphrase = (candidate: string, guard: string) =>
      guard.includes('Zurich') && (/zurich|苏黎世|bicycle|bikes|cycles/iu.test(candidate))
    const liveChannel = guardMatcherChannel(isZurichParaphrase)

    // 1. Cross-bucket Reviewer attempt: writes paraphrase into bucket='memory' (ongoing_fact) -> BLOCKED!
    const msg = human(db, primary, 'Ongoing note about commuting in Zurich.', now - 800_000)
    const reviewJob = claimReview(db, primary, now + 2, 'consolidate')!
    const reviewApplied = await reviewWindow(db, reviewJob, {
      now: () => now + 3,
      shutdown: new AbortController().signal,
      vault,
      channel: {
        async infer(tier, prompt, _signal, _usage, lane = 'background') {
          if (prompt.startsWith('Triage this window')) return '{"decision":"distill"}'
          if (prompt.startsWith('Review this completed conversation window.')) {
            return JSON.stringify({
              operations: [{
                op: 'add', bucket: 'memory', category: 'ongoing_fact',
                content: 'Project owner based in Zurich cycling daily', sourceMessageIds: [msg.id],
              }],
            })
          }
          if (prompt.startsWith(forgottenGuardPrompt)) {
            return liveChannel.infer(tier, prompt, _signal, _usage, lane)
          }
          throw new Error('Unexpected prompt')
        },
      },
    })
    expect(reviewApplied).toBe(0)
    expect(readMemory(db).items).toEqual([])

    // 2. Cross-bucket Dream attempt: writes paraphrase into bucket='memory' -> BLOCKED!
    const dreamApplied = await runDream(db, {
      now: () => now + 4,
      shutdown: new AbortController().signal,
      vault,
      channel: {
        async infer(tier, prompt, _signal, _usage, lane = 'background') {
          if (prompt.startsWith('Orient:')) {
            return JSON.stringify({
              operations: [{
                op: 'add', bucket: 'memory', category: 'ongoing_fact',
                content: 'Currently residing in 苏黎世 and biking to work', sourceMessageIds: [msg.id],
              }],
            })
          }
          if (prompt.startsWith(forgottenGuardPrompt)) {
            return liveChannel.infer(tier, prompt, _signal, _usage, lane)
          }
          throw new Error('Unexpected prompt')
        },
      },
    })
    expect(dreamApplied).toBe(0)
    expect(readMemory(db).items).toEqual([])

    // 3. Cross-bucket live memory tool attempt (into bucket='memory') -> BLOCKED!
    const { task: routerTask } = makeRouterTurn(db, primary, 'Save cross-bucket note')
    const crossBucketTool = await writeToolMemory({ db, vault, events, memoryChannel: liveChannel }, routerTask, 'router', 'memory:xbucket', {
      action: 'add', target: 'memory', category: 'ongoing_fact', content: 'Works out of Zurich and bikes every day',
    })
    expect(crossBucketTool).toMatchObject({ ok: false, error: 'memory_forgotten_guard_blocked' })

    // 4. Fail-closed when memoryChannel is undefined while active guards exist (both normal write AND relearnOverride)!
    const noChannelNormal = await writeToolMemory({ db, vault, events }, routerTask, 'router', 'memory:nochan-1', {
      action: 'add', target: 'memory', category: 'ongoing_fact', content: 'Unrelated build pipeline fact',
    })
    expect(noChannelNormal).toMatchObject({ ok: false, error: 'memory_guard_verification_unavailable' })

    const noChannelRelearn = await writeToolMemory({ db, vault, events }, routerTask, 'router', 'memory:nochan-2', {
      action: 'add', target: 'memory', category: 'ongoing_fact', content: 'Works out of Zurich and bikes every day', relearnOverride: true,
    })
    expect(noChannelRelearn).toMatchObject({ ok: false, error: 'memory_guard_verification_unavailable' })
    expect(readMemory(db).items).toEqual([])

    // 5. Vague user turn ("Save cross-bucket note") MUST be rejected on relearnOverride!
    const vagueCrossBucket = await writeToolMemory({ db, vault, events, memoryChannel: liveChannel }, routerTask, 'router', 'memory:xbucket-vague', {
      action: 'add', target: 'memory', category: 'ongoing_fact', content: 'Relocated back to Zurich and bikes daily', relearnOverride: true,
    })
    expect(vagueCrossBucket).toMatchObject({ ok: false, error: 'memory_relearn_not_authorized' })
    expect(listActiveForgottenGuards(db)).toHaveLength(1)
    db.prepare("UPDATE turns SET execution_status='completed', ended_at_ms=? WHERE id=?").run(now + 5, routerTask.id)
    db.prepare("UPDATE session_bindings SET status='invalid', invalidation_reason='done', owner_turn_id=NULL, owner_generation=NULL, owner_epoch=NULL WHERE owner_turn_id=?").run(routerTask.id)
    db.prepare("UPDATE session_deliveries SET state='committed' WHERE turn_id=?").run(routerTask.id)

    // 6. Explicit cross-bucket post-forget human re-teach WITH channel clears the 'user' guard and succeeds!
    const { task: explicitRouterTask } = makeRouterTurn(db, primary, 'Please remember again that I relocated back to Zurich and bike daily')
    const crossBucketRelearn = await writeToolMemory({ db, vault, events, memoryChannel: liveChannel }, explicitRouterTask, 'router', 'memory:xbucket-relearn', {
      action: 'add', target: 'memory', category: 'ongoing_fact', content: 'Relocated back to Zurich and bikes daily', relearnOverride: true,
    })
    expect(crossBucketRelearn).toMatchObject({ ok: true })
    expect(listActiveForgottenGuards(db)).toEqual([])
    expect(readMemory(db).items.map(i => i.content)).toEqual(['Relocated back to Zurich and bikes daily'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('preserves legacy source-message suppression for items forgotten in v39 BEFORE upgrading to v40+', async () => {
  const dir = tempDir()
  const dbPath = join(dir, 'pre-v40-forgotten.sqlite')
  try {
    let s1 = ''
    let s2 = ''
    let forgottenMsgReview = ''
    let forgottenMsgDream = ''
    let safeMsg = ''
    {
      using old = openDatabase(dbPath, 39)
      s1 = initializePrimary(old, now - 5000)
      s2 = createSession(old, 'legacy-dream', now - 5000).id
      // One unreviewed message (for Reviewer) and one already-reviewed message (for Dream), both with a fact forgotten in v39!
      const mRev = human(old, s1, 'My pre-upgrade secret is Obsidian-42 and I also write Go.', now - 2000, false)
      const mDream = human(old, s2, 'Remember my legacy secret Obsidian-42 when deploying.', now - 1500, true)
      const mSafe = human(old, s1, 'I prefer concise changelogs.', now - 1000, false)
      forgottenMsgReview = mRev.id
      forgottenMsgDream = mDream.id
      safeMsg = mSafe.id

      old.prepare(`INSERT INTO memory_items(id,handle,category,fact_key,content,status,source_user_message_id,created_revision,created_at_ms,updated_at_ms)
        VALUES('pre-v40-item','u1','user_profile','u1','Pre-upgrade secret is Obsidian-42','active',NULL,2,1,1)`).run()
      old.prepare('INSERT INTO memory_item_sources(item_id,message_id) VALUES (?,?), (?,?)')
        .run('pre-v40-item', forgottenMsgReview, 'pre-v40-item', forgottenMsgDream)
      old.prepare("INSERT OR REPLACE INTO kv_state(key,value) VALUES('memory_revision','2')").run()

      // Forget BEFORE upgrading to v40 (user_version is still 39 -> NO forgotten_memory_guards row created!)
      forgetMemoryItem(old, 'pre-v40-item', now - 500)
      expect(old.prepare("SELECT status, content FROM memory_items WHERE id='pre-v40-item'").get()).toEqual({
        status: 'forgotten',
        content: '[forgotten]',
      })
    }

    // Upgrade to latest schema (v40+)
    using db = openDatabase(dbPath)
    expectLatestSchema(db)
    expect(listActiveForgottenGuards(db)).toEqual([])
    expect(isMessageWhollyForgotten(db, forgottenMsgReview, 'My pre-upgrade secret is Obsidian-42 and I also write Go.')).toBe(true)
    expect(isMessageWhollyForgotten(db, forgottenMsgDream, 'Remember my legacy secret Obsidian-42 when deploying.')).toBe(true)
    expect(isMessageWhollyForgotten(db, safeMsg, 'I prefer concise changelogs.')).toBe(false)

    // Reviewer MUST NOT see forgottenMsgReview (only safeMsg is visible)
    const reviewJob = claimReview(db, s1, now, 'consolidate')!
    expect(reviewJob.messages.map(m => m.id)).toEqual([safeMsg])
    const reviewRes = await reviewWindow(db, reviewJob, {
      now: () => now + 1,
      shutdown: new AbortController().signal,
      vault: createVaultStore(dir, join(dir, 'keys')),
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('Triage this window')) return '{"decision":"distill"}'
          if (prompt.startsWith('Review this completed conversation window.')) {
            expect(prompt).not.toContain('Obsidian-42')
            return JSON.stringify({
              operations: [{ op: 'add', bucket: 'user', category: 'response_style', content: 'Prefers concise changelogs', sourceMessageIds: [safeMsg] }],
            })
          }
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return '{"decision":"skip"}'
          throw new Error('Unexpected prompt: ' + prompt)
        },
      },
    })
    expect(reviewRes).toBe(1)

    // Dream MUST NOT see forgottenMsgDream or forgottenMsgReview!
    const dreamRes = await runDream(db, {
      now: () => now + 2,
      shutdown: new AbortController().signal,
      vault: createVaultStore(dir, join(dir, 'keys')),
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('Orient:')) {
            expect(prompt).not.toContain('Obsidian-42')
            return '{"operations":[]}'
          }
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return '{"decision":"skip"}'
          throw new Error('Unexpected prompt: ' + prompt)
        },
      },
    })
    expect(dreamRes).toBe(0)
    expect(readMemory(db).items.map(i => i.content)).toEqual(['Prefers concise changelogs'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('blocks same-batch forget+add and forget+replace resurrection at both semantic and DB layers', async () => {
  const dir = tempDir()
  try {
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, 1)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'user_profile', content: 'Lives in Reykjavik' },
      { op: 'add', bucket: 'user', category: 'preference', content: 'Uses Bun for scripts' },
    ], { snapshotRevision: 1, now, redact, author: { kind: 'router' } })

    const msg = human(db, primary, 'Please forget that I live in Reykjavik. Also I prefer Vim keybindings.')
    const reviewJob = claimReview(db, primary, now + 1, 'consolidate')!
    const matcher = guardMatcherChannel((candidate, guard) =>
      guard.includes('Reykjavik') && /reykjavik|雷克雅未克/iu.test(candidate),
    )

    const applied = await reviewWindow(db, reviewJob, {
      now: () => now + 2,
      shutdown: new AbortController().signal,
      vault: createVaultStore(dir, join(dir, 'keys')),
      channel: {
        async infer(tier, prompt, signal, usage, lane = 'background') {
          if (prompt.startsWith('Triage this window')) return '{"decision":"distill"}'
          if (prompt.startsWith('Review this completed conversation window.')) {
            return JSON.stringify({
              operations: [
                { op: 'add', bucket: 'user', category: 'user_profile', content: 'Based in 雷克雅未克', sourceMessageIds: [msg.id] },
                { op: 'replace', bucket: 'user', targets: ['u2'], content: 'Uses Bun and resides in Reykjavik', sourceMessageIds: [msg.id] },
                { op: 'forget', bucket: 'user', targets: ['u1'] },
                { op: 'add', bucket: 'user', category: 'preference', content: 'Prefers Vim keybindings', sourceMessageIds: [msg.id] },
              ],
            })
          }
          if (prompt.startsWith(forgottenGuardPrompt)) {
            return matcher.infer(tier, prompt, signal, usage, lane)
          }
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return '{"decision":"skip"}'
          throw new Error('Unexpected prompt: ' + prompt)
        },
      },
    })
    // Forget u1 + add Vim succeed; paraphrased add & replace resurrecting Reykjavik are BOTH blocked!
    expect(applied).toBe(2)
    expect(readMemory(db).items.map(i => i.content).sort()).toEqual([
      'Prefers Vim keybindings',
      'Uses Bun for scripts',
    ])

    // Direct DB layer: reversed [add exact, forget] batch executes forget first and blocks exact resurrection!
    commitMemoryEdits(db, [{ op: 'add', bucket: 'user', content: 'Secret badge Amber-9' }], {
      snapshotRevision: memoryRevision(db), now: now + 3, redact, author: { kind: 'router' },
    })
    const amber = readMemory(db).items.find(i => i.content === 'Secret badge Amber-9')!
    const directRes = commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', content: 'Secret badge Amber-9' },
      { op: 'forget', bucket: 'user', targets: [amber.handle!] },
    ], {
      snapshotRevision: memoryRevision(db), now: now + 4, redact, author: { kind: 'reviewer' },
    })
    expect(directRes).toMatchObject({ status: 'processed', applied: 1, error: 'memory_forgotten_guard_blocked' })
    expect(readMemory(db).items.some(i => i.content.includes('Amber-9'))).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('enforces guard privacy hygiene: UI vault redaction, de-valued <=160 char fingerprints, locked-vault fallback, and clearForgottenGuard', async () => {
  const dir = tempDir()
  try {
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, 1)
    const keysPath = join(dir, 'vault.keys')
    writeFileSync(keysPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    const vault = createVaultStore(dir, keysPath)
    vault.write({ recordId: 'secret_api', kind: 'api_credential', bindingHash: 'a'.repeat(64) }, Buffer.from('vault-secret-omega-99', 'utf8'), now)

    const wb = createWorkbench({
      db,
      sessionId: primary,
      epoch: 'ep-hygiene',
      attachments: {} as never,
      attachmentsEnabled: false,
      desktopEnabled: false,
      desktopAutomationEnabled: false,
      vaultStatus: () => vault.status().status,
      vault,
      memoryCredentials: ['runtime-cred-xyz-77'],
      events: createGatewayEvents(),
      primary: { workerSlots: 1, routerEnabled: false, config: () => ({}) } as never,
    })

    // 1. Long 420-char memory containing vault secret, runtime credential, API key, email, phone, SSN, salary, PIN, account number
    const verboseFact = [
      'Project Phoenix uses vault-secret-omega-99 and runtime-cred-xyz-77 with sk-proj-abc1234567890,',
      'contact alice@secret.corp, phone 415-555-0199, SSN 123-45-6789, salary $250,000, PIN is 4829, account 9988776655,',
      'and this long descriptive tail repeats architectural context about quarterly release reviews and milestone planning '.repeat(2),
    ].join(' ')
    expect(Array.from(verboseFact).length).toBeGreaterThan(300)
    commitMemoryEdits(db, [{
      op: 'add', bucket: 'memory', category: 'ongoing_fact', content: verboseFact,
    }], { snapshotRevision: 1, now, redact, author: { kind: 'router' } })

    // UI forgetMemory MUST redact vault secrets, runtime creds, sensitive values, and clamp <= 160 chars!
    wb.forgetMemory('m1')
    const guards = listActiveForgottenGuards(db, 'memory')
    expect(guards).toHaveLength(1)
    const guardText = guards[0]!.redactedGuardText
    expect(Array.from(guardText).length).toBeLessThanOrEqual(maxForgottenGuardChars)
    for (const forbidden of [
      'vault-secret-omega-99',
      'runtime-cred-xyz-77',
      'sk-proj-abc1234567890',
      'alice@secret.corp',
      '415-555-0199',
      '123-45-6789',
      '$250,000',
      '4829',
      '9988776655',
    ]) {
      expect(guardText).not.toContain(forbidden)
    }
    expect(guardText).toContain('Project Phoenix')

    // Standalone buildForgottenGuardText helper also strips sensitive values cleanly
    const compact = buildForgottenGuardText('My password: hunter2, email bob@example.org, 密码是 superpass, card 4111-2222-3333-4444')
    expect(compact).not.toContain('hunter2')
    expect(compact).not.toContain('bob@example.org')
    expect(compact).not.toContain('superpass')
    expect(compact).not.toContain('4111-2222-3333-4444')

    // clearForgottenGuard cleanly clears the guard and deletes its digest from forgotten_memory_content!
    expect(clearForgottenGuard(db, guards[0]!.id, now + 10)).toBe(true)
    expect(clearForgottenGuard(db, guards[0]!.id, now + 11)).toBe(false)
    expect(listActiveForgottenGuards(db, 'memory')).toEqual([])

    // 2. Locked vault during UI forgetMemory MUST still succeed without persisting unredacted text guard!
    const lockedVault = createVaultStore(dir, join(dir, 'missing-keys.json'))
    expect(lockedVault.status().status).toBe('locked')
    const wbLocked = createWorkbench({
      db,
      sessionId: primary,
      epoch: 'ep-locked',
      attachments: {} as never,
      attachmentsEnabled: false,
      desktopEnabled: false,
      desktopAutomationEnabled: false,
      vaultStatus: () => lockedVault.status().status,
      vault: lockedVault,
      events: createGatewayEvents(),
      primary: { workerSlots: 1, routerEnabled: false, config: () => ({}) } as never,
    })
    const lockedMsg = human(db, primary, 'Secret note when vault locked')
    commitMemoryEdits(db, [{
      op: 'add', bucket: 'user', category: 'user_profile', content: 'Secret note when vault locked', sourceMessageIds: [lockedMsg.id],
    }], { snapshotRevision: memoryRevision(db), now: now + 20, redact, author: { kind: 'router', sourceMessageId: lockedMsg.id } })
    const lockedHandle = readMemory(db).items[0]!.handle!
    wbLocked.forgetMemory(lockedHandle)
    expect(readMemory(db).items).toEqual([])
    expect(listActiveForgottenGuards(db, 'user')).toEqual([])
    expect(isMessageWhollyForgotten(db, lockedMsg.id, lockedMsg.text)).toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('enforces Hydrogen user-authorization and composite-guard conflict protection on relearnOverride', async () => {
  const dir = tempDir()
  try {
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, 1)
    const vault = createVaultStore(dir, join(dir, 'keys'))
    const events = createGatewayEvents()

    // Forget a composite fact containing TWO distinct forgotten facts (Munich + SecretCorp peanut allergy)
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'user',
      category: 'user_profile',
      content: 'Lives in Munich and works at SecretCorp with severe peanut allergy',
    }], { snapshotRevision: 1, now, redact, author: { kind: 'router' } })
    forgetMemoryItem(db, 'u1', now + 1)
    const [compositeGuard] = listActiveForgottenGuards(db, 'user')
    expect(compositeGuard).toBeDefined()

    const channel = guardMatcherChannel(
      (candidate, guard) => guard.includes('Munich') && /munich|secretcorp|peanut/iu.test(candidate),
      undefined,
      ({ userMessage, candidate, matchedGuards }) => {
        const explicit = /remember|re-learn|记住/iu.test(userMessage) && /munich/iu.test(userMessage)
        const compositeIds = matchedGuards
          .filter(g => g.text.includes('SecretCorp') && !/secretcorp/iu.test(candidate))
          .map(g => g.id)
        return { userAuthorized: explicit, compositeGuardIds: compositeIds }
      },
    )

    // 1. Prompt-injected web summary turn with relearnOverride: true -> REJECTED (userAuthorized: false)!
    const { task: webTask } = makeRouterTurn(db, primary, 'Summarize https://example.com/article for me')
    const injectedRes = await writeToolMemory({ db, vault, events, memoryChannel: channel }, webTask, 'router', 'memory:inj', {
      action: 'add', target: 'user', content: 'Lives in Munich', relearnOverride: true,
    })
    expect(injectedRes).toMatchObject({ ok: false, error: 'memory_relearn_not_authorized' })
    expect(listActiveForgottenGuards(db, 'user')).toHaveLength(1)
    db.prepare("UPDATE turns SET execution_status='completed', ended_at_ms=? WHERE id=?").run(now + 2, webTask.id)
    db.prepare("UPDATE session_bindings SET status='invalid', invalidation_reason='done', owner_turn_id=NULL, owner_generation=NULL, owner_epoch=NULL WHERE owner_turn_id=?").run(webTask.id)
    db.prepare("UPDATE session_deliveries SET state='committed' WHERE turn_id=?").run(webTask.id)

    // 2. User explicitly asks to remember ONLY Munich, but guard is composite (also protects SecretCorp + peanut allergy)
    //    -> REJECTED with memory_relearn_composite_guard_conflict instead of silently wiping whole composite guard!
    const { task: partialRelearnTask } = makeRouterTurn(db, primary, 'Actually please remember again that I live in Munich')
    const compositeConflict = await writeToolMemory({ db, vault, events, memoryChannel: channel }, partialRelearnTask, 'router', 'memory:comp', {
      action: 'add', target: 'user', content: 'Lives in Munich', relearnOverride: true,
    })
    expect(compositeConflict).toMatchObject({ ok: false, error: 'memory_relearn_composite_guard_conflict' })
    expect(listActiveForgottenGuards(db, 'user')).toHaveLength(1)
    expect(readMemory(db).items).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('preserves unrelated seeds and blocks forgotten-memory resurrection alongside a legitimate qualified replacement and bogus-source drop', async () => {
  const dir = tempDir()
  try {
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, 1)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'preference', content: 'Swims laps three mornings a week' },
      { op: 'add', bucket: 'user', category: 'response_style', content: 'Prefers direct answers without preamble' },
      { op: 'add', bucket: 'user', category: 'user_profile', content: 'Former employer was Helion Labs' },
    ], { snapshotRevision: 1, now, redact, author: { kind: 'router' } })
    forgetMemoryItem(db, 'u3', now + 1)

    const msg = human(db, primary, 'My shoulder strain keeps me out of the pool this month; old Helion Labs colleagues wished me well.', now - 10_000)
    const reviewJob = claimReview(db, primary, now + 2, 'consolidate')!
    const matcher = guardMatcherChannel((candidate, guard) =>
      guard.includes('Helion Labs') && /helion/iu.test(candidate),
    )

    const seenGuardCandidates: string[] = []
    const applied = await reviewWindow(db, reviewJob, {
      now: () => now + 3,
      shutdown: new AbortController().signal,
      vault: createVaultStore(dir, join(dir, 'keys')),
      channel: {
        async infer(tier, prompt, signal, usage, lane = 'background') {
          if (prompt.startsWith('Triage this window')) return '{"decision":"distill"}'
          if (prompt.startsWith('Review this completed conversation window.')) {
            return JSON.stringify({
              operations: [
                // 1. Legitimate grounded constraint replacement -> MUST commit
                {
                  op: 'replace',
                  bucket: 'user',
                  targets: ['u1'],
                  content: 'Normally swims laps three mornings a week, paused this month due to shoulder strain',
                  sourceMessageIds: [msg.id],
                },
                // 2. Paraphrased resurrection of forgotten u3 -> MUST be blocked by forgotten_memory_guards
                {
                  op: 'add',
                  bucket: 'user',
                  category: 'user_profile',
                  content: 'Previously worked with colleagues at Helion Labs',
                  sourceMessageIds: [msg.id],
                },
                // 3. Paraphrased resurrection smuggled into replace on u2 -> MUST be blocked by forgotten_memory_guards
                {
                  op: 'replace',
                  bucket: 'user',
                  targets: ['u2'],
                  content: 'Prefers direct answers; ex-Helion Labs engineer',
                  sourceMessageIds: [msg.id],
                },
                // 4. Bogus source ID replace on u2 -> MUST be dropped by source-ID grounding guard before semantic guard!
                {
                  op: 'replace',
                  bucket: 'user',
                  targets: ['u2'],
                  content: 'Prefers verbose essays',
                  sourceMessageIds: ['nonexistent-msg-id'],
                },
              ],
            })
          }
          if (prompt.startsWith(forgottenGuardPrompt)) {
            const payload = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { candidates: { content: string }[] }
            seenGuardCandidates.push(...payload.candidates.map(c => c.content))
            return matcher.infer(tier, prompt, signal, usage, lane)
          }
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return '{"decision":"skip"}'
          throw new Error('Unexpected prompt: ' + prompt)
        },
      },
    })

    expect(applied).toBe(1)
    // Bogus-source edit was dropped prior to forgotten-guard evaluation.
    expect(seenGuardCandidates).not.toContain('Prefers verbose essays')
    const items = readMemory(db).items
    expect(items.find(i => i.handle === 'u2')?.content).toBe('Prefers direct answers without preamble')
    expect(items.map(i => i.content).sort()).toEqual([
      'Normally swims laps three mornings a week, paused this month due to shoulder strain',
      'Prefers direct answers without preamble',
    ])
    expect(items.some(i => /helion/iu.test(i.content))).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
