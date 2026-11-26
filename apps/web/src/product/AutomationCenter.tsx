import { useId, useState } from 'react'
import { Drawer } from '../framework/components/Drawer.tsx'
import type { Connection } from '../framework/storage.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { HeartbeatPanel } from './HeartbeatPanel.tsx'
import { RemindersDrawer } from './RemindersDrawer.tsx'
import { RoutinesPanel } from './RoutinesPanel.tsx'

const tabs = ['定时提醒', '自动化例程', 'Heartbeat 巡检']

export function AutomationCenter({ connection, connected, sessionId, routinesRevision, heartbeatRevision, onClose }: {
  connection: Connection
  connected: boolean
  sessionId: string | null
  routinesRevision: number
  heartbeatRevision: number
  onClose: () => void
}) {
  const [selected, setSelected] = useState(0)
  const id = useId()
  const panel = id + '-panel'
  return (
    <Drawer title="自动化" side="right" wide onClose={onClose}>
      <div className="mx-auto max-w-2xl space-y-5 px-5 pb-6">
        <div className="grid grid-cols-3 gap-1 rounded-xl bg-muted p-1" role="tablist" aria-label="自动化功能"
          onKeyDown={(event) => {
            const next = event.key === 'ArrowRight' ? (selected + 1) % tabs.length
              : event.key === 'ArrowLeft' ? (selected + tabs.length - 1) % tabs.length
              : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : undefined
            if (next === undefined) return
            event.preventDefault()
            setSelected(next)
            event.currentTarget.querySelectorAll('button')[next]?.focus()
          }}>
          {tabs.map((tab, index) => (
            <Button key={tab} id={id + index} type="button" role="tab" aria-selected={selected === index}
              aria-controls={panel} tabIndex={selected === index ? 0 : -1}
              variant={selected === index ? 'outline' : 'ghost'} className="h-11 px-1 text-xs sm:text-sm"
              onClick={() => setSelected(index)}>{tab}</Button>
          ))}
        </div>
        <section id={panel} role="tabpanel" aria-labelledby={id + selected}>
          {!connected ? <p className="text-sm text-muted-foreground">连接网关后可管理自动化。</p>
            : selected === 0 ? <RemindersDrawer connection={connection} sessionId={sessionId} />
            : selected === 1 ? <RoutinesPanel connection={connection} revision={routinesRevision} />
            : <HeartbeatPanel connection={connection} revision={heartbeatRevision} />}
        </section>
      </div>
    </Drawer>
  )
}
