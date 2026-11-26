import { useState } from 'react'
import { vaultTemplateCreateSchema } from '@hachimi/protocol'
import type { VaultEntry, VaultTemplate } from '@hachimi/protocol'
import type { VaultModel } from '../framework/sync/use-vault.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { VaultParamEditor } from './VaultParamEditor.tsx'
import { PixelEmpty } from './pixel-art/PixelArt.tsx'

export function VaultTemplatesPanel({ entries, templates, model }: { entries: VaultEntry[]; templates: VaultTemplate[]; model: VaultModel }) {
  return <section className="grid gap-3" aria-label="固定操作模板">
    <h3 className="text-sm font-semibold">固定操作模板</h3>
    {entries.length ? <TemplateForm model={model} entries={entries} /> : <p className="text-sm text-muted-foreground">添加 API 凭据后可创建模板。</p>}
    {templates.length === 0 && <PixelEmpty name="focus">还没有固定操作模板</PixelEmpty>}
    {templates.map((template) => <TemplateCard key={template.id} template={template} model={model} entries={entries} />)}
  </section>
}

function TemplateCard({ template, model, entries }: { template: VaultTemplate; model: VaultModel; entries: VaultEntry[] }) {
  const [editing, setEditing] = useState(false)
  const [confirming, setConfirming] = useState(false)
  return <section className="apps-card" aria-label={template.label}>
    <header className="apps-card-heading">
      <h4 className="min-w-0 break-all text-sm font-semibold">{template.label}</h4>
      <span className="apps-badge">{template.granted ? '已授权' : '未授权'}</span>
    </header>
    <p className="break-all text-xs text-muted-foreground">{template.method} {template.origin}{template.pathTemplate}</p>
    <p className="break-all text-xs text-muted-foreground">vault_op_{template.name} · {entries.find(({ id }) => id === template.credentialId)?.label}</p>
    <div className="apps-actions">
      <Button type="button" size="sm" variant="outline" disabled={model.busy} role="switch" aria-checked={template.granted}
        onClick={() => void model.run((api) => api.grant(template.id, !template.granted))}>{template.granted ? '撤销 Broker 授权' : '授权给 Broker'}
        <span className="settings-switch" aria-hidden="true"><span /></span>
      </Button>
      <Button type="button" size="sm" variant="outline" disabled={model.busy} aria-expanded={editing}
        onClick={() => { setEditing(!editing); setConfirming(false) }}>编辑模板</Button>
      <Button type="button" size="sm" variant="ghost" className="text-destructive" disabled={model.busy} aria-expanded={confirming}
        onClick={() => { setConfirming(!confirming); setEditing(false) }}>删除模板</Button>
    </div>
    {editing && <TemplateForm key={template.version} model={model} entries={entries} template={template} done={() => setEditing(false)} />}
    {confirming && <Button type="button" size="sm" variant="destructive" disabled={model.busy}
      onClick={() => void model.run((api) => api.deleteTemplate(template.id))}>确认删除模板</Button>}
  </section>
}

function TemplateForm({ template, model, entries, done }: {
  template?: VaultTemplate; model: VaultModel; entries: VaultEntry[]; done?: () => void
}) {
  const [placement, setPlacement] = useState(template?.authPlacement ?? 'bearer_header')
  const [params, setParams] = useState<VaultTemplate['paramSpecs']>(template?.paramSpecs ?? [])
  const [error, setError] = useState('')
  return <form className={template ? 'grid gap-2' : 'apps-card'} onSubmit={async (event) => {
    event.preventDefault()
    setError('')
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
      setError('请检查工具名、HTTPS origin、路径参数、认证请求头与输出字段白名单。')
      return
    }
    const input = parsed.data
    const saved = await model.run((api) => template
      ? api.patchTemplate(template.id, { ...input, authHeaderName: input.authHeaderName ?? null })
      : api.createTemplate(input))
    if (!saved) return
    if (done) done()
    else {
      form.reset()
      setPlacement('bearer_header')
      setParams([])
    }
  }}>
    <label className="vault-field">绑定 API 凭据<select className="dot-field" name="credentialId" defaultValue={template?.credentialId} required>
      {entries.map(({ id, label }) => <option value={id} key={id}>{label}</option>)}
    </select></label>
    <div className="vault-form-grid">
      <label className="vault-field">模板标签<input className="dot-field" name="label" defaultValue={template?.label} maxLength={160} required /></label>
      <label className="vault-field">工具名称<input className="dot-field" name="name" defaultValue={template?.name} pattern="[a-z][a-z0-9_]{0,63}" required /></label>
      <label className="vault-field">目标 HTTPS origin<input className="dot-field" type="url" name="origin"
        placeholder="https://api.example.com" defaultValue={template?.origin} required /></label>
      <label className="vault-field">HTTP 方法<select className="dot-field" name="method" defaultValue={template?.method ?? 'GET'}>
        {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((method) => <option key={method}>{method}</option>)}
      </select></label>
    </div>
    <label className="vault-field">路径模板<input className="dot-field" name="pathTemplate" defaultValue={template?.pathTemplate}
      placeholder="/records/{recordId}" maxLength={512} required /></label>
    <label className="vault-field">工具说明<input className="dot-field" name="description" defaultValue={template?.description} maxLength={4096} required /></label>
    <label className="vault-field">认证方式<select className="dot-field" value={placement}
      onChange={(event) => setPlacement(event.target.value === 'custom_header' ? 'custom_header' : 'bearer_header')}>
      <option value="bearer_header">Authorization Bearer</option>
      <option value="custom_header">自定义请求头</option>
    </select></label>
    {placement === 'custom_header' && <label className="vault-field">认证请求头<input className="dot-field" name="authHeaderName"
      defaultValue={template?.authHeaderName} placeholder="x-api-key" required /></label>}
    <VaultParamEditor params={params} onChange={setParams} />
    <label className="vault-field">输出字段白名单（每行一个）<textarea className="dot-field min-h-20 resize-y py-2" name="outputFields"
      defaultValue={template?.outputFields.join('\n')} placeholder="data.id" maxLength={8192} required /></label>
    {error && <p className="apps-alert" role="alert">{error}</p>}
    <Button type="submit" size="sm" disabled={model.busy}>{template ? '保存模板变更' : '创建未授权模板'}</Button>
  </form>
}
