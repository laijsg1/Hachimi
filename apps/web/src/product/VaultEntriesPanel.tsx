import { useState } from 'react'
import type { VaultEntry, VaultEntryCreate, VaultEntryPatch } from '@hachimi/protocol'
import { useI18n } from '../framework/i18n/index.ts'
import type { VaultModel } from '../framework/sync/use-vault.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { PixelEmpty } from './pixel-art/PixelArt.tsx'

function formText(data: FormData, name: string) {
  return String(data.get(name) ?? '')
}

export function VaultEntriesPanel({ kind, entries, model }: { kind: VaultEntry['kind']; entries: VaultEntry[]; model: VaultModel }) {
  const { t } = useI18n()
  return <section className="grid gap-3" aria-label={kind === 'login' ? t('vault.tab.login') : t('vault.entries.apiAria')}>
    <p className="justify-self-start apps-badge">{t('vault.entries.writeOnlyBadge')}</p>
    <EntryForm kind={kind} model={model} />
    {kind === 'login' && entries.length === 0 && <PixelEmpty name="focus">{t('vault.entries.emptyLogin')}</PixelEmpty>}
    {entries.map((entry) => <EntryCard key={entry.id} entry={entry} model={model} />)}
  </section>
}

function EntryCard({ entry, model }: { entry: VaultEntry; model: VaultModel }) {
  const { t, formatDateTime } = useI18n()
  const [editing, setEditing] = useState(false)
  const [confirming, setConfirming] = useState(false)
  return <section className="apps-card" aria-label={entry.label}>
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
      <Button type="button" variant="destructive" size="sm" disabled={model.busy}
        onClick={() => void model.run((api) => api.deleteEntry(entry.id))}>{t('vault.entries.confirmDelete')}</Button>
    </div>}
  </section>
}

function EntryForm({ kind, model, entry, done }: { kind: VaultEntry['kind']; model: VaultModel; entry?: VaultEntry; done?: () => void }) {
  const { t } = useI18n()
  const login = kind === 'login'
  return <form className={entry ? 'grid gap-2' : 'apps-card'} autoComplete="off" onSubmit={async (event) => {
    event.preventDefault()
    const form = event.currentTarget
    const fields = new FormData(form)
    const label = formText(fields, 'label')
    const siteOrigin = formText(fields, 'siteOrigin')
    const username = formText(fields, 'username')
    const password = formText(fields, 'password')
    const seed = formText(fields, 'totpSeed')
    const secret = formText(fields, 'secret')
    if (entry) {
      const totpSeed = fields.has('clearTotp') ? null : seed || undefined
      const patch: VaultEntryPatch = login
        ? { label, siteOrigin: siteOrigin || null, username, password: password || undefined, totpSeed }
        : { label, secret: secret || undefined }
      if (await model.run((api) => api.patchEntry(entry.id, patch))) {
        form.reset()
        done?.()
      }
    } else {
      const input: VaultEntryCreate = login ? { kind, label, siteOrigin: siteOrigin || undefined, username, password, totpSeed: seed || undefined }
        : { kind, label, secret }
      if (await model.run((api) => api.createEntry(input))) form.reset()
    }
  }}>
    <label className="vault-field">{t('vault.entries.label')}<input className="dot-field" name="label" defaultValue={entry?.label} maxLength={160} required /></label>
    {login ? <>
      <label className="vault-field">{t('vault.entries.siteOrigin')}<input className="dot-field" name="siteOrigin" defaultValue={entry?.siteOrigin}
        type="url" maxLength={2048} placeholder="https://example.com" /></label>
      <label className="vault-field">{t('vault.entries.username')}<input className="dot-field" name="username" defaultValue={entry?.username} maxLength={320} required /></label>
      <label className="vault-field">{entry ? t('vault.entries.newPassword') : t('vault.entries.password')}<input className="dot-field" type="password" name="password"
        autoComplete="new-password" maxLength={8192} required={!entry} /></label>
      <label className="vault-field">{t('vault.entries.totpSeed')}<input className="dot-field" type="password" name="totpSeed"
        autoComplete="new-password" maxLength={256} /></label>
      {entry?.hasTotp && <label className="flex gap-2 text-sm"><input type="checkbox" name="clearTotp" />{t('vault.entries.clearTotp')}</label>}
    </> : <label className="vault-field">{entry ? t('vault.entries.newApiKey') : t('vault.entries.apiKey')}<input className="dot-field" type="password" name="secret"
      autoComplete="new-password" maxLength={8192} required={!entry} /></label>}
    <Button type="submit" size="sm" disabled={model.busy}>{entry ? t('vault.entries.saveChanges') : login ? t('vault.entries.saveLogin') : t('vault.entries.saveApi')}</Button>
  </form>
}
