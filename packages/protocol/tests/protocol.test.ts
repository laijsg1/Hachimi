import {
  activeTurnStreamSchema, memoryStateSchema, pairingCreateRequestSchema, pairingCreateResponseSchema, primaryBootstrapSchema, createReminderSchema, cronJobSchema, dotStateSchema, messageSchema, messageV2Schema, modelUsageSummarySchema, permissionDecisionSchema, permissionRequestSchema,
  primaryMessageRequestSchema, projectFrameV1, projectMemoryState, projectMessageV1, projectMessageV2Legacy, projectMessageV2V3, projectMessageV2V4, projectMessageV2V5, projectTaskThreadMessage, projectTaskThreadMessageV1,
  replyPreview, sessionSchema, sessionSnapshotSchema, taskThreadAnchorMetaSchema, taskThreadAutoReplyMetaSchema, taskThreadCheckinMetaSchema, taskThreadMessageRequestSchema, taskThreadSchema,
  turnSchema, turnStepSchema, updateReminderSchema, wsEventSchema, wsFrameSchema, wsFrameV2Schema, wsTicketSchema,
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
    const v2Job = { ...job, status: 'expired' as const, scheduledAtMs: 100, canToggle: false }
    expect(cronJobSchema.parse(v2Job)).toEqual(v2Job)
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

describe('subsession interactive protocol', () => {
  const step = { seq: 0, text: '先查看一下现有实现。' }

  it('validates turnStepSchema, turn.step, incremental turn.stream, and taskThreadMessageRequestSchema', () => {
    expect(turnStepSchema.parse(step)).toEqual(step)
    expect(turnStepSchema.safeParse({ ...step, seq: -1 }).success).toBe(false)

    const msg = {
      id: 'msg-v2', sessionId: 'thread-1', turnId: 'turn-1', seq: 2, localId: null,
      role: 'assistant' as const, kind: 'worker_result' as const, text: '已完成修改。',
      attachments: [], createdAtMs: 80, steps: [step],
    }
    expect(messageV2Schema.parse(msg)).toEqual(msg)

    const req = { localId: 'local-1', text: '补充一个要求', interrupt: true }
    expect(taskThreadMessageRequestSchema.parse(req)).toEqual(req)
    expect(taskThreadMessageRequestSchema.safeParse({ localId: 'local-2' }).success).toBe(false)

    const stepFrame = {
      version: 2 as const, kind: 'ephemeral' as const, type: 'turn.step' as const,
      sessionId: 'thread-1', turnId: 'turn-1', step,
    }
    expect(wsFrameV2Schema.parse(stepFrame)).toEqual(stepFrame)
    expect(projectFrameV1(stepFrame)).toBeUndefined()

    const stream = {
      version: 2 as const, kind: 'ephemeral' as const, type: 'turn.stream' as const,
      sessionId: 'thread-1', turnId: 'turn-1', seq: 2, offset: 0, text: '正在检查测试…',
    }
    expect(wsEventSchema.parse(stream)).toEqual(stream)
    expect(projectFrameV1(stream)).toBeUndefined()
    const snapshot = { turnId: turn.id, generation: 2, userMessageId: message.id, steps: [step],
      activeSeq: 1, activeText: '正在检查', truncatedCount: 0 }
    expect(activeTurnStreamSchema.parse(snapshot)).toEqual(snapshot)
    const capability = primaryBootstrapSchema.pick({ activeTurnStreams: true, taskThreadsLevel: true })
    expect(capability.parse({ activeTurnStreams: [snapshot], taskThreadsLevel: 3 }).activeTurnStreams).toEqual([snapshot])
    expect(capability.parse({ taskThreadsLevel: 4 }).taskThreadsLevel).toBe(4)
    expect(capability.parse({ taskThreadsLevel: 5 }).taskThreadsLevel).toBe(5)
    expect(capability.parse({ taskThreadsLevel: 6 }).taskThreadsLevel).toBe(6)
    expect(capability.parse({ taskThreadsLevel: 7 }).taskThreadsLevel).toBe(7)
    expect(capability.parse({ taskThreadsLevel: 8 }).taskThreadsLevel).toBe(8)
    expect(capability.safeParse({ taskThreadsLevel: 9 }).success).toBe(false)
  })

  it('validates v6 ambientAlert projections across all legacy levels', () => {
    const alertMsg = {
      id: 'msg-alert', sessionId: 'primary-1', turnId: null, seq: 12, localId: null,
      role: 'assistant' as const, text: '【重要提醒 · Gmail】合同需确认', attachments: [], createdAtMs: 120,
      ambientAlert: {
        sourceLabel: 'Gmail',
        items: [{
          recordId: 'msg-1', sourceGrantId: 'grant-1', grantGeneration: 1, sourceLabel: 'Gmail',
          urgency: 'high' as const, title: '合同需确认', summary: '请在今日 18:00 前确认。',
          sender: 'alice@partner.test', subject: 'Contract Review', receivedAtMs: 110,
        }],
      },
    }
    expect(messageV2Schema.parse(alertMsg)).toEqual(alertMsg)
    expect(messageV2Schema.safeParse({ ...alertMsg, role: 'user' }).success).toBe(false)
    expect(messageV2Schema.safeParse({ ...alertMsg, turnId: 'turn-1' }).success).toBe(false)
    expect(messageV2Schema.safeParse({ ...alertMsg, kind: 'worker_result' }).success).toBe(false)
    for (const projected of [
      projectMessageV2V5(alertMsg),
      projectMessageV2V4(alertMsg),
      projectMessageV2V3(alertMsg),
      projectMessageV2Legacy(alertMsg),
    ]) {
      expect('ambientAlert' in projected).toBe(false)
      expect(messageV2Schema.safeParse(projected).success).toBe(true)
    }
    expect('ambientAlert' in projectMessageV1(alertMsg)).toBe(false)
  })

  it('validates v4 supervisor checkin/autoReply projections and app.state activeSessionId', () => {
    const checkin = {
      threadSessionId: 'thread-1',
      threadTitle: '修复构建',
      category: 'decision' as const,
      summary: '确认使用 pnpm 还是 npm',
      repoName: 'demo-repo',
      branchLabel: 'main',
      resolvedAtMs: null,
      resolvedReason: null,
    }
    expect(taskThreadCheckinMetaSchema.parse(checkin)).toEqual(checkin)
    const checkinMsg = {
      id: 'msg-checkin', sessionId: 'primary-1', turnId: null, seq: 10, localId: null,
      role: 'system' as const, kind: 'system_notice' as const, text: 'fallback', attachments: [], createdAtMs: 100,
      threadCheckin: checkin,
    }
    expect(messageV2Schema.parse(checkinMsg)).toEqual(checkinMsg)
    expect('threadCheckin' in projectMessageV2V3(checkinMsg)).toBe(false)
    expect(messageV2Schema.safeParse(projectMessageV2V3(checkinMsg)).success).toBe(true)

    const assistantCheckinMsg = {
      id: 'msg-assistant-checkin', sessionId: 'primary-1', turnId: null, seq: 11, localId: null,
      role: 'assistant' as const, text: '子会话已准备好，是否采用方案 2？', attachments: [], createdAtMs: 110,
      threadCheckin: checkin,
    }
    expect(messageV2Schema.parse(assistantCheckinMsg)).toEqual(assistantCheckinMsg)
    expect(messageV2Schema.safeParse({ ...assistantCheckinMsg, turnId: 'turn-1' }).success).toBe(false)
    expect(messageV2Schema.safeParse({ ...assistantCheckinMsg, kind: 'worker_result' }).success).toBe(false)
    expect(messageV2Schema.safeParse({ ...checkinMsg, role: 'user' }).success).toBe(false)
    expect(messageV2Schema.safeParse({ ...assistantCheckinMsg, autoReply: { sourceTurnId: 'turn-0', reason: 'r' } }).success).toBe(false)

    const v4Assistant = projectMessageV2V4(assistantCheckinMsg)
    expect('threadCheckin' in v4Assistant).toBe(false)
    expect(v4Assistant.role).toBe('assistant')
    expect(v4Assistant.text).toBe(assistantCheckinMsg.text)
    expect(messageV2Schema.safeParse(v4Assistant).success).toBe(true)
    expect(projectMessageV2V4(checkinMsg)).toEqual(checkinMsg)

    const autoReply = { sourceTurnId: 'turn-0', reason: '依据用户偏好' }
    expect(taskThreadAutoReplyMetaSchema.parse(autoReply)).toEqual(autoReply)
    const autoReplyMsg = {
      id: 'msg-ar', sessionId: 'thread-1', turnId: 'turn-1', seq: 4, localId: null,
      role: 'system' as const, text: '使用 pnpm', attachments: [], createdAtMs: 120,
      autoReply, steps: [step],
    }
    expect(messageV2Schema.parse(autoReplyMsg)).toEqual(autoReplyMsg)
    const v3Projected = projectMessageV2V3(autoReplyMsg)
    expect(v3Projected.steps).toEqual([step])
    expect('autoReply' in v3Projected).toBe(false)
    expect(messageV2Schema.safeParse(v3Projected).success).toBe(true)
    expect('steps' in projectMessageV2Legacy(autoReplyMsg)).toBe(false)
    expect('autoReply' in projectMessageV2Legacy(autoReplyMsg)).toBe(false)

    const resolvedFrame = {
      version: 2 as const,
      kind: 'persistent' as const,
      type: 'task_thread.checkin_resolved' as const,
      primarySessionId: 'primary-1',
      threadSessionId: 'thread-1',
      messageIds: ['msg-checkin'],
      resolvedAtMs: 200,
      resolvedReason: 'viewed' as const,
    }
    expect(wsFrameV2Schema.parse(resolvedFrame)).toEqual(resolvedFrame)
    expect(projectFrameV1(resolvedFrame)).toBeUndefined()

    const appState = { version: 2 as const, kind: 'ephemeral' as const, type: 'app.state' as const, state: 'active' as const, activeSessionId: 'thread-1' }
    expect(wsFrameV2Schema.parse(appState)).toEqual(appState)
    expect(projectFrameV1(appState)).toEqual({ version: 1, kind: 'ephemeral', type: 'app.state', state: 'active' })
  })

  it('strips steps from v1 and legacy v2 projections', () => {
    const msg = {
      id: 'msg-v2', sessionId: 'thread-1', turnId: 'turn-1', seq: 2, localId: null,
      role: 'assistant' as const, kind: 'worker_result' as const, text: '已完成修改。',
      attachments: [], createdAtMs: 80, steps: [step],
    }
    for (const project of [projectMessageV2Legacy, projectTaskThreadMessageV1, projectTaskThreadMessage, projectMessageV1]) {
      const future = { ...msg, futureCapability: true }
      expect(project(future)).not.toHaveProperty('futureCapability')
      expect(messageV2Schema.safeParse(project(future)).success).toBe(true)
    }
    expect('steps' in projectMessageV2Legacy(msg)).toBe(false)
    expect('steps' in projectTaskThreadMessageV1(msg)).toBe(false)
    expect('steps' in projectTaskThreadMessage(msg)).toBe(false)
    expect('steps' in projectMessageV1(msg)).toBe(false)
    expect(messageSchema.parse(projectMessageV1(msg))).not.toHaveProperty('steps')
  })

  it('validates extended pairing create request bounds while preserving strict response shape', () => {
    expect(pairingCreateRequestSchema.parse({})).toEqual({})
    expect(pairingCreateRequestSchema.parse({
      label: 'Reviewer',
      role: 'device',
      url: 'https://pair.example.com',
      ttlSeconds: 60,
      maxUses: 1,
    })).toEqual({
      label: 'Reviewer',
      role: 'device',
      url: 'https://pair.example.com',
      ttlSeconds: 60,
      maxUses: 1,
    })
    expect(pairingCreateRequestSchema.parse({ ttlSeconds: 30 * 24 * 3600, maxUses: 20 })).toEqual({
      ttlSeconds: 2_592_000,
      maxUses: 20,
    })
    for (const invalid of [
      { ttlSeconds: 59 },
      { ttlSeconds: 30 * 24 * 3600 + 1 },
      { ttlSeconds: 60.5 },
      { maxUses: 0 },
      { maxUses: 21 },
      { maxUses: 2.5 },
      { extra: true },
    ]) {
      expect(pairingCreateRequestSchema.safeParse(invalid).success).toBe(false)
    }

    const baseResponse = {
      pairing: 'hachimi-pair-v1:ZmFrZQ',
      code: 'secret',
      url: 'https://pair.example.com',
      label: 'Reviewer',
      role: 'device' as const,
      expiresAtMs: 1_900_000_000_000,
    }
    expect(pairingCreateResponseSchema.parse(baseResponse)).toEqual(baseResponse)
    expect(pairingCreateResponseSchema.safeParse({ ...baseResponse, maxUses: 5 }).success).toBe(false)
    expect(pairingCreateResponseSchema.safeParse({ ...baseResponse, remainingUses: 5 }).success).toBe(false)
  })
})

it('accepts both item projections and preserves the legacy category and docs with v32 metadata', () => {
  const item = { id: 'id', category: 'preference', factKey: 'key', content: 'tea', createdAtMs: 1, updatedAtMs: 1 }
  const legacy = { revision: 1, docs: [{ key: 'user', content: 'tea', revision: 1, updatedAtMs: 1 }], items: [item] }
  expect(memoryStateSchema.parse(legacy)).toEqual(legacy)
  const current = { ...legacy, items: [{ ...item, bucket: 'user', handle: 'u1', authorKind: 'thread' }], lastDreamAtMs: 2,
    budgets: { user: { usedBytes: 11, limitBytes: 3584 }, memory: { usedBytes: 0, limitBytes: 7168 } } }
  const parsed = memoryStateSchema.parse(current)
  expect(projectMemoryState(parsed, 'v2')).toEqual(current)
  expect(projectMemoryState(parsed, 'items')).toEqual(legacy)
  expect(projectMemoryState(parsed, 'docs')).toEqual({ docs: legacy.docs, revision: 1 })
})
