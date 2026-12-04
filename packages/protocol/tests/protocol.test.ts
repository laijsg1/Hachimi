import {
  createReminderSchema, cronJobSchema, dotStateSchema, messageSchema, modelUsageSummarySchema, permissionDecisionSchema, permissionRequestSchema,
  primaryMessageRequestSchema, replyPreview, sessionSchema, sessionSnapshotSchema, taskThreadAnchorMetaSchema, taskThreadSchema, turnSchema, updateReminderSchema, wsFrameSchema, wsTicketSchema,
} from '../src/index.ts'

const session = { id: 'session-1', title: '调研', createdAtMs: 10, updatedAtMs: 20 }
const turn = {
  id: 'turn-1', sessionId: session.id, userMessageId: 'message-1', executionStatus: 'running',
  runEpoch: 'worker-1', startedAtMs: 20, endedAtMs: null, reason: null,
}
const message = {
  id: 'message-1', sessionId: session.id, turnId: turn.id, seq: 1, localId: 'local-1', role: 'user',
  text: '整理资料', attachments: [], createdAtMs: 20,
}
const permission = {
  id: 'permission-1', sessionId: session.id, turnId: turn.id, toolCallId: 'tool-1',
  action: '阅读', targetSummary: '网页', options: [{ kind: 'allow_once', optionId: 'exact-option' }],
  status: 'pending', createdAtMs: 30, expiresAtMs: 60, runEpoch: turn.runEpoch,
}

describe('shared v1 protocol', () => {
  it('validates sessions, turns, messages and ordering fields', () => {
    expect(sessionSchema.parse(session)).toEqual(session)
    expect(turnSchema.parse(turn)).toEqual(turn)
    expect(turnSchema.safeParse({ ...turn, executionStatus: 'interrupted' }).success).toBe(false)
    expect(messageSchema.parse(message)).toEqual(message)
    expect(messageSchema.safeParse({ ...message, seq: Number.MAX_SAFE_INTEGER + 1 }).success).toBe(false)
    expect(messageSchema.safeParse({ ...message, seq: 0 }).success).toBe(false)
  })

  it('preserves exact option IDs and restricts approval options to actionable choices', () => {
    expect(permissionRequestSchema.parse(permission)).toEqual(permission)
    expect(permissionRequestSchema.safeParse({ ...permission, action: null }).success).toBe(false)
    expect(permissionRequestSchema.safeParse({ ...permission, expiresAtMs: 30 }).success).toBe(false)
    const sessionAllow = { ...permission, options: [{ kind: 'allow_always', optionId: 'session-allow' }] }
    expect(permissionRequestSchema.parse(sessionAllow)).toEqual(sessionAllow)
    expect(permissionRequestSchema.safeParse({ ...sessionAllow, action: null }).success).toBe(false)
    expect(permissionRequestSchema.safeParse({
      ...permission, options: [{ kind: 'reject_always', optionId: 'session-deny' }],
    }).success).toBe(false)
    expect(permissionDecisionSchema.parse({ outcome: 'selected', optionId: 'exact-option' })).toEqual({ outcome: 'selected', optionId: 'exact-option' })
    expect(permissionDecisionSchema.safeParse({ outcome: 'cancelled', optionId: 'exact-option' }).success).toBe(false)
  })

  it('includes the interrupted turn and current pending requests in its recovery schema', () => {
    const snapshot = {
      sessionId: session.id,
      turn: { ...turn, executionStatus: 'interrupted', endedAtMs: 40, reason: 'gateway_restart' },
      pendingPermissions: [permission],
    }
    expect(sessionSnapshotSchema.parse(snapshot)).toEqual(snapshot)
    expect(sessionSnapshotSchema.safeParse({ ...snapshot, sessionId: 'another-session' }).success).toBe(false)
    expect(sessionSnapshotSchema.safeParse({
      ...snapshot, pendingPermissions: [{ ...permission, status: 'expired' }],
    }).success).toBe(false)
  })

  it('validates single-use ticket payloads and reminder jobs', () => {
    expect(wsTicketSchema.parse({ ticket: 'ticket-1', expiresAtMs: 100 })).toEqual({
      ticket: 'ticket-1', expiresAtMs: 100,
    })
    const job = {
      id: 'job-1', sessionId: session.id, expression: '0 9 * * *', timeZone: 'Asia/Shanghai',
      message: '查看报告', enabled: true, createdAtMs: 20, updatedAtMs: 20, nextRunAtMs: 100,
    }
    expect(cronJobSchema.parse(job)).toEqual(job)
    expect(createReminderSchema.parse({
      sessionId: session.id, runAt: '2026-12-01T15:00:00', timeZone: 'Asia/Shanghai', message: '一次性提醒',
    })).toMatchObject({ sessionId: session.id, runAt: '2026-12-01T15:00:00', enabled: true })
    expect(updateReminderSchema.parse({ runAt: '2026-12-01T16:00:00' })).toEqual({ runAt: '2026-12-01T16:00:00' })
  })

  it('accepts persisted messages and ephemeral Dot state without exposing raw ACP data', () => {
    const state = { status: 'working', turnId: turn.id, label: '正在查阅资料', elapsedMs: 32_000 }
    const persistent = { version: 1, kind: 'persistent', type: 'message.created', message }
    const ephemeral = { version: 1, kind: 'ephemeral', type: 'dot.state', sessionId: session.id, state }
    expect(dotStateSchema.parse(state)).toEqual(state)
    expect(wsFrameSchema.parse(persistent)).toEqual(persistent)
    expect(wsFrameSchema.parse(ephemeral)).toEqual(ephemeral)
    expect(wsFrameSchema.safeParse({ ...ephemeral, seq: 2 }).success).toBe(false)
    expect(wsFrameSchema.safeParse({ ...ephemeral, state: { ...state, rawInput: 'secret' } }).success).toBe(false)
    expect(wsFrameSchema.safeParse({ ...persistent, version: 2 }).success).toBe(false)
  })
})

it('accepts optional boolean desktop intent on primary messages', () => {
  const request = { localId: 'desktop', text: '浏览网页' }
  expect(primaryMessageRequestSchema.parse(request)).toEqual(request)
  for (const desktop of [false, true]) {
    expect(primaryMessageRequestSchema.parse({ ...request, desktop })).toEqual({ ...request, desktop })
  }
  expect(primaryMessageRequestSchema.safeParse({ ...request, desktop: 'true' }).success).toBe(false)
})

describe('replyPreview', () => {
  it('preserves plain text and normalizes control characters', () => {
    expect(replyPreview('请保留这个引用来源')).toBe('请保留这个引用来源')
    expect(replyPreview('file_name_v2 and 1.5x at 2 * 3 = 6')).toBe('file_name_v2 and 1.5x at 2 * 3 = 6')
    expect(replyPreview('\u0000提醒\n内容 ' + '字'.repeat(200))).toBe(('提醒 内容 ' + '字'.repeat(200)).slice(0, 160))
  })

  it('strips common markdown syntax cleanly before truncating', () => {
    const markdown = [
      '### 下午安排建议',
      '',
      '- **14:30 – 15:30** 沿河边步道散步',
      '- [x] 去[桥边书店](https://example.com/shop_(1))看书',
      '1. 带上`相机`和 *雨伞* 与 _笔记本_',
      '',
      '> __提示__：~~取消~~并注意 ***保暖***',
      '',
      '| 时间 | 地点 |',
      '| :--- | ---: |',
      '| 14:30 | 河边 |',
      '',
      '```ts',
      'const ready = true',
      '```',
      '---',
    ].join('\n')
    expect(replyPreview(markdown)).toBe(
      '下午安排建议 14:30 – 15:30 沿河边步道散步 去桥边书店看书 带上相机和 雨伞 与 笔记本 提示：取消并注意 保暖 时间 地点 14:30 河边 const ready = true',
    )
    expect(replyPreview('> [!TIP]\n> **安全与隐私合规**：上线前核对权限边界')).toBe(
      '安全与隐私合规：上线前核对权限边界',
    )
  })
})

describe('modelUsageSummarySchema', () => {
  const baseScope = {
    fromMs: 0, toMs: 100, role: null, origin: null, model: null, groupBy: 'role,model' as const,
    attemptsBeforeModelFilter: true as const, attempts: 1, knownCountAttempts: 1, unknownCountAttempts: 0,
    pendingAttempts: 0, attemptCountCoverage: 1, knownExpectedCalls: 2, expectedCalls: 2, overallPairCoverage: 0.5,
  }
  const baseGroup = {
    role: 'worker' as const, model: 'gemini-4-neon', observedCalls: 2, measuredCalls: 1,
    unknownPairs: 1, conflictPairs: 0, pairCoverage: 0.5,
    measuredInputTokens: 100, measuredCacheReadTokens: 30, cacheHitRate: 0.3,
  }

  it('accepts optional or nullable cacheHitRateLowerBound and rejects out-of-range fractions', () => {
    expect(modelUsageSummarySchema.parse({ scope: baseScope, groups: [baseGroup] })).toMatchObject({ groups: [baseGroup] })
    expect(modelUsageSummarySchema.parse({ scope: baseScope, groups: [{ ...baseGroup, cacheHitRateLowerBound: 0.15 }] }))
      .toMatchObject({ groups: [{ cacheHitRateLowerBound: 0.15 }] })
    expect(modelUsageSummarySchema.parse({ scope: baseScope, groups: [{ ...baseGroup, cacheHitRateLowerBound: null }] }))
      .toMatchObject({ groups: [{ cacheHitRateLowerBound: null }] })
    expect(modelUsageSummarySchema.safeParse({ scope: baseScope, groups: [{ ...baseGroup, cacheHitRateLowerBound: -0.01 }] }).success).toBe(false)
    expect(modelUsageSummarySchema.safeParse({ scope: baseScope, groups: [{ ...baseGroup, cacheHitRateLowerBound: 1.01 }] }).success).toBe(false)
  })
})

describe('taskThread backward-compat defaults', () => {
  it('defaults launchState and config when omitted by legacy server payloads', () => {
    const legacyMeta = {
      sessionId: 'thread-1',
      title: 'Legacy task',
      cwd: null,
      branchLabel: null,
      status: 'idle' as const,
      statusLabel: null,
      lastActiveAtMs: 100,
      version: 1,
      latestPreview: null,
    }
    expect(taskThreadAnchorMetaSchema.parse(legacyMeta)).toEqual({
      ...legacyMeta,
      launchState: 'started',
      config: { routingMode: 'auto', model: null, thoughtLevel: null },
    })
    expect(taskThreadSchema.parse({
      ...legacyMeta,
      anchorMessageId: 'anchor-1',
      createdAtMs: 100,
      updatedAtMs: 100,
    })).toMatchObject({
      launchState: 'started',
      config: { routingMode: 'auto', model: null, thoughtLevel: null },
    })
  })
})
