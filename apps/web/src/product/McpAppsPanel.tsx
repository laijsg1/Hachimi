import { useRef, useState } from 'react'
import type { McpApp, McpPatch } from '@hachimi/protocol'
import type { AppsModel, McpDraft } from '../framework/sync/use-apps.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { AppOAuth, AppStatus, ToolGrants } from './AppConnectorControls.tsx'
import { PixelEmpty } from './pixel-art/PixelArt.tsx'

export function McpAppsPanel({ model }: { model: AppsModel }) {
  const [draft, setDraft] = useState<McpDraft>()
  const text = useRef<HTMLTextAreaElement>(null)
  return (
    <>
      <form className="apps-card" autoComplete="off" onSubmit={async (event) => {
        event.preventDefault()
        const input = text.current?.value.trim() ?? ''
        if (!input) return
        const response = draft ? await model.run((api) => api.createMcp(input)) : await model.run((api) => api.parseDraft(input), false)
        if (!response) return
        if ('id' in response.value) {
          if (text.current) text.current.value = ''
          setDraft(undefined)
        } else setDraft(response.value)
      }}>
        <label className="grid gap-2 text-sm font-medium">
          HTTPS 地址或 MCP 配置
          <textarea ref={text} className="dot-field min-h-24 resize-y py-2" spellCheck={false}
            placeholder="https://example.com/mcp" maxLength={32768} required onChange={() => setDraft(undefined)} />
        </label>
        {draft && <p role="status" className="break-all text-sm">草稿预览 · {draft.label} · 默认停用</p>}
        <Button type="submit" size="sm" disabled={model.busy}>{draft ? '保存禁用草稿' : '解析草稿'}</Button>
      </form>
      {model.data?.mcp.servers.length === 0 && <PixelEmpty name="box">还没有 MCP 服务器</PixelEmpty>}
      {model.data?.mcp.servers.map((server) => <McpServerCard key={server.id} server={server} model={model} />)}
    </>
  )
}

function McpServerCard({ server, model }: { server: McpApp; model: AppsModel }) {
  const { id, enabled, status, tools } = server
  const blocked = model.busy
  const [editing, setEditing] = useState(false)
  return (
    <section className="apps-card" aria-label={server.label}>
      <header className="apps-card-heading">
        <h3 className="min-w-0 break-words text-sm font-semibold">{server.label}</h3>
        <AppStatus status={status} />
      </header>
      <p className="break-all text-xs text-muted-foreground">{server.endpoint}</p>
      <p className="text-xs text-muted-foreground">{enabled ? '已启用' : '已停用'} · {server.hasCredential ? '已保存凭据' : '无凭据'}</p>
      <div className="apps-actions">
        <Button type="button" variant="outline" size="sm" disabled={blocked}
          onClick={() => void model.run((api) => api.testMcp(id))}>测试握手</Button>
        <Button type="button" variant="outline" size="sm" disabled={blocked || status !== 'ready'}
          onClick={() => void model.run((api) => api.patchMcp(id, { enabled: !enabled }))}>{enabled ? '停用服务器' : '启用服务器'}</Button>
        <Button type="button" variant="outline" size="sm" disabled={blocked} aria-expanded={editing}
          onClick={() => setEditing(!editing)}>编辑连接</Button>
      </div>
      {editing && <form className="grid gap-2" autoComplete="off" onSubmit={async (event) => {
        event.preventDefault()
        const value = new FormData(event.currentTarget)
        const header = String(value.get('header') ?? '')
        const secret = String(value.get('value') ?? '')
        const credential = header && secret ? { header, value: secret } : value.has('clear') ? null : undefined
        const patch: McpPatch = { label: String(value.get('label')), endpoint: String(value.get('endpoint')), credential }
        if (await model.run((api) => api.patchMcp(id, patch))) setEditing(false)
      }}>
        <label className="grid gap-1 text-sm">连接名称<input className="dot-field" name="label" defaultValue={server.label} required maxLength={160} /></label>
        <label className="grid gap-1 text-sm">HTTPS 端点<input className="dot-field" name="endpoint" type="url" defaultValue={server.endpoint} required /></label>
        <label className="grid gap-1 text-sm">凭据请求头<input className="dot-field" name="header" placeholder="Authorization" /></label>
        <label className="grid gap-1 text-sm">新凭据<input className="dot-field" name="value" type="password" placeholder="Bearer …" maxLength={8192} /></label>
        <label className="flex gap-2 text-sm"><input type="checkbox" name="clear" />移除现有凭据</label>
        <Button type="submit" size="sm" disabled={blocked}>保存连接</Button>
      </form>}
      <AppOAuth model={model} start={() => model.run((api) => api.mcpOauth(id), false)} />
      {tools.length > 0 && <ToolGrants tools={tools} disabled={blocked || status !== 'ready'}
        onChange={(changes) => void model.run((api) => api.mcpGrants(id, changes))} />}
      <div className="apps-actions">
        <Button type="button" variant="ghost" size="sm" disabled={blocked}
          onClick={() => void model.run((api) => api.disconnectMcp(id))}>断开连接</Button>
        <Button type="button" variant="ghost" size="sm" className="text-destructive" disabled={blocked}
          onClick={() => void model.run((api) => api.deleteMcp(id))}>删除服务器</Button>
      </div>
    </section>
  )
}
