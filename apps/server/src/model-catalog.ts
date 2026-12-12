import type { SessionConfig } from '@hachimi/protocol'

export function isOrchestratorModel(modelId: string) {
  return /orchestrator/iu.test(modelId)
}

export function isStrongModelFamily(modelId: string) {
  return /(?:neon|carbon|\bpro\b)/u.test(modelId.toLowerCase()) && !isOrchestratorModel(modelId)
}

export function isFastModelFamily(modelId: string) {
  return /(?:hydrogen|flash|lite)/u.test(modelId.toLowerCase()) && !isOrchestratorModel(modelId)
}

export function isGeminiModel(modelId: string) {
  return /(?:^|[-_/])(?:gemini|neon|hydrogen|carbon|argon)(?:$|[-_/.])/iu.test(modelId)
}

export function isAutoRoutableGeminiModel(modelId: string) {
  return isGeminiModel(modelId) && !isOrchestratorModel(modelId)
}

export function isSyntheticTestModelId(modelId: string) {
  if (/^(?:claude|openai|gpt|deepseek|qwen|llama|mistral|grok|cohere|command)/iu.test(modelId)) return false
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(modelId)
    || /^[a-z]{3,16}$/u.test(modelId)
}

export function activeModelConfig(modelConfig: SessionConfig['modelConfig']): SessionConfig['modelConfig'] {
  if (!modelConfig) return null
  const options = modelConfig.options.filter(({ value }) => !isOrchestratorModel(value))
  if (options.length === modelConfig.options.length) return modelConfig
  const currentValue = options.some(({ value }) => value === modelConfig.currentValue)
    ? modelConfig.currentValue
    : options[0]?.value ?? modelConfig.currentValue
  return { ...modelConfig, currentValue, options }
}

export function autoRoutableModelIds(ids: readonly string[]) {
  return ids.filter(isAutoRoutableGeminiModel)
}
