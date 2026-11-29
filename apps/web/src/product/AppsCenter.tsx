import { useState } from 'react'
import type { ScopedConnection } from '../framework/storage.ts'
import { useApps } from '../framework/sync/use-apps.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { McpServersPanel } from './McpServersPanel.tsx'
import { ComposioAppsPanel } from './ComposioAppsPanel.tsx'

export function AppsCenter({ connection, connected, revision }: { connection: ScopedConnection; connected: boolean; revision: number }) {
  const model = useApps(connection, connected, revision)
  const [toolQuery, setToolQuery] = useState('')
  const budget = model.data?.budget

  return (
    <div className="apps-panel">
      <p className="settings-group p-4 text-sm">如需接入自定义 MCP 服务器，直接在对话框把地址或配置发给 Hachimi 即可。</p>
      {!connected && <p className="text-sm text-muted-foreground">连接网关后可管理应用。</p>}
      {connected && model.locked && <p className="apps-alert" role="alert">保险库已锁定（vault_locked）。恢复网关密钥后刷新页面。</p>}
      {connected && model.error && <p className="apps-alert" role="alert">{model.error}</p>}
      {connected && !model.data && model.busy && <p role="status" className="text-sm text-muted-foreground">正在读取应用…</p>}
      {connected && !model.locked && <label className="grid gap-1 text-sm">搜索工具
        <input className="dot-field" type="search" value={toolQuery}
          onChange={(event) => setToolQuery(event.currentTarget.value)} />
      </label>}
      {connected && !model.locked && <McpServersPanel connection={connection} revision={revision} query={toolQuery} />}
      <ComposioAppsPanel model={model} toolQuery={toolQuery} available={connected && !model.locked && Boolean(model.data)} />
      {connected && <div className="settings-group settings-row">
        {budget && !model.locked && <label className="grid flex-1 gap-1.5 text-xs text-muted-foreground">
          工具定义预算 {budget.bytes.toLocaleString()} / {budget.limit.toLocaleString()} 字节
          <meter className="apps-budget-meter" max={budget.limit} value={budget.bytes} />
        </label>}
        <Button type="button" variant="outline" size="sm" disabled={model.busy} onClick={() => void model.reload()}>刷新应用</Button>
      </div>}
    </div>
  )
}
