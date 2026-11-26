import type { SessionConfig } from '@hachimi/protocol'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'

export function configOption(options: SessionConfigOption[] | null | undefined, category: string) {
  const option = options?.find((candidate) => candidate.type === 'select' && (candidate.category === category || candidate.id === category))
  if (option?.type !== 'select') return null
  return {
    configId: option.id, currentValue: option.currentValue,
    options: option.options.flatMap((entry) => 'value' in entry
      ? [{ value: entry.value, name: entry.name }]
      : entry.options.map(({ value, name }) => ({ value, name }))),
  }
}

export type NegotiatedConfig = Pick<SessionConfig, 'modelConfig' | 'thoughtLevelConfig' | 'providerVersion'>
