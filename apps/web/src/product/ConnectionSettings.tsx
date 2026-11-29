import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import type { RuntimeMode, Theme } from '../framework/storage.ts'
import { conversationActions, useConversation } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { ConnectionStatus } from './ConnectionStatus.tsx'
import { RemotePairing } from './RemotePairing.tsx'
import { PairingDevicesSection } from './PairingDevicesSection.tsx'
import { PixelArt } from './pixel-art/PixelArt.tsx'

const themes = { light: '浅色', dark: '深色', system: '跟随系统' } satisfies Record<Theme, string>
function AgySetup() {
  const { pending, progress, error } = useConversation().agyInstall

  return (
    <div className="settings-row flex-wrap">
      <Button type="button" className="rounded-full" disabled={pending} onClick={() => void conversationActions.installAgy()}>自动安装 agy</Button>
      {pending && <p role="status" className="text-muted-foreground">{progress}</p>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>
  )
}

const modes = { local: '本机模式', remote: '远程 VPS' } as const

export function RuntimeModeSection({ runtimeMode, onSwitch }: {
  runtimeMode: RuntimeMode
  onSwitch: (mode: RuntimeMode) => void
}) {
  const [pendingMode, setPendingMode] = useState<RuntimeMode | null>(null)
  return (
    <section aria-labelledby="settings-mode">
      <h3 id="settings-mode" className="settings-group-label">运行模式</h3>
      <div className="settings-mode-switch" role="group" aria-labelledby="settings-mode">
        {(['local', 'remote'] as const).map((mode) => (
          <button type="button" key={mode} aria-pressed={runtimeMode === mode}
            onClick={() => {
              if (runtimeMode === mode) setPendingMode(null)
              else setPendingMode(mode)
            }}>{modes[mode]}</button>
        ))}
      </div>
      {pendingMode && pendingMode !== runtimeMode && (
        <div className="settings-group mt-2">
          <div className="settings-row flex-wrap">
            <span className="text-sm text-muted-foreground">切换到{modes[pendingMode]}后将断开当前会话。</span>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="destructive" size="sm" className="rounded-full" onClick={() => {
                const target = pendingMode
                setPendingMode(null)
                onSwitch(target)
              }}>确认切换</Button>
              <Button type="button" variant="ghost" size="sm" className="rounded-full"
                onClick={() => setPendingMode(null)}>取消</Button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

export function ConnectionSettings() {
  const view = useConversation()
  const { status, preferences, capabilities, connection, isDesktop, runtimeMode, localGateway, agyInstall } = view
  const localMode = isDesktop && runtimeMode === 'local'

  return (
    <div className="space-y-5">
      {isDesktop && <RuntimeModeSection runtimeMode={runtimeMode} onSwitch={(mode) => void conversationActions.switchMode(mode)} />}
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
          {(agyInstall.pending || (localGateway.running && !localGateway.agyPath)) && <AgySetup />}
          {localGateway.error && <p role="alert" className="settings-row text-destructive">{localGateway.error}</p>}
        </section>
      ) : <RemotePairing view={view} />}
      {status === 'connected' &&
        <PairingDevicesSection connection={connection} localGateway={localGateway} localMode={localMode} remoteOwner={view.remoteProfile?.role === 'owner'} />}
      <section aria-labelledby="settings-appearance">
        <h3 id="settings-appearance" className="settings-group-label">外观</h3>
        <div className="settings-group">
          <label className="settings-row text-sm">
            主题
            <span className="theme-picker">
              <span className="theme-picker-value" aria-hidden="true">
                <span>{themes[preferences.theme]}</span>
                <ChevronDown size={14} strokeWidth={1.65} />
              </span>
              <select aria-label="主题" value={preferences.theme}
                onChange={(event) => conversationActions.setTheme(event.currentTarget.value as Theme)}>
                {(['system', 'light', 'dark'] as const).map((theme) => <option key={theme} value={theme}>{themes[theme]}</option>)}
              </select>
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
