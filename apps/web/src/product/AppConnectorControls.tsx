import { useId, useState } from 'react'
import type { AppGrants, AppOauthStart, AppTool } from '@hachimi/protocol'
import { openExternalUrl } from '../framework/native/external-url.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

const statuses = { draft: '草稿', ready: '已就绪', reconnect_required: '需重连' }

export function AppStatus({ status }: { status: keyof typeof statuses }) {
  return <span className="apps-badge" data-status={status}>{statuses[status]}</span>
}

export function ToolGrants({ tools, query, disabled, onChange }: {
  tools: AppTool[]
  query: string
  disabled: boolean
  onChange: (changes: AppGrants) => void
}) {
  const search = query.trim().toLowerCase()
  const matching = tools.filter(({ name, description }) => (name + ' ' + description).toLowerCase().includes(search))
  if (!matching.length) return <p className="text-xs text-muted-foreground">没有匹配的工具。</p>

  function batch(granted: boolean) {
    const changes = matching.filter((tool) => tool.granted !== granted || (granted && tool.schemaChanged))
    onChange({ tools: changes.map(({ name }) => ({ name, granted })) })
  }

  return (
    <>
    <div className="apps-actions">
      <Button type="button" size="sm" variant="outline" disabled={disabled || matching.every(({ granted, schemaChanged }) => granted && !schemaChanged)}
        onClick={() => batch(true)}>{search ? '启用筛选结果' : '全部启用'}</Button>
      <Button type="button" size="sm" variant="outline" disabled={disabled || matching.every(({ granted }) => !granted)}
        onClick={() => batch(false)}>{search ? '停用筛选结果' : '全部停用'}</Button>
    </div>
    <ul className="apps-tools" aria-label="工具授权">
      {matching.map((tool) => (
        <li key={tool.name} className="apps-tool">
          <div className="min-w-0">
            <span className="break-all text-sm font-medium">{tool.name}</span>
            <p className="mt-1 break-words text-xs text-muted-foreground">{tool.description}</p>
            {tool.schemaChanged && <p role="status" className="mt-1 text-xs text-destructive">架构已变更，需重新授权</p>}
          </div>
          <button type="button" className="apps-badge cursor-pointer transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
            aria-label={'切换 ' + tool.name + ' 审批模式'} disabled={disabled}
            onClick={() => onChange({
              tools: [{ name: tool.name, granted: tool.granted, access: tool.access === 'read' ? 'write' : 'read' }],
            })}>{tool.access === 'read' ? '只读免批' : '写入需确认'}</button>
          <input type="checkbox" role="switch" className="grant-switch" aria-label={tool.name} checked={tool.granted}
            disabled={disabled} onChange={(event) => onChange({ tools: [{ name: tool.name, granted: event.currentTarget.checked }] })} />
        </li>
      ))}
    </ul>
    </>
  )
}

export function AppOAuth({ busy, start, complete }: {
  busy: boolean
  start: () => Promise<{ value: AppOauthStart } | undefined>
  complete: (callbackUrl: string) => Promise<unknown>
}) {
  const field = useId()
  const [authorization, setAuthorization] = useState<AppOauthStart>()
  const [openError, setOpenError] = useState('')
  return (
    <div className="apps-actions">
      <Button type="button" variant="outline" size="sm" disabled={busy}
        onClick={async () => {
          setOpenError('')
          const response = await start()
          if (response) setAuthorization(response.value)
        }}>启动 OAuth</Button>
      {authorization && <div className="grid basis-full gap-2">
        <div className="apps-actions">
          <Button type="button" variant="outline" size="sm" onClick={() => {
            setOpenError('')
            void openExternalUrl(authorization.authorizeUrl).catch(() => setOpenError('无法打开外部浏览器，请检查链接'))
          }}>在浏览器授权</Button>
        </div>
        {openError && <p role="alert" className="apps-alert">{openError}</p>}
        <form className="grid gap-2" onSubmit={async (event) => {
          event.preventDefault()
          const form = event.currentTarget
          const callback = String(new FormData(form).get('callback') ?? '').trim()
          const response = await complete(callback)
          if (response) {
            form.reset()
            setAuthorization(undefined)
          }
        }}>
          <label htmlFor={field} className="text-sm">粘贴 OAuth 回调 URL</label>
          <input id={field} name="callback" type="url" className="dot-field" autoComplete="off" maxLength={8192} required />
          <Button type="submit" size="sm" disabled={busy}>完成授权</Button>
        </form>
      </div>}
    </div>
  )
}
