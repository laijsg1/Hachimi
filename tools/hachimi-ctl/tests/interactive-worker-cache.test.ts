import { randomUUID } from 'node:crypto'
import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { AgyAcpExecutor } from '../../../apps/server/src/acp/agy-acp-executor.ts'
import type { AgentExecutor } from '../../../apps/server/src/acp/agent-executor.ts'
import { openDatabase, transaction } from '../../../apps/server/src/db/database.ts'
import { claimTask, completeTask, readTurnInput } from '../../../apps/server/src/db/primary-tasks.ts'
import { settleCancellation } from '../../../apps/server/src/db/steering.ts'
import { admitTaskThreadMessage, createTaskThreadInTransaction } from '../../../apps/server/src/db/task-thread-admission.ts'
import { initializePrimary } from '../../../apps/server/src/db/workbench-state.ts'
import { AdaptiveModelRouter } from '../../../apps/server/src/services/adaptive-model-router.ts'
import { createAttachmentStore, maxPromptBytes } from '../../../apps/server/src/services/attachments.ts'
import { createGatewayEvents } from '../../../apps/server/src/services/gateway-events.ts'
import { createGatewayGates } from '../../../apps/server/src/services/gateway-gates.ts'
import { gatewaySessionCache } from '../../../apps/server/src/services/gateway-session-cache.ts'
import { createPermissionCoordinator } from '../../../apps/server/src/services/permission-coordinator.ts'
import { createPrimaryWorker } from '../../../apps/server/src/services/primary-worker.ts'
import { estimateContextBlocksTokens } from '../../../apps/server/src/services/worker-continuation.ts'
import { workerPrompt } from '../../../apps/server/src/services/worker-prompt.ts'
import { createIsolation } from '../src/isolated-process.ts'
import { chunk, gate } from './support/workbench.ts'

it('resumes the same provider session after an image interrupt followed by a second interrupt before prompt', async () => {
  const iso = await createIsolation()
  using db = openDatabase(':memory:')
  const epoch = randomUUID(), first = randomUUID(), second = randomUUID(), answer = randomUUID()
  const options = { now: Date.now(), runEpoch: epoch, maxPromptBytes }
  const primary = initializePrimary(db, options.now)
  const fakeAgy = { scenarioPath: join(iso.root, 'scenario'), dumpPath: join(iso.root, 'dump'), gateDir: iso.gateDir }
  const launch = { executable: iso.executable, args: ['acp'], cwd: iso.workspace, fakeAgy }
  const cache = await gatewaySessionCache(db, iso.root, { path: iso.database, token: 'isolated', launch })
  const acp = new AgyAcpExecutor({ ...launch, sessionCache: cache.local }, () => {}, () => {})
  const events = createGatewayEvents()
  const lifetime = new AbortController()
  const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), lifetime.signal, 60_000, () => {})
  const attachments = createAttachmentStore(db, iso.workspace)
  const preparing = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>()
  const attempts: { kind: string; images: number; imageTokens: number; oldFile: boolean }[] = []
  const sent: string[] = []
  let preparingId: string | undefined
  let preserveSnapshot: boolean | undefined
  const originalName = randomUUID() + '.txt'
  const executor: AgentExecutor = {
    sessionCacheBackend: acp.sessionCacheBackend, close: () => acp.close(),
    execute(turn) {
      const c = turn.continuation!
      return acp.execute({ ...turn, continuation: { ...c,
        async blocks(kind) {
          const pending = c.blocks(kind)
          if (turn.usage.turnId === preparingId && kind === 'delta') {
            await expect(pending, 'image interrupt must fit without worker_delta_context_limit')
              .resolves.toEqual(expect.arrayContaining([expect.objectContaining({ type: 'image' })]))
          }
          const blocks = await pending
          const images = blocks.filter(block => block.type === 'image')
          attempts.push({ kind, images: images.length, imageTokens: estimateContextBlocksTokens(images),
            oldFile: blocks.some(block => block._meta?.['hachimi/context'] === 'attachment:' + originalName) })
          if (turn.usage.turnId === preparingId) {
            preserveSnapshot = c.activation.preserveSnapshot
            preparing.resolve()
            await proceed.promise
          }
          return blocks
        },
        beforePrompt(setup) { c.beforePrompt(setup); sent.push(setup.sessionId) },
      } })
    },
  }
  try {
    await writeFile(fakeAgy.scenarioPath, JSON.stringify({ usage: true, steps: [chunk(answer)],
      variants: [{ startsWith: first, steps: [gate('first')] }] }))
    const original = await attachments.upload(originalName, Buffer.from(randomUUID()), 'text/plain')
    const png = await readFile(new URL('../../../apps/web/ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png', import.meta.url))
    const image = await attachments.upload(randomUUID() + '.png', png, 'image/png')
    const opened = transaction(db, () => createTaskThreadInTransaction(db, primary,
      { localId: randomUUID(), text: randomUUID() }, options, { key: randomUUID() }))
    if (opened.result !== 'created') throw Error(opened.result)
    const id = opened.taskThread.sessionId
    const claim = () => claimTask(db, primary, 'worker', epoch, Date.now())!
    const worker = createPrimaryWorker({ db, sessionCache: cache, executor, events, permissions, workspace: iso.workspace,
      attachments, fake: true, desktopAutomationEnabled: false, modelRouter: new AdaptiveModelRouter(db) })
    // Commit a provider session before interrupting it. A cancelled cold seed cannot be resumed.
    const seed = claim()
    const warm = await worker.execute(seed, lifetime.signal, { drained: true })
    expect(warm.status).toBe('completed')
    completeTask(db, seed, 'completed', Date.now(), null, warm.reply)
    const origin = admitTaskThreadMessage(db, id, { localId: randomUUID(), text: first, attachmentIds: [original.id] }, options)
    if (origin.result !== 'created') throw Error(origin.result)
    const t0 = claim(), c0 = new AbortController()
    const firstRun = worker.execute(t0, AbortSignal.any([c0.signal, lifetime.signal]), { drained: true })
    await Promise.race([expect.poll(() => access(join(iso.gateDir, 'first.reached')).then(() => true, () => false), { timeout: 7000 }).toBe(true),
      firstRun.then(result => { throw Error('T0 settled before interrupt: ' + JSON.stringify({ result, attempts, sent })) })])
    const interrupt = (body: { text?: string; attachmentIds?: string[]; replyToMessageId?: string }) =>
      admitTaskThreadMessage(db, id, { localId: randomUUID(), interrupt: true, ...body }, options)
    expect(interrupt({ attachmentIds: [image.id] })).toMatchObject({ message: { text: '', turnId: t0.id }, cancellation: { queued: false } })
    c0.abort()
    expect((await firstRun).status).toBe('cancelled')
    settleCancellation(db, t0, Date.now(), epoch, true)
    // The binary block fits; counting its base64 as text would exceed the real context limit.
    const remaining = 10_000
    expect(png.toString('base64').length).toBeGreaterThan(remaining)
    const row = db.prepare("UPDATE session_bindings SET estimated_context_tokens=? WHERE status='ready' RETURNING home_scope")
      .get(cache.limits.contextTokens - remaining)!
    const stored = join(cache.root, 'store', String(row.home_scope), sent[0] + '.json')
    const previous = await readFile(stored)
    const t1 = claim(), c1 = new AbortController()
    preparingId = t1.id
    const middleRun = worker.execute(t1, AbortSignal.any([c1.signal, lifetime.signal]), { drained: true })
    await Promise.race([preparing.promise, middleRun.then(result => { throw Error('T1 did not prepare its image delta: ' + result.status) })])
    expect(attempts[2]).toEqual({ kind: 'delta', images: 1, imageTokens: 1500, oldFile: false })
    expect(preserveSnapshot).toBe(true)
    expect(await readFile(stored)).toEqual(previous)
    expect(interrupt({ text: second, replyToMessageId: origin.message.id })).toMatchObject({ message: { turnId: t1.id }, cancellation: { queued: false } })
    c1.abort()
    proceed.resolve()
    expect((await middleRun).status).toBe('cancelled')
    expect(await readFile(stored)).toEqual(previous)
    expect(sent).toHaveLength(2)
    settleCancellation(db, t1, Date.now(), epoch, true)
    const t2 = claim()
    const cold = await workerPrompt(db, iso.workspace, attachments, t2, readTurnInput(db, t2.id), t2.id)
    expect(cold.filter(b => b.type === 'image').map(b => b.data)).toEqual([png.toString('base64')])
    expect(cold.some(b => b._meta?.['hachimi/context'] === 'attachment:' + originalName)).toBe(true)
    expect(cold.filter(b => b.type === 'text' && b._meta?.['hachimi/context'] === 'reply')).toEqual([
      expect.objectContaining({ text: expect.stringContaining(origin.message.id) }),
    ])
    expect((await worker.execute(t2, lifetime.signal, { drained: true })).reply?.text).toBe(answer)
    expect(attempts).toEqual([{ kind: 'seed', images: 0, imageTokens: 0, oldFile: false },
      { kind: 'delta', images: 0, imageTokens: 0, oldFile: true },
      { kind: 'delta', images: 1, imageTokens: 1500, oldFile: false }, { kind: 'delta', images: 1, imageTokens: 1500, oldFile: false }])
    expect(sent).toEqual([sent[0], sent[0], sent[0]])
  } finally { lifetime.abort(); proceed.resolve(); await acp.close(); permissions.close(); await iso.cleanup() }
}, 15_000)
