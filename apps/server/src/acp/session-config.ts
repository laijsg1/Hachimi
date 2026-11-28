import type { SessionConfig } from '@hachimi/protocol'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'

function selectOptions(options: SessionConfigOption[] | null | undefined, category: string) {
  const option = options?.find((candidate) => candidate.type === 'select' && (candidate.category === category || candidate.id === category))
    ?? (category === 'thought_level' ? options?.find(({ type, id }) => type === 'select' && (id === 'effort' || id === 'thinking-mode')) : undefined)
  if (option?.type !== 'select') return
  return { option, entries: option.options.flatMap((entry) => 'value' in entry ? [entry] : entry.options) }
}

export function configOption(options: SessionConfigOption[] | null | undefined, category: string) {
  const select = selectOptions(options, category)
  if (!select) return null
  const { option, entries } = select
  return {
    configId: option.id, currentValue: option.currentValue,
    options: entries.map(({ value, name }) => ({ value, name })),
  }
}

export function extractSessionConfig(options: SessionConfigOption[] | null | undefined) {
  const modelConfig = configOption(options, 'model')
  const thoughtLevelConfig = configOption(options, 'thought_level')
  return { modelConfig, thoughtLevelConfig, model: modelConfig?.currentValue ?? null, thoughtLevel: thoughtLevelConfig?.currentValue ?? null }
}

export type SessionOffer = ReturnType<typeof extractSessionConfig> & { multimodal?: boolean; desktop?: boolean }
export type NegotiatedConfig = SessionOffer & Pick<SessionConfig, 'providerVersion'>
export type SessionRouter = (session: {
  providerVersion: string | null
  initial: SessionOffer
  selectModel: (modelId: string) => Promise<SessionOffer | undefined>
  confirmArm: (arm: { modelId: string; thoughtLevel: string }) => Promise<boolean>
}) => Promise<void>

export function sessionOffer(options: SessionConfigOption[] | null | undefined): SessionOffer {
  const config = extractSessionConfig(options)
  const metadata = selectOptions(options, 'model')?.entries.find(({ value }) => value === config.model)?._meta?.['hachimi/model-capabilities']
  if (!metadata || typeof metadata !== 'object') return config
  return {
    ...config,
    multimodal: 'multimodal' in metadata && typeof metadata.multimodal === 'boolean' ? metadata.multimodal : undefined,
    desktop: 'desktop' in metadata && typeof metadata.desktop === 'boolean' ? metadata.desktop : undefined,
  }
}
