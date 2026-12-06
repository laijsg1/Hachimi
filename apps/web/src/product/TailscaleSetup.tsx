import { useState } from 'react'
import { useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import type { TailscaleStatus } from '../framework/native/desktop-runtime.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

export function TailscaleSetup({ status }: { status: TailscaleStatus | null }) {
  const { t } = useI18n()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<{ key: MessageKey } | { raw: string } | null>(null)

  async function setup() {
    setPending(true)
    setError(null)
    try { await conversationActions.setupTailscale() }
    catch (failure) { setError(typeof failure === 'string' ? { raw: failure } : { key: 'pairing.tailscale.enableFailed' }) }
    finally { setPending(false) }
  }

  const errorText = error ? ('key' in error ? t(error.key) : error.raw) : ''

  return (
    <div className="settings-row flex-wrap">
      <div className="grid min-w-0 flex-1 basis-40 gap-1">
        <span>{t('pairing.tailscale.title')}</span>
        <p role={error || status?.status === 'error' ? 'alert' : 'status'} className="break-all text-xs text-muted-foreground">
          {pending ? t('pairing.tailscale.configuring') : errorText || (status?.httpsOrigin ?? status?.message ?? t('pairing.tailscale.hint'))}
        </p>
      </div>
      {status?.status !== 'ready' && (
        status?.authUrl && !pending
          ? <Button type="button" variant="secondary" className="rounded-full"
            onClick={() => {
              if (status.authUrl) void conversationActions.openExternalUrl(status.authUrl).catch(() => setError({ key: 'pairing.tailscale.openAuthFailed' }))
            }}>{t('pairing.tailscale.openAuth')}</Button>
          : <Button type="button" variant="secondary" className="rounded-full" disabled={pending}
            onClick={() => void setup()}>{t('pairing.tailscale.enable')}</Button>
      )}
    </div>
  )
}
