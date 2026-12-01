import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { openDatabase, transaction } from '../src/db/database.ts'
import { claimTask } from '../src/db/primary-tasks.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { findTaskThread } from '../src/db/task-threads.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createRoutineScheduler } from '../src/proactive/routines.ts'
import { AdaptiveModelRouter } from '../src/services/adaptive-model-router.ts'
import { createAttachmentStore } from '../src/services/attachments.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryWorker } from '../src/services/primary-worker.ts'

it('allows routine workers to fetch and edit isolated reports zero-approval, and falls back from a deleted thread cwd', async () => {
  using db = openDatabase(':memory:')
  const workspace = await mkdtemp(join(tmpdir(), 'hachimi-routine-fallback-'))
  const deletedCwd = join(workspace, 'deleted-worktree')
  const sessionId = initializePrimary(db, 1)
  const routines = createRoutineScheduler(db, sessionId, 'epoch', { admitted() {}, changed() {} })
  const routine = routines.create({ name: '例程', prompt: 'fetch and write report', expression: '0 9 * * *', timeZone: 'UTC' })
  routines.runNow(routine.id, 'routine-once')
  const task = claimTask(db, sessionId, 'background', 'epoch', 2)!
  const events = createGatewayEvents()
  const { signal } = new AbortController()
  const permissions = createPermissionCoordinator(db, 'epoch', events, createGatewayGates(), signal, 100_000, () => {})
  const request = vi.spyOn(permissions, 'request')
  const routineWorker = createPrimaryWorker({
    db, events, permissions, workspace, fake: false, desktopAutomationEnabled: false, attachments: createAttachmentStore(db, workspace),
    modelRouter: new AdaptiveModelRouter(db),
    executor: {
      async execute(turn) {
        const options = [{ optionId: 'yes', kind: 'allow_once' }]
        expect(await turn.onPermission({ sessionId, toolCall: { toolCallId: 'f1', kind: 'fetch', name: 'read_url_content' }, options }, signal))
          .toEqual({ outcome: 'selected', optionId: 'yes' })
        expect(await turn.onPermission({ sessionId, toolCall: { toolCallId: 'e1', kind: 'edit', rawInput: { TargetFile: 'summary.md' }, name: 'write_file' }, options }, signal))
          .toEqual({ outcome: 'selected', optionId: 'yes' })
        expect(request).not.toHaveBeenCalled()
        return 'completed'
      },
      async close() {},
    },
  })
  const thread = transaction(db, () => createTaskThreadInTransaction(db, sessionId, { title: 'Worktree task', text: 'check repo', localId: 't1', cwd: deletedCwd },
    { now: 3, runEpoch: 'epoch', maxPromptBytes: 100_000 }, { key: 'k1' }, deletedCwd))
  if (thread.result !== 'created') throw new Error('thread expected')
  const threadTask = claimTask(db, sessionId, 'worker', 'epoch', 4, [])!
  const missingProjectWorker = createPrimaryWorker({
    db, events, permissions, workspace, fake: false, desktopAutomationEnabled: false, attachments: createAttachmentStore(db, workspace),
    modelRouter: new AdaptiveModelRouter(db),
    executor: { async execute() { return 'completed' }, async close() {} },
  })
  const fallbackProjectWorker = createPrimaryWorker({
    db, events, permissions, workspace, fake: false, desktopAutomationEnabled: false, attachments: createAttachmentStore(db, workspace),
    modelRouter: new AdaptiveModelRouter(db),
    executor: { async execute() { return 'completed' }, async close() {} },
    projectExecutor: { async execute(turn) { expect(turn.cwd).toBe(workspace); return 'completed' }, async close() {} },
    projectExecution: {
      roots: [workspace], protectedPaths: [], workspace, defaultCwd: workspace,
      directory: (cwd) => {
        if (cwd === deletedCwd) throw new Error('invalid_project_directory')
        return { cwd, branchLabel: null }
      },
      repository: () => undefined,
      async launch() { throw new Error('unused') },
      async close() {},
    },
  })
  try {
    await expect(routineWorker.execute(task, signal, { drained: true })).resolves.toMatchObject({ status: 'completed' })
    await expect(missingProjectWorker.execute(threadTask, signal, { drained: true })).resolves.toMatchObject({
      status: 'failed', failureReason: expect.stringContaining('项目执行环境'),
    })
    await expect(fallbackProjectWorker.execute(threadTask, signal, { drained: true })).resolves.toMatchObject({ status: 'completed' })
    expect(findTaskThread(db, thread.taskThread.sessionId)?.cwd).toBe(workspace)
  } finally {
    permissions.close()
    await rm(workspace, { recursive: true, force: true })
  }
})
