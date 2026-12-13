import { useId, useRef, useState } from 'react'
import { useScrollIntoView } from '../framework/components/use-scroll-into-view.ts'
import { vaultEntryCreateSchema, vaultEntryPatchSchema } from '@hachimi/protocol'
import type { VaultEntry, VaultEntryCreate, VaultEntryPatch } from '@hachimi/protocol'
import { useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import type { VaultModel } from '../framework/sync/use-vault.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { PixelEmpty } from './pixel-art/PixelArt.tsx'

function formText(data: FormData, name: string) {
  return String(data.get(name) ?? '')
}

type EntryField = 'label' | 'siteOrigin' | 'username' | 'password' | 'totpSeed' | 'secret'

const fieldErrorKeys: Record<EntryField, MessageKey> = {
  label: 'vault.error.labelInvalid',
  siteOrigin: 'vault.error.siteOriginInvalid',
  username: 'vault.error.usernameInvalid',
  password: 'vault.error.passwordInvalid',
  totpSeed: 'vault.error.totpSeedInvalid',
  secret: 'vault.error.secretInvalid',
}

const codeToField: Readonly<Record<string, EntryField>> = {
  vault_entry_label_invalid: 'label',
  vault_entry_site_origin_invalid: 'siteOrigin',
  vault_entry_username_invalid: 'username',
  vault_entry_password_invalid: 'password',
  vault_entry_totp_seed_invalid: 'totpSeed',
  vault_entry_secret_invalid: 'secret',
}

export function VaultEntriesPanel({ kind, entries, model }: { kind: VaultEntry['kind']; entries: VaultEntry[]; model: VaultModel }) {
  const { t } = useI18n()
  const panelRef = useRef<HTMLElement>(null)
  return <section ref={panelRef} tabIndex={-1} className="grid gap-3 outline-none" aria-label={kind === 'login' ? t('vault.tab.login') : t('vault.entries.apiAria')}>
    <p className="justify-self-start apps-badge">{t('vault.entries.writeOnlyBadge')}</p>
    <EntryForm kind={kind} model={model} />
    {kind === 'login' && entries.length === 0 && <PixelEmpty name="focus">{t('vault.entries.emptyLogin')}</PixelEmpty>}
    {entries.map((entry) => <EntryCard key={entry.id} entry={entry} model={model} onFocusFallback={() => panelRef.current?.focus({ preventScroll: true })} />)}
  </section>
}

function EntryCard({ entry, model, onFocusFallback }: { entry: VaultEntry; model: VaultModel; onFocusFallback: () => void }) {
  const { t, formatDateTime } = useI18n()
  const [editing, setEditing] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const cardRef = useRef<HTMLElement>(null)
  const confirmBtnRef = useScrollIntoView<HTMLButtonElement>(confirming)

  async function confirmDelete() {
    const hadFocus = Boolean(cardRef.current?.contains(document.activeElement))
    const result = await model.run((api) => api.deleteEntry(entry.id))
    if (result.ok && hadFocus && (!document.activeElement || document.activeElement === document.body || cardRef.current?.contains(document.activeElement))) {
      requestAnimationFrame(onFocusFallback)
    }
  }

  return <section ref={cardRef} className="apps-card" aria-label={entry.label}>
    <h3 className="break-all text-sm font-semibold">{entry.label}</h3>
    {entry.kind === 'login' && <p className="break-all text-xs text-muted-foreground">
      {[entry.username, entry.siteOrigin, entry.hasTotp ? t('vault.entries.totpSaved') : t('vault.entries.totpMissing')].filter(Boolean).join(' · ')}
    </p>}
    <p className="text-xs text-muted-foreground">
      {t('vault.entries.versionMeta', {
        version: entry.version,
        time: formatDateTime(entry.updatedAtMs, { preset: 'medium-medium-24h' }),
      })}
    </p>
    <div className="apps-actions">
      <Button type="button" variant="outline" size="sm" aria-expanded={editing} disabled={model.busy}
        onClick={() => { setEditing(!editing); setConfirming(false) }}>{t('vault.entries.editRotate')}</Button>
      <Button type="button" variant="ghost" className="text-destructive" size="sm" aria-expanded={confirming} disabled={model.busy}
        onClick={() => { setConfirming(!confirming); setEditing(false) }}>{t('vault.entries.delete')}</Button>
    </div>
    {editing && <EntryForm key={entry.version} kind={entry.kind} model={model} entry={entry} done={() => setEditing(false)} />}
    {confirming && <div className="grid gap-2">
      <p className="text-xs text-muted-foreground">{entry.kind === 'api_credential' ? t('vault.entries.confirmDeleteApiHint') : t('vault.entries.confirmDeleteLoginHint')}</p>
      <div className="apps-actions">
        <Button type="button" variant="ghost" size="sm" disabled={model.busy} onClick={() => setConfirming(false)}>{t('common.cancel')}</Button>
        <Button ref={confirmBtnRef} type="button" variant="destructive" size="sm" disabled={model.busy}
          onClick={() => void confirmDelete()}>{t('vault.entries.confirmDelete')}</Button>
      </div>
    </div>}
  </section>
}

function EntryForm({ kind, model, entry, done }: { kind: VaultEntry['kind']; model: VaultModel; entry?: VaultEntry; done?: () => void }) {
  const { t } = useI18n()
  const baseId = useId()
  const login = kind === 'login'
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<EntryField, string>>>({})

  function clearError(field: EntryField) {
    if (fieldErrors[field]) setFieldErrors((prev) => ({ ...prev, [field]: undefined }))
  }

  function focusField(form: HTMLFormElement, field: EntryField) {
    const element = form.elements.namedItem(field)
    if (element instanceof HTMLElement) element.focus()
  }

  function fieldProps(field: EntryField) {
    const message = fieldErrors[field]
    return {
      'aria-invalid': Boolean(message) || undefined,
      'aria-describedby': message ? baseId + '-' + field + '-err' : undefined,
      onChange: () => clearError(field),
    }
  }

  function renderError(field: EntryField) {
    const message = fieldErrors[field]
    if (!message) return null
    return <p id={baseId + '-' + field + '-err'} role="alert" className="text-xs text-destructive">{message}</p>
  }

  return <form className={entry ? 'grid gap-2' : 'apps-card'} autoComplete="off" onSubmit={async (event) => {
    event.preventDefault()
    setFieldErrors({})
    const form = event.currentTarget
    const fields = new FormData(form)
    const label = formText(fields, 'label')
    const siteOrigin = formText(fields, 'siteOrigin').trim()
    const username = formText(fields, 'username')
    const password = formText(fields, 'password')
    const seed = formText(fields, 'totpSeed')
    const secret = formText(fields, 'secret')

    if (entry) {
      const totpSeed = fields.has('clearTotp') ? null : seed || undefined
      const rawPatch: VaultEntryPatch = login
        ? { label, siteOrigin: siteOrigin || null, username, password: password || undefined, totpSeed }
        : { label, secret: secret || undefined }
      const parsed = vaultEntryPatchSchema.safeParse(rawPatch)
      if (!parsed.success) {
        const nextErrors: Partial<Record<EntryField, string>> = {}
        let firstField: EntryField | undefined
        for (const issue of parsed.error.issues) {
          const key = typeof issue.path[0] === 'string' && Object.hasOwn(fieldErrorKeys, issue.path[0])
            ? (issue.path[0] as EntryField) : undefined
          if (key && !nextErrors[key]) {
            nextErrors[key] = t(fieldErrorKeys[key])
            firstField ??= key
          }
        }
        setFieldErrors(nextErrors)
        if (firstField) focusField(form, firstField)
        return
      }
      const res = await model.run((api) => api.patchEntry(entry.id, parsed.data))
      if (res.ok) {
        form.reset()
        done?.()
      } else if (res.code && Object.hasOwn(codeToField, res.code)) {
        const failedField = codeToField[res.code]!
        setFieldErrors({ [failedField]: t(fieldErrorKeys[failedField]) })
        focusField(form, failedField)
      }
    } else {
      const rawInput: VaultEntryCreate = login
        ? { kind, label, siteOrigin: siteOrigin || undefined, username, password, totpSeed: seed || undefined }
        : { kind, label, secret }
      const parsed = vaultEntryCreateSchema.safeParse(rawInput)
      if (!parsed.success) {
        const nextErrors: Partial<Record<EntryField, string>> = {}
        let firstField: EntryField | undefined
        for (const issue of parsed.error.issues) {
          const key = typeof issue.path[0] === 'string' && Object.hasOwn(fieldErrorKeys, issue.path[0])
            ? (issue.path[0] as EntryField) : undefined
          if (key && !nextErrors[key]) {
            nextErrors[key] = t(fieldErrorKeys[key])
            firstField ??= key
          }
        }
        setFieldErrors(nextErrors)
        if (firstField) focusField(form, firstField)
        return
      }
      const res = await model.run((api) => api.createEntry(parsed.data))
      if (res.ok) {
        form.reset()
      } else if (res.code && Object.hasOwn(codeToField, res.code)) {
        const failedField = codeToField[res.code]!
        setFieldErrors({ [failedField]: t(fieldErrorKeys[failedField]) })
        focusField(form, failedField)
      }
    }
  }}>
    <div className="vault-field-group grid gap-1">
      <label className="vault-field">{t('vault.entries.label')}<input className="dot-field" name="label" defaultValue={entry?.label} maxLength={160} required {...fieldProps('label')} /></label>
      {renderError('label')}
    </div>
    {login ? <>
      <div className="vault-field-group grid gap-1">
        <label className="vault-field">{t('vault.entries.siteOrigin')}<input className="dot-field" name="siteOrigin" defaultValue={entry?.siteOrigin}
          type="text" inputMode="url" maxLength={2048} placeholder="https://example.com" {...fieldProps('siteOrigin')} /></label>
        {renderError('siteOrigin')}
      </div>
      <div className="vault-field-group grid gap-1">
        <label className="vault-field">{t('vault.entries.username')}<input className="dot-field" name="username" defaultValue={entry?.username} maxLength={320} required {...fieldProps('username')} /></label>
        {renderError('username')}
      </div>
      <div className="vault-field-group grid gap-1">
        <label className="vault-field">{entry ? t('vault.entries.newPassword') : t('vault.entries.password')}<input className="dot-field" type="password" name="password"
          autoComplete="new-password" maxLength={8192} required={!entry} {...fieldProps('password')} /></label>
        {renderError('password')}
      </div>
      <div className="vault-field-group grid gap-1">
        <label className="vault-field">{t('vault.entries.totpSeed')}<input className="dot-field" type="password" name="totpSeed"
          autoComplete="new-password" maxLength={256} {...fieldProps('totpSeed')} /></label>
        {renderError('totpSeed')}
      </div>
      {entry?.hasTotp && <label className="flex gap-2 text-sm"><input type="checkbox" name="clearTotp" />{t('vault.entries.clearTotp')}</label>}
    </> : <div className="vault-field-group grid gap-1">
      <label className="vault-field">{entry ? t('vault.entries.newApiKey') : t('vault.entries.apiKey')}<input className="dot-field" type="password" name="secret"
        autoComplete="new-password" maxLength={8192} required={!entry} {...fieldProps('secret')} /></label>
      {renderError('secret')}
    </div>}
    <Button type="submit" size="sm" disabled={model.busy}>{entry ? t('vault.entries.saveChanges') : login ? t('vault.entries.saveLogin') : t('vault.entries.saveApi')}</Button>
  </form>
}
