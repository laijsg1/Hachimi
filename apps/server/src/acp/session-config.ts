import type { SessionConfig } from '@hachimi/protocol'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'

export function configOption(options: SessionConfigOption[] | null | undefined, category: string) {
  const option = options?.find((candidate) => candidate.type === 'select' && (candidate.category === category || candidate.id === category))
    ?? (category === 'thought_level' ? options?.find(({ type, id }) => type === 'select' && (id === 'effort' || id === 'thinking-mode')) : undefined)
  if (option?.type !== 'select') return null
  return {
    configId: option.id, currentValue: option.currentValue,
    options: option.options.flatMap((entry) => 'value' in entry
      ? [{ value: entry.value, name: entry.name }]
      : entry.options.map(({ value, name }) => ({ value, name }))),
  }
}

export function extractSessionConfig(options: SessionConfigOption[] | null | undefined) {
  const modelConfig = configOption(options, 'model')
  const thoughtLevelConfig = configOption(options, 'thought_level')
  return { modelConfig, thoughtLevelConfig, model: modelConfig?.currentValue ?? null, thoughtLevel: thoughtLevelConfig?.currentValue ?? null }
}

export type NegotiatedConfig = Pick<SessionConfig, 'modelConfig' | 'thoughtLevelConfig' | 'providerVersion'>
