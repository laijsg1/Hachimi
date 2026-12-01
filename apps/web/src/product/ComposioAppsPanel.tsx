import { useId, useRef, useState } from 'react'
import type { ComposioToolkit } from '@hachimi/protocol'
import { Blocks, CalendarDays, Github, LayoutList, Mail, MessageSquare, NotebookText } from 'lucide-react'
import { openExternalUrl } from '../framework/native/external-url.ts'
import { prepareOAuthWindow } from '../framework/native/oauth-window.ts'
import type { AppsModel } from '../framework/sync/use-apps.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { AppOAuth, AppStatus } from './AppConnectorControls.tsx'

const popular = [
  { name: 'Gmail', toolkit: 'gmail', Icon: Mail },
  { name: 'Google Calendar', toolkit: 'googlecalendar', Icon: CalendarDays },
  { name: 'GitHub', toolkit: 'github', Icon: Github },
  { name: 'Notion', toolkit: 'notion', Icon: NotebookText },
  { name: 'Slack', toolkit: 'slack', Icon: MessageSquare },
  { name: 'Linear', toolkit: 'linear', Icon: LayoutList },
] as const

const popularity = new Map<string, number>(popular.map(({ toolkit }, index) => [toolkit, index]))

type ManualLink = {
  source: 'catalog' | 'account'
  toolkit: string
  accountId: string
  url: string
}

function ManagedCatalog({ model, connect, manualLink, onOpenError }: {
  model: AppsModel
  connect: (toolkit: ComposioToolkit) => void
  manualLink?: ManualLink
  onOpenError: () => void
}) {
  const { toolkits, pending, failed } = model.catalog
  const ordered = toolkits.filter(({ managedAuth }) => managedAuth !== false).sort((a, b) => (popularity.get(a.slug) ?? popular.length) - (popularity.get(b.slug) ?? popular.length))
  return <section className="space-y-3" aria-label="Composio 应用">
    {!pending && !failed && !ordered.length && <p className="text-sm text-muted-foreground">没有找到应用。</p>}
    <ul aria-label="应用目录" className="app-catalog">
      {ordered.map((toolkit) => {
        const Icon = popular.find((item) => item.toolkit === toolkit.slug)?.Icon ?? Blocks
        const authorizeUrl = manualLink?.source === 'catalog' && manualLink.toolkit === toolkit.slug ? manualLink.url : undefined
        return <li className="apps-card min-w-0" key={toolkit.slug}>
          <h3 className="flex max-w-full items-center gap-2 wrap-anywhere text-sm font-semibold">
            <Icon size={16} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>{toolkit.name}</span>
          </h3>
          {toolkit.description && <p className="line-clamp-2 break-words text-xs text-muted-foreground">{toolkit.description}</p>}
          <div className="apps-actions">
            <Button type="button" variant="outline" size="sm" disabled={model.busy} onClick={() => connect(toolkit)}>连接</Button>
            {authorizeUrl && <Button type="button" variant="outline" size="sm"
              onClick={() => void openExternalUrl(authorizeUrl).catch(onOpenError)}>在浏览器授权</Button>}
          </div>
        </li>
      })}
    </ul>
  </section>
}

export function ComposioAppsPanel({ model }: { model: AppsModel }) {
  const data = model.data
  const managed = data?.managedBroker === true
  const configured = Boolean(data?.keyLast4Hint)
  const [selection, setSelection] = useState<{ name: string; toolkit: string }>()
  const [manualLink, setManualLink] = useState<ManualLink>()
  const [linkError, setLinkError] = useState('')
  const searchId = useId()
  const advanced = useRef<HTMLDetailsElement>(null)
  const { query, setQuery, pending, failed } = model.catalog
  const matching = popular.filter(({ name, toolkit }) => (name + ' ' + toolkit).toLowerCase().includes(query.trim().toLowerCase()))
  const keyInput = useRef<HTMLInputElement>(null)
  const toolkitInput = useRef<HTMLInputElement>(null)

  async function connect(toolkit: string, label: string, accountId?: string, source: 'catalog' | 'account' = accountId ? 'account' : 'catalog') {
    setManualLink(undefined)
    setLinkError('')
    const target = prepareOAuthWindow()
    const result = await model.run(async (api) => {
      const account = data?.accounts.find((entry) => entry.toolkit === toolkit && entry.status !== 'ready')
      const id = accountId ?? account?.id ?? (await api.createAccount({ toolkit, label })).id
      const { authorizeUrl } = await api.connectAccount(id)
      if (!await target.open(authorizeUrl).catch(() => false)) {
        target.close()
        setManualLink({ source, toolkit, accountId: id, url: authorizeUrl })
      }
    })
    if (!result) target.close()
  }

  const keyForm = data && <form className="apps-card" autoComplete="off" onSubmit={async (event) => {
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
  </form>

  const accounts = data?.accounts.map(({ id, label, toolkit, status }) => {
    const Icon = popular.find((item) => item.toolkit === toolkit)?.Icon ?? Blocks
    return <section key={id} className="apps-card" aria-label={label}>
      <header className="apps-card-heading">
        <h3 className="flex min-w-0 items-center gap-2 wrap-anywhere text-sm font-semibold">
          <Icon size={16} className="shrink-0 text-muted-foreground" aria-hidden="true" />{label}
        </h3>
        {status === 'ready' ? <span className="apps-badge" data-status="ready">已连接</span> : <AppStatus status={status} />}
      </header>
      {status === 'ready' ? <>
        <p className="text-xs text-muted-foreground">可在对话中调整工具权限。写入操作默认会在对话中请求确认。</p>
        <Button type="button" variant="ghost" size="sm" disabled={model.busy}
          onClick={() => void model.run((api) => api.disconnectAccount(id))}>断开连接</Button>
      </> : managed ? <div className="apps-actions">
        <Button type="button" variant="outline" size="sm" disabled={model.busy}
          onClick={() => void connect(toolkit, label, id, 'account')}>连接</Button>
        {manualLink?.source === 'account' && manualLink.accountId === id && (
          <Button type="button" variant="outline" size="sm"
            onClick={() => void openExternalUrl(manualLink.url).catch(() => setLinkError('无法打开外部浏览器，请检查链接'))}>
            在浏览器授权
          </Button>
        )}
      </div>
        : configured && <AppOAuth busy={model.busy}
          start={() => model.run((api) => api.connectAccount(id), false)}
          complete={(callback) => model.run((api) => api.complete(callback))} />}
    </section>
  })

  return (
    <>
      {linkError && <p role="alert" className="apps-alert">{linkError}</p>}
      {accounts?.length ? <section className="space-y-2" aria-label="应用账号">
        <h3 className="text-sm font-semibold">应用账号</h3>
        {accounts}
      </section> : null}
      <div className="app-search">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={searchId}>搜索应用</label>
          <span role="status" className="text-xs text-muted-foreground">
            {pending ? '搜索中…' : failed ? '应用目录暂不可用' : ''}
          </span>
        </div>
        <input id={searchId} className="dot-field" type="search" value={query} maxLength={200}
          onChange={(event) => setQuery(event.currentTarget.value)} />
        {failed && <Button type="button" variant="outline" size="sm" onClick={() => void model.reload()}>重试搜索</Button>}
      </div>
      {managed ? <ManagedCatalog model={model} manualLink={manualLink}
        onOpenError={() => setLinkError('无法打开外部浏览器，请检查链接')}
        connect={({ slug, name }) => void connect(slug, name, undefined, 'catalog')} /> : <section className="space-y-3" aria-label="Composio 应用">
        <ul aria-label="常用应用" className="app-catalog">
          {matching.map(({ name, toolkit, Icon }) => <li key={toolkit}>
            <Button type="button" variant="outline" className="h-auto min-h-12 w-full justify-start gap-2 whitespace-normal text-left"
              onClick={() => {
                if (advanced.current) advanced.current.open = true
                setSelection({ name, toolkit })
                if (configured) toolkitInput.current?.focus()
                else keyInput.current?.focus()
              }}><Icon aria-hidden="true" />{name}</Button>
          </li>)}
        </ul>
        {!matching.length && <p className="text-sm text-muted-foreground">没有找到应用。</p>}
      </section>}
      <details ref={advanced} className="text-sm">
        <summary className="cursor-pointer text-muted-foreground">高级：使用自定义 Composio 密钥</summary>
        {keyForm}
        {configured && <form className="apps-card" onSubmit={async (event) => {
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
        </form>}
      </details>
    </>
  )
}
