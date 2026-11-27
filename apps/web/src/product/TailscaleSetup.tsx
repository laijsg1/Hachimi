import { useState } from 'react'
import type { TailscaleStatus } from '../framework/native/desktop-runtime.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

export function TailscaleSetup({ status }: { status: TailscaleStatus | null }) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  async function setup() {
    setPending(true)
    setError('')
    try { await conversationActions.setupTailscale() }
    catch (failure) { setError(typeof failure === 'string' ? failure : '无法启用 Tailscale') }
    finally { setPending(false) }
  }

  return (
    <div className="settings-row flex-wrap">
      <div className="grid min-w-0 flex-1 basis-40 gap-1">
        <span>Tailscale 远程连接</span>
        <p role={error || status?.status === 'error' ? 'alert' : 'status'} className="break-all text-xs text-muted-foreground">
          {pending ? '正在安装或配置 Tailscale' : error || (status?.httpsOrigin ?? status?.message ?? '启用后可从同一 Tailscale 网络连接')}
        </p>
      </div>
      {status?.status !== 'ready' && (
        status?.authUrl && !pending
          ? <Button type="button" variant="secondary" className="rounded-full"
            onClick={() => {
              if (status.authUrl) void conversationActions.openExternalUrl(status.authUrl).catch(() => setError('无法打开 Tailscale 授权页面'))
            }}>打开 Tailscale 授权</Button>
          : <Button type="button" variant="secondary" className="rounded-full" disabled={pending}
            onClick={() => void setup()}>一键启用 Tailscale 远程连接</Button>
      )}
    </div>
  )
}
