import { useState } from 'react'
import type { LanguagePreference } from '@hachimi/protocol'
import { ChevronDown, ShieldCheck } from 'lucide-react'
import { useAppViewport } from '../framework/components/viewport.ts'
import { acceptDataConsent, useDataConsent, withdrawDataConsent } from '../framework/data-consent.ts'
import { LOCALE_REGISTRY, getLocaleMeta, useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { HachimiMark } from './HachimiMark.tsx'

export const PRIVACY_POLICY_URL = 'https://hachimi-agent.com/privacy'

export const dataSharingItems: ReadonlyArray<{ titleKey: MessageKey; bodyKey: MessageKey }> = [
  { titleKey: 'consent.item1.title', bodyKey: 'consent.item1.body' },
  { titleKey: 'consent.item2.title', bodyKey: 'consent.item2.body' },
  { titleKey: 'consent.item3.title', bodyKey: 'consent.item3.body' },
]

export function DataConsentGate({ isDesktop }: { isDesktop: boolean }) {
  const { height } = useAppViewport()
  const { preference, t, setLanguage } = useI18n()
  const { withdrawalPersistFailed } = useDataConsent()
  const [accepting, setAccepting] = useState(false)
  const [retryingWithdraw, setRetryingWithdraw] = useState(false)
  const languageLabel = preference === 'system' ? t('settings.language.system') : getLocaleMeta(preference).nativeLabel

  async function handleAccept() {
    if (accepting) return
    setAccepting(true)
    try {
      await acceptDataConsent()
    } finally {
      setAccepting(false)
    }
  }

  async function handleRetryWithdraw() {
    if (retryingWithdraw) return
    setRetryingWithdraw(true)
    try {
      await withdrawDataConsent()
    } finally {
      setRetryingWithdraw(false)
    }
  }

  return (
    <main className="dot-shell flex flex-col overflow-hidden" data-desktop={isDesktop || undefined} style={{ height }}>
      <header className="dot-header" data-native-titlebar={isDesktop || undefined}>
        {isDesktop && <span className="header-drag-zone" data-tauri-drag-region />}
        <div className="header-identity inline-flex items-center">
          <HachimiMark />
          <span>Hachimi</span>
        </div>
        <div className="header-tools">
          <span className="theme-picker pointer-events-auto">
            <span className="theme-picker-value" aria-hidden="true">
              <span>{languageLabel}</span>
              <ChevronDown size={14} strokeWidth={1.65} />
            </span>
            <select aria-label={t('settings.language.label')} value={preference}
              onChange={(event) => setLanguage(event.currentTarget.value as LanguagePreference)}>
              <option value="system">{t('settings.language.system')}</option>
              {LOCALE_REGISTRY.map((locale) => (
                <option key={locale.code} value={locale.code}>{locale.nativeLabel}</option>
              ))}
            </select>
          </span>
        </div>
      </header>
      <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-4 py-6">
        <div className="my-auto w-full max-w-lg space-y-5">
          <div className="flex flex-col items-center gap-3 text-center">
            <span className="gateway-icon">
              <ShieldCheck size={20} strokeWidth={1.65} aria-hidden="true" />
            </span>
            <h1 className="text-2xl font-medium tracking-tight">{t('consent.title')}</h1>
            <p className="text-sm text-muted-foreground">{t('consent.subtitle')}</p>
          </div>

          <ul className="settings-group" aria-label={t('consent.title')}>
            {dataSharingItems.map(({ titleKey, bodyKey }) => (
              <li key={titleKey} className="settings-row flex-col items-start! gap-1.5 py-3.5">
                <h2 className="text-sm font-medium text-foreground">{t(titleKey)}</h2>
                <p className="text-xs leading-relaxed text-muted-foreground">{t(bodyKey)}</p>
              </li>
            ))}
          </ul>

          {withdrawalPersistFailed && (
            <div role="alert" className="settings-group">
              <div className="settings-row flex-wrap">
                <p className="min-w-0 flex-1 basis-52 text-xs text-destructive">{t('consent.withdrawPersistError')}</p>
                <Button type="button" variant="outline" size="sm" className="rounded-full" disabled={retryingWithdraw}
                  onClick={() => void handleRetryWithdraw()}>
                  {t('common.retry')}
                </Button>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
            <Button type="button" variant="outline" className="rounded-full"
              onClick={() => void conversationActions.openExternalUrl(PRIVACY_POLICY_URL)}>
              {t('consent.privacyPolicy')}
            </Button>
            <Button type="button" className="rounded-full" disabled={accepting}
              onClick={() => void handleAccept()}>
              {t('consent.agreeAndContinue')}
            </Button>
          </div>
        </div>
      </div>
    </main>
  )
}
