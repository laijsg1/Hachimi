import type { ScopedConnection } from '../framework/storage.ts'
import { useMcpServers } from '../framework/sync/use-mcp-servers.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { AppStatus, ToolGrants } from './AppConnectorControls.tsx'

export function McpServersPanel({ connection, revision, query }: {
  connection: ScopedConnection
  revision: number
  query: string
}) {
  const model = useMcpServers(connection, revision)
  const servers = model.data?.servers
  return <section className="space-y-2" aria-label="自定义 MCP 服务器">
    <h3 className="text-sm font-semibold">自定义 MCP 服务器</h3>
    {model.error && <div className="apps-actions">
      <p role="alert" className="apps-alert">无法读取自定义 MCP 服务器。</p>
      <Button type="button" size="sm" variant="outline" onClick={model.retry}>重试</Button>
    </div>}
    {model.failure && <p role="alert" className="apps-alert">无法更新 MCP 工具或服务器，请重试。</p>}
    {servers?.length === 0 && <p className="text-sm text-muted-foreground">还没有自定义 MCP 服务器。</p>}
    {servers?.map(({ id, label, endpoint, enabled, status, tools }) => <section key={id} className="apps-card" aria-label={label}>
      <header className="apps-card-heading">
        <h4 className="min-w-0 break-words text-sm font-semibold">{label}</h4>
        <AppStatus status={status} />
      </header>
      <p className="break-all text-xs text-muted-foreground">{endpoint}</p>
      <label className="flex items-center justify-between text-sm">启用服务器
        <input type="checkbox" role="switch" className="grant-switch" checked={enabled} disabled={model.busy}
          onChange={(event) => {
            const checked = event.currentTarget.checked
            void model.setEnabled(id, checked)
          }} />
      </label>
      {tools.length > 0 && <ToolGrants tools={tools} query={query} disabled={model.busy}
        onChange={(changes) => void model.grant(id, changes)} />}
    </section>)}
  </section>
}
