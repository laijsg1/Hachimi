import { useState } from 'react'
import { Bell, Monitor, PanelLeft, Settings2 } from 'lucide-react'
import { DotComposerInput } from '../framework/components/DotComposerInput.tsx'
import { Drawer } from '../framework/components/Drawer.tsx'
import { useAppViewport } from '../framework/components/viewport.ts'
import { conversationActions, useConversation } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { CloudDesktopDrawer } from './CloudDesktopDrawer.tsx'
import { ConnectionSettings, connectionLabels } from './ConnectionSettings.tsx'
import { DotSidebar } from './DotSidebar.tsx'
import { DotThread, DotWelcome } from './DotThread.tsx'
import { DotTurn } from './DotTurn.tsx'
import { RemindersDrawer } from './RemindersDrawer.tsx'
import { downloadReport } from '../framework/sync/download-report.ts'

export function DotConversation() {
  const { preferences, status, sessions, current, error, submitting, desktopEnabled } = useConversation()
  const { desktop, height } = useAppViewport()
  const { activeSessionId, sidebarCollapsed } = preferences
  const [drawer, setDrawer] = useState<'sessions' | 'settings' | 'reminders' | 'desktop' | null>(null)
  const [draftState, setDraftState] = useState({ sessionId: activeSessionId, text: '' })
  const draft = draftState.sessionId === activeSessionId ? draftState.text : ''
  const setDraft = (text: string) => setDraftState({ sessionId: activeSessionId, text })
  const connected = status === 'connected'
  const active = sessions.find(({ id }) => id === activeSessionId)
  const messages = current?.messages ?? []
  const hasThread = messages.length > 0 || Boolean(current?.turn)
  const running = current?.turn?.executionStatus === 'running'
  const sidebarOpen = desktop ? !sidebarCollapsed : drawer === 'sessions'

  const sidebar = (
    <DotSidebar
      sessions={sessions}
      activeSessionId={activeSessionId}
      canCreate={connected && !submitting}
      onCreate={async () => {
        if (await conversationActions.create()) {
          setDraft('')
          setDrawer(null)
        }
      }}
      onSelect={(id) => {
        if (id !== activeSessionId) setDraft('')
        conversationActions.select(id)
        setDrawer(null)
      }}
      onSettings={() => setDrawer('settings')}
    />
  )

  return (
    <div className="dot-shell flex overflow-hidden" style={{ height }}>
      {desktop && sidebarOpen && (
        <aside className="dot-sidebar flex w-60 shrink-0 flex-col border-r border-border lg:w-64">
          <div className="flex min-h-15 items-center gap-2.5 px-6 pt-1">
            <span className="dot-mark size-7" aria-hidden="true"><span /></span>
            <span className="text-base font-semibold">Dot</span>
          </div>
          <div className="min-h-0 flex-1">{sidebar}</div>
        </aside>
      )}
      {!desktop && sidebarOpen && <Drawer title="会话" side="left" onClose={() => setDrawer(null)}>{sidebar}</Drawer>}
      {drawer === 'settings' && (
        <ConnectionSettings
          connection={preferences} status={status}
          onSave={conversationActions.configure} onClose={() => setDrawer(null)}
        />
      )}
      {drawer === 'reminders' && (
        <RemindersDrawer connection={preferences} sessions={sessions} activeSessionId={activeSessionId}
          onClose={() => setDrawer(null)} />
      )}
      {drawer === 'desktop' && desktopEnabled && (
        <CloudDesktopDrawer connection={preferences} onClose={() => setDrawer(null)} />
      )}
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="dot-header flex min-h-15 shrink-0 items-center justify-between gap-3 px-3 md:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <Button
              type="button" variant="ghost" size="icon" className="size-11 shrink-0 rounded-full"
              aria-label={sidebarOpen ? '收起会话列表' : '打开会话列表'} aria-expanded={sidebarOpen}
              onClick={() => desktop ? conversationActions.toggleSidebar() : setDrawer('sessions')}
            >
              <PanelLeft className="size-5" aria-hidden="true" />
            </Button>
            <span className="truncate text-sm font-semibold">{active?.title ?? 'Dot'}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {desktopEnabled && (
              <Button type="button" variant="ghost" size="icon" className="size-11 rounded-full text-muted-foreground"
                aria-label="云电脑" disabled={!connected} onClick={() => setDrawer('desktop')}>
                <Monitor className="size-5" aria-hidden="true" />
              </Button>
            )}
            <Button type="button" variant="ghost" size="icon" className="size-11 rounded-full text-muted-foreground"
              aria-label="定时提醒" disabled={!connected} onClick={() => setDrawer('reminders')}>
              <Bell className="size-5" aria-hidden="true" />
            </Button>
            <Button
              type="button" variant="ghost" className="h-11 shrink-0 gap-2 rounded-full px-3 text-muted-foreground"
              aria-label={'连接设置，' + connectionLabels[status]} onClick={() => setDrawer('settings')}
            >
              <span className="dot-connection size-1.5 rounded-full" data-status={status} aria-hidden="true" />
              <span role="status">{connectionLabels[status]}</span>
              <Settings2 className="size-4" aria-hidden="true" />
            </Button>
          </div>
        </header>
        {hasThread ? (
          <DotThread key={activeSessionId} messages={messages} onReport={(name) => downloadReport(preferences, name)}>
            {activeSessionId && (
              <DotTurn
                key={current?.turn?.id}
                turn={current?.turn ?? null} dot={current?.dot ?? null}
                permissions={current?.permissions ?? []} connected={connected}
                onStop={() => conversationActions.cancel(activeSessionId)}
                onResolve={(id, decision) => conversationActions.resolve(activeSessionId, id, decision)}
              />
            )}
          </DotThread>
        ) : (
          <>
            <DotWelcome onSuggestion={setDraft} />
            <ol aria-label="消息" />
          </>
        )}
        <footer className="w-full shrink-0">
          <div className="mx-auto w-full max-w-3xl px-4 md:px-7">
            {error && <p role="alert" className="mb-2 px-2 text-sm text-destructive">{error}</p>}
            <DotComposerInput
              value={draft} onChange={setDraft} disabled={!connected || running || submitting}
              onSend={async (text) => {
                const sent = await conversationActions.send(text)
                if (sent) setDraftState((currentDraft) => currentDraft.sessionId === activeSessionId && currentDraft.text.trim() === text
                  ? { ...currentDraft, text: '' } : currentDraft)
              }}
            />
          </div>
        </footer>
      </main>
    </div>
  )
}
