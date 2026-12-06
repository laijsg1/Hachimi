import type { SupportedLocale } from '@hachimi/protocol'

export type LocaleMeta = {
  code: SupportedLocale
  nativeLabel: string
  intlLocale: string
  speechLocale: string
}

export const LOCALE_REGISTRY: readonly LocaleMeta[] = [
  { code: 'zh-CN', nativeLabel: '简体中文', intlLocale: 'zh-CN', speechLocale: 'zh-CN' },
  { code: 'en', nativeLabel: 'English', intlLocale: 'en-US', speechLocale: 'en-US' },
] as const

const registryByCode = new Map<SupportedLocale, LocaleMeta>(
  LOCALE_REGISTRY.map((entry) => [entry.code, entry]),
)

export function getLocaleMeta(locale: SupportedLocale): LocaleMeta {
  return registryByCode.get(locale) ?? LOCALE_REGISTRY[1]!
}
