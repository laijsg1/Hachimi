import { useState } from 'react'
import type { VaultEntry, VaultEntryCreate, VaultEntryPatch } from '@hachimi/protocol'
import type { VaultModel } from '../framework/sync/use-vault.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { PixelEmpty } from './pixel-art/PixelArt.tsx'

const vaultTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium', hour12: false })

function formText(data: FormData, name: string) {
  return String(data.get(name) ?? '')
}

function clearSecrets(form: HTMLFormElement) {
  for (const input of form.querySelectorAll<HTMLInputElement>('input[type=password]')) input.value = ''
}

export function VaultEntriesPanel({ kind, entries, model }: { kind: VaultEntry['kind']; entries: VaultEntry[]; model: VaultModel }) {
  return <section className="grid gap-3" aria-label={kind === 'login' ? '登录凭据' : 'API 凭据'}>
    <p className="justify-self-start apps-badge">只写保管 · 不提供明文/验证码读取</p>
    <EntryForm kind={kind} model={model} />
    {kind === 'login' && entries.length === 0 && <PixelEmpty name="focus">还没有登录凭据</PixelEmpty>}
    {entries.map((entry) => <EntryCard key={entry.id} entry={entry} model={model} />)}
  </section>
}

function EntryCard({ entry, model }: { entry: VaultEntry; model: VaultModel }) {
  const [editing, setEditing] = useState(false)
  const [confirming, setConfirming] = useState(false)
  return <section className="apps-card" aria-label={entry.label}>
    <h3 className="break-all text-sm font-semibold">{entry.label}</h3>
    {entry.kind === 'login' && <p className="break-all text-xs text-muted-foreground">
      {[entry.username, entry.siteOrigin, entry.hasTotp ? '已保存 TOTP 种子' : '未设置 TOTP'].filter(Boolean).join(' · ')}
    </p>}
    <p className="text-xs text-muted-foreground">凭据 v{entry.version} · {vaultTime.format(entry.updatedAtMs)}</p>
    <div className="apps-actions">
      <Button type="button" variant="outline" size="sm" aria-expanded={editing} disabled={model.busy}
        onClick={() => { setEditing(!editing); setConfirming(false) }}>编辑 / 轮换</Button>
      <Button type="button" variant="ghost" className="text-destructive" size="sm" aria-expanded={confirming} disabled={model.busy}
        onClick={() => { setConfirming(!confirming); setEditing(false) }}>删除凭据</Button>
    </div>
    {editing && <EntryForm key={entry.version} kind={entry.kind} model={model} entry={entry} done={() => setEditing(false)} />}
    {confirming && <div className="grid gap-2">
      <p className="text-xs text-muted-foreground">{entry.kind === 'api_credential' ? '删除凭据会移除关联模板并撤销授权。' : '删除凭据会移除登录密码和 TOTP 种子。'}</p>
      <Button type="button" variant="destructive" size="sm" disabled={model.busy}
        onClick={() => void model.run((api) => api.deleteEntry(entry.id))}>确认删除凭据</Button>
    </div>}
  </section>
}

function EntryForm({ kind, model, entry, done }: { kind: VaultEntry['kind']; model: VaultModel; entry?: VaultEntry; done?: () => void }) {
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
    clearSecrets(form)
    if (entry) {
      const totpSeed = fields.has('clearTotp') ? null : seed || undefined
      const patch: VaultEntryPatch = login
        ? { label, siteOrigin: siteOrigin || null, username, password: password || undefined, totpSeed }
        : { label, secret: secret || undefined }
      if (await model.run((api) => api.patchEntry(entry.id, patch))) done?.()
    } else {
      const input: VaultEntryCreate = login ? { kind, label, siteOrigin: siteOrigin || undefined, username, password, totpSeed: seed || undefined }
        : { kind, label, secret }
      if (await model.run((api) => api.createEntry(input))) form.reset()
    }
  }}>
    <label className="vault-field">凭据标签<input className="dot-field" name="label" defaultValue={entry?.label} maxLength={160} required /></label>
    {login ? <>
      <label className="vault-field">站点地址（可选）<input className="dot-field" name="siteOrigin" defaultValue={entry?.siteOrigin}
        type="url" maxLength={2048} placeholder="https://example.com" /></label>
      <label className="vault-field">用户名<input className="dot-field" name="username" defaultValue={entry?.username} maxLength={320} required /></label>
      <label className="vault-field">{entry ? '新登录密码（可选）' : '登录密码'}<input className="dot-field" type="password" name="password"
        autoComplete="new-password" maxLength={8192} required={!entry} /></label>
      <label className="vault-field">TOTP 种子（可选）<input className="dot-field" type="password" name="totpSeed"
        autoComplete="new-password" maxLength={256} /></label>
      {entry?.hasTotp && <label className="flex gap-2 text-sm"><input type="checkbox" name="clearTotp" />移除现有 TOTP 种子</label>}
    </> : <label className="vault-field">{entry ? '新 API 密钥（可选）' : 'API 密钥'}<input className="dot-field" type="password" name="secret"
      autoComplete="new-password" maxLength={8192} required={!entry} /></label>}
    <Button type="submit" size="sm" disabled={model.busy}>{entry ? '保存凭据变更' : login ? '保存登录凭据' : '保存 API 凭据'}</Button>
  </form>
}
