import type { PrimaryMessageRequest, SessionConfigPatch } from '@hachimi/protocol'
import { projectTaskThreadMessage, v2CapabilitiesSchema } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { readTransaction, transaction } from '../db/database.ts'
import { recordReportDownload } from '../db/model-arm-stats.ts'
import { readModelCapability } from '../db/model-capabilities.ts'
import { bootstrapPrimary } from '../db/primary-read.ts'
import { listTaskPanel, listTasks } from '../db/primary-tasks.ts'
import { listMessagesV2 } from '../db/sessions.ts'
import type { MessagePage } from '../db/sessions.ts'
import { forgetMemoryItem } from '../db/memory-forget.ts'
import { readMemory } from '../db/memory-items.ts'
import { readSessionConfig, saveSessionConfig } from '../db/workbench-state.ts'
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
  onMemoryChanged?: () => void
  primary: ReturnType<typeof createPrimaryOrchestrator>
}) {
  const { db, sessionId, primary, events } = ctx
  return {
    sessionId,
    attachments: ctx.attachments,
    reportDownloaded(id: string) { recordReportDownload(db, sessionId, id, Date.now()) },
    capabilities() {
      const { modelConfig, thoughtLevelConfig } = readSessionConfig(db)
      return v2CapabilitiesSchema.parse({
        desktopEnabled: ctx.desktopEnabled, desktopAutomationEnabled: ctx.desktopAutomationEnabled,
        attachmentsEnabled: ctx.attachmentsEnabled, voiceBrowserHint: true, vaultStatus: ctx.vaultStatus(),
        modelConfig, thoughtLevelConfig, physicalWorkerSlots: primary.workerSlots,
        routerModelCoordinationEnabled: primary.routerEnabled, memoryEnabled: true, protocolVersions: [1, 2],
      })
    },
    bootstrap(limit: number, taskLimit: number, taskThreads = false) {
      const result = bootstrapPrimary(db, sessionId, ctx.epoch, limit, taskLimit, Date.now(), taskThreads)
      return taskThreads ? result : { ...result, tailMessages: result.tailMessages.map(projectTaskThreadMessage) }
    },
    messages(page: MessagePage, taskThreads = false) {
      const messages = listMessagesV2(db, sessionId, page)
      return taskThreads ? messages : messages.map(projectTaskThreadMessage)
    },
    tasks(limit: number, offset: number, panel = false) {
      return readTransaction(db, () => panel ? listTaskPanel(db, sessionId, limit, offset) : listTasks(db, sessionId, limit, offset, true))
    },
    post(request: PrimaryMessageRequest) {
      return primary.post(request, ctx.attachmentsEnabled)
    },
    stop: primary.stop,
    memory() { return readTransaction(db, () => readMemory(db)) },
    forgetMemory(id: string) {
      const memory = forgetMemoryItem(db, id, Date.now())
      if (!memory) return readTransaction(db, () => readMemory(db))
      ctx.onMemoryChanged?.()
      events.persistent({ type: 'memory.updated', memory })
      return memory
    },
    config: primary.config,
    patchConfig(patch: SessionConfigPatch) {
      const next = transaction(db, () => {
        const current = readSessionConfig(db)
        const { modelConfig } = current
        if (patch.model && !modelConfig?.options.some(({ value }) => value === patch.model)) {
          throw new WorkbenchError(409, '执行器尚未提供指定模型')
        }
        const selecting = Boolean(patch.model || patch.thoughtLevel)
        const routingMode = selecting ? 'pinned' : patch.routingMode ?? current.routingMode
        const defaultModel = modelConfig?.currentValue ?? null
        const previousModel = current.model ?? defaultModel
        const model = routingMode === 'pinned' ? patch.model ?? previousModel : null
        const optionModel = model ?? defaultModel
        const sameModel = optionModel === previousModel
        const capability = optionModel ? readModelCapability(db, current.providerVersion, optionModel) : undefined
        const thoughtOptions = capability ? capability.thoughtOptions : sameModel ? current.thoughtLevelConfig : null
        if (patch.thoughtLevel && (capability || thoughtOptions) && !thoughtOptions?.options.some(({ value }) => value === patch.thoughtLevel)) {
          throw new WorkbenchError(409, '执行器尚未提供指定思考档位')
        }
        const thoughtLevel = routingMode === 'pinned'
          ? patch.thoughtLevel ?? (sameModel && current.routingMode === 'pinned' ? current.thoughtLevel : null)
          : null
        const next = { ...current, model, thoughtLevel, routingMode, thoughtLevelConfig: thoughtOptions }
        saveSessionConfig(db, next)
        return next
      })
      events.persistent({ type: 'config.updated', config: next })
      return next
    },
  }
}
