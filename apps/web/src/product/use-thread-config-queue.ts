import { useCallback, useRef, useState } from 'react'
import type {
  ModelCapabilitiesResponse,
  SessionConfig,
  SessionConfigPatch,
  TaskThreadModelConfig,
} from '@hachimi/protocol'
import { resolveThoughtOptions } from './WorkbenchComposer.tsx'

export function applyOptimisticThreadConfig(
  current: TaskThreadModelConfig,
  patch: SessionConfigPatch,
  gatewayConfig: SessionConfig | null,
  modelCapabilities: ModelCapabilitiesResponse | null,
): TaskThreadModelConfig {
  const selecting = Boolean(patch.model || patch.thoughtLevel)
  const routingMode = selecting ? 'pinned' : patch.routingMode ?? current.routingMode
  if (routingMode === 'auto') {
    return { routingMode: 'auto', model: null, thoughtLevel: null }
  }
  const defaultModel = gatewayConfig?.modelConfig?.currentValue ?? gatewayConfig?.model ?? null
  const model = patch.model ?? current.model ?? defaultModel
  if (!model) return current
  const thoughtOptions = resolveThoughtOptions({ routingMode: 'pinned', model }, gatewayConfig, modelCapabilities)
  if (patch.thoughtLevel !== undefined) {
    return { routingMode: 'pinned', model, thoughtLevel: patch.thoughtLevel }
  }
  const inheritedThought = current.routingMode === 'pinned' ? current.thoughtLevel : null
  const thoughtLevel = inheritedThought && thoughtOptions?.options.some(({ value }) => value === inheritedThought)
    ? inheritedThought
    : null
  return { routingMode: 'pinned', model, thoughtLevel }
}

export function resolveOptimisticThoughtOptions(
  effectiveConfig: Pick<TaskThreadModelConfig, 'routingMode' | 'model'>,
  confirmedConfig: Pick<TaskThreadModelConfig, 'routingMode' | 'model'>,
  gatewayConfig: SessionConfig | null,
  modelCapabilities: ModelCapabilitiesResponse | null,
  isPending: boolean,
): SessionConfig['thoughtLevelConfig'] {
  const resolved = resolveThoughtOptions(effectiveConfig, gatewayConfig, modelCapabilities)
  if (resolved || !isPending) return resolved
  const hasMatchedCapabilities = Boolean(
    modelCapabilities && gatewayConfig && modelCapabilities.providerVersion === gatewayConfig.providerVersion,
  )
  if (hasMatchedCapabilities) return null
  return resolveThoughtOptions(confirmedConfig, gatewayConfig, modelCapabilities)
}

export function useThreadConfigQueue({
  confirmedConfig,
  gatewayConfig,
  modelCapabilities,
  onPatch,
}: {
  confirmedConfig: TaskThreadModelConfig
  gatewayConfig: SessionConfig | null
  modelCapabilities: ModelCapabilitiesResponse | null
  onPatch: (patch: SessionConfigPatch) => Promise<boolean | void> | boolean | void
}) {
  const queueRef = useRef<Promise<void>>(Promise.resolve())
  const pendingCountRef = useRef(0)
  const failedModelChangeRef = useRef(false)
  const optimisticRef = useRef<TaskThreadModelConfig | null>(null)
  const [optimisticConfig, setOptimisticConfig] = useState<TaskThreadModelConfig | null>(null)

  const confirmedRef = useRef(confirmedConfig)
  confirmedRef.current = confirmedConfig
  const gatewayConfigRef = useRef(gatewayConfig)
  gatewayConfigRef.current = gatewayConfig
  const modelCapabilitiesRef = useRef(modelCapabilities)
  modelCapabilitiesRef.current = modelCapabilities
  const onPatchRef = useRef(onPatch)
  onPatchRef.current = onPatch

  const enqueue = useCallback((nextPatch: SessionConfigPatch): Promise<void> => {
    const base = optimisticRef.current ?? confirmedRef.current
    const nextOptimistic = applyOptimisticThreadConfig(
      base,
      nextPatch,
      gatewayConfigRef.current,
      modelCapabilitiesRef.current,
    )

    const isModelChange = nextPatch.model !== undefined || nextPatch.routingMode === 'auto'
    const isDependentThought = nextPatch.thoughtLevel !== undefined
      && nextPatch.model === undefined
      && nextPatch.routingMode === undefined

    const execute = (): Promise<void> | null => {
      if (isDependentThought && failedModelChangeRef.current) {
        return null
      }
      if (isModelChange) {
        failedModelChangeRef.current = false
      }
      let raw: Promise<boolean | void> | boolean | void
      try {
        raw = onPatchRef.current(nextPatch)
      } catch {
        if (isModelChange) failedModelChangeRef.current = true
        return null
      }
      if (raw === false) {
        if (isModelChange) failedModelChangeRef.current = true
        return null
      }
      if (raw && typeof (raw as PromiseLike<boolean | void>).then === 'function') {
        return Promise.resolve(raw).then(
          (result) => {
            if (result === false && isModelChange) {
              failedModelChangeRef.current = true
            }
          },
          () => {
            if (isModelChange) failedModelChangeRef.current = true
          },
        )
      }
      return null
    }

    const finalize = () => {
      pendingCountRef.current -= 1
      if (pendingCountRef.current === 0) {
        failedModelChangeRef.current = false
        optimisticRef.current = null
        setOptimisticConfig(null)
      }
    }

    if (pendingCountRef.current === 0) {
      const started = execute()
      if (!started) {
        failedModelChangeRef.current = false
        optimisticRef.current = null
        setOptimisticConfig(null)
        return Promise.resolve()
      }
      optimisticRef.current = nextOptimistic
      setOptimisticConfig(nextOptimistic)
      pendingCountRef.current = 1
      const settled = started.finally(finalize)
      queueRef.current = settled
      return settled
    }

    optimisticRef.current = nextOptimistic
    setOptimisticConfig(nextOptimistic)
    pendingCountRef.current += 1
    const settled = queueRef.current
      .then(() => execute() ?? undefined)
      .finally(finalize)
    queueRef.current = settled
    return settled
  }, [])

  const waitForIdle = useCallback(async () => {
    while (true) {
      const current = queueRef.current
      await current
      if (queueRef.current === current) return
    }
  }, [])

  return {
    effectiveConfig: optimisticConfig ?? confirmedConfig,
    isPending: optimisticConfig !== null,
    enqueue,
    queueRef,
    waitForIdle,
  }
}
