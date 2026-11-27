import { useRef, useState } from 'react'
import { CalendarDays, Github, LayoutList, Mail, MessageSquare, NotebookText } from 'lucide-react'
import type { AppsModel } from '../framework/sync/use-apps.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { AppOAuth, AppStatus, ToolGrants } from './AppConnectorControls.tsx'

const popular = [
  { name: 'Gmail', toolkit: 'gmail', Icon: Mail },
  { name: 'Google Calendar', toolkit: 'googlecalendar', Icon: CalendarDays },
  { name: 'GitHub', toolkit: 'github', Icon: Github },
  { name: 'Notion', toolkit: 'notion', Icon: NotebookText },
  { name: 'Slack', toolkit: 'slack', Icon: MessageSquare },
  { name: 'Linear', toolkit: 'linear', Icon: LayoutList },
] as const

export function ComposioAppsPanel({ model, available }: { model: AppsModel; available: boolean }) {
  const data = available ? model.data : undefined
  const configured = Boolean(data?.configured)
  const [selection, setSelection] = useState<{ name: string; toolkit: string }>()
  const keyInput = useRef<HTMLInputElement>(null)
  const toolkitInput = useRef<HTMLInputElement>(null)

  return (
    <>
      <section className="space-y-3" aria-label="Composio 应用">
        <h3 className="text-sm font-semibold">Composio 应用</h3>
        <p className="text-sm text-muted-foreground">Hachimi 由你自己托管。首次连接应用时，保存一次自己的 Composio 项目密钥（ak_…），之后可用同一密钥连接多个应用。</p>
        <ul aria-label="常用应用" className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {popular.map(({ name, toolkit, Icon }) => <li key={toolkit}>
            <Button type="button" variant="outline" className="h-auto min-h-12 w-full justify-start gap-2 whitespace-normal text-left"
              disabled={!available} onClick={() => {
                setSelection({ name, toolkit })
                if (configured) toolkitInput.current?.focus()
                else keyInput.current?.focus()
              }}><Icon aria-hidden="true" />{name}</Button>
          </li>)}
        </ul>
      </section>
      {data && <form className="apps-card" autoComplete="off" onSubmit={async (event) => {
        event.preventDefault()
        const form = event.currentTarget
        const key = String(new FormData(form).get('key') ?? '').trim()
        if (await model.run((api) => api.setKey(key))) form.reset()
      }}>
        {configured && <p role="status" className="text-sm">项目密钥已保存 · 尾号 {data.keyLast4Hint}</p>}
        <label className="grid gap-2 text-sm font-medium">
          Composio 项目密钥
          <input ref={keyInput} className="dot-field" type="password" name="key" placeholder="ak_…" autoComplete="new-password"
            pattern="ak_[A-Za-z0-9_\-]{8,256}" required />
        </label>
        <div className="apps-actions">
          <Button type="submit" size="sm" disabled={model.busy}>{configured ? '更新密钥' : '保存密钥'}</Button>
          {configured && <Button type="button" variant="ghost" size="sm" disabled={model.busy}
            onClick={() => void model.run((api) => api.deleteKey())}>移除密钥</Button>}
        </div>
      </form>}
      {configured && data && <>
        <form className="apps-card" onSubmit={async (event) => {
          event.preventDefault()
          const form = event.currentTarget
          const input = new FormData(form)
          const label = String(input.get('label') ?? '').trim()
          const toolkit = String(input.get('toolkit') ?? '').trim().toLowerCase()
          if (await model.run((api) => api.createAccount({ label, toolkit }))) {
            setSelection(undefined)
            form.reset()
          }
        }}>
          <label className="grid gap-1 text-sm">工具包标识
            <input ref={toolkitInput} className="dot-field" name="toolkit" required maxLength={64} placeholder="例如 gmail"
              value={selection?.toolkit ?? ''} onChange={(event) => setSelection({ toolkit: event.currentTarget.value, name: selection?.name ?? '' })} />
          </label>
          <label className="grid gap-1 text-sm">账号标签
            <input className="dot-field" name="label" required maxLength={160} placeholder="例如工作账号"
              value={selection?.name ?? ''} onChange={(event) => setSelection({ name: event.currentTarget.value, toolkit: selection?.toolkit ?? '' })} />
          </label>
          <Button type="submit" size="sm" disabled={model.busy}>添加账号</Button>
        </form>
        {data.accounts.map(({ id, label, toolkit, status, tools }) => <section key={id} className="apps-card" aria-label={label}>
          <header className="apps-card-heading">
            <h3 className="min-w-0 break-words text-sm font-semibold">{label}</h3>
            <AppStatus status={status} />
          </header>
          <p className="text-xs text-muted-foreground">{toolkit}</p>
          {status === 'ready' ? <>
            <Button type="button" variant="outline" size="sm" disabled={model.busy}
              onClick={() => void model.run((api) => api.syncTools(id))}>同步工具</Button>
            {tools.length > 0 && <ToolGrants tools={tools} disabled={model.busy}
              onChange={(changes) => void model.run((api) => api.accountGrants(id, changes))} />}
            <Button type="button" variant="ghost" size="sm" disabled={model.busy}
              onClick={() => void model.run((api) => api.disconnectAccount(id))}>断开此账号</Button>
          </> : <AppOAuth model={model} start={() => model.run((api) => api.connectAccount(id), false)} />}
        </section>)}
      </>}
    </>
  )
}
