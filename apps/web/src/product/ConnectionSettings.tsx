import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import type { Theme } from '../framework/storage.ts'
import { pairingDeviceName } from '../framework/native/platform.ts'
import { parsePairingInput } from '../framework/sync/pairing-api.ts'
import type { useAgyAuth } from '../framework/sync/use-agy-auth.ts'
import { conversationActions, useConversation } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { AgyAuthSection } from './AgyAuthSection.tsx'
import { AgyUsageSection } from './AgyUsageSection.tsx'
import { PairingDevicesSection } from './PairingDevicesSection.tsx'
import { PixelArt } from './pixel-art/PixelArt.tsx'

type View = ReturnType<typeof useConversation>
type ConnectionState = View['status']

export const connectionLabels = {
  connected: '已连接',
  reconnecting: '重连中',
  unconfigured: '未配置',
} satisfies Record<ConnectionState, string>

function ConnectionStatus({ status }: { status: ConnectionState }) {
  return (
    <span className="settings-status">
      <span className="dot-connection size-1.5 shrink-0 rounded-full" data-status={status} aria-hidden="true" />
      {connectionLabels[status]}
    </span>
  )
}

function RemotePairing({ view }: { view: View }) {
  const { authRevoked, remoteProfile, status, isDesktop } = view
  const [bundle, setBundle] = useState('')
  const [deviceName, setDeviceName] = useState(() => pairingDeviceName(isDesktop))
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  let host = ''
  try { if (bundle.trim()) host = parsePairingInput(bundle).host } catch { host = '' }

  async function changePairing(operation: () => Promise<string | null>) {
    if (pending) return
    setPending(true)
    setError(null)
    try {
      const failure = await operation()
      setError(failure)
      if (!failure) setBundle('')
    } finally {
      setPending(false)
    }
  }

  return (
    <section aria-labelledby="settings-remote-pairing">
      <h3 id="settings-remote-pairing" className="settings-group-label">远程配对</h3>
      {remoteProfile && !authRevoked ? (
        <div className="settings-group">
          <div className="settings-row">
            <div className="grid min-w-0 gap-1">
              <span className="break-all">{remoteProfile.label}</span>
              <span className="break-all text-xs text-muted-foreground">{remoteProfile.serverUrl}</span>
              <ConnectionStatus status={status} />
            </div>
            <Button type="button" variant="secondary" className="rounded-full" disabled={pending}
              onClick={() => void changePairing(conversationActions.unpairRemote)}>取消配对</Button>
          </div>
          <p className="settings-row text-muted-foreground">此设备已长期配对，直到你取消配对或设备授权被撤销。</p>
        </div>
      ) : (
        <form className="settings-group" onSubmit={(event) => {
          event.preventDefault()
          void changePairing(() => conversationActions.pairRemote(bundle, deviceName.trim() || pairingDeviceName(isDesktop)))
        }}>
          {authRevoked && <p role="alert" className="settings-row text-destructive">设备授权已失效，请重新配对</p>}
          <div className="settings-row flex-col items-stretch!">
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
              在 VPS 执行 <code>sudo <span className="inline-block max-w-full wrap-break-word">/opt/hachimi/deploy/pair-vps.sh</span></code>{' '}或在 Mac 本机模式生成配对码。
            </p>
            <Button type="submit" className="rounded-full" disabled={pending || !bundle.trim()}>确认配对</Button>
          </div>
        </form>
      )}
      {error && <p role="alert" className="mt-2 px-3 text-sm text-destructive">{error}</p>}
    </section>
  )
}

const themes = { light: '浅色', dark: '深色', system: '跟随系统' } satisfies Record<Theme, string>
const modes = { local: '本机模式', remote: '远程 VPS' } as const

export function ConnectionSettings({ agyAuth }: { agyAuth: ReturnType<typeof useAgyAuth> }) {
  const view = useConversation()
  const { status, preferences, capabilities, connection, isDesktop, runtimeMode, localGateway } = view
  const localMode = isDesktop && runtimeMode === 'local'

  return (
    <div className="space-y-5">
      {isDesktop && (
        <section aria-labelledby="settings-mode">
          <h3 id="settings-mode" className="settings-group-label">运行模式</h3>
          <div className="settings-mode-switch" role="group" aria-labelledby="settings-mode">
            {(['local', 'remote'] as const).map((mode) => (
              <button type="button" key={mode} aria-pressed={runtimeMode === mode}
                onClick={() => { if (runtimeMode !== mode) void conversationActions.switchMode(mode) }}>{modes[mode]}</button>
            ))}
          </div>
        </section>
      )}
      {localMode ? (
        <section className="settings-group" aria-label="本机网关">
          <div className="settings-row">
            <span className="gateway-icon"><PixelArt name="launcher" /></span>
            <div className="grid min-w-0 flex-1 gap-1">
              <span>本机 Mac</span>
              <ConnectionStatus status={status} />
              <span className="break-all text-xs text-muted-foreground">{localGateway.agyPath ?? '未检测到 agy'}</span>
            </div>
            {localGateway.error && <Button type="button" variant="secondary" className="rounded-full"
              onClick={() => void conversationActions.switchMode('local')}>重新启动</Button>}
          </div>
          {localGateway.error && <p role="alert" className="settings-row text-destructive">{localGateway.error}</p>}
        </section>
      ) : <RemotePairing view={view} />}
      {status === 'connected' && (
        <>
          <AgyAuthSection agyAuth={agyAuth} />
          {agyAuth.status?.state === 'signed_in' && <AgyUsageSection connection={connection} />}
          <PairingDevicesSection connection={connection} localGateway={localGateway} localMode={localMode} />
        </>
      )}
      <section aria-labelledby="settings-appearance">
        <h3 id="settings-appearance" className="settings-group-label">外观</h3>
        <div className="settings-group">
          <label className="settings-row text-sm">
            主题
            <span className="theme-picker">
              <select aria-label="主题" value={preferences.theme}
                onChange={(event) => conversationActions.setTheme(event.currentTarget.value as Theme)}>
                {(['system', 'light', 'dark'] as const).map((theme) => <option key={theme} value={theme}>{themes[theme]}</option>)}
              </select>
              <ChevronDown size={13} strokeWidth={1.65} aria-hidden="true" />
            </span>
          </label>
        </div>
      </section>
      <section aria-labelledby="settings-capabilities">
        <h3 id="settings-capabilities" className="settings-group-label">工作台能力</h3>
        {capabilities ? (
          <dl className="settings-group text-sm">
            <div className="settings-row"><dt>同步协议</dt><dd>v2</dd></div>
            <div className="settings-row"><dt>后台执行槽</dt><dd>{capabilities.physicalWorkerSlots}</dd></div>
            <div className="settings-row"><dt>模型协调</dt><dd>{capabilities.routerModelCoordinationEnabled ? '已启用' : '未启用'}</dd></div>
            <div className="settings-row"><dt>云电脑</dt><dd>{capabilities.desktopEnabled ? '已启用' : '未启用'}</dd></div>
            <div className="settings-row"><dt>附件</dt><dd>{capabilities.attachmentsEnabled ? '已启用' : '未启用'}</dd></div>
          </dl>
        ) : <p className="settings-group p-4 text-sm text-muted-foreground">连接网关后显示可用能力。</p>}
      </section>
    </div>
  )
}
