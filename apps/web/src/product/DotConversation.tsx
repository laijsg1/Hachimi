import { useMemo, useState } from 'react'
import { Monitor } from 'lucide-react'
import type { TurnV2 } from '@hachimi/protocol'
import { useTheme } from '../framework/components/use-theme.ts'
import { useAppViewport } from '../framework/components/viewport.ts'
import { useAttachmentDraft } from '../framework/sync/use-attachments.ts'
import { conversationActions, useConversation } from '../framework/sync/use-conversation.ts'
import { useDesktopScreen } from '../framework/sync/use-desktop-screen.ts'
import { useVoice } from '../framework/voice/use-voice.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { ActiveTasks, taskTitle } from './ActiveTasks.tsx'
import { CloudDesktopPane } from './CloudDesktopPane.tsx'
import { connectionLabels } from './ConnectionSettings.tsx'
import { DotThread, DotWelcome } from './DotThread.tsx'
import { HachimiMark } from './HachimiMark.tsx'
import { PermissionCard } from './PermissionCard.tsx'
import { WorkbenchComposer } from './WorkbenchComposer.tsx'
import { WorkbenchSettings, type WorkbenchSection } from './WorkbenchSettings.tsx'
import { PixelArt } from './pixel-art/PixelArt.tsx'

export function DotConversation() {
  const view = useConversation()
  useTheme(view.preferences.theme)
  return <Workbench key={view.gatewayVersion} view={view} />
}

function Workbench({ view }: { view: ReturnType<typeof useConversation> }) {
  const { desktop, height } = useAppViewport()
  const {
    preferences, status, capabilities, activeTasks, activeTasksTotal, dots, receipts, permissions,
    messages, oldestLoadedSeq, viewingHistory, paging, gatewayVersion, primaryRoute, config, error, submitting,
  } = view
  const connected = status === 'connected'
  const desktopEnabled = Boolean(capabilities?.desktopEnabled)
  const attachmentsEnabled = Boolean(capabilities?.attachmentsEnabled)
  const screen = useDesktopScreen(preferences, desktopEnabled)
  type Overlay = WorkbenchSection | null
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

  return (
    <div className="dot-shell flex overflow-hidden" style={{ height }}>
      {drawer && <WorkbenchSettings section={drawer} onSelect={setDrawer} onClose={close} />}
      <main className="dot-main flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="dot-header">
          <Button type="button" variant="ghost" className="header-identity" title={'设置与管理 · ' + connectionLabels[status]}
            aria-haspopup="dialog" aria-expanded={Boolean(drawer)} aria-label={'Hachimi，设置与管理，' + connectionLabels[status]} onClick={() => setDrawer('settings')}>
            <HachimiMark />
            <span>Hachimi</span>
            {status === 'reconnecting' ? <PixelArt name="sync" />
              : <span className="dot-connection size-1.5 rounded-full" data-status={status} aria-hidden="true" />}
          </Button>
          <div className="header-tools">
            {!connected && !desktopEnabled && <button type="button" className="header-connect" onClick={() => setDrawer('settings')}>
              {status === 'unconfigured' ? '连接网关' : connectionLabels[status]}
            </button>}
            {desktopEnabled && (
              <Button type="button" variant="ghost" className="header-desktop" title="云电脑"
                aria-label="云电脑" aria-expanded={screen.opened} disabled={screen.busy} onClick={screen.toggle}>
                <Monitor aria-hidden="true" /><span>云电脑</span>
              </Button>
            )}
          </div>
        </header>
        {activeTasks.length > 0 &&
          <ActiveTasks tasks={activeTasks} total={activeTasksTotal} connected={connected} dots={dots} titles={titles}
            messages={messageIndex} onAction={taskAction} />}
        {messages.length || permissions.length || receipts.length ? (
          <DotThread messages={messages} version={gatewayVersion} oldest={oldestLoadedSeq} pending={permissions.length} route={primaryRoute} connected={connected}
            viewingHistory={viewingHistory} paging={paging} speakingId={voice.speakingId} speak={voice.speak} stopSpeaking={voice.stopSpeaking}>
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
        <footer className="dot-footer dot-column">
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
