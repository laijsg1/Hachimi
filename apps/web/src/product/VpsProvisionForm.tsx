import { useState } from 'react'
import { desktopRuntime } from '../framework/native/desktop-runtime.ts'
import { useVpsProvision } from '../framework/sync/use-vps-provision.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

export function VpsProvisionForm({ deviceName, setDeviceName, pair }: {
  deviceName: string
  setDeviceName: (name: string) => void
  pair: (bundle: string) => Promise<string | null>
}) {
  const [host, setHost] = useState('')
  const [user, setUser] = useState('ubuntu')
  const [port, setPort] = useState('22')
  const [keyPath, setKeyPath] = useState('')
  const { feedback, setFeedback, stage, submit } = useVpsProvision(pair)
  const desktop = desktopRuntime()
  const picker = desktop.pickSshKey

  return (
    <form className="settings-group" onSubmit={(event) => { event.preventDefault(); void submit({ host: host.trim(), user: user.trim(), port: Number(port), keyPath }) }}>
      <fieldset disabled={stage !== null} className="settings-row flex-col items-stretch!">
        <label className="grid min-w-0 gap-2">
          VPS IP / 主机
          <input className="dot-field w-full" value={host} onChange={(event) => setHost(event.currentTarget.value)}
            required autoCapitalize="none" spellCheck={false} placeholder="203.0.113.10" />
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className="grid min-w-0 gap-2">
            SSH 用户名
            <input className="dot-field w-full" value={user} onChange={(event) => setUser(event.currentTarget.value)}
              required autoCapitalize="none" spellCheck={false} />
          </label>
          <label className="grid min-w-0 gap-2">
            SSH 端口
            <input className="dot-field w-full" type="number" min={1} max={65535} required value={port}
              onChange={(event) => setPort(event.currentTarget.value)} />
          </label>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid min-w-0 flex-1 gap-2">
            SSH 密钥路径
            <input className="dot-field w-full" value={keyPath} onChange={(event) => setKeyPath(event.currentTarget.value)}
              required autoCapitalize="none" spellCheck={false} placeholder="~/.ssh/vps.pem" />
          </label>
          {desktop.isDesktop && picker && <Button type="button" variant="secondary"
            onClick={() => void picker().then((path) => { if (path) setKeyPath(path) }, () => setFeedback('无法打开文件选择器'))}>
            选择文件
          </Button>}
        </div>
        <label className="grid min-w-0 gap-2">
          设备名称
          <input className="dot-field w-full" value={deviceName} onChange={(event) => setDeviceName(event.currentTarget.value)} />
        </label>
      </fieldset>
      <div className="settings-row flex-wrap">
        {stage && <p role="status" className="text-muted-foreground">{stage}</p>}
        {feedback && <p role="alert" className="text-destructive">{feedback}</p>}
        <Button type="submit" className="ml-auto rounded-full" disabled={stage !== null}>自动配置并连接</Button>
      </div>
    </form>
  )
}
