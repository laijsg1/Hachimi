import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { ToolPermission } from '../src/acp/event-collapser.ts'
import type { ModelTierChannel } from '../src/acp/model-tier-channel.ts'
import { openDatabase } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { bootstrapPrimary } from '../src/db/primary-read.ts'
import { claimTask } from '../src/db/primary-tasks.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { AdaptiveModelRouter } from '../src/services/adaptive-model-router.ts'
import { createAttachmentStore } from '../src/services/attachments.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { permissionScreenTimeoutMs, screenPermissionRequest } from '../src/services/permission-screen.ts'
import { prepareWorkerAttempt } from '../src/services/worker-attempt-environment.ts'
import { workerAttemptEvents } from '../src/services/worker-attempt-events.ts'

const usage = { role: 'micro', origin: 'router_intent' } as const
const input = { cwd: '/project', target: 'workspace', rawInput: { CommandLine: 'pnpm install' } }

async function permissionFixture(inference: ModelTierChannel['infer'], governedTool?: string) {
  const workspace = await mkdtemp(join(tmpdir(), 'permission-screen-'))
  const db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, 1)
  admitPrimaryMessage(db, sessionId, { localId: 'input', text: 'work' }, {
    now: 2, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes: 100000,
  })
  const task = claimTask(db, sessionId, 'worker', 'epoch', 2)!
  const events = createGatewayEvents()
  const { signal } = new AbortController()
  const permissions = createPermissionCoordinator(db, 'epoch', events, createGatewayGates(), signal, 60_000, () => {})
  const infer = vi.fn(inference)
  const ctx = {
    db, events, permissions, workspace, fake: false, desktopAutomationEnabled: false, attachments: createAttachmentStore(db, workspace),
    modelRouter: new AdaptiveModelRouter(db), permissionChannel: { infer },
    executor: { async execute() { return 'completed' as const }, async close() {} },
  }
  const environment = await prepareWorkerAttempt(ctx, task, signal, 1)
  if ('error' in environment) throw new Error(environment.error)
  const attempt = workerAttemptEvents(ctx, task, signal, {}, environment)
  const { onPermission, onUpdate } = attempt.handlers(() => governedTool ? { governs: (name) => name === governedTool } : undefined)
  const allowId = randomUUID()
  const toolCall = { kind: 'execute', name: 'run_command', toolCallId: randomUUID(), title: 'Install', rawInput: input.rawInput } as const
  const once = { optionId: allowId, kind: 'allow_once' }
  return {
    infer, permissions, task, toolCall, allowId,
    observeDispatch: () => onUpdate({ type: 'tool_call', sessionId, toolCallId: toolCall.toolCallId, kind: toolCall.kind, status: 'in_progress' }),
    request: (options: ToolPermission['options'] = [once], requestSignal = signal, kind: ToolPermission['toolCall']['kind'] = 'execute') =>
      onPermission({ sessionId, toolCall: { ...toolCall, kind }, options }, requestSignal),
    snapshot: () => bootstrapPrimary(db, sessionId, 'epoch', 50, 20, Date.now()),
    async [Symbol.asyncDispose]() {
      await attempt.stop()
      permissions.close()
      db.close()
      await rm(workspace, { recursive: true, force: true })
    },
  }
}

it('returns the original allow_once ID with the dispatch receipt already recorded', async () => {
  await using f = await permissionFixture(async () => '{"decision":"allow","reason":"Routine package install"}')
  expect(await f.request()).toEqual({ outcome: 'selected', optionId: f.allowId })
  expect(f.infer).toHaveBeenCalledWith('hydrogen', expect.stringContaining(JSON.stringify(input.rawInput)), expect.any(AbortSignal),
    { ...usage, productSessionId: f.task.sessionId, turnId: f.task.id, turnGeneration: f.task.generation }, 'foreground')
  expect(f.snapshot().pendingPermissions).toEqual([])
  expect(f.snapshot().pendingReceipts).toMatchObject([{ toolCallId: f.toolCall.toolCallId, status: 'dispatched_unknown' }])
})

it('uses the same durable receipt when tool progress arrives before permission', async () => {
  await using f = await permissionFixture(async () => '{"decision":"allow"}')
  await f.observeDispatch()
  const [observed] = f.snapshot().pendingReceipts
  expect(observed?.targetSummary).toBe('后台命令')
  expect(await f.request()).toEqual({ outcome: 'selected', optionId: f.allowId })
  expect(f.snapshot().pendingReceipts).toMatchObject([{ id: observed!.id, status: 'dispatched_unknown', targetSummary: '后台命令' }])
  // A repeat request for the same call cannot claim its dispatch a second time.
  expect(await f.request()).toEqual({ outcome: 'cancelled' })
})

it.each(['{"decision":"ask"}', 'not JSON', '{"decision":"allow","extra":true}', '{"decision":"ALLOW"}',
  JSON.stringify({ decision: 'allow', reason: 'x'.repeat(301) }), undefined])('opens a human approval card for %s', async (reply) => {
  await using f = await permissionFixture(async () => reply)
  const outcome = f.request()
  await vi.waitFor(() => expect(f.snapshot().pendingPermissions).toHaveLength(1))
  expect(f.snapshot().pendingReceipts).toEqual([])
  await f.permissions.resolve(f.snapshot().pendingPermissions[0]!.id, { outcome: 'cancelled' })
  expect(await outcome).toEqual({ outcome: 'cancelled' })
})

it.each([
  [{ optionId: 'session', kind: 'allow_always' }], [],
  [{ optionId: 'a', kind: 'allow_once' }, { optionId: 'b', kind: 'allow_once' }],
  [{ optionId: 'same', kind: 'allow_once' }, { optionId: 'same', kind: 'allow_always' }],
].map((options) => ({ options })))('requires one unambiguous raw allow_once even for a read ($options)', async ({ options }) => {
  await using f = await permissionFixture(async () => '{"decision":"allow"}')
  const outcome = f.request(options, undefined, 'read')
  expect(f.infer).not.toHaveBeenCalled()
  expect(f.snapshot().pendingPermissions).toHaveLength(1)
  await f.permissions.resolve(f.snapshot().pendingPermissions[0]!.id, { outcome: 'cancelled' })
  expect(await outcome).toEqual({ outcome: 'cancelled' })
})

it('passes broker tools straight through only when the original request offers allow_once', async () => {
  await using f = await permissionFixture(async () => '{"decision":"ask"}', 'run_command')
  expect(await f.request()).toEqual({ outcome: 'selected', optionId: f.allowId })
  const outcome = f.request([])
  expect(f.infer).not.toHaveBeenCalled()
  const [card] = f.snapshot().pendingPermissions
  expect(card?.options).toContainEqual({ optionId: 'allow_once', kind: 'allow_once' })
  await f.permissions.resolve(card!.id, { outcome: 'cancelled' })
  expect(await outcome).toEqual({ outcome: 'cancelled' })
})

it('ends a stalled inference at permissionScreenTimeoutMs even if the channel ignores abort', async () => {
  const clock = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(clock.signal)
  try {
    const late = Promise.withResolvers<string>()
    const result = screenPermissionRequest(input, new AbortController().signal, { infer: () => late.promise }, usage)
    expect(timeout).toHaveBeenCalledWith(permissionScreenTimeoutMs)
    clock.abort()
    expect(await result).toBe('ask')
    late.resolve('{"decision":"allow"}')
  } finally { timeout.mockRestore() }
})

it('allows a cold-start screening response within permissionScreenTimeoutMs (>5s budget)', async () => {
  const deferred = Promise.withResolvers<string | undefined>()
  let observedSignal: AbortSignal | undefined
  await using f = await permissionFixture(async (_tier, _prompt, signal) => {
    observedSignal = signal
    return deferred.promise
  })
  const clock = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(clock.signal)
  try {
    const outcome = f.request()
    expect(timeout).toHaveBeenCalledWith(permissionScreenTimeoutMs)
    expect(permissionScreenTimeoutMs).toBeGreaterThan(5_000)
    expect(observedSignal?.aborted).toBe(false)
    deferred.resolve('{"decision":"allow","reason":"Cold start finished"}')
    expect(await outcome).toEqual({ outcome: 'selected', optionId: f.allowId })
    expect(f.snapshot().pendingPermissions).toEqual([])
    expect(f.snapshot().pendingReceipts).toMatchObject([{ toolCallId: f.toolCall.toolCallId, status: 'dispatched_unknown' }])
    expect(f.snapshot().pendingReceipts).toHaveLength(1)
  } finally {
    timeout.mockRestore()
  }
})

it('fails closed when the channel is absent or throws', async () => {
  const { signal } = new AbortController()
  expect(await screenPermissionRequest(input, signal, undefined, usage)).toBe('ask')
  expect(await screenPermissionRequest(input, signal, { infer: async () => { throw new Error('offline') } }, usage)).toBe('ask')
})

it('cancels an in-flight approval without creating a card or accepting a late decision', async () => {
  const late = Promise.withResolvers<string>()
  await using f = await permissionFixture(() => late.promise)
  const request = new AbortController()
  const outcome = f.request(undefined, request.signal)
  expect(f.infer).toHaveBeenCalledTimes(1)
  request.abort()
  expect(await outcome).toEqual({ outcome: 'cancelled' })
  late.resolve('{"decision":"allow"}')
  await Promise.resolve()
  await Promise.resolve()
  expect(await f.request(undefined, request.signal)).toEqual({ outcome: 'cancelled' })
  expect(f.infer).toHaveBeenCalledTimes(1)
  expect(f.snapshot()).toMatchObject({ pendingPermissions: [], pendingReceipts: [] })
})
