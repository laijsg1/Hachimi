import { useState } from 'react'
import type { DesktopMode } from '@hachimi/protocol'
import { Drawer } from '../framework/components/Drawer.tsx'
import { VncCanvas } from '../framework/components/VncCanvas.tsx'
import type { Connection } from '../framework/storage.ts'
import { openDesktop, releaseDesktop } from '../framework/sync/desktop-connection.ts'
import { GatewayError } from '../framework/sync/gateway-api.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

export function CloudDesktopDrawer({ connection, onClose }: { connection: Connection; onClose: () => void }) {
  const [screen, setScreen] = useState<{ url: string; mode: DesktopMode }>()
  const [ownsControl, setOwnsControl] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function change(mode?: DesktopMode, close = false) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      if (ownsControl) {
        await releaseDesktop(connection)
        setOwnsControl(false)
      }
      setScreen(undefined)
      if (mode) {
        if (mode === 'takeover') setOwnsControl(true)
        setScreen({ url: await openDesktop(connection, mode), mode })
      }
      if (close) onClose()
    } catch (failure) {
      if (failure instanceof GatewayError && failure.status === 409) {
        setOwnsControl(false)
        setError('云电脑正由其他设备或任务控制')
      } else setError('云电脑请求失败，请重试')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Drawer title="云电脑" side="right" wide onClose={() => { void change(undefined, true) }}>
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex flex-wrap gap-1 p-3">
          <Button variant="ghost" disabled={busy} aria-pressed={screen?.mode === 'view'}
            onClick={() => { void change('view') }}>只读围观</Button>
          <Button variant="ghost" disabled={busy} aria-pressed={screen?.mode === 'takeover'}
            onClick={() => { void change('takeover') }}>接管操作</Button>
          <Button variant="ghost" disabled={busy || !ownsControl}
            onClick={() => { void change() }}>交还控制</Button>
        </div>
        {error && <p role="alert" className="px-4 pb-2 text-sm text-destructive">{error}</p>}
        {screen && <VncCanvas key={screen.url} url={screen.url} viewOnly={screen.mode === 'view'} />}
      </div>
    </Drawer>
  )
}
