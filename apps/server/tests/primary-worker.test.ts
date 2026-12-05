import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PermissionDecision } from '@hachimi/protocol'
import { expect, it, vi } from 'vitest'
import { toolKinds } from '../src/acp/session-updates.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { bootstrapPrimary, readTaskContext } from '../src/db/primary-read.ts'
import { claimTask, completeTask, readTurnInput } from '../src/db/primary-tasks.ts'
import { listMessagesV2 } from '../src/db/sessions.ts'
import { beginCancellation, settleCancellation } from '../src/db/steering.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { findTaskThread } from '../src/db/task-threads.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { AdaptiveModelRouter } from '../src/services/adaptive-model-router.ts'
import { createAttachmentStore } from '../src/services/attachments.ts'
import { createDesktopLease, desktopTarget } from '../src/services/desktop-lease.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { gatewayOptions } from '../src/services/gateway-options.ts'
import { gatewaySessionCache } from '../src/services/gateway-session-cache.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryWorker } from '../src/services/primary-worker.ts'
import { workerDelta, workerPrompt } from '../src/services/worker-prompt.ts'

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
  const readOnly = kind === 'read' || kind === 'search' || kind === 'fetch'
  const unknown = !kind || kind === 'think' || kind === 'other'
  const worker = createPrimaryWorker({
    db, events, permissions, workspace, fake: false, desktopAutomationEnabled: false, attachments: createAttachmentStore(db, workspace),
    modelRouter: new AdaptiveModelRouter(db),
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
        expect(permission.options.map(({ kind }) => kind)).toEqual(['allow_once', 'allow_always'])
        expect(await permissions.resolve(permission.id, { outcome: 'selected', optionId: 'never' }))
          .toMatchObject({ result: 'invalid_option' })
        expect(await permissions.resolve(permission.id, always)).toMatchObject({
          result: 'resolved', permission: { status: 'approved' },
        })
        expect(await outcome).toEqual(always)
        if (kind === 'execute' || kind === 'edit' || !kind || kind === 'other') {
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

it('keeps takeover available when a legacy desktop request fails before any browser call', async () => {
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
    db, events, permissions, desktop, workspace, fake: false, desktopAutomationEnabled: false, attachments: createAttachmentStore(db, workspace),
    modelRouter: new AdaptiveModelRouter(db),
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
    expect(state.quiescence).toBeDefined()
    expect(await Promise.race([state.quiescence!.then(() => 'settled'), Promise.resolve('draining')])).toBe('draining')
    expect(desktop.issue('human', 'takeover')).toBeDefined()
  } finally {
    quiescence.resolve()
    await state.quiescence
    permissions.close()
  }
  expect(desktop.release('human')).toBe(true)
})

it.each(['short', 'long', 'quiet', 'cancelled'] as const)('bounds persistent assistant updates for a %s worker', async (mode) => {
  vi.useFakeTimers({ now: 100_000, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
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
    const entered = Promise.withResolvers<Parameters<Parameters<typeof createPrimaryWorker>[0]['executor']['execute']>[0]>()
    const done = Promise.withResolvers<void>()
    const pushed: string[] = []
    const labels: string[] = []
    events.subscribe((frame) => {
      if (frame.type === 'message.created') pushed.push(frame.message.text)
      if (frame.type === 'dot.state' && frame.state.status === 'working') labels.push(frame.state.label)
    }, 'active', () => true, 2)
    const worker = createPrimaryWorker({
      db, events, permissions, workspace, fake: false, desktopAutomationEnabled: false, attachments: createAttachmentStore(db, workspace),
      modelRouter: new AdaptiveModelRouter(db),
      executor: {
        async execute(turn) {
          entered.resolve(turn)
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
    const turn = await entered.promise
    const observe = (kind: 'search' | 'fetch' | 'read' | 'edit', toolCallId = kind as string) => turn.onUpdate({
      type: 'tool_call', sessionId, toolCallId, kind, status: 'in_progress',
    })
    if (mode !== 'quiet') await observe('search')
    vi.advanceTimersByTime(99)
    expect(timeline().map(({ text }) => text)).toEqual(['好的，我来处理一下。'])
    if (mode === 'long') {
      expect(labels).toContain('正在检索网页资料。')
      await observe('fetch')
      await observe('read')
      vi.advanceTimersByTime(800)
      expect(labels.at(-1)).toBe('正在读取工作区文件整理内容。')
      await observe('edit')
      vi.advanceTimersByTime(15_000)
      expect(labels.at(-1)).toBe('正在整理并写入报告文件。')
    }
    if (mode === 'cancelled') controller.abort()
    expect(timeline().map(({ text }) => text)).toEqual(['好的，我来处理一下。'])
    expect(pushed).toEqual([])
    done.resolve()
    const { status, reply } = await run
    expect(status).toBe(mode === 'cancelled' ? 'cancelled' : 'completed')
    completeTask(db, task, status === 'completed' ? 'completed' : 'cancelled', Date.now(), null, reply)
    vi.advanceTimersByTime(3000)
    const messages = timeline()
    expect(messages).toHaveLength(mode === 'cancelled' ? 1 : 2)
    expect(new Set(messages.map(({ text }) => text)).size).toBe(messages.length)
    if (mode !== 'cancelled') expect(messages.at(-1)).toMatchObject({ text: '完整结果', kind: 'worker_result' })
    permissions.close()
  } finally {
    vi.useRealTimers()
  }
})

it('allows an isolated report edit and still gates writes outside the report directory', async () => {
  using db = openDatabase(':memory:')
  const workspace = await mkdtemp(join(tmpdir(), 'hachimi-write-scope-'))
  const sessionId = initializePrimary(db, 1)
  admitPrimaryMessage(db, sessionId, { localId: 'input', text: 'write a report' }, {
    now: 2, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes: 100_000,
  })
  const task = claimTask(db, sessionId, 'worker', 'epoch', 2)!
  const events = createGatewayEvents()
  const { signal } = new AbortController()
  const permissions = createPermissionCoordinator(db, 'epoch', events, createGatewayGates(), signal, 100_000, () => {})
  const request = vi.spyOn(permissions, 'request').mockResolvedValue({ outcome: 'cancelled' })
  const worker = createPrimaryWorker({
    db, events, permissions, workspace, fake: false, desktopAutomationEnabled: false, attachments: createAttachmentStore(db, workspace),
    modelRouter: new AdaptiveModelRouter(db),
    executor: {
      async execute(turn) {
        if (!turn.cwd) throw new Error('isolated cwd required')
        const options = [{ optionId: 'yes', kind: 'allow_once' }]
        const approve = (toolCallId: string, target: string) => turn.onPermission({
          sessionId, toolCall: { toolCallId, kind: 'edit', rawInput: { TargetFile: target }, name: 'write_file' }, options,
        }, signal)
        expect(await approve('report', 'notes.md')).toEqual({ outcome: 'selected', optionId: 'yes' })
        expect(request).toHaveBeenCalledTimes(0)
        await symlink(workspace, join(turn.cwd, 'escape'))
        expect(await approve('escape', 'escape/elsewhere.md')).toEqual({ outcome: 'cancelled' })
        expect(await approve('outside', '../elsewhere.md')).toEqual({ outcome: 'cancelled' })
        expect(request).toHaveBeenCalledTimes(2)
        return 'completed'
      },
      async close() {},
    },
  })
  try {
    await expect(worker.execute(task, signal, { drained: true })).resolves.toMatchObject({ status: 'completed' })
  } finally {
    permissions.close()
    await rm(workspace, { recursive: true, force: true })
  }
})

it('syncs sub-thread statusLabel on progress and clears it with final conclusion on completion or failure', async () => {
  using db = openDatabase(':memory:')
  const workspace = await mkdtemp(join(tmpdir(), 'hachimi-thread-sync-'))
  const sessionId = initializePrimary(db, 1)
  const opened = transaction(db, () => createTaskThreadInTransaction(db, sessionId, { title: 'Sync test', text: 'check progress', localId: 'sync-1' },
    { now: 2, runEpoch: 'epoch', maxPromptBytes: 100_000 }, { key: 'k-sync-1' }))
  if (opened.result !== 'created') throw new Error('thread expected')
  const task = claimTask(db, sessionId, 'worker', 'epoch', 3, [])!
  const events = createGatewayEvents()
  const { signal } = new AbortController()
  const permissions = createPermissionCoordinator(db, 'epoch', events, createGatewayGates(), signal, 100_000, () => {})
  const published: (string | null)[] = []
  const v3: string[] = []
  const legacy: string[] = []
  events.subscribe(frame => v3.push(JSON.stringify(frame)), 'active', () => true, 2, 3)
  events.subscribe(frame => legacy.push(frame.type), 'active', () => true, 2, 2)
  const thought = randomUUID(), step = randomUUID()
  const threadHooks = {
    workerEnabled: true,
    desktopEnabled: false,
    directory: (cwd: string) => ({ cwd, branchLabel: null }),
    created() {},
    publish(id: string) { published.push(findTaskThread(db, id)?.statusLabel ?? null) },
  }
  const worker = createPrimaryWorker({
    db, events, permissions, workspace, fake: false, desktopAutomationEnabled: false, attachments: createAttachmentStore(db, workspace),
    modelRouter: new AdaptiveModelRouter(db), threadHooks,
    executor: {
      async execute(turn) {
        await turn.onUpdate({ type: 'agent_thought_chunk', sessionId: task.sessionId, summary: thought })
        await turn.onUpdate({ type: 'agent_message_chunk', sessionId: task.sessionId, text: step })
        expect(findTaskThread(db, task.sessionId)?.latestPreview).toBe(step)
        await turn.onUpdate({ type: 'tool_call', sessionId: task.sessionId, toolCallId: 't1', kind: 'search', status: 'in_progress' })
        expect(findTaskThread(db, opened.taskThread.sessionId)?.statusLabel).toBe('正在检索网页资料。')
        await turn.onUpdate({ type: 'agent_message_chunk', sessionId: task.sessionId, text: '正在整理...\n最终结论：已核实一手来源。' })
        return 'completed'
      },
      async close() {},
    },
  })
  try {
    const result = await worker.execute(task, signal, { drained: true })
    expect(result.status).toBe('completed')
    const thread = findTaskThread(db, opened.taskThread.sessionId)
    expect(thread?.statusLabel).toBeNull()
    expect(thread?.latestPreview).toBe('最终结论：已核实一手来源。')
    expect(result.reply?.text).not.toContain(step)
    expect(v3.join('')).not.toContain(thought)
    expect(v3.join('')).not.toContain('reply.preview')
    expect(v3.filter(frame => JSON.parse(frame).type === 'turn.step').map(frame => JSON.parse(frame).step)).toEqual([{ seq: 0, text: step }])
    expect(legacy).toContain('reply.preview')
    expect(legacy).not.toContain('turn.stream')
    expect(published).toContain('正在检索网页资料。')
    expect(published.at(-1)).toBeNull()
    expect(db.prepare("SELECT text FROM messages WHERE session_id = ? AND kind = 'receipt'").all(task.sessionId)).toEqual([])
  } finally {
    permissions.close()
    await rm(workspace, { recursive: true, force: true })
  }
})

it('holds the visible Worker preview through a 429 retry and commits only the successful result', async () => {
  using db = openDatabase(':memory:')
  const now = Date.now()
  const sessionId = initializePrimary(db, now)
  admitPrimaryMessage(db, sessionId, { localId: 'retry', text: '查找原始访谈' }, {
    now, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes: 100_000,
  })
  const task = claimTask(db, sessionId, 'worker', 'epoch', now)!
  const events = createGatewayEvents()
  const preview = vi.spyOn(events, 'replyPreview')
  const { signal } = new AbortController()
  const permissions = createPermissionCoordinator(db, 'epoch', events, createGatewayGates(), signal, 100_000, () => {})
  const workspace = await mkdtemp(join(tmpdir(), 'hachimi-worker-preview-'))
  const retryEntered = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  let attempts = 0
  const worker = createPrimaryWorker({
    db, events, permissions, workspace, fake: true, desktopAutomationEnabled: false, attachments: createAttachmentStore(db, workspace),
    modelRouter: new AdaptiveModelRouter(db),
    executor: {
      async execute(turn) {
        const first = ++attempts === 1
        const config = { model: first ? 'initial' : 'retry', modelConfig: null, thoughtLevel: null, thoughtLevelConfig: null }
        turn.onNegotiated?.({ ...config, providerVersion: 'fixture' }, config)
        await turn.onUpdate({ type: 'agent_message_chunk', sessionId, text: first ? '首先核对节目原文。' : '在节目档案中找到访谈原文。' })
        if (!first) {
          retryEntered.resolve()
          await finish.promise
          return 'completed'
        }
        turn.onProviderError?.(429)
        return 'failed'
      },
      async close() {},
    },
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const running = worker.execute(task, signal, { drained: true })
  try {
    await retryEntered.promise
    vi.advanceTimersByTime(80)
    expect(preview.mock.calls.map(([, text]) => text)).toEqual(['首先核对节目原文。'])
    finish.resolve()
    const { status, reply } = await running
    expect(attempts).toBe(2)
    expect(status).toBe('completed')
    expect(reply?.text).toBe('在节目档案中找到访谈原文。')
  } finally {
    finish.resolve()
    await running.catch(() => undefined)
    vi.useRealTimers()
    permissions.close()
    await rm(workspace, { recursive: true, force: true })
  }
})

it('R5: keeps drained = true when cancelling a chain worker with draft report files, seals them, and informs the steered/appended successor', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'hachimi-worker-r5-'))
  const dataDir = await mkdtemp(join(tmpdir(), 'hachimi-data-r5-'))
  try {
    using db = openDatabase(join(dataDir, 'test.sqlite'))
    const now = Date.now()
    const epoch = randomUUID()
    const sessionId = initializePrimary(db, now)
    admitPrimaryMessage(db, sessionId, { localId: 'r5-1', text: 'Write analysis report' }, {
      now, runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes: 100_000,
    })
    const gen1 = claimTask(db, sessionId, 'worker', epoch, now + 1)!
    const events = createGatewayEvents()
    const controller = new AbortController()
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), controller.signal, 100_000, () => {})
    const attachments = createAttachmentStore(db, dataDir)
    const sessionCache = await gatewaySessionCache(db, dataDir, {
      ...gatewayOptions({ HACHIMI_DATABASE: join(dataDir, 'test.sqlite'), HACHIMI_AUTH_TOKEN: 'tok' }),
      dataDir,
      launch: { executable: 'agy', args: [], cwd: workspace, fakeAgy: { scenarioPath: 's', dumpPath: 'd', gateDir: dataDir } },
    })
    const seenBlocks: string[] = []
    const worker = createPrimaryWorker({
      db, events, permissions, workspace, fake: true, desktopAutomationEnabled: false, attachments, sessionCache,
      modelRouter: new AdaptiveModelRouter(db),
      executor: {
        sessionCacheBackend: 'local',
        async execute(turn) {
          if (turn.continuation) {
            const kind = turn.continuation.expected ? 'delta' : 'seed'
            seenBlocks.push(JSON.stringify(await turn.continuation.blocks(kind)))
          }
          if (!turn.signal.aborted && seenBlocks.length <= 1 && gen1.id === turn.continuation?.activation.reportScope) {
            const reportDir = join(workspace, 'reports', turn.continuation.activation.reportScope)
            await mkdir(reportDir, { recursive: true })
            await writeFile(join(reportDir, 'draft.md'), '# Partial Analysis\nDraft findings')
            await writeFile(join(reportDir, 'notes.txt'), 'Draft notes')
            controller.abort()
            return 'cancelled'
          }
          return 'completed'
        },
        async close() {},
      },
    })
    const state = { drained: true }
    let cancelling!: NonNullable<ReturnType<typeof beginCancellation>>
    try {
      const workerRun = worker.execute(gen1, controller.signal, state)
      await expect.poll(() => db.prepare("SELECT count(*) AS n FROM session_deliveries WHERE turn_id = ?").get(gen1.id)).toEqual({ n: 1 })
      cancelling = beginCancellation(db, sessionId, gen1.id, gen1.generation, now + 2, 'Also include risks')!
      db.prepare("UPDATE steer_queue SET kind = 'append' WHERE target_turn_id = ? AND status = 'pending'").run(gen1.id)
      const res = await workerRun
      expect(res.status).toBe('cancelled')
      expect(state.drained).toBe(true)

      const settled = settleCancellation(db, cancelling.task, now + 3, epoch, state.drained)!
      expect(settled.task.executionStatus).toBe('cancelled')
      expect(settled.heldSteerInstruction).toBeUndefined()
      expect(settled.successor).toBeDefined()
      const messages = listMessagesV2(db, sessionId, { limit: 50 })
      expect(messages.some((m) => m.text.includes('存在结果待核对的外部操作'))).toBe(false)

      // Draft files remain preserved on disk, sealed in attachments, and recorded on worker_handoffs.
      expect(await readFile(join(workspace, 'reports', gen1.id, 'draft.md'), 'utf8')).toBe('# Partial Analysis\nDraft findings')
      const sealedRows = db.prepare("SELECT name, origin FROM attachments WHERE turn_id = ? AND stored = 1 ORDER BY name").all(gen1.id)
      expect(sealedRows).toEqual([
        { name: 'draft.md', origin: 'report' },
        { name: 'notes.txt', origin: 'report' },
      ])
      expect(db.prepare('SELECT report_manifest FROM worker_handoffs WHERE worker_turn_id = ?').get(gen1.id)).toEqual({
        report_manifest: JSON.stringify([
          { name: 'draft.md', mediaType: 'text/markdown; charset=utf-8' },
          { name: 'notes.txt', mediaType: 'text/plain; charset=utf-8' },
        ]),
      })

      const gen2 = claimTask(db, sessionId, 'worker', epoch, now + 4)!
      expect(gen2.id).toBe(settled.successor!.id)
      const ctx = readTaskContext(db, gen2)
      expect(ctx.partialReports).toEqual(['draft.md', 'notes.txt'])

      const delta = await workerDelta(db, attachments, gen2, ctx, readTurnInput(db, gen2.id), workspace, gen2.id, gen2.inputWatermarkSeq)
      const deltaTexts = delta.filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
      expect(deltaTexts.some((b) => b._meta?.['hachimi/context'] === 'partial-reports' && b.text.includes('draft.md') && b.text.includes('notes.txt'))).toBe(true)

      const cold = await workerPrompt(db, workspace, attachments, gen2, readTurnInput(db, gen2.id), gen2.id, false, false, false, undefined, ctx)
      const coldTexts = cold.filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
      expect(coldTexts.some((b) => b._meta?.['hachimi/context'] === 'partial-reports' && b.text.includes('draft.md') && b.text.includes('notes.txt'))).toBe(true)

      const gen2Res = await worker.execute(gen2, new AbortController().signal, { drained: true })
      expect(gen2Res.status).toBe('completed')
      expect(seenBlocks.at(-1)).toContain('draft.md')
      expect(seenBlocks.at(-1)).toContain('notes.txt')
    } finally {
      permissions.close()
    }
  } finally {
    await rm(workspace, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
})

it('P1-7: seals local partial reports when a cancelled cached worker resolves as interrupted_unknown with drained = true', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'hachimi-worker-p1-7-'))
  const dataDir = await mkdtemp(join(tmpdir(), 'hachimi-data-p1-7-'))
  try {
    using db = openDatabase(join(dataDir, 'test.sqlite'))
    const now = Date.now()
    const epoch = randomUUID()
    const sessionId = initializePrimary(db, now)
    admitPrimaryMessage(db, sessionId, { localId: 'p1-7-1', text: 'Write long analysis' }, {
      now, runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes: 100_000,
    })
    const gen1 = claimTask(db, sessionId, 'worker', epoch, now + 1)!
    const events = createGatewayEvents()
    const controller = new AbortController()
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), controller.signal, 100_000, () => {})
    const attachments = createAttachmentStore(db, dataDir)
    const sessionCache = await gatewaySessionCache(db, dataDir, {
      ...gatewayOptions({ HACHIMI_DATABASE: join(dataDir, 'test.sqlite'), HACHIMI_AUTH_TOKEN: 'tok' }),
      dataDir,
      launch: { executable: 'agy', args: [], cwd: workspace, fakeAgy: { scenarioPath: 's', dumpPath: 'd', gateDir: dataDir } },
    })
    const worker = createPrimaryWorker({
      db, events, permissions, workspace, fake: true, desktopAutomationEnabled: false, attachments, sessionCache,
      modelRouter: new AdaptiveModelRouter(db),
      executor: {
        sessionCacheBackend: 'local',
        async execute(turn) {
          const reportDir = join(workspace, 'reports', turn.continuation!.activation.reportScope)
          await mkdir(reportDir, { recursive: true })
          await writeFile(join(reportDir, 'draft.md'), '# Partial report before force stop')
          controller.abort()
          return 'interrupted_unknown'
        },
        async close() {},
      },
    })
    const state = { drained: true }
    try {
      const res = await worker.execute(gen1, controller.signal, state)
      expect(res.status).toBe('interrupted_unknown')
      expect(state.drained).toBe(true)

      completeTask(db, gen1, 'interrupted_unknown', now + 2, '执行中断，外部结果待核对')
      expect(db.prepare("SELECT name, origin FROM attachments WHERE turn_id = ? AND stored = 1").all(gen1.id)).toEqual([
        { name: 'draft.md', origin: 'report' },
      ])
      expect(db.prepare('SELECT status, report_manifest FROM worker_handoffs WHERE worker_turn_id = ?').get(gen1.id)).toEqual({
        status: 'interrupted_unknown',
        report_manifest: JSON.stringify([{ name: 'draft.md', mediaType: 'text/markdown; charset=utf-8' }]),
      })
    } finally {
      permissions.close()
    }
  } finally {
    await rm(workspace, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
})
