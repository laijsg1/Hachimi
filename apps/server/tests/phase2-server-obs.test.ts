import { randomUUID } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { RequestError } from '@agentclientprotocol/sdk'
import { describe, expect, it, vi } from 'vitest'
import { classifyRouterAcpError, RouterToolForbiddenError } from '../src/acp/failure-diagnostics.ts'
import {
  defaultBackgroundHydrogenTimeoutMs,
  defaultBackgroundNeonTimeoutMs,
  ModelTierChannel,
} from '../src/acp/model-tier-channel.ts'
import type { PromptObservation } from '../src/acp/prompt-observer.ts'
import type { RouterAcpExecutor } from '../src/acp/router-acp-executor.ts'
import { routerRoundWire } from '../src/acp/router-round-wire.ts'
import { formatWorkbenchSystemPrompt } from '../src/acp/local-profile.ts'
import { readRouterPromptBody } from '../src/acp/router-profile.ts'
import { computeShiftedTimeline, importConversationHistoryInDb, listConversationImportsFromDb } from '../src/db/conversation-import.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { readEvaluationAutonomyTraceFromDb } from '../src/db/eval-readback.ts'
import { claimDream, commitDream, releaseDream } from '../src/db/memory-dream.ts'
import { readMemory, recordHumanMemoryMessage } from '../src/db/memory-items.ts'
import { claimReview, finishReview } from '../src/db/memory-review.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { recordModelAttempt } from '../src/db/model-arm-stats.ts'
import { beginModelUsage } from '../src/db/model-usage.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask, completeTask, readTurnInput } from '../src/db/primary-tasks.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createGateway } from '../src/product-harness-exports.ts'
import type { FailureDiagnosticEvent, RecallObservation } from '../src/product-harness-exports.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { dispatchRecall } from '../src/services/broker-recall.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { createMemoryBudget, gatewayReserveBytes } from '../src/services/memory-budget.ts'
import { runDream } from '../src/services/memory-dream.ts'
import { memoryInference } from '../src/services/memory-reviewer.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryOrchestrator } from '../src/services/primary-orchestrator.ts'
import { createPrimaryRouter } from '../src/services/primary-router.ts'
import { routerEventPrompt, routerPrompt, routerSessionPrompt } from '../src/services/router-prompt.ts'
import { createRouterTools } from '../src/services/router-tools.ts'
import { createSteerCoordinator } from '../src/services/steer-coordinator.ts'
import { WorkbenchError } from '../src/services/workbench-error.ts'
import { workerDelta, workerPrompt } from '../src/services/worker-prompt.ts'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

async function withTempDir(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'hch-p2-obs-'))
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
    keys: { k1: Buffer.alloc(32, 7).toString('base64') },
  }), { mode: 0o600 })
  return createVaultStore(dir, keysPath)
}

function makeRouterTurn(db: ReturnType<typeof openDatabase>, sessionId: string, epoch: string, text: string, now: number) {
  const admitted = admitPrimaryMessage(db, sessionId, { localId: randomUUID(), text }, {
    now, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
  })
  if (admitted.result !== 'created') throw new Error('expected created')
  const task = claimTask(db, sessionId, 'router', epoch, now + 1)
  if (!task) throw new Error('expected claimed router task')
  return task
}

describe('Phase 2 server observability & semantic clock hardening', () => {
  describe('(a) authoritative RecallObserver exact single-count', () => {
    it('counts a single Router recall_context query/pointer call as exactly 1 (never 2 via shared readRecall) plus 0/empty/error and single Worker call === 1', async () => {
      await withTempDir(async (dir) => {
        using db = openDatabase(':memory:')
        const now = Date.UTC(2026, 11, 13, 12, 0, 0)
        const epoch = randomUUID()
        const primarySessionId = initializePrimary(db, now)
        const vault = await createReadyVault(dir)
        const events = createGatewayEvents()
        const shutdown = new AbortController()
        const permissions = createPermissionCoordinator(db, epoch, events, async () => undefined, shutdown.signal, 60_000, () => {})

        // Seed archived history via authentic import path and one active memory item for pointer reads
        importConversationHistoryInDb(db, {
          sessionId: primarySessionId,
          importId: 'recall-obs-seed',
          referenceNowMs: now,
          sessions: [{
            externalSessionId: 'hist-1',
            title: 'Zephyr history',
            timestampMs: now - 3_600_000,
            messages: [
              { role: 'user', content: 'Remember codename ZephyrAlpha for the Mars rollout.' },
              { role: 'assistant', content: 'Noted ZephyrAlpha for Mars rollout.' },
            ],
          }],
        })
        commitMemoryEdits(db, [{
          op: 'add',
          bucket: 'user',
          category: 'preference',
          factKey: 'editor_choice',
          content: 'Prefers Neovim with Lua config',
        }], { now, snapshotRevision: readMemory(db).revision, author: { kind: 'router' }, redact: (s) => s })

        const observations: RecallObservation[] = []
        const broker = await createMcpBroker({
          db,
          runEpoch: epoch,
          events,
          permissions,
          vault,
          recallObserver: (obs) => observations.push(obs),
        })

        try {
          const routerTask = makeRouterTurn(db, primarySessionId, epoch, 'What was the Mars codename?', now + 100)
          const snapshot = readTaskContext(db, routerTask)
          const { tool } = createRouterTools(db, routerTask, {
            maxSettledOrder: snapshot.maxSettledOrder,
            vault,
            recall: broker.readRecall,
            recallObserver: (obs) => observations.push(obs),
            signal: shutdown.signal,
            opening: () => '',
            onMutation: () => {},
          })

          // 0-call case: calling a non-recall tool emits 0 observations
          await tool({ name: 'list_workers', callId: 'c-list', input: {} })
          expect(observations).toHaveLength(0)

          // 1. Single Router query call (hits shared broker.readRecall) -> MUST be exactly 1, NOT 2!
          const queryRes = await tool({
            name: 'recall_context',
            callId: 'c-query-ok',
            input: { query: 'ZephyrAlpha' },
          }) as { entries: string[]; pointers?: Array<{ pointer: unknown }> }
          expect(queryRes.entries.length).toBeGreaterThanOrEqual(1)
          expect(observations).toHaveLength(1)
          expect(observations[0]).toMatchObject({
            caller: 'router',
            toolName: 'recall_context',
            mode: 'query',
            outcome: 'ok',
            resultCount: queryRes.entries.length,
          })
          expect(observations[0]!.latencyMs).toBeGreaterThanOrEqual(0)

          // 2. Single Router exchange pointer read (goes through shared broker.readRecall(..., true)) -> MUST add exactly 1!
          observations.length = 0
          const exchangePointer = queryRes.pointers?.[0]?.pointer
          expect(exchangePointer).toBeDefined()
          const ptrRes = await tool({
            name: 'recall_context',
            callId: 'c-ptr-exchange',
            input: { pointer: exchangePointer },
          }) as { text?: string }
          expect(ptrRes.text).toContain('ZephyrAlpha')
          expect(observations).toHaveLength(1)
          expect(observations[0]).toMatchObject({
            caller: 'router',
            toolName: 'recall_context',
            mode: 'pointer',
            outcome: 'ok',
            resultCount: 1,
          })

          // 3. Single Router memory shorthand pointer read -> exactly 1
          observations.length = 0
          const memPtrRes = await tool({
            name: 'recall_context',
            callId: 'c-ptr-mem',
            input: { category: 'preference', factKey: 'editor_choice' },
          }) as { text?: string }
          expect(memPtrRes.text).toContain('Neovim')
          expect(observations).toHaveLength(1)
          expect(observations[0]).toMatchObject({
            caller: 'router',
            toolName: 'recall_context',
            mode: 'pointer',
            outcome: 'ok',
            resultCount: 1,
          })

          // 4. Empty result case -> outcome: 'empty', resultCount: 0, count === 1
          observations.length = 0
          const emptyRes = await tool({
            name: 'recall_context',
            callId: 'c-empty',
            input: { query: 'NonExistentTokenXYZ999' },
          }) as { entries: string[] }
          expect(emptyRes.entries).toEqual([])
          expect(observations).toHaveLength(1)
          expect(observations[0]).toMatchObject({
            caller: 'router',
            toolName: 'recall_context',
            mode: 'query',
            outcome: 'empty',
            resultCount: 0,
          })

          // 5. Error case (invalid params & missing memory pointer) -> outcome: 'error', resultCount: 0, count === 1 each
          observations.length = 0
          const errRes = await tool({
            name: 'recall_context',
            callId: 'c-err',
            input: {},
          }) as { error?: string }
          expect(errRes.error).toBeDefined()
          expect(observations).toHaveLength(1)
          expect(observations[0]).toMatchObject({
            caller: 'router',
            toolName: 'recall_context',
            mode: 'query',
            outcome: 'error',
            resultCount: 0,
          })

          observations.length = 0
          const missingPtrRes = await tool({
            name: 'recall_context',
            callId: 'c-err-ptr',
            input: { category: 'preference', factKey: 'does_not_exist' },
          }) as { error?: string }
          expect(missingPtrRes.error).toBeDefined()
          expect(observations).toHaveLength(1)
          expect(observations[0]).toMatchObject({
            caller: 'router',
            toolName: 'recall_context',
            mode: 'pointer',
            outcome: 'error',
            resultCount: 0,
          })

          // 6. Worker dispatchRecall boundary: tools/list === 0, single tools/call === 1, empty === 1, error === 1
          const workerBoundary = {
            sessionId: primarySessionId,
            watermarkSeq: routerTask.inputWatermarkSeq,
            maxSettledOrder: snapshot.maxSettledOrder,
          }
          const workerObs: RecallObservation[] = []
          const observerFn = (obs: RecallObservation) => workerObs.push(obs)

          dispatchRecall(db, vault, workerBoundary, { jsonrpc: '2.0', method: 'tools/list', id: 1 }, observerFn)
          expect(workerObs).toHaveLength(0)

          dispatchRecall(db, vault, workerBoundary, {
            jsonrpc: '2.0',
            method: 'tools/call',
            id: 2,
            params: { name: 'recall_context', arguments: { query: 'ZephyrAlpha' } },
          }, observerFn)
          expect(workerObs).toHaveLength(1)
          expect(workerObs[0]).toMatchObject({
            caller: 'worker',
            toolName: 'recall_context',
            mode: 'query',
            outcome: 'ok',
            resultCount: 1,
          })

          workerObs.length = 0
          dispatchRecall(db, vault, workerBoundary, {
            jsonrpc: '2.0',
            method: 'tools/call',
            id: 3,
            params: { name: 'recall_context', arguments: { query: 'NoSuchThing98765' } },
          }, observerFn)
          expect(workerObs).toHaveLength(1)
          expect(workerObs[0]).toMatchObject({
            caller: 'worker',
            toolName: 'recall_context',
            mode: 'query',
            outcome: 'empty',
            resultCount: 0,
          })

          workerObs.length = 0
          expect(() => dispatchRecall(db, vault, workerBoundary, {
            jsonrpc: '2.0',
            method: 'tools/call',
            id: 4,
            params: { name: 'recall_context', arguments: {} },
          }, observerFn)).toThrow()
          expect(workerObs).toHaveLength(1)
          expect(workerObs[0]).toMatchObject({
            caller: 'worker',
            toolName: 'recall_context',
            mode: 'query',
            outcome: 'error',
            resultCount: 0,
          })
        } finally {
          shutdown.abort()
          permissions.close()
          await broker.close()
        }
      })
    })

    it('propagates supplementary toolName alongside toolCallId in routerRoundWire PromptObserver', async () => {
      const seen: PromptObservation[] = []
      const sessions = new Set(['s1'])
      const activeRound = {
        invocationId: 'inv-1',
        mode: 'coord' as const,
        session: 's1',
        tools: new Set<string>(),
      }
      const { output } = routerRoundWire({
        cwd: '/tmp/router-empty',
        port: 18791,
        systemPromptAppend: 'prompt',
        observer: (event) => seen.push(event),
        sessions,
        round: () => activeRound,
        deny: () => {},
      })
      const sink = new PassThrough()
      sink.resume()
      output.pipe(sink)
      const frames = [
        {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 's1',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-1',
              name: 'call_mcp_tool',
              args: { ServerName: 'hachimi_coord', ToolName: 'recall_context' },
            },
          },
        },
        {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 's1',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-2',
              name: 'mcp_hachimi_coord_recall_context',
            },
          },
        },
      ]
      for (const frame of frames) output.write(JSON.stringify(frame) + '\n')
      output.end()
      await new Promise<void>((resolve) => sink.on('end', resolve))
      expect(seen).toEqual([
        { kind: 'tool', invocationId: 'inv-1', id: 'tc-1', toolName: 'recall_context' },
        { kind: 'tool', invocationId: 'inv-1', id: 'tc-2', toolName: 'mcp_hachimi_coord_recall_context' },
      ])
    })
  })

  describe('(b) narrowly scoped semanticNow + semanticTimeZone vs advancing operational leases', () => {
    it('keeps review and Dream leases advancing on operational time while Dream & Router/Worker envelopes use frozen semanticNow + semanticTimeZone', async () => {
      await withTempDir(async (dir) => {
        using db = openDatabase(':memory:')
        const operationalStart = Date.UTC(2026, 11, 13, 12, 0, 0)
        const frozenSemanticMs = Date.UTC(2023, 4, 15, 3, 30, 0) // 2023-05-15 03:30 UTC (2023-05-14 20:30 America/Los_Angeles)
        let operationalNow = operationalStart
        const epoch = randomUUID()
        const sessionId = initializePrimary(db, operationalStart)

        // 1. Review lease MUST advance on operational time even when semanticNow is frozen in 2023
        const msgId = randomUUID()
        insertTimelineMessage(db, {
          id: msgId,
          sessionId,
          turnId: null,
          localId: null,
          role: 'user',
          text: 'Prefer concise checklists',
          attachments: [],
          createdAtMs: frozenSemanticMs - 3_600_000,
        })
        recordHumanMemoryMessage(db, msgId)

        const firstReview = claimReview(db, sessionId, operationalNow, 'consolidate')!
        expect(firstReview).toBeDefined()
        // Before 5m operational lease expires, reclaim is blocked
        expect(claimReview(db, sessionId, operationalNow + 299_999, 'consolidate')).toBeUndefined()
        // Advancing operational time past 5m reclaims lease independently of frozen semanticNow!
        operationalNow += 300_000
        expect(finishReview(db, firstReview, [], operationalNow, (s) => s)).toBe('lost')
        const reclaimedReview = claimReview(db, sessionId, operationalNow, 'consolidate')!
        expect(reclaimedReview.job.lease_token).toBe(firstReview.job.lease_token + 1)
        expect(finishReview(db, reclaimedReview, [], operationalNow, (s) => s)).toBe(0)

        // 2. Dream lease advances on operational time while Dream semantic calendar date uses semanticNow + semanticTimeZone
        const firstDreamLease = claimDream(db, operationalNow, 'UTC')!
        expect(firstDreamLease).toBeDefined()
        expect(claimDream(db, operationalNow + 299_999, 'UTC')).toBeUndefined()
        operationalNow += 300_000
        expect(commitDream(db, firstDreamLease, [], operationalNow, (s) => s)).toBe('lost')
        releaseDream(db, firstDreamLease.token)

        const seenDreamPayloads: Array<{ date: string; sessions: Array<{ messages: Array<{ date: string }> }> }> = []
        const vault = await createReadyVault(dir)
        await runDream(db, {
          now: () => operationalNow,
          semanticNow: () => frozenSemanticMs,
          semanticTimeZone: 'America/Los_Angeles',
          shutdown: new AbortController().signal,
          vault,
          channel: {
            async infer(_tier, prompt) {
              seenDreamPayloads.push(JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)))
              return '{"operations":[]}'
            },
          },
        })
        expect(seenDreamPayloads).toHaveLength(1)
        expect(seenDreamPayloads[0]!.date).toBe('2023-05-14')
        // Operational watermark timestamp used operationalNow (2026), NOT frozenSemanticMs (2023)!
        expect(readMemory(db).lastDreamAtMs).toBe(operationalNow)

        // 3. Router & Worker dynamic per-turn Current Date envelopes use semanticNow + semanticTimeZone
        //    while static systemPrompt stays completely free of dynamic dates (Prompt Cache redline!).
        const routerTask = makeRouterTurn(db, sessionId, epoch, 'When is my dentist appointment?', operationalNow + 10)
        const snapshot = readTaskContext(db, routerTask)
        const semanticClock = { now: () => frozenSemanticMs, timeZone: 'UTC' }

        const routerBlocks = await routerPrompt(
          snapshot, undefined, [], 'When is my dentist appointment?', true, [], [], [], undefined, undefined, semanticClock,
        )
        const routerText = routerBlocks.filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text').map((b) => b.text).join('\n')
        expect(routerText).toContain('当前时间：2023-05-15 03:30（UTC）。')

        const sessionBlocks = await routerSessionPrompt({
          snapshot,
          material: {
            current: [{ messageId: routerTask.userMessageId, seq: 2, text: 'hello', replyTo: undefined, attachmentIds: [] }],
            omitted: undefined,
            background: [],
            tasks: [],
            removedTasks: [],
            memory: [],
            memoryIndex: [],
            budgets: undefined,
            updates: [],
            reseed: false,
            ambient: { revision: 0, entries: [], removed: [] },
            settled: [],
          },
          sessionId,
          seed: false,
          controlTargets: [],
          recall: true,
          semanticClock,
        })
        const sessionText = sessionBlocks.filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text').map((b) => b.text).join('\n')
        expect(sessionText).toContain('当前时间：2023-05-15 03:30（UTC）。')

        const eventBlocks = routerEventPrompt({
          seed: false,
          recall: true,
          memory: [],
          memoryIndex: [],
          tasks: [],
          ambient: [],
          envelopeText: 'done',
          semanticClock,
        })
        const eventText = eventBlocks.filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text').map((b) => b.text).join('\n')
        expect(eventText).toContain('当前时间：2023-05-15 03:30（UTC）。')

        const attachments = createAttachmentStore(db, dir)
        const workerBlocks = await workerPrompt(
          db, dir, attachments, routerTask, readTurnInput(db, routerTask.id), undefined,
          false, false, false, undefined, snapshot, undefined, undefined, [], undefined, false, false, false, semanticClock,
        )
        const workerText = workerBlocks.filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text').map((b) => b.text).join('\n')
        expect(workerText).toContain('当前时间：2023-05-15 03:30（UTC）。')

        const deltaBlocks = await workerDelta(
          db, attachments, routerTask, snapshot, readTurnInput(db, routerTask.id), dir, 'scope-1', 2,
          false, false, false, undefined, semanticClock,
        )
        const deltaText = deltaBlocks.filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text').map((b) => b.text).join('\n')
        expect(deltaText).toContain('当前时间：2023-05-15 03:30（UTC）。')

        // Prompt Cache invariant: static systemPrompt never embeds Current Date
        const staticPrompt = formatWorkbenchSystemPrompt(readRouterPromptBody(), 'zh-CN')
        expect(staticPrompt).not.toContain('2023-05-15')
        expect(staticPrompt).not.toContain('当前时间：')
      })
    })
  })

  describe('(c) failure provenance & resolvedModel/resolvedTier survive collapse', () => {
    it('classifies ACP errors accurately without guessing and preserves provenance through ModelTierChannel, memoryInference, and consolidateMemory 503', async () => {
      // 1. Direct classifier assertions across categories
      expect(classifyRouterAcpError(new Error('router_memory_unavailable')).code).toBe('ram_gate')
      expect(classifyRouterAcpError(new RequestError(-32000, 'Authentication required')).code).toBe('auth_error')
      expect(classifyRouterAcpError(new RequestError(-32000, 'Rate limit exceeded')).code).toBe('model_unavailable')
      expect(classifyRouterAcpError(new RequestError(-32603, 'Internal JSON-RPC error')).code).toBe('acp_protocol_error')
      expect(classifyRouterAcpError(Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' }), { phase: 'launch' }).code).toBe('acp_spawn_error')
      expect(classifyRouterAcpError(new Error('router_model_unreported')).code).toBe('model_unavailable')
      expect(classifyRouterAcpError(new Error('router_tool_forbidden'))).toEqual({
        code: 'acp_protocol_error',
        detail: 'router_tool_forbidden',
      })
      expect(classifyRouterAcpError(new RouterToolForbiddenError({
        reason: 'disallowed_tool',
        frameType: 'tool_call',
        toolName: 'read_file',
      }))).toEqual({
        code: 'acp_protocol_error',
        detail: 'router_tool_forbidden:disallowed_tool:tool_call:read_file',
        rejectionReason: 'disallowed_tool',
        rejectedFrameType: 'tool_call',
        rejectedToolName: 'read_file',
      })
      expect(classifyRouterAcpError(new RouterToolForbiddenError({
        reason: 'disallowed_tool',
        frameType: 'tool_call',
        toolName: '/Users/example/private.pem',
      }))).toEqual({
        code: 'acp_protocol_error',
        detail: 'router_tool_forbidden:disallowed_tool:tool_call:invalid_tool_name',
        rejectionReason: 'disallowed_tool',
        rejectedFrameType: 'tool_call',
        rejectedToolName: 'invalid_tool_name',
      })
      expect(classifyRouterAcpError(Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' })).code).toBe('timeout')
      expect(classifyRouterAcpError(new Error('completely_unrecognized_boom')).code).toBe('unknown')

      // 2. ModelTierChannel preserves diagnostic provenance before collapsing to ok | preempted | failed
      const channelFailures: FailureDiagnosticEvent[] = []
      const stubExecutor = {
        available: () => true,
        execute: vi.fn(async (round: Parameters<RouterAcpExecutor['execute']>[0]) => {
          round.onResolved?.({
            model: 'gemini-4-hydrogen',
            tier: 'hydrogen',
            resolvedTier: 'hydrogen',
            thoughtLevel: 'low',
          })
          round.onDiagnostic?.({
            code: 'auth_error',
            detail: 'Authentication required',
            tier: 'hydrogen',
            resolvedModel: 'gemini-4-hydrogen',
            resolvedTier: 'hydrogen',
            resolvedThoughtLevel: 'low',
            rawErrorCode: 401,
            executorStatus: 'failed',
          })
          return 'failed' as const
        }),
        retire: async () => {},
        close: async () => {},
      } as unknown as RouterAcpExecutor

      const channel = new ModelTierChannel(stubExecutor, () => true, (ev) => channelFailures.push(ev))
      const shutdown = new AbortController().signal
      const usage = { role: 'micro' as const, origin: 'memory_triage' as const }
      const inferRes = await channel.inferResult('hydrogen', 'hello', shutdown, usage, 'background')
      expect(inferRes).toEqual({
        outcome: 'failed',
        diagnostic: {
          code: 'auth_error',
          detail: 'Authentication required',
          tier: 'hydrogen',
          resolvedModel: 'gemini-4-hydrogen',
          resolvedTier: 'hydrogen',
          resolvedThoughtLevel: 'low',
          rawErrorCode: 401,
          executorStatus: 'failed',
        },
      })
      expect(channelFailures).toEqual([
        expect.objectContaining({
          source: 'model_tier_channel',
          code: 'auth_error',
          resolvedModel: 'gemini-4-hydrogen',
          resolvedTier: 'hydrogen',
          rawErrorCode: 401,
        }),
      ])

      // 3. Watchdog timeout & maxOutputBytes overflow produce timeout & invalid_output diagnostics
      const hangingExecutor = {
        available: () => true,
        execute: vi.fn((round: Parameters<RouterAcpExecutor['execute']>[0]) => new Promise<'cancelled'>((resolve) => {
          round.signal.addEventListener('abort', () => resolve('cancelled'), { once: true })
        })),
        retire: async () => {},
        close: async () => {},
      } as unknown as RouterAcpExecutor
      const timeoutChannel = new ModelTierChannel(hangingExecutor)
      const timeoutDiags: unknown[] = []
      const timedOutStatus = await timeoutChannel.execute({
        mode: 'zero_tool',
        tier: 'hydrogen',
        usage,
        signal: shutdown,
        blocks: [{ type: 'text', text: 'slow' }],
        text: () => {},
        onDiagnostic: (d) => timeoutDiags.push(d),
      }, 'foreground', 25)
      expect(timedOutStatus).toBe('cancelled')
      expect(timeoutDiags.at(-1)).toMatchObject({ code: 'timeout', detail: 'channel_watchdog_timeout' })

      const verboseExecutor = {
        available: () => true,
        execute: vi.fn(async (round: Parameters<RouterAcpExecutor['execute']>[0]) => {
          round.text('x'.repeat(200))
          return 'cancelled' as const
        }),
        retire: async () => {},
        close: async () => {},
      } as unknown as RouterAcpExecutor
      const overflowChannel = new ModelTierChannel(verboseExecutor)
      const overflowRes = await overflowChannel.inferResult('hydrogen', 'big', shutdown, usage, 'background', { maxOutputBytes: 16 })
      expect(overflowRes).toMatchObject({ outcome: 'failed', diagnostic: { code: 'invalid_output', detail: 'max_output_bytes_exceeded' } })

      // 3b. Background lane timeout defaults: neon=180s, hydrogen=60s, custom timeoutMs respected,
      //     runDream forwards 180s, and foreground preemption remains instantaneous.
      expect(defaultBackgroundHydrogenTimeoutMs).toBe(60_000)
      expect(defaultBackgroundNeonTimeoutMs).toBe(180_000)
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
      const quickExecutor = {
        available: () => true,
        execute: vi.fn(async (round: Parameters<RouterAcpExecutor['execute']>[0]) => {
          round.text('{"operations":[]}')
          return 'completed' as const
        }),
        retire: async () => {},
        close: async () => {},
      } as unknown as RouterAcpExecutor
      const bgChannel = new ModelTierChannel(quickExecutor)
      try {
        await bgChannel.inferResult('neon', 'dream-default', shutdown, { role: 'micro', origin: 'memory_extract' }, 'background')
        expect(timeoutSpy).toHaveBeenCalledWith(defaultBackgroundNeonTimeoutMs)
        timeoutSpy.mockClear()

        await bgChannel.inferResult('hydrogen', 'triage-default', shutdown, { role: 'micro', origin: 'memory_triage' }, 'background')
        expect(timeoutSpy).toHaveBeenCalledWith(defaultBackgroundHydrogenTimeoutMs)
        timeoutSpy.mockClear()

        await bgChannel.inferResult('neon', 'custom-timeout', shutdown, { role: 'micro', origin: 'memory_extract' }, 'background', { timeoutMs: 42_000 })
        expect(timeoutSpy).toHaveBeenCalledWith(42_000)
        timeoutSpy.mockClear()

        // Verify runDream uses the 180s Neon background lane timeout end-to-end.
        await withTempDir(async (dreamDir) => {
          using dreamDb = openDatabase(':memory:')
          const dreamNow = Date.UTC(2026, 11, 13, 12, 0, 0)
          const dreamSession = initializePrimary(dreamDb, dreamNow)
          const dreamMsgId = randomUUID()
          insertTimelineMessage(dreamDb, {
            id: dreamMsgId,
            sessionId: dreamSession,
            turnId: null,
            localId: null,
            role: 'user',
            text: 'Prefer deterministic builds',
            attachments: [],
            createdAtMs: dreamNow - 1_000,
          })
          recordHumanMemoryMessage(dreamDb, dreamMsgId)
          dreamDb.prepare('UPDATE memory_review_watermarks SET reviewed_through_seq = 1 WHERE session_id = ?').run(dreamSession)
          const dreamVault = await createReadyVault(dreamDir)
          const dreamCount = await runDream(dreamDb, {
            channel: bgChannel,
            shutdown,
            vault: dreamVault,
            now: () => dreamNow,
          })
          expect(dreamCount).toBe(0)
          expect(timeoutSpy).toHaveBeenCalledWith(defaultBackgroundNeonTimeoutMs)
        })
      } finally {
        timeoutSpy.mockRestore()
        await bgChannel.close()
      }

      // Custom timeoutMs aborts a hanging background neon job promptly.
      const customTimeoutRes = await timeoutChannel.inferResult(
        'neon',
        'hanging-dream',
        shutdown,
        { role: 'micro', origin: 'memory_extract' },
        'background',
        { timeoutMs: 25 },
      )
      expect(customTimeoutRes).toMatchObject({
        outcome: 'failed',
        diagnostic: { code: 'timeout', detail: 'channel_watchdog_timeout', tier: 'neon' },
      })

      // Foreground preemption of a running 180s background neon job MUST remain instantaneous.
      const bgStarted = Promise.withResolvers<void>()
      let bgAbortedImmediately = false
      const preemptExecutor = {
        available: () => true,
        execute: vi.fn((round: Parameters<RouterAcpExecutor['execute']>[0]) => {
          if (round.usage.origin === 'memory_extract') {
            bgStarted.resolve()
            return new Promise<'cancelled'>((resolve) => {
              round.signal.addEventListener('abort', () => {
                bgAbortedImmediately = true
                resolve('cancelled')
              }, { once: true })
            })
          }
          round.text('fg-ok')
          return Promise.resolve('completed' as const)
        }),
        retire: async () => {},
        close: async () => {},
      } as unknown as RouterAcpExecutor
      const preemptChannel = new ModelTierChannel(preemptExecutor)
      try {
        const bgPromise = preemptChannel.inferResult(
          'neon',
          'long-dream',
          shutdown,
          { role: 'micro', origin: 'memory_extract' },
          'background',
        )
        await bgStarted.promise
        const preemptStartMs = Date.now()
        const fgPromise = preemptChannel.inferResult(
          'hydrogen',
          'urgent-fg',
          shutdown,
          { role: 'micro', origin: 'router_intent' },
          'foreground',
        )
        const [bgRes, fgRes] = await Promise.all([bgPromise, fgPromise])
        expect(bgAbortedImmediately).toBe(true)
        expect(Date.now() - preemptStartMs).toBeLessThan(2_000)
        expect(bgRes).toMatchObject({
          outcome: 'preempted',
          diagnostic: { code: 'preempted', detail: 'foreground_preempted', tier: 'neon' },
        })
        expect(fgRes).toMatchObject({ outcome: 'ok', text: 'fg-ok' })
      } finally {
        await preemptChannel.close()
      }

      // 4. Propagation through memoryInference -> primaryOrchestrator.consolidateMemory (user-facing 503 message intact + internal diagnostic preserved)
      await withTempDir(async (dir) => {
        using db = openDatabase(':memory:')
        const now = Date.UTC(2026, 11, 13, 12, 0, 0)
        const epoch = randomUUID()
        const sessionId = initializePrimary(db, now)
        const vault = await createReadyVault(dir)

        // Direct memoryInference check
        const reviewObs: FailureDiagnosticEvent[] = []
        await expect(memoryInference({
          channel,
          shutdown,
          vault,
          now: () => now,
          failureObserver: (e) => reviewObs.push(e),
        }, 'hydrogen', 'triage', ['hi'], z.object({ decision: z.string() }), sessionId)).rejects.toMatchObject({
          message: 'memory_model_unavailable',
          diagnostic: { code: 'auth_error', resolvedModel: 'gemini-4-hydrogen', resolvedTier: 'hydrogen' },
        })
        expect(reviewObs).toEqual([
          expect.objectContaining({ source: 'memory_review', code: 'auth_error', sessionId }),
        ])

        // Full primary-orchestrator consolidateMemory 503 boundary check
        const mId = randomUUID()
        insertTimelineMessage(db, { id: mId, sessionId, turnId: null, localId: null, role: 'user', text: 'Always write tests', attachments: [], createdAtMs: now - 1_000 })
        recordHumanMemoryMessage(db, mId)

        const orchFailures: FailureDiagnosticEvent[] = []
        const events = createGatewayEvents()
        const orchShutdown = new AbortController()
        const permissions = createPermissionCoordinator(db, epoch, events, async () => undefined, orchShutdown.signal, 60_000, () => {})
        const budget = createMemoryBudget({
          probe: () => ({ hostMemAvailable: gatewayReserveBytes + 2 * 1024 ** 3, cgroupAvailable: Infinity }),
        })
        const primary = createPrimaryOrchestrator({
          db,
          sessionId,
          epoch,
          events,
          permissions,
          shutdown: orchShutdown.signal,
          desktopAutomationEnabled: false,
          workspace: dir,
          attachments: createAttachmentStore(db, dir),
          executor: { execute: async () => 'completed', close: async () => {} },
          memoryChannel: channel,
          vault,
          budget,
          workerEnabled: false,
          fake: true,
          wakeOutbox: () => {},
          failureObserver: (ev) => orchFailures.push(ev),
        })
        try {
          let thrown: unknown
          try {
            await primary.consolidateMemory()
          } catch (error) {
            thrown = error
          }
          expect(thrown).toBeInstanceOf(WorkbenchError)
          const wbErr = thrown as WorkbenchError
          // User-facing Chinese 503 message MUST stay intact
          expect(wbErr.status).toBe(503)
          expect(wbErr.message).toBe('记忆整理模型不可用')
          // Structured internal diagnostic survived collapse!
          expect(wbErr.diagnostic).toMatchObject({
            code: 'auth_error',
            detail: 'Authentication required',
            resolvedModel: 'gemini-4-hydrogen',
            resolvedTier: 'hydrogen',
            rawErrorCode: 401,
          })
          expect(orchFailures).toEqual(expect.arrayContaining([
            expect.objectContaining({
              source: 'memory_consolidate',
              code: 'auth_error',
              resolvedModel: 'gemini-4-hydrogen',
              resolvedTier: 'hydrogen',
            }),
          ]))
        } finally {
          orchShutdown.abort()
          permissions.close()
          await primary.close()
        }
      })
    })

    it('records structured Router failure causes and resolvedModel/resolvedTier in router_decisions and eval-readback', async () => {
      using db = openDatabase(':memory:')
      const now = Date.UTC(2026, 11, 13, 12, 0, 0)
      const epoch = randomUUID()
      const sessionId = initializePrimary(db, now)
      const events = createGatewayEvents()
      const shutdown = new AbortController()
      const permissions = createPermissionCoordinator(db, epoch, events, async () => undefined, shutdown.signal, 60_000, () => {})
      const steering = createSteerCoordinator({ db, sessionId, epoch, permissions, publish: () => {}, settled: () => {} })

      const failureEvents: FailureDiagnosticEvent[] = []
      let behavior: 'direct_reply' | 'silent_empty' | 'unreleased_acp' | 'acp_error' = 'direct_reply'
      const router = createPrimaryRouter(db, async (input) => {
        input.onResolved?.({
          model: 'gemini-4-neon',
          tier: 'neon',
          resolvedTier: 'neon',
          thoughtLevel: 'medium',
        })
        if (behavior === 'direct_reply') {
          input.text('Direct answer')
          return 'completed'
        }
        if (behavior === 'silent_empty') {
          return 'completed'
        }
        if (behavior === 'unreleased_acp') {
          input.onDiagnostic?.({
            code: 'acp_protocol_error',
            detail: 'router_wire_invalid',
            tier: 'neon',
            resolvedModel: 'gemini-4-neon',
            resolvedTier: 'neon',
            resolvedThoughtLevel: 'medium',
            executorStatus: 'interrupted_unknown',
          })
          return 'interrupted_unknown'
        }
        input.onDiagnostic?.({
          code: 'auth_error',
          detail: 'Authentication required',
          tier: 'neon',
          resolvedModel: 'gemini-4-neon',
          resolvedTier: 'neon',
          resolvedThoughtLevel: 'medium',
          rawErrorCode: 401,
          executorStatus: 'failed',
        })
        return 'failed'
      }, {
        events,
        timeline: () => {},
        publish: () => {},
        settled: () => {},
        steering,
        workerEnabled: false,
        deadlineMs: 40,
        preparationMs: 40,
        failureObserver: (ev) => failureEvents.push(ev),
      })

      try {
        // 1. direct_reply with resolvedModel / resolvedTier
        behavior = 'direct_reply'
        const tDirect = makeRouterTurn(db, sessionId, epoch, 'Hi', now + 10)
        await router.execute(tDirect, shutdown.signal)

        // 2. silent_empty_pending
        behavior = 'silent_empty'
        const tSilent = makeRouterTurn(db, sessionId, epoch, 'Empty?', now + 20)
        await router.execute(tSilent, shutdown.signal)

        // 3. unreleased_delivery with acpDiagnostic
        behavior = 'unreleased_acp'
        const tUnreleased = makeRouterTurn(db, sessionId, epoch, 'Interrupted?', now + 30)
        await router.execute(tUnreleased, shutdown.signal)

        // 4. acp_error (#2 and #3 consecutive failures after unreleased_delivery -> opens circuit at threshold 3!)
        behavior = 'acp_error'
        const tAcpErr = makeRouterTurn(db, sessionId, epoch, 'Auth fail 1?', now + 40)
        await router.execute(tAcpErr, shutdown.signal)
        const tAcpErr2 = makeRouterTurn(db, sessionId, epoch, 'Auth fail 2?', now + 45)
        await router.execute(tAcpErr2, shutdown.signal)

        // 5. circuit_open (next turn immediately blocked by open circuit)
        const tCircuit = makeRouterTurn(db, sessionId, epoch, 'Circuit open?', now + 50)
        await router.execute(tCircuit, shutdown.signal)

        // 6. Fresh routers for watchdog_timeout, prompt_too_large (via real checked(blocks)), and fallback_disabled
        const timeoutRouter = createPrimaryRouter(db, async (input) => {
          await new Promise<void>((resolve) => {
            input.signal.addEventListener('abort', () => resolve(), { once: true })
          })
          return 'cancelled'
        }, {
          events,
          timeline: () => {},
          publish: () => {},
          settled: () => {},
          steering,
          workerEnabled: false,
          deadlineMs: 30,
          preparationMs: 30,
          failureObserver: (ev) => failureEvents.push(ev),
        })
        const tTimeout = makeRouterTurn(db, sessionId, epoch, 'Slow?', now + 60)
        await timeoutRouter.execute(tTimeout, shutdown.signal)

        const tooLargeRouter = createPrimaryRouter(db, async () => 'completed', {
          events,
          ambient: () => [{ type: 'text', text: 'x'.repeat(maxPromptBytes + 1024) }],
          timeline: () => {},
          publish: () => {},
          settled: () => {},
          steering,
          workerEnabled: false,
          failureObserver: (ev) => failureEvents.push(ev),
        })
        const tTooLarge = makeRouterTurn(db, sessionId, epoch, 'Huge?', now + 70)
        await tooLargeRouter.execute(tTooLarge, shutdown.signal)

        const disabledRouter = createPrimaryRouter(db, undefined, {
          events,
          timeline: () => {},
          publish: () => {},
          settled: () => {},
          steering,
          workerEnabled: false,
          failureObserver: (ev) => failureEvents.push(ev),
        })
        const tFallbackDisabled = makeRouterTurn(db, sessionId, epoch, 'No fallback?', now + 80)
        await disabledRouter.execute(tFallbackDisabled, shutdown.signal)

        // Also seed a worker model_arm_attempts + usage_attempts row to verify eval-readback modelExecutions
        const workerAdmitted = admitPrimaryMessage(db, sessionId, { localId: randomUUID(), text: 'Worker turn' }, {
          now: now + 90, runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes,
        })
        if (workerAdmitted.result !== 'created') throw new Error('expected worker turn')
        const workerTask = claimTask(db, sessionId, 'worker', epoch, now + 91)!
        transaction(db, () => {
          recordModelAttempt(db, workerTask, {
            modelId: 'gemini-4-hydrogen',
            thoughtLevel: 'high',
            routingMode: 'auto',
            attemptNo: 1,
          }, 'agy-1.0', now + 92)
          beginModelUsage(db, {
            id: randomUUID(),
            context: { role: 'worker', origin: 'primary_worker', turnId: workerTask.id, productSessionId: sessionId, workerAttemptNo: 1 },
            processId: 'p-w1',
            processGeneration: 1,
            acpSessionId: 'acp-w1',
            providerVersion: 'agy-1.0',
            negotiatedModel: 'gemini-4-hydrogen',
            startedAtMs: now + 92,
          })
        })
        completeTask(db, workerTask, 'completed', now + 93, null, { text: 'done', attachments: [] })

        // Verify readEvaluationAutonomyTraceFromDb readback
        const trace = readEvaluationAutonomyTraceFromDb(db)
        const byTurn = new Map(trace.routerDecisions.map((d) => [d.turnId, d]))

        expect(byTurn.get(tDirect.id)).toMatchObject({
          action: 'direct_reply',
          model: 'gemini-4-neon',
          resolvedModel: 'gemini-4-neon',
          resolvedTier: 'neon',
          resolvedThoughtLevel: 'medium',
        })
        expect(byTurn.get(tSilent.id)).toMatchObject({
          action: 'failed',
          failureCause: 'silent_empty_pending',
          resolvedModel: 'gemini-4-neon',
          resolvedTier: 'neon',
        })
        expect(byTurn.get(tUnreleased.id)).toMatchObject({
          action: 'failed',
          failureCause: 'unreleased_delivery',
          acpDiagnostic: expect.objectContaining({ code: 'acp_protocol_error', detail: 'router_wire_invalid' }),
        })
        expect(byTurn.get(tAcpErr.id)).toMatchObject({
          action: 'failed',
          failureCause: 'acp_error',
          acpDiagnostic: expect.objectContaining({ code: 'auth_error', rawErrorCode: 401 }),
        })
        expect(byTurn.get(tCircuit.id)).toMatchObject({
          action: 'failed',
          failureCause: 'circuit_open',
        })
        expect(byTurn.get(tTimeout.id)).toMatchObject({
          action: 'failed',
          failureCause: 'watchdog_timeout',
        })
        expect(byTurn.get(tTooLarge.id)).toMatchObject({
          action: 'failed',
          failureCause: 'prompt_too_large',
        })
        expect(byTurn.get(tFallbackDisabled.id)).toMatchObject({
          action: 'failed',
          failureCause: 'fallback_disabled',
        })

        expect(trace.modelExecutions).toEqual(expect.arrayContaining([
          expect.objectContaining({
            role: 'worker',
            origin: 'primary_worker',
            turnId: workerTask.id,
            resolvedModel: 'gemini-4-hydrogen',
            resolvedTier: 'hydrogen',
            thoughtLevel: 'high',
            routingMode: 'auto',
          }),
        ]))

        // Verify live failureObserver captured matching primary_router events
        const routerEventCauses = failureEvents
          .filter((ev): ev is Extract<FailureDiagnosticEvent, { source: 'primary_router' }> => ev.source === 'primary_router')
          .map((ev) => ev.cause)
        expect(routerEventCauses).toEqual([
          'silent_empty_pending',
          'unreleased_delivery',
          'acp_error',
          'acp_error',
          'circuit_open',
          'watchdog_timeout',
          'prompt_too_large',
          'fallback_disabled',
        ])
      } finally {
        shutdown.abort()
        permissions.close()
      }
    })
  })

  describe('(d) nonMonotonicAdjustedCount in conversation-import', () => {
    it('reports exact nonMonotonicAdjustedCount in computeShiftedTimeline and ConversationImportRecord (including idempotent reloads)', () => {
      using db = openDatabase(':memory:')
      const base = Date.UTC(2023, 4, 10, 10, 0, 0)

      // Strictly monotonic input -> 0 adjustments
      const clean = computeShiftedTimeline({
        shiftTimestamps: false,
        sessions: [
          {
            timestampMs: base,
            messages: [
              { role: 'user', content: 'First', timestampMs: base },
              { role: 'assistant', content: 'Reply', timestampMs: base + 1000 },
            ],
          },
          {
            timestampMs: base + 60_000,
            messages: [
              { role: 'user', content: 'Second', timestampMs: base + 60_000 },
            ],
          },
        ],
      })
      expect(clean.nonMonotonicAdjustedCount).toBe(0)

      // Non-monotonic input: equal timestamp (+1) AND out-of-order later session (+1) -> exactly 2 adjustments!
      const nonMonoSessions = [
        {
          externalSessionId: 's1',
          timestampMs: base + 50_000,
          messages: [
            { role: 'user' as const, content: 'Msg A', timestampMs: base + 50_000 },
            { role: 'assistant' as const, content: 'Msg B same ts', timestampMs: base + 50_000 },
          ],
        },
        {
          externalSessionId: 's2',
          timestampMs: base + 10_000,
          messages: [
            { role: 'user' as const, content: 'Msg C earlier than s1', timestampMs: base + 10_000 },
            { role: 'assistant' as const, content: 'Msg D monotonic after C', timestampMs: base + 60_000 },
          ],
        },
      ]

      const timeline = computeShiftedTimeline({
        shiftTimestamps: false,
        sessions: nonMonoSessions,
      })
      expect(timeline.nonMonotonicAdjustedCount).toBe(2)
      expect(timeline.messages.map((m) => m.rawTimestampMs)).toEqual([
        base + 50_000,
        base + 50_001,
        base + 50_002,
        base + 60_000,
      ])

      const imported = importConversationHistoryInDb(db, {
        importId: 'non-mono-1',
        shiftTimestamps: false,
        sessions: nonMonoSessions,
      })
      expect(imported.nonMonotonicAdjustedCount).toBe(2)

      // Idempotent reload and listConversationImportsFromDb preserve nonMonotonicAdjustedCount
      const reloaded = importConversationHistoryInDb(db, {
        importId: 'non-mono-1',
        shiftTimestamps: false,
        sessions: nonMonoSessions,
      })
      expect(reloaded.status).toBe('already_imported')
      expect(reloaded.nonMonotonicAdjustedCount).toBe(2)
      expect(listConversationImportsFromDb(db)[0]?.nonMonotonicAdjustedCount).toBe(2)
    })
  })

  describe('end-to-end createGateway wiring via @hachimi/server/product-harness', () => {
    it('wires recallObserver (exact count 1), failureObserver (503 consolidate provenance), and semanticNow/semanticTimeZone through createGateway', async () => {
      await withTempDir(async (dir) => {
        const dbPath = join(dir, 'gateway.sqlite')
        const vaultKeysPath = join(dir, 'vault.keys.json')
        await writeFile(vaultKeysPath, JSON.stringify({
          currentKeyId: 'k1',
          keys: { k1: Buffer.alloc(32, 9).toString('base64') },
        }), { mode: 0o600 })

        const now = Date.UTC(2026, 11, 13, 12, 0, 0)
        const frozenSemanticMs = Date.UTC(2023, 2, 20, 9, 15, 0) // 2023-03-20 09:15 UTC
        const recalls: RecallObservation[] = []
        const failures: FailureDiagnosticEvent[] = []
        let observedPromptBlocks = ''
        const routerSettled = Promise.withResolvers<void>()

        {
          using seedDb = openDatabase(dbPath)
          const primaryId = initializePrimary(seedDb, now)
          importConversationHistoryInDb(seedDb, {
            sessionId: primaryId,
            importId: 'gw-seed-1',
            referenceNowMs: now,
            sessions: [{
              externalSessionId: 's-gw-1',
              title: 'Gateway Recall Test',
              timestampMs: frozenSemanticMs - 86_400_000,
              messages: [
                { role: 'user', content: 'Our staging database codename is CobaltFox.' },
                { role: 'assistant', content: 'Saved CobaltFox.' },
              ],
            }],
          })
        }

        const gateway = await createGateway({
          path: dbPath,
          dataDir: dir,
          token: 'test-owner-token',
          isolated: true,
          routerEnabled: true,
          remindersEnabled: false,
          resetHeartbeat: true,
          vaultKeysPath,
          launch: { executable: process.execPath, args: ['--version'], cwd: dir },
          recallObserver: (obs) => recalls.push(obs),
          failureObserver: (ev) => failures.push(ev),
          semanticNow: () => frozenSemanticMs,
          semanticTimeZone: 'UTC',
          routerModel: async (input) => {
            observedPromptBlocks = (input.context?.blocks ?? [])
              .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
              .map((b) => b.text)
              .join('\n')
            input.onResolved?.({
              model: 'gemini-4-neon',
              tier: 'neon',
              resolvedTier: 'neon',
              thoughtLevel: 'medium',
            })
            await input.tool({
              name: 'recall_context',
              callId: 'gw-recall-1',
              input: { query: 'CobaltFox' },
            })
            input.text('The staging database codename is CobaltFox.')
            routerSettled.resolve()
            return 'completed'
          },
        })

        try {
          // 1. Unconfigured memory coordinator 503 preserves user-facing Chinese message + emits structured diagnostic
          let consolidateErr: unknown
          try {
            await gateway.workbench.consolidateMemory()
          } catch (error) {
            consolidateErr = error
          }
          expect(consolidateErr).toBeInstanceOf(WorkbenchError)
          expect((consolidateErr as WorkbenchError).status).toBe(503)
          expect((consolidateErr as WorkbenchError).message).toBe('记忆整理模型不可用')
          expect((consolidateErr as WorkbenchError).diagnostic).toMatchObject({
            code: 'model_unavailable',
            detail: 'memory_coordinator_unconfigured',
          })
          expect(failures).toEqual(expect.arrayContaining([
            expect.objectContaining({ source: 'memory_consolidate', code: 'model_unavailable' }),
          ]))

          // 2. Post a primary message -> Router sees frozen semanticNow/UTC in dynamic envelope and counts recall_context === 1!
          gateway.workbench.post({ localId: 'gw-m1', text: 'What is our staging database codename?' })
          await routerSettled.promise
          await expect.poll(() => gateway.workbench.tasks(10, 0).tasks.every((t) => t.executionStatus === 'completed')).toBe(true)

          expect(observedPromptBlocks).toContain('当前时间：2023-03-20 09:15（UTC）。')
          expect(recalls).toHaveLength(1)
          expect(recalls[0]).toMatchObject({
            caller: 'router',
            toolName: 'recall_context',
            mode: 'query',
            outcome: 'ok',
            resultCount: 1,
          })
          // Also verify readEvaluationAutonomyTrace readback on the live gateway DB
          await gateway.close()
          using verifyDb = openDatabase(dbPath)
          const trace = readEvaluationAutonomyTraceFromDb(verifyDb)
          expect(trace.routerDecisions).toEqual(expect.arrayContaining([
            expect.objectContaining({
              action: 'direct_reply',
              resolvedModel: 'gemini-4-neon',
              resolvedTier: 'neon',
              resolvedThoughtLevel: 'medium',
            }),
          ]))
        } finally {
          await gateway.close()
        }
      })
    })

    it('threads non-UTC semanticTimeZone from createGateway through broker to Router recall_context entries and pointer readback', async () => {
      await withTempDir(async (dir) => {
        const dbPath = join(dir, 'gateway-tz.sqlite')
        const vaultKeysPath = join(dir, 'vault-tz.keys.json')
        await writeFile(vaultKeysPath, JSON.stringify({
          currentKeyId: 'k1',
          keys: { k1: Buffer.alloc(32, 11).toString('base64') },
        }), { mode: 0o600 })

        const now = Date.UTC(2026, 11, 13, 12, 0, 0)
        // 2023-03-12 07:30 UTC -> America/Los_Angeles (PST, UTC-8) is 2023-03-11 23:30!
        const boundaryMsgMs = Date.UTC(2023, 2, 12, 7, 30, 0)
        const routerSettled = Promise.withResolvers<void>()
        let recallEntry = ''
        let pointerOccurredAt: string | undefined

        {
          using seedDb = openDatabase(dbPath)
          const primaryId = initializePrimary(seedDb, now)
          importConversationHistoryInDb(seedDb, {
            sessionId: primaryId,
            importId: 'gw-tz-seed',
            referenceNowMs: now,
            shiftTimestamps: false,
            sessions: [{
              externalSessionId: 's-gw-tz',
              title: 'Gateway TZ Test',
              timestampMs: boundaryMsgMs,
              messages: [
                { role: 'user', content: 'Our Pacific codename is RedwoodOwl.' },
                { role: 'assistant', content: 'Noted RedwoodOwl.' },
              ],
            }],
          })
        }

        const gateway = await createGateway({
          path: dbPath,
          dataDir: dir,
          token: 'test-owner-token',
          isolated: true,
          routerEnabled: true,
          remindersEnabled: false,
          resetHeartbeat: true,
          vaultKeysPath,
          launch: { executable: process.execPath, args: ['--version'], cwd: dir },
          semanticNow: () => Date.UTC(2023, 2, 15, 12, 0, 0),
          semanticTimeZone: 'America/Los_Angeles',
          routerModel: async (input) => {
            const queryResult = await input.tool({
              name: 'recall_context',
              callId: 'gw-tz-query',
              input: { query: 'RedwoodOwl' },
            }) as { entries?: string[]; pointers?: Array<{ pointer: unknown }> }
            recallEntry = queryResult.entries?.[0] ?? ''
            const pointer = queryResult.pointers?.[0]?.pointer
            const ptrResult = await input.tool({
              name: 'recall_context',
              callId: 'gw-tz-ptr',
              input: { pointer },
            }) as { occurredAt?: string }
            pointerOccurredAt = ptrResult.occurredAt
            input.text('RedwoodOwl was discussed on 2023-03-11.')
            routerSettled.resolve()
            return 'completed'
          },
        })

        try {
          gateway.workbench.post({ localId: 'gw-tz-m1', text: 'When did we mention RedwoodOwl?' })
          await routerSettled.promise
          await expect.poll(() => gateway.workbench.tasks(10, 0).tasks.every((t) => t.executionStatus === 'completed')).toBe(true)

          expect(recallEntry).toContain('occurredAt: 2023-03-11')
          expect(recallEntry).not.toContain('occurred_at_ms')
          expect(pointerOccurredAt).toBe('2023-03-11')
        } finally {
          await gateway.close()
        }
      })
    })
  })
})
