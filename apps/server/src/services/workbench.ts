import type { MemoryKey, MemoryPatchRequest, PrimaryMessageRequest, SessionConfigPatch } from '@hachimi/protocol'
import { v2CapabilitiesSchema } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { readTransaction, transaction } from '../db/database.ts'
import { bootstrapPrimary } from '../db/primary-read.ts'
import { listTasks } from '../db/primary-tasks.ts'
import { listMessagesV2 } from '../db/sessions.ts'
import type { MessagePage } from '../db/sessions.ts'
import { readMemory, readSessionConfig, saveSessionConfig, updateMemory } from '../db/workbench-state.ts'
import type { AttachmentStore } from './attachments.ts'
import type { GatewayEvents } from './gateway-events.ts'
import type { createPrimaryOrchestrator } from './primary-orchestrator.ts'
import { WorkbenchError } from './workbench-error.ts'

export function createWorkbench(ctx: {
  db: ReturnType<typeof openDatabase>
  sessionId: string
  epoch: string
  attachments: AttachmentStore
  attachmentsEnabled: boolean
  desktopEnabled: boolean
  desktopAutomationEnabled: boolean
  vaultStatus: () => 'ready' | 'locked' | 'unconfigured'
  events: GatewayEvents
  primary: ReturnType<typeof createPrimaryOrchestrator>
}) {
  const { db, sessionId, primary, events } = ctx
  return {
    sessionId,
    attachments: ctx.attachments,
    capabilities() {
      const { modelConfig, thoughtLevelConfig } = readSessionConfig(db)
      return v2CapabilitiesSchema.parse({
        desktopEnabled: ctx.desktopEnabled, desktopAutomationEnabled: ctx.desktopAutomationEnabled,
        attachmentsEnabled: ctx.attachmentsEnabled, voiceBrowserHint: true, vaultStatus: ctx.vaultStatus(),
        modelConfig, thoughtLevelConfig, physicalWorkerSlots: primary.workerSlots,
        routerModelCoordinationEnabled: primary.routerEnabled, memoryEnabled: true, protocolVersions: [1, 2],
      })
    },
    bootstrap(limit: number, taskLimit: number) { return bootstrapPrimary(db, sessionId, ctx.epoch, limit, taskLimit, Date.now()) },
    messages(page: MessagePage) { return listMessagesV2(db, sessionId, page) },
    tasks(limit: number, offset: number) { return readTransaction(db, () => listTasks(db, sessionId, limit, offset, true)) },
    post(request: PrimaryMessageRequest) {
      return primary.post(request, ctx.attachmentsEnabled)
    },
    stop: primary.stop,
    memory() { return readTransaction(db, () => readMemory(db)) },
    patchMemory(key: MemoryKey, patch: MemoryPatchRequest) {
      const memory = updateMemory(db, key, patch, Date.now())
      if (!memory) throw new WorkbenchError(409, '记忆已更新，请重新加载')
      events.persistent({ type: 'memory.updated', memory })
      return memory
    },
    config: primary.config,
    patchConfig(patch: SessionConfigPatch) {
      const next = transaction(db, () => {
        const current = readSessionConfig(db)
        if ((patch.model && !current.modelConfig?.options.some(({ value }) => value === patch.model))
          || (patch.thoughtLevel && !current.thoughtLevelConfig?.options.some(({ value }) => value === patch.thoughtLevel))) {
          throw new WorkbenchError(409, '执行器尚未提供指定配置')
        }
        const next = { ...current, ...patch }
        saveSessionConfig(db, next)
        return next
      })
      events.persistent({ type: 'config.updated', config: next })
      return next
    },
  }
}
