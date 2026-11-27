import { fileURLToPath } from 'node:url'
import type { PermissionDecision } from '@hachimi/protocol'
import { expect, it, vi } from 'vitest'
import { toolKinds } from '../src/acp/session-updates.ts'
import { openDatabase } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { bootstrapPrimary } from '../src/db/primary-read.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import { initializePrimary, readSessionConfig } from '../src/db/workbench-state.ts'
import { createAttachmentStore } from '../src/services/attachments.ts'
import { createDesktopLease, desktopTarget } from '../src/services/desktop-lease.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryWorker } from '../src/services/primary-worker.ts'

it.each([...toolKinds, undefined])('handles %s permissions through the non-fake primary worker', async (kind) => {
  using db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, 1)
  admitPrimaryMessage(db, sessionId, { localId: 'input', text: 'input' }, {
    now: 2, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes: 12 * 1024 ** 2,
  })
  const task = claimTask(db, sessionId, 'worker', 'epoch', 2)
  if (!task) throw new Error('worker expected')
  const events = createGatewayEvents()
  const { signal } = new AbortController()
  const permissions = createPermissionCoordinator(db, 'epoch', events, createGatewayGates(), signal, 100_000, () => {})
  const request = vi.spyOn(permissions, 'request')
  const workspace = fileURLToPath(new URL('./fixtures/', import.meta.url))
  const once: PermissionDecision = { outcome: 'selected', optionId: 'one' }
  const always: PermissionDecision = { outcome: 'selected', optionId: 'session' }
  const cancelled: PermissionDecision = { outcome: 'cancelled' }
  const readOnly = kind === 'read' || kind === 'search'
  const unknown = !kind || kind === 'think' || kind === 'other'
  const worker = createPrimaryWorker({
    db, events, permissions, workspace, fake: false, attachments: createAttachmentStore(db, workspace),
    config: () => readSessionConfig(db), negotiated() {},
    executor: {
      async execute(turn) {
        const toolCallId = 'tool'
        if (kind === 'search') await turn.onUpdate({ type: 'tool_call', sessionId, toolCallId, kind })
        if (kind === 'execute') await turn.onUpdate({ type: 'tool_call', sessionId, toolCallId, kind: 'read' })
        if (kind === 'fetch') {
          await turn.onUpdate({ type: 'tool_call_update', sessionId, toolCallId, kind })
          await turn.onUpdate({ type: 'tool_call', sessionId, toolCallId, kind: 'read' })
        }
        const explicitKind = kind === 'search' || kind === 'fetch' ? undefined : kind
        const outcome = turn.onPermission({ sessionId, toolCall: { toolCallId, kind: explicitKind }, options: [
          { kind: 'allow_once', optionId: 'one' },
          { kind: 'allow_always', optionId: 'session' },
          { kind: 'reject_always', optionId: 'never' },
        ] }, signal)
        const bootstrap = () => bootstrapPrimary(db, sessionId, 'epoch', 50, 20, Date.now())
        if (readOnly) {
          expect(request).not.toHaveBeenCalled()
          expect(bootstrap().pendingPermissions).toEqual([])
          expect(await outcome).toEqual(once)
          return 'completed'
        }
        expect(request).toHaveBeenCalledTimes(1)
        const [permission] = bootstrap().pendingPermissions
        if (!permission) throw new Error('approval expected')
        expect(permission.options.map(({ kind }) => kind)).toEqual(unknown ? [] : ['allow_once', 'allow_always'])
        expect(await permissions.resolve(permission.id, unknown ? always : { outcome: 'selected', optionId: 'never' }))
          .toMatchObject({ result: 'invalid_option' })
        expect(await permissions.resolve(permission.id, unknown ? cancelled : always)).toMatchObject({
          result: 'resolved', permission: { status: unknown ? 'cancelled' : 'approved' },
        })
        expect(await outcome).toEqual(unknown ? cancelled : always)
        if (kind === 'execute' || kind === 'edit') {
          expect(bootstrap().pendingReceipts).toEqual([expect.objectContaining({
            toolCallId, status: 'dispatched_unknown', targetSummary: permission.targetSummary,
          })])
          await turn.onUpdate({ type: 'tool_call_update', sessionId, toolCallId, status: 'completed' })
          expect(bootstrap().pendingReceipts).toEqual([])
        }
        return 'completed'
      },
      async close() {},
    },
  })
  try {
    await expect(worker.execute(task, signal, { drained: true })).resolves.toMatchObject({ status: 'completed' })
  } finally {
    permissions.close()
  }
})

it('holds the desktop lease until a throwing worker becomes quiescent', async () => {
  using db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, 1)
  admitPrimaryMessage(db, sessionId, { localId: 'input', text: 'browse', desktop: true }, {
    now: 2, runEpoch: 'epoch', deterministic: true, desktop: true, maxPromptBytes: 100_000,
  })
  const task = claimTask(db, sessionId, 'worker', 'epoch', 2)
  if (!task) throw new Error('worker expected')
  const events = createGatewayEvents()
  const { signal } = new AbortController()
  const permissions = createPermissionCoordinator(db, 'epoch', events, createGatewayGates(), signal, 100_000, () => {})
  const workspace = fileURLToPath(new URL('./fixtures/', import.meta.url))
  const desktop = createDesktopLease(desktopTarget('127.0.0.1:5901'))
  const quiescence = Promise.withResolvers<void>()
  const worker = createPrimaryWorker({
    db, events, permissions, desktop, workspace, fake: false, attachments: createAttachmentStore(db, workspace),
    config: () => readSessionConfig(db), negotiated() {},
    executor: {
      execute(turn) {
        turn.onIsolated?.(quiescence.promise)
        throw new Error('worker failed while draining')
      },
      async close() {},
    },
  })
  const state: { drained: boolean; quiescence?: Promise<unknown> } = { drained: true }
  try {
    await expect(worker.execute(task, signal, state)).rejects.toThrow('worker failed while draining')
    expect(state.drained).toBe(false)
    expect(desktop.ownsAgent({ turnId: task.id, generation: task.generation })).toBe(true)
    expect(desktop.issue('human', 'takeover')).toBeUndefined()
  } finally {
    quiescence.resolve()
    await state.quiescence
    permissions.close()
  }
  expect(desktop.issue('human', 'takeover')).toBeDefined()
  desktop.release('human')
})

it.each(['short', 'long', 'cancelled'] as const)('bounds persistent assistant updates for a %s worker', async (mode) => {
  vi.useFakeTimers({ now: 100_000, toFake: ['Date', 'setInterval', 'clearInterval'] })
  try {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, Date.now())
    const input = { localId: 'once', text: '请搜索公开资料' }
    const options = { now: Date.now(), runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes: 100_000 }
    expect(admitPrimaryMessage(db, sessionId, input, options).result).toBe('created')
    expect(admitPrimaryMessage(db, sessionId, input, options).result).toBe('existing')
    const task = claimTask(db, sessionId, 'worker', 'epoch', Date.now())
    if (!task) throw new Error('worker expected')
    const events = createGatewayEvents()
    const controller = new AbortController()
    const { signal } = controller
    const permissions = createPermissionCoordinator(db, 'epoch', events, createGatewayGates(), signal, 100_000, () => {})
    const workspace = fileURLToPath(new URL('./fixtures/', import.meta.url))
    const entered = Promise.withResolvers<void>()
    const done = Promise.withResolvers<void>()
    const pushed: string[] = []
    events.subscribe((frame) => { if (frame.type === 'message.created') pushed.push(frame.message.text) }, 'active', () => true, 2)
    const worker = createPrimaryWorker({
      db, events, permissions, workspace, fake: false, attachments: createAttachmentStore(db, workspace),
      config: () => readSessionConfig(db), negotiated() {}, progressIntervalMs: 100,
      executor: {
        async execute(turn) {
          entered.resolve()
          await done.promise
          if (signal.aborted) return 'cancelled'
          await turn.onUpdate({ type: 'agent_message_chunk', sessionId, text: '完整结果' })
          return 'completed'
        },
        async close() {},
      },
    })
    const run = worker.execute(task, signal, { drained: true })
    const timeline = () => bootstrapPrimary(db, sessionId, 'epoch', 50, 20, Date.now()).tailMessages
      .filter(({ role }) => role === 'assistant')
    await entered.promise
    vi.advanceTimersByTime(99)
    expect(timeline().map(({ text }) => text)).toEqual(['好的，我先帮你查一下。'])
    if (mode === 'long') {
      for (const expected of [1, 2, 3]) {
        vi.advanceTimersByTime(expected === 1 ? 1 : 100)
        expect(pushed).toHaveLength(expected)
      }
      vi.advanceTimersByTime(3000)
      expect(pushed).toHaveLength(3)
    }
    if (mode === 'cancelled') {
      controller.abort()
      vi.advanceTimersByTime(3000)
      expect(pushed).toEqual([])
    }
    done.resolve()
    const { status, reply } = await run
    expect(status).toBe(mode === 'cancelled' ? 'cancelled' : 'completed')
    completeTask(db, task, status === 'completed' ? 'completed' : 'cancelled', Date.now(), null, reply)
    vi.advanceTimersByTime(3000)
    const messages = timeline()
    expect(messages).toHaveLength(mode === 'long' ? 5 : mode === 'short' ? 2 : 1)
    expect(new Set(messages.map(({ text }) => text)).size).toBe(messages.length)
    expect(messages.slice(1, 1 + pushed.length).map(({ text }) => text)).toEqual(pushed)
    if (mode === 'long') expect(messages.slice(0, 4).map(({ createdAtMs }) => createdAtMs)).toEqual([100_000, 100_100, 100_200, 100_300])
    if (mode !== 'cancelled') expect(messages.at(-1)).toMatchObject({ text: '完整结果', kind: 'worker_result' })
    permissions.close()
  } finally {
    vi.useRealTimers()
  }
})
