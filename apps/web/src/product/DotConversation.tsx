import { useCallback, useState } from 'react'
import type { CSSProperties } from 'react'
import { History, Monitor, Settings } from 'lucide-react'
import { useTheme } from '../framework/components/use-theme.ts'
import { useAppViewport } from '../framework/components/viewport.ts'
import { useDataConsent } from '../framework/data-consent.ts'
import { useI18n, useLocale } from '../framework/i18n/index.ts'
import { useAgyAuth } from '../framework/sync/use-agy-auth.ts'
import { conversationActions, useConversation } from '../framework/sync/use-conversation.ts'
import { useDesktopScreen } from '../framework/sync/use-desktop-screen.ts'
import { useTaskPage } from '../framework/sync/use-task-page.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { ActiveTasks } from './ActiveTasks.tsx'
import { CloudDesktopPane } from './CloudDesktopPane.tsx'
import { connectionLabelKeys } from './ConnectionStatus.tsx'
import { DataConsentGate } from './DataConsentGate.tsx'
import { HachimiMark } from './HachimiMark.tsx'
import { WorkbenchSettings, type WorkbenchSection } from './WorkbenchSettings.tsx'
import { useEdgeBack } from '../framework/components/use-edge-back.ts'
import { useTaskPane } from '../framework/components/use-task-pane.ts'
import { SessionConversation } from './SessionConversation.tsx'
import { isActiveTaskThread } from './TaskThreadNavigation.tsx'
import { TaskThreadPane } from './TaskThreadPane.tsx'
import { PixelArt } from './pixel-art/PixelArt.tsx'

function BootSplash({ isDesktop }: { isDesktop: boolean }) {
  const { height } = useAppViewport()
  const { t } = useI18n()
  return (
    <main className="dot-shell boot-splash" data-desktop={isDesktop || undefined} style={{ height }}>
      <picture>
        <source media="(prefers-reduced-motion: reduce)" srcSet="/pixels/welcome-hero-static.webp" />
        <img src="/pixels/welcome-hero.webp" alt="" aria-hidden="true" width={125} height={125} decoding="async" className="welcome-hero" />
      </picture>
      <p role="status" className="boot-splash-label">{t('chat.booting')}</p>
    </main>
  )
}

export function DotConversation() {
  useLocale()
  const consent = useDataConsent()
  const view = useConversation()
  useTheme(view.preferences.theme)
  const [overlay, setOverlay] = useState<{ drawer: WorkbenchSection | null; route: number; gateway: number }>()
  const drawer = overlay?.route === view.threadRoute && (overlay.drawer === 'settings' || overlay.gateway === view.gatewayVersion)
    ? overlay.drawer : null
  if (consent.status === 'loading') return <BootSplash isDesktop={view.isDesktop} />
  if (consent.status === 'required') return <DataConsentGate isDesktop={view.isDesktop} />
  if (view.booting) return <BootSplash isDesktop={view.isDesktop} />
  return <Workbench key={view.gatewayVersion} view={view} drawer={drawer}
    setDrawer={(drawer) => setOverlay({ drawer, route: view.threadRoute, gateway: view.gatewayVersion })} />
}

function Workbench({ view, drawer, setDrawer }: {
  view: ReturnType<typeof useConversation>
  drawer: WorkbenchSection | null
  setDrawer: (drawer: WorkbenchSection | null) => void
}) {
  const { t } = useI18n()
  const { desktop, narrowDesktop, finePointer, height } = useAppViewport()
  const { preferences, status, capabilities, authRevoked, isDesktop, runtimeMode, selectedThread, threadViews } = view
  const selected = threadViews.find(({ key }) => key === selectedThread)
  const layout = useTaskPane()
  const [taskDrawerOpen, setTaskDrawerOpen] = useState(false)
  const connected = status === 'connected'
  const taskPage = useTaskPage()
  const { reset, refresh } = taskPage
  const activeThreads = view.taskThreads.filter(isActiveTaskThread)
  const awaitingThreads = activeThreads.filter((thread) => thread.status === 'awaiting_permission').length
  const primaryAwaitingTurns = new Set(view.permissions.map((permission) => permission.turnId))
  for (const task of taskPage.tasks ?? []) {
    if (task.hasPendingApproval) primaryAwaitingTurns.add(task.id)
  }
  const awaitingCount = awaitingThreads + primaryAwaitingTurns.size
  const activeCount = Math.max(taskPage.total + activeThreads.length, awaitingCount)
  const running = taskPage.running || activeThreads.some((thread) => thread.status === 'running')
  const openTasks = useCallback(() => {
    refresh()
    setTaskDrawerOpen(true)
  }, [refresh])
  const closeTasks = useCallback(() => { setTaskDrawerOpen(false); reset() }, [reset])
  const agyAuth = useAgyAuth(view.connection, connected)
  const agyStatus = agyAuth.status
  const agyLoginNeeded = connected && agyStatus?.state === 'signed_out' && agyStatus.canManage
  const desktopEnabled = Boolean(capabilities?.desktopEnabled)
  const screen = useDesktopScreen(preferences, desktopEnabled, view.desktopUpdates)
  const constrained = narrowDesktop && screen.opened
  const mode = constrained ? 'maximized' : layout.mode
  const solo = Boolean(selected && (!desktop || mode === 'maximized'))
  const edge = useEdgeBack(Boolean(selected && !desktop && !drawer && !screen.opened), conversationActions.openPrimary)
  const attachPane = (node: HTMLElement | null) => { layout.pane.current = node; edge.current = node }
  const desktopLabel = screen.transport === 'screencast' ? t('desktop.builtinBrowser') : t('desktop.cloudDesktop')
  const desktopButton = desktopEnabled && (
    <Button type="button" variant="ghost" className="header-desktop" title={desktopLabel}
      aria-label={desktopLabel} aria-expanded={screen.opened} disabled={screen.busy && !screen.opened} onClick={screen.toggle}>
      <Monitor strokeWidth={1.65} aria-hidden="true" /><span>{desktopLabel}</span>
      {screen.waits.length > 0 && (
        <span aria-label={t('desktop.waitingTakeover')} role="img" className="size-2 shrink-0 rounded-full bg-amber-500" />
      )}
    </Button>
  )
  const close = () => setDrawer(null)
  const openSettings = () => setDrawer('settings')
  const desktopScreen = !desktop && desktopEnabled
    ? { opened: screen.opened, busy: screen.busy, transport: screen.transport, onOpen: () => { void screen.toggle() } }
    : undefined
  const settingsDesktopScreen = !desktop && desktopEnabled
    ? { opened: screen.opened, busy: screen.busy, transport: screen.transport, onOpen: () => { close(); void screen.toggle() } }
    : undefined
  const showReconnecting = status === 'reconnecting' && view.reconnectingNotice
  const statusLabel = t(connectionLabelKeys[status])
  const connectionCta = authRevoked ? t('chat.header.rePair') : !connected && !desktopEnabled
    ? isDesktop && runtimeMode === 'local' ? t('chat.header.startLocal') : status === 'unconfigured' ? t('chat.header.pairAction')
      : status === 'reconnecting' && !showReconnecting ? null : statusLabel
    : agyLoginNeeded && !desktopEnabled ? t('chat.header.loginAgy') : null

  function openLogin() {
    setDrawer('account')
    if (!agyStatus?.modes.length || agyStatus.busy) return
    void agyAuth.startLogin(agyStatus.modes.includes('browser') ? 'browser' : 'code')
  }

  const { agyInstall, localGateway } = view
  const localError = isDesktop && runtimeMode === 'local' && localGateway.error
    ? { message: localGateway.error, retry: () => void conversationActions.switchMode('local'), openSettings }
    : undefined
  const install = isDesktop && runtimeMode === 'local' && (agyInstall.pending || (localGateway.running && !localGateway.agyPath))
    ? { ...agyInstall, start: () => void conversationActions.installAgy() } : undefined
  const notices = { authRevoked, unpaired: status === 'unconfigured' && runtimeMode === 'remote' && !view.remoteProfile,
    localError, install, agyLoginNeeded, agyUnavailable: connected && agyStatus?.state === 'unavailable',
    onLogin: openLogin, onPair: openSettings }
  const tools = <>
    {solo && <Button type="button" variant="ghost" size="icon" aria-label={t('chat.header.settingsAria')} onClick={openSettings}><Settings size={17} /></Button>}
    {solo && desktop && desktopButton}
  </>

  return (
    <div className="dot-shell flex overflow-hidden" data-desktop={isDesktop || undefined} style={{ height }}>
      {drawer && <WorkbenchSettings section={drawer} agyAuth={agyAuth} desktopScreen={settingsDesktopScreen} onSelect={setDrawer} onClose={close} />}
      <div className="conversation-stage" ref={layout.stage} data-solo={solo || undefined}
        style={{ '--task-pane-width': (layout.ratio * 100) + '%' } as CSSProperties}>
        <main className="dot-main primary-conversation flex min-h-0 min-w-0 flex-1 flex-col" inert={solo || undefined} aria-hidden={solo || undefined}>
          <header className="dot-header" data-native-titlebar={isDesktop || undefined}>
            {isDesktop && <span className="header-drag-zone" data-tauri-drag-region />}
            <Button type="button" variant="ghost" className="header-identity" title={t('chat.header.settingsTitle', { status: statusLabel })}
              aria-haspopup="dialog" aria-expanded={Boolean(drawer)} aria-label={t('chat.header.identityLabel', { status: statusLabel })} onClick={() => setDrawer('settings')}>
              <HachimiMark />
              <span>Hachimi</span>
              {showReconnecting ? <PixelArt name="sync" />
                : <span className="dot-connection size-1.5 rounded-full" data-status={status} aria-hidden="true" />}
            </Button>
            <div className="header-tools">
              {connectionCta && <button type="button" className="header-connect" onClick={agyLoginNeeded ? () => setDrawer('account') : openSettings}>{connectionCta}</button>}
              {!solo && <ActiveTasks count={activeCount} awaitingCount={awaitingCount} running={running} open={taskDrawerOpen} onOpen={openTasks} compact={!desktop} />}
              {(desktop || isDesktop || finePointer) && !solo && view.taskThreads.length > 0 && (
                <Button type="button" variant="ghost" className="header-connect header-threads" title={t('chat.header.threadsTitle')}
                  aria-label={t('chat.header.threadsAria', { count: view.taskThreads.length })} aria-expanded={taskDrawerOpen}
                  onClick={openTasks}>
                  <History size={14} strokeWidth={1.75} aria-hidden="true" />
                  <span className="header-threads-label">{t('chat.header.threadsShort')}</span>
                  <span className="tabular-nums">{view.taskThreads.length}</span>
                </Button>
              )}
              {desktop && desktopButton}
            </div>
          </header>
          <SessionConversation key={view.session?.id ?? 'primary'} gateway={view} state={view} visible={!solo || !desktop}
            covered={Boolean(drawer) || taskDrawerOpen || (!desktop && screen.opened) || solo}
            notices={notices} taskPage={taskDrawerOpen ? taskPage : undefined} onCloseTasks={closeTasks}
            onOpenTasks={openTasks}
            taskSwipeEnabled={!desktop && connected && !drawer && !screen.opened && !selected && !taskDrawerOpen}
            desktopScreen={desktopScreen} />
        </main>
        {selected && desktop && mode === 'balanced' && (
          <div className="task-splitter" role="separator" tabIndex={0} aria-label={t('chat.splitterAria')}
            aria-orientation="vertical" aria-controls="task-thread-pane" aria-valuemin={0} aria-valuemax={70}
            aria-valuenow={Math.round(layout.ratio * 100)} {...layout.splitter} />
        )}
        {threadViews.length > 0 && <div className="task-pane-slot" data-mode={desktop ? mode : 'mobile'} hidden={!selected}>
          <TaskThreadPane entry={selected ?? threadViews[0]!} view={view} desktop={desktop}
            mode={mode} constrained={constrained} setMode={layout.setMode} pane={attachPane} tools={tools}>
            {threadViews.map((entry) => <SessionConversation key={entry.key} gateway={view} state={entry.view}
              entry={entry} visible={entry.key === selectedThread}
              covered={Boolean(drawer) || (!desktop && screen.opened)} notices={notices} />)}
          </TaskThreadPane>
        </div>}
      </div>
      {desktopEnabled && screen.opened && <CloudDesktopPane desktop={desktop} screen={screen} />}
    </div>
  )
}
