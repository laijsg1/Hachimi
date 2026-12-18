import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { primaryBootstrapSchema, taskThreadBootstrapSchema, wsFrameV2Schema, wsTicketSchema, type WsFrameV2 } from '@hachimi/protocol'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { once } from 'node:events'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { threadApi } from './support/task-threads.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'

const poll = { timeout: 12_000, interval: 25 }

type WireFrame = {
  direction: string
  pid: number
  method?: string
  params?: {
    cwd?: string
    sessionId?: string
    prompt?: Array<{ type: string; text?: string; _meta?: Record<string, unknown> }>
  }
}

async function readWire(wireLogPath: string): Promise<WireFrame[]> {
  const content = await readFile(wireLogPath, 'utf8').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return ''
    throw error
  })
  return content
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const record = JSON.parse(line) as { direction: string; pid: number; line: string }
      return { ...record, ...JSON.parse(record.line) } as WireFrame
    })
}

function promptText(frame: WireFrame) {
  return (frame.params?.prompt ?? [])
    .map((block) => block.text ?? '')
    .join('\n')
}

function isSubsessionEventPrompt(frame: WireFrame) {
  return frame.direction === 'in'
    && frame.method === 'session/prompt'
    && (frame.params?.prompt ?? []).some((block) => block._meta?.['hachimi/context'] === 'subsession-event')
}

async function connectWs(
  fixture: Awaited<ReturnType<typeof workbenchFixture>>,
  options: { level: 3 | 4 | 5; activeSessionId: string | null },
) {
  const { ticket } = wsTicketSchema.parse(await (await fixture.api('ws-ticket', 'POST')).json())
  const levelKey = options.level === 5
    ? 'taskThreadsV5'
    : options.level === 4
      ? 'taskThreadsV4'
      : 'taskThreadsV3'
  const query = new URLSearchParams({
    appState: 'active',
    ticket,
    protocol: '2',
    [levelKey]: '1',
    ...(options.activeSessionId ? { activeSessionId: options.activeSessionId } : {}),
  })
  const socket = new WebSocket(fixture.url().replace(/^http:/u, 'ws:') + '/ws?' + query.toString())
  const frames: WsFrameV2[] = []
  const rawFrames: Record<string, unknown>[] = []
  socket.on('message', (bytes) => {
    const raw = JSON.parse(bytes.toString()) as Record<string, unknown>
    rawFrames.push(raw)
    const parsed = wsFrameV2Schema.safeParse(raw)
    if (parsed.success) frames.push(parsed.data)
  })
  await once(socket, 'open')
  let pingSeq = 0
  return {
    frames,
    rawFrames,
    setAppState(state: 'active' | 'inactive' | 'background', activeSessionId?: string | null) {
      socket.send(JSON.stringify({
        version: 2,
        kind: 'ephemeral',
        type: 'app.state',
        state,
        ...(activeSessionId !== undefined && { activeSessionId }),
      }))
    },
    async pingPong() {
      const sentAtMs = Date.now() + (++pingSeq)
      socket.send(JSON.stringify({ version: 2, kind: 'ephemeral', type: 'ping', sentAtMs }))
      await expect.poll(
        () => frames.some((frame) => frame.type === 'pong' && frame.sentAtMs === sentAtMs),
        poll,
      ).toBe(true)
    },
    async close() {
      if (socket.readyState === WebSocket.CLOSED) return
      const closed = once(socket, 'close')
      socket.close()
      await closed
    },
  }
}

let fixture: Awaited<ReturnType<typeof workbenchFixture>>
beforeEach(async () => { fixture = await workbenchFixture() })
afterEach(async () => { await fixture.close() })

it('routes unified Router subsession briefings and grounded reply_task_thread auto-replies with redaction, zero distillation, and hot Router reuse', async () => {
  const wireLog = join(fixture.isolation.root, 'supervisor-test1.wire')
  const prefPrompt = '这个项目统一用 pnpm，不要用 npm'
  const routerQuery = '帮我看看子会话现在都在等什么？'

  const scenario = {
    usage: true,
    steps: [],
    variants: [
      {
        channel: 'router',
        contains: prefPrompt,
        steps: [chunk('好的，统一使用 pnpm。')],
      },
      {
        channel: 'router',
        contains: routerQuery,
        steps: [chunk('已查看当前子会话进展。')],
      },
      // Case 1A: Escalate decision briefing to user
      {
        channel: 'worker',
        startsWith: '请选型数据库',
        steps: [chunk('请决定使用 PostgreSQL 还是 SQLite？')],
      },
      {
        channel: 'router',
        contains: 'PostgreSQL 还是 SQLite',
        steps: [
          {
            type: 'coord_call',
            name: 'settle_task_thread_checkin',
            callId: 'settle-db-decision',
            input: {
              decision: 'ask_user',
              kind: 'decision',
              summary: '架构选型子会话需要你拍板：请决定数据库使用 PostgreSQL 还是 SQLite。',
            },
          },
          chunk('架构选型子会话需要你拍板：请决定数据库使用 PostgreSQL 还是 SQLite。'),
        ],
      },
      // Case 1B: Grounded reply_task_thread auto-reply + follow-up milestone + redaction
      {
        channel: 'worker',
        startsWith: '确认包管理',
        steps: [chunk('构建脚本用 pnpm 还是 npm？附带敏感头 Bearer tok_super_secret_999 和 isolated-workbench-token')],
      },
      {
        channel: 'worker',
        contains: '请使用 pnpm 运行安装与构建。',
        steps: [
          chunk('正在检查构建脚本…'),
          { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'c-step-1', title: '检查构建脚本', kind: 'read', status: 'completed' } },
          chunk('明白，已按 pnpm 完成验证。'),
        ],
      },
      // Put follow-up matcher before initial question matcher so transcript match picks the latest turn first.
      {
        channel: 'router',
        contains: '明白，已按 pnpm 完成验证',
        steps: [chunk('包管理子会话已按 pnpm 完成安装与构建验证。')],
      },
      {
        channel: 'router',
        contains: '构建脚本用 pnpm 还是 npm',
        steps: [
          {
            type: 'coord_call',
            name: 'reply_task_thread',
            callId: 'auto-pnpm',
            input: {
              sessionId: '$event_thread',
              message: '请使用 pnpm 运行安装与构建。',
              reason: '依据主对话偏好使用 pnpm',
            },
          },
        ],
      },
    ],
  }

  await fixture.start(scenario, { routerEnabled: true, fakeWireLog: wireLog })
  const threads = threadApi(fixture)

  // Seed a settled primary preference exchange so resident Router holds the warm session.
  const prefTurn = await fixture.send('pref-1', prefPrompt)
  await expect.poll(
    async () => (await fixture.tasks()).find((t) => t.id === prefTurn.turn.id)?.executionStatus,
    poll,
  ).toBe('completed')
  await expect.poll(() => {
    using db = openDatabase(fixture.isolation.database)
    return Number(db.prepare("SELECT count(*) AS n FROM archived_exchanges WHERE entry_kind = 'exchange'").get()?.n)
  }, poll).toBe(1)

  // Case 1A: natural assistant briefing with threadCheckin at level 5
  const threadB = (await threads.create({ localId: randomUUID(), title: '架构选型', text: '请选型数据库' })).taskThread
  await expect.poll(() => {
    using db = openDatabase(fixture.isolation.database)
    return db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE thread_session_id = ?').get(threadB.sessionId)?.status
  }, poll).toBe('notified_user')

  const bootV5AfterB = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV5=1')).json())
  expect(bootV5AfterB.taskThreadsLevel).toBe(5)
  const cardB = bootV5AfterB.tailMessages.find((m) => m.threadCheckin?.threadSessionId === threadB.sessionId)
  expect(cardB?.role).toBe('assistant')
  expect(cardB?.kind).toBeUndefined()
  expect(cardB?.threadCheckin).toMatchObject({
    threadSessionId: threadB.sessionId,
    threadTitle: '架构选型',
    category: 'decision',
    resolvedAtMs: null,
    resolvedReason: null,
  })
  expect((await threads.messages(threadB.sessionId, '?taskThreadsV5=1')).filter((m) => m.autoReply)).toHaveLength(0)

  // Case 1B: Grounded reply_task_thread + wire boundary + redaction + zero distillation
  const threadC = (await threads.create({ localId: randomUUID(), title: '包管理确认', text: '确认包管理' })).taskThread
  await expect.poll(async () => {
    const msgs = await threads.messages(threadC.sessionId, '?taskThreadsV5=1')
    return msgs.some((m) => m.role === 'assistant' && m.text.includes('明白，已按 pnpm 完成验证。'))
  }, poll).toBe(true)
  await expect.poll(() => {
    using db = openDatabase(fixture.isolation.database)
    const pending = db.prepare("SELECT count(*) AS n FROM task_thread_supervisor_jobs WHERE thread_session_id = ? AND status IN ('pending','running')").get(threadC.sessionId)
    return Number(pending?.n)
  }, poll).toBe(0)

  const msgsCV5 = await threads.messages(threadC.sessionId, '?taskThreadsV5=1')
  const autoReplyMsg = msgsCV5.find((m) => m.autoReply !== undefined)
  expect(autoReplyMsg).toMatchObject({
    role: 'system',
    text: '请使用 pnpm 运行安装与构建。',
    autoReply: { reason: '依据主对话偏好使用 pnpm' },
  })
  expect(autoReplyMsg?.kind).toBeUndefined()

  const followUpAssistant = msgsCV5.find((m) => m.role === 'assistant' && m.text.includes('明白，已按 pnpm 完成验证。'))
  expect(followUpAssistant?.steps?.length).toBeGreaterThanOrEqual(1)

  // Verify v3 projection strips autoReply while preserving steps.
  const msgsCV3 = await threads.messages(threadC.sessionId, '?taskThreadsV3=1')
  expect(msgsCV3.every((m) => m.autoReply === undefined)).toBe(true)
  expect(msgsCV3.find((m) => m.id === followUpAssistant?.id)?.steps).toEqual(followUpAssistant?.steps)

  {
    using db = openDatabase(fixture.isolation.database)
    expect(db.prepare('SELECT count(*) AS n FROM memory_distillation WHERE source_user_message_id = ?').get(autoReplyMsg!.id)).toEqual({ n: 0 })
  }

  const wirePrompts = (await readWire(wireLog)).filter((f) => f.direction === 'in' && f.method === 'session/prompt')
  const eventPrompts = wirePrompts.filter(isSubsessionEventPrompt)
  expect(eventPrompts.length).toBeGreaterThanOrEqual(3)
  for (const frame of eventPrompts) {
    const text = promptText(frame)
    expect(text).not.toContain('tok_super_secret_999')
    expect(text).not.toContain('isolated-workbench-token')
  }

  const followUpWorkerPrompt = wirePrompts.find((f) => {
    const text = promptText(f)
    return text.includes('请使用 pnpm 运行安装与构建。')
      && !isSubsessionEventPrompt(f)
      && !text.includes('Score the task for model routing')
  })
  expect(followUpWorkerPrompt).toBeDefined()
  const followUpText = promptText(followUpWorkerPrompt!)
  expect(followUpText).toContain('<primary_assistant_reply advisory="true" automated="true"')
  expect(followUpText).not.toContain('<authenticated_origin_user_request>')
  expect(followUpText).not.toContain('认证用户消息')

  // Case 1C: Next foreground Router turn reuses the exact same resident session without watermark reset
  const queryTurn = await fixture.send('router-check-1', routerQuery)
  await expect.poll(
    async () => (await fixture.tasks()).find((t) => t.id === queryTurn.turn.id)?.executionStatus,
    poll,
  ).toBe('completed')

  const allWireAfter = await readWire(wireLog)
  const routerPrompts = allWireAfter.filter((f) =>
    f.direction === 'in'
    && f.method === 'session/prompt'
    && (f.params?.prompt ?? []).some((b) => b._meta?.['hachimi/context'] === 'router'))
  const routerSessionIds = new Set(routerPrompts.map((f) => f.params?.sessionId).filter(Boolean))
  expect(routerSessionIds.size).toBe(1)

  const routerPromptForQuery = routerPrompts.findLast((f) => promptText(f).includes(routerQuery))
  expect(routerPromptForQuery).toBeDefined()
  expect(promptText(routerPromptForQuery!)).not.toContain('router_watermark_changed')
}, 30_000)

it('enforces 5-reply loop cap -> 6th turn forced escalation -> human reply resets counter & resolves card, while localId replay does not reset', async () => {
  const wireLog = join(fixture.isolation.root, 'supervisor-test2.wire')
  const scenario = {
    steps: [],
    variants: [
      { channel: 'worker', startsWith: '第1轮起始', steps: [chunk('第1轮问题？')] },
      { channel: 'worker', contains: '代回第1次', steps: [chunk('第2轮问题？')] },
      { channel: 'worker', contains: '代回第2次', steps: [chunk('第3轮问题？')] },
      { channel: 'worker', contains: '代回第3次', steps: [chunk('第4轮问题？')] },
      { channel: 'worker', contains: '代回第4次', steps: [chunk('第5轮问题？')] },
      { channel: 'worker', contains: '代回第5次', steps: [chunk('第6轮问题？')] },
      { channel: 'worker', startsWith: '人工拍板继续', steps: [chunk('收到人工拍板，继续第7轮提问？')] },
      { channel: 'worker', contains: '重置后代回', steps: [chunk('重置后代回已完成')] },
      // Order router variants from latest round to earliest round so multi-turn transcript matching hits latest first.
      {
        channel: 'router',
        contains: '重置后代回已完成',
        steps: [chunk('子会话已完成重置后代回的验证工作。')],
      },
      {
        channel: 'router',
        contains: '继续第7轮提问？',
        steps: [{
          type: 'coord_call',
          name: 'reply_task_thread',
          callId: 'ar-7',
          input: { sessionId: '$event_thread', message: '重置后代回', reason: '计数已清零' },
        }],
      },
      {
        channel: 'router',
        contains: '第6轮问题？',
        steps: [
          // Also try calling reply_task_thread on the 6th round to verify server-side cap enforcement rejects it.
          {
            type: 'coord_call',
            name: 'reply_task_thread',
            callId: 'ar-6-rejected',
            input: { sessionId: '$event_thread', message: '不应被允许的第6次代回', reason: '测试上限' },
          },
          chunk('连续自动推进已达上限，请拍板决定第6轮发布环境。'),
        ],
      },
      {
        channel: 'router',
        contains: '第5轮问题？',
        steps: [{
          type: 'coord_call',
          name: 'reply_task_thread',
          callId: 'ar-5',
          input: { sessionId: '$event_thread', message: '代回第5次', reason: '规则5' },
        }],
      },
      {
        channel: 'router',
        contains: '第4轮问题？',
        steps: [{
          type: 'coord_call',
          name: 'reply_task_thread',
          callId: 'ar-4',
          input: { sessionId: '$event_thread', message: '代回第4次', reason: '规则4' },
        }],
      },
      {
        channel: 'router',
        contains: '第3轮问题？',
        steps: [{
          type: 'coord_call',
          name: 'reply_task_thread',
          callId: 'ar-3',
          input: { sessionId: '$event_thread', message: '代回第3次', reason: '规则3' },
        }],
      },
      {
        channel: 'router',
        contains: '第2轮问题？',
        steps: [{
          type: 'coord_call',
          name: 'reply_task_thread',
          callId: 'ar-2',
          input: { sessionId: '$event_thread', message: '代回第2次', reason: '规则2' },
        }],
      },
      {
        channel: 'router',
        contains: '第1轮问题？',
        steps: [{
          type: 'coord_call',
          name: 'reply_task_thread',
          callId: 'ar-1',
          input: { sessionId: '$event_thread', message: '代回第1次', reason: '规则1' },
        }],
      },
    ],
  }

  await fixture.start(scenario, { routerEnabled: true, fakeWireLog: wireLog })
  const threads = threadApi(fixture)
  const created = await threads.create({ localId: randomUUID(), title: '循环上限验证', text: '第1轮起始' })
  const threadId = created.taskThread.sessionId

  // Wait until round 6 escalates to the user after 5 consecutive auto-replies.
  await expect.poll(async () => {
    const boot = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV5=1')).json())
    return boot.tailMessages.find((m) => m.threadCheckin?.threadSessionId === threadId)?.threadCheckin
  }, { timeout: 45_000, interval: 40 }).toMatchObject({
    summary: '连续自动推进已达上限，请拍板决定第6轮发布环境。',
    resolvedAtMs: null,
  })

  {
    using db = openDatabase(fixture.isolation.database)
    const row = db.prepare('SELECT consecutive_auto_replies FROM task_threads WHERE session_id = ?').get(threadId)
    expect(Number(row?.consecutive_auto_replies)).toBe(5)
  }

  const msgsBeforeHuman = await threads.messages(threadId, '?taskThreadsV5=1')
  expect(msgsBeforeHuman.filter((m) => m.autoReply !== undefined)).toHaveLength(5)
  expect(msgsBeforeHuman.some((m) => m.text.includes('不应被允许的第6次代回'))).toBe(false)

  // Send human message -> resets counter to 0, resolves card with 'replied', and allows round 7 auto_reply.
  const humanLocalId = randomUUID()
  const humanSent = await threads.send(threadId, humanLocalId, '人工拍板继续')

  await expect.poll(async () => {
    const msgs = await threads.messages(threadId, '?taskThreadsV5=1')
    return msgs.some((m) => m.role === 'assistant' && m.text.includes('重置后代回已完成'))
  }, poll).toBe(true)
  await expect.poll(() => {
    using db = openDatabase(fixture.isolation.database)
    const pending = db.prepare("SELECT count(*) AS n FROM task_thread_supervisor_jobs WHERE thread_session_id = ? AND status IN ('pending','running')").get(threadId)
    return Number(pending?.n)
  }, poll).toBe(0)

  const bootAfterHuman = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV5=1')).json())
  const resolvedCard = bootAfterHuman.tailMessages.find((m) => m.threadCheckin?.threadSessionId === threadId && m.text.includes('第6轮发布环境'))
  expect(resolvedCard?.threadCheckin).toMatchObject({
    resolvedReason: 'replied',
  })
  expect(resolvedCard?.threadCheckin?.resolvedAtMs).toEqual(expect.any(Number))

  const msgsAfterHuman = await threads.messages(threadId, '?taskThreadsV5=1')
  expect(msgsAfterHuman.some((m) => m.autoReply && m.text === '重置后代回')).toBe(true)

  {
    using db = openDatabase(fixture.isolation.database)
    const row = db.prepare('SELECT consecutive_auto_replies FROM task_threads WHERE session_id = ?').get(threadId)
    expect(Number(row?.consecutive_auto_replies)).toBe(1)
  }

  // Replaying exact same human localId must NOT reset consecutive_auto_replies back to 0.
  const replayed = await threads.send(threadId, humanLocalId, '人工拍板继续')
  expect(replayed.message.id).toBe(humanSent.message.id)
  {
    using db = openDatabase(fixture.isolation.database)
    const row = db.prepare('SELECT consecutive_auto_replies FROM task_threads WHERE session_id = ?').get(threadId)
    expect(Number(row?.consecutive_auto_replies)).toBe(1)
  }
}, 75_000)

it('suppresses supervisor when client is actively viewing, escalates failure as blocker, and enforces v3 vs v4 vs v5 protocol projection', async () => {
  const wireLog = join(fixture.isolation.root, 'supervisor-test3.wire')
  const scenario = {
    steps: [],
    variants: [
      {
        channel: 'worker',
        startsWith: '在场门控任务',
        steps: [gate('hold-worker'), chunk('在场完成的提问？')],
      },
      {
        channel: 'router',
        contains: '触发失败任务',
        steps: [chunk('子会话执行异常中断，请检查进程退出原因。')],
      },
      {
        channel: 'router',
        contains: '在场完成的提问',
        steps: [chunk('若未抑制则会向用户汇报。')],
      },
      {
        channel: 'worker',
        startsWith: '触发失败任务',
        steps: [chunk('执行出错前输出'), { type: 'fault', mode: 'exit' }],
      },
    ],
  }

  await fixture.start(scenario, { routerEnabled: true, fakeWireLog: wireLog })
  const threads = threadApi(fixture)
  const initialBoot = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV5=1')).json())
  const primaryId = initialBoot.session.id

  const wsV5 = await connectWs(fixture, { level: 5, activeSessionId: primaryId })
  const wsV4 = await connectWs(fixture, { level: 4, activeSessionId: primaryId })
  const wsV3 = await connectWs(fixture, { level: 3, activeSessionId: null })
  try {
    const created = await threads.create({ localId: randomUUID(), title: '在场与兼容验证', text: '在场门控任务' })
    const threadXId = created.taskThread.sessionId
    await expect.poll(() => fixture.reached('hold-worker'), poll).toBe(true)

    wsV5.setAppState('active', threadXId)
    await wsV5.pingPong()
    await fixture.release('hold-worker')

    await expect.poll(() => {
      using db = openDatabase(fixture.isolation.database)
      return db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE thread_session_id = ?').get(threadXId)?.status
    }, poll).toBe('suppressed')

    const bootAfterSuppressed = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV5=1')).json())
    expect(bootAfterSuppressed.tailMessages.filter((m) => m.threadCheckin)).toHaveLength(0)
    const eventPromptsAfterSuppressed = (await readWire(wireLog)).filter(isSubsessionEventPrompt)
    expect(eventPromptsAfterSuppressed).toHaveLength(0)

    // Leave subsession so the failure turn triggers a blocker checkin briefing.
    wsV5.setAppState('active', primaryId)
    await wsV5.pingPong()

    const failSent = await threads.send(threadXId, randomUUID(), '触发失败任务')
    await expect.poll(async () => {
      const boot = await threads.bootstrap(threadXId)
      const task = (await fixture.api('task-threads/' + threadXId + '/tasks?limit=20')).json() as Promise<{ tasks: Array<{ id: string; executionStatus: string }> }>
      const found = (await task).tasks.find((t) => t.id === failSent.turn?.id)
      return found?.executionStatus ?? boot.taskThread.status
    }, poll).toMatch(/^(failed|interrupted_unknown)$/u)

    await expect.poll(() => {
      using db = openDatabase(fixture.isolation.database)
      return db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(failSent.turn!.id)?.status
    }, poll).toBe('notified_user')

    const bootV5 = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV5=1')).json())
    expect(bootV5.taskThreadsLevel).toBe(5)
    const blockerMsg = bootV5.tailMessages.find((m) => m.threadCheckin?.threadSessionId === threadXId)
    expect(blockerMsg?.role).toBe('assistant')
    expect(blockerMsg?.threadCheckin).toMatchObject({
      category: 'blocker',
      resolvedAtMs: null,
    })

    // Verify wsV5 received threadCheckin while wsV4 and wsV3 stripped it from the new assistant briefing.
    await expect.poll(() => wsV5.frames.some((f) => f.type === 'message.created' && f.message.id === blockerMsg?.id), poll).toBe(true)
    await expect.poll(() => wsV4.frames.some((f) => f.type === 'message.created' && f.message.id === blockerMsg?.id), poll).toBe(true)
    await expect.poll(() => wsV3.frames.some((f) => f.type === 'message.created' && f.message.id === blockerMsg?.id), poll).toBe(true)

    const v5Frame = wsV5.frames.find((f) => f.type === 'message.created' && f.message.id === blockerMsg?.id)
    expect(v5Frame && v5Frame.type === 'message.created' ? v5Frame.message.threadCheckin?.category : undefined).toBe('blocker')

    for (const staleSocket of [wsV4, wsV3]) {
      const raw = staleSocket.rawFrames.find((frame) => frame.type === 'message.created' && (frame.message as { id?: string } | undefined)?.id === blockerMsg?.id)
      expect(raw).toBeDefined()
      expect('threadCheckin' in (raw!.message as Record<string, unknown>)).toBe(false)
    }

    // Verify REST primary/bootstrap?taskThreadsV4=1 and ?taskThreadsV3=1 strip threadCheckin from new assistant checkins,
    // and task-threads/:id/bootstrap reports the negotiated level (3, 4, 5).
    const bootV4 = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV4=1')).json())
    expect(bootV4.taskThreadsLevel).toBe(4)
    expect(bootV4.tailMessages.find((m) => m.id === blockerMsg?.id)?.threadCheckin).toBeUndefined()

    const bootV3 = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV3=1')).json())
    expect(bootV3.taskThreadsLevel).toBeUndefined()
    const v3Msg = bootV3.tailMessages.find((m) => m.id === blockerMsg?.id)
    expect(v3Msg).toBeDefined()
    expect(v3Msg?.threadCheckin).toBeUndefined()

    const threadBootV3 = taskThreadBootstrapSchema.parse(await (await fixture.api('task-threads/' + threadXId + '/bootstrap?taskThreadsV3=1')).json())
    expect(threadBootV3.taskThreadsLevel).toBe(3)
    const threadBootV4 = taskThreadBootstrapSchema.parse(await (await fixture.api('task-threads/' + threadXId + '/bootstrap?taskThreadsV4=1')).json())
    expect(threadBootV4.taskThreadsLevel).toBe(4)
    const threadBootV5 = taskThreadBootstrapSchema.parse(await (await fixture.api('task-threads/' + threadXId + '/bootstrap?taskThreadsV5=1')).json())
    expect(threadBootV5.taskThreadsLevel).toBe(5)

    // Switch wsV5 back to threadX -> wsV5 gets checkin_resolved (viewed), wsV3 gets zero checkin_resolved frames.
    wsV5.setAppState('active', threadXId)
    await wsV5.pingPong()
    await wsV3.pingPong()

    await expect.poll(() => wsV5.frames.some(
      (f) => f.type === 'task_thread.checkin_resolved' && f.threadSessionId === threadXId && f.resolvedReason === 'viewed',
    ), poll).toBe(true)
    expect(wsV3.frames.some((f) => f.type === 'task_thread.checkin_resolved')).toBe(false)
  } finally {
    await Promise.all([wsV5.close(), wsV4.close(), wsV3.close()])
  }
}, 25_000)

it('recovers mid-flight supervisor job across SIGKILL restart with zero duplicate checkin cards', async () => {
  const initialScenario = {
    steps: [],
    variants: [
      {
        channel: 'worker',
        startsWith: '重启恢复任务',
        steps: [chunk('重启恢复测试输出')],
      },
      {
        channel: 'router',
        contains: '重启恢复测试输出',
        steps: [
          gate('supervisor-inflight'),
          chunk('重启恢复后的里程碑汇报。'),
        ],
      },
    ],
  }

  await fixture.start(initialScenario, { routerEnabled: true })
  const threads = threadApi(fixture)
  const created = await threads.create({ localId: randomUUID(), title: '崩溃恢复子任务', text: '重启恢复任务' })
  const threadId = created.taskThread.sessionId

  await expect.poll(() => fixture.reached('supervisor-inflight'), poll).toBe(true)

  let sourceTurnId = ''
  {
    using db = openDatabase(fixture.isolation.database)
    const job = db.prepare('SELECT source_turn_id, status FROM task_thread_supervisor_jobs WHERE thread_session_id = ?').get(threadId)
    expect(job?.status).toBe('running')
    sourceTurnId = String(job!.source_turn_id)
    expect(db.prepare('SELECT count(*) AS n FROM task_thread_checkins WHERE thread_session_id = ?').get(threadId)).toEqual({ n: 0 })
  }
  const bootBeforeKill = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV5=1')).json())
  expect(bootBeforeKill.tailMessages.filter((m) => m.threadCheckin)).toHaveLength(0)

  await fixture.stop('SIGKILL')

  const recoveredScenario = {
    steps: [],
    variants: [
      {
        channel: 'worker',
        startsWith: '重启恢复任务',
        steps: [chunk('重启恢复测试输出')],
      },
      {
        channel: 'router',
        contains: '重启恢复测试输出',
        steps: [
          chunk('重启恢复后的里程碑汇报。'),
        ],
      },
    ],
  }
  await fixture.start(recoveredScenario, { routerEnabled: true })

  await expect.poll(async () => {
    const boot = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV5=1')).json())
    return boot.tailMessages.filter((m) => m.threadCheckin?.threadSessionId === threadId).length
  }, poll).toBe(1)

  const bootAfterRecover = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV5=1')).json())
  expect(bootAfterRecover.tailMessages.filter((m) => m.threadCheckin?.threadSessionId === threadId)).toHaveLength(1)
  {
    using db = openDatabase(fixture.isolation.database)
    expect(db.prepare('SELECT count(*) AS n FROM task_thread_checkins WHERE source_turn_id = ?').get(sourceTurnId)).toEqual({ n: 1 })
    expect(db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(sourceTurnId)).toEqual({ status: 'notified_user' })
    expect(db.prepare("SELECT count(*) AS n FROM session_bindings WHERE router_id IS NOT NULL AND status IN ('busy', 'draining')").get()).toEqual({ n: 0 })
  }
}, 25_000)
