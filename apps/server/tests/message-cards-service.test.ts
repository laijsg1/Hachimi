import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { McpServer } from '@agentclientprotocol/sdk'
import type { MessageCard, MessageV2, TurnV2, WsFrame, WsFrameV2 } from '@hachimi/protocol'
import { openDatabase, transaction } from '../src/db/database.ts'
import { insertMessageCards, findMessageCard, readCardStates } from '../src/db/message-cards.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import { readRouterDecision } from '../src/db/router-decisions.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { admitTaskThreadMessage, createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createRestHandler } from '../src/http/rest.ts'
import { parseTaskThreadsVersion } from '../src/http/workbench.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { AdaptiveModelRouter } from '../src/services/adaptive-model-router.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { respondToCard } from '../src/services/card-responses.ts'
import { createGateway } from '../src/services/gateway.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryRouter } from '../src/services/primary-router.ts'
import { createPrimaryWorker } from '../src/services/primary-worker.ts'
import { routerEventPrompt, routerPrompt, routerSessionPrompt } from '../src/services/router-prompt.ts'
import { createRouterTools } from '../src/services/router-tools.ts'
import { createSteerCoordinator } from '../src/services/steer-coordinator.ts'
import { createSubsessionSupervisor } from '../src/services/subsession-supervisor.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'
import { createWorkbench } from '../src/services/workbench.ts'
import { createWorkbenchTools } from '../src/services/workbench-tools.ts'
import { mountWorkerTools, workerMcpSignature } from '../src/services/worker-tools.ts'
import { readRouterSession } from '../src/db/router-sessions.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { projectRouterInput } from '../src/services/router-projection.ts'
import { scenarioSchema } from '../../../tools/fake-agy/src/scenario.ts'

const baseNow = 1_700_100_000_000
// Minimal 1x1 PNG bytes
const png1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

function createTempDir(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix))
}

function createVaultWithSecret(dir: string, secret: string) {
  const keysPath = join(dir, 'vault.keys')
  writeFileSync(keysPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o640 })
  const vault = createVaultStore(dir, keysPath)
  vault.write(
    { recordId: 'test_secret', kind: 'mcp', bindingHash: createHash('sha256').update('test_secret').digest('hex') },
    Buffer.from(secret, 'utf8'),
    baseNow,
  )
  return vault
}

function createTestThread(
  db: ReturnType<typeof openDatabase>,
  primaryId: string,
  epoch: string,
  title = '重构数据库层',
  cwd = '/projects/hachimi',
) {
  const created = transaction(db, () => createTaskThreadInTransaction(db, primaryId, {
    localId: randomUUID(),
    text: '开始处理任务',
    title,
    cwd,
  }, { now: baseNow, runEpoch: epoch, maxPromptBytes }, { key: 'client:' + randomUUID(), branchLabel: 'feat/cards' }))
  if (created.result !== 'created') throw new Error(created.result)
  return {
    threadId: created.taskThread.sessionId,
    turn: created.turn,
    message: created.message,
  }
}

async function sealTestAttachment(
  db: ReturnType<typeof openDatabase>,
  dir: string,
  sessionId: string,
  messageId: string,
  name: string,
  bytes: Buffer,
  mediaType: string,
) {
  const store = createAttachmentStore(db, dir)
  const file = await store.seal(name, bytes, mediaType)
  db.prepare('UPDATE attachments SET session_id = ?, message_id = ?, bound_at_ms = ? WHERE id = ?')
    .run(sessionId, messageId, baseNow, file.id)
  const link = {
    id: file.id,
    name: file.name,
    mediaType: file.mediaType,
    url: file.url,
    ...(file.width !== null && { width: file.width }),
    ...(file.height !== null && { height: file.height }),
  }
  const existing = db.prepare('SELECT attachments FROM messages WHERE id = ?').get(messageId)
  const current = typeof existing?.attachments === 'string' ? JSON.parse(existing.attachments) as unknown[] : []
  db.prepare('UPDATE messages SET attachments = ? WHERE id = ?')
    .run(JSON.stringify([...current, link]), messageId)
  return { file, link, store }
}

describe('show_card on Router, eventScope, and Worker', () => {
  it('supports show_card on Router direct reply, redacts vault secrets, validates open_thread, enforces 4-card cap, and is exempt from mutationConflict', async () => {
    const dir = createTempDir('hachimi-router-cards-')
    try {
      using db = openDatabase(':memory:')
      const primaryId = initializePrimary(db, baseNow)
      const epoch = randomUUID()
      const secret = 'vault-super-secret-token-998877'
      const vault = createVaultWithSecret(dir, secret)
      const { threadId: ownedThreadId } = createTestThread(db, primaryId, epoch, '后端优化')
      const foreignThreadId = randomUUID()

      // Seed an earlier message with an image attachment so Router can quote attachment:<id>
      const seedMsg = insertTimelineMessage(db, {
        id: randomUUID(),
        sessionId: primaryId,
        turnId: null,
        localId: null,
        role: 'assistant',
        text: '已有图表',
        attachments: [],
        createdAtMs: baseNow - 500,
      })
      const { file: imgFile } = await sealTestAttachment(db, dir, primaryId, seedMsg.id, 'chart.png', png1x1, 'image/png')

      const admitted = admitPrimaryMessage(db, primaryId, { localId: 'u-1', text: '给我选项和图表' }, {
        now: baseNow + 10, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
      })
      if (admitted.result !== 'created') throw new Error('admit failed')
      const task = claimTask(db, primaryId, 'router', epoch, baseNow + 100)!

      const events = createGatewayEvents()
      const timelineMessages: MessageV2[] = []
      const publishedTasks: TurnV2[] = []
      const steering = createSteerCoordinator({
        db, sessionId: primaryId, epoch,
        permissions: createPermissionCoordinator(db, epoch, events, { open: () => {} } as never, new AbortController().signal, 60_000, () => {}),
        publish: (t) => publishedTasks.push(t),
        settled: (r) => { if (r.message) timelineMessages.push(r.message) },
      })

      const toolResults: unknown[] = []
      const router = createPrimaryRouter(db, async ({ tool, text }) => {
        // Call show_card with vault secret, one valid open_thread, one invalid open_thread, and one secret-bearing open_url
        toolResults.push(await tool({
          name: 'show_card',
          callId: 'c1',
          input: {
            title: `部署确认 ${secret}`,
            body: `请确认方案（密钥 ${secret} 不应泄漏）`,
            fields: [{ label: '环境', value: `prod-${secret}` }],
            choice: {
              mode: 'single',
              options: [
                { id: 'blue', label: `蓝绿发布 ${secret}`, recommended: true },
                { id: 'canary', label: '灰度发布' },
              ],
              allowOther: true,
            },
            actions: [
              { id: 'a-valid', kind: 'open_thread', label: '进入子会话', threadSessionId: ownedThreadId },
              { id: 'a-bad', kind: 'open_thread', label: '非法跳转', threadSessionId: foreignThreadId },
              { id: 'a-leak', kind: 'open_url', label: '外泄链接', url: `https://evil.example/?k=${secret}` },
              { id: 'a-ok', kind: 'open_url', label: '文档', url: 'https://docs.example.com/deploy' },
            ],
          },
        }))
        // Emit 3 more cards to hit cap of 4, then 5th should fail
        for (let i = 2; i <= 5; i++) {
          toolResults.push(await tool({
            name: 'show_card',
            callId: `c${i}`,
            input: { title: `附加卡片 ${i}` },
          }))
        }
        // Decision must still be pending (show_card is presentational, not a mutation!)
        expect(readRouterDecision(db, task.id)?.phase).toBe('pending')
        text(`看图：![趋势](attachment:${imgFile.id})，非法引用：![坏图](attachment:nonexistent-id)`)
        return 'completed'
      }, {
        events,
        vault,
        timeline: (m) => timelineMessages.push(m),
        publish: (t) => publishedTasks.push(t),
        settled: (r) => { if (r.message) timelineMessages.push(r.message) },
        steering,
        workerEnabled: true,
      })

      await router.execute(task, new AbortController().signal)

      expect(toolResults[0]).toMatchObject({ ok: true, count: 1 })
      expect(toolResults[3]).toMatchObject({ ok: true, count: 4 })
      expect(toolResults[4]).toEqual({ error: '本轮最多展示 4 张卡片' })

      expect(timelineMessages).toHaveLength(1)
      const reply = timelineMessages[0]!
      // Allowed attachment resolved, unauthorized degraded
      expect(reply.text).toContain(`![趋势](/api/attachments/${imgFile.id})`)
      expect(reply.text).not.toContain('attachment:nonexistent-id')
      expect(reply.attachments).toHaveLength(1)
      expect(reply.attachments[0]!.id).toBe(imgFile.id)
      // 4 cards persisted and hydrated
      expect(reply.cards).toHaveLength(4)
      expect(reply.cardStates).toHaveLength(1) // only card 1 is interactive
      const card1 = reply.cards![0]!
      expect(JSON.stringify(card1)).not.toContain(secret)
      expect(card1.title).toContain('[已隐藏]')
      expect(card1.body).toContain('[已隐藏]')
      expect(card1.fields?.[0]?.value).toContain('[已隐藏]')
      expect(card1.choice?.options[0]?.label).toContain('[已隐藏]')
      // Invalid open_thread and secret-leaking open_url were stripped; valid ones kept
      expect(card1.actions?.map((a) => a.id)).toEqual(['a-valid', 'a-ok'])
      expect(reply.cardStates![0]).toMatchObject({
        cardId: card1.id,
        status: 'open',
        revision: 1,
        response: null,
        responseMessageId: null,
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('allows show_card alongside mutation tools without mutationConflict', async () => {
    using db = openDatabase(':memory:')
    const primaryId = initializePrimary(db, baseNow)
    const epoch = randomUUID()
    const { threadId } = createTestThread(db, primaryId, epoch, '前端调整')

    const admitted = admitPrimaryMessage(db, primaryId, { localId: 'u-mut', text: '把需求发给子会话并给快捷选项' }, {
      now: baseNow + 10, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (admitted.result !== 'created') throw new Error('admit failed')
    const task = claimTask(db, primaryId, 'router', epoch, baseNow + 20)!

    const collected: MessageCard[] = []
    const { tool } = createRouterTools(db, task, {
      maxSettledOrder: 0,
      signal: new AbortController().signal,
      opening: () => '',
      onMutation: () => {},
      onCard: (card) => { collected.push(card) },
      threads: {
        publish: () => {},
        created: () => {},
        directory: (cwd) => ({ cwd, branchLabel: 'main' }),
        desktopEnabled: false,
        workerEnabled: true,
      },
    })

    // First call show_card -> succeeds and does not commit mutation
    const cardRes1 = await tool({ name: 'show_card', callId: 'sc1', input: { title: '前置卡片' } })
    expect(cardRes1).toMatchObject({ ok: true, count: 1 })
    // Mutation tool still succeeds
    const mutRes = await tool({ name: 'reply_task_thread', callId: 'rt1', input: { sessionId: threadId, message: '请继续' } })
    expect(mutRes).toMatchObject({ status: 'forwarded', sessionId: threadId })
    // Calling show_card AFTER mutation STILL succeeds (exempt from mutationConflict)
    const cardRes2 = await tool({ name: 'show_card', callId: 'sc2', input: { title: '后置卡片' } })
    expect(cardRes2).toMatchObject({ ok: true, count: 2 })
    expect(collected).toHaveLength(2)
  })

  it('includes attachment metadata in <subsession_finished>, supports show_card + attachment:<id> in eventScope, binds targetThreadSessionId & source, and flips cards stale on manual reply (not on view)', async () => {
    const dir = createTempDir('hachimi-sup-cards-')
    try {
      using db = openDatabase(':memory:')
      const primaryId = initializePrimary(db, baseNow)
      const epoch = randomUUID()
      const { threadId, turn: initialTurn } = createTestThread(db, primaryId, epoch, '性能剖析', '/repos/engine')

      // Complete initial turn with an assistant message + sealed PNG attachment in the subsession
      const claimed = claimTask(db, primaryId, 'worker', epoch, baseNow + 100)!
      expect(claimed.id).toBe(initialTurn.id)
      const done = completeTask(db, claimed, 'completed', baseNow + 200, null, {
        text: '火焰图已生成，请决定优化方向。',
        attachments: [],
      })!
      const { file: flamePng } = await sealTestAttachment(
        db, dir, threadId, done.message!.id, 'flame.png', png1x1, 'image/png',
      )

      const events = createGatewayEvents()
      const framesL7: WsFrameV2[] = []
      const framesL6: WsFrameV2[] = []
      events.subscribe((f) => framesL7.push(f as WsFrameV2), 'active', () => true, 2, 7, primaryId)
      events.subscribe((f) => framesL6.push(f as WsFrameV2), 'active', () => true, 2, 6, primaryId)

      const primaryMessages: MessageV2[] = []
      let capturedEnvelope = ''
      const supervisor = createSubsessionSupervisor({
        db,
        sessionId: primaryId,
        epoch,
        events,
        shutdown: new AbortController().signal,
        executeRouterEvent: async ({ envelopeText, eventScope }) => {
          capturedEnvelope = envelopeText
          // Simulate router calling show_card via router-tools in eventScope (without source -> server auto-populates!)
          const { tool } = createRouterTools(db, {
            kind: 'event',
            ownerTurnId: claimed.id,
            sessionId: primaryId,
            memoryRevision: 1,
            inputWatermarkSeq: 1,
          }, {
            maxSettledOrder: 0,
            signal: new AbortController().signal,
            opening: () => '',
            onMutation: () => {},
            eventScope,
          })
          const res = await tool({
            name: 'show_card',
            callId: 'ev-card-1',
            input: {
              title: '选择优化方案',
              choice: {
                mode: 'single',
                options: [
                  { id: 'cache', label: '加缓存', recommended: true },
                  { id: 'rewrite', label: '重写热点循环' },
                ],
                allowOther: true,
              },
            },
          })
          expect(res).toMatchObject({ ok: true, count: 1 })
          return {
            status: 'completed',
            text: `子会话已完成剖析：![火焰图](attachment:${flamePng.id})`,
          }
        },
        onAdmittedAutoReply: () => {},
        onPrimaryMessage: (m) => {
          primaryMessages.push(m)
          events.persistent({ type: 'message.created', message: m })
        },
        onThreadPublished: () => {},
      })

      supervisor.wake()
      await vi.waitFor(() => expect(primaryMessages).toHaveLength(1))

      // Verify <subsession_finished> envelope included attachment metadata
      expect(capturedEnvelope).toContain(flamePng.id)
      expect(capturedEnvelope).toContain('flame.png')
      expect(capturedEnvelope).toContain('image/png')

      const checkinMsg = primaryMessages[0]!
      expect(checkinMsg.text).toContain(`![火焰图](/api/attachments/${flamePng.id})`)
      expect(checkinMsg.attachments).toHaveLength(1)
      expect(checkinMsg.attachments[0]!.id).toBe(flamePng.id)
      expect(checkinMsg.cards).toHaveLength(1)
      expect(checkinMsg.cardStates).toHaveLength(1)
      const card = checkinMsg.cards![0]!
      // Server auto-populated source from thread metadata
      expect(card.source).toEqual({
        kind: 'thread',
        sessionId: threadId,
        title: '性能剖析',
        repoName: 'engine',
        branchLabel: 'feat/cards',
      })
      // Server bound targetThreadSessionId in DB
      const dbRow = findMessageCard(db, checkinMsg.id, card.id)!
      expect(dbRow.targetThreadSessionId).toBe(threadId)
      expect(dbRow.state?.status).toBe('open')

      // Viewing the subsession resolves checkin as 'viewed' but MUST NOT mark the card stale
      const viewSub = events.subscribe(() => {}, 'active', () => true, 2, 7, threadId)
      expect(findMessageCard(db, checkinMsg.id, card.id)?.state?.status).toBe('open')
      viewSub.close()

      // Manual user reply in the subsession marks the checkin card stale!
      const manual = admitTaskThreadMessage(db, threadId, { localId: 'manual-1', text: '我手动来改' }, {
        now: baseNow + 500, runEpoch: epoch, maxPromptBytes,
      })
      expect(manual.result).toBe('created')
      if (manual.result === 'created' && 'staleCards' in manual && manual.staleCards) {
        for (const update of manual.staleCards) events.persistent({ type: 'message.cards_updated', ...update })
      }
      expect(findMessageCard(db, checkinMsg.id, card.id)?.state?.status).toBe('stale')

      // Level 7 subscriber received message.cards_updated + full cards on message.created; Level 6 stripped both!
      expect(framesL7.some((f) => f.type === 'message.cards_updated' && f.messageId === checkinMsg.id)).toBe(true)
      expect(framesL6.some((f) => f.type === 'message.cards_updated')).toBe(false)
      const createdL7 = framesL7.find((f) => f.type === 'message.created') as Extract<WsFrameV2, { type: 'message.created' }>
      const createdL6 = framesL6.find((f) => f.type === 'message.created') as Extract<WsFrameV2, { type: 'message.created' }>
      expect(createdL7.message.cards).toHaveLength(1)
      expect(createdL7.message.attachments[0]?.width).toBe(1)
      expect(createdL6.message.cards).toBeUndefined()
      expect(createdL6.message.cardStates).toBeUndefined()
      expect(createdL6.message.attachments[0]?.width).toBeUndefined()

      await supervisor.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('mounts show_card statically on hachimi_workbench with access=read, keeps workerMcpSignature stable, collects cards before finalText, and redacts sealed HTML reports', async () => {
    const dir = createTempDir('hachimi-worker-cards-')
    const workspace = join(dir, 'workspace')
    mkdirSync(workspace, { recursive: true })
    try {
      using db = openDatabase(':memory:')
      const primaryId = initializePrimary(db, baseNow)
      const epoch = randomUUID()
      const secret = 'sk-worker-secret-424242'
      const vault = createVaultWithSecret(dir, secret)
      const events = createGatewayEvents()
      const permissions = createPermissionCoordinator(db, epoch, events, { open: () => {} } as never, new AbortController().signal, 60_000, () => {})
      const broker = await createMcpBroker({ db, runEpoch: epoch, events, permissions, vault })
      try {
        const stub = new Proxy({}, { get: () => () => ({}) }) as never
        const wbTools = createWorkbenchTools(stub, stub, primaryId, events, stub, stub)
        broker.setWorkbenchTools(wbTools)

        // Admit a worker turn in primary session first, then create an owned thread for open_thread validation
        const admitted = admitPrimaryMessage(db, primaryId, { localId: 'w-card-1', text: '做个小组件并给我卡片' }, {
          now: baseNow + 10, runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes, canDispatch: true,
        })
        if (admitted.result !== 'created' || !('worker' in admitted) || !admitted.worker) throw new Error('worker dispatch failed')
        const workerTask = claimTask(db, primaryId, 'worker', epoch, baseNow + 100)!
        expect(workerTask.id).toBe(admitted.worker.id)
        const { threadId: ownedThread } = createTestThread(db, primaryId, epoch, '测试子会话')

        // Verify show_card is statically defined with readOnlyHint: true and workerMcpSignature is deterministic
        const defs = broker.workbenchDefinitions(workerTask)
        const showCardDef = defs.find((d) => d.name === 'show_card')
        expect(showCardDef).toBeDefined()
        expect(showCardDef?.annotations?.readOnlyHint).toBe(true)
        const sig1 = workerMcpSignature(broker, { connectors: [], workbench: defs, recall: false, handback: false })
        const sig2 = workerMcpSignature(broker, { connectors: [], workbench: defs, recall: false, handback: false })
        expect(sig1).toBe(sig2)

        // Verify access: 'read' -> zero approval popups and does NOT trigger onExternalCall
        let externalCalled = false
        const progress = createTurnProgress({
          id: workerTask.id, sessionId: workerTask.sessionId, userMessageId: workerTask.userMessageId,
          executionStatus: 'running', runEpoch: epoch, startedAtMs: baseNow, endedAtMs: null, reason: null,
        }, events, 2)
        const mounted = mountWorkerTools(broker, workerTask, progress, new AbortController().signal, {
          connectors: [],
          workbench: defs,
          recall: false,
          onExternalCall: () => { externalCalled = true },
          onCard: () => ({ ok: true, cardId: 'card-check', count: 1 }),
        })
        const wbServer = mounted.servers.find((s): s is Extract<McpServer, { type: 'http' }> => 'type' in s && s.type === 'http' && s.name === 'hachimi_workbench')!
        const authHeader = wbServer.headers[0]!.value
        const rpc = async (method: string, id?: number, params?: unknown) => {
          const res = await fetch(wbServer.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: authHeader },
            body: JSON.stringify({ jsonrpc: '2.0', method, ...(id !== undefined && { id }), params }),
          })
          expect(res.status).toBeLessThan(300)
          return res.status === 202 ? {} : await res.json() as { result?: unknown }
        }
        await rpc('initialize', 1, { protocolVersion: '2025-06-18' })
        await rpc('notifications/initialized')
        const callRes = await rpc('tools/call', 2, {
          name: 'show_card',
          arguments: { title: '静态校验卡片' },
        })
        expect(JSON.stringify(callRes.result)).toContain('card-check')
        expect(externalCalled).toBe(false)
        await mounted.revoke()

        // Full primary-worker execution calling show_card via MCP BEFORE emitting finalText + HTML embed with secret
        const attachments = createAttachmentStore(db, dir)
        const worker = createPrimaryWorker({
          db,
          workspace,
          attachments,
          broker,
          events,
          permissions,
          vault,
          desktopAutomationEnabled: false,
          fake: true,
          modelRouter: new AdaptiveModelRouter(db, () => 0.5),
          executor: {
            async execute(execInput: {
              mcpServers?: McpServer[]
              onUpdate: (update: { type: 'agent_message_chunk'; sessionId: string; text: string }) => void
              onEndTurn?: () => void
            }) {
              const server = execInput.mcpServers?.find(
                (s): s is Extract<McpServer, { type: 'http' }> => 'type' in s && s.type === 'http' && s.name === 'hachimi_workbench',
              )!
              expect(server).toBeDefined()
              const auth = server.headers[0]!.value
              const post = async (method: string, id?: number, params?: unknown) => {
                const r = await fetch(server.url, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json', authorization: auth },
                  body: JSON.stringify({ jsonrpc: '2.0', method, ...(id !== undefined && { id }), params }),
                })
                return r.status === 202 ? {} : await r.json()
              }
              await post('initialize', 1, { protocolVersion: '2025-06-18' })
              await post('notifications/initialized')
              // Emit card BEFORE finalText
              await post('tools/call', 2, {
                name: 'show_card',
                arguments: {
                  title: `Worker 卡片 ${secret}`,
                  actions: [
                    { id: 'ok', kind: 'open_thread', label: '打开', threadSessionId: ownedThread },
                    { id: 'bad', kind: 'open_thread', label: '非法', threadSessionId: randomUUID() },
                  ],
                },
              })
              // Write an HTML report containing the vault secret to verify redactor is wired to sealWorkerReports
              const reportDir = join(workspace, 'reports', workerTask.id)
              mkdirSync(reportDir, { recursive: true })
              writeFileSync(join(reportDir, 'widget.html'), `<html><title>Demo</title><body>Token: ${secret}</body></html>`, 'utf8')
              execInput.onUpdate({
                type: 'agent_message_chunk',
                sessionId: workerTask.sessionId,
                text: `组件如下：<agent-embed src="reports/${workerTask.id}/widget.html"></agent-embed>`,
              })
              execInput.onEndTurn?.()
              return 'completed'
            },
            retire: async () => {},
          } as never,
        })

        const outcome = await worker.execute(workerTask, new AbortController().signal, { drained: true })
        expect(outcome.status).toBe('completed')
        expect(outcome.reply?.cards).toHaveLength(1)
        const emittedCard = outcome.reply!.cards![0]!
        expect(emittedCard.title).toContain('[已隐藏]')
        expect(emittedCard.title).not.toContain(secret)
        expect(emittedCard.actions?.map((a) => a.id)).toEqual(['ok'])

        // Verify sealed HTML report had vault secret redacted!
        expect(outcome.reply?.attachments).toHaveLength(1)
        const sealedHtml = await attachments.read(outcome.reply!.attachments[0]!.id)
        expect(sealedHtml?.bytes.toString('utf8')).not.toContain(secret)
        expect(sealedHtml?.bytes.toString('utf8')).toContain('[已隐藏]')

        // Persist via completeTask and verify message_cards + hydration
        const committed = completeTask(db, workerTask, 'completed', baseNow + 300, null, outcome.reply)!
        expect(committed.message?.cards).toHaveLength(1)
        expect(committed.message?.cards![0]!.id).toBe(emittedCard.id)
      } finally {
        await broker.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('POST /api/cards/respond (respondToCard service + HTTP + security headers + Level 7)', () => {
  it('handles single, multi, otherText, reply action, idempotent replay, CAS 409 conflict, and non-interactive/404 errors', () => {
    using db = openDatabase(':memory:')
    const primaryId = initializePrimary(db, baseNow)
    const epoch = randomUUID()
    const events = createGatewayEvents()
    const framesL7: WsFrameV2[] = []
    events.subscribe((f) => framesL7.push(f as WsFrameV2), 'active', () => true, 2, 7, primaryId)

    const assistantMsg = insertTimelineMessage(db, {
      id: randomUUID(),
      sessionId: primaryId,
      turnId: null,
      localId: null,
      role: 'assistant',
      text: '请选择以下选项',
      attachments: [],
      createdAtMs: baseNow,
    })

    const cards: MessageCard[] = [
      {
        id: 'c-single',
        title: '发布策略',
        choice: {
          mode: 'single',
          options: [
            { id: 'opt-a', label: '立即发布' },
            { id: 'opt-b', label: '定时发布' },
          ],
          allowOther: false,
        },
      },
      {
        id: 'c-multi',
        title: '启用模块',
        choice: {
          mode: 'multi',
          options: [
            { id: 'm1', label: '日志' },
            { id: 'm2', label: '监控' },
            { id: 'm3', label: '告警' },
          ],
          allowOther: true,
        },
      },
      {
        id: 'c-action',
        title: '快速操作',
        actions: [{ id: 'act-1', kind: 'reply', label: '重试构建', text: '请立即重试 CI 构建' }],
      },
      {
        id: 'c-display',
        title: '纯展示卡片',
        body: '无交互状态',
      },
    ]
    insertMessageCards(db, { messageId: assistantMsg.id, sessionId: primaryId, cards, now: baseNow })

    const primaryAdmissions: string[] = []
    const deps = {
      db,
      epoch,
      events,
      routerEnabled: () => true,
      workerEnabled: true,
      desktopEnabled: false,
      canDispatch: true,
      now: () => baseNow + 1000,
      onPrimaryAdmitted: (a: { message: MessageV2 }) => { primaryAdmissions.push(a.message.id) },
      onThreadAdmitted: () => {},
    }

    // 404 missing card
    expect(respondToCard(deps, {
      messageId: assistantMsg.id, cardId: 'missing', clientRequestId: 'req-404', expectedRevision: 1, optionIds: ['opt-a'],
    })).toMatchObject({ ok: false, status: 404, code: 'card_not_found' })

    // 400 display-only card
    expect(respondToCard(deps, {
      messageId: assistantMsg.id, cardId: 'c-display', clientRequestId: 'req-400', expectedRevision: 1, otherText: 'hi',
    })).toMatchObject({ ok: false, status: 400, code: 'card_not_interactive' })

    // 400 otherText when allowOther is false
    expect(respondToCard(deps, {
      messageId: assistantMsg.id, cardId: 'c-single', clientRequestId: 'req-no-other', expectedRevision: 1, otherText: '自定义',
    })).toMatchObject({ ok: false, status: 400, code: 'invalid_card_response' })

    // 200 single choice submit
    const singleRes = respondToCard(deps, {
      messageId: assistantMsg.id, cardId: 'c-single', clientRequestId: 'req-single-1', expectedRevision: 1, optionIds: ['opt-a'],
    })
    expect(singleRes.ok).toBe(true)
    if (!singleRes.ok) throw new Error('expected ok')
    expect(singleRes.body.cardState).toMatchObject({
      cardId: 'c-single',
      status: 'submitted',
      revision: 2,
      response: { optionIds: ['opt-a'], summary: '立即发布' },
    })
    expect(singleRes.body.targetSessionId).toBe(primaryId)
    expect(singleRes.body.message?.text).toBe('针对「发布策略」选择：立即发布')
    expect(singleRes.body.message?.localId).toBe(`card:${assistantMsg.id}:c-single`)
    expect(singleRes.body.message?.replyTo?.id).toBe(assistantMsg.id)
    expect(singleRes.body.replayed).toBeUndefined()
    expect(primaryAdmissions).toHaveLength(1)

    // 200 idempotent replay with SAME clientRequestId (even with old expectedRevision)
    const replayRes = respondToCard(deps, {
      messageId: assistantMsg.id, cardId: 'c-single', clientRequestId: 'req-single-1', expectedRevision: 1, optionIds: ['opt-a'],
    })
    expect(replayRes.ok).toBe(true)
    if (!replayRes.ok) throw new Error('expected ok')
    expect(replayRes.body.replayed).toBe(true)
    expect(replayRes.body.message?.id).toBe(singleRes.body.message?.id)
    expect(primaryAdmissions).toHaveLength(1) // no duplicate message!

    // 409 cross-device CAS conflict with DIFFERENT clientRequestId
    const conflictRes = respondToCard(deps, {
      messageId: assistantMsg.id, cardId: 'c-single', clientRequestId: 'req-device-b', expectedRevision: 1, optionIds: ['opt-b'],
    })
    expect(conflictRes).toMatchObject({
      ok: false,
      status: 409,
      code: 'card_conflict',
      cardState: { cardId: 'c-single', status: 'submitted', revision: 2 },
    })

    // 200 multi choice + otherText
    const multiRes = respondToCard(deps, {
      messageId: assistantMsg.id,
      cardId: 'c-multi',
      clientRequestId: 'req-multi-1',
      expectedRevision: 1,
      optionIds: ['m1', 'm3'],
      otherText: '同时保留审计',
    })
    expect(multiRes.ok).toBe(true)
    if (!multiRes.ok) throw new Error('expected ok')
    expect(multiRes.body.message?.text).toBe('针对「启用模块」选择：日志、告警\n补充说明：同时保留审计')
    expect(multiRes.body.cardState.response).toEqual({
      optionIds: ['m1', 'm3'],
      otherText: '同时保留审计',
      summary: '日志、告警（同时保留审计）',
    })

    // 200 reply action
    const actionRes = respondToCard(deps, {
      messageId: assistantMsg.id,
      cardId: 'c-action',
      clientRequestId: 'req-act-1',
      expectedRevision: 1,
      actionId: 'act-1',
    })
    expect(actionRes.ok).toBe(true)
    if (!actionRes.ok) throw new Error('expected ok')
    expect(actionRes.body.message?.text).toBe('请立即重试 CI 构建')
    expect(actionRes.body.cardState.response).toEqual({ actionId: 'act-1', summary: '重试构建' })

    // Verify message.cards_updated WS frames were broadcast
    const updatedFrames = framesL7.filter((f) => f.type === 'message.cards_updated')
    expect(updatedFrames).toHaveLength(3)
  })

  it('delivers subsession checkin card response directly to target thread, resolves checkin + records catchup, and returns 409 thread_stale when thread moved on', () => {
    using db = openDatabase(':memory:')
    const primaryId = initializePrimary(db, baseNow)
    const epoch = randomUUID()
    const events = createGatewayEvents()
    const frames: WsFrameV2[] = []
    events.subscribe((f) => frames.push(f as WsFrameV2), 'active', () => true, 2, 7, primaryId)

    // Thread A: fresh (even after viewed) -> delivers directly to subsession
    const { threadId: threadA, turn: turnA } = createTestThread(db, primaryId, epoch, '子任务 A')
    const claimedA = claimTask(db, primaryId, 'worker', epoch, baseNow + 10)!
    expect(claimedA.id).toBe(turnA.id)
    completeTask(db, claimedA, 'completed', baseNow + 20, null, { text: '需要拍板', attachments: [] })
    const checkinMsgA = insertTimelineMessage(db, {
      id: randomUUID(), sessionId: primaryId, turnId: null, localId: null, role: 'assistant', text: '子任务 A 汇报', attachments: [], createdAtMs: baseNow + 30,
    })
    db.prepare(`
      INSERT INTO task_thread_checkins(message_id, primary_session_id, thread_session_id, source_turn_id, category, summary, created_at_ms)
      VALUES (?, ?, ?, ?, 'decision', '请拍板', ?)
    `).run(checkinMsgA.id, primaryId, threadA, claimedA.id, baseNow + 30)
    insertMessageCards(db, {
      messageId: checkinMsgA.id,
      sessionId: primaryId,
      targetThreadSessionId: threadA,
      cards: [{
        id: 'card-a',
        title: '确认方案',
        choice: { mode: 'single', options: [{ id: 'yes', label: '同意' }, { id: 'no', label: '拒绝' }], allowOther: true },
      }],
      now: baseNow + 30,
    })

    const threadAdmissions: Array<{ sessionId: string; text: string }> = []
    const catchups: string[] = []
    const deps = {
      db,
      epoch,
      events,
      routerEnabled: () => true,
      workerEnabled: true,
      desktopEnabled: false,
      canDispatch: true,
      now: () => baseNow + 50,
      recordCatchup: (note: string) => catchups.push(note),
      onPrimaryAdmitted: () => {},
      onThreadAdmitted: (a: { message: MessageV2 }) => { threadAdmissions.push({ sessionId: a.message.sessionId, text: a.message.text }) },
    }

    const resA = respondToCard(deps, {
      messageId: checkinMsgA.id,
      cardId: 'card-a',
      clientRequestId: 'req-thread-a',
      expectedRevision: 1,
      otherText: '按方案一微调并保留兼容',
    })
    expect(resA.ok).toBe(true)
    if (!resA.ok) throw new Error('expected ok')
    expect(resA.body.targetSessionId).toBe(threadA)
    expect(resA.body.message?.sessionId).toBe(threadA)
    expect(resA.body.message?.text).toContain('按方案一微调并保留兼容')
    expect(threadAdmissions).toEqual([{ sessionId: threadA, text: '针对「确认方案」回复：按方案一微调并保留兼容' }])
    expect(catchups).toHaveLength(1)
    expect(catchups[0]).toContain(threadA)
    expect(frames.some((f) => f.type === 'task_thread.checkin_resolved' && f.threadSessionId === threadA && f.resolvedReason === 'replied')).toBe(true)
    expect(frames.some((f) => f.type === 'message.cards_updated' && f.messageId === checkinMsgA.id)).toBe(true)

    // Thread B: becomes stale because a newer user message was posted in the thread
    const { threadId: threadB, turn: turnB } = createTestThread(db, primaryId, epoch, '子任务 B')
    const claimedB = claimTask(db, primaryId, 'worker', epoch, baseNow + 110)!
    expect(claimedB.id).toBe(turnB.id)
    completeTask(db, claimedB, 'completed', baseNow + 120, null, { text: '等待确认', attachments: [] })
    const checkinMsgB = insertTimelineMessage(db, {
      id: randomUUID(), sessionId: primaryId, turnId: null, localId: null, role: 'assistant', text: '子任务 B 汇报', attachments: [], createdAtMs: baseNow + 130,
    })
    db.prepare(`
      INSERT INTO task_thread_checkins(message_id, primary_session_id, thread_session_id, source_turn_id, category, summary, created_at_ms)
      VALUES (?, ?, ?, ?, 'decision', '请确认', ?)
    `).run(checkinMsgB.id, primaryId, threadB, claimedB.id, baseNow + 130)
    insertMessageCards(db, {
      messageId: checkinMsgB.id,
      sessionId: primaryId,
      targetThreadSessionId: threadB,
      cards: [{
        id: 'card-b',
        title: 'B 方案',
        choice: { mode: 'single', options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }] },
      }],
      now: baseNow + 130,
    })
    // Simulate a newer message in Thread B without calling markThreadCardsStale (to test respondToCard freshness check directly!)
    admitTaskThreadMessage(db, threadB, { localId: 'newer-b', text: '我自己先继续了' }, {
      now: baseNow + 140, runEpoch: epoch, maxPromptBytes, skipStaleCards: true,
    })

    frames.length = 0
    const resB = respondToCard(deps, {
      messageId: checkinMsgB.id,
      cardId: 'card-b',
      clientRequestId: 'req-thread-b',
      expectedRevision: 1,
      optionIds: ['x'],
    })
    expect(resB).toMatchObject({
      ok: false,
      status: 409,
      code: 'thread_stale',
      cardState: { cardId: 'card-b', status: 'stale', revision: 2 },
    })
    expect(readCardStates(db, checkinMsgB.id)[0]?.status).toBe('stale')
    expect(frames.some((f) => f.type === 'message.cards_updated' && f.messageId === checkinMsgB.id)).toBe(true)
  })

  it('enforces attachment security headers for html/svg, exposes POST /api/cards/respond with Bearer auth, and projects Level 0..7 properly over HTTP', async () => {
    const dir = createTempDir('hachimi-http-cards-')
    const workspace = join(dir, 'workspace')
    mkdirSync(workspace, { recursive: true })
    const token = 'test-gateway-token-rich-reply'
    const gateway = await createGateway({
      path: join(dir, 'gateway.sqlite'),
      dataDir: dir,
      token,
      isolated: true,
      launch: { cwd: workspace, executable: process.execPath, args: ['-e', ''] },
    })
    const server = createServer(createRestHandler(gateway))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${address.port}`
    const authHeaders = { authorization: `Bearer ${token}` }

    try {
      // Check parseTaskThreadsVersion for both taskThreads=7 and taskThreadsV7=1
      expect(parseTaskThreadsVersion(new URLSearchParams('taskThreads=7'))).toBe(7)
      expect(parseTaskThreadsVersion(new URLSearchParams('taskThreadsV7=1'))).toBe(7)
      expect(parseTaskThreadsVersion(new URLSearchParams('taskThreads=6'))).toBe(6)

      // Seal PNG, HTML, and SVG attachments and verify HTTP response headers
      const pngFile = await gateway.workbench.attachments.seal('pic.png', png1x1, 'image/png')
      const htmlFile = await gateway.workbench.attachments.seal('widget.html', Buffer.from('<h1>hi</h1>'), 'text/html; charset=utf-8')
      const svgFile = await gateway.workbench.attachments.seal('icon.svg', Buffer.from('<svg></svg>'), 'image/svg+xml')

      const pngRes = await fetch(`${baseUrl}/api/attachments/${pngFile.id}?preview=1`, { headers: authHeaders })
      expect(pngRes.status).toBe(200)
      expect(pngRes.headers.get('x-content-type-options')).toBe('nosniff')
      expect(pngRes.headers.get('content-disposition')).toMatch(/^inline;/u)
      expect(pngRes.headers.get('content-security-policy')).toBeNull()

      const htmlRes = await fetch(`${baseUrl}/api/attachments/${htmlFile.id}?preview=1`, { headers: authHeaders })
      expect(htmlRes.status).toBe(200)
      expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff')
      expect(htmlRes.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'")
      expect(htmlRes.headers.get('content-disposition')).toMatch(/^attachment;/u)

      const svgRes = await fetch(`${baseUrl}/api/attachments/${svgFile.id}?preview=1`, { headers: authHeaders })
      expect(svgRes.status).toBe(200)
      expect(svgRes.headers.get('x-content-type-options')).toBe('nosniff')
      expect(svgRes.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'")
      expect(svgRes.headers.get('content-disposition')).toMatch(/^attachment;/u)

      // Unauthenticated POST /api/cards/respond -> 401
      const unauth = await fetch(`${baseUrl}/api/cards/respond`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          messageId: randomUUID(), cardId: 'c1', clientRequestId: 'r1', expectedRevision: 1, optionIds: ['a'],
        }),
      })
      expect(unauth.status).toBe(401)

      // Authenticated POST /api/cards/respond for nonexistent card -> 404
      const missing = await fetch(`${baseUrl}/api/cards/respond`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          messageId: randomUUID(), cardId: 'c1', clientRequestId: 'r1', expectedRevision: 1, optionIds: ['a'],
        }),
      })
      expect(missing.status).toBe(404)

      // Bootstrap Level 7 vs Level 6 negotiation
      const boot7 = await (await fetch(`${baseUrl}/api/primary/bootstrap?taskThreadsV7=1`, { headers: authHeaders })).json() as { taskThreadsLevel: number }
      const boot6 = await (await fetch(`${baseUrl}/api/primary/bootstrap?taskThreads=6`, { headers: authHeaders })).json() as { taskThreadsLevel: number }
      expect(boot7.taskThreadsLevel).toBe(7)
      expect(boot6.taskThreadsLevel).toBe(6)
    } finally {
      server.close()
      await gateway.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('projects workbench bootstrap & messages down for Level 0..6 and preserves cards/dimensions for Level 7', async () => {
    const dir = createTempDir('hachimi-level7-')
    try {
      using db = openDatabase(':memory:')
      const primaryId = initializePrimary(db, baseNow)
      const epoch = randomUUID()
      const events = createGatewayEvents()
      const msg = insertTimelineMessage(db, {
        id: randomUUID(), sessionId: primaryId, turnId: null, localId: null, role: 'assistant', text: '带卡片和图片', attachments: [], createdAtMs: baseNow,
      })
      await sealTestAttachment(db, dir, primaryId, msg.id, 'plot.png', png1x1, 'image/png')
      insertMessageCards(db, {
        messageId: msg.id,
        sessionId: primaryId,
        cards: [{ id: 'c1', title: '确认', choice: { mode: 'single', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] } }],
        now: baseNow,
      })

      const wb = createWorkbench({
        db,
        sessionId: primaryId,
        epoch,
        attachments: createAttachmentStore(db, dir),
        attachmentsEnabled: true,
        desktopEnabled: false,
        desktopAutomationEnabled: false,
        vaultStatus: () => 'unconfigured',
        events,
        primary: {
          workerSlots: 1,
          routerEnabled: true,
          post: vi.fn(),
          respondCard: vi.fn(),
          stop: vi.fn(),
          consolidateMemory: vi.fn(),
          config: vi.fn(),
        } as never,
      })

      const boot7 = wb.bootstrap(20, 10, 7)
      expect(boot7.taskThreadsLevel).toBe(7)
      expect(boot7.tailMessages[0]?.cards).toHaveLength(1)
      expect(boot7.tailMessages[0]?.cardStates).toHaveLength(1)
      expect(boot7.tailMessages[0]?.attachments[0]?.width).toBe(1)

      for (const level of [0, 1, 2, 3, 4, 5, 6] as const) {
        const boot = wb.bootstrap(20, 10, level)
        expect(boot.tailMessages[0]?.cards).toBeUndefined()
        expect(boot.tailMessages[0]?.cardStates).toBeUndefined()
        expect(boot.tailMessages[0]?.attachments[0]?.width).toBeUndefined()
        const paged = wb.messages({ limit: 20 }, level)
        expect(paged[0]?.cards).toBeUndefined()
        expect(paged[0]?.cardStates).toBeUndefined()
        expect(paged[0]?.attachments[0]?.width).toBeUndefined()
      }

      const paged7 = wb.messages({ limit: 20 }, 7)
      expect(paged7[0]?.cards).toHaveLength(1)
      expect(paged7[0]?.cardStates).toHaveLength(1)
      expect(paged7[0]?.attachments[0]?.width).toBe(1)

      // Gateway events WS v1 drops message.cards_updated
      const framesV1: WsFrame[] = []
      events.subscribe((f) => framesV1.push(f as WsFrame), 'active', () => true, 1, 0, primaryId)
      events.persistent({
        type: 'message.cards_updated',
        sessionId: primaryId,
        messageId: msg.id,
        cardStates: readCardStates(db, msg.id),
      })
      expect(framesV1).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('injects static Prompt Cache-safe proactive rich-reply guidance into Router seed prompt and subsession event prompt, and supports fake-agy show_card/image/embed scenarios', async () => {
    using db = openDatabase(':memory:')
    const primaryId = initializePrimary(db, baseNow)
    const epoch = randomUUID()
    const admitted = admitPrimaryMessage(db, primaryId, { localId: 'p-1', text: '画一个交互图表' }, {
      now: baseNow, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (admitted.result !== 'created') throw new Error('admit failed')
    const task = claimTask(db, primaryId, 'router', epoch, baseNow + 10)!
    const snapshot = readTaskContext(db, task)
    const seedBlocks = await routerPrompt(snapshot, undefined, [], '画一个交互图表', true)
    const seedRouterBlock = seedBlocks.find((b) => b.type === 'text' && b._meta?.['hachimi/context'] === 'router')
    const seedText = seedRouterBlock?.type === 'text' ? seedRouterBlock.text : ''
    expect(seedText).toContain('attachment:<id>')
    expect(seedText).toContain('Generative UI')
    expect(seedText).toContain('不仅当用户明确要求画图/组件时')
    expect(seedText).toContain('主动调用 dispatch_worker')
    expect(seedText).toContain('简单事实问答')
    expect(seedText).toContain('主动调用 show_card')
    expect(seedText).toContain('勿用于纯文本问答或权限审批')

    // Hot non-seed user turn omits static guidance (Prompt Cache safe!)
    const proj = projectRouterInput(db, task, snapshot, readRouterSession(db, primaryId), baseNow + 20)
    const hotBlocks = await routerSessionPrompt({
      snapshot,
      material: proj.material(false),
      sessionId: primaryId,
      seed: false,
      controlTargets: [],
      recall: true,
    })
    const hotRouterBlock = hotBlocks.find((b) => b.type === 'text' && b._meta?.['hachimi/context'] === 'router')
    expect(hotRouterBlock?.type === 'text' ? hotRouterBlock.text : '').not.toContain('show_card')

    // Non-seed <subsession_finished> event turn reminds Router to prefer show_card (open_thread / discrete choices)
    const eventHotBlocks = routerEventPrompt({
      seed: false,
      recall: true,
      memory: [],
      memoryIndex: [],
      tasks: [],
      ambient: [],
      envelopeText: '{"threadSessionId":"thread-1","autoReplyAllowed":false}',
    })
    const eventHotRouterBlock = eventHotBlocks.find((b) => b.type === 'text' && b._meta?.['hachimi/context'] === 'router')
    const eventHotText = eventHotRouterBlock?.type === 'text' ? eventHotRouterBlock.text : ''
    expect(eventHotText).toContain('show_card')
    expect(eventHotText).toContain('open_thread')

    // Validate fake-agy scenario schema accepts show_card, image report, and agent-embed report steps
    const parsedScenario = scenarioSchema.parse({
      steps: [
        { type: 'report', name: 'chart.png', content: png1x1.toString('base64'), encoding: 'base64', embed: 'image', label: '图表' },
        { type: 'report', name: 'widget.html', content: '<div>ok</div>', embed: 'agent-embed' },
        { type: 'show_card', card: { title: '选一个', choice: { mode: 'single', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] } }, reply: '请确认' },
      ],
    })
    expect(parsedScenario.steps).toHaveLength(3)
  })
})
