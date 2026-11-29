import { useState } from 'react'
import { QrCode } from '../framework/components/QrCode.tsx'
import { copyText } from '../framework/components/clipboard.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import type { useConversation } from '../framework/sync/use-conversation.ts'
import { useDevices } from '../framework/sync/use-devices.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { TailscaleSetup } from './TailscaleSetup.tsx'

type View = ReturnType<typeof useConversation>
type Devices = ReturnType<typeof useDevices>

const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

function MobilePairing({ localGateway, localMode, devices, address }: {
  localMode: boolean
  localGateway: View['localGateway']
  devices: Devices
  address: string | null
}) {
  const [feedback, setFeedback] = useState('')
  const { pairingCode, creatingPairing } = devices

  return (
    <section aria-labelledby="settings-local-pairing">
      <h3 id="settings-local-pairing" className="settings-group-label">配对 iPhone / 移动设备</h3>
      <div className="settings-group">
        {localMode && <label className="settings-row">
          允许同 Wi‑Fi 下的 iPhone 连接
          <input type="checkbox" role="switch" className="grant-switch" checked={localGateway.allowLan}
            onChange={(event) => void conversationActions.setLocalAllowLan(event.currentTarget.checked)} />
        </label>}
        {localMode && <TailscaleSetup status={localGateway.tailscale} />}
        <div className="settings-row flex-wrap">
          <div className="min-w-0 flex-1 basis-40 break-all text-muted-foreground">
            {address ? <><span>{localGateway.tailscaleOrigin ? 'Tailscale HTTPS' : localMode ? '局域网地址' : 'VPS 地址'}</span><br />{address}</>
              : <p>启用同 Wi‑Fi 或 Tailscale 连接后，即可为移动设备配对。</p>}
          </div>
          {!pairingCode && (
            <Button type="button" className="rounded-full" disabled={!address || creatingPairing} onClick={() => {
              setFeedback('')
              void devices.createPairing()
            }}>生成配对码</Button>
          )}
        </div>
        {pairingCode && (
          <div className="settings-row flex-col items-stretch!">
            <figure className="grid gap-2">
              <QrCode value={pairingCode.pairing} label="移动设备配对二维码" />
              <figcaption className="text-center text-muted-foreground">用 iPhone Hachimi 扫描此二维码即可直接连接，无需手动输入</figcaption>
            </figure>
            <label className="grid min-w-0 gap-2">
              移动设备配对码
              <input className="dot-field pairing-code" value={pairingCode.pairing} readOnly spellCheck={false}
                onFocus={(event) => event.currentTarget.select()} />
            </label>
            <p className="text-muted-foreground">有效期至 <time dateTime={new Date(pairingCode.expiresAtMs).toISOString()}>
              {dateTime.format(pairingCode.expiresAtMs)}
            </time></p>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="secondary" className="rounded-full" onClick={() => {
                void copyText(pairingCode.pairing).then(() => setFeedback('已复制配对码'), () => setFeedback('无法复制配对码'))
              }}>复制配对码</Button>
              <Button type="button" variant="ghost" className="rounded-full" onClick={() => {
                devices.clearPairingCode()
                void devices.refresh()
              }}>关闭配对码</Button>
              {feedback && <span role="status" className="text-muted-foreground">{feedback}</span>}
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
          <h3 id="settings-devices" className="settings-group-label">已配对设备</h3>
          <ul className="settings-group">
            {devices.devices.map((device) => (
              <li key={device.id} className="settings-row">
                <div className="grid min-w-0 gap-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="min-w-0 break-all">{device.name}</span>
                    {device.current && <span className="settings-badge">当前设备</span>}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {device.role === 'owner' ? '主设备' : '普通设备'} · 最后在线 <time dateTime={new Date(device.lastSeenAtMs).toISOString()}>
                      {dateTime.format(device.lastSeenAtMs)}
                    </time>
                  </p>
                </div>
                {confirm === device.id ? <div className="flex flex-wrap justify-end gap-1">
                  <p className="w-full text-xs text-muted-foreground">撤销后，此设备需要重新配对。</p>
                  <Button type="button" variant="ghost" size="sm" disabled={devices.revokingId !== null}
                    onClick={() => setConfirm(undefined)}>取消</Button>
                  <Button type="button" variant="destructive" size="sm" disabled={devices.revokingId !== null}
                    onClick={async () => { if (await devices.revoke(device.id)) setConfirm(undefined) }}>确认撤销</Button>
                </div> : <Button type="button" variant="secondary" className="rounded-full" disabled={devices.revokingId !== null}
                  aria-label={'撤销 ' + device.name} onClick={() => setConfirm(device.id)}>撤销</Button>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {devices.error && <p role="alert" className="text-sm text-destructive">{devices.error}</p>}
    </>
  )
}
