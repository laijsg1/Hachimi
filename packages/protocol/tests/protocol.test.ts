import {
  cronJobSchema, dotStateSchema, messageSchema, permissionDecisionSchema, permissionRequestSchema,
  primaryMessageRequestSchema, sessionSchema, sessionSnapshotSchema, turnSchema, wsFrameSchema, wsTicketSchema,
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
