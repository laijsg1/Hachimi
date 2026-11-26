import type { AgentExecutor } from '../acp/agent-executor.ts'
import { EventCollapser } from '../acp/event-collapser.ts'
import type { openDatabase } from '../db/database.ts'
import { readHeartbeatState, recordHeartbeatNotice, saveHeartbeatState } from '../db/heartbeat.ts'
import { getSession } from '../db/sessions.ts'
import { createCronService } from '../proactive/cron-service.ts'
import { createHeartbeat } from '../proactive/heartbeat.ts'
import type { HeartbeatOptions } from '../proactive/heartbeat.ts'
import type { GatewayEvents } from './gateway-events.ts'
import type { createTurnOrchestrator } from './turn-orchestrator.ts'

export function gatewayProactivity(db: ReturnType<typeof openDatabase>, events: GatewayEvents, executor: AgentExecutor,
  defer: ReturnType<typeof createTurnOrchestrator>['defer'], wake: () => void, shutdown: AbortSignal,
  remindersEnabled: boolean, heartbeatOptions: HeartbeatOptions | undefined, resetHeartbeat: boolean, primarySessionId: string,
) {
  function updateSession(sessionId: string) {
    const session = getSession(db, sessionId)
    if (session) events.persistent({ type: 'session.updated', session })
    wake()
  }

  const reminders = createCronService(db, ({ runId, message }) => {
    events.persistent({ type: 'scheduled_reminder', runId, message })
    updateSession(message.sessionId)
  })
  if (resetHeartbeat) {
    const state = readHeartbeatState(db)
    if (state?.paused) saveHeartbeatState(db, { ...state, paused: false, errors: 0 })
  }

  const heartbeat = heartbeatOptions && createHeartbeat(heartbeatOptions, {
    readState: () => readHeartbeatState(db),
    saveState: (state) => saveHeartbeatState(db, state),
    target: () => primarySessionId,
    defer,
    async execute(sessionId, prompt, signal) {
      let providerStatus: number | undefined
      let text = ''
      const collapser = new EventCollapser()
      const result = await executor.execute({
        sessionId, text: prompt, signal: AbortSignal.any([signal, shutdown]), transient: true,
        onProviderError(status) { providerStatus = status },
        onUpdate(update) {
          const event = collapser.consumeUpdate(update)
          if (event.type === 'text' && text.length < 8193) text += event.text.slice(0, 8193 - text.length)
        },
        async onPermission() { return { outcome: 'cancelled' } },
      })
      return result === 'completed' ? { text } : { status: providerStatus }
    },
    publish(sessionId, text, state) {
      const message = recordHeartbeatNotice(db, sessionId, text, Date.now(), state)
      events.persistent({ type: 'message.created', message })
      updateSession(sessionId)
    },
  })
  if (remindersEnabled) reminders.start()
  heartbeat?.start()

  return { reminders, async close() {
    reminders.stop()
    await heartbeat?.close()
  } }
}
