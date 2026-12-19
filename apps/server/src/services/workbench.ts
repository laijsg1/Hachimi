import type { CardRespondRequest, PrimaryMessageRequest, SessionConfigPatch, TaskThread } from '@hachimi/protocol'
import {
  modelCapabilitiesResponseSchema, projectMessageV2Legacy, projectMessageV2V3, projectMessageV2V4, projectMessageV2V5,
  projectMessageV2V6, projectMessageV2V7, projectTaskThreadMessage, projectTaskThreadMessageV1, projectTaskThreadV1, v2CapabilitiesSchema,
} from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { readTransaction, transaction } from '../db/database.ts'
import { recordReportDownload } from '../db/model-arm-stats.ts'
import { listModelCapabilities, readModelCapability } from '../db/model-capabilities.ts'
import { bootstrapPrimary } from '../db/primary-read.ts'
import { listTaskPanel, listTasks } from '../db/primary-tasks.ts'
import { listMessagesV2 } from '../db/sessions.ts'
import type { MessagePage } from '../db/sessions.ts'
import { forgetMemoryItem } from '../db/memory-forget.ts'
import { readMemory } from '../db/memory-items.ts'
import { readSessionConfig, saveSessionConfig } from '../db/workbench-state.ts'
import { isOrchestratorModel } from '../model-catalog.ts'
import { VaultError } from '../security/vault-store.ts'
import type { VaultStore } from '../security/vault-store.ts'
import type { AttachmentStore } from './attachments.ts'
import { withRedactor } from './connector-redaction.ts'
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
  vault?: VaultStore
  memoryCredentials?: readonly string[]
  events: GatewayEvents
  now?: () => number
  onMemoryChanged?: () => void
  onAmbientChanged?: () => void
  onForgetSweep?: () => void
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
        routerModelCoordinationEnabled: primary.routerEnabled, memoryEnabled: true,
        memoryConsolidationEnabled: primary.memoryConsolidationEnabled, protocolVersions: [1, 2],
      })
    },
    modelCapabilities() {
      return readTransaction(db, () => {
        const { providerVersion } = readSessionConfig(db)
        return modelCapabilitiesResponseSchema.parse({
          providerVersion,
          models: listModelCapabilities(db, providerVersion),
        })
      })
    },
    bootstrap(limit: number, taskLimit: number, taskThreads: boolean | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 = false) {
      const mode = taskThreads === true ? 2 : taskThreads === false ? 0 : taskThreads
      const result = bootstrapPrimary(db, sessionId, ctx.epoch, limit, taskLimit, Date.now(), mode > 0)
      if (mode === 8) return { ...result, taskThreadsLevel: 8 }
      if (mode === 7) return { ...result, tailMessages: result.tailMessages.map(projectMessageV2V7), taskThreadsLevel: 7 }
      if (mode === 6) return { ...result, tailMessages: result.tailMessages.map(projectMessageV2V6), taskThreadsLevel: 6 }
      if (mode === 5) return { ...result, tailMessages: result.tailMessages.map(projectMessageV2V5), taskThreadsLevel: 5 }
      if (mode === 4) return { ...result, tailMessages: result.tailMessages.map(projectMessageV2V4), taskThreadsLevel: 4 }
      if (mode === 3) return { ...result, tailMessages: result.tailMessages.map(projectMessageV2V3) }
      if (mode === 2) return { ...result, tailMessages: result.tailMessages.map(projectMessageV2Legacy) }
      if (mode === 1) {
        return {
          ...result,
          tailMessages: result.tailMessages.map(projectTaskThreadMessageV1),
          ...(result.taskThreads && { taskThreads: result.taskThreads.map(projectTaskThreadV1) as TaskThread[] }),
        }
      }
      return { ...result, tailMessages: result.tailMessages.map(projectTaskThreadMessage) }
    },
    messages(page: MessagePage, taskThreads: boolean | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 = false) {
      const mode = taskThreads === true ? 2 : taskThreads === false ? 0 : taskThreads
      const messages = listMessagesV2(db, sessionId, page)
      if (mode === 8) return messages
      if (mode === 7) return messages.map(projectMessageV2V7)
      if (mode === 6) return messages.map(projectMessageV2V6)
      if (mode === 5) return messages.map(projectMessageV2V5)
      if (mode === 4) return messages.map(projectMessageV2V4)
      if (mode === 3) return messages.map(projectMessageV2V3)
      if (mode === 2) return messages.map(projectMessageV2Legacy)
      return messages.map(mode === 1 ? projectTaskThreadMessageV1 : projectTaskThreadMessage)
    },
    tasks(limit: number, offset: number, panel = false) {
      return readTransaction(db, () => panel ? listTaskPanel(db, sessionId, limit, offset) : listTasks(db, sessionId, limit, offset, true))
    },
    post(request: PrimaryMessageRequest) {
      return primary.post(request, ctx.attachmentsEnabled)
    },
    respondCard(request: CardRespondRequest) {
      return primary.respondCard(request)
    },
    stop: primary.stop,
    consolidateMemory: primary.consolidateMemory,
    memory() { return readTransaction(db, () => readMemory(db)) },
    forgetMemory(id: string) {
      const now = ctx.now?.() ?? Date.now()
      let memory: ReturnType<typeof forgetMemoryItem>
      if (ctx.vault && ctx.vault.status().status === 'locked') {
        memory = forgetMemoryItem(db, id, now, { skipTextGuard: true })
      } else if (ctx.vault) {
        try {
          memory = withRedactor(
            ctx.vault,
            redact => forgetMemoryItem(db, id, now, { redact }),
            { allowUnconfigured: true, credentials: ctx.memoryCredentials },
          )
        } catch (error) {
          if (error instanceof VaultError && error.code === 'vault_locked') {
            memory = forgetMemoryItem(db, id, now, { skipTextGuard: true })
          } else {
            throw error
          }
        }
      } else {
        memory = forgetMemoryItem(db, id, now)
      }
      if (!memory) return readTransaction(db, () => readMemory(db))
      ctx.onMemoryChanged?.()
      ctx.onAmbientChanged?.()
      ctx.onForgetSweep?.()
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
        const defaultModel = modelConfig && modelConfig.options.some(({ value }) => value === modelConfig.currentValue)
          ? modelConfig.currentValue
          : null
        const previousModel = current.model ?? defaultModel
        const model = routingMode === 'pinned' ? patch.model ?? previousModel : null
        if (routingMode === 'pinned' && (!model || isOrchestratorModel(model))) {
          throw new WorkbenchError(409, '执行器尚未提供指定模型')
        }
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
