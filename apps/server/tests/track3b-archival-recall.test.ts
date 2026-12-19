import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { projectTurnV1 } from '@hachimi/protocol'
import { openDatabase, transaction } from '../src/db/database.ts'
import { isPointerFactKeyEligible, recallArchivalMemories } from '../src/db/memory-archival-recall.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { memoryRevision, recordHumanMemoryMessage, workerMemoryAt, workerMemoryPrivacyRevision } from '../src/db/memory-items.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readFrozenContext, readTaskContext } from '../src/db/primary-read.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import { saveState } from '../src/db/runtime-state.ts'
import {
  claimWorkerBinding,
  recordWorkerMemoryTarget,
  recordWorkerQuiescence,
  startWorkerDelivery,
} from '../src/db/session-bindings.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import type { RecallObservation } from '../src/observability-types.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { dispatchRecall, readRecall, recallDefinition } from '../src/services/broker-recall.ts'
import { formatMcpCapabilitySignature } from '../src/services/broker-tools.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { projectRouterInput } from '../src/services/router-projection.ts'
import { routerPrompt, routerSessionPrompt } from '../src/services/router-prompt.ts'
import type { RouterPointer } from '../src/services/router-readback.ts'
import { createRouterTools } from '../src/services/router-tools.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'
import { workerPrompt } from '../src/services/worker-prompt.ts'
import { admitWorkerFixture } from './support/worker-admission.ts'

const baseNow = Date.UTC(2026, 11, 18, 12, 0, 0)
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
  return {
    unlocked: createVaultStore(dir, keysPath),
    locked: createVaultStore(dir, join(dir, 'missing-keys.json')),
  }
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

function seedExchange(
  db: ReturnType<typeof openDatabase>,
  sessionId: string,
  epoch: string,
  userText: string,
  replyText: string,
  atMs: number,
) {
  const adm = admitPrimaryMessage(db, sessionId, { localId: randomUUID(), text: userText }, {
    now: atMs, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
  })
  if (adm.result !== 'created') throw new Error('expected exchange created')
  const rt = claimTask(db, sessionId, 'router', epoch, atMs + 1)!
  completeTask(db, rt, 'completed', atMs + 2, null, { text: replyText, attachments: [] })
  recordHumanMemoryMessage(db, adm.message.id)
  return adm.message
}

function demoteToArchival(
  db: ReturnType<typeof openDatabase>,
  handle: string,
  factKey: string,
  content: string,
  nowMs: number,
  sourceMessageIds?: string[],
) {
  const existing = db.prepare("SELECT id, content FROM memory_items WHERE handle = ? AND status = 'active'").get(handle) as {
    id: string
    content: string
  }
  const nextRev = memoryRevision(db) + 1
  if (existing.content !== content) {
    const res = commitMemoryEdits(db, [{
      op: 'replace',
      bucket: 'memory',
      targets: [handle],
      category: 'ongoing_fact',
      factKey,
      content,
      ...(sourceMessageIds && { sourceMessageIds }),
    }], {
      snapshotRevision: memoryRevision(db),
      now: nowMs,
      redact: identityRedact,
      author: { kind: 'dream' },
    })
    expect(res.dispositions[0]?.status).toBe('applied')
    const replaced = db.prepare("SELECT id, handle FROM memory_items WHERE fact_key = ? AND status = 'active'").get(factKey) as {
      id: string
      handle: string
    }
    db.prepare("UPDATE memory_items SET tier = 'archival' WHERE id = ?").run(replaced.id)
    return replaced
  }
  db.prepare("UPDATE memory_items SET tier = 'archival', updated_at_ms = ? WHERE id = ?").run(nowMs, existing.id)
  void nextRev
  return { id: existing.id, handle }
}

describe('Track 3b Wave 1.1 Lane 1B — Dual-Runtime Archival Recall & Readback', () => {
  it('Router recall_context({ query }) finds EN & ZH archival memories at boundary.memoryRevision, omits ineligible pointers, reads archival pointer + sourceExchanges with Vault & pre-pagination redaction, and preserves 6 KiB budget', async () => {
    const dir = tempDir('hch-3b-router-arc-')
    const { unlocked, locked } = createVaults(dir)
    const vaultSecret = 'sk_archival_secret_' + randomUUID().replaceAll('-', '')
    const extraCred = 'gw_archival_cred_' + randomUUID().replaceAll('-', '')
    unlocked.write(
      { recordId: 'arc-cred-1', kind: 'broker_credential', bindingHash: 'c'.repeat(64) },
      Buffer.from(vaultSecret, 'utf8'),
      baseNow,
    )

    using db = openDatabase(':memory:')
    const epoch = randomUUID()
    const primary = initializePrimary(db, baseNow - 20_000)

    const msgEn = seedExchange(db, primary, epoch, 'Staging cluster uses Kyoto region', 'Noted Kyoto staging', baseNow - 18_000)
    const msgZh = seedExchange(db, primary, epoch, '生产数据库备份保留周期为三十天', '已记录三十天备份策略', baseNow - 17_000)
    const msgLater = seedExchange(db, primary, epoch, 'Later revision exchange', 'Later note', baseNow - 10_000)

    // Seed Core memories first, then demote to archival
    const longArchivalEn = `Archival English Kyoto staging cluster ` + '细节说明'.repeat(85) + ` token=${vaultSecret} cred=${extraCred} end`
    const oversizedKey = 'archival_oversized_' + 'x'.repeat(175)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'kyoto_staging', content: longArchivalEn, sourceMessageIds: [msgEn.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'backup_policy_zh', content: '归档中文事实：生产数据库每天凌晨三点备份并保留三十天', sourceMessageIds: [msgZh.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: `secret_key_${vaultSecret}`, content: 'Archival SecretKeyMarker accessible via non-secret query', sourceMessageIds: [msgEn.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: oversizedKey, content: 'Archival OversizedKeyMarker content', sourceMessageIds: [msgEn.id] },
      { op: 'add', bucket: 'user', category: 'preference', factKey: 'core_style', content: 'Prefers concise CoreOnlyMarker replies', sourceMessageIds: [msgEn.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 16_000, redact: identityRedact, author: { kind: 'reviewer', sessionId: primary } })

    const getHandle = (fk: string) =>
      (db.prepare("SELECT handle FROM memory_items WHERE fact_key = ? AND status = 'active'").get(fk) as { handle: string }).handle

    const archEn = demoteToArchival(db, getHandle('kyoto_staging'), 'kyoto_staging', longArchivalEn, baseNow - 15_000)
    const archZh = demoteToArchival(db, getHandle('backup_policy_zh'), 'backup_policy_zh', '归档中文事实：生产数据库每天凌晨三点备份并保留三十天', baseNow - 14_000)
    demoteToArchival(db, getHandle(`secret_key_${vaultSecret}`), `secret_key_${vaultSecret}`, 'Archival SecretKeyMarker accessible via non-secret query', baseNow - 13_000)
    demoteToArchival(db, getHandle(oversizedKey), oversizedKey, 'Archival OversizedKeyMarker content', baseNow - 12_000)

    const revFreeze = memoryRevision(db)

    // Admit Router turn frozen at revFreeze
    const admRt = admitPrimaryMessage(db, primary, { localId: 'rt-arc-1', text: 'Check staging and backup' }, {
      now: baseNow - 11_000, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (admRt.result !== 'created') throw new Error('expected router created')
    const routerTurn = claimTask(db, primary, 'router', epoch, baseNow - 10_900)!
    expect(routerTurn.memoryRevision).toBe(revFreeze)

    // Advance revision AFTER routerTurn freeze: add another archival item not visible at revFreeze
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'future_arc', content: 'FutureArchivalOnlyToken Kyoto', sourceMessageIds: [msgLater.id] },
    ], { snapshotRevision: revFreeze, now: baseNow - 9000, redact: identityRedact, author: { kind: 'reviewer', sessionId: primary } })
    demoteToArchival(db, getHandle('future_arc'), 'future_arc', 'FutureArchivalOnlyToken Kyoto', baseNow - 8000)

    const events = createGatewayEvents()
    const shutdown = new AbortController()
    const permissions = createPermissionCoordinator(db, epoch, events, async () => undefined, shutdown.signal, 60_000, () => {})
    const broker = await createMcpBroker({
      db,
      runEpoch: epoch,
      events,
      permissions,
      vault: unlocked,
      memoryCredentials: [extraCred],
      semanticTimeZone: 'UTC',
    })

    try {
      const snap = readTaskContext(db, routerTurn)
      const routerObs: Array<RecallObservation & { retrievedMemoryHandles?: string[] }> = []
      const { tool } = createRouterTools(db, routerTurn, {
        maxSettledOrder: snap.maxSettledOrder,
        recall: broker.readRecall,
        recallObserver: (obs) => routerObs.push(obs),
        vault: unlocked,
        credentials: [extraCred],
        semanticTimeZone: 'UTC',
        signal: shutdown.signal,
        opening: () => '',
        onMutation: () => {},
      })

      // 1a. English archival query: finds kyoto_staging + exchange hit, excludes future_arc, redacts secrets, emits pointer + telemetry
      const enRes = await tool({
        name: 'recall_context',
        callId: 'c-en',
        input: { query: 'Kyoto staging' },
      }) as {
        dataOnly: true
        available: true
        entries: string[]
        pointers: Array<{ truncated: true; pointer: RouterPointer }>
      }
      expect(enRes.available).toBe(true)
      const enTexts = enRes.entries.map(unescapeEnvelopeBody)
      expect(enTexts.some((t) => t.includes(`[archived_memory handle=${archEn.handle}]`) && t.includes('Kyoto staging cluster'))).toBe(true)
      expect(enTexts.some((t) => t.includes('FutureArchivalOnlyToken'))).toBe(false)
      expect(JSON.stringify(enRes)).not.toContain(vaultSecret)
      expect(JSON.stringify(enRes)).not.toContain(extraCred)
      expect(JSON.stringify(enRes)).toContain('[已隐藏]')
      expect(Buffer.byteLength(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(enRes) }] }))).toBeLessThanOrEqual(6 * 1024)

      const memPtr = enRes.pointers.find((p) => p.pointer.kind === 'memory')
      expect(memPtr?.pointer).toEqual({ kind: 'memory', category: 'ongoing_fact', factKey: 'kyoto_staging' })

      expect(routerObs[0]).toMatchObject({
        caller: 'router',
        mode: 'query',
        outcome: 'ok',
        retrievedMemoryHandles: [archEn.handle],
      })
      expect(routerObs[0]!.retrievedIds).toContainEqual({ kind: 'memory', id: archEn.handle })

      // 1b. Chinese archival query: finds backup_policy_zh via CJK paraphrase/substring
      routerObs.length = 0
      const zhRes = await tool({
        name: 'recall_context',
        callId: 'c-zh',
        input: { query: '数据库备份策略' },
      }) as {
        entries: string[]
        pointers: Array<{ pointer: RouterPointer }>
      }
      const zhTexts = zhRes.entries.map(unescapeEnvelopeBody)
      expect(zhTexts.some((t) => t.includes(`[archived_memory handle=${archZh.handle}]`) && t.includes('每天凌晨三点备份'))).toBe(true)
      expect(zhRes.pointers.some((p) => p.pointer.kind === 'memory' && p.pointer.factKey === 'backup_policy_zh')).toBe(true)
      expect(routerObs[0]!.retrievedMemoryHandles).toEqual([archZh.handle])

      // 1c. Secret-bearing factKey, >160-byte ASCII factKey, & 60-char Chinese factKey (180 UTF-8 bytes > 160 B):
    // content matches non-secret query, but pointer is NEVER emitted in EITHER archival recall OR direct readback!
    const zh60Key = '中'.repeat(60)
    expect(Buffer.byteLength(zh60Key, 'utf8')).toBe(180)
    expect(isPointerFactKeyEligible(zh60Key, zh60Key)).toBe(false)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: zh60Key, content: 'Archival Zh60KeyMarker content', sourceMessageIds: [msgZh.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 11_500, redact: identityRedact, author: { kind: 'reviewer', sessionId: primary } })
    demoteToArchival(db, getHandle(zh60Key), zh60Key, 'Archival Zh60KeyMarker content', baseNow - 11_200)
    const revWithZh60 = memoryRevision(db)
    const zh60Hits = recallArchivalMemories(db, { revision: revWithZh60, query: 'Zh60KeyMarker', redact: identityRedact })
    expect(zh60Hits).toHaveLength(1)
    expect(zh60Hits[0]!.pointerEligible).toBe(false)
      const secretKeyRes = await tool({
        name: 'recall_context',
        callId: 'c-sk',
        input: { query: 'SecretKeyMarker' },
      }) as { entries: string[]; pointers: Array<{ pointer: RouterPointer }> }
      expect(secretKeyRes.entries.map(unescapeEnvelopeBody).some((t) => t.includes('SecretKeyMarker'))).toBe(true)
      expect(JSON.stringify(secretKeyRes)).not.toContain(vaultSecret)
      expect(secretKeyRes.pointers.filter((p) => p.pointer.kind === 'memory')).toEqual([])

      const oversizedKeyRes = await tool({
        name: 'recall_context',
        callId: 'c-ok',
        input: { query: 'OversizedKeyMarker' },
      }) as { entries: string[]; pointers: Array<{ pointer: RouterPointer }> }
      expect(oversizedKeyRes.entries.map(unescapeEnvelopeBody).some((t) => t.includes('OversizedKeyMarker'))).toBe(true)
      expect(oversizedKeyRes.pointers.filter((p) => p.pointer.kind === 'memory')).toEqual([])

      // 60-char Chinese factKey (180 UTF-8 bytes > 160 B) omits pointer in direct readback shorthand AND rejects direct pointer
      const { tool: zh60Tool } = createRouterTools(db, routerTurn, {
        maxSettledOrder: snap.maxSettledOrder,
        memoryRevision: revWithZh60,
        recall: broker.readRecall,
        vault: unlocked,
        credentials: [extraCred],
        semanticTimeZone: 'UTC',
        signal: shutdown.signal,
        opening: () => '',
        onMutation: () => {},
      })
      const zh60QueryRes = await zh60Tool({
        name: 'recall_context',
        callId: 'c-zh60-q',
        input: { query: 'Zh60KeyMarker' },
      }) as { entries: string[]; pointers: Array<{ pointer: RouterPointer }> }
      expect(zh60QueryRes.entries.map(unescapeEnvelopeBody).some((t) => t.includes('Zh60KeyMarker'))).toBe(true)
      expect(zh60QueryRes.pointers.filter((p) => p.pointer.kind === 'memory')).toEqual([])

      const zh60Shorthand = await zh60Tool({
        name: 'recall_context',
        callId: 'c-zh60-short',
        input: { category: 'ongoing_fact', factKey: zh60Key },
      }) as { dataOnly: boolean; text: string; pointer?: unknown }
      expect(zh60Shorthand.dataOnly).toBe(true)
      expect(unescapeEnvelopeBody(zh60Shorthand.text)).toContain('Archival Zh60KeyMarker content')
      expect(zh60Shorthand.pointer).toBeUndefined()

      expect(await zh60Tool({
        name: 'recall_context',
        callId: 'c-zh60-ptr',
        input: { pointer: { kind: 'memory', category: 'ongoing_fact', factKey: zh60Key }, cursor: 0 },
      })).toEqual({ error: '读取参数无效' })

      // 1d. Pointer readback { pointer: { kind: 'memory' } } on archival memory: pre-pagination redaction + sourceExchanges + telemetry
      routerObs.length = 0
      let cursor: number | null = 0
      let pagedText = ''
      let pageCount = 0
      let firstSourceIds: string[] = []
      while (cursor !== null) {
        const page = await tool({
          name: 'recall_context',
          callId: 'c-mem-ptr-' + pageCount,
          input: { pointer: memPtr!.pointer, cursor },
        }) as {
          dataOnly: boolean
          text: string
          nextCursor: number | null
          sourceExchanges?: Array<{ pointer: { id: string } }>
        }
        expect(page.dataOnly).toBe(true)
        expect(page.text).not.toContain(vaultSecret)
        expect(page.text).not.toContain(extraCred)
        if (cursor === 0) {
          firstSourceIds = (page.sourceExchanges ?? []).map((s) => s.pointer.id)
        } else {
          expect(page.sourceExchanges).toBeUndefined()
        }
        pagedText += unescapeEnvelopeBody(page.text)
        cursor = page.nextCursor
        pageCount += 1
      }
      expect(pageCount).toBeGreaterThanOrEqual(2)
      expect(pagedText).toContain('Archival English Kyoto staging cluster')
      expect(pagedText).toContain('[已隐藏]')
      expect(firstSourceIds).toContain(msgEn.id)
      expect(routerObs[0]!.retrievedIds).toEqual([{ kind: 'memory', id: archEn.handle }])
      expect(routerObs[0]!.retrievedMemoryHandles).toEqual([archEn.handle])

      // 1e. Shorthand { category, factKey } also reads archival item; locked Vault fails closed!
      const shorthandRes = await tool({
        name: 'recall_context',
        callId: 'c-short',
        input: { category: 'ongoing_fact', factKey: 'backup_policy_zh' },
      }) as { dataOnly: boolean; text: string }
      expect(shorthandRes.dataOnly).toBe(true)
      expect(unescapeEnvelopeBody(shorthandRes.text)).toContain('每天凌晨三点备份')

      const { tool: lockedRouterTools } = createRouterTools(db, routerTurn, {
        maxSettledOrder: snap.maxSettledOrder,
        vault: locked,
        signal: shutdown.signal,
        opening: () => '',
        onMutation: () => {},
      })
      expect(await lockedRouterTools({
        name: 'recall_context',
        callId: 'c-locked-ptr',
        input: { pointer: memPtr!.pointer, cursor: 0 },
      })).toEqual({ error: '来源不在本轮授权范围内或已变更' })
    } finally {
      shutdown.abort()
      permissions.close()
      await broker.close()
    }
  })

  it('Opus P1-4 + GPT P0-3: Worker dispatchRecall reads EN & ZH archival memories at recorded delivery exposure revision (max(task.memoryRevision, committed)), fails closed on locked Vault / drifted fence / external forget / unrecorded stateless Worker, and emits telemetry', async () => {
    const dir = tempDir('hch-3b-worker-arc-')
    const { unlocked, locked } = createVaults(dir)
    using db = openDatabase(':memory:')
    const epoch = randomUUID()
    const primary = initializePrimary(db, baseNow - 20_000)

    const msgR = seedExchange(db, primary, epoch, 'Rev R exchange context', 'Rev R reply', baseNow - 19_000)
    const msgR2 = seedExchange(db, primary, epoch, 'Rev R2 exchange context', 'Rev R2 reply', baseNow - 18_000)

    // Rev R: Archival Fact X
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'worker_arc_x', content: 'WorkerOnlyAtR archival alpha', sourceMessageIds: [msgR.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 17_000, redact: identityRedact, author: { kind: 'reviewer', sessionId: primary } })
    const revAddX = memoryRevision(db)
    const handleX = (db.prepare("SELECT handle FROM memory_items WHERE fact_key = 'worker_arc_x' AND status = 'active'").get() as { handle: string }).handle
    const itemX = demoteToArchival(db, handleX, 'worker_arc_x', 'WorkerOnlyAtR archival alpha demoted', baseNow - 16_500)
    const revR = memoryRevision(db)
    expect(revR).toBeGreaterThan(revAddX)

    // Admit Worker task1 frozen at revR
    const admW1 = admitWorkerFixture(db, primary, { localId: 'wk-p14-1', text: 'Worker turn 1' }, {
      now: baseNow - 16_000, runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes,
    })
    if (admW1.result !== 'created') throw new Error('expected worker 1')
    const task1 = claimTask(db, primary, 'worker', epoch, baseNow - 15_900)!
    expect(task1.memoryRevision).toBe(revR)

    // Retire Fact X and add EN + ZH archival Fact Y at revR2
    commitMemoryEdits(db, [
      { op: 'retire', bucket: 'memory', targets: [itemX.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 15_000, redact: identityRedact, author: { kind: 'reviewer', sessionId: primary } })
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'worker_arc_y_en', content: 'WorkerArchivalEnR2 deployment runs on Tokyo node', sourceMessageIds: [msgR2.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'worker_arc_y_zh', content: 'Worker归档中文：灰度发布窗口限定在每周二晚间', sourceMessageIds: [msgR2.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 14_000, redact: identityRedact, author: { kind: 'reviewer', sessionId: primary } })
    const getHandle = (fk: string) =>
      (db.prepare("SELECT handle FROM memory_items WHERE fact_key = ? AND status = 'active'").get(fk) as { handle: string }).handle
    const itemYEn = demoteToArchival(db, getHandle('worker_arc_y_en'), 'worker_arc_y_en', 'WorkerArchivalEnR2 deployment runs on Tokyo node', baseNow - 13_500)
    const itemYZh = demoteToArchival(db, getHandle('worker_arc_y_zh'), 'worker_arc_y_zh', 'Worker归档中文：灰度发布窗口限定在每周二晚间', baseNow - 13_000)
    const revR2 = memoryRevision(db)
    expect(revR2).toBeGreaterThan(revR)

    // Claim warm binding for task1 with recorded committed = revR2
    const env = {
      account: 'acct-1',
      credential: 'cred-1',
      backend: 'local' as const,
      cwd: '/tmp',
      project: null,
      reportScope: randomUUID(),
      profile: 'scoped' as const,
      mcp: formatMcpCapabilitySignature({ v: 2, connectors: {}, serverNames: {} }),
      digest: 'digest-3b-p14',
    }
    const { lease: lease1 } = claimWorkerBinding(db, task1, 1, env, { inputDigest: 'd1', accept: () => undefined })!
    recordWorkerMemoryTarget(db, lease1, revR2, workerMemoryPrivacyRevision(db), 0, true)
    startWorkerDelivery(db, lease1, { sessionId: 'agy-3b-p14', providerVersion: '1', model: 'gemini-pro', thought: null })
    recordWorkerQuiescence(db, lease1, { processId: 'pw-3b', processGeneration: 1, modelCallMs: baseNow - 12_500, contextTokens: 100 })
    db.prepare("UPDATE session_deliveries SET state='committed' WHERE id=?").run(lease1.deliveryId)
    db.prepare("UPDATE session_bindings SET status='ready', owner_turn_id=NULL, owner_generation=NULL, owner_epoch=NULL, version=version+1 WHERE home_scope=?").run(lease1.homeScope)
    completeTask(db, task1, 'completed', baseNow - 12_400, null, { text: 'done 1', attachments: [] })

    // Second worker turn in the same chain with older unrecorded task.memoryRevision = revR
    const admW2 = transaction(db, () => createTaskThreadInTransaction(db, primary, { localId: 'wk-p14-2', text: 'Worker turn 2' }, {
      now: baseNow - 12_000, runEpoch: epoch, maxPromptBytes,
    }, { key: randomUUID() }))
    if (admW2.result !== 'created') throw new Error('expected thread 2')
    const task2 = claimTask(db, primary, 'worker', epoch, baseNow - 11_900)!
    db.prepare('UPDATE turns SET memory_revision = ? WHERE id = ?').run(revR, task2.id)
    const staleRevTask2 = { ...task2, memoryRevision: revR }
    db.prepare('UPDATE task_chain_turns SET chain_id = ? WHERE turn_id = ?').run(lease1.chainId, task2.id)
    const { lease: lease2 } = claimWorkerBinding(db, staleRevTask2, 1, env, { inputDigest: 'd2', accept: () => undefined })!
    recordWorkerMemoryTarget(db, lease2, revR2, workerMemoryPrivacyRevision(db), 0, false)
    startWorkerDelivery(db, lease2, { sessionId: 'agy-3b-p14', providerVersion: '1', model: 'gemini-pro', thought: null })

    const workerObs: Array<RecallObservation & { retrievedMemoryHandles?: string[] }> = []
    const boundary = { sessionId: primary, watermarkSeq: 100, maxSettledOrder: 100, memoryRevision: revR }

    // 1. Live cached Worker recall uses revR2 (finds EN & ZH Y, does NOT find retired X from revR!)
    const rpcEn = dispatchRecall(db, unlocked, boundary, {
      jsonrpc: '2.0',
      method: 'tools/call',
      id: 1,
      params: { name: 'recall_context', arguments: { query: 'Tokyo node' } },
    }, (obs) => workerObs.push(obs), 'UTC', undefined, staleRevTask2, 'cached') as { content: Array<{ text: string }> }
    const payloadEn = JSON.parse(rpcEn.content[0]!.text) as { entries: string[]; pointers?: unknown }
    expect(payloadEn.pointers).toBeUndefined()
    expect(payloadEn.entries.map(unescapeEnvelopeBody).some((t) => t.includes(`[archived_memory handle=${itemYEn.handle}]`))).toBe(true)
    expect(workerObs[0]).toMatchObject({
      caller: 'worker',
      mode: 'query',
      outcome: 'ok',
      retrievedMemoryHandles: [itemYEn.handle],
    })
    expect(workerObs[0]!.retrievedIds).toContainEqual({ kind: 'memory', id: itemYEn.handle })

    workerObs.length = 0
    const rpcZh = dispatchRecall(db, unlocked, boundary, {
      jsonrpc: '2.0',
      method: 'tools/call',
      id: 2,
      params: { name: 'recall_context', arguments: { query: '灰度发布窗口' } },
    }, (obs) => workerObs.push(obs), 'UTC', undefined, staleRevTask2, 'cached') as { content: Array<{ text: string }> }
    const payloadZh = JSON.parse(rpcZh.content[0]!.text) as { entries: string[] }
    expect(payloadZh.entries.map(unescapeEnvelopeBody).some((t) => t.includes(`[archived_memory handle=${itemYZh.handle}]`))).toBe(true)
    expect(workerObs[0]!.retrievedMemoryHandles).toEqual([itemYZh.handle])

    const rpcStaleX = dispatchRecall(db, unlocked, boundary, {
      jsonrpc: '2.0',
      method: 'tools/call',
      id: 3,
      params: { name: 'recall_context', arguments: { query: 'WorkerOnlyAtR' } },
    }, undefined, 'UTC', undefined, staleRevTask2, 'cached') as { content: Array<{ text: string }> }
    expect(JSON.parse(rpcStaleX.content[0]!.text).entries).toEqual([])

    // 2. Locked Vault -> fail-closed (available: false, reason: 'vault_locked')
    const rpcLocked = dispatchRecall(db, locked, boundary, {
      jsonrpc: '2.0',
      method: 'tools/call',
      id: 4,
      params: { name: 'recall_context', arguments: { query: 'Tokyo node' } },
    }, undefined, 'UTC', undefined, staleRevTask2, 'cached') as { content: Array<{ text: string }> }
    expect(JSON.parse(rpcLocked.content[0]!.text)).toEqual({ dataOnly: true, available: false, reason: 'vault_locked' })

    // 3. Drifted fence -> 403 broker_recall_denied
    db.prepare('UPDATE session_bindings SET version = version + 1 WHERE home_scope = ?').run(lease2.homeScope)
    expect(() => dispatchRecall(db, unlocked, boundary, {
      jsonrpc: '2.0',
      method: 'tools/call',
      id: 5,
      params: { name: 'recall_context', arguments: { query: 'Tokyo node' } },
    }, undefined, 'UTC', undefined, staleRevTask2, 'cached')).toThrow('broker_recall_denied')

    // 4. Unrecorded stateless Worker -> 403 broker_recall_denied; recorded stateless Worker (mountRecall) -> allowed until external forget!
    const admStateless = admitWorkerFixture(db, primary, { localId: 'wk-stateless-3b', text: 'Stateless archival check' }, {
      now: baseNow - 10_000, runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes,
    })
    if (admStateless.result !== 'created') throw new Error('expected stateless worker')
    const statelessTask = claimTask(db, primary, 'worker', epoch, baseNow - 9900)!
    expect(() => dispatchRecall(db, unlocked, boundary, {
      jsonrpc: '2.0',
      method: 'tools/call',
      id: 6,
      params: { name: 'recall_context', arguments: { query: 'Tokyo node' } },
    }, undefined, 'UTC', undefined, statelessTask, 'stateless')).toThrow('broker_recall_denied')

    const events = createGatewayEvents()
    const shutdown = new AbortController()
    const permissions = createPermissionCoordinator(db, epoch, events, async () => undefined, shutdown.signal, 60_000, () => {})
    const broker = await createMcpBroker({ db, runEpoch: epoch, events, permissions, vault: unlocked })
    try {
      const progress = createTurnProgress(projectTurnV1(statelessTask), events)
      const mounted = broker.mountRecall(statelessTask, progress, shutdown.signal, 0)!
      expect(mounted).toBeDefined()
      try {
        const statelessOk = dispatchRecall(db, unlocked, boundary, {
          jsonrpc: '2.0',
          method: 'tools/call',
          id: 7,
          params: { name: 'recall_context', arguments: { query: 'Tokyo node' } },
        }, undefined, 'UTC', undefined, statelessTask, 'stateless') as { content: Array<{ text: string }> }
        expect((JSON.parse(statelessOk.content[0]!.text) as { entries: string[] }).entries.map(unescapeEnvelopeBody).some((t) => t.includes(itemYEn.handle))).toBe(true)

        // External forget of itemYEn -> deliveryExternallyForgotten trips -> 403 broker_recall_denied!
        forgetMemoryItem(db, itemYEn.id, baseNow - 5000)
        expect(() => dispatchRecall(db, unlocked, boundary, {
          jsonrpc: '2.0',
          method: 'tools/call',
          id: 8,
          params: { name: 'recall_context', arguments: { query: 'Tokyo node' } },
        }, undefined, 'UTC', undefined, statelessTask, 'stateless')).toThrow('broker_recall_denied')
      } finally {
        progress.stop()
        await mounted.revoke()
      }
    } finally {
      shutdown.abort()
      permissions.close()
      await broker.close()
    }
  })

  it('excludes forgotten archival memories (and superseded lineage), blocks secret-only queries in both Router & Worker, and keeps resident Router & Worker prompts strictly Core-only', async () => {
    const dir = tempDir('hch-3b-iso-')
    const { unlocked } = createVaults(dir)
    const vaultSecret = 'sk_archival_oracle_' + randomUUID().replaceAll('-', '')
    unlocked.write(
      { recordId: 'arc-oracle', kind: 'broker_credential', bindingHash: 'd'.repeat(64) },
      Buffer.from(vaultSecret, 'utf8'),
      baseNow,
    )

    using db = openDatabase(':memory:')
    const epoch = randomUUID()
    const primary = initializePrimary(db, baseNow - 20_000)
    const attachments = createAttachmentStore(db, dir)
    const msg = seedExchange(db, primary, epoch, 'Public lineage prompt', 'Lineage ok', baseNow - 19_000)

    // Seed Core fact, archival fact with secret, and an archival lineage chain (parent -> successor -> forgotten)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'preference', factKey: 'resident_core_pref', content: 'CoreResidentMarker concise', sourceMessageIds: [msg.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'lineage_fact', content: 'LineageParentToken initial', sourceMessageIds: [msg.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'secret_archival', content: `Archival public prefix ${vaultSecret} suffix`, sourceMessageIds: [msg.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 18_000, redact: identityRedact, author: { kind: 'reviewer', sessionId: primary } })

    const getHandle = (fk: string) =>
      (db.prepare("SELECT handle FROM memory_items WHERE fact_key = ? AND status = 'active'").get(fk) as { handle: string }).handle

    // Demote lineage_fact to archival, replace once, then forget successor -> entire lineage excluded!
    const parentArc = demoteToArchival(db, getHandle('lineage_fact'), 'lineage_fact', 'LineageParentToken archival', baseNow - 17_000)
    const revDuringLineage = memoryRevision(db)
    const childArc = demoteToArchival(db, parentArc.handle, 'lineage_fact', 'LineageChildToken archival', baseNow - 16_000)
    const secretArc = demoteToArchival(db, getHandle('secret_archival'), 'secret_archival', `Archival public prefix ${vaultSecret} suffix`, baseNow - 15_000)
    const revBeforeForget = memoryRevision(db)
    forgetMemoryItem(db, childArc.id, baseNow - 14_000)
    const revAfterForget = memoryRevision(db)

    // Resident memory projection (`workerMemoryAt` + `routerPrompt` + `routerSessionPrompt` + `workerPrompt`) MUST remain strictly Core-only!
    const coreOnlyFacts = workerMemoryAt(db, revAfterForget)
    expect(coreOnlyFacts.map((f) => f.content)).toEqual(['CoreResidentMarker concise'])
    expect(JSON.stringify(coreOnlyFacts)).not.toContain(secretArc.handle)
    expect(JSON.stringify(coreOnlyFacts)).not.toContain('Archival public prefix')

    const admRt = admitPrimaryMessage(db, primary, { localId: 'rt-core-check', text: 'Check prompt isolation' }, {
      now: baseNow - 13_000, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (admRt.result !== 'created') throw new Error('expected router created')
    const routerTurn = claimTask(db, primary, 'router', epoch, baseNow - 12_900)!
    const routerSnap = readTaskContext(db, routerTurn)
    const routerSeedBlocks = await routerPrompt(routerSnap, attachments, [], 'Check prompt isolation', true)
    const routerInput = projectRouterInput(db, routerTurn, routerSnap, { seq: 0, settled: 0, memory: 0, ambient: 0, projection: undefined }, baseNow - 12_800, unlocked)
    const routerWarmBlocks = await routerSessionPrompt({
      snapshot: routerSnap,
      material: routerInput.material(true),
      sessionId: primary,
      seed: true,
      controlTargets: [],
      recall: true,
    })
    expect(JSON.stringify(routerSeedBlocks)).toContain('CoreResidentMarker')
    expect(JSON.stringify(routerSeedBlocks)).not.toContain('Archival public prefix')
    expect(JSON.stringify(routerWarmBlocks)).toContain('CoreResidentMarker')
    expect(JSON.stringify(routerWarmBlocks)).not.toContain('Archival public prefix')

    const admWk = admitWorkerFixture(db, primary, { localId: 'wk-core-check', text: 'Worker prompt isolation' }, {
      now: baseNow - 12_000, runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes,
    })
    if (admWk.result !== 'created') throw new Error('expected worker created')
    const workerTurn = claimTask(db, primary, 'worker', epoch, baseNow - 11_900)!
    const workerBlocks = await workerPrompt(db, dir, attachments, workerTurn, {
      instruction: 'Worker prompt isolation',
      attachmentIds: [],
      desktop: false,
      allowDesktop: false,
      allowWorkbenchTools: false,
      routing: { routingMode: 'auto', pinnedModel: null, pinnedThoughtLevel: null },
      operationKind: 'message',
    }, undefined, false, false, true)
    const workerPromptText = JSON.stringify(workerBlocks)
    expect(workerPromptText).toContain('CoreResidentMarker')
    expect(workerPromptText).not.toContain('Archival public prefix')
    // Static recall instruction mentions archived long-term memory without any dynamic counts/items
    expect(workerPromptText).toContain('可能已归档的长期记忆')
    expect(recallDefinition.description).toContain('归档长期记忆')

    // Forgotten archival lineage NEVER appears in Router or Worker recall_context even at earlier revision!
    for (const checkRev of [revDuringLineage, revBeforeForget, revAfterForget]) {
      const boundary = {
        sessionId: primary,
        watermarkSeq: routerTurn.inputWatermarkSeq,
        maxSettledOrder: routerSnap.maxSettledOrder,
        memoryRevision: checkRev,
      }
      for (const token of ['LineageParentToken', 'LineageChildToken']) {
        const routerRes = readRecall(db, unlocked, boundary, { query: token }, true, 'UTC') as { entries: string[] }
        expect(routerRes.entries).toEqual([])
        const workerRpc = dispatchRecall(db, unlocked, boundary, {
          jsonrpc: '2.0',
          method: 'tools/call',
          id: 1,
          params: { name: 'recall_context', arguments: { query: token } },
        }, undefined, 'UTC') as { content: Array<{ text: string }> }
        expect(JSON.parse(workerRpc.content[0]!.text).entries).toEqual([])
      }
    }

    // Secret-only query CANNOT match Vault secret in archival memory in EITHER Router or Worker
    const activeBoundary = {
      sessionId: primary,
      watermarkSeq: routerTurn.inputWatermarkSeq,
      maxSettledOrder: routerSnap.maxSettledOrder,
      memoryRevision: revAfterForget,
    }
    const routerSecretRes = readRecall(db, unlocked, activeBoundary, { query: vaultSecret }, true, 'UTC') as { entries: string[] }
    expect(routerSecretRes.entries).toEqual([])
    const workerSecretRpc = dispatchRecall(db, unlocked, activeBoundary, {
      jsonrpc: '2.0',
      method: 'tools/call',
      id: 2,
      params: { name: 'recall_context', arguments: { query: vaultSecret } },
    }, undefined, 'UTC') as { content: Array<{ text: string }> }
    expect(JSON.parse(workerSecretRpc.content[0]!.text).entries).toEqual([])

    // Forgotten lineage pointer readback also fails closed
    saveState(db, 'memory_revision', String(revAfterForget))
    const { tool } = createRouterTools(db, routerTurn, {
      maxSettledOrder: routerSnap.maxSettledOrder,
      memoryRevision: revDuringLineage,
      vault: unlocked,
      signal: new AbortController().signal,
      opening: () => '',
      onMutation: () => {},
    })
    expect(await tool({
      name: 'recall_context',
      callId: 'c-forgotten-lineage',
      input: { pointer: { kind: 'memory', category: 'ongoing_fact', factKey: 'lineage_fact' }, cursor: 0 },
    })).toEqual({ error: '来源不在本轮授权范围内或已变更' })
  })
})
