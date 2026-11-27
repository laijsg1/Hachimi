import { fileURLToPath } from 'node:url'
import type { PermissionDecision } from '@hachimi/protocol'
import { expect, it, vi } from 'vitest'
import { toolKinds } from '../src/acp/session-updates.ts'
import { openDatabase } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { bootstrapPrimary } from '../src/db/primary-read.ts'
import { claimTask } from '../src/db/primary-tasks.ts'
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
