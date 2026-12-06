import { useState } from 'react'
import { ExternalLink } from 'lucide-react'
import { useDataConsent } from '../framework/data-consent.ts'
import { useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import { useAppVersion } from '../framework/native/app-version.ts'
import { desktopRuntime } from '../framework/native/desktop-runtime.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { PRIVACY_POLICY_URL, dataSharingItems } from './DataConsentGate.tsx'
import { HachimiMark } from './HachimiMark.tsx'

const SUPPORT_URL = 'https://hachimi-agent.com/support'
const WEBSITE_URL = 'https://hachimi-agent.com'

const externalLinks: ReadonlyArray<{ labelKey: MessageKey; url: string }> = [
  { labelKey: 'settings.about.privacyPolicy', url: PRIVACY_POLICY_URL },
  { labelKey: 'settings.about.support', url: SUPPORT_URL },
  { labelKey: 'settings.about.website', url: WEBSITE_URL },
]

const licenseNotices: ReadonlyArray<MessageKey> = [
  'settings.about.notice.happy',
  'settings.about.notice.nanobot',
  'settings.about.notice.promptKit',
  'settings.about.notice.shells',
]

type UpdateStatus =
  | { kind: 'upToDate' }
  | { kind: 'available'; version: string; notes: string | null }
  | { kind: 'unconfigured' }
  | { kind: 'error'; phase: 'check' | 'install'; message: string }

function errorMessage(error: unknown) {
  if (typeof error === 'string') return error.trim()
  if (error instanceof Error) return error.message.trim()
  return ''
}

export function AboutCenter({ onWithdrawConsent }: { onWithdrawConsent: () => Promise<void> | void }) {
  const { t } = useI18n()
  const { withdrawalPersistFailed } = useDataConsent()
  const version = useAppVersion()
  const desktop = desktopRuntime()
  const [withdrawing, setWithdrawing] = useState(false)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const [installingUpdate, setInstallingUpdate] = useState(false)
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null)

  async function handleCheckUpdate() {
    if (checkingUpdate || installingUpdate) return
    if (!desktop.checkAppUpdate) {
      setUpdateStatus({ kind: 'unconfigured' })
      return
    }
    setCheckingUpdate(true)
    setUpdateStatus(null)
    try {
      const result = await desktop.checkAppUpdate()
      if (!result.configured) {
        setUpdateStatus({ kind: 'unconfigured' })
      } else if (result.available && result.version) {
        setUpdateStatus({ kind: 'available', version: result.version, notes: result.notes })
      } else {
        setUpdateStatus({ kind: 'upToDate' })
      }
    } catch (error) {
      setUpdateStatus({ kind: 'error', phase: 'check', message: errorMessage(error) })
    } finally {
      setCheckingUpdate(false)
    }
  }

  async function handleInstallUpdate() {
    if (installingUpdate || checkingUpdate) return
    if (!desktop.installAppUpdate) {
      setUpdateStatus({ kind: 'unconfigured' })
      return
    }
    setInstallingUpdate(true)
    try {
      await desktop.installAppUpdate()
    } catch (error) {
      setUpdateStatus({ kind: 'error', phase: 'install', message: errorMessage(error) })
    } finally {
      setInstallingUpdate(false)
    }
  }

  async function handleWithdraw() {
    if (withdrawing) return
    setWithdrawing(true)
    try {
      await onWithdrawConsent()
    } finally {
      setWithdrawing(false)
    }
  }

  return (
    <div className="space-y-5">
      <section className="settings-group" aria-label={t('settings.about.title')}>
        <div className="settings-row">
          <div className="flex min-w-0 items-center gap-3">
            <span className="gateway-icon"><HachimiMark /></span>
            <div className="grid min-w-0 gap-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">Hachimi</span>
                <span className="settings-badge tabular-nums">{t('settings.about.version', { version })}</span>
              </div>
              <p className="text-xs text-muted-foreground">{t('settings.about.tagline')}</p>
            </div>
          </div>
        </div>
        {desktop.isDesktop && (
          <div className="settings-row flex-wrap">
            <div className="grid min-w-0 flex-1 basis-52 gap-0.5">
              <span className="text-sm">{t('settings.about.update.label')}</span>
              {updateStatus && (
                <p role={updateStatus.kind === 'error' ? 'alert' : 'status'}
                  className={`text-xs ${updateStatus.kind === 'error' ? 'text-destructive' : 'text-muted-foreground'}`}>
                  {updateStatus.kind === 'upToDate' && t('settings.about.update.upToDate')}
                  {updateStatus.kind === 'available' && t('settings.about.update.available', { version: updateStatus.version })}
                  {updateStatus.kind === 'unconfigured' && t('settings.about.update.unconfigured')}
                  {updateStatus.kind === 'error' && (updateStatus.message || t(
                    updateStatus.phase === 'install' ? 'settings.about.update.installError' : 'settings.about.update.error',
                  ))}
                </p>
              )}
            </div>
            {updateStatus?.kind === 'available' ? (
              <Button type="button" size="sm" disabled={installingUpdate} onClick={() => void handleInstallUpdate()}>
                {installingUpdate ? t('settings.about.update.installing') : t('settings.about.update.install')}
              </Button>
            ) : (
              <Button type="button" variant="secondary" size="sm" disabled={checkingUpdate} onClick={() => void handleCheckUpdate()}>
                {checkingUpdate ? t('settings.about.update.checking') : t('settings.about.update.check')}
              </Button>
            )}
          </div>
        )}
      </section>

      <section aria-labelledby="about-links">
        <h3 id="about-links" className="settings-group-label">{t('settings.about.linksTitle')}</h3>
        <div className="settings-group">
          {externalLinks.map(({ labelKey, url }) => (
            <div key={labelKey} className="settings-row text-sm">
              <span>{t(labelKey)}</span>
              <Button type="button" variant="secondary" size="sm"
                aria-label={`${t(labelKey)} (${t('settings.about.openLink')})`}
                onClick={() => void conversationActions.openExternalUrl(url)}>
                <ExternalLink size={14} aria-hidden="true" />
                {t('settings.about.openLink')}
              </Button>
            </div>
          ))}
        </div>
      </section>

      <section aria-labelledby="about-privacy">
        <h3 id="about-privacy" className="settings-group-label">{t('settings.about.privacyTitle')}</h3>
        <div className="settings-group">
          {dataSharingItems.map(({ titleKey, bodyKey }) => (
            <div key={titleKey} className="settings-row flex-col items-start! gap-1 py-3">
              <span className="text-sm font-medium">{t(titleKey)}</span>
              <p className="text-xs leading-relaxed text-muted-foreground">{t(bodyKey)}</p>
            </div>
          ))}
          <div className="settings-row flex-wrap">
            <p className="min-w-0 flex-1 basis-52 text-xs text-muted-foreground">{t('settings.about.privacyRecap')}</p>
            <Button type="button" variant="outline" size="sm" disabled={withdrawing}
              onClick={() => void handleWithdraw()}>
              {withdrawalPersistFailed ? t('common.retry') : t('settings.about.withdrawConsent')}
            </Button>
          </div>
          {withdrawalPersistFailed && (
            <p role="alert" className="settings-row text-xs text-destructive">{t('consent.withdrawPersistError')}</p>
          )}
        </div>
      </section>

      <section aria-labelledby="about-licenses">
        <h3 id="about-licenses" className="settings-group-label">{t('settings.about.licensesTitle')}</h3>
        <div className="settings-group">
          <div className="settings-row flex-col items-start! gap-2 py-3 text-xs text-muted-foreground">
            <p className="text-foreground">{t('settings.about.mitLicense')}</p>
            <ul className="grid gap-1.5">
              {licenseNotices.map((key) => <li key={key}>{t(key)}</li>)}
            </ul>
          </div>
        </div>
      </section>
    </div>
  )
}
