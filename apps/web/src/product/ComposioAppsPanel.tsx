import type { AppsModel } from '../framework/sync/use-apps.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { AppOAuth, AppStatus, ToolGrants } from './AppConnectorControls.tsx'
import { PixelEmpty } from './pixel-art/PixelArt.tsx'

export function ComposioAppsPanel({ model }: { model: AppsModel }) {
  const data = model.data?.composio
  if (!data) return null
  const { configured, keyLast4Hint, catalogUnlocked, firstToolkit, accounts } = data
  return (
    <>
      <form className="apps-card" autoComplete="off" onSubmit={async (event) => {
        event.preventDefault()
        const form = event.currentTarget
        const key = String(new FormData(form).get('key') ?? '').trim()
        if (await model.run((api) => api.setKey(key))) form.reset()
      }}>
        {configured && <p role="status" className="text-sm">项目密钥已保存 · 尾号 {keyLast4Hint}</p>}
        <label className="grid gap-2 text-sm font-medium">
          Composio 项目密钥
          <input className="dot-field" type="password" name="key" placeholder="ak_…" autoComplete="new-password"
            pattern="ak_[A-Za-z0-9_\-]{8,256}" required />
        </label>
        <div className="apps-actions">
          <Button type="submit" size="sm" disabled={model.busy}>保存密钥</Button>
          {configured && <Button type="button" variant="ghost" size="sm" disabled={model.busy}
            onClick={() => void model.run((api) => api.deleteKey())}>移除密钥</Button>}
        </div>
      </form>
      {accounts.length === 0 && <PixelEmpty name="box">还没有连接的 Composio 账号</PixelEmpty>}
      {configured && <>
        {!catalogUnlocked && <p className="text-sm text-muted-foreground">在 GitHub 完成一次读取仓库和一次经审批的新建议题，即可解锁工具目录。</p>}
        {(catalogUnlocked || !accounts.some(({ status }) => status !== 'reconnect_required')) &&
          <form className="apps-card" onSubmit={async (event) => {
            event.preventDefault()
            const form = event.currentTarget
            const data = new FormData(form)
            const label = String(data.get('label') ?? '').trim()
            const toolkit = catalogUnlocked ? String(data.get('toolkit') ?? '').trim().toLowerCase() : firstToolkit
            if (await model.run((api) => api.createAccount({ label, toolkit }))) form.reset()
          }}>
            <label className="grid gap-1 text-sm">账号标签
              <input className="dot-field" name="label" required maxLength={160} placeholder="工作 GitHub" />
            </label>
            {catalogUnlocked && <label className="grid gap-1 text-sm">工具包标识
              <input className="dot-field" name="toolkit" required defaultValue={firstToolkit} maxLength={64} />
            </label>}
            <Button type="submit" size="sm" disabled={model.busy}>添加账号</Button>
          </form>}
        {accounts.map(({ id, label, toolkit, status, tools }) => <section key={id} className="apps-card" aria-label={label}>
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
