import { useState } from 'react'
import type { FormEvent } from 'react'
import { Drawer } from '../framework/components/Drawer.tsx'
import type { Connection } from '../framework/storage.ts'
import type { ConnectionStatus } from '../framework/sync/ws-client.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

export const connectionLabels = {
  connected: '已连接',
  reconnecting: '重连中',
  unconfigured: '未配置',
} satisfies Record<ConnectionStatus, string>

export function ConnectionSettings({ connection, status, onSave, onClose }: {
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
    <Drawer title="连接设置" side="right" onClose={onClose}>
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
    </Drawer>
  )
}
