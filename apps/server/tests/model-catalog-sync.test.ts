import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionConfig } from '@hachimi/protocol'
import { expect, it, vi } from 'vitest'
import * as authExecutors from '../src/acp/auth-executor.ts'
import { negotiateRouterModel, routerTierPreferences } from '../src/acp/router-tier-negotiation.ts'
import { openDatabase } from '../src/db/database.ts'
import { listModelCapabilities, saveModelCapability } from '../src/db/model-capabilities.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask } from '../src/db/primary-tasks.ts'
import { resolveThreadModelConfig } from '../src/db/task-threads.ts'
import { initializePrimary, readSessionConfig, saveSessionConfig } from '../src/db/workbench-state.ts'
import { activeModelConfig, autoRoutableModelIds, isOrchestratorModel, isThirdPartyModel } from '../src/model-catalog.ts'
import { AdaptiveModelRouter, seededRandom } from '../src/services/adaptive-model-router.ts'
import { createAgyAuth } from '../src/services/agy-auth.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { createMemoryBudget } from '../src/services/memory-budget.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryOrchestrator } from '../src/services/primary-orchestrator.ts'
import { createWorkerModelRouting } from '../src/services/worker-model-routing.ts'

const thoughtOptions = (levels: readonly string[]) => ({
  configId: 'thought_level',
  currentValue: levels[0] ?? 'low',
  options: levels.map((value) => ({ value, name: value })),
})

const modelMenu = (values: readonly string[], currentValue = values[0]!) => ({
  configId: 'model',
  currentValue,
  options: values.map((value) => ({ value, name: value })),
})

it('filters orchestrator models out of activeModelConfig while preserving manual third-party choices', () => {
  const menu = modelMenu([
    'gemini-4-neon',
    'gemini-4-hydrogen',
    'gemini-pro-orchestrator-neon',
    'gemini-pro-orchestrator',
    'gemini-pro-orchestrator-argon',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
  ], 'gemini-pro-orchestrator-argon')
  const filtered = activeModelConfig(menu)
  expect(filtered?.options.map(({ value }) => value)).toEqual([
    'gemini-4-neon',
    'gemini-4-hydrogen',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
  ])
  expect(filtered?.currentValue).toBe('gemini-4-neon')
  expect(autoRoutableModelIds(menu.options.map(({ value }) => value))).toEqual([
    'gemini-4-neon',
    'gemini-4-hydrogen',
  ])
  expect(isOrchestratorModel('gemini-pro-orchestrator-argon')).toBe(true)
  expect(isThirdPartyModel('claude-opus-5-5')).toBe(true)
  expect(isThirdPartyModel('gemini-4-neon')).toBe(false)
})

it('hard-excludes orchestrator and third-party models from AdaptiveModelRouter auto-routing', () => {
  using db = openDatabase(':memory:')
  const router = new AdaptiveModelRouter(db, seededRandom(7))
  const context = { complexityScore: 0.85, multimodal: false, desktop: false }

  expect(router.choose([
    { modelId: 'gemini-pro-orchestrator-argon', thoughtLevel: '' },
    { modelId: 'gemini-pro-orchestrator-neon', thoughtLevel: '' },
    { modelId: 'claude-opus-5-5', thoughtLevel: 'high' },
    { modelId: 'claude-sonnet-5-5', thoughtLevel: 'medium' },
    { modelId: 'gpt-oss-120b-medium', thoughtLevel: '' },
  ], context)).toBeUndefined()

  const mixed = [
    { modelId: 'gemini-pro-orchestrator-argon', thoughtLevel: '' },
    { modelId: 'claude-opus-5-5', thoughtLevel: 'high' },
    { modelId: 'gemini-4-hydrogen', thoughtLevel: 'low' },
  ]
  for (let i = 0; i < 30; i++) {
    expect(router.choose(mixed, context)?.modelId).toBe('gemini-4-hydrogen')
  }
})

it('skips orchestrator and third-party models during router tier negotiation fallback', async () => {
  const selected: string[] = []
  const fallbacks: ('model_unreported' | 'model_not_offered' | 'effort_not_offered')[] = []
  const route = negotiateRouterModel(routerTierPreferences('neon'), fallbacks)
  const initial = {
    model: 'gemini-pro-orchestrator-argon',
    thoughtLevel: null,
    modelConfig: modelMenu([
      'gemini-pro-orchestrator-argon',
      'gemini-pro-orchestrator',
      'claude-opus-5-5',
      'gemini-4-carbon',
    ], 'gemini-pro-orchestrator-argon'),
    thoughtLevelConfig: null,
  }
  await route({
    providerVersion: '1.5.25',
    initial,
    async selectModel(modelId) {
      selected.push(modelId)
      return { ...initial, model: modelId, thoughtLevel: 'medium', thoughtLevelConfig: thoughtOptions(['low', 'medium']) }
    },
    async confirmArm({ modelId }) {
      return modelId === 'gemini-4-carbon'
    },
  })
  expect(selected).toEqual(['gemini-4-carbon'])
  expect(fallbacks).toContain('model_not_offered')
})

it('refreshes modelConfig and prunes retired model_capabilities even when providerVersion is unchanged', async () => {
  using db = openDatabase(':memory:')
  const workspace = await mkdtemp(join(tmpdir(), 'model-catalog-sync-'))
  const controller = new AbortController()
  const events = createGatewayEvents()
  const sessionId = initializePrimary(db, 1)
  const permissions = createPermissionCoordinator(db, 'epoch', events, createGatewayGates(), controller.signal, 60_000, () => {})
  const budget = createMemoryBudget({ probe: () => ({ hostMemAvailable: Infinity, cgroupAvailable: Infinity }) })
  const orchestrator = createPrimaryOrchestrator({
    db, sessionId, epoch: 'epoch', events, permissions, shutdown: controller.signal,
    desktopAutomationEnabled: false, workspace, attachments: createAttachmentStore(db, workspace),
    executor: { async execute() { return 'completed' }, async close() {} },
    budget, workerEnabled: true, fake: true, wakeOutbox() {},
  })
  try {
    // Seed initial 1.5.25 catalog containing retired gemini-4-argon and orchestrator-argon.
    saveSessionConfig(db, {
      routingMode: 'auto',
      model: 'gemini-4-argon',
      thoughtLevel: 'medium',
      modelConfig: modelMenu(['gemini-4-argon', 'gemini-4-neon', 'gemini-pro-orchestrator-argon', 'claude-opus-5-5'], 'gemini-4-argon'),
      thoughtLevelConfig: thoughtOptions(['low', 'medium']),
      providerVersion: '1.5.25',
    })
    saveModelCapability(db, '1.5.25', { modelId: 'gemini-4-argon', thoughtOptions: thoughtOptions(['low', 'medium']) })
    saveModelCapability(db, '1.5.25', { modelId: 'gemini-pro-orchestrator-argon', thoughtOptions: null })
    saveModelCapability(db, '1.5.25', { modelId: 'gemini-4-neon', thoughtOptions: thoughtOptions(['low', 'medium', 'high']) })
    saveModelCapability(db, '1.5.25', { modelId: 'claude-opus-5-5', thoughtOptions: thoughtOptions(['low', 'medium', 'high']) })

    // readSessionConfig immediately hides persisted orchestrator models even before the next probe.
    expect(readSessionConfig(db).modelConfig?.options.map(({ value }) => value)).toEqual([
      'gemini-4-argon', 'gemini-4-neon', 'claude-opus-5-5',
    ])

    // Same providerVersion (1.5.25), but backend retired gemini-4-argon and still advertises orchestrator-argon.
    const nextProbe: SessionConfig = {
      routingMode: 'auto',
      model: 'gemini-4-neon',
      thoughtLevel: 'high',
      modelConfig: modelMenu(['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-pro-orchestrator-argon', 'claude-opus-5-5'], 'gemini-4-neon'),
      thoughtLevelConfig: thoughtOptions(['low', 'medium', 'high']),
      providerVersion: '1.5.25',
    }
    orchestrator.seedConfig(nextProbe)

    const updated = readSessionConfig(db)
    expect(updated.modelConfig?.options.map(({ value }) => value)).toEqual([
      'gemini-4-neon', 'gemini-4-hydrogen', 'claude-opus-5-5',
    ])
    expect(updated.model).toBe('gemini-4-neon')
    expect(Object.keys(listModelCapabilities(db, '1.5.25'))).toEqual(['claude-opus-5-5', 'gemini-4-neon'])

    // Thread config validation rejects retired gemini-4-argon and excluded orchestrator, while accepting claude-opus-5-5.
    expect(resolveThreadModelConfig(db, { routingMode: 'auto', model: null, thoughtLevel: null }, { model: 'gemini-4-argon' })).toEqual({ result: 'invalid_model' })
    expect(resolveThreadModelConfig(db, { routingMode: 'auto', model: null, thoughtLevel: null }, { model: 'gemini-pro-orchestrator-argon' })).toEqual({ result: 'invalid_model' })
    expect(resolveThreadModelConfig(db, { routingMode: 'auto', model: null, thoughtLevel: null }, { model: 'claude-opus-5-5', thoughtLevel: 'high' })).toEqual({
      result: 'ok', config: { routingMode: 'pinned', model: 'claude-opus-5-5', thoughtLevel: 'high' },
    })

    // Keep pinned config simple when a pinned model disappears: do not silently flip routingMode, just clear thoughtLevelConfig.
    saveSessionConfig(db, {
      ...updated,
      routingMode: 'pinned',
      model: 'gemini-4-hydrogen',
      thoughtLevel: 'low',
      thoughtLevelConfig: thoughtOptions(['low', 'medium']),
    })
    orchestrator.seedConfig({
      ...nextProbe,
      modelConfig: modelMenu(['gemini-4-neon', 'claude-opus-5-5'], 'gemini-4-neon'),
    })
    const pinnedAfterRetire = readSessionConfig(db)
    expect(pinnedAfterRetire.routingMode).toBe('pinned')
    expect(pinnedAfterRetire.model).toBe('gemini-4-hydrogen')
    expect(pinnedAfterRetire.thoughtLevelConfig).toBeNull()
    expect(pinnedAfterRetire.modelConfig?.options.map(({ value }) => value)).toEqual(['gemini-4-neon', 'claude-opus-5-5'])
  } finally {
    controller.abort()
    await orchestrator.close()
    permissions.close()
    await rm(workspace, { recursive: true, force: true })
  }
})

it('worker routing probes non-orchestrator models, never auto-routes to claude-opus-5-5, and allows manual pin to claude-opus-5-5', async () => {
  using db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, 1)
  admitPrimaryMessage(db, sessionId, { localId: randomUUID(), text: 'auto task' }, {
    now: 2, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes,
  })
  const task = claimTask(db, sessionId, 'worker', 'epoch', 2)!
  const router = new AdaptiveModelRouter(db, seededRandom(11))
  const fullMenu = modelMenu([
    'gemini-4-hydrogen',
    'gemini-pro-orchestrator-argon',
    'claude-opus-5-5',
  ], 'gemini-4-hydrogen')
  const initial = {
    model: 'gemini-4-hydrogen',
    thoughtLevel: 'low',
    modelConfig: fullMenu,
    thoughtLevelConfig: thoughtOptions(['low']),
  }
  const probed: string[] = []
  const confirmed: { modelId: string; thoughtLevel: string }[] = []

  // Auto mode when the only Gemini arm is rejected (previous) must NOT fall over to claude-opus-5-5 or orchestrator.
  const autoRouting = createWorkerModelRouting(db, router, task, {
    routingMode: 'auto', pinnedModel: null, pinnedThoughtLevel: null,
  }, { complexityScore: 0.85, multimodal: false, desktop: false }, 2, { modelId: 'gemini-4-hydrogen', thoughtLevel: 'low' })

  await expect(autoRouting.routeModel({
    providerVersion: '1.5.25',
    initial,
    async selectModel(modelId) {
      probed.push(modelId)
      return {
        model: modelId,
        thoughtLevel: 'high',
        modelConfig: fullMenu,
        thoughtLevelConfig: thoughtOptions(['low', 'high']),
      }
    },
    async confirmArm(arm) {
      confirmed.push(arm)
      return true
    },
  })).rejects.toThrow('上游模型限流，当前没有其他可用模型配置')

  expect(probed).not.toContain('gemini-pro-orchestrator-argon')
  expect(probed).toContain('claude-opus-5-5')
  expect(Object.keys(listModelCapabilities(db, '1.5.25'))).toEqual(['claude-opus-5-5', 'gemini-4-hydrogen'])
  expect(confirmed).toEqual([])

  // Manual pinned mode to claude-opus-5-5 succeeds cleanly.
  const pinnedRouting = createWorkerModelRouting(db, router, task, {
    routingMode: 'pinned', pinnedModel: 'claude-opus-5-5', pinnedThoughtLevel: 'high',
  }, { complexityScore: 0.85, multimodal: false, desktop: false }, 1)

  await pinnedRouting.routeModel({
    providerVersion: '1.5.25',
    initial,
    async selectModel(modelId) {
      return {
        model: modelId,
        thoughtLevel: 'high',
        modelConfig: fullMenu,
        thoughtLevelConfig: thoughtOptions(['low', 'high']),
      }
    },
    async confirmArm(arm) {
      confirmed.push(arm)
      return true
    },
  })
  expect(confirmed).toEqual([{ modelId: 'claude-opus-5-5', thoughtLevel: 'high' }])
})

it('propagates refreshed modelConfig from agy usage refreshes to onConfig without extra probes', async () => {
  vi.useFakeTimers()
  const configs: SessionConfig[] = []
  let currentMenu = ['gemini-4-argon', 'gemini-4-neon']
  const makeConfig = (): SessionConfig => ({
    routingMode: 'auto',
    model: 'gemini-4-neon',
    thoughtLevel: 'high',
    modelConfig: modelMenu(currentMenu, 'gemini-4-neon'),
    thoughtLevelConfig: thoughtOptions(['low', 'high']),
    providerVersion: '1.5.25',
  })
  const status = vi.fn(async () => ({
    state: 'signed_in' as const,
    canLogout: true,
    version: '1.5.25',
    config: makeConfig(),
  }))
  const usage = vi.fn(async () => {
    currentMenu = ['gemini-4-neon', 'gemini-4-hydrogen']
    return { fetchedAtMs: Date.now(), groups: [] }
  })
  const spy = vi.spyOn(authExecutors, 'createAuthExecutor').mockReturnValue({
    status, usage, logout: vi.fn(async () => {}), close: vi.fn(async () => {}),
    start: vi.fn(), complete: vi.fn(), cancel: vi.fn(),
  })
  const budget = createMemoryBudget({ probe: () => ({ hostMemAvailable: Infinity, cgroupAvailable: Infinity }) })
  const auth = createAgyAuth({ direct: true }, { executable: 'agy', cwd: '.', args: ['acp'] }, true, {
    active: () => true, budget, wake() {}, onConfig: (cfg) => configs.push(cfg), async reset() {},
  })
  try {
    await auth.probeConfig()
    expect(configs.at(-1)?.modelConfig?.options.map(({ value }) => value)).toEqual(['gemini-4-argon', 'gemini-4-neon'])
    await vi.advanceTimersByTimeAsync(0)
    expect(configs.at(-1)?.modelConfig?.options.map(({ value }) => value)).toEqual(['gemini-4-neon', 'gemini-4-hydrogen'])
    expect(status).toHaveBeenLastCalledWith(undefined, false)
  } finally {
    await auth.close()
    spy.mockRestore()
    vi.useRealTimers()
  }
})
