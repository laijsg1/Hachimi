import { useId, useState } from 'react'
import type { AppGrants, AppOauthStart, AppTool } from '@hachimi/protocol'
import type { AppsApi } from '../framework/sync/apps-api.ts'
import type { AppsModel } from '../framework/sync/use-apps.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

const statuses = { draft: '草稿', ready: '已就绪', reconnect_required: '需重连' }

export function AppStatus({ status }: { status: keyof typeof statuses }) {
  return <span className="apps-badge" data-status={status}>{statuses[status]}</span>
}

export function ToolGrants({ tools, disabled, onChange }: { tools: AppTool[]; disabled: boolean; onChange: (changes: AppGrants) => void }) {
  return (
    <ul className="apps-tools" aria-label="工具授权">
      {tools.map((tool) => (
        <li key={tool.name} className="apps-tool">
          <div className="min-w-0">
            <label className="flex items-start gap-2 text-sm font-medium">
              <input type="checkbox" checked={tool.granted} disabled={disabled}
                onChange={(event) => onChange({ tools: [{ name: tool.name, granted: event.currentTarget.checked }] })} />
              <span className="break-all">{tool.name}</span>
            </label>
            <p className="mt-1 break-words text-xs text-muted-foreground">{tool.description}</p>
            {tool.schemaChanged && <p role="status" className="mt-1 text-xs text-destructive">架构已变更，需重新授权</p>}
          </div>
          <span className="apps-badge">{tool.access === 'read' ? '读取' : '写入 · 需审批'}</span>
        </li>
      ))}
    </ul>
  )
}

export function AppOAuth({ model, start }: { model: AppsModel; start: (api: AppsApi) => Promise<AppOauthStart> }) {
  const field = useId()
  const [authorization, setAuthorization] = useState<AppOauthStart>()
  return (
    <div className="apps-actions">
      <Button type="button" variant="outline" size="sm" disabled={model.busy}
        onClick={async () => {
          const response = await model.run(start, false)
          if (response) setAuthorization(response.value)
        }}>启动 OAuth</Button>
      {authorization && <div className="grid basis-full gap-2">
        <a className="text-sm text-primary underline" href={authorization.authorizeUrl} target="_blank" rel="noopener noreferrer">
          在浏览器授权
        </a>
        <form className="grid gap-2" onSubmit={async (event) => {
          event.preventDefault()
          const form = event.currentTarget
          const callback = String(new FormData(form).get('callback') ?? '').trim()
          const response = await model.run((api) => api.complete(callback))
          if (response) {
            form.reset()
            setAuthorization(undefined)
          }
        }}>
          <label htmlFor={field} className="text-sm">粘贴 OAuth 回调 URL</label>
          <input id={field} name="callback" type="url" className="dot-field" autoComplete="off" maxLength={8192} required />
          <Button type="submit" size="sm" disabled={model.busy}>完成授权</Button>
        </form>
      </div>}
    </div>
  )
}
