import type { TurnV2 } from '@hachimi/protocol'
import type { NegotiatedConfig, SessionOffer, SessionRouter } from '../acp/session-config.ts'
import { WorkerModelUnreportedError, workerModelUnreportedError } from '../acp/worker-session-setup.ts'
import type { openDatabase } from '../db/database.ts'
import { transaction } from '../db/database.ts'
import { modelArmCostPressure, modelArmStats, preferredSessionArm, rateLimitModel, recordModelAttempt } from '../db/model-arm-stats.ts'
import type { ModelArm, ModelExecution } from '../db/model-arm-stats.ts'
import { readModelCapability, saveModelCapability } from '../db/model-capabilities.ts'
import type { ModelCapability } from '../db/model-capabilities.ts'
import type { RoutingInput } from '../db/model-routing-input.ts'
import { recordTaskConfig } from '../db/primary-tasks.ts'
import { readSessionConfig } from '../db/workbench-state.ts'
import { activeModelConfig, autoRoutableModelIds, isAutoRoutableGeminiModel, isOrchestratorModel } from '../model-catalog.ts'
import { AdaptiveModelRouter, supportsTask } from './adaptive-model-router.ts'
import type { RoutingContext } from './adaptive-model-router.ts'

export function observeCapability(
  db: ReturnType<typeof openDatabase>,
  version: string | null,
  offer: SessionOffer,
  onChanged?: () => void,
) {
  if (!offer.model || isOrchestratorModel(offer.model)) return
  const activeMenu = readSessionConfig(db)
  if (activeMenu.modelConfig && activeMenu.providerVersion === version
    && !activeMenu.modelConfig.options.some(({ value }) => value === offer.model)) return
  const capability = { modelId: offer.model, thoughtOptions: offer.thoughtLevelConfig, multimodal: offer.multimodal, desktop: offer.desktop }
  if (saveModelCapability(db, version, capability)) onChanged?.()
  return capability
}

function arms(model: ModelCapability) {
  const levels = model.thoughtOptions?.options.map(({ value }) => value) ?? ['']
  return levels.map((thoughtLevel) => ({ modelId: model.modelId, thoughtLevel, desktop: model.desktop, multimodal: model.multimodal }))
}

function sameArm(a: ModelArm, b?: ModelArm) {
  return a.modelId === b?.modelId && a.thoughtLevel === b.thoughtLevel
}

export { WorkerModelUnreportedError, workerModelUnreportedError }

export function createWorkerModelRouting(db: ReturnType<typeof openDatabase>, router: AdaptiveModelRouter, task: TurnV2,
  routing: RoutingInput, context: RoutingContext, attemptNo: number, previous?: ModelArm,
  options?: {
    compact?: boolean
    fake?: boolean
    canRetryUnreportedModel?: () => boolean
    onRetryUnreportedModel?: () => void
    onCapabilityChanged?: () => void
  }) {
  const { routingMode, pinnedModel, pinnedThoughtLevel } = routing
  let execution: ModelExecution | undefined
  let failureReason: string | undefined
  let limited = false
  let modelUnreported = false

  function unavailable(reason: string): never {
    failureReason = reason
    throw new Error(reason)
  }

  const routeModel: SessionRouter = async ({ providerVersion, initial, selectModel, confirmArm }) => {
    failureReason = undefined
    modelUnreported = false
    const initialCapability = observeCapability(db, providerVersion, initial, options?.onCapabilityChanged)
    async function observe(modelId: string) {
      const offer = await selectModel(modelId)
      if (offer?.model !== modelId) return
      return observeCapability(db, providerVersion, offer, options?.onCapabilityChanged)
    }

    if (routingMode === 'pinned') {
      failureReason = '锁定模型或思考档位未获执行器确认'
      if (!pinnedModel || isOrchestratorModel(pinnedModel)) return unavailable('锁定模型不可用于当前任务')
      const model = pinnedModel === initial.model ? initial : await selectModel(pinnedModel)
      if (!model || model.model !== pinnedModel || !supportsTask(model, context)) return unavailable('锁定模型不可用于当前任务')
      observeCapability(db, providerVersion, model, options?.onCapabilityChanged)
      const thoughtLevel = pinnedThoughtLevel ?? model.thoughtLevel ?? ''
      if (thoughtLevel && !model.thoughtLevelConfig?.options.some(({ value }) => value === thoughtLevel)) {
        return unavailable('锁定思考档位不可用')
      }
      if (modelArmStats(db, { modelId: pinnedModel, thoughtLevel }).cooldown_until_ms > Date.now()) {
        return unavailable('锁定模型正在限流冷却，请稍后重试')
      }
      if (!await confirmArm({ modelId: pinnedModel, thoughtLevel })) return unavailable('锁定模型或思考档位未获执行器确认')
      failureReason = undefined
      return
    }

    const emptyOffer = !initial.model && (!initial.modelConfig || initial.modelConfig.options.length === 0)
    if (emptyOffer) {
      if (options?.fake) {
        if (!previous && !initial.modelConfig) return
      } else {
        modelUnreported = true
        failureReason = workerModelUnreportedError
        const retryable = options?.canRetryUnreportedModel ? options.canRetryUnreportedModel() : true
        throw new WorkerModelUnreportedError(retryable, options?.onRetryUnreportedModel)
      }
    }
    const offered = activeModelConfig(initial.modelConfig)
    const ids = new Set(offered?.options.map(({ value }) => value))
    if (initial.model && !isOrchestratorModel(initial.model) && (!initial.modelConfig || ids.has(initial.model))) ids.add(initial.model)
    const models = new Map<string, ModelCapability>()
    if (initialCapability && ids.has(initialCapability.modelId)) models.set(initialCapability.modelId, initialCapability)
    for (const id of ids) {
      if (models.has(id)) continue
      const model = readModelCapability(db, providerVersion, id) ?? await observe(id)
      if (model) models.set(id, model)
    }
    const routableIds = new Set(autoRoutableModelIds([...models.keys()]))
    for (const id of [...models.keys()]) {
      if (!routableIds.has(id)) models.delete(id)
    }
    const refreshed = new Set<string>()
    const rejected = previous ? [previous] : []
    const preferredArm = !previous ? context.preferredArm ?? preferredSessionArm(db, task.sessionId) : undefined
    const routingContext = preferredArm ? { ...context, preferredArm } : context
    for (;;) {
      const candidates = [...models.values()].flatMap(arms)
        .filter((arm) => !rejected.some((prior) => sameArm(arm, prior)))
        .map((arm) => ({ ...arm, costPressure: modelArmCostPressure(db, arm) }))
      const chosen = router.choose(candidates, routingContext)
      if (!chosen) return unavailable(previous ? '上游模型限流，当前没有其他可用模型配置' : '当前没有可用于此任务的模型配置')
      if (previous && modelArmStats(db, chosen).cooldown_until_ms > Date.now()) {
        return unavailable('上游模型限流，其他模型配置也在冷却中')
      }
      const model = await observe(chosen.modelId)
      if (model && supportsTask(model, context) && arms(model).some((arm) => sameArm(arm, chosen))) {
        if (await confirmArm(chosen)) return
        rejected.push(chosen)
        continue
      }
      if (model && !refreshed.has(chosen.modelId)) models.set(chosen.modelId, model)
      else models.delete(chosen.modelId)
      refreshed.add(chosen.modelId)
    }
  }

  function canResume(modelId: string, thoughtLevel: string) {
    return Boolean(modelId && !previous
      && (routingMode === 'pinned'
        ? (pinnedModel === modelId && (pinnedThoughtLevel === null || pinnedThoughtLevel === thoughtLevel))
        : isAutoRoutableGeminiModel(modelId))
      && modelArmStats(db, { modelId, thoughtLevel }).cooldown_until_ms <= Date.now())
  }

  function resumeRoute(modelId: string, thoughtLevel: string): SessionRouter {
    return async ({ selectModel, confirmArm }) => {
      if (!canResume(modelId, thoughtLevel)) throw new Error('worker_resume_model_unavailable')
      const offer = await selectModel(modelId)
      if (!offer || !supportsTask(offer, context) || !await confirmArm({ modelId, thoughtLevel })) {
        throw new Error('worker_resume_arm_unconfirmed')
      }
    }
  }

  return {
    routeModel, canResume, resumeRoute,
    onNegotiated(value: NegotiatedConfig) {
      const { model, thoughtLevel, modelConfig, thoughtLevelConfig, providerVersion } = value
      observeCapability(db, providerVersion, value, options?.onCapabilityChanged)
      if (!model || options?.compact) return
      const actual = { modelId: model, thoughtLevel: thoughtLevel ?? '', routingMode, attemptNo }
      transaction(db, () => {
        if (recordModelAttempt(db, task, actual, providerVersion, Date.now())) {
          recordTaskConfig(db, task, { model, thoughtLevel, providerVersion, modelConfig, thoughtLevelConfig, routingMode, execution: actual })
          execution = actual
        }
      })
    },
    onProviderError(status: number) {
      if (status !== 429 || !execution) return
      limited = true
      failureReason = routingMode === 'pinned' ? '锁定模型受到上游限流，请稍后重试' : '上游模型限流，请稍后重试'
      rateLimitModel(db, task.id, attemptNo, Date.now())
    },
    result() { return { limited, failureReason, execution, modelUnreported } },
  }
}
