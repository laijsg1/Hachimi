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

async function connectWs(
  fixture: Awaited<ReturnType<typeof workbenchFixture>>,
  options: { level: 3 | 4; activeSessionId: string | null },
) {
  const { ticket } = wsTicketSchema.parse(await (await fixture.api('ws-ticket', 'POST')).json())
  const query = new URLSearchParams({
    appState: 'active',
    ticket,
    protocol: '2',
    ...(options.level === 4 ? { taskThreadsV4: '1' } : { taskThreadsV3: '1' }),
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

it('routes silent, stage-2 escalate, and grounded auto_reply with wire boundary, redaction, zero distillation, and Router awareness', async () => {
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
        steps: [chunk('已查看状态。')],
      },
      // Case 1A: silent
      {
        channel: 'worker',
        startsWith: '静默步骤',
        steps: [chunk('已扫描目录，无异常。')],
      },
      {
        channel: 'supervisor_triage',
        contains: '已扫描目录，无异常',
        steps: [chunk('{"route":"silent","category":"none","summary":"扫描完成","reason":"普通进展无需打扰"}')],
      },
      // Case 1B: Stage 2 escalate fallback
      {
        channel: 'worker',
        startsWith: '请选型数据库',
        steps: [chunk('请决定使用 PostgreSQL 还是 SQLite？')],
      },
      {
        channel: 'supervisor_triage',
        contains: 'PostgreSQL 还是 SQLite',
        steps: [chunk('{"route":"auto_reply_candidate","category":"decision","summary":"需要确定数据库选型","reason":"先核对既有偏好"}')],
      },
      {
        channel: 'supervisor_reply',
        contains: 'PostgreSQL 还是 SQLite',
        steps: [chunk('{"decision":"escalate","cardSummary":"数据库选型（PostgreSQL vs SQLite）待拍板","reason":"记忆中未明确指定"}')],
      },
      // Case 1C: Grounded auto_reply + follow-up step + redaction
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
      // Put follow-up silent triage before initial triage so multi-turn transcript matches the latest turn first.
      {
        channel: 'supervisor_triage',
        contains: '明白，已按 pnpm 完成验证',
        steps: [chunk('{"route":"silent","category":"none","summary":"已完成验证","reason":"任务完成无需打扰"}')],
      },
      {
        channel: 'supervisor_triage',
        contains: '构建脚本用 pnpm 还是 npm',
        steps: [chunk('{"route":"auto_reply_candidate","category":"question","summary":"确认包管理脚本","reason":"核对主对话约定"}')],
      },
      {
        channel: 'supervisor_reply',
        contains: '构建脚本用 pnpm 还是 npm',
        steps: [chunk('{"decision":"reply","replyText":"请使用 pnpm 运行安装与构建。","reason":"依据主对话偏好使用 pnpm"}')],
      },
    ],
  }

  await fixture.start(scenario, { routerEnabled: true, fakeWireLog: wireLog })
  const threads = threadApi(fixture)

  // Seed a settled primary preference exchange so archived_exchanges holds the pnpm preference.
  const prefTurn = await fixture.send('pref-1', prefPrompt)
  await expect.poll(
    async () => (await fixture.tasks()).find((t) => t.id === prefTurn.turn.id)?.executionStatus,
    poll,
  ).toBe('completed')
  await expect.poll(() => {
    using db = openDatabase(fixture.isolation.database)
    return Number(db.prepare("SELECT count(*) AS n FROM archived_exchanges WHERE entry_kind = 'exchange'").get()?.n)
  }, poll).toBe(1)

  // Case 1A: silent
  const threadA = (await threads.create({ localId: randomUUID(), title: '静默进展', text: '静默步骤：扫描仓库' })).taskThread
  await expect.poll(() => {
    using db = openDatabase(fixture.isolation.database)
    return db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE thread_session_id = ?').get(threadA.sessionId)?.status
  }, poll).toBe('silent')

  const bootAfterA = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV4=1')).json())
  expect(bootAfterA.tailMessages.filter((m) => m.threadCheckin?.threadSessionId === threadA.sessionId)).toHaveLength(0)
  expect((await threads.messages(threadA.sessionId, '?taskThreadsV4=1')).filter((m) => m.autoReply)).toHaveLength(0)

  // Case 1B: Stage 2 escalate fallback
  const threadB = (await threads.create({ localId: randomUUID(), title: '架构选型', text: '请选型数据库' })).taskThread
  await expect.poll(() => {
    using db = openDatabase(fixture.isolation.database)
    return db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE thread_session_id = ?').get(threadB.sessionId)?.status
  }, poll).toBe('notified_user')

  const bootAfterB = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV4=1')).json())
  const cardB = bootAfterB.tailMessages.find((m) => m.threadCheckin?.threadSessionId === threadB.sessionId)
  expect(cardB?.threadCheckin).toMatchObject({
    threadSessionId: threadB.sessionId,
    threadTitle: '架构选型',
    category: 'decision',
    summary: '数据库选型（PostgreSQL vs SQLite）待拍板',
    resolvedAtMs: null,
    resolvedReason: null,
  })
  expect((await threads.messages(threadB.sessionId, '?taskThreadsV4=1')).filter((m) => m.autoReply)).toHaveLength(0)
  {
    using db = openDatabase(fixture.isolation.database)
    const origins = db.prepare('SELECT DISTINCT origin FROM usage_attempts WHERE product_session_id = ?').all(threadB.sessionId)
      .map((row) => String(row.origin))
    expect(origins).toContain('subsession_triage')
    expect(origins).toContain('subsession_reply')
  }

  // Case 1C: Grounded auto_reply + wire boundary + redaction + zero memory distillation
  const threadC = (await threads.create({ localId: randomUUID(), title: '包管理确认', text: '确认包管理' })).taskThread
  await expect.poll(async () => {
    const msgs = await threads.messages(threadC.sessionId, '?taskThreadsV4=1')
    return msgs.some((m) => m.role === 'assistant' && m.text.includes('明白，已按 pnpm 完成验证。'))
  }, poll).toBe(true)
  await expect.poll(() => {
    using db = openDatabase(fixture.isolation.database)
    const pending = db.prepare("SELECT count(*) AS n FROM task_thread_supervisor_jobs WHERE thread_session_id = ? AND status IN ('pending','running')").get(threadC.sessionId)
    return Number(pending?.n)
  }, poll).toBe(0)

  const msgsCV4 = await threads.messages(threadC.sessionId, '?taskThreadsV4=1')
  const autoReplyMsg = msgsCV4.find((m) => m.autoReply !== undefined)
  expect(autoReplyMsg).toMatchObject({
    role: 'system',
    text: '请使用 pnpm 运行安装与构建。',
    autoReply: { reason: '依据主对话偏好使用 pnpm' },
  })
  expect(autoReplyMsg?.kind).toBeUndefined()

  const followUpAssistant = msgsCV4.find((m) => m.role === 'assistant' && m.text.includes('明白，已按 pnpm 完成验证。'))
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
  const supervisorPrompts = wirePrompts.filter((f) => {
    const text = promptText(f)
    return text.includes('SUBSESSION_SUPERVISOR_TRIAGE') || text.includes('SUBSESSION_SUPERVISOR_REPLY')
  })
  expect(supervisorPrompts.length).toBeGreaterThanOrEqual(4)
  for (const frame of supervisorPrompts) {
    const text = promptText(frame)
    expect(text).not.toContain('tok_super_secret_999')
    expect(text).not.toContain('isolated-workbench-token')
  }

  const replyPromptC = wirePrompts.find((f) => {
    const text = promptText(f)
    return text.includes('SUBSESSION_SUPERVISOR_REPLY') && text.includes('构建脚本用 pnpm 还是 npm')
  })
  expect(replyPromptC).toBeDefined()
  expect(promptText(replyPromptC!)).toContain('pnpm')

  const followUpWorkerPrompt = wirePrompts.find((f) => {
    const text = promptText(f)
    return text.includes('请使用 pnpm 运行安装与构建。')
      && !text.includes('SUBSESSION_SUPERVISOR_')
      && !text.includes('Score the task for model routing')
  })
  expect(followUpWorkerPrompt).toBeDefined()
  const followUpText = promptText(followUpWorkerPrompt!)
  expect(followUpText).toContain('<primary_assistant_reply advisory="true" automated="true"')
  expect(followUpText).not.toContain('<authenticated_origin_user_request>')
  expect(followUpText).not.toContain('认证用户消息')

  // Case 1D: Primary Router awareness
  const queryTurn = await fixture.send('router-check-1', routerQuery)
  await expect.poll(
    async () => (await fixture.tasks()).find((t) => t.id === queryTurn.turn.id)?.executionStatus,
    poll,
  ).toBe('completed')

  const routerPromptForQuery = (await readWire(wireLog)).findLast((f) => {
    if (f.direction !== 'in' || f.method !== 'session/prompt') return false
    const blocks = f.params?.prompt ?? []
    return blocks.some((b) => b._meta?.['hachimi/context'] === 'router') && promptText(f).includes(routerQuery)
  })
  expect(routerPromptForQuery).toBeDefined()
  const routerText = promptText(routerPromptForQuery!)
  expect(routerText).toContain('数据库选型（PostgreSQL vs SQLite）待拍板')
  expect(routerText).toContain('依据主对话偏好使用 pnpm')
}, 30_000)

it('enforces 2-reply loop cap -> 3rd turn forced escalation -> human reply resets counter & resolves card, while localId replay does not reset', async () => {
  const wireLog = join(fixture.isolation.root, 'supervisor-test2.wire')
  const scenario = {
    steps: [],
    variants: [
      { channel: 'worker', startsWith: '第1轮起始', steps: [chunk('第1轮问题？')] },
      { channel: 'worker', contains: '代回第1次', steps: [chunk('第2轮问题？')] },
      { channel: 'worker', contains: '代回第2次', steps: [chunk('第3轮问题？')] },
      { channel: 'worker', startsWith: '人工拍板继续', steps: [chunk('收到人工拍板，继续第4轮提问？')] },
      { channel: 'worker', contains: '重置后代回', steps: [chunk('重置后代回已完成')] },
      // Order triage/reply from latest turn to earliest turn to avoid matching older transcript lines.
      {
        channel: 'supervisor_triage',
        contains: '重置后代回已完成',
        steps: [chunk('{"route":"silent","category":"none","summary":"全部完成","reason":"无需再打扰"}')],
      },
      {
        channel: 'supervisor_triage',
        contains: '继续第4轮提问？',
        steps: [chunk('{"route":"auto_reply_candidate","category":"question","summary":"第4轮问题","reason":"计数重置后可代回"}')],
      },
      {
        channel: 'supervisor_triage',
        contains: '第3轮问题？',
        steps: [chunk('{"route":"auto_reply_candidate","category":"decision","summary":"第3轮达到上限待拍板","reason":"连续第3次请求"}')],
      },
      {
        channel: 'supervisor_triage',
        contains: '第2轮问题？',
        steps: [chunk('{"route":"auto_reply_candidate","category":"question","summary":"第2轮问题","reason":"规则2"}')],
      },
      {
        channel: 'supervisor_triage',
        contains: '第1轮问题？',
        steps: [chunk('{"route":"auto_reply_candidate","category":"question","summary":"第1轮问题","reason":"规则1"}')],
      },
      {
        channel: 'supervisor_reply',
        contains: '继续第4轮提问？',
        steps: [chunk('{"decision":"reply","replyText":"重置后代回","reason":"计数已清零"}')],
      },
      {
        channel: 'supervisor_reply',
        contains: '第2轮问题？',
        steps: [chunk('{"decision":"reply","replyText":"代回第2次","reason":"规则2"}')],
      },
      {
        channel: 'supervisor_reply',
        contains: '第1轮问题？',
        steps: [chunk('{"decision":"reply","replyText":"代回第1次","reason":"规则1"}')],
      },
    ],
  }

  await fixture.start(scenario, { fakeWireLog: wireLog })
  const threads = threadApi(fixture)
  const created = await threads.create({ localId: randomUUID(), title: '循环上限验证', text: '第1轮起始' })
  const threadId = created.taskThread.sessionId

  // Wait until round 3 reaches forced escalation (checkin card created without calling supervisor_reply a 3rd time).
  await expect.poll(async () => {
    const boot = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV4=1')).json())
    return boot.tailMessages.find((m) => m.threadCheckin?.threadSessionId === threadId)?.threadCheckin
  }, poll).toMatchObject({
    summary: '第3轮达到上限待拍板',
    resolvedAtMs: null,
  })

  {
    using db = openDatabase(fixture.isolation.database)
    const row = db.prepare('SELECT consecutive_auto_replies FROM task_threads WHERE session_id = ?').get(threadId)
    expect(Number(row?.consecutive_auto_replies)).toBe(2)
  }

  const replyPromptsBeforeHuman = (await readWire(wireLog)).filter(
    (f) => f.direction === 'in' && f.method === 'session/prompt' && promptText(f).includes('SUBSESSION_SUPERVISOR_REPLY'),
  )
  expect(replyPromptsBeforeHuman).toHaveLength(2)

  // Send human message -> resets counter to 0, resolves card with 'replied', and allows round 4 auto_reply.
  const humanLocalId = randomUUID()
  const humanSent = await threads.send(threadId, humanLocalId, '人工拍板继续')

  await expect.poll(async () => {
    const msgs = await threads.messages(threadId, '?taskThreadsV4=1')
    return msgs.some((m) => m.role === 'assistant' && m.text.includes('重置后代回已完成'))
  }, poll).toBe(true)
  await expect.poll(() => {
    using db = openDatabase(fixture.isolation.database)
    const pending = db.prepare("SELECT count(*) AS n FROM task_thread_supervisor_jobs WHERE thread_session_id = ? AND status IN ('pending','running')").get(threadId)
    return Number(pending?.n)
  }, poll).toBe(0)

  const bootAfterHuman = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV4=1')).json())
  const resolvedCard = bootAfterHuman.tailMessages.find((m) => m.threadCheckin?.threadSessionId === threadId)
  expect(resolvedCard?.threadCheckin).toMatchObject({
    resolvedReason: 'replied',
  })
  expect(resolvedCard?.threadCheckin?.resolvedAtMs).toEqual(expect.any(Number))

  const msgsAfterHuman = await threads.messages(threadId, '?taskThreadsV4=1')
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
}, 30_000)

it('suppresses supervisor when client is actively viewing, escalates failure as blocker, and enforces v3 vs v4 protocol projection', async () => {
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
        channel: 'supervisor_triage',
        contains: '触发失败任务',
        steps: [chunk('{"route":"notify_user","category":"blocker","summary":"子会话执行异常中断","reason":"进程异常退出"}')],
      },
      {
        channel: 'supervisor_triage',
        contains: '在场完成的提问',
        steps: [chunk('{"route":"notify_user","category":"question","summary":"若未抑制则弹卡","reason":"需要用户回答"}')],
      },
      {
        channel: 'worker',
        startsWith: '触发失败任务',
        steps: [chunk('执行出错前输出'), { type: 'fault', mode: 'exit' }],
      },
    ],
  }

  await fixture.start(scenario, { fakeWireLog: wireLog })
  const threads = threadApi(fixture)
  const initialBoot = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV4=1')).json())
  const primaryId = initialBoot.session.id

  const wsV4 = await connectWs(fixture, { level: 4, activeSessionId: primaryId })
  const wsV3 = await connectWs(fixture, { level: 3, activeSessionId: null })
  try {
    const created = await threads.create({ localId: randomUUID(), title: '在场与兼容验证', text: '在场门控任务' })
    const threadXId = created.taskThread.sessionId
    await expect.poll(() => fixture.reached('hold-worker'), poll).toBe(true)

    wsV4.setAppState('active', threadXId)
    await wsV4.pingPong()
    await fixture.release('hold-worker')

    await expect.poll(() => {
      using db = openDatabase(fixture.isolation.database)
      return db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE thread_session_id = ?').get(threadXId)?.status
    }, poll).toBe('suppressed')

    const bootAfterSuppressed = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV4=1')).json())
    expect(bootAfterSuppressed.tailMessages.filter((m) => m.threadCheckin)).toHaveLength(0)
    const triagePromptsAfterSuppressed = (await readWire(wireLog)).filter(
      (f) => f.direction === 'in' && f.method === 'session/prompt' && promptText(f).includes('SUBSESSION_SUPERVISOR_TRIAGE'),
    )
    expect(triagePromptsAfterSuppressed).toHaveLength(0)

    // Leave subsession so the failure turn triggers a blocker checkin card.
    wsV4.setAppState('active', primaryId)
    await wsV4.pingPong()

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

    const bootV4 = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV4=1')).json())
    expect(bootV4.taskThreadsLevel).toBe(4)
    const blockerMsg = bootV4.tailMessages.find((m) => m.threadCheckin?.threadSessionId === threadXId)
    expect(blockerMsg?.threadCheckin).toMatchObject({
      category: 'blocker',
      resolvedAtMs: null,
    })

    // Verify wsV4 received threadCheckin while wsV3 stripped it.
    await expect.poll(() => wsV4.frames.some((f) => f.type === 'message.created' && f.message.id === blockerMsg?.id), poll).toBe(true)
    await expect.poll(() => wsV3.frames.some((f) => f.type === 'message.created' && f.message.id === blockerMsg?.id), poll).toBe(true)

    const v4Frame = wsV4.frames.find((f) => f.type === 'message.created' && f.message.id === blockerMsg?.id)
    expect(v4Frame && v4Frame.type === 'message.created' ? v4Frame.message.threadCheckin?.category : undefined).toBe('blocker')

    const v3Raw = wsV3.rawFrames.find((raw) => raw.type === 'message.created' && (raw.message as { id?: string } | undefined)?.id === blockerMsg?.id)
    expect(v3Raw).toBeDefined()
    expect('threadCheckin' in (v3Raw!.message as Record<string, unknown>)).toBe(false)

    // Verify REST primary/bootstrap?taskThreadsV3=1 omits taskThreadsLevel=4 and strips threadCheckin,
    // and task-threads/:id/bootstrap?taskThreadsV3=1 reports taskThreadsLevel === 3.
    const bootV3 = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV3=1')).json())
    expect(bootV3.taskThreadsLevel).toBeUndefined()
    const v3Msg = bootV3.tailMessages.find((m) => m.id === blockerMsg?.id)
    expect(v3Msg).toBeDefined()
    expect(v3Msg?.threadCheckin).toBeUndefined()

    const threadBootV3 = taskThreadBootstrapSchema.parse(await (await fixture.api('task-threads/' + threadXId + '/bootstrap?taskThreadsV3=1')).json())
    expect(threadBootV3.taskThreadsLevel).toBe(3)
    const threadBootV4 = taskThreadBootstrapSchema.parse(await (await fixture.api('task-threads/' + threadXId + '/bootstrap?taskThreadsV4=1')).json())
    expect(threadBootV4.taskThreadsLevel).toBe(4)

    // Switch wsV4 back to threadX -> wsV4 gets checkin_resolved (viewed), wsV3 gets zero checkin_resolved frames.
    wsV4.setAppState('active', threadXId)
    await wsV4.pingPong()
    await wsV3.pingPong()

    await expect.poll(() => wsV4.frames.some(
      (f) => f.type === 'task_thread.checkin_resolved' && f.threadSessionId === threadXId && f.resolvedReason === 'viewed',
    ), poll).toBe(true)
    expect(wsV3.frames.some((f) => f.type === 'task_thread.checkin_resolved')).toBe(false)
  } finally {
    await Promise.all([wsV4.close(), wsV3.close()])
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
        channel: 'supervisor_triage',
        contains: '重启恢复测试输出',
        steps: [
          gate('supervisor-inflight'),
          chunk('{"route":"notify_user","category":"milestone","summary":"重启恢复后的里程碑卡","reason":"恢复验收"}'),
        ],
      },
    ],
  }

  await fixture.start(initialScenario)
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
  const bootBeforeKill = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV4=1')).json())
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
        channel: 'supervisor_triage',
        contains: '重启恢复测试输出',
        steps: [
          chunk('{"route":"notify_user","category":"milestone","summary":"重启恢复后的里程碑卡","reason":"恢复验收"}'),
        ],
      },
    ],
  }
  await fixture.start(recoveredScenario)

  await expect.poll(async () => {
    const boot = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV4=1')).json())
    return boot.tailMessages.filter((m) => m.threadCheckin?.summary === '重启恢复后的里程碑卡').length
  }, poll).toBe(1)

  const bootAfterRecover = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV4=1')).json())
  expect(bootAfterRecover.tailMessages.filter((m) => m.threadCheckin?.threadSessionId === threadId)).toHaveLength(1)
  {
    using db = openDatabase(fixture.isolation.database)
    expect(db.prepare('SELECT count(*) AS n FROM task_thread_checkins WHERE source_turn_id = ?').get(sourceTurnId)).toEqual({ n: 1 })
    expect(db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(sourceTurnId)).toEqual({ status: 'notified_user' })
  }
}, 25_000)
