import type { SessionConfig } from '@hachimi/protocol'

export function isOrchestratorModel(modelId: string) {
  return /orchestrator/iu.test(modelId)
}

export function isGeminiModel(modelId: string) {
  return /gemini/iu.test(modelId)
}

export function isThirdPartyModel(modelId: string) {
  return /(?:^|[-_/:.])(?:claude|opus|sonnet|haiku|gpt|openai|anthropic|deepseek|qwen|llama|mistral|grok)(?:$|[-_/:.0-9])/iu.test(modelId)
}

export function activeModelConfig(modelConfig: SessionConfig['modelConfig']): SessionConfig['modelConfig'] {
  if (!modelConfig) return null
  const options = modelConfig.options.filter(({ value }) => !isOrchestratorModel(value))
  if (!options.length || options.length === modelConfig.options.length) return modelConfig
  const currentValue = options.some(({ value }) => value === modelConfig.currentValue)
    ? modelConfig.currentValue
    : options[0]!.value
  return { ...modelConfig, currentValue, options }
}

export function autoRoutableModelIds(ids: readonly string[]) {
  const nonOrchestrator = ids.filter((id) => !isOrchestratorModel(id))
  const gemini = nonOrchestrator.filter(isGeminiModel)
  return gemini.length ? gemini : nonOrchestrator.filter((id) => !isThirdPartyModel(id))
}
