import { useState } from 'react'
import type { FormEvent } from 'react'
import type { AgyAuthAttempt } from '@hachimi/protocol'
import { copyText } from '../framework/components/clipboard.ts'
import { useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import type { useAgyAuth } from '../framework/sync/use-agy-auth.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { PixelArt } from './pixel-art/PixelArt.tsx'

type Auth = ReturnType<typeof useAgyAuth>

const accountLabelKeys: Record<'signed_in' | 'signed_out' | 'unavailable' | 'unknown', MessageKey> = {
  signed_in: 'settings.account.status.signedIn',
  signed_out: 'settings.account.status.signedOut',
  unavailable: 'settings.account.status.unavailable',
  unknown: 'settings.account.status.unknown',
}

const activePhases = new Set(['starting', 'awaiting_browser', 'awaiting_code', 'verifying'])

function LoginProgress({ attempt, agyAuth }: {
  attempt: AgyAuthAttempt
  agyAuth: Auth
}) {
  const { t } = useI18n()
  const [code, setCode] = useState('')
  const [feedbackKey, setFeedbackKey] = useState<MessageKey | null>(null)
  const { phase, authorizationUrl } = attempt
  const cancel = (
    <Button type="button" variant="ghost" className="rounded-full" disabled={agyAuth.actionPending}
      onClick={() => void agyAuth.cancelLogin(attempt.id)}>{t('common.cancel')}</Button>
  )

  if (phase !== 'awaiting_code') return (
    <div className="settings-row flex-wrap">
      <p role="status" className="flex min-w-0 items-center gap-2 text-muted-foreground">
        <PixelArt name="loading" />
        {phase === 'verifying' ? t('settings.account.verifyingCode') : t('settings.account.completeInBrowser')}
      </p>
      {phase !== 'verifying' && cancel}
    </div>
  )

  function complete(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (code.trim()) void agyAuth.completeLogin(attempt.id, code.trim())
  }

  return (
    <form onSubmit={complete} className="settings-row flex-col items-stretch!">
      {authorizationUrl && (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="secondary" className="rounded-full" onClick={() => {
            void conversationActions.openExternalUrl(authorizationUrl).catch(() => setFeedbackKey('settings.account.openAuthFailed'))
          }}>{t('settings.account.openAuthPage')}</Button>
          <Button type="button" variant="ghost" className="rounded-full" onClick={() => {
            void copyText(authorizationUrl).then(() => setFeedbackKey('settings.account.authLinkCopied'), () => setFeedbackKey('settings.account.copyAuthFailed'))
          }}>{t('settings.account.copyAuthLink')}</Button>
          {feedbackKey && <span role="status" className="text-sm text-muted-foreground">{t(feedbackKey)}</span>}
        </div>
      )}
      <label className="grid min-w-0 gap-2">
        {t('settings.account.codeLabel')}
        <input className="dot-field w-full" value={code} maxLength={2048} spellCheck={false} autoCapitalize="none"
          autoComplete="off" onChange={(event) => setCode(event.currentTarget.value)} />
      </label>
      <div className="flex flex-wrap justify-end gap-2">
        {cancel}
        <Button type="submit" className="rounded-full" disabled={agyAuth.actionPending || !code.trim()}>{t('settings.account.completeLogin')}</Button>
      </div>
    </form>
  )
}

function LogoutControl({ agyAuth }: { agyAuth: Auth }) {
  const { t } = useI18n()
  const [confirm, setConfirm] = useState(false)

  if (!confirm) return (
    <Button type="button" variant="secondary" className="rounded-full" disabled={agyAuth.actionPending}
      onClick={() => setConfirm(true)}>{t('settings.account.logout')}</Button>
  )

  return (
    <div className="flex flex-wrap gap-2">
      <Button type="button" variant="destructive" className="rounded-full" disabled={agyAuth.actionPending} onClick={() => {
        setConfirm(false)
        void agyAuth.logout()
      }}>{t('settings.account.confirmLogout')}</Button>
      <Button type="button" variant="ghost" className="rounded-full" onClick={() => setConfirm(false)}>{t('common.cancel')}</Button>
    </div>
  )
}

export function AgyAuthSection({ agyAuth }: { agyAuth: Auth }) {
  const { t } = useI18n()
  const { status, loading, error, actionPending } = agyAuth
  const attempt = status?.attempt
  const active = attempt && activePhases.has(attempt.phase)
  const failed = attempt?.phase === 'failed' || attempt?.phase === 'expired'
  const mode = status?.modes.includes('browser') ? 'browser' : 'code'
  const canStart = status?.canManage && status.modes.length > 0 && !active && !status.busy
    && (status.state === 'signed_out' || status.state === 'unknown')

  return (
    <section aria-labelledby="settings-agy">
      <h3 id="settings-agy" className="settings-group-label">{t('settings.account.agySection')}</h3>
      <div className="settings-group">
        <div className="settings-row flex-wrap">
          <span>{t('settings.account.agyAccount')}</span>
          <div className="flex flex-wrap items-center gap-2">
            <span className="settings-badge" role="status">
              {active ? t('settings.account.status.signingIn') : status ? t(accountLabelKeys[status.state]) : loading ? t('settings.account.status.checking') : t('settings.account.status.unknown')}
              {status?.state === 'signed_in' && !active && status.version && <span className="text-muted-foreground">{status.version}</span>}
            </span>
            {status?.state === 'signed_in' && !active && status.canManage && status.canLogout && <LogoutControl agyAuth={agyAuth} />}
          </div>
        </div>
        {active && <LoginProgress key={attempt.id} attempt={attempt} agyAuth={agyAuth} />}
        {failed && <p role="alert" className="settings-row text-destructive">
          {attempt.phase === 'expired' ? t('settings.account.expired') : t('settings.account.failed')}
        </p>}
        {canStart && (
          <div className="settings-row flex-wrap">
            <Button type="button" className="rounded-full" disabled={actionPending}
              onClick={() => void agyAuth.startLogin(mode)}>{failed ? t('settings.account.retryLogin') : t('settings.account.loginWithGoogle')}</Button>
            {mode === 'browser' && status.modes.includes('code') && (
              <Button type="button" variant="ghost" className="rounded-full" disabled={actionPending}
                onClick={() => void agyAuth.startLogin('code')}>{t('settings.account.useCodeInstead')}</Button>
            )}
          </div>
        )}
        {status?.state === 'unavailable' && (
          <div className="settings-row flex-wrap">
            <p className="text-muted-foreground">{t('settings.account.cliMissing')}</p>
            <Button type="button" variant="secondary" className="rounded-full" disabled={loading}
              onClick={() => void agyAuth.refresh()}>{t('settings.account.recheck')}</Button>
          </div>
        )}
        {status && !status.canManage && status.state !== 'unavailable' && (
          <p className="settings-row text-muted-foreground">{t('settings.account.managedByOwner')}</p>
        )}
        {status?.busy && !attempt && (
          <p className="settings-row text-muted-foreground">{t('settings.account.busyOtherDevice')}</p>
        )}
        {error && (
          <div className="settings-row flex-wrap">
            <p role="alert" className="text-destructive">{error}</p>
            <Button type="button" variant="secondary" className="rounded-full" disabled={loading || actionPending}
              onClick={() => void agyAuth.refresh()}>{t('settings.account.recheck')}</Button>
          </div>
        )}
      </div>
    </section>
  )
}
