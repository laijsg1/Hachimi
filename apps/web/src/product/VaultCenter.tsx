import { useState } from 'react'
import type { Connection } from '../framework/storage.ts'
import { Drawer } from '../framework/components/Drawer.tsx'
import { useVault } from '../framework/sync/use-vault.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { VaultEntriesPanel } from './VaultEntriesPanel.tsx'
import { VaultTemplatesPanel } from './VaultTemplatesPanel.tsx'

const states = { ready: '就绪', locked: '已锁定', unconfigured: '未配置' } as const

export function VaultCenter({ connection, connected, onClose }: { connection: Connection; connected: boolean; onClose: () => void }) {
  const model = useVault(connection, connected)
  const [tab, setTab] = useState<'login' | 'api_credential'>('login')
  const data = model.data
  const status = data?.status
  const credentials = data?.entries?.filter(({ kind }) => kind === tab) ?? []

  return <Drawer title="保险库" side="right" wide onClose={onClose}>
    <div className="apps-panel px-5 pb-6">
      {!connected ? <p className="text-sm text-muted-foreground">连接网关后可管理保险库。</p> : <>
        <div className="apps-card vault-status">
          <div role="status" className="grid min-w-0 gap-1 text-sm">
            {status ? <><span className="font-semibold">{states[status.status]}</span>
              {status.currentKeyId && <span className="break-all text-xs text-muted-foreground">密钥标识 {status.currentKeyId}</span>}</>
              : <span>{model.busy ? '正在读取保险库…' : '状态暂不可用'}</span>}
          </div>
          <Button type="button" variant="outline" size="sm" disabled={model.busy} onClick={() => void model.run()}>刷新保险库</Button>
        </div>
        {status?.status === 'locked' && <p role="alert" className="apps-alert">保险库已锁定（vault_locked）。恢复网关密钥后刷新保险库；确认密钥丢失时，由运维重置并重新录入。</p>}
        {status?.status === 'unconfigured' && <p className="text-sm text-muted-foreground">请由运维配置网关保险库密钥。</p>}
        {model.error && <p role="alert" className="apps-alert">{model.error}</p>}
        {status?.status === 'ready' && <>
          <div className="flex flex-wrap gap-1" role="group" aria-label="保险库类型">
            <Button type="button" size="sm" variant={tab === 'login' ? 'secondary' : 'ghost'} aria-pressed={tab === 'login'}
              onClick={() => setTab('login')}>登录凭据（只写保管）</Button>
            <Button type="button" size="sm" variant={tab === 'api_credential' ? 'secondary' : 'ghost'} aria-pressed={tab === 'api_credential'}
              onClick={() => setTab('api_credential')}>API 凭据与操作模板</Button>
          </div>
          <VaultEntriesPanel key={tab} kind={tab} entries={credentials} model={model} />
          {tab === 'api_credential' && data?.templates && data.budget && <>
            <label className="grid gap-1 text-xs text-muted-foreground">
              #1530 工具定义预算 {data.budget.bytes.toLocaleString()} / {data.budget.limit.toLocaleString()} 字节
              <meter className="apps-budget-meter" max={data.budget.limit} value={data.budget.bytes} />
            </label>
            <VaultTemplatesPanel entries={credentials} templates={data.templates} model={model} />
          </>}
        </>}
      </>}
    </div>
  </Drawer>
}
