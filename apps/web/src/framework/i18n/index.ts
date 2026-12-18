export { LOCALE_REGISTRY, getLocaleMeta } from './locales.ts'
export type { LocaleMeta } from './locales.ts'
export type { MessageKey } from './messages/zh-CN/index.ts'
export {
  LANGUAGE_STORAGE_KEY,
  getI18nSnapshot,
  getLanguagePreference,
  getResolvedLocale,
  initI18n,
  readSystemLanguages,
  setLanguagePreference,
  subscribeI18n,
  syncI18nFromEnvironment,
  t,
  translate,
} from './store.ts'
export type { I18nSnapshot, TranslationParams } from './store.ts'
export { formatDate, formatDateTime, formatElapsedDuration, formatNumber, formatTime } from './format.ts'
export type {
  DatePreset,
  DateTimePreset,
  FormatDateOptions,
  FormatDateTimeOptions,
  FormatNumberOptions,
  FormatTimeOptions,
  NumberPreset,
  TimePreset,
} from './format.ts'
export {
  isDefaultTaskTitle,
  isHeartbeatNotice,
  isNewTaskTitle,
  isWaitingDesktopLabel,
  translateCheckinSummary,
  translateDefaultTaskTitle,
  translatePermissionAction,
  translatePermissionTarget,
  translateProgressLabel,
  translateReceiptText,
  translateReplyPreviewText,
  translateSystemNoticeText,
  translateWaitMessage,
} from './server-text.ts'
export { useI18n, useLocale } from './use-i18n.ts'
