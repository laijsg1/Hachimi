import { languagePreferenceSchema, resolveLocale } from '@hachimi/protocol'
import type { LanguagePreference, SupportedLocale } from '@hachimi/protocol'
import { getLocaleMeta } from './locales.ts'
import { enMessages } from './messages/en/index.ts'
import { zhCNMessages } from './messages/zh-CN/index.ts'
import type { MessageKey } from './messages/zh-CN/index.ts'

export const LANGUAGE_STORAGE_KEY = 'hachimi.language'

export type I18nSnapshot = {
  readonly preference: LanguagePreference
  readonly locale: SupportedLocale
  readonly intlLocale: string
  readonly speechLocale: string
}

export type TranslationParams = Readonly<Record<string, string | number>>

const dictionaries: Record<SupportedLocale, Record<MessageKey, string>> = {
  'zh-CN': zhCNMessages,
  en: enMessages,
}

const listeners = new Set<() => void>()

export function readSystemLanguages(): readonly string[] {
  const nav = globalThis.navigator
  if (!nav) return []
  const langs = Array.isArray(nav.languages)
    ? nav.languages.filter((tag): tag is string => typeof tag === 'string' && tag.trim().length > 0)
    : []
  if (langs.length > 0) return langs
  return typeof nav.language === 'string' && nav.language.trim().length > 0 ? [nav.language] : []
}

function readStoredPreference(): LanguagePreference {
  try {
    const raw = globalThis.localStorage?.getItem(LANGUAGE_STORAGE_KEY)
    if (!raw) return 'system'
    const parsed = languagePreferenceSchema.safeParse(raw)
    return parsed.success ? parsed.data : 'system'
  } catch {
    return 'system'
  }
}

function computeSnapshot(preference: LanguagePreference, systemTags: readonly string[]): I18nSnapshot {
  const locale = resolveLocale(preference, systemTags)
  const meta = getLocaleMeta(locale)
  return Object.freeze({
    preference,
    locale,
    intlLocale: meta.intlLocale,
    speechLocale: meta.speechLocale,
  })
}

function snapshotsEqual(a: I18nSnapshot, b: I18nSnapshot): boolean {
  return (
    a.preference === b.preference &&
    a.locale === b.locale &&
    a.intlLocale === b.intlLocale &&
    a.speechLocale === b.speechLocale
  )
}

function applyDocumentLang(locale: SupportedLocale) {
  const root = globalThis.document?.documentElement
  if (root && root.lang !== locale) {
    root.lang = locale
  }
}

function notifyListeners() {
  for (const listener of listeners) {
    listener()
  }
}

let currentSnapshot: I18nSnapshot = computeSnapshot(readStoredPreference(), readSystemLanguages())

export function getI18nSnapshot(): I18nSnapshot {
  return currentSnapshot
}

export function getResolvedLocale(): SupportedLocale {
  return currentSnapshot.locale
}

export function getLanguagePreference(): LanguagePreference {
  return currentSnapshot.preference
}

export function subscribeI18n(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function syncI18nFromEnvironment(): I18nSnapshot {
  const next = computeSnapshot(readStoredPreference(), readSystemLanguages())
  applyDocumentLang(next.locale)
  if (!snapshotsEqual(currentSnapshot, next)) {
    currentSnapshot = next
    notifyListeners()
  }
  return currentSnapshot
}

export function initI18n(): I18nSnapshot {
  return syncI18nFromEnvironment()
}

export function setLanguagePreference(preference: LanguagePreference): I18nSnapshot {
  const valid = languagePreferenceSchema.parse(preference)
  try {
    globalThis.localStorage?.setItem(LANGUAGE_STORAGE_KEY, valid)
  } catch {
    // Ignore storage write errors (e.g. quota or restricted context)
  }
  const next = computeSnapshot(valid, readSystemLanguages())
  applyDocumentLang(next.locale)
  if (!snapshotsEqual(currentSnapshot, next)) {
    currentSnapshot = next
    notifyListeners()
  }
  return currentSnapshot
}

export function translate(locale: SupportedLocale, key: MessageKey, params?: TranslationParams): string {
  const template = dictionaries[locale][key] ?? dictionaries.en[key] ?? key
  if (!params) return template
  return template.replace(/\{\{(\w+)\}\}/gu, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
  )
}

export function t(key: MessageKey, params?: TranslationParams): string {
  return translate(currentSnapshot.locale, key, params)
}
