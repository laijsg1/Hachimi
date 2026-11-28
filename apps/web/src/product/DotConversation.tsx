import { useMemo, useState } from 'react'
import { Monitor } from 'lucide-react'
import type { ReplyToSummary, TurnV2 } from '@hachimi/protocol'
import { useTheme } from '../framework/components/use-theme.ts'
import { useWelcomeReturn } from '../framework/components/use-welcome-return.ts'
import { useAppViewport } from '../framework/components/viewport.ts'
import { useAgyAuth } from '../framework/sync/use-agy-auth.ts'
import { useAttachmentDraft } from '../framework/sync/use-attachments.ts'
import { conversationActions, useConversation } from '../framework/sync/use-conversation.ts'
import { useDesktopScreen } from '../framework/sync/use-desktop-screen.ts'
import { useVoice } from '../framework/voice/use-voice.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { ActiveTasks, taskTitle } from './ActiveTasks.tsx'
import { CloudDesktopPane } from './CloudDesktopPane.tsx'
import { connectionLabels } from './ConnectionStatus.tsx'
import { DotThread, DotWelcome } from './DotThread.tsx'
import { HachimiMark } from './HachimiMark.tsx'
import { PermissionCard } from './PermissionCard.tsx'
import { WorkbenchComposer } from './WorkbenchComposer.tsx'
import { WorkbenchSettings, type WorkbenchSection } from './WorkbenchSettings.tsx'
import { PixelArt } from './pixel-art/PixelArt.tsx'

export function DotConversation() {
  const view = useConversation()
  useTheme(view.preferences.theme)
  const [overlay, setOverlay] = useState<{ drawer: WorkbenchSection | null; route: number; gateway: number }>()
  const drawer = overlay?.route === view.primaryRoute && (overlay.drawer === 'settings' || overlay.gateway === view.gatewayVersion)
    ? overlay.drawer : null
  return <Workbench key={view.gatewayVersion} view={view} drawer={drawer}
    setDrawer={(drawer) => setOverlay({ drawer, route: view.primaryRoute, gateway: view.gatewayVersion })} />
}

function Workbench({ view, drawer, setDrawer }: {
  view: ReturnType<typeof useConversation>
  drawer: WorkbenchSection | null
  setDrawer: (drawer: WorkbenchSection | null) => void
}) {
  const { desktop, height } = useAppViewport()
  const {
    preferences, status, capabilities, activeTasks, activeTasksTotal, dots, replyPreviews, permissions,
    messages, oldestLoadedSeq, viewingHistory, paging, gatewayVersion, primaryRoute, config, error, submitting,
    authRevoked, isDesktop, runtimeMode,
  } = view
  const connected = status === 'connected'
  const agyAuth = useAgyAuth(view.connection, connected)
  const agyStatus = agyAuth.status
  const agyLoginNeeded = connected && agyStatus?.state === 'signed_out' && agyStatus.canManage
  const desktopEnabled = Boolean(capabilities?.desktopEnabled)
  const attachmentsEnabled = Boolean(capabilities?.attachmentsEnabled)
  const screen = useDesktopScreen(preferences, desktopEnabled)
  const [draft, setDraft] = useState('')
  const [replyDraft, setReplyDraft] = useState<{ route: number; summary: ReplyToSummary }>()
  const replyTo = replyDraft?.route === primaryRoute ? replyDraft.summary : undefined
  const chooseReply = (summary: ReplyToSummary) => setReplyDraft({ route: primaryRoute, summary })
  const attachments = useAttachmentDraft(gatewayVersion)
  const voice = useVoice((text) => setDraft((current) =>
    (current + (current && !/\s$/u.test(current) ? ' ' : '') + text).slice(0, 32768)))
  const messageIndex = useMemo(() => new Map(messages.map((message) => [message.id, message])), [messages])
  const titles = new Map(activeTasks.map((task) => [task.id, taskTitle(task, messageIndex)]))
  const agyUnavailable = connected && agyStatus?.state === 'unavailable'
  const hasReplyPreviews = Object.values(replyPreviews).some(({ text }) => Boolean(text))
  const lastMessage = messages.at(-1)
  const welcomeReturn = useWelcomeReturn({
    connected,
    lastSeq: lastMessage?.seq ?? 0,
    lastCreatedAtMs: lastMessage?.createdAtMs,
    busy: activeTasks.length > 0 || permissions.length > 0 || hasReplyPreviews,
    viewingHistory,
    route: primaryRoute,
    canAutoReturn: !draft.trim() && !replyTo && attachments.slots.length === 0 && !voice.listening && !drawer,
  })
  const close = () => setDrawer(null)
  const openSettings = () => setDrawer('settings')
  const connectionCta = authRevoked ? '重新配对' : !connected && !desktopEnabled
    ? isDesktop && runtimeMode === 'local' ? '启动本机服务' : status === 'unconfigured' ? '配对连接' : connectionLabels[status]
    : agyLoginNeeded && !desktopEnabled ? '登录 Antigravity' : null

  function openLogin() {
    setDrawer('account')
    if (!agyStatus?.modes.length || agyStatus.busy) return
    void agyAuth.startLogin(agyStatus.modes.includes('browser') ? 'browser' : 'code')
  }

  async function send(text: string) {
    voice.cancel()
    const sentSlots = attachmentsEnabled ? attachments.slots.filter(({ attachment }) => Boolean(attachment)) : []
    const attachmentIds = sentSlots.flatMap(({ attachment }) => attachment ? [attachment.id] : [])
    const sent = await conversationActions.send({ text: text || undefined, attachmentIds, replyToMessageId: replyTo?.id })
    if (sent) {
      setReplyDraft((current) => current === replyDraft ? undefined : current)
      setDraft((current) => current.trim() === text ? '' : current)
      sentSlots.forEach(({ id }) => attachments.remove(id))
    }
  }

  function taskAction(task: TurnV2, instruction?: string) {
    voice.cancel()
    return conversationActions.stop(task, instruction)
  }

  return (
    <div className="dot-shell flex overflow-hidden" data-desktop={isDesktop || undefined} style={{ height }}>
      {drawer && <WorkbenchSettings section={drawer} agyAuth={agyAuth} onSelect={setDrawer} onClose={close} />}
      <main className="dot-main flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="dot-header" data-tauri-drag-region={isDesktop ? "deep" : undefined}>
          <Button type="button" variant="ghost" className="header-identity" title={'设置与管理 · ' + connectionLabels[status]}
            aria-haspopup="dialog" aria-expanded={Boolean(drawer)} aria-label={'Hachimi，设置与管理，' + connectionLabels[status]} onClick={() => setDrawer('settings')}>
            <HachimiMark />
            <span>Hachimi</span>
            {status === 'reconnecting' ? <PixelArt name="sync" />
              : <span className="dot-connection size-1.5 rounded-full" data-status={status} aria-hidden="true" />}
          </Button>
          <div className="header-tools">
            {connectionCta && <button type="button" className="header-connect" onClick={agyLoginNeeded ? () => setDrawer('account') : openSettings}>{connectionCta}</button>}
            {desktopEnabled && (
              <Button type="button" variant="ghost" className="header-desktop" title="云电脑"
                aria-label="云电脑" aria-expanded={screen.opened} disabled={screen.busy} onClick={screen.toggle}>
                <Monitor strokeWidth={1.65} aria-hidden="true" /><span>云电脑</span>
              </Button>
            )}
          </div>
        </header>
        {activeTasks.length > 0 &&
          <ActiveTasks tasks={activeTasks} total={activeTasksTotal} connected={connected} dots={dots} titles={titles}
            messages={messageIndex} onAction={taskAction} />}
        {messages.length || permissions.length ? (
          <DotThread messages={messages} activeTasks={activeTasks} replyPreviews={replyPreviews} version={gatewayVersion} oldest={oldestLoadedSeq} pending={permissions.length} route={primaryRoute} connected={connected}
            viewingHistory={viewingHistory} paging={paging} speakingId={voice.speakingId} speak={voice.speak} stopSpeaking={voice.stopSpeaking} onReply={chooseReply}
            welcomeReturn={welcomeReturn.active} onNearBottomChange={welcomeReturn.setNearBottom}
            authRevoked={authRevoked} agyLoginNeeded={agyLoginNeeded} agyUnavailable={agyUnavailable} onLogin={openLogin} onPair={openSettings}>
            {permissions.length > 0 && (
              <div className="mt-5 space-y-3">
                {permissions.map((permission) => (
                  <PermissionCard key={permission.id} title={titles.get(permission.turnId) ?? '任务 ' + permission.turnId.slice(0, 8)}
                    permission={permission} connected={connected}
                    onResolve={async (decision) => { await conversationActions.resolve(permission.id, decision) }} />
                ))}
              </div>
            )}
          </DotThread>
        ) : <DotWelcome authRevoked={authRevoked} agyLoginNeeded={agyLoginNeeded}
          agyUnavailable={agyUnavailable} onLogin={openLogin} onPair={openSettings} />}
        <footer className="dot-footer dot-column">
          {error && !authRevoked && <p role="alert" className="mb-2 px-2 text-sm text-destructive">{error}</p>}
          <WorkbenchComposer draft={draft} setDraft={setDraft} attachments={attachments} attachmentsEnabled={attachmentsEnabled}
            replyTo={replyTo} onClearReply={() => setReplyDraft(undefined)}
            voice={voice} voiceEnabled={Boolean(capabilities?.voiceBrowserHint)} config={config}
            disabled={!connected || submitting} onSend={(text) => void send(text)} />
        </footer>
      </main>
      {desktopEnabled && screen.opened && <CloudDesktopPane desktop={desktop} screen={screen} />}
    </div>
  )
}
