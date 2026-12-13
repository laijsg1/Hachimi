import { useId, useRef, useState } from 'react'
import type { ComposioToolkit } from '@hachimi/protocol'
import { Blocks, CalendarDays, ChevronDown, Github, LayoutList, Loader2, Mail, MessageSquare, NotebookText } from 'lucide-react'
import { useI18n } from '../framework/i18n/index.ts'
import { openExternalUrl } from '../framework/native/external-url.ts'
import { prepareOAuthWindow } from '../framework/native/oauth-window.ts'
import type { AppsModel, PendingOAuthEntry } from '../framework/sync/use-apps.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { AmbientAccountGrant } from './AmbientAccountGrant.tsx'
import type { AmbientModel } from './AmbientAccountGrant.tsx'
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

type ConnectingTarget = {
  scope: 'catalog' | 'account'
  key: string
}

function ManagedCatalog({ model, ordered, connect, catalogLinks, connecting, onOpenLink }: {
  model: AppsModel
  ordered: ComposioToolkit[]
  connect: (toolkit: ComposioToolkit) => void
  catalogLinks: ReadonlyMap<string, PendingOAuthEntry>
  connecting?: ConnectingTarget
  onOpenLink: (url: string) => void
}) {
  const { t } = useI18n()
  const { pending, failed } = model.catalog
  return <section className="space-y-3" aria-label={t('apps.composio.aria')}>
    {!pending && !failed && !ordered.length && <p className="text-sm text-muted-foreground">{t('apps.composio.empty')}</p>}
    <ul aria-label={t('apps.composio.catalogAria')} className="app-catalog">
      {ordered.map((toolkit) => {
        const Icon = popular.find((item) => item.toolkit === toolkit.slug)?.Icon ?? Blocks
        const authorizeUrl = catalogLinks.get(toolkit.slug)?.authorizeUrl
        const isConnecting = connecting?.scope === 'catalog' && connecting.key === toolkit.slug
        return <li className="apps-card min-w-0" key={toolkit.slug}>
          <h3 className="flex max-w-full items-center gap-2 wrap-anywhere text-sm font-semibold">
            <Icon size={16} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>{toolkit.name}</span>
          </h3>
          {toolkit.description && <p className="line-clamp-2 break-words text-xs text-muted-foreground">{toolkit.description}</p>}
          <div className="apps-actions">
            <Button type="button" variant="outline" size="sm" disabled={model.busy} aria-busy={isConnecting || undefined}
              onClick={() => connect(toolkit)}>
              {isConnecting ? <><Loader2 size={14} className="animate-spin" aria-hidden="true" />{t('apps.composio.connecting')}</> : t('apps.composio.connect')}
            </Button>
            {authorizeUrl && <Button type="button" variant="outline" size="sm" disabled={model.busy}
              onClick={() => onOpenLink(authorizeUrl)}>{t('apps.oauth.authorizeInBrowser')}</Button>}
          </div>
        </li>
      })}
    </ul>
  </section>
}

export function ComposioAppsPanel({ model, ambient }: { model: AppsModel; ambient?: AmbientModel }) {
  const { t } = useI18n()
  const data = model.data
  const managed = data?.managedBroker === true
  const configured = Boolean(data?.keyLast4Hint)
  const [selection, setSelection] = useState<{ name: string; toolkit: string }>()
  const [linkFailed, setLinkFailed] = useState(false)
  const [connecting, setConnecting] = useState<ConnectingTarget>()
  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({})
  const toggleExpanded = (key: string) => setExpandedCards((current) => ({ ...current, [key]: !current[key] }))
  const connectTokenRef = useRef(0)
  const searchId = useId()
  const advanced = useRef<HTMLDetailsElement>(null)
  const { query, setQuery, toolkits, pending, failed, error: catalogError, retry: retryCatalog } = model.catalog
  const matching = popular.filter(({ name, toolkit }) => (name + ' ' + toolkit).toLowerCase().includes(query.trim().toLowerCase()))
  const orderedCatalog = managed
    ? toolkits.filter(({ managedAuth }) => managedAuth !== false)
      .sort((a, b) => (popularity.get(a.slug) ?? popular.length) - (popularity.get(b.slug) ?? popular.length))
    : []
  const visibleCatalogSlugs = new Set(orderedCatalog.map((item) => item.slug))
  const catalogLinks = new Map<string, PendingOAuthEntry>()
  for (const entry of model.manualLinks.values()) {
    if (entry.mode === 'managed' && entry.source === 'catalog' && visibleCatalogSlugs.has(entry.toolkit) && !catalogLinks.has(entry.toolkit)) {
      catalogLinks.set(entry.toolkit, entry)
    }
  }
  const keyInput = useRef<HTMLInputElement>(null)
  const toolkitInput = useRef<HTMLInputElement>(null)

  async function connect(toolkit: string, label: string, accountId?: string, source: 'catalog' | 'account' = accountId ? 'account' : 'catalog') {
    if (model.busy) return
    const token = ++connectTokenRef.current
    setLinkFailed(false)
    setConnecting({ scope: source, key: accountId ?? toolkit })
    const target = prepareOAuthWindow()
    try {
      const result = await model.run(async (api) => {
        const account = data?.accounts.find((entry) => entry.toolkit === toolkit && entry.status !== 'ready')
        const id = accountId ?? account?.id ?? (await api.createAccount({ toolkit, label })).id
        const { authorizeUrl, state, expiresAtMs } = await api.connectAccount(id)
        if (!await target.open(authorizeUrl).catch(() => false)) {
          target.close()
          model.setManualLink({ accountId: id, toolkit, mode: 'managed', source, authorizeUrl, state, expiresAtMs })
        } else {
          model.clearManualLink(id)
        }
      })
      if (!result) target.close()
    } finally {
      if (connectTokenRef.current === token) setConnecting(undefined)
    }
  }

  async function removeDraft(id: string) {
    const result = await model.run((api) => api.deleteAccount(id))
    if (result) model.clearManualLink(id)
  }

  const keyForm = data && <form className="apps-card" autoComplete="off" onSubmit={async (event) => {
    event.preventDefault()
    const form = event.currentTarget
    const key = String(new FormData(form).get('key') ?? '').trim()
    if (await model.run((api) => api.setKey(key))) form.reset()
  }}>
    {configured && <p role="status" className="text-sm">{t('apps.composio.keySaved', { hint: data.keyLast4Hint ?? '' })}</p>}
    <label className="grid gap-2 text-sm font-medium">
      {t('apps.composio.keyLabel')}
      <input ref={keyInput} className="dot-field" type="password" name="key" placeholder="ak_…" autoComplete="new-password"
        pattern="ak_[A-Za-z0-9_\-]{8,256}" required />
    </label>
    <div className="apps-actions">
      <Button type="submit" size="sm" disabled={model.busy}>{configured ? t('apps.composio.keyUpdate') : t('apps.composio.keySave')}</Button>
      {configured && <Button type="button" variant="ghost" size="sm" disabled={model.busy}
        onClick={() => void model.run((api) => api.deleteKey())}>{t('apps.composio.keyRemove')}</Button>}
    </div>
  </form>

  const grantsByAccount = new Map(ambient?.data?.grants.map((grant) => [grant.accountId, grant]))
  const accountIds = new Set(data?.accounts.map(({ id }) => id))
  const unmatchedGrants = ambient?.data?.grants.filter((grant) => !accountIds.has(grant.accountId)) ?? []

  const accounts = data?.accounts.map(({ id, label, toolkit, status }) => {
    const Icon = popular.find((item) => item.toolkit === toolkit)?.Icon ?? Blocks
    const pendingEntry = model.manualLinks.get(id)
    const shownInCatalog = catalogLinks.get(toolkit)?.accountId === id
    const managedManualUrl = pendingEntry?.mode === 'managed' && !shownInCatalog ? pendingEntry.authorizeUrl : undefined
    const isConnecting = connecting?.scope === 'account' && connecting.key === id
    const grant = grantsByAccount.get(id)
    const expanded = Boolean(expandedCards[id])
    return <section key={id} className="apps-card" aria-label={label}>
      {status === 'ready' ? <>
        <h3 className="w-full min-w-0">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => toggleExpanded(id)}
            className="apps-card-heading w-full cursor-pointer items-center text-left"
          >
            <span className="flex min-w-0 items-center gap-2 wrap-anywhere text-sm font-semibold">
              <Icon size={16} className="shrink-0 text-muted-foreground" aria-hidden="true" />{label}
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
              <span className="apps-badge" data-status="ready">{t('apps.status.connected')}</span>
              <ChevronDown
                size={15}
                aria-hidden="true"
                className={`text-muted-foreground transition-transform duration-150 ${expanded ? 'rotate-180' : ''}`}
              />
            </span>
          </button>
        </h3>
        {expanded && <>
          <p className="text-xs text-muted-foreground">{t('apps.composio.accountHint')}</p>
          {grant && ambient && <AmbientAccountGrant grant={grant} model={ambient} />}
          <div className="apps-actions w-full border-t border-border pt-2.5">
            <Button type="button" variant="outline" size="sm" className="text-destructive hover:text-destructive" disabled={model.busy}
              onClick={() => void model.run((api) => api.disconnectAccount(id))}>{t('apps.composio.disconnect')}</Button>
          </div>
        </>}
      </> : <>
        <header className="apps-card-heading">
          <h3 className="flex min-w-0 items-center gap-2 wrap-anywhere text-sm font-semibold">
            <Icon size={16} className="shrink-0 text-muted-foreground" aria-hidden="true" />{label}
          </h3>
          <AppStatus status={status} />
        </header>
        {managed ? <>
          <div className="apps-actions">
            <Button type="button" variant="outline" size="sm" disabled={model.busy} aria-busy={isConnecting || undefined}
              onClick={() => void connect(toolkit, label, id, 'account')}>
              {isConnecting ? <><Loader2 size={14} className="animate-spin" aria-hidden="true" />{t('apps.composio.connecting')}</> : t('apps.composio.connect')}
            </Button>
            {managedManualUrl && (
              <Button type="button" variant="outline" size="sm" disabled={model.busy}
                onClick={() => {
                  setLinkFailed(false)
                  void openExternalUrl(managedManualUrl).catch(() => setLinkFailed(true))
                }}>
                {t('apps.oauth.authorizeInBrowser')}
              </Button>
            )}
            {status === 'draft' && (
              <Button type="button" variant="ghost" className="text-destructive" size="sm" disabled={model.busy}
                onClick={() => void removeDraft(id)}>{t('apps.composio.removeDraft')}</Button>
            )}
          </div>
          {grant && ambient && <AmbientAccountGrant grant={grant} model={ambient} />}
        </> : <div className="grid w-full gap-2">
          {configured && <AppOAuth busy={model.busy}
            authorization={pendingEntry?.mode === 'custom'
              ? { authorizeUrl: pendingEntry.authorizeUrl, state: pendingEntry.state, expiresAtMs: pendingEntry.expiresAtMs }
              : undefined}
            onAuthorizationChange={(next) => {
              if (next) model.setManualLink({ accountId: id, toolkit, mode: 'custom', source: 'account', ...next })
              else model.clearManualLink(id)
            }}
            start={() => model.run((api) => api.connectAccount(id), false)}
            complete={(callback) => model.run((api) => api.complete(callback))} />}
          {grant && ambient && <AmbientAccountGrant grant={grant} model={ambient} />}
          {status === 'draft' && (
            <div className="apps-actions">
              <Button type="button" variant="ghost" className="text-destructive" size="sm" disabled={model.busy}
                onClick={() => void removeDraft(id)}>{t('apps.composio.removeDraft')}</Button>
            </div>
          )}
        </div>}
      </>}
    </section>
  })

  const fallbackGrants = ambient ? unmatchedGrants.map((grant) => {
    const key = 'ambient:' + grant.id
    const expanded = Boolean(expandedCards[key])
    return <section key={key} className="apps-card" aria-label={grant.label}>
      <h3 className="w-full min-w-0">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => toggleExpanded(key)}
          className="apps-card-heading w-full cursor-pointer items-center text-left"
        >
          <span className="flex min-w-0 items-center gap-2 wrap-anywhere text-sm font-semibold">
            <Blocks size={16} className="shrink-0 text-muted-foreground" aria-hidden="true" />{grant.label}
          </span>
          <ChevronDown
            size={15}
            aria-hidden="true"
            className={`shrink-0 text-muted-foreground transition-transform duration-150 ${expanded ? 'rotate-180' : ''}`}
          />
        </button>
      </h3>
      {expanded && <AmbientAccountGrant grant={grant} model={ambient} />}
    </section>
  }) : []

  const appsAmbientEntries = ambient
    ? Object.values(ambient.feedbackByKey).filter((entry) => entry.surface === 'apps' || entry.surface === 'global')
    : []
  const appsHasConflict = appsAmbientEntries.some((entry) => entry.kind === 'conflict')

  return (
    <>
      {linkFailed && <p role="alert" className="apps-alert">{t('apps.oauth.openFailed')}</p>}
      {(accounts?.length || fallbackGrants.length) ? <section className="space-y-2" aria-label={t('apps.composio.accountsTitle')}>
        <h3 className="text-sm font-semibold">{t('apps.composio.accountsTitle')}</h3>
        {ambient && (ambient.error || appsAmbientEntries.length > 0) && <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-xs text-destructive">{appsHasConflict ? t('automation.ambient.conflict') : t('automation.ambient.loadFailed')}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => ambient.retry('apps')}>{t('common.refresh')}</Button>
        </div>}
        {accounts}
        {fallbackGrants}
      </section> : null}
      <div className="app-search">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={searchId}>{t('apps.composio.searchLabel')}</label>
          <span role="status" className="text-xs text-muted-foreground">
            {pending ? t('apps.composio.searching') : ''}
          </span>
        </div>
        <input id={searchId} className="dot-field" type="search" value={query} maxLength={200}
          onChange={(event) => setQuery(event.currentTarget.value)} />
        {failed && <div className="grid gap-2">
          <p role="alert" className="apps-alert">{catalogError || t('apps.composio.catalogUnavailable')}</p>
          <div>
            <Button type="button" variant="outline" size="sm" onClick={retryCatalog}>{t('apps.composio.retrySearch')}</Button>
          </div>
        </div>}
      </div>
      {managed ? <ManagedCatalog model={model} ordered={orderedCatalog} catalogLinks={catalogLinks} connecting={connecting}
        onOpenLink={(url) => { setLinkFailed(false); void openExternalUrl(url).catch(() => setLinkFailed(true)) }}
        connect={({ slug, name }) => void connect(slug, name, undefined, 'catalog')} /> : <section className="space-y-3" aria-label={t('apps.composio.aria')}>
        <ul aria-label={t('apps.composio.popularAria')} className="app-catalog">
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
        {!matching.length && <p className="text-sm text-muted-foreground">{t('apps.composio.empty')}</p>}
      </section>}
      <details ref={advanced} className="text-sm">
        <summary className="cursor-pointer text-muted-foreground">{t('apps.composio.advancedKey')}</summary>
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
          <label className="grid gap-1 text-sm">{t('apps.composio.toolkitSlug')}
            <input ref={toolkitInput} className="dot-field" name="toolkit" required maxLength={64} placeholder={t('apps.composio.toolkitPlaceholder')}
              value={selection?.toolkit ?? ''} onChange={(event) => setSelection({ toolkit: event.currentTarget.value, name: selection?.name ?? '' })} />
          </label>
          <label className="grid gap-1 text-sm">{t('apps.composio.accountLabel')}
            <input className="dot-field" name="label" required maxLength={160} placeholder={t('apps.composio.accountPlaceholder')}
              value={selection?.name ?? ''} onChange={(event) => setSelection({ name: event.currentTarget.value, toolkit: selection?.toolkit ?? '' })} />
          </label>
          <Button type="submit" size="sm" disabled={model.busy}>{t('apps.composio.addAccount')}</Button>
        </form>}
      </details>
    </>
  )
}
