import { useState } from 'react'
import type { Connection } from '../framework/storage.ts'
import { useApps } from '../framework/sync/use-apps.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { ComposioAppsPanel } from './ComposioAppsPanel.tsx'
import { McpAppsPanel } from './McpAppsPanel.tsx'

export function AppsCenter({ connection, connected, revision }: { connection: Connection; connected: boolean; revision: number }) {
  const model = useApps(connection, connected, revision)
  const [tab, setTab] = useState<'mcp' | 'composio'>('mcp')
  const budget = model.data?.[tab].budget

  return (
    <div className="apps-panel">
      {!connected ? <p className="text-sm text-muted-foreground">连接网关后可管理应用。</p> : <>
        <div className="panel-segments" role="group" aria-label="应用类型">
          <Button type="button" variant={tab === 'mcp' ? 'secondary' : 'ghost'} aria-pressed={tab === 'mcp'}
            onClick={() => setTab('mcp')}>远程 MCP（HTTPS）</Button>
          <Button type="button" variant={tab === 'composio' ? 'secondary' : 'ghost'} aria-pressed={tab === 'composio'}
            onClick={() => setTab('composio')}>Composio 应用</Button>
        </div>
        {model.locked && <p className="apps-alert" role="alert">保险库已锁定（vault_locked）。恢复网关密钥后刷新页面。</p>}
        {model.error && <p className="apps-alert" role="alert">{model.error}</p>}
        {!model.data && model.busy && <p role="status" className="text-sm text-muted-foreground">正在读取应用…</p>}
        <div className="settings-group settings-row">
          {budget && !model.locked && <label className="grid flex-1 gap-1.5 text-xs text-muted-foreground">
            工具定义预算 {budget.bytes.toLocaleString()} / {budget.limit.toLocaleString()} 字节
            <meter className="apps-budget-meter" max={budget.limit} value={budget.bytes} />
          </label>}
          <Button type="button" variant="outline" size="sm" disabled={model.busy} onClick={() => void model.reload()}>刷新应用</Button>
        </div>
        {budget && !model.locked && <>
          {tab === 'mcp' ? <McpAppsPanel model={model} /> : <ComposioAppsPanel model={model} />}
        </>}
      </>}
    </div>
  )
}
