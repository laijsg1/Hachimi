import type { OperationReceipt, PrimaryBootstrap } from '@hachimi/protocol'
import { expect, it, vi } from 'vitest'
import { createWorkbenchReplica } from '../src/framework/sync/workbench-replica.ts'
import { startWsClient } from '../src/framework/sync/ws-client.ts'

vi.mock('../src/framework/sync/ws-client.ts', () => ({ startWsClient: vi.fn(() => ({ reconnect: vi.fn() })) }))

it('restores pending receipts and keeps live updates ahead of a stale bootstrap', async () => {
  const receipt: OperationReceipt = {
    id: 'saved', turnId: 'turn', toolCallId: 'tool', generation: 1, status: 'dispatched_unknown',
    targetSummary: 'Saved target', createdAtMs: 1, updatedAtMs: 1,
  }
  const another = { ...receipt, id: 'missed', targetSummary: 'Missed target' }
  const bootstrap: PrimaryBootstrap = {
    session: { id: 'session', title: 'Primary', createdAtMs: 1, updatedAtMs: 1 },
    tailMessages: [], syncedSeq: 0, oldestLoadedSeq: 0, activeTasks: [], activeTasksTotal: 0, pendingPermissions: [],
    pendingReceipts: [receipt], memoryRevision: 1,
    config: { model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null, providerVersion: null },
  }
  const stale = Promise.withResolvers<Response>()
  const fresh = Promise.withResolvers<Response>()
  const snapshots = vi.fn()
    .mockResolvedValueOnce(Response.json(bootstrap))
    .mockReturnValueOnce(stale.promise)
    .mockReturnValueOnce(fresh.promise)
  vi.stubGlobal('fetch', vi.fn((input: string) => {
    switch (new URL(input).pathname) {
      case '/api/primary/bootstrap': return snapshots()
      case '/api/primary/messages': return Promise.resolve(Response.json({ messages: [] }))
      case '/api/v2/capabilities': return Promise.resolve(Response.json({
        desktopEnabled: false, desktopAutomationEnabled: false, attachmentsEnabled: true, voiceBrowserHint: true, physicalWorkerSlots: 2,
        modelConfig: null, thoughtLevelConfig: null, routerModelCoordinationEnabled: false, memoryEnabled: true,
        vaultStatus: 'unconfigured', protocolVersions: [1, 2],
      }))
      default: throw new Error('Unexpected request')
    }
  }))
  const replica = createWorkbenchReplica('http://127.0.0.1:8787', 'token', () => {})
  try {
    const wire = vi.mocked(startWsClient).mock.lastCall?.[0]
    if (!wire) throw new Error('websocket options expected')
    const connect = () => {
      wire.onStatus('connected')
      wire.onOpen()
    }
    const update = (receipt: OperationReceipt) => wire.onFrame({ version: 2, kind: 'persistent', type: 'receipt.updated', receipt })
    connect()
    await expect.poll(() => replica.snapshot().receipts).toEqual([receipt])
    update(receipt)
    update(receipt)
    expect(replica.snapshot().receipts).toEqual([receipt])
    wire.onStatus('reconnecting')
    connect()
    await expect.poll(() => snapshots.mock.calls.length).toBe(2)
    update({ ...receipt, status: 'succeeded', updatedAtMs: 2 })
    stale.resolve(Response.json(bootstrap))
    await expect.poll(() => snapshots.mock.calls.length).toBe(3)
    expect(replica.snapshot().receipts).toEqual([])
    fresh.resolve(Response.json({ ...bootstrap, pendingReceipts: [another] }))
    await expect.poll(() => replica.snapshot().receipts).toEqual([another])
  } finally {
    replica.close()
    vi.unstubAllGlobals()
  }
})
