import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v2CapabilitiesSchema } from '@hachimi/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import type { ModelTierChannel } from '../src/acp/model-tier-channel.ts'
import { openDatabase } from '../src/db/database.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { workbenchRoute } from '../src/http/workbench.ts'
import type { FailureDiagnosticEvent } from '../src/observability-types.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { createAttachmentStore } from '../src/services/attachments.ts'
import type { Gateway } from '../src/services/gateway.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { createMemoryBudget } from '../src/services/memory-budget.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryOrchestrator } from '../src/services/primary-orchestrator.ts'
import { createWorkbench } from '../src/services/workbench.ts'
import { WorkbenchError } from '../src/services/workbench-error.ts'

const legacyStrictCapabilitiesSchema = v2CapabilitiesSchema.omit({ memoryConsolidationEnabled: true })

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function buildFixture(withMemoryCoordinator: boolean) {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-cap-neg-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const db = openDatabase(':memory:')
  cleanups.push(() => db.close())
  const now = Date.now()
  const epoch = randomUUID()
  const sessionId = initializePrimary(db, now)
  const keys = join(dir, 'keys.json')
  await writeFile(keys, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
  const vault = createVaultStore(dir, keys)
  const events = createGatewayEvents()
  const shutdown = new AbortController()
  const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), shutdown.signal, 60_000, () => {})
  cleanups.push(() => permissions.close())
  const failures: FailureDiagnosticEvent[] = []
  const memoryChannel: ModelTierChannel | undefined = withMemoryCoordinator ? {
    available: () => true,
    infer: async () => '{"decision":"skip"}',
    inferResult: async () => ({ outcome: 'ok', text: '{"decision":"skip"}', resolvedModel: 'gemini-4-hydrogen', resolvedTier: 'hydrogen' }),
  } as unknown as ModelTierChannel : undefined
  const attachments = createAttachmentStore(db, dir)
  const primary = createPrimaryOrchestrator({
    db,
    sessionId,
    epoch,
    events,
    permissions,
    shutdown: shutdown.signal,
    desktopAutomationEnabled: false,
    workspace: dir,
    attachments,
    executor: { execute: async () => 'completed', close: async () => {} },
    memoryChannel,
    vault: withMemoryCoordinator ? vault : undefined,
    budget: createMemoryBudget(),
    workerEnabled: false,
    fake: true,
    wakeOutbox: () => {},
    failureObserver: (ev) => failures.push(ev),
  })
  cleanups.push(async () => {
    shutdown.abort()
    await primary.close()
  })
  const workbench = createWorkbench({
    db,
    sessionId,
    epoch,
    attachments,
    attachmentsEnabled: false,
    desktopEnabled: false,
    desktopAutomationEnabled: false,
    vaultStatus: () => vault.status().status,
    vault,
    events,
    primary,
  })
  const gateway = {
    workbench,
    workbenchCapabilities: async () => workbench.capabilities(),
  } as unknown as Gateway

  async function callRoute(method: string, pathAndQuery: string) {
    let status = 0
    let body = ''
    const request = { method, headers: {} } as IncomingMessage
    const response = {
      writeHead(code: number) { status = code; return this },
      setHeader() { return this },
      end(chunk?: string | Buffer) { body = chunk ? String(chunk) : ''; return this },
    } as unknown as ServerResponse
    await workbenchRoute(request, response, new URL('http://127.0.0.1' + pathAndQuery), gateway)
    return { status, json: body ? JSON.parse(body) as Record<string, unknown> : undefined }
  }

  return { callRoute, failures }
}

it('projects out memoryConsolidationEnabled for legacy clients and negotiates true/false when memoryConsolidationV1=1', async () => {
  for (const configured of [true, false]) {
    const { callRoute, failures } = await buildFixture(configured)

    // Legacy clients on both /api/v2/capabilities and /api/workbench/capabilities (param absent or 0)
    for (const path of [
      '/api/v2/capabilities?waitForModels=0',
      '/api/v2/capabilities?waitForModels=0&memoryConsolidationV1=0',
      '/api/workbench/capabilities?waitForModels=0',
      '/api/workbench/capabilities?waitForModels=0&memoryConsolidationV1=0',
    ]) {
      const res = await callRoute('GET', path)
      expect(res.status).toBe(200)
      expect(res.json).not.toHaveProperty('memoryConsolidationEnabled')
      expect(() => legacyStrictCapabilitiesSchema.parse(res.json)).not.toThrow()
    }

    // Negotiating clients explicitly receive memoryConsolidationEnabled: true | false on both aliases
    for (const path of [
      '/api/v2/capabilities?waitForModels=0&memoryConsolidationV1=1',
      '/api/workbench/capabilities?waitForModels=0&memoryConsolidationV1=1',
    ]) {
      const res = await callRoute('GET', path)
      expect(res.status).toBe(200)
      expect(res.json?.memoryConsolidationEnabled).toBe(configured)
      expect(v2CapabilitiesSchema.parse(res.json).memoryConsolidationEnabled).toBe(configured)
    }

    // POST /api/memory/consolidate keeps 503 + diagnostic contract when unconfigured
    if (!configured) {
      await expect(callRoute('POST', '/api/memory/consolidate')).rejects.toMatchObject({
        status: 503,
        message: '记忆整理模型不可用',
      } satisfies Partial<WorkbenchError>)
      expect(failures).toEqual([
        expect.objectContaining({
          source: 'memory_consolidate',
          code: 'model_unavailable',
          detail: 'memory_coordinator_unconfigured',
        }),
      ])
    }
  }
})
