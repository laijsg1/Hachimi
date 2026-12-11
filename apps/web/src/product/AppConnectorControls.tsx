import { useId, useState } from 'react'
import type { AppGrants, AppOauthStart, AppTool } from '@hachimi/protocol'
import { useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import { openExternalUrl } from '../framework/native/external-url.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

const statusKeys: Record<'draft' | 'ready' | 'reconnect_required', MessageKey> = {
  draft: 'apps.status.draft',
  ready: 'apps.status.ready',
  reconnect_required: 'apps.status.reconnect_required',
}

export function AppStatus({ status }: { status: keyof typeof statusKeys }) {
  const { t } = useI18n()
  return <span className="apps-badge" data-status={status}>{t(statusKeys[status])}</span>
}

export function ToolGrants({ tools, query, disabled, onChange }: {
  tools: AppTool[]
  query: string
  disabled: boolean
  onChange: (changes: AppGrants) => void
}) {
  const { t } = useI18n()
  const search = query.trim().toLowerCase()
  const matching = tools.filter(({ name, description }) => (name + ' ' + description).toLowerCase().includes(search))
  if (!matching.length) return <p className="text-xs text-muted-foreground">{t('apps.tools.empty')}</p>

  function batch(granted: boolean) {
    const changes = matching.filter((tool) => tool.granted !== granted || (granted && tool.schemaChanged))
    onChange({ tools: changes.map(({ name }) => ({ name, granted })) })
  }

  return (
    <>
    <div className="apps-actions">
      <Button type="button" size="sm" variant="outline" disabled={disabled || matching.every(({ granted, schemaChanged }) => granted && !schemaChanged)}
        onClick={() => batch(true)}>{search ? t('apps.tools.enableFiltered') : t('apps.tools.enableAll')}</Button>
      <Button type="button" size="sm" variant="outline" disabled={disabled || matching.every(({ granted }) => !granted)}
        onClick={() => batch(false)}>{search ? t('apps.tools.disableFiltered') : t('apps.tools.disableAll')}</Button>
    </div>
    <ul className="apps-tools" aria-label={t('apps.tools.listAria')}>
      {matching.map((tool) => (
        <li key={tool.name} className="apps-tool">
          <div className="min-w-0">
            <span className="break-all text-sm font-medium">{tool.name}</span>
            <p className="mt-1 break-words text-xs text-muted-foreground">{tool.description}</p>
            {tool.schemaChanged && <p role="status" className="mt-1 text-xs text-destructive">{t('apps.tools.schemaChanged')}</p>}
          </div>
          <button type="button" className="apps-badge cursor-pointer transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
            aria-label={t('apps.tools.toggleApprovalAria', { name: tool.name })} disabled={disabled}
            onClick={() => onChange({
              tools: [{ name: tool.name, granted: tool.granted, access: tool.access === 'read' ? 'write' : 'read' }],
            })}>{tool.access === 'read' ? t('apps.tools.readOnly') : t('apps.tools.writeApproval')}</button>
          <input type="checkbox" role="switch" className="grant-switch" aria-label={tool.name} checked={tool.granted}
            disabled={disabled} onChange={(event) => onChange({ tools: [{ name: tool.name, granted: event.currentTarget.checked }] })} />
        </li>
      ))}
    </ul>
    </>
  )
}

export function AppOAuth({ busy, authorization: controlledAuth, onAuthorizationChange, start, complete }: {
  busy: boolean
  authorization?: AppOauthStart
  onAuthorizationChange?: (next: AppOauthStart | undefined) => void
  start: () => Promise<{ value: AppOauthStart } | undefined>
  complete: (callbackUrl: string) => Promise<unknown>
}) {
  const { t } = useI18n()
  const field = useId()
  const [uncontrolledAuth, setUncontrolledAuth] = useState<AppOauthStart>()
  const authorization = onAuthorizationChange ? controlledAuth : uncontrolledAuth
  const setAuthorization = onAuthorizationChange ?? setUncontrolledAuth
  const [openFailed, setOpenFailed] = useState(false)
  return (
    <div className="apps-actions">
      <Button type="button" variant="outline" size="sm" disabled={busy}
        onClick={async () => {
          setOpenFailed(false)
          const response = await start()
          if (response) setAuthorization(response.value)
        }}>{t('apps.oauth.start')}</Button>
      {authorization && <div className="grid basis-full gap-2">
        <div className="apps-actions">
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => {
            setOpenFailed(false)
            void openExternalUrl(authorization.authorizeUrl).catch(() => setOpenFailed(true))
          }}>{t('apps.oauth.authorizeInBrowser')}</Button>
        </div>
        {openFailed && <p role="alert" className="apps-alert">{t('apps.oauth.openFailed')}</p>}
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
          <label htmlFor={field} className="text-sm">{t('apps.oauth.callbackLabel')}</label>
          <input id={field} name="callback" type="url" className="dot-field" autoComplete="off" maxLength={8192} required />
          <Button type="submit" size="sm" disabled={busy}>{t('apps.oauth.complete')}</Button>
        </form>
      </div>}
    </div>
  )
}
