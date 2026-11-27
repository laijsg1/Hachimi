import { useState } from 'react'
import { copyText } from '../framework/components/clipboard.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import type { useConversation } from '../framework/sync/use-conversation.ts'
import { useDevices } from '../framework/sync/use-devices.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

type View = ReturnType<typeof useConversation>
type Devices = ReturnType<typeof useDevices>

const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

function LocalPairing({ localGateway, devices, address }: {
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
        <label className="settings-row">
          允许同 Wi‑Fi 下的 iPhone 连接
          <input type="checkbox" role="switch" className="grant-switch" checked={localGateway.allowLan}
            onChange={(event) => void conversationActions.setLocalAllowLan(event.currentTarget.checked)} />
        </label>
        <div className="settings-row flex-wrap">
          <div className="min-w-0 flex-1 basis-40 break-all text-muted-foreground">
            {address ? <><span>{localGateway.tailscaleOrigin ? 'Tailscale HTTPS' : '局域网地址'}</span><br />{address}</>
              : <p>开启同 Wi‑Fi 连接或配置 Tailscale HTTPS 服务后，可为移动设备生成配对码。</p>}
          </div>
          {!pairingCode && (
            <Button type="button" className="rounded-full" disabled={!address || creatingPairing} onClick={() => {
              setFeedback('')
              void devices.createLocalPairing()
            }}>生成配对码</Button>
          )}
        </div>
        {pairingCode && (
          <div className="settings-row flex-col items-stretch!">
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

export function PairingDevicesSection({ connection, localGateway, localMode }: {
  connection: View['connection']
  localGateway: View['localGateway']
  localMode: boolean
}) {
  const lanOrigin = localMode && localGateway.allowLan ? localGateway.lanOrigin : null
  const tailscaleOrigin = localMode ? localGateway.tailscaleOrigin : null
  const devices = useDevices(connection, true, { lanOrigin, tailscaleOrigin })

  return (
    <>
      {localMode && <LocalPairing localGateway={localGateway} devices={devices} address={tailscaleOrigin ?? lanOrigin} />}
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
                <Button type="button" variant="secondary" className="rounded-full" disabled={devices.revokingId !== null}
                  aria-label={'撤销 ' + device.name} onClick={() => void devices.revoke(device.id)}>撤销</Button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {devices.error && <p role="alert" className="text-sm text-destructive">{devices.error}</p>}
    </>
  )
}
