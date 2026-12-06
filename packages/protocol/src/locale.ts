import { z } from 'zod'

export const supportedLocales = ['zh-CN', 'en'] as const
export type SupportedLocale = (typeof supportedLocales)[number]
export const supportedLocaleSchema = z.enum(supportedLocales)

export const languagePreferenceSchema = z.union([z.literal('system'), supportedLocaleSchema])
export type LanguagePreference = z.infer<typeof languagePreferenceSchema>

export const defaultFallbackLocale: SupportedLocale = 'en'

function normalizeTag(rawTag: string): string {
  return rawTag.trim().replace(/_/g, '-').toLowerCase()
}

export function matchSupportedLocale(tags: readonly string[]): SupportedLocale | undefined {
  for (const rawTag of tags) {
    const tag = normalizeTag(rawTag)
    if (!tag || tag === '*') continue

    const exact = supportedLocales.find((locale) => locale.toLowerCase() === tag)
    if (exact) return exact

    const primary = tag.split('-', 1)[0]
    if (primary === 'zh') return 'zh-CN'
    if (primary === 'en') return 'en'
  }
  return undefined
}

export function resolveLocale(
  preference: LanguagePreference,
  systemTags: readonly string[],
  fallback: SupportedLocale = defaultFallbackLocale,
): SupportedLocale {
  if (preference !== 'system') return preference
  return matchSupportedLocale(systemTags) ?? fallback
}

export function parseAcceptLanguage(header: string | undefined): SupportedLocale | undefined {
  if (!header) return undefined

  const candidates: Array<{ tag: string; q: number; index: number }> = []
  const items = header.split(',')
  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    if (!item) continue
    const [rawTag, ...params] = item.split(';')
    const tag = rawTag?.trim()
    if (!tag) continue

    let q = 1
    let valid = true
    let seenQ = false
    for (const rawParam of params) {
      const param = rawParam.trim()
      if (!param) continue
      const match = /^q\s*=\s*(.*)$/iu.exec(param)
      if (!match) continue
      if (seenQ) {
        valid = false
        break
      }
      seenQ = true
      const rawQ = match[1]?.trim() ?? ''
      if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/u.test(rawQ)) {
        valid = false
        break
      }
      const parsed = Number(rawQ)
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
        valid = false
        break
      }
      q = parsed
    }

    if (valid) {
      candidates.push({ tag, q, index })
    }
  }

  candidates.sort((a, b) => b.q - a.q || a.index - b.index)
  return matchSupportedLocale(candidates.map((candidate) => candidate.tag))
}
