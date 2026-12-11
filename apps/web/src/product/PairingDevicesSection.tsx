import { useState } from 'react'
import { QrCode } from '../framework/components/QrCode.tsx'
import { copyText } from '../framework/components/clipboard.ts'
import { useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import type { useConversation } from '../framework/sync/use-conversation.ts'
import { useDevices } from '../framework/sync/use-devices.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { TailscaleSetup } from './TailscaleSetup.tsx'

type View = ReturnType<typeof useConversation>
type Devices = ReturnType<typeof useDevices>

function MobilePairing({ localGateway, localMode, devices, address }: {
  localMode: boolean
  localGateway: View['localGateway']
  devices: Devices
  address: string | null
}) {
  const { t, formatDateTime } = useI18n()
  const [feedbackKey, setFeedbackKey] = useState<MessageKey | null>(null)
  const { pairingCode, creatingPairing } = devices

  return (
    <section aria-labelledby="settings-local-pairing">
      <h3 id="settings-local-pairing" className="settings-group-label">{t('pairing.devices.mobileSection')}</h3>
      <div className="settings-group">
        {localMode && <label className="settings-row">
          {t('pairing.devices.allowLan')}
          <input type="checkbox" role="switch" className="grant-switch" checked={localGateway.allowLan}
            onChange={(event) => void conversationActions.setLocalAllowLan(event.currentTarget.checked)} />
        </label>}
        {localMode && <TailscaleSetup status={localGateway.tailscale} />}
        <div className="settings-row flex-wrap">
          <div className="min-w-0 flex-1 basis-40 break-all text-muted-foreground">
            {address ? <><span>{localGateway.tailscaleOrigin ? 'Tailscale HTTPS' : localMode ? t('pairing.devices.lanAddress') : t('pairing.devices.gatewayAddress')}</span><br />{address}</>
              : <p>{t('pairing.devices.enableHint')}</p>}
          </div>
          {!pairingCode && (
            <Button type="button" className="rounded-full" disabled={!address || creatingPairing} onClick={() => {
              setFeedbackKey(null)
              void devices.createPairing()
            }}>{t('pairing.devices.generateCode')}</Button>
          )}
        </div>
        {pairingCode && (
          <div className="settings-row flex-col items-stretch!">
            <figure className="grid gap-2">
              <QrCode value={pairingCode.pairing} label={t('pairing.devices.qrLabel')} />
              <figcaption className="text-center text-muted-foreground">{t('pairing.devices.qrCaption')}</figcaption>
            </figure>
            <label className="grid min-w-0 gap-2">
              {t('pairing.devices.mobileCodeLabel')}
              <input className="dot-field pairing-code" value={pairingCode.pairing} readOnly spellCheck={false}
                onFocus={(event) => event.currentTarget.select()} />
            </label>
            <p className="text-muted-foreground">{t('pairing.devices.expiresAt')} <time dateTime={new Date(pairingCode.expiresAtMs).toISOString()}>
              {formatDateTime(pairingCode.expiresAtMs, { preset: 'medium-short' })}
            </time></p>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="secondary" className="rounded-full" onClick={() => {
                void copyText(pairingCode.pairing).then(() => setFeedbackKey('pairing.devices.codeCopied'), () => setFeedbackKey('pairing.devices.copyCodeFailed'))
              }}>{t('pairing.devices.copyCode')}</Button>
              <Button type="button" variant="ghost" className="rounded-full" onClick={() => {
                devices.clearPairingCode()
                void devices.refresh()
              }}>{t('pairing.devices.closeCode')}</Button>
              {feedbackKey && <span role="status" className="text-muted-foreground">{t(feedbackKey)}</span>}
            </div>
          </div>
        )}
      </div>
    </section>
  )
}

export function PairingDevicesSection({ connection, localGateway, localMode, remoteOwner }: {
  remoteOwner: boolean
  connection: View['connection']
  localGateway: View['localGateway']
  localMode: boolean
}) {
  const { t, formatDateTime } = useI18n()
  const lanOrigin = localMode && localGateway.allowLan ? localGateway.lanOrigin : null
  const tailscaleOrigin = localMode ? localGateway.tailscaleOrigin : null
  const remoteOrigin = !localMode && remoteOwner ? connection.serverUrl : null
  const [confirm, setConfirm] = useState<string>()
  const devices = useDevices(connection, true, { lanOrigin, tailscaleOrigin, remoteOrigin })

  return (
    <>
      {(localMode || remoteOwner) && <MobilePairing localMode={localMode} localGateway={localGateway} devices={devices}
        address={tailscaleOrigin ?? lanOrigin ?? remoteOrigin} />}
      {devices.devices.length > 0 && (
        <section aria-labelledby="settings-devices">
          <h3 id="settings-devices" className="settings-group-label">{t('pairing.devices.pairedListTitle')}</h3>
          <ul className="settings-group">
            {devices.devices.map((device) => {
              const trimmedName = device.name.trim()
              const displayName = device.current && (trimmedName === '当前设备' || trimmedName === 'This Device')
                ? t('pairing.deviceName.currentDevice')
                : trimmedName === 'Mac 桌面端' || trimmedName === 'Mac Desktop'
                  ? t('pairing.deviceName.macDesktop')
                  : device.name
              return (
              <li key={device.id} className="settings-row">
                <div className="grid min-w-0 gap-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="min-w-0 break-all">{displayName}</span>
                    {device.current && displayName.trim() !== t('pairing.devices.currentBadge') && (
                      <span className="settings-badge">{t('pairing.devices.currentBadge')}</span>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {device.role === 'owner' ? t('pairing.devices.roleOwner') : t('pairing.devices.roleDevice')} · {t('pairing.devices.lastSeen')} <time dateTime={new Date(device.lastSeenAtMs).toISOString()}>
                      {formatDateTime(device.lastSeenAtMs, { preset: 'medium-short' })}
                    </time>
                  </p>
                </div>
                {confirm === device.id ? <div className="flex flex-wrap justify-end gap-1">
                  <p className="w-full text-xs text-muted-foreground">{t('pairing.devices.revokeHint')}</p>
                  <Button type="button" variant="ghost" size="sm" disabled={devices.revokingId !== null}
                    onClick={() => setConfirm(undefined)}>{t('common.cancel')}</Button>
                  <Button type="button" variant="destructive" size="sm" disabled={devices.revokingId !== null}
                    onClick={async () => { if (await devices.revoke(device.id)) setConfirm(undefined) }}>{t('pairing.devices.confirmRevoke')}</Button>
                </div> : <Button type="button" variant="secondary" className="rounded-full" disabled={devices.revokingId !== null}
                  aria-label={t('pairing.devices.revokeAria', { name: displayName })} onClick={() => setConfirm(device.id)}>{t('pairing.devices.revoke')}</Button>}
              </li>
              )
            })}
          </ul>
        </section>
      )}
      {devices.error && <p role="alert" className="text-sm text-destructive">{devices.error}</p>}
    </>
  )
}
