import { useCallback, useLayoutEffect, useSyncExternalStore } from 'react'
import type { LanguagePreference, SupportedLocale } from '@hachimi/protocol'
import { desktopRuntime } from '../native/desktop-runtime.ts'
import { formatDate, formatDateTime, formatNumber, formatTime } from './format.ts'
import type { FormatDateOptions, FormatDateTimeOptions, FormatNumberOptions, FormatTimeOptions } from './format.ts'
import type { MessageKey } from './messages/zh-CN/index.ts'
import {
  LANGUAGE_STORAGE_KEY,
  getI18nSnapshot,
  setLanguagePreference,
  subscribeI18n,
  syncI18nFromEnvironment,
  translate,
} from './store.ts'
import type { TranslationParams } from './store.ts'

export function useI18n() {
  const snapshot = useSyncExternalStore(subscribeI18n, getI18nSnapshot, getI18nSnapshot)

  const t = useCallback(
    (key: MessageKey, params?: TranslationParams) => translate(snapshot.locale, key, params),
    [snapshot.locale],
  )

  const setLanguage = useCallback((preference: LanguagePreference) => {
    setLanguagePreference(preference)
  }, [])

  const formatDateTimeForLocale = useCallback(
    (value: Date | number, options: FormatDateTimeOptions = {}) =>
      formatDateTime(value, { ...options, locale: options.locale ?? snapshot.locale }),
    [snapshot.locale],
  )

  const formatDateForLocale = useCallback(
    (value: Date | number, options: FormatDateOptions = {}) =>
      formatDate(value, { ...options, locale: options.locale ?? snapshot.locale }),
    [snapshot.locale],
  )

  const formatTimeForLocale = useCallback(
    (value: Date | number, options: FormatTimeOptions = {}) =>
      formatTime(value, { ...options, locale: options.locale ?? snapshot.locale }),
    [snapshot.locale],
  )

  const formatNumberForLocale = useCallback(
    (value: number, options: FormatNumberOptions = {}) =>
      formatNumber(value, { ...options, locale: options.locale ?? snapshot.locale }),
    [snapshot.locale],
  )

  return {
    preference: snapshot.preference,
    locale: snapshot.locale as SupportedLocale,
    intlLocale: snapshot.intlLocale,
    speechLocale: snapshot.speechLocale,
    t,
    setLanguage,
    formatDateTime: formatDateTimeForLocale,
    formatDate: formatDateForLocale,
    formatTime: formatTimeForLocale,
    formatNumber: formatNumberForLocale,
  }
}

export function useLocale() {
  const { locale } = useI18n()

  useLayoutEffect(() => {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.lang = locale
    }
    const runtime = desktopRuntime()
    if (runtime.isDesktop) {
      void runtime.setLocale?.(locale).catch(() => undefined)
    }
  }, [locale])

  useLayoutEffect(() => {
    if (typeof window === 'undefined') return
    const onLanguageChange = () => {
      syncI18nFromEnvironment()
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === LANGUAGE_STORAGE_KEY || event.key === null) {
        syncI18nFromEnvironment()
      }
    }
    window.addEventListener('languagechange', onLanguageChange)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener('languagechange', onLanguageChange)
      window.removeEventListener('storage', onStorage)
    }
  }, [])
}
