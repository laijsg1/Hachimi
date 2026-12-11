import { useRef, useState } from 'react'
import { useScrollIntoView } from '../framework/components/use-scroll-into-view.ts'
import { vaultTemplateCreateSchema } from '@hachimi/protocol'
import type { VaultEntry, VaultTemplate } from '@hachimi/protocol'
import { useI18n } from '../framework/i18n/index.ts'
import type { VaultModel } from '../framework/sync/use-vault.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { VaultParamEditor } from './VaultParamEditor.tsx'
import { PixelEmpty } from './pixel-art/PixelArt.tsx'

export function VaultTemplatesPanel({ entries, templates, model }: { entries: VaultEntry[]; templates: VaultTemplate[]; model: VaultModel }) {
  const { t } = useI18n()
  const panelRef = useRef<HTMLElement>(null)
  return <section ref={panelRef} tabIndex={-1} className="grid gap-3 outline-none" aria-label={t('vault.templates.title')}>
    <h3 className="text-sm font-semibold">{t('vault.templates.title')}</h3>
    {entries.length ? <TemplateForm model={model} entries={entries} /> : <p className="text-sm text-muted-foreground">{t('vault.templates.needApiEntry')}</p>}
    {templates.length === 0 && <PixelEmpty name="focus">{t('vault.templates.empty')}</PixelEmpty>}
    {templates.map((template) => <TemplateCard key={template.id} template={template} model={model} entries={entries} onFocusFallback={() => panelRef.current?.focus({ preventScroll: true })} />)}
  </section>
}

function TemplateCard({ template, model, entries, onFocusFallback }: { template: VaultTemplate; model: VaultModel; entries: VaultEntry[]; onFocusFallback: () => void }) {
  const { t } = useI18n()
  const [editing, setEditing] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const cardRef = useRef<HTMLElement>(null)
  const confirmBtnRef = useScrollIntoView<HTMLButtonElement>(confirming)

  async function confirmDelete() {
    const hadFocus = Boolean(cardRef.current?.contains(document.activeElement))
    const result = await model.run((api) => api.deleteTemplate(template.id))
    if (result.ok && hadFocus && (!document.activeElement || document.activeElement === document.body || cardRef.current?.contains(document.activeElement))) {
      requestAnimationFrame(onFocusFallback)
    }
  }

  return <section ref={cardRef} className="apps-card" aria-label={template.label}>
    <header className="apps-card-heading">
      <h4 className="min-w-0 break-all text-sm font-semibold">{template.label}</h4>
      <span className="apps-badge">{template.granted ? t('vault.templates.granted') : t('vault.templates.ungranted')}</span>
    </header>
    <p className="break-all text-xs text-muted-foreground">{template.method} {template.origin}{template.pathTemplate}</p>
    <p className="break-all text-xs text-muted-foreground">vault_op_{template.name} · {entries.find(({ id }) => id === template.credentialId)?.label}</p>
    <div className="apps-actions">
      <Button type="button" size="sm" variant="outline" disabled={model.busy} role="switch" aria-checked={template.granted}
        onClick={() => void model.run((api) => api.grant(template.id, !template.granted))}>{template.granted ? t('vault.templates.revokeBroker') : t('vault.templates.grantBroker')}
        <span className="settings-switch" aria-hidden="true"><span /></span>
      </Button>
      <Button type="button" size="sm" variant="outline" disabled={model.busy} aria-expanded={editing}
        onClick={() => { setEditing(!editing); setConfirming(false) }}>{t('vault.templates.edit')}</Button>
      <Button type="button" size="sm" variant="ghost" className="text-destructive" disabled={model.busy} aria-expanded={confirming}
        onClick={() => { setConfirming(!confirming); setEditing(false) }}>{t('vault.templates.delete')}</Button>
    </div>
    {editing && <TemplateForm key={template.version} model={model} entries={entries} template={template} done={() => setEditing(false)} />}
    {confirming && <div className="apps-actions">
      <Button type="button" size="sm" variant="ghost" disabled={model.busy} onClick={() => setConfirming(false)}>{t('common.cancel')}</Button>
      <Button ref={confirmBtnRef} type="button" size="sm" variant="destructive" disabled={model.busy}
        onClick={() => void confirmDelete()}>{t('vault.templates.confirmDelete')}</Button>
    </div>}
  </section>
}

function TemplateForm({ template, model, entries, done }: {
  template?: VaultTemplate; model: VaultModel; entries: VaultEntry[]; done?: () => void
}) {
  const { t } = useI18n()
  const [placement, setPlacement] = useState(template?.authPlacement ?? 'bearer_header')
  const [params, setParams] = useState<VaultTemplate['paramSpecs']>(template?.paramSpecs ?? [])
  const [validationError, setValidationError] = useState(false)
  return <form className={template ? 'grid gap-2' : 'apps-card'} onSubmit={async (event) => {
    event.preventDefault()
    setValidationError(false)
    const form = event.currentTarget
    const fields = new FormData(form)
    const text = (name: string) => String(fields.get(name) ?? '').trim()
    const parsed = vaultTemplateCreateSchema.safeParse({
      credentialId: text('credentialId'), name: text('name'), label: text('label'), description: text('description'),
      origin: text('origin'), method: text('method'), pathTemplate: text('pathTemplate'), authPlacement: placement,
      authHeaderName: placement === 'custom_header' ? text('authHeaderName') : undefined,
      paramSpecs: params, outputFields: text('outputFields').split(/\s+/u).filter(Boolean),
    })
    if (!parsed.success) {
      setValidationError(true)
      return
    }
    const input = parsed.data
    const saved = await model.run((api) => template
      ? api.patchTemplate(template.id, { ...input, authHeaderName: input.authHeaderName ?? null })
      : api.createTemplate(input))
    if (!saved.ok) return
    if (done) done()
    else {
      form.reset()
      setPlacement('bearer_header')
      setParams([])
    }
  }}>
    <label className="vault-field">{t('vault.templates.bindCredential')}<select className="dot-field" name="credentialId" defaultValue={template?.credentialId} required>
      {entries.map(({ id, label }) => <option value={id} key={id}>{label}</option>)}
    </select></label>
    <div className="vault-form-grid">
      <label className="vault-field">{t('vault.templates.label')}<input className="dot-field" name="label" defaultValue={template?.label} maxLength={160} required /></label>
      <label className="vault-field">{t('vault.templates.name')}<input className="dot-field" name="name" defaultValue={template?.name} pattern="[a-z][a-z0-9_]{0,63}" required /></label>
      <label className="vault-field">{t('vault.templates.origin')}<input className="dot-field" type="url" name="origin"
        placeholder="https://api.example.com" defaultValue={template?.origin} required /></label>
      <label className="vault-field">{t('vault.templates.method')}<select className="dot-field" name="method" defaultValue={template?.method ?? 'GET'}>
        {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((method) => <option key={method}>{method}</option>)}
      </select></label>
    </div>
    <label className="vault-field">{t('vault.templates.path')}<input className="dot-field" name="pathTemplate" defaultValue={template?.pathTemplate}
      placeholder="/records/{recordId}" maxLength={512} required /></label>
    <label className="vault-field">{t('vault.templates.description')}<input className="dot-field" name="description" defaultValue={template?.description} maxLength={4096} required /></label>
    <label className="vault-field">{t('vault.templates.authMethod')}<select className="dot-field" value={placement}
      onChange={(event) => setPlacement(event.target.value === 'custom_header' ? 'custom_header' : 'bearer_header')}>
      <option value="bearer_header">Authorization Bearer</option>
      <option value="custom_header">{t('vault.templates.customHeader')}</option>
    </select></label>
    {placement === 'custom_header' && <label className="vault-field">{t('vault.templates.authHeaderName')}<input className="dot-field" name="authHeaderName"
      defaultValue={template?.authHeaderName} placeholder="x-api-key" required /></label>}
    <VaultParamEditor params={params} onChange={setParams} />
    <label className="vault-field">{t('vault.templates.outputFields')}<textarea className="dot-field min-h-20 resize-y py-2" name="outputFields"
      defaultValue={template?.outputFields.join('\n')} placeholder="data.id" maxLength={8192} required /></label>
    {validationError && <p className="apps-alert" role="alert">{t('vault.templates.validationFailed')}</p>}
    <Button type="submit" size="sm" disabled={model.busy}>{template ? t('vault.templates.saveChanges') : t('vault.templates.create')}</Button>
  </form>
}
