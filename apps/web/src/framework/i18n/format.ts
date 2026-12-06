import type { SupportedLocale } from '@hachimi/protocol'
import { getLocaleMeta } from './locales.ts'
import { getI18nSnapshot } from './store.ts'

export type DateTimePreset = 'medium-short' | 'medium-medium' | 'medium-medium-24h'
export type DatePreset = 'medium' | 'short'
export type TimePreset = 'short' | 'hm-24h'
export type NumberPreset = 'decimal' | 'integer'

export type FormatDateTimeOptions = {
  locale?: SupportedLocale
  timeZone?: string
  preset?: DateTimePreset
}

export type FormatDateOptions = {
  locale?: SupportedLocale
  timeZone?: string
  preset?: DatePreset
}

export type FormatTimeOptions = {
  locale?: SupportedLocale
  timeZone?: string
  preset?: TimePreset
}

export type FormatNumberOptions = {
  locale?: SupportedLocale
  preset?: NumberPreset
}

const dateTimePresets: Record<DateTimePreset, Intl.DateTimeFormatOptions> = {
  'medium-short': { dateStyle: 'medium', timeStyle: 'short' },
  'medium-medium': { dateStyle: 'medium', timeStyle: 'medium' },
  'medium-medium-24h': { dateStyle: 'medium', timeStyle: 'medium', hour12: false },
}

const datePresets: Record<DatePreset, Intl.DateTimeFormatOptions> = {
  medium: { dateStyle: 'medium' },
  short: { dateStyle: 'short' },
}

const timePresets: Record<TimePreset, Intl.DateTimeFormatOptions> = {
  short: { timeStyle: 'short' },
  'hm-24h': { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' },
}

const numberPresets: Record<NumberPreset, Intl.NumberFormatOptions> = {
  decimal: {},
  integer: { maximumFractionDigits: 0 },
}

const dateTimeFormatterCache = new Map<string, Intl.DateTimeFormat>()
const numberFormatterCache = new Map<string, Intl.NumberFormat>()

function resolveIntlLocale(locale?: SupportedLocale): string {
  return locale ? getLocaleMeta(locale).intlLocale : getI18nSnapshot().intlLocale
}

function getDateTimeFormatter(
  intlLocale: string,
  presetKey: string,
  options: Intl.DateTimeFormatOptions,
  timeZone?: string,
): Intl.DateTimeFormat {
  const key = `${intlLocale}\0${presetKey}\0${timeZone ?? ''}`
  let formatter = dateTimeFormatterCache.get(key)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(intlLocale, timeZone ? { ...options, timeZone } : options)
    dateTimeFormatterCache.set(key, formatter)
  }
  return formatter
}

function getNumberFormatter(
  intlLocale: string,
  presetKey: NumberPreset,
  options: Intl.NumberFormatOptions,
): Intl.NumberFormat {
  const key = `${intlLocale}\0${presetKey}\0`
  let formatter = numberFormatterCache.get(key)
  if (!formatter) {
    formatter = new Intl.NumberFormat(intlLocale, options)
    numberFormatterCache.set(key, formatter)
  }
  return formatter
}

export function formatDateTime(value: Date | number, options: FormatDateTimeOptions = {}): string {
  const preset = options.preset ?? 'medium-short'
  const intlLocale = resolveIntlLocale(options.locale)
  return getDateTimeFormatter(intlLocale, `dt:${preset}`, dateTimePresets[preset], options.timeZone).format(value)
}

export function formatDate(value: Date | number, options: FormatDateOptions = {}): string {
  const preset = options.preset ?? 'medium'
  const intlLocale = resolveIntlLocale(options.locale)
  return getDateTimeFormatter(intlLocale, `d:${preset}`, datePresets[preset], options.timeZone).format(value)
}

export function formatTime(value: Date | number, options: FormatTimeOptions = {}): string {
  const preset = options.preset ?? 'short'
  const intlLocale = resolveIntlLocale(options.locale)
  return getDateTimeFormatter(intlLocale, `t:${preset}`, timePresets[preset], options.timeZone).format(value)
}

export function formatNumber(value: number, options: FormatNumberOptions = {}): string {
  const preset = options.preset ?? 'decimal'
  const intlLocale = resolveIntlLocale(options.locale)
  return getNumberFormatter(intlLocale, preset, numberPresets[preset]).format(value)
}

export function formatElapsedDuration(elapsedMs: number, locale?: SupportedLocale): string {
  const resolved = locale ?? getI18nSnapshot().locale
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (resolved === 'zh-CN') {
    return minutes > 0 ? `${minutes} 分 ${seconds} 秒` : `${seconds} 秒`
  }
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`
}
