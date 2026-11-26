import { useState } from 'react'
import type { FormEvent } from 'react'
import { Drawer } from '../framework/components/Drawer.tsx'
import type { Connection, Theme } from '../framework/storage.ts'
import { conversationActions, useConversation } from '../framework/sync/use-conversation.ts'
import type { ConnectionStatus } from '../framework/sync/ws-client.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

export const connectionLabels = {
  connected: '已连接',
  reconnecting: '重连中',
  unconfigured: '未配置',
} satisfies Record<ConnectionStatus, string>

function ConnectionForm({ connection, status, onSave, onClose }: {
  connection: Connection
  status: ConnectionStatus
  onSave: (connection: Connection) => Promise<string | null>
  onClose: () => void
}) {
  const [serverUrl, setServerUrl] = useState(connection.serverUrl)
  const [bearerToken, setBearerToken] = useState(connection.bearerToken)
  const [error, setError] = useState<string | null>(null)

  const [saving, setSaving] = useState(false)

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
    <form onSubmit={save} className="flex flex-col gap-5 px-5 py-5">
      <p className="text-sm text-muted-foreground">{connectionLabels[status]}</p>
      <label className="flex flex-col gap-2 text-sm font-medium">
        网关地址
        <input
          value={serverUrl} onChange={(event) => setServerUrl(event.currentTarget.value)}
          inputMode="url" autoCapitalize="none" spellCheck={false} placeholder="留空使用当前站点"
          className="dot-field"
        />
      </label>
      <label className="flex flex-col gap-2 text-sm font-medium">
        Bearer Token
        <input
          type="password" value={bearerToken} onChange={(event) => setBearerToken(event.currentTarget.value)}
          autoComplete="off" spellCheck={false} className="dot-field"
        />
      </label>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <Button type="submit" disabled={saving} className="h-11 self-start rounded-full">保存并连接</Button>
    </form>
  )
}

const tabs = ['连接网关', '外观主题', '能力与关于'] as const
const themes = { light: '浅色', dark: '深色', system: '跟随系统' } satisfies Record<Theme, string>

export function ConnectionSettings({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<(typeof tabs)[number]>('连接网关')
  const { status, preferences, capabilities } = useConversation()

  return (
    <Drawer title="设置" side="center" onClose={onClose}>
      <div className="flex flex-wrap gap-1 px-5" role="group" aria-label="设置分类">
        {tabs.map((item) => (
          <Button key={item} type="button" variant="ghost" aria-pressed={tab === item} onClick={() => setTab(item)}>{item}</Button>
        ))}
      </div>
      {tab === '连接网关' && <ConnectionForm connection={preferences} status={status}
        onSave={conversationActions.configure} onClose={onClose} />}
      {tab === '外观主题' && (
        <div className="flex flex-wrap gap-2 p-5" role="group" aria-label="主题">
          {(['light', 'dark', 'system'] as const).map((theme) => (
            <Button key={theme} type="button" variant="outline" aria-pressed={preferences.theme === theme}
              onClick={() => conversationActions.setTheme(theme)}>{themes[theme]}</Button>
          ))}
        </div>
      )}
      {tab === '能力与关于' && (
        <div className="grid gap-3 p-5 text-sm">
          <h3 className="font-semibold">Hachimi 工作台</h3>
          {capabilities ? (
            <dl className="capability-list">
              <div><dt>同步协议</dt><dd>v2</dd></div>
              <div><dt>后台执行槽</dt><dd>{capabilities.physicalWorkerSlots}</dd></div>
              <div><dt>模型协调</dt><dd>{capabilities.routerModelCoordinationEnabled ? '已启用' : '未启用'}</dd></div>
              <div><dt>云电脑</dt><dd>{capabilities.desktopEnabled ? '已启用' : '未启用'}</dd></div>
              <div><dt>附件</dt><dd>{capabilities.attachmentsEnabled ? '已启用' : '未启用'}</dd></div>
            </dl>
          ) : <p className="text-muted-foreground">连接网关后显示可用能力。</p>}
        </div>
      )}
    </Drawer>
  )
}
