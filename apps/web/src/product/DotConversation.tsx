import { useMemo, useState } from 'react'
import { Menu, Monitor } from 'lucide-react'
import type { TurnV2 } from '@hachimi/protocol'
import { Drawer } from '../framework/components/Drawer.tsx'
import { useTheme } from '../framework/components/use-theme.ts'
import { useAppViewport } from '../framework/components/viewport.ts'
import { useAttachmentDraft } from '../framework/sync/use-attachments.ts'
import { conversationActions, useConversation } from '../framework/sync/use-conversation.ts'
import { useDesktopScreen } from '../framework/sync/use-desktop-screen.ts'
import { useVoice } from '../framework/voice/use-voice.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { ActiveTasks, taskTitle } from './ActiveTasks.tsx'
import { CloudDesktopPane } from './CloudDesktopPane.tsx'
import { ConnectionSettings, connectionLabels } from './ConnectionSettings.tsx'
import { DotThread, DotWelcome } from './DotThread.tsx'
import { MemoryCenter } from './MemoryCenter.tsx'
import { NavigationRail } from './NavigationRail.tsx'
import type { Destination } from './NavigationRail.tsx'
import { PermissionCard } from './PermissionCard.tsx'
import { RemindersDrawer } from './RemindersDrawer.tsx'
import { WorkbenchComposer } from './WorkbenchComposer.tsx'

export function DotConversation() {
  const view = useConversation()
  useTheme(view.preferences.theme)
  return <Workbench key={view.gatewayVersion} view={view} />
}

function Workbench({ view }: { view: ReturnType<typeof useConversation> }) {
  const { desktop, height } = useAppViewport()
  const {
    preferences, status, capabilities, session, activeTasks, activeTasksTotal, dots, receipts, permissions,
    messages, oldestLoadedSeq, viewingHistory, paging, gatewayVersion, primaryRoute, config, error, submitting,
  } = view
  const connected = status === 'connected'
  const desktopEnabled = Boolean(capabilities?.desktopEnabled)
  const attachmentsEnabled = Boolean(capabilities?.attachmentsEnabled)
  const screen = useDesktopScreen(preferences, desktopEnabled)
  type Overlay = Exclude<Destination, 'conversation'> | 'menu' | null
  const [overlay, setOverlay] = useState<{ drawer: Overlay; route: number }>({ drawer: null, route: primaryRoute })
  const drawer = overlay.route === primaryRoute ? overlay.drawer : null
  const setDrawer = (drawer: Overlay) => setOverlay({ drawer, route: primaryRoute })
  const [draft, setDraft] = useState('')
  const attachments = useAttachmentDraft(gatewayVersion)
  const voice = useVoice((text) => setDraft((current) =>
    (current + (current && !/\s$/u.test(current) ? ' ' : '') + text).slice(0, 32768)))
  const messageIndex = useMemo(() => new Map(messages.map((message) => [message.id, message])), [messages])
  const titles = new Map(activeTasks.map((task) => [task.id, taskTitle(task, messageIndex)]))
  const close = () => setDrawer(null)

  async function send(text: string) {
    voice.cancel()
    const sentSlots = attachmentsEnabled ? attachments.slots.filter(({ attachment }) => Boolean(attachment)) : []
    const attachmentIds = sentSlots.flatMap(({ attachment }) => attachment ? [attachment.id] : [])
    const sent = await conversationActions.send({ text: text || undefined, attachmentIds })
    if (sent) {
      setDraft((current) => current.trim() === text ? '' : current)
      sentSlots.forEach(({ id }) => attachments.remove(id))
    }
  }

  function taskAction(task: TurnV2, instruction?: string) {
    voice.cancel()
    return conversationActions.stop(task, instruction)
  }

  function navigate(destination: Destination) {
    if (destination === 'conversation') {
      conversationActions.openPrimary()
      close()
    } else setDrawer(destination)
  }

  return (
    <div className="dot-shell flex overflow-hidden" style={{ height }}>
      {desktop && (
        <NavigationRail expanded={preferences.railExpanded} onExpand={conversationActions.toggleRail} onSelect={navigate} />
      )}
      {!desktop && drawer === 'menu' && (
        <Drawer title="Hachimi" side="left" onClose={close}>
          <NavigationRail expanded onSelect={navigate} />
        </Drawer>
      )}
      {drawer === 'settings' && <ConnectionSettings onClose={close} />}
      {drawer === 'automation' && (connected ? (
        <RemindersDrawer connection={preferences} sessionId={session?.id ?? null} onClose={close} />
      ) : <Drawer title="自动化" side="right" onClose={close}>
        <p className="px-5 text-sm text-muted-foreground">连接网关后可管理提醒。</p>
      </Drawer>)}
      {drawer === 'memory' && <MemoryCenter enabled={Boolean(capabilities?.memoryEnabled)} onClose={close} />}
      {drawer === 'apps' && <Drawer title="应用" side="right" onClose={close}>
        <p className="px-5 text-sm text-muted-foreground">远程 MCP 和 Composio 应用将在 Phase 2B 接入。</p>
      </Drawer>}
      {drawer === 'vault' && <Drawer title="保险库" side="right" onClose={close}>
        <p className="px-5 text-sm text-muted-foreground">仅写入凭据保险库将在 Phase 3A 接入。</p>
      </Drawer>}
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="dot-header flex min-h-15 shrink-0 items-center justify-between gap-2 px-3 md:px-5">
          <div className="flex min-w-0 items-center gap-2">
            {!desktop && (
              <Button type="button" variant="ghost" size="icon" className="workbench-icon"
                aria-label="打开导航" onClick={() => setDrawer('menu')}><Menu aria-hidden="true" /></Button>
            )}
            <span className="text-base font-semibold">Hachimi</span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button type="button" variant="ghost" className="workbench-icon gap-2 rounded-full px-3 text-muted-foreground"
              aria-label={'连接设置，' + connectionLabels[status]} title={connectionLabels[status]}
              onClick={() => setDrawer('settings')}>
              <span className="dot-connection size-2 rounded-full" data-status={status} aria-hidden="true" />
              {desktop && <span>{connectionLabels[status]}</span>}
            </Button>
            {desktopEnabled && (
              <Button type="button" variant="ghost" size="icon" className="workbench-icon" title="云电脑"
                aria-label="云电脑" aria-expanded={screen.opened} disabled={screen.busy} onClick={screen.toggle}>
                <Monitor aria-hidden="true" />
              </Button>
            )}
          </div>
        </header>
        {activeTasks.length > 0 &&
          <ActiveTasks tasks={activeTasks} total={activeTasksTotal} connected={connected} dots={dots} titles={titles}
            messages={messageIndex} onAction={taskAction} />}
        {messages.length || permissions.length || receipts.length ? (
          <DotThread messages={messages} version={gatewayVersion} oldest={oldestLoadedSeq} pending={permissions.length} route={primaryRoute} connected={connected}
            viewingHistory={viewingHistory} paging={paging} speak={voice.speak} stopSpeaking={voice.stopSpeaking}>
            {(permissions.length > 0 || receipts.some(({ status }) => status === 'dispatched_unknown')) && (
              <div className="mt-5 space-y-3">
                {permissions.map((permission) => (
                  <PermissionCard key={permission.id} title={titles.get(permission.turnId) ?? '任务 ' + permission.turnId.slice(0, 8)}
                    permission={permission} connected={connected}
                    onResolve={async (decision) => { await conversationActions.resolve(permission.id, decision) }} />
                ))}
                {receipts.filter(({ status }) => status === 'dispatched_unknown').map((receipt) => (
                  <p key={receipt.id} className="dot-notice px-4 py-2 text-sm">
                    外部操作结果待核对 · {receipt.targetSummary ?? titles.get(receipt.turnId) ?? '任务 ' + receipt.turnId.slice(0, 8)}
                  </p>
                ))}
              </div>
            )}
          </DotThread>
        ) : <DotWelcome onSuggestion={setDraft} />}
        <footer className="mx-auto w-full max-w-3xl shrink-0 px-3 md:px-7">
          {error && <p role="alert" className="mb-2 px-2 text-sm text-destructive">{error}</p>}
          <WorkbenchComposer draft={draft} setDraft={setDraft} attachments={attachments} attachmentsEnabled={attachmentsEnabled}
            voice={voice} voiceEnabled={Boolean(capabilities?.voiceBrowserHint)} config={config}
            disabled={!connected || submitting} onSend={(text) => void send(text)} />
        </footer>
      </main>
      {desktopEnabled && screen.opened && <CloudDesktopPane desktop={desktop} screen={screen} />}
    </div>
  )
}
