import { useState } from 'react'
import type { ScopedConnection } from '../framework/storage.ts'
import { useApps } from '../framework/sync/use-apps.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { McpServersPanel } from './McpServersPanel.tsx'
import { ComposioAppsPanel } from './ComposioAppsPanel.tsx'

export function AppsCenter({ connection, connected, revision }: { connection: ScopedConnection; connected: boolean; revision: number }) {
  const model = useApps(connection, connected, revision)
  const [tab, setTab] = useState<'apps' | 'mcp'>('apps')
  const [toolQuery, setToolQuery] = useState('')
  const budget = model.data?.budget

  return (
    <div className="apps-panel">
      <div className="panel-segments" role="group" aria-label="应用类型">
        <Button type="button" size="sm" variant={tab === 'apps' ? 'secondary' : 'ghost'} aria-pressed={tab === 'apps'}
          onClick={() => setTab('apps')}>连接应用</Button>
        <Button type="button" size="sm" variant={tab === 'mcp' ? 'secondary' : 'ghost'} aria-pressed={tab === 'mcp'}
          onClick={() => setTab('mcp')}>自定义 MCP</Button>
      </div>
      {!connected && <p className="text-sm text-muted-foreground">连接网关后可管理应用。</p>}
      {connected && model.locked && <p className="apps-alert" role="alert">保险库已锁定（vault_locked）。恢复网关密钥后刷新页面。</p>}
      {connected && model.error && <p className="apps-alert" role="alert">{model.error}</p>}
      {connected && !model.data && model.busy && <p role="status" className="text-sm text-muted-foreground">正在读取应用…</p>}
      {connected && !model.locked && (tab === 'apps' ? (
        model.data && <ComposioAppsPanel model={model} />
      ) : <>
        <p className="settings-group p-4 text-sm">如需接入自定义 MCP 服务器，直接在对话框把地址或配置发给 Hachimi 即可。</p>
        <label className="grid gap-1 text-sm">搜索工具
          <input className="dot-field min-w-0" type="search" value={toolQuery}
            onChange={(event) => setToolQuery(event.currentTarget.value)} />
        </label>
        <McpServersPanel connection={connection} revision={revision} query={toolQuery} />
        {budget && <label className="settings-group settings-row grid! gap-1.5 text-xs text-muted-foreground">
          工具定义预算 {budget.bytes.toLocaleString()} / {budget.limit.toLocaleString()} 字节
          <meter className="apps-budget-meter" max={budget.limit} value={budget.bytes} />
        </label>}
      </>)}
      {connected && !model.data && !model.busy && !model.locked && tab === 'apps' && (
        <Button type="button" variant="outline" size="sm" onClick={() => void model.reload()}>重试</Button>
      )}
    </div>
  )
}
