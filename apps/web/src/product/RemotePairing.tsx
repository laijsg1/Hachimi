import { useState } from 'react'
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
  const [bundle, setBundle] = useState('')
  const [scanning, setScanning] = useState(false)
  const [scanError, setScanError] = useState('')
  let host = ''
  try { if (bundle.trim()) host = parsePairingInput(bundle).host } catch { host = '' }

  async function redeem(value: string) {
    setScanning(false)
    setScanError('')
    setBundle(value)
    await pair(value)
  }

  async function scan() {
    setScanError('')
    setScanning(true)
    if (!hasNativePairingScanner()) return
    try {
      const value = await scanNativePairingCode()
      if (value) await redeem(value)
    } catch {
      setScanError('无法扫描 Hachimi 二维码，可以输入配对码')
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
              onClick={() => void scan()}>扫描 Mac 二维码</Button>
          </div>
          {scanning && !hasNativePairingScanner() && <PairingScanner onCode={(value) => void redeem(value)} onClose={() => setScanning(false)} />}
          {scanError && <p role="alert" className="settings-row text-destructive">{scanError}</p>}
        </>
      )}
      <div className="settings-row flex-col items-stretch!">
        {mobile && <h4 className="font-medium">输入配对码</h4>}
        <p className="text-muted-foreground">一次配对，长期使用。配对码仅可兑换一次，用于绑定此设备。</p>
        <label className="grid min-w-0 gap-2">
          配对码
          <input className="dot-field w-full" value={bundle} maxLength={2048} required spellCheck={false}
            autoComplete="off" autoCapitalize="none" placeholder="粘贴 hachimi-pair-v1:... 配对码"
            onChange={(event) => setBundle(event.currentTarget.value)} />
        </label>
        {host && <p role="status" className="break-all text-muted-foreground">目标主机：{host}</p>}
        <label className="grid min-w-0 gap-2">
          设备名称
          <input className="dot-field w-full" value={deviceName} onChange={(event) => setDeviceName(event.currentTarget.value)} />
        </label>
      </div>
      <div className="settings-row flex-wrap">
        <p className="min-w-0 flex-1 basis-52 text-xs text-muted-foreground">
          在 VPS 执行 <code>sudo <span className="inline-block max-w-full wrap-break-word">/opt/hachimi/deploy/pair-vps.sh</span></code>{' '}或在 Mac 客户端生成配对码。
        </p>
        <Button type="submit" className="rounded-full" disabled={pending || !bundle.trim()}>确认配对</Button>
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
              }}>确认取消配对</Button>
            <Button type="button" variant="ghost" className="rounded-full" disabled={pending}
              onClick={() => setConfirmUnpair(false)}>取消</Button>
          </div>
        ) : (
          <Button type="button" variant="secondary" className="rounded-full" disabled={pending}
            onClick={() => setConfirmUnpair(true)}>取消配对</Button>
        )}
      </div>
      <p className="settings-row text-muted-foreground">此设备已长期配对，直到你取消配对或设备授权被撤销。</p>
    </div>
  )
}

export function RemotePairing({ view }: { view: View }) {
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
      <h3 id="settings-remote-pairing" className="settings-group-label">远程配对</h3>
      {remoteProfile && !authRevoked ? (
        <PairedRemoteCard label={remoteProfile.label} serverUrl={remoteProfile.serverUrl} status={status} pending={pending}
          onUnpair={() => void changePairing(conversationActions.unpairRemote)} />
      ) : (
        <>
          {authRevoked && <p role="alert" className="settings-row text-destructive">设备授权已失效，请重新配对</p>}
          {provisionAvailable && !mobile && (
            <div className="settings-mode-switch mb-2" role="group" aria-label="VPS 连接方式">
              <button type="button" aria-pressed={mode === 'provision'} onClick={() => { setTab('provision'); setError(null) }}>一键配置 VPS</button>
              <button type="button" aria-pressed={mode === 'code'} onClick={() => { setTab('code'); setError(null) }}>使用配对码</button>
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
