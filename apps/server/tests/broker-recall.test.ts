import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectTurnV1 } from '@hachimi/protocol'
import { describe, expect, it } from 'vitest'
import { maxSettledOrder, settleContextEntry } from '../src/db/context-archive.ts'
import { recallContext, recallSource } from '../src/db/context-recall.ts'
import { limitBytes } from '../src/db/context-text.ts'
import { importConversationHistoryInDb } from '../src/db/conversation-import.ts'
import { openDatabase } from '../src/db/database.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { memoryRevision, recordHumanMemoryMessage } from '../src/db/memory-items.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readFrozenContext, readTaskContext } from '../src/db/primary-read.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { maxPromptBytes } from '../src/services/attachments.ts'
import { dispatchRecall, readRecall } from '../src/services/broker-recall.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { routerDigest } from '../src/services/router-projection.ts'
import type { RouterPointer } from '../src/services/router-readback.ts'
import { createRouterTools } from '../src/services/router-tools.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'
import { admitWorkerFixture } from './support/worker-admission.ts'

async function withTempDir(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'hch-broker-recall-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function createReadyVault(dir: string) {
  const keysPath = join(dir, 'vault.keys.json')
  await writeFile(keysPath, JSON.stringify({
    currentKeyId: 'k1',
    keys: { k1: Buffer.alloc(32, 5).toString('base64') },
  }), { mode: 0o600 })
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

function wireBytesForPayload(payload: object): number {
  return Buffer.byteLength(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(payload) }] }))
}

type RecallPointer = Extract<RouterPointer, { kind: 'exchange' | 'worker' }>

describe('R1-3 recall_context temporal grounding, pointer compatibility & 6 KiB wire budget', () => {
  it('returns occurred_at_ms from messages/worker_handoffs, formats occurredAt in Router & Worker recall, and preserves exact pointer digest & pagination offsets', async () => {
    await withTempDir(async (dir) => {
      using db = openDatabase(':memory:')
      const vault = await createReadyVault(dir)
      const epoch = randomUUID()
      const initMs = Date.UTC(2023, 0, 1, 0, 0, 0)
      const sessionId = initializePrimary(db, initMs)

      // 1. Seed a direct exchange created on 2023-02-14 (settled next day 2023-02-15 to prove m.created_at_ms is used!)
      const exchangeMsgMs = Date.UTC(2023, 1, 14, 10, 0, 0)
      const exchangeSettledMs = Date.UTC(2023, 1, 15, 18, 0, 0)
      const longExchangeReply = 'ExchangeOrbitAlpha ' + '多语言回复正文 details <tag>&"quote" '.repeat(90)
      const admittedExchange = admitPrimaryMessage(db, sessionId, {
        localId: 'ex-1',
        text: 'Tell me about ExchangeOrbitAlpha project details',
      }, { now: exchangeMsgMs, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes })
      if (admittedExchange.result !== 'created') throw new Error('expected exchange created')
      const routerTurn = claimTask(db, sessionId, 'router', epoch, exchangeMsgMs + 2000)!
      expect(completeTask(db, routerTurn, 'completed', exchangeSettledMs, null, {
        text: longExchangeReply,
        attachments: [],
      })).toBeDefined()

      // 2. Seed a worker turn whose originating message was 2023-04-01 and whose handoff was created on 2023-04-03
      const workerOriginMs = Date.UTC(2023, 3, 1, 9, 0, 0)
      const workerHandoffMs = Date.UTC(2023, 3, 3, 14, 30, 0)
      const longWorkerReport = 'WorkerCometBeta ' + '详细分析报告 segment & <xml> "val" '.repeat(85)
      const admittedWorker = admitWorkerFixture(db, sessionId, {
        localId: 'wk-1',
        text: 'Investigate WorkerCometBeta anomaly',
      }, { now: workerOriginMs, runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes })
      if (admittedWorker.result !== 'created') throw new Error('expected worker created')
      const workerTurn = claimTask(db, sessionId, 'worker', epoch, workerOriginMs + 1000)!
      expect(completeTask(db, workerTurn, 'completed', workerHandoffMs, null, {
        text: longWorkerReport,
        attachments: [],
      })).toBeDefined()

      // 3. Create observer turn at 2023-04-04 so both exchange & worker are within recall boundary
      const observerMs = Date.UTC(2023, 3, 4, 12, 0, 0)
      const admittedObs = admitPrimaryMessage(db, sessionId, {
        localId: 'obs-1',
        text: 'Check earlier history',
      }, { now: observerMs, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes })
      if (admittedObs.result !== 'created') throw new Error('expected observer created')
      const obsTurn = claimTask(db, sessionId, 'router', epoch, observerMs + 2000)!
      const snapshot = readTaskContext(db, obsTurn)
      const boundary = {
        sessionId,
        watermarkSeq: obsTurn.inputWatermarkSeq,
        maxSettledOrder: snapshot.maxSettledOrder,
      }

      // Verify raw SQL layer (`recallContext` and `recallSource`) returns exact `occurred_at_ms`
      const exRows = recallContext(db, boundary, { query: 'ExchangeOrbitAlpha' })
      expect(exRows).toHaveLength(1)
      expect(exRows[0]?.occurred_at_ms).toBe(exchangeMsgMs)
      const exSource = recallSource(db, boundary, 'exchange', admittedExchange.message.id)
      expect(exSource?.occurred_at_ms).toBe(exchangeMsgMs)

      const wkRows = recallContext(db, boundary, { workerTurnId: workerTurn.id })
      expect(wkRows).toHaveLength(1)
      expect(wkRows[0]?.occurred_at_ms).toBe(workerHandoffMs)
      const wkSource = recallSource(db, boundary, 'worker', workerTurn.id)
      expect(wkSource?.occurred_at_ms).toBe(workerHandoffMs)

      // Compute legacy serialized bodies & digests WITHOUT any date field (must stay 100% identical!)
      const legacyExBody = JSON.stringify({
        title: exSource!.title,
        body: exSource!.body,
        attachments: exSource!.attachments,
        reports: JSON.parse(String(exSource!.reports)),
        extract: exSource!.extract,
      })
      const legacyExDigest = routerDigest(legacyExBody)

      const legacyWkBody = JSON.stringify({
        title: wkSource!.title,
        body: wkSource!.body,
        attachments: wkSource!.attachments,
        reports: JSON.parse(String(wkSource!.reports)),
        extract: wkSource!.extract,
      })
      const legacyWkDigest = routerDigest(legacyWkBody)

      // Router `readRecall` query for exchange
      const routerEx = readRecall(db, vault, boundary, { query: 'ExchangeOrbitAlpha' }, true, 'UTC') as {
        dataOnly: true
        available: true
        entries: string[]
        pointers: Array<{ truncated: true; pointer: RecallPointer }>
      }
      expect(routerEx.entries).toHaveLength(1)
      const exEntryText = unescapeEnvelopeBody(routerEx.entries[0]!)
      expect(exEntryText.split('\n')[0]).toBe('occurredAt: 2023-02-14')
      expect(exEntryText).not.toContain('occurred_at_ms')
      expect(routerEx.pointers).toHaveLength(1)
      const exPointer = routerEx.pointers[0]!.pointer
      expect(exPointer.version).toBe(legacyExDigest)

      // Paginate ALL pages of exchange pointer and verify exact legacy offsets, body bytes, and sibling `occurredAt`
      let cursor: number | null = 0
      let reconstructedEx = ''
      let exPageCount = 0
      while (cursor !== null) {
        const expectedChunk = limitBytes(Buffer.from(legacyExBody).subarray(cursor).toString('utf8'), 1024)
        const expectedNext = cursor + Buffer.byteLength(expectedChunk)
        const page = readRecall(db, vault, boundary, { pointer: exPointer, cursor }, true, 'UTC') as {
          dataOnly: true
          pointer: RouterPointer
          cursor: number
          nextCursor: number | null
          text: string
          occurredAt?: string
        }
        expect(page.occurredAt).toBe('2023-02-14')
        expect(page.cursor).toBe(cursor)
        expect(page.nextCursor).toBe(expectedNext < Buffer.byteLength(legacyExBody) ? expectedNext : null)
        const decoded = unescapeEnvelopeBody(page.text)
        expect(decoded).toBe(expectedChunk)
        reconstructedEx += decoded
        cursor = page.nextCursor
        exPageCount += 1
      }
      expect(exPageCount).toBeGreaterThanOrEqual(2)
      expect(reconstructedEx).toBe(legacyExBody)

      // Invalid cursor still returns error without attaching `occurredAt`
      const invalidCursorPage = readRecall(db, vault, boundary, {
        pointer: exPointer,
        cursor: Buffer.byteLength(legacyExBody) + 10,
      }, true, 'UTC') as { error?: string; occurredAt?: string }
      expect(invalidCursorPage.error).toBe('无效的读取位置')
      expect(invalidCursorPage.occurredAt).toBeUndefined()

      // Router `readRecall` query + pointer pagination for worker handoff
      const routerWk = readRecall(db, vault, boundary, { workerTurnId: workerTurn.id }, true, 'UTC') as {
        entries: string[]
        pointers: Array<{ truncated: true; pointer: RecallPointer }>
      }
      expect(routerWk.entries).toHaveLength(1)
      const wkEntryText = unescapeEnvelopeBody(routerWk.entries[0]!)
      expect(wkEntryText.split('\n')[0]).toBe('occurredAt: 2023-04-03')
      expect(wkEntryText).not.toContain('occurred_at_ms')
      expect(routerWk.pointers[0]!.pointer.version).toBe(legacyWkDigest)

      const wkPage = readRecall(db, vault, boundary, { pointer: routerWk.pointers[0]!.pointer, cursor: 0 }, true, 'UTC') as {
        occurredAt?: string
        text: string
        nextCursor: number | null
      }
      expect(wkPage.occurredAt).toBe('2023-04-03')
      expect(wkPage.nextCursor).toBeGreaterThan(0)
      expect(unescapeEnvelopeBody(wkPage.text)).toBe(limitBytes(legacyWkBody, 1024))

      // Also verify `aroundSeq` and short-token (<3 char) LIKE fallback return `occurredAt`
      const aroundRes = readRecall(db, vault, boundary, { aroundSeq: admittedExchange.message.seq }, true, 'UTC') as {
        entries: string[]
      }
      expect(aroundRes.entries.length).toBeGreaterThanOrEqual(1)
      expect(aroundRes.entries.some((e) => unescapeEnvelopeBody(e).startsWith('occurredAt: 2023-02-14\n'))).toBe(true)

      const shortTokenRes = readRecall(db, vault, boundary, { query: '多语' }, true, 'UTC') as {
        entries: string[]
      }
      expect(shortTokenRes.entries).toHaveLength(1)
      expect(unescapeEnvelopeBody(shortTokenRes.entries[0]!).split('\n')[0]).toBe('occurredAt: 2023-02-14')

      // Worker `dispatchRecall` path also returns formatted `occurredAt` and strips `occurred_at_ms`
      const workerRpc = dispatchRecall(db, vault, boundary, {
        jsonrpc: '2.0',
        method: 'tools/call',
        id: 1,
        params: { name: 'recall_context', arguments: { query: 'ExchangeOrbitAlpha' } },
      }, undefined, 'UTC') as { content: Array<{ type: 'text'; text: string }> }
      const workerPayload = JSON.parse(workerRpc.content[0]!.text) as { entries: string[]; pointers?: unknown }
      expect(workerPayload.pointers).toBeUndefined()
      expect(workerPayload.entries).toHaveLength(1)
      const workerEntryText = unescapeEnvelopeBody(workerPayload.entries[0]!)
      expect(workerEntryText.split('\n')[0]).toBe('occurredAt: 2023-02-14')
      expect(workerEntryText).not.toContain('occurred_at_ms')
    })
  })

  it('strictly enforces the 6 KiB wire budget across 8 large multilingual (CJK + ASCII) recall results while preserving occurredAt on every entry', async () => {
    await withTempDir(async (dir) => {
      using db = openDatabase(':memory:')
      const vault = await createReadyVault(dir)
      const epoch = randomUUID()
      const initMs = Date.UTC(2024, 0, 1, 0, 0, 0)
      const sessionId = initializePrimary(db, initMs)

      const expectedDates = [
        '2024-01-10', '2024-01-11', '2024-01-12', '2024-01-13',
        '2024-01-14', '2024-01-15', '2024-01-16', '2024-01-17',
      ]
      // 4 direct exchanges (Jan 10..13) + 2 worker turns whose originating exchanges are Jan 14..15
      // and whose worker handoffs settle on Jan 16..17 => exactly 8 distinct recall rows (6 exchanges + 2 workers)!
      for (let i = 0; i < 4; i++) {
        const dayMs = Date.UTC(2024, 0, 10 + i, 12, 0, 0)
        const multilingualTitle = `预算测试条目 #${i + 1} NebulaQuartzToken `
          + '中文长标题与英文混合内容 <script>&"quotes" '.repeat(35)
        const multilingualBody = `详细历史记录 #${i + 1} NebulaQuartzToken `
          + '这是一段包含多语言字符、日本語テスト、한국어、以及 ASCII symbols <>&" 的超长文本内容。'.repeat(40)
        const admitted = admitPrimaryMessage(db, sessionId, {
          localId: `multi-ex-${i}`,
          text: multilingualTitle,
        }, { now: dayMs, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes })
        if (admitted.result !== 'created') throw new Error('expected exchange created')
        const turn = claimTask(db, sessionId, 'router', epoch, dayMs + 2000)!
        expect(completeTask(db, turn, 'completed', dayMs + 4000, null, {
          text: multilingualBody,
          attachments: [],
        })).toBeDefined()
      }
      for (let i = 0; i < 2; i++) {
        const originMs = Date.UTC(2024, 0, 14 + i, 12, 0, 0)
        const handoffMs = Date.UTC(2024, 0, 16 + i, 12, 0, 0)
        const multilingualTitle = `预算测试Worker #${i + 1} NebulaQuartzToken `
          + '中文长标题与英文混合内容 <script>&"quotes" '.repeat(35)
        const multilingualBody = `详细Worker报告 #${i + 1} NebulaQuartzToken `
          + '这是一段包含多语言字符、日本語テスト、한국어、以及 ASCII symbols <>&" 的超长文本内容。'.repeat(40)
        const admitted = admitWorkerFixture(db, sessionId, {
          localId: `multi-wk-${i}`,
          text: `Worker task ${i + 1} NebulaQuartzToken ` + '任务说明中文内容 '.repeat(30),
        }, { now: originMs, runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes })
        if (admitted.result !== 'created') throw new Error('expected worker created')
        const turn = claimTask(db, sessionId, 'worker', epoch, originMs + 2000)!
        expect(completeTask(db, turn, 'completed', handoffMs, null, {
          text: `${multilingualTitle}\n${multilingualBody}`,
          attachments: [],
        })).toBeDefined()
        db.prepare('UPDATE worker_handoffs SET report_extract = ?, report_manifest = ? WHERE worker_turn_id = ?').run(
          `ReportExtract #${i + 1} NebulaQuartzToken ` + '附件摘要正文与英文数据 & <> "quote" '.repeat(35),
          JSON.stringify([{ name: `report-${i + 1}.md`, mediaType: 'text/markdown' }]),
          turn.id,
        )
      }

      const watermarkSeq = Number(db.prepare('SELECT max(seq) AS s FROM messages WHERE session_id = ?').get(sessionId)?.s ?? 0)
      const boundary = {
        sessionId,
        watermarkSeq,
        maxSettledOrder: maxSettledOrder(db),
      }

      // 1. Router recall (includes pointers + 8 entries) MUST stay strictly <= 6 KiB wireBytes
      const routerPayload = readRecall(db, vault, boundary, { query: 'NebulaQuartzToken' }, true, 'UTC') as {
        dataOnly: true
        available: true
        entries: string[]
        pointers: Array<{ truncated: true; pointer: RouterPointer }>
      }
      expect(routerPayload.entries).toHaveLength(8)
      expect(routerPayload.pointers).toHaveLength(8)
      const routerWireBytes = wireBytesForPayload(routerPayload)
      expect(routerWireBytes).toBeLessThanOrEqual(6 * 1024)

      const routerDatesSeen: string[] = []
      for (const entry of routerPayload.entries) {
        const body = unescapeEnvelopeBody(entry)
        const firstLine = body.split('\n')[0]!
        expect(firstLine).toMatch(/^occurredAt: 2024-01-1[0-7]$/u)
        expect(body).not.toContain('occurred_at_ms')
        routerDatesSeen.push(firstLine.slice('occurredAt: '.length))
      }
      expect(routerDatesSeen.sort()).toEqual([...expectedDates].sort())

      // 2. Worker dispatchRecall (8 entries, MCP RPC wire envelope) MUST stay strictly <= 6 KiB
      const workerRpc = dispatchRecall(db, vault, boundary, {
        jsonrpc: '2.0',
        method: 'tools/call',
        id: 2,
        params: { name: 'recall_context', arguments: { query: 'NebulaQuartzToken' } },
      }, undefined, 'UTC') as { content: Array<{ type: 'text'; text: string }> }
      const workerWireBytes = Buffer.byteLength(JSON.stringify(workerRpc))
      expect(workerWireBytes).toBeLessThanOrEqual(6 * 1024)

      const workerPayload = JSON.parse(workerRpc.content[0]!.text) as { entries: string[] }
      expect(workerPayload.entries).toHaveLength(8)
      const workerDatesSeen: string[] = []
      for (const entry of workerPayload.entries) {
        const body = unescapeEnvelopeBody(entry)
        const firstLine = body.split('\n')[0]!
        expect(firstLine).toMatch(/^occurredAt: 2024-01-1[0-7]$/u)
        expect(body).not.toContain('occurred_at_ms')
        workerDatesSeen.push(firstLine.slice('occurredAt: '.length))
      }
      expect(workerDatesSeen.sort()).toEqual([...expectedDates].sort())
    })
  })

  it('formats semanticTimeZone across UTC/LA/Shanghai midnight boundaries, US DST spring-forward/fall-back, imported timestamps, Router tools & Worker MCP HTTP', async () => {
    await withTempDir(async (dir) => {
      using db = openDatabase(':memory:')
      const vault = await createReadyVault(dir)
      const epoch = randomUUID()
      const initMs = Date.UTC(2026, 11, 13, 12, 0, 0)
      const sessionId = initializePrimary(db, initMs)

      // Import historical sessions covering midnight & DST boundaries
      const cases = [
        {
          externalSessionId: 'tz-dst-before-spring',
          token: 'DstSpringBeforeToken',
          // 2023-03-12 07:30 UTC -> America/Los_Angeles is PST (UTC-8): 2023-03-11 23:30; Asia/Shanghai (UTC+8): 2023-03-12 15:30
          timestampMs: Date.UTC(2023, 2, 12, 7, 30, 0),
          expected: { UTC: '2023-03-12', 'America/Los_Angeles': '2023-03-11', 'Asia/Shanghai': '2023-03-12' },
        },
        {
          externalSessionId: 'tz-dst-after-spring',
          token: 'DstSpringAfterToken',
          // 2023-03-13 07:30 UTC -> America/Los_Angeles is PDT (UTC-7): 2023-03-13 00:30 (same UTC hour flips date!)
          timestampMs: Date.UTC(2023, 2, 13, 7, 30, 0),
          expected: { UTC: '2023-03-13', 'America/Los_Angeles': '2023-03-13', 'Asia/Shanghai': '2023-03-13' },
        },
        {
          externalSessionId: 'tz-shanghai-midnight',
          token: 'ShanghaiMidnightToken',
          // 2023-05-15 16:30 UTC -> Asia/Shanghai is 2023-05-16 00:30; America/Los_Angeles is 2023-05-15 09:30
          timestampMs: Date.UTC(2023, 4, 15, 16, 30, 0),
          expected: { UTC: '2023-05-15', 'America/Los_Angeles': '2023-05-15', 'Asia/Shanghai': '2023-05-16' },
        },
        {
          externalSessionId: 'tz-dst-after-fallback',
          token: 'DstFallBackAfterToken',
          // 2023-11-06 07:30 UTC -> America/Los_Angeles back to PST (UTC-8): 2023-11-05 23:30; UTC: 2023-11-06
          timestampMs: Date.UTC(2023, 10, 6, 7, 30, 0),
          expected: { UTC: '2023-11-06', 'America/Los_Angeles': '2023-11-05', 'Asia/Shanghai': '2023-11-06' },
        },
      ] as const

      importConversationHistoryInDb(db, {
        sessionId,
        importId: 'tz-boundary-import',
        referenceNowMs: initMs,
        shiftTimestamps: false,
        sessions: cases.map((item) => ({
          externalSessionId: item.externalSessionId,
          title: item.token,
          timestampMs: item.timestampMs,
          messages: [
            { role: 'user', content: `Historical statement for ${item.token}` },
            { role: 'assistant', content: `Acknowledged ${item.token}` },
          ],
        })),
      })

      const watermarkSeq = Number(db.prepare('SELECT max(seq) AS s FROM messages WHERE session_id = ?').get(sessionId)?.s ?? 0)
      const boundary = { sessionId, watermarkSeq, maxSettledOrder: maxSettledOrder(db) }

      for (const item of cases) {
        for (const tz of ['UTC', 'America/Los_Angeles', 'Asia/Shanghai'] as const) {
          const routerRes = readRecall(db, vault, boundary, { query: item.token }, true, tz) as {
            entries: string[]
            pointers: Array<{ pointer: RouterPointer }>
          }
          expect(routerRes.entries).toHaveLength(1)
          expect(unescapeEnvelopeBody(routerRes.entries[0]!).split('\n')[0]).toBe(`occurredAt: ${item.expected[tz]}`)

          const page = readRecall(db, vault, boundary, { pointer: routerRes.pointers[0]!.pointer }, true, tz) as {
            occurredAt?: string
          }
          expect(page.occurredAt).toBe(item.expected[tz])

          const workerRes = dispatchRecall(db, vault, boundary, {
            jsonrpc: '2.0',
            method: 'tools/call',
            id: 1,
            params: { name: 'recall_context', arguments: { query: item.token } },
          }, undefined, tz) as { content: Array<{ text: string }> }
          const parsed = JSON.parse(workerRes.content[0]!.text) as { entries: string[] }
          expect(unescapeEnvelopeBody(parsed.entries[0]!).split('\n')[0]).toBe(`occurredAt: ${item.expected[tz]}`)
        }
      }

      // Verify end-to-end plumbing through createMcpBroker (both Router `createRouterTools` and Worker MCP HTTP `mountRecall`)
      const events = createGatewayEvents()
      const shutdown = new AbortController()
      const permissions = createPermissionCoordinator(db, epoch, events, async () => undefined, shutdown.signal, 60_000, () => {})
      const broker = await createMcpBroker({
        db,
        runEpoch: epoch,
        events,
        permissions,
        vault,
        semanticTimeZone: 'America/Los_Angeles',
      })

      try {
        // Router turn using broker.readRecall inherits broker's semanticTimeZone ('America/Los_Angeles')
        const admittedRouter = admitPrimaryMessage(db, sessionId, {
          localId: 'rt-tz-1',
          text: 'Check DST date',
        }, { now: initMs + 10_000, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes })
        if (admittedRouter.result !== 'created') throw new Error('expected router created')
        const routerTask = claimTask(db, sessionId, 'router', epoch, initMs + 12_000)!
        const routerSnap = readTaskContext(db, routerTask)

        const { tool: inheritedTool } = createRouterTools(db, routerTask, {
          maxSettledOrder: routerSnap.maxSettledOrder,
          recall: broker.readRecall,
          signal: shutdown.signal,
          opening: () => '',
          onMutation: () => {},
        })
        const laQuery = await inheritedTool({
          name: 'recall_context',
          callId: 'call-la-query',
          input: { query: 'DstSpringBeforeToken' },
        }) as { entries: string[]; pointers: Array<{ pointer: RouterPointer }> }
        expect(unescapeEnvelopeBody(laQuery.entries[0]!).split('\n')[0]).toBe('occurredAt: 2023-03-11')
        const laPage = await inheritedTool({
          name: 'recall_context',
          callId: 'call-la-ptr',
          input: { pointer: laQuery.pointers[0]!.pointer },
        }) as { occurredAt?: string }
        expect(laPage.occurredAt).toBe('2023-03-11')

        // Explicit `semanticTimeZone` on `createRouterTools` overrides broker default
        const { tool: shanghaiTool } = createRouterTools(db, routerTask, {
          maxSettledOrder: routerSnap.maxSettledOrder,
          recall: broker.readRecall,
          semanticTimeZone: 'Asia/Shanghai',
          signal: shutdown.signal,
          opening: () => '',
          onMutation: () => {},
        })
        const shanghaiQuery = await shanghaiTool({
          name: 'recall_context',
          callId: 'call-sh-query',
          input: { query: 'ShanghaiMidnightToken' },
        }) as { entries: string[]; pointers: Array<{ pointer: RouterPointer }> }
        expect(unescapeEnvelopeBody(shanghaiQuery.entries[0]!).split('\n')[0]).toBe('occurredAt: 2023-05-16')
        const shanghaiPage = await shanghaiTool({
          name: 'recall_context',
          callId: 'call-sh-ptr',
          input: { pointer: shanghaiQuery.pointers[0]!.pointer },
        }) as { occurredAt?: string }
        expect(shanghaiPage.occurredAt).toBe('2023-05-16')

        // Worker MCP HTTP recall mount inherits broker's semanticTimeZone ('America/Los_Angeles')
        const admittedWorker = admitWorkerFixture(db, sessionId, {
          localId: 'wk-tz-1',
          text: 'Worker checks DST date',
        }, { now: initMs + 20_000, runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes })
        if (admittedWorker.result !== 'created') throw new Error('expected worker created')
        const workerTask = claimTask(db, sessionId, 'worker', epoch, initMs + 21_000)!
        // Ensure frozen snapshot exists for mountRecall
        expect(readFrozenContext(db, workerTask.id)).toBeDefined()
        const progress = createTurnProgress(projectTurnV1(workerTask), events)
        const mounted = broker.mountRecall(workerTask, progress, shutdown.signal, 0)
        expect(mounted).toBeDefined()
        try {
          const authHeader = mounted!.server.headers[0]!.value
          const rpc = async (method: string, params?: unknown, id?: number) => {
            const response = await fetch(mounted!.server.url, {
              method: 'POST',
              headers: { authorization: authHeader, 'content-type': 'application/json' },
              body: JSON.stringify({ jsonrpc: '2.0', ...(id !== undefined && { id }), method, params }),
              signal: AbortSignal.timeout(5000),
            })
            expect(response.ok).toBe(true)
            const text = await response.text()
            return text ? JSON.parse(text) as { result?: unknown } : undefined
          }
          await rpc('initialize', { protocolVersion: '2025-11-25' }, 1)
          await rpc('notifications/initialized')
          const callResp = await rpc('tools/call', {
            name: 'recall_context',
            arguments: { query: 'DstFallBackAfterToken' },
          }, 2)
          const mcpResult = callResp?.result as { content: Array<{ text: string }> }
          const workerPayload = JSON.parse(mcpResult.content[0]!.text) as { entries: string[] }
          expect(unescapeEnvelopeBody(workerPayload.entries[0]!).split('\n')[0]).toBe('occurredAt: 2023-11-05')
        } finally {
          progress.stop()
          await mounted!.revoke()
        }
      } finally {
        shutdown.abort()
        permissions.close()
        await broker.close()
      }
    })
  })

  it('returns redacted sourceExchanges on pointer: memory bound to boundary.memoryRevision and excludes forgotten/batch-contaminated sources while enabling Worker lexical bridge', async () => {
    await withTempDir(async (dir) => {
      using db = openDatabase(':memory:')
      const vault = await createReadyVault(dir)
      const secretToken = 'vault_secret_tok_' + randomUUID()
      vault.write({ recordId: 'test-api-key', kind: 'broker_credential', bindingHash: 'a'.repeat(64) }, Buffer.from(secretToken), Date.now())
      const extraCredential = 'extra_gateway_cred_' + randomUUID()
      const epoch = randomUUID()
      const initMs = Date.UTC(2025, 4, 1, 10, 0, 0)
      const sessionId = initializePrimary(db, initMs)

      // Seed 2 exchanges for rev 1 + 1 batch (follower forgotten) + 1 exchange for rev 2
      const seedExchange = (localId: string, userText: string, replyText: string, atMs: number) => {
        const adm = admitPrimaryMessage(db, sessionId, { localId, text: userText }, {
          now: atMs, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
        })
        if (adm.result !== 'created') throw new Error('expected exchange created')
        const rt = claimTask(db, sessionId, 'router', epoch, atMs + 1001)!
        completeTask(db, rt, 'completed', atMs + 1200, null, { text: replyText, attachments: [] })
        return adm.message
      }

      const m1 = seedExchange('mem-src-1', `Use Tokyo cluster with ${secretToken} and ${extraCredential}`, 'Configured Tokyo cluster', initMs + 1_000)
      const m2 = seedExchange('mem-src-2', 'Prefer Kyoto staging fallback', 'Noted Kyoto fallback', initMs + 2_000)

      // Batch where follower bf1 is later forgotten and leader bl1 is clean (strip_batch)
      const bf1 = insertTimelineMessage(db, {
        id: randomUUID(), sessionId, role: 'user', text: 'Forgotten batch follower secret-x',
        turnId: null, localId: null, attachments: [], createdAtMs: initMs + 3_000,
      })
      const bl1 = insertTimelineMessage(db, {
        id: randomUUID(), sessionId, role: 'user', text: 'Clean batch leader Osaka note',
        turnId: null, localId: null, attachments: [], createdAtMs: initMs + 3_010,
      })
      recordHumanMemoryMessage(db, bf1.id)
      recordHumanMemoryMessage(db, bl1.id)
      const tf1 = randomUUID()
      const tl1 = randomUUID()
      db.prepare(`
        INSERT INTO turns (id, session_id, user_message_id, source, title, execution_status, run_epoch, started_at_ms, ended_at_ms)
        VALUES (?, ?, ?, 'router', 'f', 'completed', ?, ?, ?), (?, ?, ?, 'router', 'l', 'completed', ?, ?, ?)
      `).run(tf1, sessionId, bf1.id, epoch, initMs + 3_000, initMs + 3_100, tl1, sessionId, bl1.id, epoch, initMs + 3_010, initMs + 3_100)
      db.prepare('UPDATE messages SET turn_id = ? WHERE id = ?').run(tf1, bf1.id)
      db.prepare('UPDATE messages SET turn_id = ? WHERE id = ?').run(tl1, bl1.id)
      const bReply = insertTimelineMessage(db, {
        id: randomUUID(), sessionId, role: 'assistant', text: 'Shared batch reply mentioning secret-x',
        turnId: tl1, localId: null, attachments: [], createdAtMs: initMs + 3_100,
      })
      db.prepare('INSERT INTO router_batches (leader_id, high_seq, max_settled_order, prompt_started, reply_id) VALUES (?, ?, 1, 1, ?)')
        .run(tl1, bl1.seq, bReply.id)
      db.prepare('INSERT INTO router_batch_members (turn_id, message_id, leader_id, seq) VALUES (?, ?, ?, ?), (?, ?, ?, ?)')
        .run(tf1, bf1.id, tl1, bf1.seq, tl1, bl1.id, tl1, bl1.seq)
      settleContextEntry(db, sessionId, bf1.id, initMs + 3_200)

      // Commit memory item at rev 1 (-> rev 2) citing m1, m2, and bl1 (plus long content for pagination check)
      const longFactText = 'Deploy region is ap-northeast-1. ' + '细节说明'.repeat(100)
      commitMemoryEdits(db, [
        { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'deploy_region', content: longFactText, sourceMessageIds: [m1.id, m2.id, bl1.id] },
        { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'tokyo_alias', content: 'Alias is ShinjukuHub', sourceMessageIds: [m1.id] },
        { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'batch_secret', content: 'secret-x', sourceMessageIds: [bf1.id] },
      ], { snapshotRevision: memoryRevision(db), now: initMs + 4_000, redact: (t) => t, author: { kind: 'reviewer', sessionId } })
      const revAfterAdd = memoryRevision(db)

      // Freeze a router turn at revAfterAdd (before m3 is added at next rev and before bf1 is forgotten)
      const routerAdm = admitPrimaryMessage(db, sessionId, { localId: 'rt-mem-ptr', text: 'Check deploy region' }, {
        now: initMs + 5_000, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
      })
      if (routerAdm.result !== 'created') throw new Error('expected router created')
      const routerTask = claimTask(db, sessionId, 'router', epoch, initMs + 6_100)!
      expect(routerTask.memoryRevision).toBe(revAfterAdd)

      // Advance memory to revAfterAdd + 1 with m3 and supersede deploy_region
      const m3 = seedExchange('mem-src-3', 'Later update to Sapporo', 'Updated to Sapporo', initMs + 6_000)
      const deployItem = db.prepare("SELECT handle FROM memory_items WHERE fact_key = 'deploy_region' AND status = 'active'").get() as { handle: string }
      commitMemoryEdits(db, [
        { op: 'replace', bucket: 'memory', targets: [deployItem.handle], category: 'ongoing_fact', factKey: 'deploy_region', content: 'Later Sapporo revision', sourceMessageIds: [m3.id] },
      ], { snapshotRevision: revAfterAdd, now: initMs + 6_500, redact: (t) => t, author: { kind: 'reviewer', sessionId } })

      // Forget batch_secret (bf1) so bf1 is excluded and bl1 becomes strip_batch
      const secretItemId = String(db.prepare("SELECT id FROM memory_items WHERE fact_key = 'batch_secret'").get()?.id)
      forgetMemoryItem(db, secretItemId, initMs + 7_000)

      const events = createGatewayEvents()
      const shutdown = new AbortController()
      const permissions = createPermissionCoordinator(db, epoch, events, async () => undefined, shutdown.signal, 60_000, () => {})
      const broker = await createMcpBroker({
        db,
        runEpoch: epoch,
        events,
        permissions,
        vault,
        memoryCredentials: [extraCredential],
        semanticTimeZone: 'Asia/Tokyo',
      })

      try {
        const snap = readTaskContext(db, routerTask)
        const { tool } = createRouterTools(db, routerTask, {
          maxSettledOrder: snap.maxSettledOrder,
          recall: broker.readRecall,
          vault,
          credentials: [extraCredential],
          semanticTimeZone: 'Asia/Tokyo',
          signal: shutdown.signal,
          opening: () => '',
          onMutation: () => {},
        })

        // 1. cursor === 0 returns rev-bound text + <= 3 redacted sourceExchanges (excluding m3 from later rev, stripping bl1's shared reply)
        const res = await tool({
          name: 'recall_context',
          callId: 'mem-ptr-0',
          input: { pointer: { kind: 'memory', category: 'ongoing_fact', factKey: 'deploy_region' }, cursor: 0 },
        }) as {
          text: string
          nextCursor: number | null
          sourceExchanges?: Array<{ pointer: RecallPointer; occurredAt?: string; text: string }>
        }
        expect(res.text).toContain('ap-northeast-1')
        expect(res.text).not.toContain('Later Sapporo revision')
        expect(res.nextCursor).toBeGreaterThan(0)
        expect(res.sourceExchanges).toBeDefined()
        expect(res.sourceExchanges!.length).toBeLessThanOrEqual(3)
        const srcIds = res.sourceExchanges!.map((s) => s.pointer.id)
        expect(srcIds).toEqual(expect.arrayContaining([m1.id, m2.id, bl1.id]))
        expect(srcIds).not.toContain(m3.id)

        const serializedAll = JSON.stringify(res.sourceExchanges)
        expect(serializedAll).not.toContain(secretToken)
        expect(serializedAll).not.toContain(extraCredential)
        expect(serializedAll).toContain('[已隐藏]')
        expect(serializedAll).not.toContain('Shared batch reply mentioning secret-x')
        for (const entry of res.sourceExchanges!) {
          expect(entry.occurredAt).toBe('2025-05-01')
          expect(Buffer.byteLength(entry.text)).toBeLessThanOrEqual(768)
        }

        // Verify returned exchange pointer is pageable via broker.readRecall even when extraCredential is redacted
        const m1Entry = res.sourceExchanges!.find((s) => s.pointer.id === m1.id)!
        const pagedEx = await tool({
          name: 'recall_context',
          callId: 'mem-src-page',
          input: { pointer: m1Entry.pointer, cursor: 0 },
        }) as { dataOnly?: boolean; text?: string; occurredAt?: string }
        expect(pagedEx.dataOnly).toBe(true)
        expect(pagedEx.occurredAt).toBe('2025-05-01')
        expect(pagedEx.text).toContain('Tokyo cluster')
        expect(pagedEx.text).not.toContain(secretToken)
        expect(pagedEx.text).not.toContain(extraCredential)
        expect(pagedEx.text).toContain('[已隐藏]')

        // Broker-only memoryCredentials (without explicit credentials on createRouterTools) also unifies pointer digest & pagination
        const { tool: brokerCredOnlyTool } = createRouterTools(db, routerTask, {
          maxSettledOrder: snap.maxSettledOrder,
          recall: broker.readRecall,
          vault,
          semanticTimeZone: 'Asia/Tokyo',
          signal: shutdown.signal,
          opening: () => '',
          onMutation: () => {},
        })
        const brokerOnlyMemRes = await brokerCredOnlyTool({
          name: 'recall_context',
          callId: 'mem-ptr-broker-cred',
          input: { pointer: { kind: 'memory', category: 'ongoing_fact', factKey: 'deploy_region' }, cursor: 0 },
        }) as { sourceExchanges?: Array<{ pointer: RecallPointer; text: string }> }
        const brokerOnlyM1 = brokerOnlyMemRes.sourceExchanges!.find((s) => s.pointer.id === m1.id)!
        expect(brokerOnlyM1.text).not.toContain(extraCredential)
        expect(brokerOnlyM1.text).toContain('[已隐藏]')
        const brokerOnlyPage = await brokerCredOnlyTool({
          name: 'recall_context',
          callId: 'mem-src-page-broker-cred',
          input: { pointer: brokerOnlyM1.pointer, cursor: 0 },
        }) as { dataOnly?: boolean; text?: string }
        expect(brokerOnlyPage.dataOnly).toBe(true)
        expect(brokerOnlyPage.text).not.toContain(extraCredential)

        // Broker query path also redacts extraCredential
        const queryM1 = await tool({
          name: 'recall_context',
          callId: 'mem-query-cred',
          input: { query: 'Tokyo cluster' },
        }) as { entries: string[] }
        expect(JSON.stringify(queryM1.entries)).not.toContain(extraCredential)
        expect(JSON.stringify(queryM1.entries)).toContain('[已隐藏]')

        // 2. cursor > 0 does NOT attach sourceExchanges
        const page2 = await tool({
          name: 'recall_context',
          callId: 'mem-ptr-1',
          input: { pointer: { kind: 'memory', category: 'ongoing_fact', factKey: 'deploy_region' }, cursor: res.nextCursor! },
        }) as { sourceExchanges?: unknown }
        expect(page2.sourceExchanges).toBeUndefined()

        // 3. Forget m2's memory provenance -> m2 disappears from sourceExchanges on next read; forget deploy_region -> pointer denied
        commitMemoryEdits(db, [
          { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'kyoto_secret', content: 'Kyoto secret', sourceMessageIds: [m2.id] },
        ], { snapshotRevision: memoryRevision(db), now: initMs + 7_500, redact: (t) => t, author: { kind: 'reviewer', sessionId } })
        forgetMemoryItem(db, String(db.prepare("SELECT id FROM memory_items WHERE fact_key = 'kyoto_secret'").get()?.id), initMs + 7_600)

        const afterForgetM2 = await tool({
          name: 'recall_context',
          callId: 'mem-ptr-after-forget-m2',
          input: { pointer: { kind: 'memory', category: 'ongoing_fact', factKey: 'deploy_region' }, cursor: 0 },
        }) as { sourceExchanges?: Array<{ pointer: RecallPointer }> }
        expect(afterForgetM2.sourceExchanges?.map((s) => s.pointer.id)).not.toContain(m2.id)

        // 4. Worker mountRecall populates boundary.memoryRevision so lexical bridge matches fact_key -> source exchange
        const bridgeAdm = admitWorkerFixture(db, sessionId, {
          localId: 'wk-bridge',
          text: 'Bridge check',
        }, { now: initMs + 8_000, runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes })
        if (bridgeAdm.result !== 'created') throw new Error('expected worker created')
        const bridgeWorker = claimTask(db, sessionId, 'worker', epoch, initMs + 8_100)!
        expect(readFrozenContext(db, bridgeWorker.id)).toBeDefined()
        const progress = createTurnProgress(projectTurnV1(bridgeWorker), events)
        const mounted = broker.mountRecall(bridgeWorker, progress, shutdown.signal, 0)!
        try {
          const authHeader = mounted.server.headers[0]!.value
          const rpc = async (method: string, params?: unknown, id?: number) => {
            const response = await fetch(mounted.server.url, {
              method: 'POST',
              headers: { authorization: authHeader, 'content-type': 'application/json' },
              body: JSON.stringify({ jsonrpc: '2.0', ...(id !== undefined && { id }), method, params }),
              signal: AbortSignal.timeout(5000),
            })
            const text = await response.text()
            return text ? JSON.parse(text) as { result?: unknown } : undefined
          }
          await rpc('initialize', { protocolVersion: '2025-11-25' }, 1)
          await rpc('notifications/initialized')
          // 'ShinjukuHub' only exists in active memory_items.content at bridgeWorker.memoryRevision -> bridges to m1!
          const bridgeResp = await rpc('tools/call', {
            name: 'recall_context',
            arguments: { query: 'ShinjukuHub' },
          }, 2)
          const bridgePayload = JSON.parse((bridgeResp?.result as { content: Array<{ text: string }> }).content[0]!.text) as { entries: string[] }
          expect(bridgePayload.entries).toHaveLength(1)
          expect(unescapeEnvelopeBody(bridgePayload.entries[0]!)).toContain('Tokyo cluster')
          expect(unescapeEnvelopeBody(bridgePayload.entries[0]!)).not.toContain(secretToken)
          expect(unescapeEnvelopeBody(bridgePayload.entries[0]!)).not.toContain(extraCredential)
          // Retired memory item 'ap-northeast-1' and forgotten item 'batch_secret' must NOT bridge
          for (const blockedQuery of ['ap-northeast-1', 'batch_secret']) {
            const blockedResp = await rpc('tools/call', {
              name: 'recall_context',
              arguments: { query: blockedQuery },
            }, 3)
            const blockedPayload = JSON.parse((blockedResp?.result as { content: Array<{ text: string }> }).content[0]!.text) as { entries: string[] }
            expect(blockedPayload.entries).toEqual([])
          }
        } finally {
          progress.stop()
          await mounted.revoke()
        }

        // Forget Sapporo item -> supersedes deploy_region chain -> pointer: memory must deny
        const latestDeployId = String(db.prepare("SELECT id FROM memory_items WHERE fact_key = 'deploy_region' AND status = 'active'").get()?.id)
        forgetMemoryItem(db, latestDeployId, initMs + 9_000)
        expect(await tool({
          name: 'recall_context',
          callId: 'mem-ptr-forgotten',
          input: { pointer: { kind: 'memory', category: 'ongoing_fact', factKey: 'deploy_region' }, cursor: 0 },
        })).toEqual({ error: '来源不在本轮授权范围内或已变更' })
      } finally {
        shutdown.abort()
        permissions.close()
        await broker.close()
      }
    })
  })
})
