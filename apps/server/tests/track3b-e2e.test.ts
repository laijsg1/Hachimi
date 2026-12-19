import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ModelTierChannel } from '../src/acp/model-tier-channel.ts'
import { launchAcpProcess } from '../src/acp/process-launcher.ts'
import { RouterAcpExecutor } from '../src/acp/router-acp-executor.ts'
import { prepareRouterCwd, readRouterPromptBody } from '../src/acp/router-profile.ts'
import { routerArgs, zeroToolAgentArgs } from '../src/acp/scoped-router.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { memoryChanges, workerMemoryChanges } from '../src/db/memory-diff.ts'
import { dreamDue, memoryPressureRatio } from '../src/db/memory-dream.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import {
  bumpMemoryPrivacyRevision,
  memoryRevision,
  nextMemoryRevision,
  readMemory,
  readTieredMemory,
  recordHumanMemoryMessage,
  workerMemoryAt,
  workerMemoryPrivacyRevision,
} from '../src/db/memory-items.ts'
import { claimReview } from '../src/db/memory-review.ts'
import {
  coreMemoryPressure,
  isMemoryPressureReliefNeeded,
} from '../src/db/memory-tier-helpers.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import { insertRouterDecision } from '../src/db/router-decisions.ts'
import {
  confirmRouterDelivery,
  prepareRouterDelivery,
  readRouterBinding,
  readRouterSession,
  routerStorageResult,
  settleCancelledRouter,
  settleRouterDelivery,
  startRouterDelivery,
} from '../src/db/router-sessions.ts'
import { readState, saveState } from '../src/db/runtime-state.ts'
import {
  claimWorkerBinding,
  recordWorkerMemoryTarget,
  recordWorkerQuiescence,
  startWorkerDelivery,
} from '../src/db/session-bindings.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { memoryBudgets, memoryKey, memoryLimits, memorySnapshot } from '../src/memory-format.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { dispatchRecall, readRecall } from '../src/services/broker-recall.ts'
import { formatMcpCapabilitySignature } from '../src/services/broker-tools.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { gatewayOptions } from '../src/services/gateway-options.ts'
import { gatewaySessionCache } from '../src/services/gateway-session-cache.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { createMemoryBudget } from '../src/services/memory-budget.ts'
import { runDream } from '../src/services/memory-dream.ts'
import { reviewWindow } from '../src/services/memory-reviewer.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { routerToolDeclarations } from '../src/services/router-coord-server.ts'
import { createRouterContinuation } from '../src/services/router-continuation.ts'
import { projectRouterInput, routerDigest } from '../src/services/router-projection.ts'
import { routerPrompt, routerSessionPrompt } from '../src/services/router-prompt.ts'
import { createRouterTools } from '../src/services/router-tools.ts'
import { workerPrompt } from '../src/services/worker-prompt.ts'
import { admitWorkerFixture } from './support/worker-admission.ts'

const baseNow = Date.UTC(2026, 11, 18, 12, 0, 0)
const identityRedact = (text: string) => text
const fakeAgyPath = fileURLToPath(new URL('../../../tools/fake-agy/src/main.ts', import.meta.url))
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()?.()
  }
})

function tempDir(prefix: string): string {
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
  return createVaultStore(dir, keysPath)
}

function unescapeEnvelopeBody(envelope: string): string {
  const match = /^<untrusted_data_[a-f0-9]+ data_only="true">([\s\S]*)<\/untrusted_data_[a-f0-9]+>$/u.exec(envelope)
  if (!match) throw new Error('expected context envelope: ' + envelope)
  return match[1]!
    .replaceAll('&quot;', '"')
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&')
}

function addHumanMessage(
  db: ReturnType<typeof openDatabase>,
  sessionId: string,
  text: string,
  createdAtMs: number,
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
    createdAtMs,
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
  sourceMessageId: string,
  targetRatio: number,
  prefix = 'Historical core note ',
) {
  const targetBytes = Math.ceil(memoryLimits.memory * targetRatio)
  let idx = 0
  while ((readTieredMemory(db).budgets?.memory.usedBytes ?? 0) < targetBytes) {
    const remaining = targetBytes - (readTieredMemory(db).budgets?.memory.usedBytes ?? 0)
    const contentLen = Math.min(440, Math.max(80, remaining + 20))
    const label = `${prefix}${String(idx++).padStart(2, '0')} `
    const content = label + 'x'.repeat(Math.max(10, contentLen - label.length))
    const res = commitMemoryEdits(
      db,
      [{ op: 'add', bucket: 'memory', category: 'ongoing_fact', content, sourceMessageIds: [sourceMessageId] }],
      { snapshotRevision: memoryRevision(db), now: baseNow - 5_000_000 + idx, author: { kind: 'router' }, redact: identityRedact },
    )
    if (res.applied === 0) break
  }
}

function createTestSessionCache(db: ReturnType<typeof openDatabase>, homeDir: string) {
  return gatewaySessionCache(db, homeDir, {
    ...gatewayOptions({ HACHIMI_DATABASE: join(homeDir, 'db.sqlite'), HACHIMI_AUTH_TOKEN: 'test-token' }),
    dataDir: homeDir,
    launch: {
      executable: process.execPath,
      args: [],
      cwd: homeDir,
      home: homeDir,
      fakeAgy: { scenarioPath: '', gateDir: homeDir, dumpPath: '' },
    },
  })
}

function setupWarmRouter(
  db: ReturnType<typeof openDatabase>,
  sessionId: string,
  epoch: string,
  vault: ReturnType<typeof createVaultStore>,
  nowMs: number,
) {
  const adm = admitPrimaryMessage(db, sessionId, { localId: randomUUID(), text: 'warm router check' }, {
    now: nowMs, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
  })
  if (adm.result !== 'created') throw new Error('expected router created')
  const task = claimTask(db, sessionId, 'router', epoch, nowMs + 1)!
  insertRouterDecision(db, task, true, nowMs + 1)
  const snapshot = readTaskContext(db, task)
  const previous = readRouterSession(db, sessionId)
  const input = projectRouterInput(db, task, snapshot, previous, nowMs + 1, vault)
  const env = {
    account: 'acct-1',
    credential: 'cred-1',
    backend: 'local',
    cwd: '/tmp',
    digest: routerDigest(['fp', readRouterPromptBody(), routerDigest(routerToolDeclarations)]),
    mcp: routerDigest(routerToolDeclarations),
  }
  const lease = prepareRouterDelivery(db, task, env, input.members, input.target, readRouterBinding(db, sessionId))!
  expect(startRouterDelivery(db, lease, {
    sessionId: 'agy-router-' + randomUUID(),
    providerVersion: '1',
    model: 'gemini-pro',
    thought: null,
    processId: 'proc-r-' + randomUUID().slice(0, 6),
    processGeneration: 1,
  })).toBe(true)
  expect(confirmRouterDelivery(db, lease, {
    processId: 'proc-r-confirmed',
    processGeneration: 1,
    modelCallMs: 25,
    contextTokens: 300,
  })).toBe(true)
  routerStorageResult(db, lease, 'proc-r-confirmed', 1, true)
  transaction(db, () => settleRouterDelivery(db, task, 'completed'))
  completeTask(db, task, 'completed', nowMs + 2, null, { text: 'ok', attachments: [] })
  const binding = readRouterBinding(db, sessionId)!
  expect(binding.status).toBe('ready')
  return { task, binding }
}

async function createFakeAgyChannel(dir: string, spec: object) {
  const scenarioPath = join(dir, 'scenario.json')
  const dumpPath = join(dir, 'dump')
  const wireLog = join(dir, 'wire')
  writeFileSync(scenarioPath, JSON.stringify({ steps: [], ...spec }))
  const cwd = await prepareRouterCwd(dir)
  const executor = new RouterAcpExecutor({
    cwd,
    port: 18079,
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

describe('Track 3b Wave 2 — E2E Pressure Relief, Archival Recall, Promotion, Forget Cascade & fake-agy', () => {
  it('Scenario 1: 90% Core pressure -> Dream demotion -> zero resident leak/diff -> dual-runtime EN+ZH recall (Vault redacted) -> Reviewer promotion -> Forget A / sweep / warm / cancelled / Forget B cascade', async () => {
    const dir = tempDir('hch-3b-e2e-s1-')
    const vault = createReadyVault(dir)
    const vaultSecret = 'sk_track3b_e2e_' + randomUUID().replaceAll('-', '')
    vault.write(
      { recordId: 'e2e-cred-1', kind: 'broker_credential', bindingHash: 'e'.repeat(64) },
      Buffer.from(vaultSecret, 'utf8'),
      baseNow,
    )

    using db = openDatabase(':memory:')
    const epoch = randomUUID()
    const primary = initializePrimary(db, baseNow - 20_000_000)
    const attachments = createAttachmentStore(db, dir)

    const msgEn = addHumanMessage(db, primary, 'Kyoto staging cluster uses blue-green rollout on node-alpha', baseNow - 10_000_000, true)
    const msgZh = addHumanMessage(db, primary, '生产数据库每天凌晨三点执行冷备并保留三十天归档策略', baseNow - 9_500_000, true)
    const msgCore = addHumanMessage(db, primary, 'Always keep TypeScript replies concise', baseNow - 9_000_000, true)

    const enContent = 'Kyoto staging cluster runs blue-green rollout on node-alpha token=[已隐藏] ' + 'a'.repeat(340)
    const zhContent = '生产数据库每天凌晨三点执行冷备并保留三十天归档策略 ' + '备'.repeat(110)

    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'preference', factKey: 'resident_style', content: 'ResidentCorePref concise TS', sourceMessageIds: [msgCore.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'kyoto_staging_en', content: enContent, sourceMessageIds: [msgEn.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'backup_policy_zh', content: zhContent, sourceMessageIds: [msgZh.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 8_500_000, redact: identityRedact, author: { kind: 'reviewer', sessionId: primary } })

    fillCoreMemoryToRatio(db, msgCore.id, 0.94, 'Filler historical note ')
    const beforePressure = readTieredMemory(db)
    const beforeRatio = beforePressure.budgets!.memory.usedBytes / beforePressure.budgets!.memory.limitBytes
    expect(beforeRatio).toBeGreaterThanOrEqual(memoryPressureRatio)
    expect(beforeRatio).toBeLessThanOrEqual(1.0)
    expect(coreMemoryPressure(beforePressure.items).pressured).toBe(true)

    // Add a message for Dream to review under pressure (last user message >= 15m old so dreamDue is true)
    addHumanMessage(db, primary, 'Routine status note before nightly consolidation', baseNow - 2_000_000, true)
    expect(dreamDue(db, baseNow - 1_000_000)).toBe(true)

    const enOrig = beforePressure.items.find((i) => i.factKey === 'kyoto_staging_en')!
    const zhOrig = beforePressure.items.find((i) => i.factKey === 'backup_policy_zh')!

    // 1. Run Dream under >= 85% pressure -> demotes BOTH EN and ZH ongoing_fact items to 'archival' via 1-to-1 replace
    let dreamPromptSeen = ''
    const dreamRes = await runDream(db, {
      now: () => baseNow - 1_000_000,
      semanticNow: () => baseNow - 1_000_000,
      semanticTimeZone: 'UTC',
      shutdown: new AbortController().signal,
      vault,
      channel: {
        async infer(_tier, prompt) {
          dreamPromptSeen = prompt
          return JSON.stringify({
            operations: [
              {
                op: 'replace',
                bucket: 'memory',
                targets: [enOrig.handle!],
                content: enContent,
                tier: 'archival',
              },
              {
                op: 'replace',
                bucket: 'memory',
                targets: [zhOrig.handle!],
                content: zhContent,
                tier: 'archival',
              },
            ],
          })
        },
      },
    })
    expect(dreamRes).toBe(2)
    expect(dreamPromptSeen).not.toContain(vaultSecret)
    const dreamPayload = JSON.parse(dreamPromptSeen.slice(dreamPromptSeen.indexOf('\n') + 1)) as {
      pressureBuckets: string[]
      snapshot: string
    }
    expect(dreamPayload.pressureBuckets).toEqual(['memory'])
    expect(dreamPayload.snapshot).toContain('[archival 0/')

    // Verify fact_key, superseded_by_id lineage, and memory_item_sources preservation
    const afterDream = readTieredMemory(db)
    const archEn = afterDream.items.find((i) => i.factKey === 'kyoto_staging_en')!
    const archZh = afterDream.items.find((i) => i.factKey === 'backup_policy_zh')!
    expect(archEn.tier).toBe('archival')
    expect(archZh.tier).toBe('archival')
    expect(archEn.content).not.toContain(vaultSecret)
    expect(archEn.content).toContain('[已隐藏]')

    const enOldRow = db.prepare('SELECT status, superseded_by_id FROM memory_items WHERE id = ?').get(enOrig.id) as {
      status: string
      superseded_by_id: string | null
    }
    const zhOldRow = db.prepare('SELECT status, superseded_by_id FROM memory_items WHERE id = ?').get(zhOrig.id) as {
      status: string
      superseded_by_id: string | null
    }
    expect(enOldRow).toEqual({ status: 'superseded', superseded_by_id: archEn.id })
    expect(zhOldRow).toEqual({ status: 'superseded', superseded_by_id: archZh.id })

    const enSources = (db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ?').all(archEn.id) as Array<{ message_id: string }>).map((r) => r.message_id)
    const zhSources = (db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ?').all(archZh.id) as Array<{ message_id: string }>).map((r) => r.message_id)
    expect(enSources).toEqual([msgEn.id])
    expect(zhSources).toEqual([msgZh.id])

    // Verify Core memory dropped < 85% and pressure flag is cleared
    const afterRatio = afterDream.budgets!.memory.usedBytes / afterDream.budgets!.memory.limitBytes
    expect(afterRatio).toBeLessThan(memoryPressureRatio)
    expect(coreMemoryPressure(afterDream.items).pressured).toBe(false)
    expect(isMemoryPressureReliefNeeded(db)).toBe(false)

    // Verify resident Router & Worker memorySnapshot / workerMemoryAt contain ZERO archival bytes
    const revAfterDream = memoryRevision(db)
    const residentFacts = workerMemoryAt(db, revAfterDream)
    expect(residentFacts.some((f) => f.factKey === 'kyoto_staging_en' || f.factKey === 'backup_policy_zh')).toBe(false)
    const residentSnapshot = memorySnapshot(residentFacts, memoryBudgets(residentFacts))
    expect(residentSnapshot).not.toContain('Kyoto staging cluster')
    expect(residentSnapshot).not.toContain('每天凌晨三点执行冷备')
    expect(residentSnapshot).not.toContain(archEn.handle!)
    expect(residentSnapshot).not.toContain(archZh.handle!)

    // Also verify Router & Worker prompts exclude archival content
    const admRtCheck = admitPrimaryMessage(db, primary, { localId: 'rt-iso-1', text: 'Check resident prompt' }, {
      now: baseNow - 900_000, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (admRtCheck.result !== 'created') throw new Error('expected router check turn')
    const rtCheckTurn = claimTask(db, primary, 'router', epoch, baseNow - 899_900)!
    const rtCheckSnap = readTaskContext(db, rtCheckTurn)
    const rtSeedBlocks = await routerPrompt(rtCheckSnap, attachments, [], 'Check resident prompt', true)
    const rtInput = projectRouterInput(db, rtCheckTurn, rtCheckSnap, readRouterSession(db, primary), baseNow - 899_800, vault)
    const rtSessionBlocks = await routerSessionPrompt({
      snapshot: rtCheckSnap,
      material: rtInput.material(true),
      sessionId: primary,
      seed: true,
      controlTargets: [],
      recall: true,
    })
    expect(JSON.stringify(rtSeedBlocks)).toContain('ResidentCorePref concise TS')
    expect(JSON.stringify(rtSeedBlocks)).not.toContain('Kyoto staging cluster')
    expect(JSON.stringify(rtSeedBlocks)).not.toContain('每天凌晨三点执行冷备')
    expect(JSON.stringify(rtSessionBlocks)).not.toContain('Kyoto staging cluster')
    expect(JSON.stringify(rtSessionBlocks)).not.toContain('每天凌晨三点执行冷备')
    completeTask(db, rtCheckTurn, 'completed', baseNow - 899_000, null, { text: 'checked', attachments: [] })

    const admWkCheck = admitWorkerFixture(db, primary, { localId: 'wk-iso-1', text: 'Worker isolation check' }, {
      now: baseNow - 898_000, runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes,
    })
    if (admWkCheck.result !== 'created') throw new Error('expected worker check turn')
    const wkCheckTurn = claimTask(db, primary, 'worker', epoch, baseNow - 897_900)!
    const wkBlocks = await workerPrompt(db, dir, attachments, wkCheckTurn, {
      instruction: 'Worker isolation check',
      attachmentIds: [],
      desktop: false,
      allowDesktop: false,
      allowWorkbenchTools: false,
      routing: { routingMode: 'auto', pinnedModel: null, pinnedThoughtLevel: null },
      operationKind: 'message',
    }, undefined, false, false, true)
    expect(JSON.stringify(wkBlocks)).toContain('ResidentCorePref concise TS')
    expect(JSON.stringify(wkBlocks)).not.toContain('Kyoto staging cluster')
    expect(JSON.stringify(wkBlocks)).not.toContain('每天凌晨三点执行冷备')

    // Seed a raw-secret archival fact (simulating pre-redaction storage) to prove query-time pre-scoring redaction also blocks secret-only queries
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'raw_secret_arc', content: `Legacy secret marker ${vaultSecret}`, sourceMessageIds: [msgEn.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 896_000, redact: identityRedact, author: { kind: 'reviewer', sessionId: primary } })
    const rawSecretId = (db.prepare("SELECT id FROM memory_items WHERE fact_key = 'raw_secret_arc' AND status = 'active'").get() as { id: string }).id
    db.prepare("UPDATE memory_items SET tier = 'archival' WHERE id = ?").run(rawSecretId)
    const revAfterArchival = memoryRevision(db)

    // Verify archive-only reinforce emits ZERO resident memoryDiff delta lines (Router & Worker)!
    const msgReinforce = addHumanMessage(db, primary, 'Still backing up production DB daily at 3am', baseNow - 895_000, true)
    const reinforceRes = commitMemoryEdits(db, [
      { op: 'reinforce', bucket: 'memory', targets: [archZh.handle!], sourceMessageIds: [msgReinforce.id] },
    ], { snapshotRevision: revAfterArchival, now: baseNow - 894_000, redact: identityRedact, author: { kind: 'reviewer', sessionId: primary } })
    expect(reinforceRes.reinforced).toBe(1)
    const revAfterReinforce = memoryRevision(db)
    const knownBeforeReinforce = new Set(workerMemoryAt(db, revAfterArchival).map(memoryKey))
    expect(memoryChanges(db, knownBeforeReinforce, workerMemoryAt(db, revAfterReinforce))).toEqual([])
    const routerProjectionUpdates = projectRouterInput(
      db,
      rtCheckTurn,
      readTaskContext(db, rtCheckTurn),
      {
        seq: rtCheckTurn.inputWatermarkSeq,
        settled: rtCheckSnap.maxSettledOrder,
        memory: revAfterArchival,
        ambient: 0,
        projection: {
          privacy: workerMemoryPrivacyRevision(db),
          vault: true,
          radar: {},
          tasks: {},
          memory: Object.fromEntries([...knownBeforeReinforce].map((k) => [k, k])),
          ambient: {},
        },
      },
      baseNow - 893_500,
      vault,
    ).material(false).updates
    expect(routerProjectionUpdates).toEqual([])

    const env = {
      account: 'acct-1',
      credential: 'cred-1',
      backend: 'local' as const,
      cwd: '/tmp',
      project: null,
      reportScope: randomUUID(),
      profile: 'scoped' as const,
      mcp: formatMcpCapabilitySignature({ v: 2, connectors: {}, serverNames: {} }),
      digest: 'digest-3b-e2e',
    }
    const { lease: wkLease1 } = claimWorkerBinding(db, wkCheckTurn, 1, env, { inputDigest: 'wk-d1', accept: () => undefined })!
    recordWorkerMemoryTarget(db, wkLease1, revAfterArchival, workerMemoryPrivacyRevision(db), 0, true)
    startWorkerDelivery(db, wkLease1, { sessionId: 'agy-wk-e2e', providerVersion: '1', model: 'gemini-pro', thought: null })
    recordWorkerQuiescence(db, wkLease1, { processId: 'pw-e2e', processGeneration: 1, modelCallMs: baseNow - 893_000, contextTokens: 100 })
    expect(workerMemoryChanges(db, wkLease1.homeScope, revAfterArchival, revAfterReinforce)).toEqual([])
    db.prepare("UPDATE session_deliveries SET state='committed' WHERE id=?").run(wkLease1.deliveryId)
    db.prepare("UPDATE session_bindings SET status='ready', owner_turn_id=NULL, owner_generation=NULL, owner_epoch=NULL, version=version+1 WHERE home_scope=?").run(wkLease1.homeScope)
    completeTask(db, wkCheckTurn, 'completed', baseNow - 892_000, null, { text: 'done', attachments: [] })

    // 2. Dual-runtime EN + ZH archival recall (Router recall_context + Worker dispatchRecall at recorded delivery exposure revision)
    // Second Worker turn has older task.memoryRevision = beforePressure.revision, while recorded delivery exposure = revAfterReinforce!
    const admWk2 = transaction(db, () => createTaskThreadInTransaction(db, primary, { localId: 'wk-recall-2', text: 'Recall archived facts' }, {
      now: baseNow - 890_000, runEpoch: epoch, maxPromptBytes,
    }, { key: randomUUID() }))
    if (admWk2.result !== 'created') throw new Error('expected worker thread 2')
    const wkTask2 = claimTask(db, primary, 'worker', epoch, baseNow - 889_000)!
    db.prepare('UPDATE turns SET memory_revision = ? WHERE id = ?').run(beforePressure.revision, wkTask2.id)
    const staleRevWkTask2 = { ...wkTask2, memoryRevision: beforePressure.revision }
    db.prepare('UPDATE task_chain_turns SET chain_id = ? WHERE turn_id = ?').run(wkLease1.chainId, wkTask2.id)
    const { lease: wkLease2 } = claimWorkerBinding(db, staleRevWkTask2, 1, env, { inputDigest: 'wk-d2', accept: () => undefined })!
    recordWorkerMemoryTarget(db, wkLease2, revAfterReinforce, workerMemoryPrivacyRevision(db), 0, false)
    startWorkerDelivery(db, wkLease2, { sessionId: 'agy-wk-e2e', providerVersion: '1', model: 'gemini-pro', thought: null })

    // Router turn at revAfterReinforce
    const admRtRecall = admitPrimaryMessage(db, primary, { localId: 'rt-recall-1', text: 'Recall EN and ZH archived facts' }, {
      now: baseNow - 888_000, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (admRtRecall.result !== 'created') throw new Error('expected router recall turn')
    const rtRecallTurn = claimTask(db, primary, 'router', epoch, baseNow - 887_000)!
    const rtRecallSnap = readTaskContext(db, rtRecallTurn)

    const events = createGatewayEvents()
    const shutdown = new AbortController()
    const permissions = createPermissionCoordinator(db, epoch, events, async () => undefined, shutdown.signal, 60_000, () => {})
    const broker = await createMcpBroker({ db, runEpoch: epoch, events, permissions, vault })
    try {
      const { tool } = createRouterTools(db, rtRecallTurn, {
        maxSettledOrder: rtRecallSnap.maxSettledOrder,
        recall: broker.readRecall,
        vault,
        semanticTimeZone: 'UTC',
        signal: shutdown.signal,
        opening: () => '',
        onMutation: () => {},
      })

      const rtEn = await tool({ name: 'recall_context', callId: 'rt-en', input: { query: 'Kyoto staging' } }) as { entries: string[] }
      expect(rtEn.entries.map(unescapeEnvelopeBody).some((t) => t.includes(`[archived_memory handle=${archEn.handle}]`) && t.includes('blue-green rollout'))).toBe(true)
      expect(JSON.stringify(rtEn)).not.toContain(vaultSecret)

      const rtZh = await tool({ name: 'recall_context', callId: 'rt-zh', input: { query: '生产数据库冷备策略' } }) as { entries: string[] }
      expect(rtZh.entries.map(unescapeEnvelopeBody).some((t) => t.includes(`[archived_memory handle=${archZh.handle}]`) && t.includes('每天凌晨三点执行冷备'))).toBe(true)

      const rtSecret = await tool({ name: 'recall_context', callId: 'rt-sec', input: { query: vaultSecret } }) as { entries: string[] }
      expect(rtSecret.entries).toEqual([])

      // Worker dispatchRecall at recorded delivery exposure revAfterReinforce
      const workerBoundary = { sessionId: primary, watermarkSeq: 100, maxSettledOrder: 100, memoryRevision: beforePressure.revision }
      const wkEn = dispatchRecall(db, vault, workerBoundary, {
        jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name: 'recall_context', arguments: { query: 'Kyoto staging' } },
      }, undefined, 'UTC', undefined, staleRevWkTask2, 'cached') as { content: Array<{ text: string }> }
      expect((JSON.parse(wkEn.content[0]!.text) as { entries: string[] }).entries.map(unescapeEnvelopeBody).some((t) => t.includes(`[archived_memory handle=${archEn.handle}]`))).toBe(true)
      expect(wkEn.content[0]!.text).not.toContain(vaultSecret)

      const wkZh = dispatchRecall(db, vault, workerBoundary, {
        jsonrpc: '2.0', method: 'tools/call', id: 2, params: { name: 'recall_context', arguments: { query: '生产数据库冷备策略' } },
      }, undefined, 'UTC', undefined, staleRevWkTask2, 'cached') as { content: Array<{ text: string }> }
      expect((JSON.parse(wkZh.content[0]!.text) as { entries: string[] }).entries.map(unescapeEnvelopeBody).some((t) => t.includes(`[archived_memory handle=${archZh.handle}]`))).toBe(true)

      const wkSecret = dispatchRecall(db, vault, workerBoundary, {
        jsonrpc: '2.0', method: 'tools/call', id: 3, params: { name: 'recall_context', arguments: { query: vaultSecret } },
      }, undefined, 'UTC', undefined, staleRevWkTask2, 'cached') as { content: Array<{ text: string }> }
      expect(JSON.parse(wkSecret.content[0]!.text).entries).toEqual([])
    } finally {
      shutdown.abort()
      permissions.close()
      await broker.close()
    }
    completeTask(db, rtRecallTurn, 'completed', baseNow - 886_000, null, { text: 'recalled', attachments: [] })
    recordWorkerQuiescence(db, wkLease2, { processId: 'pw-e2e', processGeneration: 1, modelCallMs: baseNow - 885_000, contextTokens: 120 })
    db.prepare("UPDATE session_deliveries SET state='committed' WHERE id=?").run(wkLease2.deliveryId)
    db.prepare("UPDATE session_bindings SET status='ready', owner_turn_id=NULL, owner_generation=NULL, owner_epoch=NULL, version=version+1 WHERE home_scope=?").run(wkLease2.homeScope)
    completeTask(db, wkTask2, 'completed', baseNow - 884_000, null, { text: 'done 2', attachments: [] })

    // 3. Reviewer promotes EN item 'archival' -> 'core' with fresh evidence -> reappears in Core prompt
    const msgPromote = addHumanMessage(db, primary, 'Resuming Kyoto staging cluster blue-green rollout this week', baseNow - 800_000, false)
    const review = claimReview(db, primary, baseNow - 790_000, 'consolidate')!
    const promoteRes = await reviewWindow(db, review, {
      now: () => baseNow - 790_000,
      shutdown: new AbortController().signal,
      vault,
      channel: {
        async infer(tier) {
          if (tier === 'hydrogen') return '{"decision":"distill"}'
          return JSON.stringify({
            operations: [
              {
                op: 'replace',
                bucket: 'memory',
                targets: [archEn.handle!],
                content: archEn.content,
                tier: 'core',
                sourceMessageIds: [msgPromote.id],
              },
            ],
          })
        },
      },
    })
    expect(promoteRes).toBe(1)

    const promotedEn = readTieredMemory(db).items.find((i) => i.factKey === 'kyoto_staging_en')!
    expect(promotedEn.tier).toBe('core')
    const revAfterPromote = memoryRevision(db)
    expect(memorySnapshot(workerMemoryAt(db, revAfterPromote))).toContain('Kyoto staging cluster runs blue-green rollout on node-alpha')
    expect(memorySnapshot(workerMemoryAt(db, revAfterPromote))).not.toContain('每天凌晨三点执行冷备')
    const admRtPromoted = admitPrimaryMessage(db, primary, { localId: 'rt-promoted-check', text: 'Check promoted core prompt' }, {
      now: baseNow - 780_000, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (admRtPromoted.result !== 'created') throw new Error('expected promoted router check')
    const rtPromotedTurn = claimTask(db, primary, 'router', epoch, baseNow - 779_900)!
    const rtPromotedBlocks = await routerPrompt(readTaskContext(db, rtPromotedTurn), attachments, [], 'Check promoted core prompt', true)
    expect(JSON.stringify(rtPromotedBlocks)).toContain('Kyoto staging cluster runs blue-green rollout on node-alpha')
    completeTask(db, rtPromotedTurn, 'completed', baseNow - 779_000, null, { text: 'ok', attachments: [] })

    const admWkPromoted = admitWorkerFixture(db, primary, { localId: 'wk-promoted-check', text: 'Check promoted worker prompt' }, {
      now: baseNow - 778_000, runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes,
    })
    if (admWkPromoted.result !== 'created') throw new Error('expected promoted worker check')
    const wkPromotedTurn = claimTask(db, primary, 'worker', epoch, baseNow - 777_900)!
    const wkPromotedBlocks = await workerPrompt(db, dir, attachments, wkPromotedTurn, {
      instruction: 'Check promoted worker prompt',
      attachmentIds: [],
      desktop: false,
      allowDesktop: false,
      allowWorkbenchTools: false,
      routing: { routingMode: 'auto', pinnedModel: null, pinnedThoughtLevel: null },
      operationKind: 'message',
    }, undefined, false, false, true)
    expect(JSON.stringify(wkPromotedBlocks)).toContain('Kyoto staging cluster runs blue-green rollout on node-alpha')
    completeTask(db, wkPromotedTurn, 'completed', baseNow - 777_000, null, { text: 'ok', attachments: [] })

    // 4. Forget Cascade: Forget A -> async sweep -> warm session admitted -> cancelled Router turn overlap -> Forget B monotonic clock
    // Forget A = promotedEn (Core)
    forgetMemoryItem(db, promotedEn.id, baseNow - 700_000)
    const revAfterForgetA = memoryRevision(db)
    expect(workerMemoryPrivacyRevision(db)).toBe(revAfterForgetA)

    // Async sweep bumps privacy clock without advancing memory_revision (R + 1)
    const cache = await createTestSessionCache(db, dir)
    cache.identity = async () => ({ account: 'acct-1', credential: 'cred-1', reusable: true })
    createRouterContinuation(db, {
      cache,
      platform: { cwd: '/tmp', backend: 'local', fingerprint: 'fp', available: () => true, hasResident: () => true },
      vault,
      now: () => baseNow,
    })
    const sweepPriv = bumpMemoryPrivacyRevision(db)
    saveState(db, 'chat_forget_sweep_privacy_revision', String(sweepPriv))
    expect(sweepPriv).toBe(revAfterForgetA + 1)
    expect(memoryRevision(db)).toBe(revAfterForgetA)
    cache.contextChanged()

    // Admit warm Router session at (mem=revAfterForgetA, priv=sweepPriv)
    const warmRouter = setupWarmRouter(db, primary, epoch, vault, baseNow - 600_000)

    // Forget B = archZh (archival ZH fact) -> monotonic clock strictly allocates sweepPriv + 1, retires warm Router, and zeroes archival recall!
    expect(nextMemoryRevision(db)).toBe(sweepPriv + 1)
    forgetMemoryItem(db, archZh.id, baseNow - 550_000)
    expect(memoryRevision(db)).toBe(sweepPriv + 1)
    expect(workerMemoryPrivacyRevision(db)).toBe(sweepPriv + 1)

    cache.contextChanged()
    expect(readRouterBinding(db, primary)).toBeUndefined()
    expect(db.prepare('SELECT status, invalidation_reason FROM session_bindings WHERE home_scope = ?').get(warmRouter.binding.homeScope))
      .toEqual({ status: 'invalid', invalidation_reason: 'router_privacy_changed' })

    // Cancelled Router turn overlap: warm Router at rev R -> archive-only rev R+1 -> cancelled Turn 2 kept warm -> Forget retires kept-warm Router!
    const warmAfterB = setupWarmRouter(db, primary, epoch, vault, baseNow - 520_000)
    const revBeforeCancelOverlap = readRouterSession(db, primary).memory
    const msgExtraArc = addHumanMessage(db, primary, 'Extra archived note during cancelled warm window', baseNow - 510_000, true)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'extra_warm_arc', content: 'ExtraWarmArchiveToken', sourceMessageIds: [msgExtraArc.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 505_000, redact: identityRedact, author: { kind: 'reviewer', sessionId: primary } })
    const extraArcItem = db.prepare("SELECT id FROM memory_items WHERE fact_key = 'extra_warm_arc' AND status = 'active'").get() as { id: string }
    db.prepare("UPDATE memory_items SET tier = 'archival' WHERE id = ?").run(extraArcItem.id)

    const admCancel = admitPrimaryMessage(db, primary, { localId: 'rt-cancel-overlap', text: 'turn to cancel' }, {
      now: baseNow - 500_000, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (admCancel.result !== 'created') throw new Error('expected cancel router turn')
    const turnCancel = claimTask(db, primary, 'router', epoch, baseNow - 499_900)!
    insertRouterDecision(db, turnCancel, true, baseNow - 499_900)
    const snapCancel = readTaskContext(db, turnCancel)
    const prevCancel = readRouterSession(db, primary)
    const inputCancel = projectRouterInput(db, turnCancel, snapCancel, prevCancel, baseNow - 499_800, vault)
    const targetCancel = {
      ...inputCancel.target,
      projection: { ...inputCancel.target.projection, memory: prevCancel.projection!.memory },
    }
    const leaseCancel = prepareRouterDelivery(db, turnCancel, {
      account: 'acct-1', credential: 'cred-1', backend: 'local', cwd: '/tmp', digest: 'd', mcp: 'm',
    }, inputCancel.members, targetCancel, readRouterBinding(db, primary))!
    expect(startRouterDelivery(db, leaseCancel, {
      sessionId: warmAfterB.binding.sessionId!,
      providerVersion: '1',
      model: 'gemini-pro',
      thought: null,
      processId: 'proc-r-cancel',
      processGeneration: 2,
    })).toBe(true)
    settleCancelledRouter(db, turnCancel, {
      source: 'user_cancel',
      lease: leaseCancel,
      processId: 'proc-r-cancel',
      processGeneration: 2,
      live: () => true,
      discard: async () => {},
    }, true)
    expect(readRouterBinding(db, primary)).toMatchObject({ homeScope: warmAfterB.binding.homeScope, status: 'ready', cancelledNotice: true })
    expect(readRouterSession(db, primary).memory).toBe(revBeforeCancelOverlap)

    // Forgetting the archive-only item exposed during the cancelled turn retires the kept-warm Router session cleanly!
    forgetMemoryItem(db, extraArcItem.id, baseNow - 400_000)
    cache.contextChanged()
    expect(readRouterBinding(db, primary)).toBeUndefined()
    expect(db.prepare('SELECT status, invalidation_reason FROM session_bindings WHERE home_scope = ?').get(warmAfterB.binding.homeScope))
      .toEqual({ status: 'invalid', invalidation_reason: 'router_privacy_changed' })

    const postForgetBoundary = {
      sessionId: primary,
      watermarkSeq: turnCancel.inputWatermarkSeq,
      maxSettledOrder: snapCancel.maxSettledOrder,
      memoryRevision: memoryRevision(db),
    }
    const postForgetRouterZh = readRecall(db, vault, postForgetBoundary, { query: '生产数据库冷备策略' }, true, 'UTC') as { entries: string[] }
    expect(postForgetRouterZh.entries).toEqual([])
    const postForgetRouterEn = readRecall(db, vault, postForgetBoundary, { query: 'Kyoto staging' }, true, 'UTC') as { entries: string[] }
    expect(postForgetRouterEn.entries).toEqual([])
    const postForgetRouterExtra = readRecall(db, vault, postForgetBoundary, { query: 'ExtraWarmArchiveToken' }, true, 'UTC') as { entries: string[] }
    expect(postForgetRouterExtra.entries).toEqual([])
    const postForgetWorkerZh = dispatchRecall(db, vault, postForgetBoundary, {
      jsonrpc: '2.0', method: 'tools/call', id: 10, params: { name: 'recall_context', arguments: { query: '生产数据库冷备策略' } },
    }, undefined, 'UTC') as { content: Array<{ text: string }> }
    expect(JSON.parse(postForgetWorkerZh.content[0]!.text).entries).toEqual([])
  })

  it('Scenario 2: fake-agy subprocess full pressure cycle via ModelTierChannel (Dream archival demotion >=85% -> Reviewer core promotion)', async () => {
    const dir = tempDir('hch-3b-e2e-s2-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, baseNow - 10_000_000)

    const msgSeed = addHumanMessage(db, primary, 'Legacy Kyoto cluster-v1 handles batch jobs', baseNow - 5_000_000, true)
    const legacyContent = 'Legacy Kyoto cluster-v1 handles nightly batch jobs ' + 'k'.repeat(400)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'legacy_kyoto_cluster', content: legacyContent, sourceMessageIds: [msgSeed.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 4_500_000, redact: identityRedact, author: { kind: 'reviewer', sessionId: primary } })

    fillCoreMemoryToRatio(db, msgSeed.id, 0.90, 'Pressure filler fact ')
    const targetItem = readTieredMemory(db).items.find((i) => i.factKey === 'legacy_kyoto_cluster')!
    expect(targetItem.tier).toBe('core')

    // Compute the deterministic handle Dream's 1st replace will allocate via memory_handle_seq_memory trigger
    const expectedArchivedHandle = 'm' + String(Number(readState(db, 'memory_handle_seq_memory') ?? 0) + 1)

    // Unreviewed message for Reviewer promotion AFTER Dream runs (invisible to Dream because reviewed_through_seq < msgRevive.seq)
    const msgRevive = addHumanMessage(db, primary, 'Reviving legacy Kyoto cluster-v1 for Q1 benchmarking', baseNow - 100_000, false)

    const fixture = await createFakeAgyChannel(dir, {
      variants: [
        {
          channel: 'memory_dream',
          steps: [{
            type: 'memory_reply',
            contains: ['[archival 0/', `[${targetItem.handle!}]`],
            operations: [{
              op: 'replace',
              bucket: 'memory',
              targets: [targetItem.handle!],
              factKey: targetItem.factKey,
              content: targetItem.content,
              tier: 'archival',
            }],
          }],
        },
        {
          channel: 'memory_triage',
          contains: 'Reviving legacy Kyoto cluster-v1',
          steps: [{ type: 'memory_reply', decision: 'distill' }],
        },
        {
          channel: 'memory_extract',
          contains: 'Reviving legacy Kyoto cluster-v1',
          steps: [{
            type: 'memory_reply',
            contains: ['[archival ', `[${expectedArchivedHandle}]`],
            operations: [{
              op: 'replace',
              bucket: 'memory',
              targets: [expectedArchivedHandle],
              factKey: targetItem.factKey,
              content: targetItem.content,
              tier: 'core',
              sourceMessageIds: [msgRevive.id],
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

    // 1. Run Dream via real fake-agy subprocess -> demotes targetItem to 'archival'
    const dreamApplied = await runDream(db, {
      channel: fixture.channel,
      vault,
      now: () => baseNow - 50_000,
      semanticNow: () => baseNow - 50_000,
      semanticTimeZone: 'UTC',
      shutdown: new AbortController().signal,
    })
    expect(dreamApplied).toBe(1)

    const afterDream = readTieredMemory(db)
    const archived = afterDream.items.find((i) => i.factKey === 'legacy_kyoto_cluster')!
    expect(archived.tier).toBe('archival')
    expect(archived.handle).toBe(expectedArchivedHandle)
    expect(afterDream.budgets!.memory.usedBytes).toBeLessThan(afterDream.budgets!.memory.limitBytes * memoryPressureRatio)

    // 2. Run Reviewer via same real fake-agy subprocess -> promotes archived -> 'core' on fresh evidence
    const review = claimReview(db, primary, baseNow - 10_000, 'consolidate')!
    expect(review.messages.map((m) => m.id)).toEqual([msgRevive.id])
    const reviewApplied = await reviewWindow(db, review, {
      channel: fixture.channel,
      vault,
      now: () => baseNow - 10_000,
      semanticNow: () => baseNow - 10_000,
      semanticTimeZone: 'UTC',
      shutdown: new AbortController().signal,
    })
    expect(reviewApplied).toBe(1)

    const afterReview = readTieredMemory(db)
    const promoted = afterReview.items.find((i) => i.factKey === 'legacy_kyoto_cluster')!
    expect(promoted.tier).toBe('core')
    expect(promoted.content).toBe(targetItem.content)
    expect(afterReview.items.filter((i) => i.tier === 'archival')).toHaveLength(0)

    const archivedOldRow = db.prepare('SELECT status, superseded_by_id FROM memory_items WHERE id = ?').get(archived.id) as {
      status: string
      superseded_by_id: string | null
    }
    expect(archivedOldRow).toEqual({ status: 'superseded', superseded_by_id: promoted.id })

    const promotedSources = (db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ?').all(promoted.id) as Array<{ message_id: string }>)
      .map((r) => r.message_id)
      .sort()
    expect(promotedSources).toEqual([msgSeed.id, msgRevive.id].sort())
  }, 30_000)
})
