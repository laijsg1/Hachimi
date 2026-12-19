import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import type { TurnV2, WsFrame, WsFrameV2 } from '@hachimi/protocol'
import { taskThreadBootstrapSchema, taskThreadItemsResponseSchema } from '@hachimi/protocol'
import { EventCollapser, effectiveToolName } from '../src/acp/event-collapser.ts'
import { isSilentThreadItemTool, toolSummary } from '../src/acp/progress-summary.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { memoryRevision, readMemory, workerMemoryPrivacyRevision } from '../src/db/memory-items.ts'
import { applyMemoryEdits } from '../src/db/memory-write.ts'
import {
  taskThreadItemsSchema, taskThreadItemsSchemaAvailable, taskThreadItemsVersion,
} from '../src/db/migration-task-thread-items.ts'
import { latestVersion, migrate } from '../src/db/migrations.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { claimTask, completeTask, readTurnInput } from '../src/db/primary-tasks.ts'
import { timelineMessageFrom } from '../src/db/rows.ts'
import { admitTaskThreadCompact, admitTaskThreadMessage, createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import {
  findTaskThreadItem, listTaskThreadItems, maxTaskThreadItemsPerTurn,
  readMessageItemQuote, recordTaskThreadItem,
} from '../src/db/task-thread-items.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createRestHandler } from '../src/http/rest.ts'
import { parseTaskThreadsVersion } from '../src/http/workbench.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { createGateway } from '../src/services/gateway.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { threadItemAdvice } from '../src/services/thread-item-advice.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'
import { createRecordThreadItemWorkbenchTool, recordThreadItemToolName } from '../src/services/workbench-tools.ts'
import { ensureTaskChain } from '../src/db/task-chains.ts'
import { claimWorkerBinding, startWorkerDelivery } from '../src/db/session-bindings.ts'
import { workerDelta, workerPrompt } from '../src/services/worker-prompt.ts'

const fakeAgyEntry = fileURLToPath(new URL('../../../tools/fake-agy/src/main.ts', import.meta.url))
const baseNow = 1_700_200_000_000

function createTempDir(prefix: string) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

function createTestThread(
  db: ReturnType<typeof openDatabase>,
  primaryId: string,
  epoch: string,
  title = '排查部署脚本',
) {
  const created = transaction(db, () => createTaskThreadInTransaction(db, primaryId, {
    localId: randomUUID(),
    text: '排查部署慢的根因',
    title,
  }, { now: baseNow, runEpoch: epoch, maxPromptBytes }, { key: 'client:' + randomUUID() }))
  if (created.result !== 'created') throw new Error(created.result)
  return { threadId: created.taskThread.sessionId, turn: created.turn, message: created.message }
}

function claimRunning(
  db: ReturnType<typeof openDatabase>,
  primaryId: string,
  turn: TurnV2,
  epoch: string,
  now = baseNow + 10,
) {
  const lane = turn.source === 'router' ? 'router' : 'worker'
  const claimed = claimTask(db, primaryId, lane, epoch, now)
  if (!claimed || claimed.id !== turn.id) throw new Error('expected claimed turn ' + turn.id)
  return claimed
}

async function rpcCall(url: string, token: string, body: object) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', ...body }),
  })
  return { status: response.status, json: response.status === 202 ? undefined : await response.json() as Record<string, unknown> }
}

describe('task_thread_items migration v43/v50 -> v51 & DB operations', () => {
  it('upgrades cleanly from v43 and v50 to v51 with graceful pre-v51 fallbacks', () => {
    expect(latestVersion).toBeGreaterThanOrEqual(taskThreadItemsVersion)
    expect(taskThreadItemsVersion).toBe(51)

    using db50 = openDatabase(':memory:', 50)
    expect(db50.prepare('PRAGMA user_version').get()).toEqual({ user_version: 50 })
    expect(taskThreadItemsSchemaAvailable(db50)).toBe(false)
    migrate(db50, taskThreadItemsVersion)
    expect(db50.prepare('PRAGMA user_version').get()).toEqual({ user_version: 51 })
    expect(taskThreadItemsSchemaAvailable(db50)).toBe(true)

    using db = openDatabase(':memory:', 43)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 43 })
    expect(taskThreadItemsSchemaAvailable(db)).toBe(false)
    expect(listTaskThreadItems(db, 'missing')).toEqual({ items: [], syncedSeq: 0, oldestLoadedSeq: 0, totalCount: 0 })
    expect(findTaskThreadItem(db, 'missing', 'item-1')).toBeUndefined()
    expect(readMessageItemQuote(db, 'msg-1')).toBeUndefined()

    migrate(db, taskThreadItemsVersion)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 51 })
    expect(taskThreadItemsSchemaAvailable(db)).toBe(true)

    const tables = db.prepare(`
      SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('task_thread_items', 'message_item_quotes')
    `).all().map((row) => String(row.name)).sort()
    expect(tables).toEqual(['message_item_quotes', 'task_thread_items'])

    // Idempotent DDL re-run + FK check + CHECK constraints on title/detail length
    taskThreadItemsSchema(db)
    expect(db.prepare('PRAGMA foreign_key_check').get()).toBeUndefined()
    const primaryId = initializePrimary(db, baseNow)
    const { threadId, turn } = createTestThread(db, primaryId, randomUUID())
    expect(() => db.prepare(`
      INSERT INTO task_thread_items (id, session_id, turn_id, generation, seq, kind, title, detail, created_at_ms)
      VALUES (?, ?, ?, 1, 1, 'progress', '   ', NULL, ?)
    `).run(randomUUID(), threadId, turn.id, baseNow)).toThrow()
    expect(() => db.prepare(`
      INSERT INTO task_thread_items (id, session_id, turn_id, generation, seq, kind, title, detail, created_at_ms)
      VALUES (?, ?, ?, 1, 2, 'progress', ?, NULL, ?)
    `).run(randomUUID(), threadId, turn.id, 'x'.repeat(201), baseNow)).toThrow()
    expect(() => db.prepare(`
      INSERT INTO task_thread_items (id, session_id, turn_id, generation, seq, kind, title, detail, created_at_ms)
      VALUES (?, ?, ?, 1, 3, 'progress', 'ok', ?, ?)
    `).run(randomUUID(), threadId, turn.id, 'y'.repeat(2001), baseNow)).toThrow()
  })

  it('enforces monotonic seq, consecutive dedupe, soft cap 20, running/compact/forget guards, and paging', () => {
    using db = openDatabase(':memory:')
    const primaryId = initializePrimary(db, baseNow)
    const epoch = randomUUID()

    // Non-thread (primary chat) worker turn is rejected
    const primaryMsg = admitPrimaryMessage(db, primaryId, { localId: randomUUID(), text: '主会话消息' }, {
      now: baseNow - 5, runEpoch: epoch, maxPromptBytes, deterministic: true, desktop: false,
    })
    if (primaryMsg.result !== 'created' || !primaryMsg.worker) throw new Error('expected primary worker turn')
    const primaryRunning = claimRunning(db, primaryId, primaryMsg.worker, epoch, baseNow - 4)
    expect(recordTaskThreadItem(db, primaryRunning, { kind: 'progress', title: '主会话禁写' }, baseNow - 3)).toEqual({
      status: 'rejected',
      reason: 'not_thread',
    })
    completeTask(db, primaryRunning, 'completed', baseNow - 2, null, { text: '主会话完成', attachments: [] })

    const { threadId, turn } = createTestThread(db, primaryId, epoch)

    // Queued (not running) turn is rejected
    expect(recordTaskThreadItem(db, turn, { kind: 'progress', title: '未运行不能写' }, baseNow + 1)).toEqual({
      status: 'rejected',
      reason: 'not_running',
    })

    const running = claimRunning(db, primaryId, turn, epoch, baseNow + 10)
    const first = recordTaskThreadItem(db, running, {
      kind: 'decision',
      title: '  采用独立表存储事项  ',
      detail: '  选了独立追加表避免被 compact 影响；放弃复用 messages。  ',
    }, baseNow + 11)
    expect(first.status).toBe('created')
    if (first.status !== 'created') throw new Error('expected created')
    expect(first.item.seq).toBe(1)
    expect(first.item.title).toBe('采用独立表存储事项')
    expect(first.count).toBe(1)

    // Consecutive exact duplicate returns unchanged without incrementing seq or count
    const dup = recordTaskThreadItem(db, running, {
      kind: 'decision',
      title: '采用独立表存储事项',
      detail: '选了独立追加表避免被 compact 影响；放弃复用 messages。',
    }, baseNow + 12)
    expect(dup).toEqual({
      status: 'unchanged',
      item: first.item,
      count: 1,
      limit: maxTaskThreadItemsPerTurn,
    })

    // Fill up to soft cap (20 items)
    for (let i = 2; i <= maxTaskThreadItemsPerTurn; i++) {
      const res = recordTaskThreadItem(db, running, { kind: 'progress', title: `阶段进展 ${i}` }, baseNow + 10 + i)
      expect(res.status).toBe('created')
      if (res.status === 'created') expect(res.item.seq).toBe(i)
    }

    // Exact consecutive duplicate at cap still returns unchanged
    const dupAtCap = recordTaskThreadItem(db, running, { kind: 'progress', title: `阶段进展 ${maxTaskThreadItemsPerTurn}` }, baseNow + 100)
    expect(dupAtCap.status).toBe('unchanged')

    // 21st distinct item hits soft cap
    const capped = recordTaskThreadItem(db, running, { kind: 'blocker', title: '第 21 条应触发上限' }, baseNow + 101)
    expect(capped).toEqual({ status: 'cap_reached', count: maxTaskThreadItemsPerTurn, limit: maxTaskThreadItemsPerTurn })

    // Paging: beforeSeq / afterSeq / limit / totalCount
    const pageTail = listTaskThreadItems(db, threadId, { limit: 5 })
    expect(pageTail.totalCount).toBe(20)
    expect(pageTail.items.map((item) => item.seq)).toEqual([16, 17, 18, 19, 20])
    expect(pageTail.oldestLoadedSeq).toBe(16)
    expect(pageTail.syncedSeq).toBe(20)

    const pageBefore = listTaskThreadItems(db, threadId, { beforeSeq: 16, limit: 3 })
    expect(pageBefore.items.map((item) => item.seq)).toEqual([13, 14, 15])
    expect(pageBefore.totalCount).toBe(20)

    const pageAfter = listTaskThreadItems(db, threadId, { afterSeq: 17, limit: 10 })
    expect(pageAfter.items.map((item) => item.seq)).toEqual([18, 19, 20])

    // Complete turn, verify compact turn rejects items
    completeTask(db, running, 'completed', baseNow + 200, null, { text: '完成', attachments: [] })
    const compactAdmit = admitTaskThreadCompact(db, primaryId, threadId, { localId: randomUUID() }, { now: baseNow + 210, runEpoch: epoch })
    if (compactAdmit.result !== 'created') throw new Error('expected compact turn')
    const compactRunning = claimRunning(db, primaryId, compactAdmit.turn, epoch, baseNow + 220)
    expect(recordTaskThreadItem(db, compactRunning, { kind: 'progress', title: 'compact 中禁写' }, baseNow + 221)).toEqual({
      status: 'rejected',
      reason: 'compact_turn',
    })
    completeTask(db, compactRunning, 'completed', baseNow + 230, null, { text: '已压缩', attachments: [] })

    // Memory forget fence rejects writes in externally forgotten turn
    transaction(db, () => applyMemoryEdits(db, [{
      op: 'add', bucket: 'user', category: 'preference', factKey: 'test_pref', content: '偏好简短回复',
    }], { snapshotRevision: memoryRevision(db), author: { kind: 'user_ui' }, now: baseNow + 240, redact: (s) => s }))
    const memItem = readMemory(db).items.find((item) => item.factKey === 'test_pref')!
    const nextMsg = admitTaskThreadMessage(db, threadId, { localId: randomUUID(), text: '继续分析' }, {
      now: baseNow + 250, runEpoch: epoch, maxPromptBytes,
    })
    if (nextMsg.result !== 'created' || !nextMsg.turn) throw new Error('expected next turn')
    const nextRunning = claimRunning(db, primaryId, nextMsg.turn, epoch, baseNow + 255)
    const privacyBefore = workerMemoryPrivacyRevision(db)
    ensureTaskChain(db, nextRunning)
    const claimed = claimWorkerBinding(db, nextRunning, 1, {
      account: 'acc', credential: 'cred', backend: 'local', cwd: '/w', project: 'p', reportScope: 'r', profile: 'default', mcp: '{}', digest: 'd',
    }, { accept: () => undefined, inputDigest: 'in' })
    if (!claimed) throw new Error('expected claimed binding')
    startWorkerDelivery(db, claimed.lease, { sessionId: 'acp-sess-1', providerVersion: null, model: null, thought: null })
    db.prepare("UPDATE session_deliveries SET target_json = json_set(target_json, '$.privacy', ?) WHERE id = ?")
      .run(privacyBefore, claimed.lease.deliveryId)
    forgetMemoryItem(db, memItem.id, baseNow + 260)
    expect(recordTaskThreadItem(db, nextRunning, { kind: 'progress', title: '遗忘后应拒写' }, baseNow + 265)).toEqual({
      status: 'rejected',
      reason: 'forgotten',
    })
  })

  it('persists structured quotedItemId cleanly without polluting messages.text or memory distillation', () => {
    using db = openDatabase(':memory:')
    const primaryId = initializePrimary(db, baseNow)
    const epoch = randomUUID()
    const { threadId, turn } = createTestThread(db, primaryId, epoch)
    const running = claimRunning(db, primaryId, turn, epoch, baseNow + 10)
    const recorded = recordTaskThreadItem(db, running, {
      kind: 'decision',
      title: '暂时跳过缓存层重构',
      detail: '选择先修复超时问题，放弃同步改缓存。',
    }, baseNow + 15)
    if (recorded.status !== 'created') throw new Error('expected item')
    completeTask(db, running, 'completed', baseNow + 20, null, { text: '首轮完成', attachments: [] })

    // Invalid quotedItemId is rejected
    const missingQuote = admitTaskThreadMessage(db, threadId, {
      localId: randomUUID(), text: '纠偏', quotedItemId: randomUUID(),
    }, { now: baseNow + 25, runEpoch: epoch, maxPromptBytes })
    expect(missingQuote).toEqual({ result: 'invalid_quoted_item' })

    // Valid quotedItemId persists in message_item_quotes and keeps messages.text pure
    const localId = randomUUID()
    const steer = admitTaskThreadMessage(db, threadId, {
      localId,
      text: '方向偏了，请连同缓存一起改。',
      quotedItemId: recorded.item.id,
    }, { now: baseNow + 30, runEpoch: epoch, maxPromptBytes })
    expect(steer.result).toBe('created')
    if (steer.result !== 'created') throw new Error('expected created')
    expect(steer.message.text).toBe('方向偏了，请连同缓存一起改。')
    expect(steer.message.quotedItem).toEqual({
      id: recorded.item.id,
      seq: 1,
      kind: 'decision',
      title: '暂时跳过缓存层重构',
    })

    // Replaying same localId with different quotedItemId conflicts; same payload replays cleanly
    const replay = admitTaskThreadMessage(db, threadId, {
      localId,
      text: '方向偏了，请连同缓存一起改。',
      quotedItemId: recorded.item.id,
    }, { now: baseNow + 31, runEpoch: epoch, maxPromptBytes })
    expect(replay.result).toBe('existing')

    const conflict = admitTaskThreadMessage(db, threadId, {
      localId,
      text: '方向偏了，请连同缓存一起改。',
    }, { now: baseNow + 32, runEpoch: epoch, maxPromptBytes })
    expect(conflict).toEqual({ result: 'conflict' })

    // Raw DB messages.text has ONLY human text (isolated from AI-generated item text)
    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(steer.message.id)!
    expect(row.text).toBe('方向偏了，请连同缓存一起改。')
    expect(String(row.text)).not.toContain('暂时跳过缓存层重构')
    expect(timelineMessageFrom(db, row).quotedItem?.id).toBe(recorded.item.id)

    // Frozen worker context includes full detail for quoted item
    const context = readTaskContext(db, steer.turn)
    expect(context.quotedItem).toEqual({
      id: recorded.item.id,
      seq: 1,
      kind: 'decision',
      title: '暂时跳过缓存层重构',
      detail: '选择先修复超时问题，放弃同步改缓存。',
    })

    // Interrupt append while running also carries quotedItem
    const running2 = claimRunning(db, primaryId, steer.turn, epoch, baseNow + 40)
    const interruptMsg = admitTaskThreadMessage(db, threadId, {
      localId: randomUUID(),
      text: '补充：也要补上回归测试',
      quotedItemId: recorded.item.id,
      interrupt: true,
    }, { now: baseNow + 45, runEpoch: epoch, maxPromptBytes })
    expect(interruptMsg.result).toBe('created')
    if (interruptMsg.result !== 'created') throw new Error('expected interrupt created')
    expect(interruptMsg.message.quotedItem?.id).toBe(recorded.item.id)
    expect(running2.id).toBe(steer.turn.id)
  })
})

describe('Orca-aligned tool encapsulation, advice, prompt guidance & ACP silence', () => {
  it('provides concise non-blocking advice modeled after Orca without rejecting valid writes', () => {
    expect(threadItemAdvice({ kind: 'decision', title: '选用 SQLite', detail: null })).toContain('选了什么')
    expect(threadItemAdvice({ kind: 'decision', title: '选用 SQLite', detail: '短' })).toContain('选了什么')
    expect(threadItemAdvice({ kind: 'blocker', title: '缺少测试密钥', detail: null })).toContain('阻塞原因')
    expect(threadItemAdvice({ kind: 'progress', title: '9016fcebe16b3f7', detail: null })).toContain('直白人话')
    expect(threadItemAdvice({
      kind: 'decision',
      title: '采用独立 task_thread_items 表',
      detail: '选了独立追加表避免被 compact 压缩影响，放弃复用 messages 表。',
    })).toBeUndefined()
  })

  it('mounts record_thread_item ONLY for task-thread workers with access=internal (zero externalCall)', async () => {
    const dir = createTempDir('hachimi-item-broker-')
    try {
      using db = openDatabase(':memory:')
      const primaryId = initializePrimary(db, baseNow)
      const epoch = randomUUID()
      const events = createGatewayEvents()
      const vault = createVaultStore(dir, join(dir, 'vault.keys'))
      const permissions = createPermissionCoordinator(db, epoch, events, { check: () => Promise.resolve(true) } as never, new AbortController().signal, 60_000, () => {})
      const broker = await createMcpBroker({ db, runEpoch: epoch, events, permissions, vault })
      try {
        broker.setWorkbenchTools(new Map())
        const { turn: threadTurn } = createTestThread(db, primaryId, epoch)
        const primaryAdmit = admitPrimaryMessage(db, primaryId, { localId: randomUUID(), text: '主会话' }, {
          now: baseNow + 5, runEpoch: epoch, maxPromptBytes, deterministic: true, desktop: false,
        })
        if (primaryAdmit.result !== 'created' || !primaryAdmit.turn) throw new Error('expected primary turn')

        // Visible ONLY to task-thread worker, NOT to primary chat worker or routine/router
        expect(broker.workbenchDefinitions(threadTurn).map((d) => d.name)).toContain(recordThreadItemToolName)
        expect(broker.workbenchDefinitions(primaryAdmit.turn).map((d) => d.name)).not.toContain(recordThreadItemToolName)
        expect(broker.workbenchDefinitions({ ...threadTurn, source: 'routine' }).map((d) => d.name)).not.toContain(recordThreadItemToolName)
        expect(broker.workbenchDefinitions({ ...threadTurn, source: 'router' }).map((d) => d.name)).not.toContain(recordThreadItemToolName)

        // Calling record_thread_item does NOT set externalCall (access = 'internal')
        const running = claimRunning(db, primaryId, threadTurn, epoch, baseNow + 10)
        let externalCalls = 0
        const progress = createTurnProgress(
          { id: running.id, sessionId: running.sessionId, userMessageId: running.userMessageId, runEpoch: epoch, startedAtMs: baseNow, endedAtMs: null, reason: null, executionStatus: 'running' },
          events, 2,
        )
        const mounted = broker.mountWorkbench(running, progress, new AbortController().signal, 0, () => { externalCalls++ }, undefined, undefined, (input) => {
          const rec = recordTaskThreadItem(db, running, input, baseNow + 15)
          if (rec.status !== 'created') return { ok: false, error: 'unexpected' }
          return { ok: true, item: { id: rec.item.id, seq: rec.item.seq, kind: rec.item.kind, title: rec.item.title }, count: rec.count, limit: rec.limit }
        })
        expect(mounted).toBeDefined()
        const token = mounted!.server.headers[0]!.value.replace(/^Bearer /u, '')
        await rpcCall(mounted!.server.url, token, { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } })
        await rpcCall(mounted!.server.url, token, { method: 'notifications/initialized' })
        const listRes = await rpcCall(mounted!.server.url, token, { id: 2, method: 'tools/list' })
        expect((listRes.json?.result as { tools: { name: string }[] }).tools.map((t) => t.name)).toContain(recordThreadItemToolName)

        const callRes = await rpcCall(mounted!.server.url, token, {
          id: 3,
          method: 'tools/call',
          params: { name: recordThreadItemToolName, arguments: { kind: 'progress', title: '完成协议设计' } },
        })
        expect(callRes.status).toBe(200)
        expect(externalCalls).toBe(0)
        const payload = JSON.parse((callRes.json?.result as { content: { text: string }[] }).content[0]!.text) as { ok: boolean; item: { seq: number } }
        expect(payload.ok).toBe(true)
        expect(payload.item.seq).toBe(1)

        // Direct workbench tool unit check
        expect(createRecordThreadItemWorkbenchTool().access).toBe('internal')
        await mounted!.revoke()

        // DB v43 does NOT advertise record_thread_item to task-thread workers
        using db43 = openDatabase(':memory:', 43)
        const p43 = initializePrimary(db43, baseNow)
        const { turn: turn43 } = createTestThread(db43, p43, epoch)
        const broker43 = await createMcpBroker({ db: db43, runEpoch: epoch, events, permissions, vault })
        try {
          broker43.setWorkbenchTools(new Map())
          expect(broker43.workbenchDefinitions(turn43).map((d) => d.name)).not.toContain(recordThreadItemToolName)
        } finally {
          await broker43.close()
        }
      } finally {
        await broker.close()
        permissions.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('recognizes both eager and lazy call_mcp_tool record_thread_item as silent in ACP progress summary', () => {
    expect(isSilentThreadItemTool('mcp_hachimi_workbench_record_thread_item')).toBe(true)
    expect(isSilentThreadItemTool('mcp_hachimi_workbench_a1b2c3d4_record_thread_item')).toBe(true)
    expect(isSilentThreadItemTool('record_thread_item')).toBe(true)
    expect(isSilentThreadItemTool('hachimi_workbench:record_thread_item')).toBe(true)
    expect(isSilentThreadItemTool('call_mcp_tool', 'hachimi_workbench.record_thread_item')).toBe(true)
    expect(isSilentThreadItemTool('call_mcp_tool', 'hachimi_workbench:record_thread_item')).toBe(true)
    expect(isSilentThreadItemTool(undefined, 'hachimi_workbench:record_thread_item')).toBe(true)
    expect(isSilentThreadItemTool('mcp_hachimi_workbench_show_card')).toBe(false)
    // Explicit unrelated tool names must NEVER be silenced by display title tokens
    expect(isSilentThreadItemTool('run_command', 'record_thread_item --help')).toBe(false)
    expect(isSilentThreadItemTool('mcp_hachimi_workbench_show_card', 'record_thread_item')).toBe(false)

    // Guard: mounting record_thread_item without an explicit handler rejects with 503 instead of fabricating ok:true
    const unconfiguredTool = createRecordThreadItemWorkbenchTool()
    expect(() => unconfiguredTool.prepare({ kind: 'progress', title: 'missing handler' }).run(new AbortController().signal)).toThrow(/不可用/)
    // Actionable validation feedback on malformed inputs (length / unknown keys)
    expect(() => unconfiguredTool.prepare({ kind: 'progress', title: 'ok', detail: 'x'.repeat(2001) })).toThrow(/2000 字/)
    expect(() => unconfiguredTool.prepare({ kind: 'progress', title: 'ok', extraField: 1 })).toThrow(/未定义字段/)

    const collapser = new EventCollapser()
    collapser.consumeUpdate({
      sessionId: 's1',
      type: 'tool_call',
      toolCallId: 'tc-lazy',
      name: 'call_mcp_tool',
      kind: 'other',
      status: 'in_progress',
      mcpServer: 'hachimi_workbench',
      mcpTool: 'record_thread_item',
    })
    const entry = collapser.toolIdentity('s1', 'tc-lazy')
    expect(effectiveToolName(entry)).toBe('mcp_hachimi_workbench_record_thread_item')
    expect(isSilentThreadItemTool(effectiveToolName(entry), entry?.title)).toBe(true)
    expect(toolSummary('other', effectiveToolName(entry), entry?.title)).toBeUndefined()
  })

  it('injects Orca-style items prompt guidance only for task threads and encloses quoted items safely', async () => {
    const dir = createTempDir('hachimi-item-prompt-')
    try {
      using db = openDatabase(':memory:')
      const primaryId = initializePrimary(db, baseNow)
      const epoch = randomUUID()
      const attachments = createAttachmentStore(db, dir)
      const { threadId, turn } = createTestThread(db, primaryId, epoch)
      const running = claimRunning(db, primaryId, turn, epoch, baseNow + 10)
      const recorded = recordTaskThreadItem(db, running, {
        kind: 'decision',
        title: '采用双 Tab 展示事项',
        detail: '选了子会话内双 Tab，放弃主会话锚点卡。',
      }, baseNow + 15)
      if (recorded.status !== 'created') throw new Error('expected item')
      completeTask(db, running, 'completed', baseNow + 20, null, { text: '首轮完成', attachments: [] })

      const followUp = admitTaskThreadMessage(db, threadId, {
        localId: randomUUID(),
        text: '请保留全部筛选',
        quotedItemId: recorded.item.id,
      }, { now: baseNow + 30, runEpoch: epoch, maxPromptBytes })
      if (followUp.result !== 'created') throw new Error('expected followUp')

      const input = readTurnInput(db, followUp.turn.id)
      const context = readTaskContext(db, followUp.turn)
      const coldBlocks = await workerPrompt(
        db, dir, attachments, followUp.turn, input, undefined,
        true, false, false, undefined, context, undefined, undefined, [], undefined, false, false, false, undefined, true,
      )
      const byName = (blocks: typeof coldBlocks, name: string) =>
        blocks.find((b) => b.type === 'text' && b._meta?.['hachimi/context'] === name)

      const itemGuide = byName(coldBlocks, 'subsession-thread-items')
      const itemGuideText = itemGuide && itemGuide.type === 'text' ? itemGuide.text : ''
      expect(itemGuideText).toContain('record_thread_item')
      expect(itemGuideText).toContain('选了什么、为什么、放弃了哪个备选')
      expect(itemGuideText).toContain('裸 #序号')
      expect(itemGuideText).toContain('advice')

      const subagentGuide = byName(coldBlocks, 'subsession-subagent')
      expect(subagentGuide && subagentGuide.type === 'text' ? subagentGuide.text : '').toContain('record_thread_item')

      const quoted = byName(coldBlocks, 'quoted-thread-item')
      expect(quoted && quoted.type === 'text' ? quoted.text : '').toContain('data_only="true"')
      expect(quoted && quoted.type === 'text' ? quoted.text : '').toContain('采用双 Tab 展示事项')

      const deltaPostCompact = await workerDelta(
        db, attachments, followUp.turn, context, input, dir, 'scope-1', 2, false, false, true, undefined, undefined, true,
      )
      expect(byName(deltaPostCompact, 'subsession-thread-items-reminder')).toBeDefined()
      expect(byName(deltaPostCompact, 'quoted-thread-item')).toBeDefined()

      // Primary chat prompt NEVER gets subsession-thread-items guidance
      const primaryAdmit = admitPrimaryMessage(db, primaryId, { localId: randomUUID(), text: '你好' }, {
        now: baseNow + 40, runEpoch: epoch, maxPromptBytes, deterministic: true, desktop: false,
      })
      if (primaryAdmit.result !== 'created' || !primaryAdmit.turn) throw new Error('expected primary')
      const primaryBlocks = await workerPrompt(
        db, dir, attachments, primaryAdmit.turn, readTurnInput(db, primaryAdmit.turn.id), undefined,
        true, false, false, undefined, readTaskContext(db, primaryAdmit.turn), undefined, undefined, [], undefined, false, false, false, undefined, false,
      )
      expect(byName(primaryBlocks, 'subsession-thread-items')).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Level 8 HTTP + WS integration with fake-agy', () => {
  it('streams task_thread.item_created to Level 8 only, redacts secrets, isolates steps, and preserves items across /compact', async () => {
    const dir = createTempDir('hachimi-level8-e2e-')
    const workspace = join(dir, 'workspace')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(join(dir, 'router-empty'), { recursive: true })
    chmodSync(join(dir, 'router-empty'), 0o555)
    const keysPath = join(dir, 'vault.keys')
    const secretValue = 'vault-test-canary-secret-998877'
    writeFileSync(keysPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o640 })
    const vaultPreload = createVaultStore(dir, keysPath)
    vaultPreload.write(
      { recordId: 'item_secret', kind: 'mcp', bindingHash: createHash('sha256').update('item_secret').digest('hex') },
      Buffer.from(secretValue, 'utf8'),
      baseNow,
    )

    const textStep = (text: string) => ({
      type: 'update',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    })
    const scenarioPath = join(dir, 'scenario.json')
    writeFileSync(scenarioPath, JSON.stringify({
      steps: [textStep('默认回复')],
      variants: [
        {
          contains: '开始记录关键节点',
          steps: [
            textStep('先检查架构。'),
            {
              type: 'record_thread_item',
              lazy: true,
              item: {
                kind: 'progress',
                title: '定位到慢查询瓶颈',
                detail: `已确认不是凭据 ${secretValue} 导致的问题。`,
              },
              expectAdvice: false,
            },
            {
              type: 'record_thread_item',
              item: {
                kind: 'decision',
                title: '改用独立索引表',
                detail: '选了独立索引表提升读取速度，放弃全表扫描。',
              },
              expectAdvice: false,
            },
            {
              type: 'record_thread_item',
              item: {
                kind: 'decision',
                title: '改用独立索引表',
                detail: '选了独立索引表提升读取速度，放弃全表扫描。',
              },
              expectUnchanged: true,
            },
            textStep('已完成初步梳理。'),
          ],
        },
        {
          contains: '按新方案调整',
          steps: [
            {
              type: 'assert_blocks',
              image: 0,
              embeddedText: 0,
              wireIncludes: ['改用独立索引表', '按新方案调整'],
            },
            textStep('收到纠偏，已调整。'),
          ],
        },
      ],
    }))

    const token = 'test-level8-token'
    const fakeExecutable = join(dir, 'fake-agy-bin')
    writeFileSync(
      fakeExecutable,
      '#!/' + process.execPath.replace(/^\/+/u, '') + '\nimport(' + JSON.stringify(pathToFileURL(fakeAgyEntry).href) + ')\n',
      { mode: 0o700 },
    )
    const gateway = await createGateway({
      path: join(dir, 'hachimi.sqlite'),
      dataDir: dir,
      vaultKeysPath: keysPath,
      token,
      isolated: true,
      launch: {
        cwd: workspace,
        executable: fakeExecutable,
        args: ['acp'],
        fakeAgy: { scenarioPath, dumpPath: join(dir, 'fake-agy.json'), gateDir: dir },
      },
    })
    const server = createServer(createRestHandler(gateway))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${port}`
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }

    const level8Frames: (WsFrame | WsFrameV2)[] = []
    const level7Frames: (WsFrame | WsFrameV2)[] = []
    const sub8 = gateway.subscribe((frame) => level8Frames.push(frame), 'active', () => true, 2, 8)
    const sub7 = gateway.subscribe((frame) => level7Frames.push(frame), 'active', () => true, 2, 7)

    try {
      expect(parseTaskThreadsVersion(new URLSearchParams('taskThreadsV8=1'))).toBe(8)
      expect(parseTaskThreadsVersion(new URLSearchParams('taskThreads=8'))).toBe(8)

      // Create thread and trigger eager + lazy record_thread_item
      const createdRes = await fetch(`${baseUrl}/api/task-threads?taskThreadsV8=1`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ localId: randomUUID(), text: '开始记录关键节点', title: '事项测试' }),
      })
      expect(createdRes.status).toBe(200)
      const created = await createdRes.json() as { taskThread: { sessionId: string } }
      const threadId = created.taskThread.sessionId

      // Wait until turn completes
      await vi.waitFor(async () => {
        const res = await fetch(`${baseUrl}/api/task-threads/${threadId}/bootstrap?taskThreadsV8=1`, { headers })
        const boot = taskThreadBootstrapSchema.parse(await res.json())
        expect(boot.activeTasks).toHaveLength(0)
        expect(boot.tailMessages.some((m) => m.role === 'assistant' && m.text.includes('已完成初步梳理'))).toBe(true)
      }, { timeout: 10_000 })

      // Verify single-txn bootstrap at Level 8 includes threadItems and redacts vault secret
      const boot8 = taskThreadBootstrapSchema.parse(
        await (await fetch(`${baseUrl}/api/task-threads/${threadId}/bootstrap?taskThreadsV8=1`, { headers })).json(),
      )
      expect(boot8.taskThreadsLevel).toBe(8)
      expect(boot8.threadItems?.totalCount).toBe(2)
      expect(boot8.threadItems?.items.map((item) => item.title)).toEqual(['定位到慢查询瓶颈', '改用独立索引表'])
      expect(boot8.threadItems?.items[0]!.detail).not.toContain(secretValue)
      expect(boot8.threadItems?.items[0]!.detail).toContain('[已隐藏]')

      // Verify lazy + eager record_thread_item did NOT fragment assistant reply into multiple chat steps
      const assistantMsg = boot8.tailMessages.find((m) => m.role === 'assistant' && m.text.includes('已完成初步梳理'))
      expect(assistantMsg?.steps).toBeUndefined()
      expect(assistantMsg?.text).toContain('先检查架构。')
      expect(boot8.pendingReceipts).toHaveLength(0)

      // Verify WS Level 8 received task_thread.item_created, while Level 7 did NOT
      const created8 = level8Frames.filter((f) => f.version === 2 && f.type === 'task_thread.item_created')
      const created7 = level7Frames.filter((f) => f.version === 2 && f.type === 'task_thread.item_created')
      expect(created8).toHaveLength(2)
      expect(created7).toHaveLength(0)

      // Verify Level 7 bootstrap omits threadItems
      const boot7 = taskThreadBootstrapSchema.parse(
        await (await fetch(`${baseUrl}/api/task-threads/${threadId}/bootstrap?taskThreadsV7=1`, { headers })).json(),
      )
      expect(boot7.taskThreadsLevel).toBe(7)
      expect(boot7.threadItems).toBeUndefined()

      // Verify GET /api/task-threads/:id/items paging
      const itemsAfter = taskThreadItemsResponseSchema.parse(
        await (await fetch(`${baseUrl}/api/task-threads/${threadId}/items?after_seq=1&limit=10`, { headers })).json(),
      )
      expect(itemsAfter.items.map((i) => i.seq)).toEqual([2])
      expect(itemsAfter.totalCount).toBe(2)

      // Verify POST /api/task-threads/:id/messages with quotedItemId
      const decisionId = boot8.threadItems!.items[1]!.id
      const badCombo = await fetch(`${baseUrl}/api/task-threads/${threadId}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          localId: randomUUID(), text: '冲突', replyToMessageId: assistantMsg!.id, quotedItemId: decisionId,
        }),
      })
      expect(badCombo.status).toBe(400)

      const steerRes = await fetch(`${baseUrl}/api/task-threads/${threadId}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ localId: randomUUID(), text: '按新方案调整', quotedItemId: decisionId }),
      })
      expect(steerRes.status).toBe(200)
      const steerBody = await steerRes.json() as { message: { id: string; quotedItem?: { id: string } } }
      expect(steerBody.message.quotedItem?.id).toBe(decisionId)

      await vi.waitFor(async () => {
        const res = await fetch(`${baseUrl}/api/task-threads/${threadId}/bootstrap?taskThreadsV8=1`, { headers })
        const boot = taskThreadBootstrapSchema.parse(await res.json())
        expect(boot.activeTasks).toHaveLength(0)
        expect(boot.tailMessages.some((m) => m.role === 'assistant' && m.text.includes('收到纠偏'))).toBe(true)
      }, { timeout: 10_000 })

      // Verify Level 7 WS & HTTP strip quotedItem while Level 8 preserves it
      const msg8 = level8Frames.find((f) => f.version === 2 && f.type === 'message.created' && f.message.id === steerBody.message.id)
      const msg7 = level7Frames.find((f) => f.version === 2 && f.type === 'message.created' && f.message.id === steerBody.message.id)
      expect(msg8?.version === 2 && msg8.type === 'message.created' && msg8.message.quotedItem?.id).toBe(decisionId)
      expect(msg7?.version === 2 && msg7.type === 'message.created' && msg7.message.quotedItem).toBeUndefined()

      const boot7After = taskThreadBootstrapSchema.parse(
        await (await fetch(`${baseUrl}/api/task-threads/${threadId}/bootstrap?taskThreadsV7=1`, { headers })).json(),
      )
      expect(boot7After.tailMessages.find((m) => m.id === steerBody.message.id)?.quotedItem).toBeUndefined()

      // Verify /compact preserves task_thread_items intact
      const compactRes = await fetch(`${baseUrl}/api/task-threads/${threadId}/compact`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ localId: randomUUID() }),
      })
      expect(compactRes.status).toBe(200)
      await vi.waitFor(async () => {
        const res = await fetch(`${baseUrl}/api/task-threads/${threadId}/bootstrap?taskThreadsV8=1`, { headers })
        const boot = taskThreadBootstrapSchema.parse(await res.json())
        expect(boot.activeTasks).toHaveLength(0)
      }, { timeout: 10_000 })

      const itemsAfterCompact = taskThreadItemsResponseSchema.parse(
        await (await fetch(`${baseUrl}/api/task-threads/${threadId}/items`, { headers })).json(),
      )
      expect(itemsAfterCompact.totalCount).toBe(2)
      expect(itemsAfterCompact.items.map((item) => item.seq)).toEqual([1, 2])
    } finally {
      sub8.close()
      sub7.close()
      server.close()
      await gateway.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 20_000)
})
