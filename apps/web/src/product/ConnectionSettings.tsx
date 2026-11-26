import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import type { FormEvent } from 'react'
import type { Connection, Theme } from '../framework/storage.ts'
import { conversationActions, useConversation } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { PixelArt } from './pixel-art/PixelArt.tsx'

type ConnectionState = ReturnType<typeof useConversation>['status']

export const connectionLabels = {
  connected: '已连接',
  reconnecting: '重连中',
  unconfigured: '未配置',
} satisfies Record<ConnectionState, string>

function ConnectionForm({ connection, status, onSave, onClose }: {
  connection: Connection
  status: ConnectionState
  onSave: (connection: Connection) => Promise<string | null>
  onClose: () => void
}) {
  const [serverUrl, setServerUrl] = useState(connection.serverUrl)
  const [bearerToken, setBearerToken] = useState(connection.bearerToken)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [editing, setEditing] = useState(status !== 'connected')

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    setSaving(true)
    const failure = await onSave({ serverUrl, bearerToken })
    setSaving(false)
    setError(failure)
    if (!failure) onClose()
  }

  return (
    <form onSubmit={save} className="settings-group">
      <div className="settings-row gateway-summary">
        <span className="gateway-icon"><PixelArt name="launcher" /></span>
        <div className="gateway-detail">
          <span>{connection.serverUrl || '当前站点'}</span>
          <span className="settings-status">
            <span className="dot-connection size-1.5 rounded-full" data-status={status} aria-hidden="true" />
            {connectionLabels[status]}
          </span>
        </div>
        {!editing && <Button type="button" variant="secondary" onClick={() => setEditing(true)}>编辑连接</Button>}
      </div>
      {editing && <>
        <label className="settings-row text-sm">
          网关地址
          <input value={serverUrl} onChange={(event) => setServerUrl(event.currentTarget.value)}
            inputMode="url" autoCapitalize="none" spellCheck={false} placeholder="留空使用当前站点" className="dot-field" />
        </label>
        <label className="settings-row text-sm">
          Bearer Token
          <input type="password" value={bearerToken} onChange={(event) => setBearerToken(event.currentTarget.value)}
            autoComplete="off" spellCheck={false} className="dot-field" />
        </label>
        <div className="settings-row settings-form-actions flex-wrap">
          {error && <p role="alert" className="flex-1 text-sm text-destructive">{error}</p>}
          <Button type="submit" disabled={saving} className="rounded-full">保存并连接</Button>
        </div>
      </>}
    </form>
  )
}

const themes = { light: '浅色', dark: '深色', system: '跟随系统' } satisfies Record<Theme, string>

export function ConnectionSettings({ onClose }: { onClose: () => void }) {
  const { status, preferences, capabilities } = useConversation()

  return (
    <div className="space-y-5">
      <section aria-labelledby="settings-gateway">
        <h3 id="settings-gateway" className="settings-group-label">连接网关</h3>
        <ConnectionForm connection={preferences} status={status} onSave={conversationActions.configure} onClose={onClose} />
      </section>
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
