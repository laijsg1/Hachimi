import { useState } from 'react'
import { useI18n } from '../framework/i18n/index.ts'
import { pairingDeviceName } from '../framework/native/platform.ts'
import { hasNativePairingScanner, scanNativePairingCode } from '../framework/native/pairing-scanner.ts'
import { parsePairingInput } from '../framework/sync/pairing-api.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import type { useConversation } from '../framework/sync/use-conversation.ts'
import { usePairingOptions } from '../framework/sync/use-vps-provision.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { ConnectionStatus } from './ConnectionStatus.tsx'
import { PairingScanner } from '../framework/components/PairingScanner.tsx'
import { VpsProvisionForm } from './VpsProvisionForm.tsx'

type View = ReturnType<typeof useConversation>

function PairingCodeForm({ mobile, deviceName, setDeviceName, pair, pending }: {
  mobile: boolean
  deviceName: string
  setDeviceName: (name: string) => void
  pair: (bundle: string) => Promise<string | null>
  pending: boolean
}) {
  const { t } = useI18n()
  const [bundle, setBundle] = useState('')
  const [scanning, setScanning] = useState(false)
  const [scanFailed, setScanFailed] = useState(false)
  let host = ''
  try { if (bundle.trim()) host = parsePairingInput(bundle).host } catch { host = '' }

  async function redeem(value: string) {
    setScanning(false)
    setScanFailed(false)
    setBundle(value)
    await pair(value)
  }

  async function scan() {
    setScanFailed(false)
    setScanning(true)
    if (!hasNativePairingScanner()) return
    try {
      const value = await scanNativePairingCode()
      if (value) await redeem(value)
    } catch {
      setScanFailed(true)
    } finally {
      setScanning(false)
    }
  }

  return (
    <form className="settings-group" onSubmit={(event) => { event.preventDefault(); void redeem(bundle) }}>
      {mobile && (
        <>
          <div className="settings-row">
            <Button type="button" variant="secondary" className="rounded-full" disabled={pending || scanning}
              onClick={() => void scan()}>{t('pairing.scanQr')}</Button>
          </div>
          {scanning && !hasNativePairingScanner() && <PairingScanner onCode={(value) => void redeem(value)} onClose={() => setScanning(false)} />}
          {scanFailed && <p role="alert" className="settings-row text-destructive">{t('pairing.scanFailed')}</p>}
        </>
      )}
      <div className="settings-row flex-col items-stretch!">
        {mobile && <h4 className="font-medium">{t('pairing.enterCode')}</h4>}
        <p className="text-muted-foreground">{t('pairing.description')}</p>
        <label className="grid min-w-0 gap-2">
          {t('pairing.codeLabel')}
          <input className="dot-field w-full" value={bundle} maxLength={2048} required spellCheck={false}
            autoComplete="off" autoCapitalize="none" placeholder={t('pairing.codePlaceholder')}
            onChange={(event) => setBundle(event.currentTarget.value)} />
        </label>
        {host && <p role="status" className="break-all text-muted-foreground">{t('pairing.targetHost', { host })}</p>}
        <label className="grid min-w-0 gap-2">
          {t('pairing.deviceNameLabel')}
          <input className="dot-field w-full" value={deviceName} onChange={(event) => setDeviceName(event.currentTarget.value)} />
        </label>
      </div>
      <div className="settings-row flex-wrap">
        <p className="min-w-0 flex-1 basis-52 text-xs text-muted-foreground">
          {t('pairing.vpsCommandPrefix')} <code>sudo <span className="inline-block max-w-full wrap-break-word">/opt/hachimi/deploy/pair-vps.sh</span></code>{' '}{t('pairing.vpsCommandSuffix')}
        </p>
        <Button type="submit" className="rounded-full" disabled={pending || !bundle.trim()}>{t('pairing.confirmPair')}</Button>
      </div>
    </form>
  )
}

export function PairedRemoteCard({ label, serverUrl, status, pending, onUnpair }: {
  label: string
  serverUrl: string
  status: View['status']
  pending: boolean
  onUnpair: () => void
}) {
  const { t } = useI18n()
  const [confirmUnpair, setConfirmUnpair] = useState(false)
  return (
    <div className="settings-group">
      <div className="settings-row">
        <div className="grid min-w-0 gap-1">
          <span className="break-all">{label}</span>
          <span className="break-all text-xs text-muted-foreground">{serverUrl}</span>
          <ConnectionStatus status={status} />
        </div>
        {confirmUnpair ? (
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="destructive" className="rounded-full" disabled={pending}
              onClick={() => {
                setConfirmUnpair(false)
                onUnpair()
              }}>{t('pairing.confirmUnpair')}</Button>
            <Button type="button" variant="ghost" className="rounded-full" disabled={pending}
              onClick={() => setConfirmUnpair(false)}>{t('common.cancel')}</Button>
          </div>
        ) : (
          <Button type="button" variant="secondary" className="rounded-full" disabled={pending}
            onClick={() => setConfirmUnpair(true)}>{t('pairing.unpair')}</Button>
        )}
      </div>
      <p className="settings-row text-muted-foreground">{t('pairing.pairedHint')}</p>
    </div>
  )
}

export function RemotePairing({ view }: { view: View }) {
  const { t } = useI18n()
  const { authRevoked, remoteProfile, status, isDesktop } = view
  const { mobile, provisionAvailable } = usePairingOptions(isDesktop, !remoteProfile || authRevoked)
  const [tab, setTab] = useState<'provision' | 'code' | null>(null)
  const [deviceName, setDeviceName] = useState(() => pairingDeviceName(isDesktop))
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mode = provisionAvailable && !mobile ? tab ?? 'provision' : 'code'

  async function changePairing(operation: () => Promise<string | null>) {
    if (pending) return null
    setPending(true)
    setError(null)
    try {
      const failure = await operation()
      setError(failure)
      return failure
    } finally {
      setPending(false)
    }
  }

  function pair(bundle: string) {
    return conversationActions.pairRemote(bundle, deviceName.trim() || pairingDeviceName(isDesktop))
  }

  return (
    <section aria-labelledby="settings-remote-pairing">
      <h3 id="settings-remote-pairing" className="settings-group-label">{t('pairing.title')}</h3>
      {remoteProfile && !authRevoked ? (
        <PairedRemoteCard label={remoteProfile.label} serverUrl={remoteProfile.serverUrl} status={status} pending={pending}
          onUnpair={() => void changePairing(conversationActions.unpairRemote)} />
      ) : (
        <>
          {authRevoked && <p role="alert" className="settings-row text-destructive">{t('errors.authRevoked')}</p>}
          {provisionAvailable && !mobile && (
            <div className="settings-mode-switch mb-2" role="group" aria-label={t('pairing.methodAria')}>
              <button type="button" aria-pressed={mode === 'provision'} onClick={() => { setTab('provision'); setError(null) }}>{t('pairing.tab.provision')}</button>
              <button type="button" aria-pressed={mode === 'code'} onClick={() => { setTab('code'); setError(null) }}>{t('pairing.tab.code')}</button>
            </div>
          )}
          {mode === 'provision' ? <VpsProvisionForm deviceName={deviceName} setDeviceName={setDeviceName} pair={pair} />
            : <PairingCodeForm mobile={mobile} deviceName={deviceName} setDeviceName={setDeviceName}
              pending={pending} pair={(bundle) => changePairing(() => pair(bundle))} />}
        </>
      )}
      {error && <p role="alert" className="mt-2 px-3 text-sm text-destructive">{error}</p>}
    </section>
  )
}
