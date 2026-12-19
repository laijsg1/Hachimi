import { useCallback, useMemo, useRef, useState } from 'react'
import type { ComponentProps } from 'react'
import type { MessageV2, ReplyToSummary, TaskThreadModelConfig, TurnV2 } from '@hachimi/protocol'
import { useDraftStore, useDraftValue } from '../framework/components/use-draft-store.ts'
import type { DraftStore } from '../framework/components/use-draft-store.ts'
import type { ThreadScrollPosition } from '../framework/components/use-thread-scroll.ts'
import { useEdgeBack } from '../framework/components/use-edge-back.ts'
import { useWelcomeReturn } from '../framework/components/use-welcome-return.ts'
import { isNewTaskTitle, useI18n } from '../framework/i18n/index.ts'
import { useAttachmentDraft } from '../framework/sync/use-attachments.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import type { useConversation } from '../framework/sync/use-conversation.ts'
import type { useTaskPage } from '../framework/sync/use-task-page.ts'
import { useVoiceConfig } from '../framework/sync/use-voice-config.ts'
import { useVoiceSession, useVoiceSessionControls, useVoiceSpeakingId } from '../framework/voice/use-voice.ts'
import type { VoiceSession } from '../framework/voice/use-voice.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { CommandWaitBar } from './CommandWaitBar.tsx'
import { AmbientInviteCard } from './AmbientInviteCard.tsx'
import { TaskDrawer, taskTitle } from './ActiveTasks.tsx'
import type { DrawerDesktopScreen } from './ActiveTasks.tsx'
import { DotThread, DotWelcome } from './DotThread.tsx'
import type { WelcomeNoticeProps } from './DotThread.tsx'
import { PermissionCard } from './PermissionCard.tsx'
import { WorkbenchComposer } from './WorkbenchComposer.tsx'
import { TaskDirectory } from './TaskThreadSetup.tsx'
import { resolveOptimisticThoughtOptions, useThreadConfigQueue } from './use-thread-config-queue.ts'

type Gateway = ReturnType<typeof useConversation>
type Entry = Gateway['threadViews'][number]

function SessionComposerFooter({
  draftStore,
  voiceSession,
  voiceEnabled,
  entry,
  recentDirectories,
  isDesktop,
  runtimeMode,
  connected,
  submitting,
  attachments,
  attachmentsEnabled,
  composerDisabled,
  disconnectedNotice,
  isCancelled,
  isCompacting,
  error,
  authRevoked,
  localError,
  threadRoute,
  replyFocusRevision,
  compactDisabledReason,
  activeNonCompactTask,
  stopPending,
  onStopActive,
  replyTo,
  replyTargetMessage,
  onClearReply,
  composerConfig,
  onSend,
  onStartPendingThread,
}: {
  draftStore: DraftStore
  voiceSession: VoiceSession
  voiceEnabled: boolean
  entry?: Entry
  recentDirectories: Gateway['recentDirectories']
  isDesktop: boolean
  runtimeMode: Gateway['runtimeMode']
  connected: boolean
  submitting: boolean
  attachments: ReturnType<typeof useAttachmentDraft>
  attachmentsEnabled: boolean
  composerDisabled: boolean
  disconnectedNotice: boolean
  isCancelled: boolean
  isCompacting: boolean
  error: string | null
  authRevoked: boolean
  localError: WelcomeNoticeProps['localError']
  threadRoute: number
  replyFocusRevision: number
  compactDisabledReason?: string
  activeNonCompactTask?: TurnV2
  stopPending: boolean
  onStopActive: () => void
  replyTo?: ReplyToSummary
  replyTargetMessage?: Pick<MessageV2, 'ambientAlert'>
  onClearReply: () => void
  composerConfig: ComponentProps<typeof WorkbenchComposer>['config']
  onSend: (text: string) => void
  onStartPendingThread: (sessionId: string) => void
}) {
  const { t } = useI18n()
  const draft = useDraftValue(draftStore)
  const voice = useVoiceSessionControls(voiceSession)

  const focusOnOpen = entry && !entry.sessionId
    ? threadRoute + replyFocusRevision
    : replyFocusRevision > 0
      ? replyFocusRevision
      : undefined

  return (
    <footer className="dot-footer dot-column">
      {entry && !entry.sessionId && <TaskDirectory directories={recentDirectories} value={entry.cwd ?? ''}
        localMode={isDesktop && runtimeMode === 'local'}
        disabled={!connected || submitting} onChange={(cwd) => conversationActions.setDirectory(entry.key, cwd)} />}
      {entry?.fromMessageId && !draft.trim() && attachments.slots.length === 0 && <button type="button" className="task-launcher"
        disabled={!connected || submitting} onClick={() => onSend('')}>{t('chat.session.startDirect')}</button>}
      {entry?.sessionId && entry.thread?.launchState === 'pending' && !draft.trim() && attachments.slots.length === 0 && <button type="button" className="task-launcher"
        disabled={!connected || submitting}
        onClick={() => onStartPendingThread(entry.sessionId!)}>{t('chat.session.startCollaboration')}</button>}
      {isCancelled && <p role="status" className="mb-2 px-2 text-xs text-muted-foreground">{t('chat.session.cancelled')}</p>}
      {isCompacting && <p role="status" className="mb-2 px-2 text-xs text-muted-foreground">{t('chat.session.compacting')}</p>}
      {error && !authRevoked && !localError && <p role="alert" className="mb-2 px-2 text-sm text-destructive">{error}</p>}
      <WorkbenchComposer focusOnOpen={focusOnOpen} draft={draft} setDraft={draftStore.set} attachments={attachments} attachmentsEnabled={attachmentsEnabled}
        threadCommands={Boolean(entry?.sessionId && !isCancelled)} compactDisabledReason={compactDisabledReason}
        onStop={activeNonCompactTask ? onStopActive : undefined} stopping={stopPending || activeNonCompactTask?.executionStatus === 'cancelling'}
        replyTo={replyTo} replyTargetMessage={replyTargetMessage} onClearReply={onClearReply}
        voice={voice} voiceEnabled={voiceEnabled} config={composerConfig}
        disabled={composerDisabled} disconnected={!connected} disconnectedNotice={disconnectedNotice} locked={isCancelled} onSend={onSend} />
    </footer>
  )
}

export function SessionConversation({
  gateway, state, visible, covered = false, entry, notices, taskPage, onCloseTasks, onOpenTasks, taskSwipeEnabled, desktopScreen,
}: {
  gateway: Gateway
  state: Entry['view']
  visible: boolean
  covered?: boolean
  entry?: Entry
  notices: WelcomeNoticeProps
  taskPage?: ReturnType<typeof useTaskPage>
  onCloseTasks?: () => void
  onOpenTasks?: () => void
  taskSwipeEnabled?: boolean
  desktopScreen?: DrawerDesktopScreen
}) {
  const { t, locale } = useI18n()
  const { gatewayVersion, capabilities, modelCapabilities } = gateway
  const { activeTasks, dots, replyPreviews, permissions, messages, oldestLoadedSeq, viewingHistory, paging } = state
  const primaryRoute = entry ? 0 : gateway.primaryRoute
  const pushTarget = gateway.pushTarget?.key === (entry?.key ?? null) ? gateway.pushTarget : undefined
  const connected = gateway.status === 'connected' && (!entry?.sessionId || state.status === 'connected')
  const disconnectedNotice = gateway.status === 'unconfigured'
    || (gateway.status === 'reconnecting' && gateway.reconnectingNotice)
  const { activeNonCompactTask } = state
  const [stopPending, setStopPending] = useState(false)
  const compactDisabledReason = state.activeTasksTotal > 0 ? t('chat.session.compactAfterTask')
    : entry?.thread?.launchState === 'pending' ? t('chat.session.compactAfterStart') : undefined
  const isCancelled = entry?.thread?.launchState === 'cancelled'
  const isCompacting = Boolean(entry?.sessionId && (state.compacting || state.compactingTurn))
  const threadModelConfig: TaskThreadModelConfig = entry?.sessionId
    ? (entry.thread?.config ?? { routingMode: 'auto', model: null, thoughtLevel: null })
    : (entry?.config ?? { routingMode: 'auto', model: null, thoughtLevel: null })
  const configQueue = useThreadConfigQueue({
    confirmedConfig: threadModelConfig,
    gatewayConfig: gateway.config,
    modelCapabilities,
    onPatch: (patch) => {
      if (!entry) return true
      if (entry.sessionId) return conversationActions.patchThreadConfig(entry.sessionId, patch)
      conversationActions.setDraftConfig(entry.key, patch)
      return true
    },
  })
  const composerDisabled = !connected || state.submitting || state.compacting || isCancelled
  const attachmentsEnabled = Boolean(capabilities?.attachmentsEnabled)
  const error = entry ? entry.error : gateway.error
  const position = useRef<ThreadScrollPosition>({ atBottom: true })
  const [sendRevision, setSendRevision] = useState(0)
  const draftStorageKey = entry?.sessionId
    ? `hachimi.draft:${encodeURIComponent(gateway.connection.serverUrl || 'default')}:thread:${entry.sessionId}`
    : undefined
  const draftStore = useDraftStore(draftStorageKey)
  const [replyTo, setReplyDraft] = useState<ReplyToSummary>()
  const [replyFocusRevision, setReplyFocusRevision] = useState(0)
  const chooseReply = useCallback((reply: ReplyToSummary | undefined) => {
    setReplyDraft(reply)
    if (reply) setReplyFocusRevision((current) => current + 1)
  }, [])
  const attachments = useAttachmentDraft(gatewayVersion)
  const voiceConfig = useVoiceConfig(gateway.connection, connected)
  const voiceEnabled = Boolean(connected && voiceConfig.config?.effective.mode === 'ai_stream')
  const voiceSession = useVoiceSession({
    route: gateway.threadRoute,
    connection: gateway.connection,
    enabled: voiceEnabled,
    getDraft: draftStore.get,
    setDraft: draftStore.set,
  })
  const speakingId = useVoiceSpeakingId(voiceSession)
  const messageIndex = useMemo(() => new Map(messages.map((message) => [message.id, message])), [messages])
  const titles = new Map(activeTasks.map((task) => [
    task.id, (isNewTaskTitle(task.title) && !isNewTaskTitle(entry?.thread?.title) && entry?.thread?.title)
      || taskTitle(task, messageIndex, locale),
  ]))
  const hasReplyPreviews = Object.values(replyPreviews).some(({ text }) => Boolean(text))
  const lastMessage = messages.at(-1)
  const welcomeReturn = useWelcomeReturn({
    connected: connected && !entry,
    lastSeq: entry ? 0 : lastMessage?.seq ?? 0,
    lastCreatedAtMs: lastMessage?.createdAtMs,
    busy: activeTasks.length > 0 || permissions.length > 0 || hasReplyPreviews,
    viewingHistory,
    route: primaryRoute,
    canAutoReturn: () => !draftStore.get().trim() && !replyTo && attachments.slots.length === 0 && !voiceSession.isListening() && visible,
  })
  async function send(text: string) {
    voiceSession.cancel()
    await configQueue.waitForIdle()
    const sentSlots = attachmentsEnabled ? attachments.slots.filter(({ attachment }) => Boolean(attachment)) : []
    const attachmentIds = sentSlots.flatMap(({ attachment }) => attachment ? [attachment.id] : [])
    const trimmed = text.trim()
    const compactMatch = entry?.sessionId && !attachmentIds.length && !replyTo
      ? /^\/compact(?:\s+([\s\S]*))?$/u.exec(trimmed)
      : null
    if (compactMatch && entry?.sessionId) {
      if (compactDisabledReason) return
      const compacted = await conversationActions.compactThread(entry.sessionId, compactMatch[1]?.trim() || undefined)
      if (compacted) {
        draftStore.set((current) => current.trim() === trimmed ? '' : current)
      }
      return
    }
    setSendRevision((current) => current + 1)
    const sent = await conversationActions.send({ text: text || undefined, attachmentIds, replyToMessageId: replyTo?.id }, entry?.key)
    if (sent) {
      setSendRevision((current) => current + 1)
      setReplyDraft((current) => current === replyTo ? undefined : current)
      draftStore.set((current) => current.trim() === text ? '' : current)
      sentSlots.forEach(({ id }) => attachments.remove(id))
    }
  }

  async function stopActive() {
    if (!activeNonCompactTask || stopPending || activeNonCompactTask.executionStatus === 'cancelling') return
    setStopPending(true)
    try { await taskAction(activeNonCompactTask) } finally { setStopPending(false) }
  }

  async function startPendingThread(sessionId: string) {
    await configQueue.waitForIdle()
    await conversationActions.startThread(sessionId)
  }

  function taskAction(task: TurnV2, instruction?: string) {
    voiceSession.cancel()
    return conversationActions.stop(task, instruction)
  }

  const noop = useCallback(() => undefined, [])
  const contentSwipe = useEdgeBack<HTMLDivElement>(
    Boolean(!entry && visible && taskSwipeEnabled && onOpenTasks),
    onOpenTasks ?? noop,
    'open-right',
  )

  if (!visible) return null
  const showThread = Boolean(messages.length || permissions.length || (entry?.sessionId && state.activeTurnStreams.length))
  const taskThreads = gateway.taskThreads ?? []
  const composerConfig = entry && !isCancelled && gateway.config
    ? {
        value: configQueue.effectiveConfig,
        modelConfig: gateway.config.modelConfig,
        thoughtOptions: resolveOptimisticThoughtOptions(
          configQueue.effectiveConfig,
          threadModelConfig,
          gateway.config,
          modelCapabilities,
          configQueue.isPending,
        ),
        externalQueue: true,
        onChange: configQueue.enqueue,
      }
    : null
  return <div className="session-conversation" data-popover-boundary="">
    {!entry && taskPage && onCloseTasks && (
      <TaskDrawer page={taskPage} taskThreads={taskThreads} selectedThread={gateway.selectedThread ?? undefined}
        onClose={onCloseTasks} desktopScreen={desktopScreen}
        interaction={{ connected, dots, onAction: taskAction }} messages={messageIndex} />
    )}
    <div ref={contentSwipe} className="session-content flex min-h-0 flex-1 flex-col">
      {!entry && notices.localError && showThread && (
        <div role="alert" className="dot-column mt-3 mb-2 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-destructive/30 bg-card px-3.5 py-2.5 text-sm">
          <span className="text-destructive">{notices.localError.message}</span>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" className="rounded-full" onClick={notices.localError.retry}>{t('chat.welcome.retryStart')}</Button>
            <Button type="button" size="sm" variant="secondary" className="rounded-full" onClick={notices.localError.openSettings}>{t('chat.welcome.openSettings')}</Button>
          </div>
        </div>
      )}
      {(Boolean(entry) || showThread) && notices.agyLoginNeeded && !welcomeReturn.active && (
        <div role="status" className="dot-column mt-3 mb-2 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border bg-card px-3.5 py-2.5 text-sm">
          <span className="text-muted-foreground">{t('chat.session.agyNotice')}</span>
          <Button type="button" size="sm" className="rounded-full" onClick={notices.onLogin}>{t('chat.header.loginAgy')}</Button>
        </div>
      )}
      {showThread ? (
        <DotThread activeTurnStreams={state.activeTurnStreams} dots={dots} threadStatusLabel={entry?.thread?.statusLabel} sessionId={entry?.sessionId} position={position} pushTarget={pushTarget} onFork={!entry && connected ? conversationActions.fork : undefined} messages={messages} messageIndex={messageIndex} activeTasks={activeTasks} replyPreviews={replyPreviews} version={gatewayVersion} oldest={oldestLoadedSeq} pending={permissions.length} route={primaryRoute} connected={connected}
          viewingHistory={viewingHistory} paging={paging} speakingId={speakingId} speak={voiceSession.speak} stopSpeaking={voiceSession.stopSpeaking} onReply={chooseReply}
          welcomeReturn={welcomeReturn.active} onNearBottomChange={welcomeReturn.setNearBottom} onRevealHistory={welcomeReturn.dismiss}
          covered={covered} sendRevision={sendRevision}
          {...notices}>
          {permissions.length > 0 && (
            <div className="mt-5 space-y-3">
              {permissions.map((permission) => (
                <div key={permission.id} data-permission-id={permission.id} tabIndex={-1}><PermissionCard title={titles.get(permission.turnId) ?? t('chat.session.fallbackTaskTitle', { id: permission.turnId.slice(0, 8) })}
                  permission={permission} connected={connected}
                  onResolve={async (decision) => { await conversationActions.resolve(permission.id, decision, entry?.sessionId) }} /></div>
              ))}
            </div>
          )}
        </DotThread>
      ) : entry ? <div className="task-thread-empty" role="status">
        {state.unavailable ? t('chat.session.threadUnavailable') : entry.sessionId && !state.session ? t('chat.session.syncingThread') : entry.thread?.launchState === 'pending' ? (entry.thread.latestPreview ?? t('chat.session.readyToStart')) : ''}
      </div> : <DotWelcome {...notices} />}
      {connected && state.session && <CommandWaitBar key={state.session.id} connection={gateway.connection}
        sessionId={state.session.id} primary={!entry} active={activeTasks.length}
        revision={[messages.at(-1)?.id, !entry && taskThreads.map(thread => thread.version).join(',')].join('/')} />}
      {!entry && <AmbientInviteCard connection={gateway.connection} revision={gateway.ambientRevision}
        connected={connected} viewingHistory={viewingHistory} />}
    </div>
    <SessionComposerFooter
      draftStore={draftStore}
      voiceSession={voiceSession}
      voiceEnabled={voiceEnabled}
      entry={entry}
      recentDirectories={gateway.recentDirectories}
      isDesktop={gateway.isDesktop}
      runtimeMode={gateway.runtimeMode}
      connected={connected}
      submitting={state.submitting}
      attachments={attachments}
      attachmentsEnabled={attachmentsEnabled}
      composerDisabled={composerDisabled}
      disconnectedNotice={disconnectedNotice}
      isCancelled={isCancelled}
      isCompacting={isCompacting}
      error={error}
      authRevoked={notices.authRevoked}
      localError={notices.localError}
      threadRoute={gateway.threadRoute}
      replyFocusRevision={replyFocusRevision}
      compactDisabledReason={compactDisabledReason}
      activeNonCompactTask={activeNonCompactTask}
      stopPending={stopPending}
      onStopActive={() => void stopActive()}
      replyTo={replyTo}
      replyTargetMessage={replyTo ? messageIndex.get(replyTo.id) : undefined}
      onClearReply={() => setReplyDraft(undefined)}
      composerConfig={composerConfig}
      onSend={(text) => void send(text)}
      onStartPendingThread={(sessionId) => void startPendingThread(sessionId)}
    />
  </div>
}
