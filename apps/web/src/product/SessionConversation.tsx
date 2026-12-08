import { useCallback, useMemo, useRef, useState } from 'react'
import type { ReplyToSummary, SessionConfigPatch, TaskThreadModelConfig, TurnV2 } from '@hachimi/protocol'
import type { ThreadScrollPosition } from '../framework/components/use-thread-scroll.ts'
import { useEdgeBack } from '../framework/components/use-edge-back.ts'
import { useWelcomeReturn } from '../framework/components/use-welcome-return.ts'
import { isNewTaskTitle, useI18n } from '../framework/i18n/index.ts'
import { useAttachmentDraft } from '../framework/sync/use-attachments.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import type { useConversation } from '../framework/sync/use-conversation.ts'
import type { useTaskPage } from '../framework/sync/use-task-page.ts'
import { useVoiceConfig } from '../framework/sync/use-voice-config.ts'
import { useVoice } from '../framework/voice/use-voice.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { AmbientInviteCard } from './AmbientInviteCard.tsx'
import { TaskDrawer, taskTitle } from './ActiveTasks.tsx'
import type { DrawerDesktopScreen } from './ActiveTasks.tsx'
import { DotThread, DotWelcome } from './DotThread.tsx'
import type { WelcomeNoticeProps } from './DotThread.tsx'
import { PermissionCard } from './PermissionCard.tsx'
import { resolveThoughtOptions, WorkbenchComposer } from './WorkbenchComposer.tsx'
import { TaskDirectory } from './TaskThreadSetup.tsx'

type Gateway = ReturnType<typeof useConversation>
type Entry = Gateway['threadViews'][number]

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
  const configQueueRef = useRef<Promise<void>>(Promise.resolve())
  const composerDisabled = !connected || state.submitting || state.compacting || isCancelled
  const attachmentsEnabled = Boolean(capabilities?.attachmentsEnabled)
  const error = entry ? entry.error : gateway.error
  const position = useRef<ThreadScrollPosition>({ atBottom: true })
  const [sendRevision, setSendRevision] = useState(0)
  const [draft, setDraft] = useState('')
  const [replyTo, setReplyDraft] = useState<ReplyToSummary>()
  const chooseReply = setReplyDraft
  const attachments = useAttachmentDraft(gatewayVersion)
  const voiceConfig = useVoiceConfig(gateway.connection, connected)
  const voiceEnabled = Boolean(connected && voiceConfig.config?.effective.mode === 'ai_stream')
  const voice = useVoice({
    route: gateway.threadRoute,
    connection: gateway.connection,
    enabled: voiceEnabled,
    draft,
    setDraft,
  })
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
    canAutoReturn: !draft.trim() && !replyTo && attachments.slots.length === 0 && !voice.listening && visible,
  })
  async function send(text: string) {
    voice.cancel()
    await configQueueRef.current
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
        setDraft((current) => current.trim() === trimmed ? '' : current)
      }
      return
    }
    setSendRevision((current) => current + 1)
    const sent = await conversationActions.send({ text: text || undefined, attachmentIds, replyToMessageId: replyTo?.id }, entry?.key)
    if (sent) {
      setSendRevision((current) => current + 1)
      setReplyDraft((current) => current === replyTo ? undefined : current)
      setDraft((current) => current.trim() === text ? '' : current)
      sentSlots.forEach(({ id }) => attachments.remove(id))
    }
  }

  async function stopActive() {
    if (!activeNonCompactTask || stopPending || activeNonCompactTask.executionStatus === 'cancelling') return
    setStopPending(true)
    try { await taskAction(activeNonCompactTask) } finally { setStopPending(false) }
  }

  async function startPendingThread(sessionId: string) {
    await configQueueRef.current
    await conversationActions.startThread(sessionId)
  }

  function taskAction(task: TurnV2, instruction?: string) {
    voice.cancel()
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
  const threadModelConfig: TaskThreadModelConfig = entry?.sessionId
    ? (entry.thread?.config ?? { routingMode: 'auto', model: null, thoughtLevel: null })
    : (entry?.config ?? { routingMode: 'auto', model: null, thoughtLevel: null })
  const composerConfig = entry && !isCancelled && gateway.config
    ? {
        value: threadModelConfig,
        modelConfig: gateway.config.modelConfig,
        thoughtOptions: resolveThoughtOptions(threadModelConfig, gateway.config, modelCapabilities),
        queueRef: configQueueRef,
        onChange: entry.sessionId
          ? async (patch: SessionConfigPatch) => { await conversationActions.patchThreadConfig(entry.sessionId!, patch) }
          : (patch: SessionConfigPatch) => { conversationActions.setDraftConfig(entry.key, patch) },
      }
    : null
  return <div className="session-conversation">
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
        <DotThread activeTurnStreams={state.activeTurnStreams} dots={dots} threadStatusLabel={entry?.thread?.statusLabel} sessionId={entry?.sessionId} position={position} pushTarget={pushTarget} onFork={!entry && connected ? conversationActions.fork : undefined} messages={messages} activeTasks={activeTasks} replyPreviews={replyPreviews} version={gatewayVersion} oldest={oldestLoadedSeq} pending={permissions.length} route={primaryRoute} connected={connected}
          viewingHistory={viewingHistory} paging={paging} speakingId={voice.speakingId} speak={voice.speak} stopSpeaking={voice.stopSpeaking} onReply={chooseReply}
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
      {!entry && <AmbientInviteCard connection={gateway.connection} revision={gateway.ambientRevision}
        connected={connected} viewingHistory={viewingHistory} />}
    </div>
    <footer className="dot-footer dot-column">
      {entry && !entry.sessionId && <TaskDirectory directories={gateway.recentDirectories} value={entry.cwd ?? ''}
        localMode={gateway.isDesktop && gateway.runtimeMode === 'local'}
        disabled={!connected || state.submitting} onChange={(cwd) => conversationActions.setDirectory(entry.key, cwd)} />}
      {entry?.fromMessageId && !draft.trim() && attachments.slots.length === 0 && <button type="button" className="task-launcher"
        disabled={!connected || state.submitting} onClick={() => void send('')}>{t('chat.session.startDirect')}</button>}
      {entry?.sessionId && entry.thread?.launchState === 'pending' && !draft.trim() && attachments.slots.length === 0 && <button type="button" className="task-launcher"
        disabled={!connected || state.submitting}
        onClick={() => void startPendingThread(entry.sessionId!)}>{t('chat.session.startCollaboration')}</button>}
      {isCancelled && <p role="status" className="mb-2 px-2 text-xs text-muted-foreground">{t('chat.session.cancelled')}</p>}
      {isCompacting && <p role="status" className="mb-2 px-2 text-xs text-muted-foreground">{t('chat.session.compacting')}</p>}
      {error && !notices.authRevoked && !notices.localError && <p role="alert" className="mb-2 px-2 text-sm text-destructive">{error}</p>}
      <WorkbenchComposer focusOnOpen={entry && !entry.sessionId ? gateway.threadRoute : undefined} draft={draft} setDraft={setDraft} attachments={attachments} attachmentsEnabled={attachmentsEnabled}
        threadCommands={Boolean(entry?.sessionId && !isCancelled)} compactDisabledReason={compactDisabledReason}
        onStop={activeNonCompactTask ? stopActive : undefined} stopping={stopPending || activeNonCompactTask?.executionStatus === 'cancelling'}
        replyTo={replyTo} onClearReply={() => setReplyDraft(undefined)}
        voice={voice} voiceEnabled={voiceEnabled} config={composerConfig}
        disabled={composerDisabled} disconnected={!connected} disconnectedNotice={disconnectedNotice} locked={isCancelled} onSend={(text) => void send(text)} />
    </footer>
  </div>
}
