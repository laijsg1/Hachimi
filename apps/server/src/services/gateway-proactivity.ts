import type { AgentExecutor } from '../acp/agent-executor.ts'
import { EventCollapser } from '../acp/event-collapser.ts'
import type { openDatabase } from '../db/database.ts'
import { readHeartbeatPreference, readHeartbeatState, recordHeartbeatNotice, saveHeartbeatState } from '../db/heartbeat.ts'
import { getSession } from '../db/sessions.ts'
import { createCronService } from '../proactive/cron-service.ts'
import { createHeartbeat } from '../proactive/heartbeat.ts'
import type { HeartbeatOptions } from '../proactive/heartbeat.ts'
import type { GatewayEvents } from './gateway-events.ts'
import { createHeartbeatService } from './heartbeat-service.ts'
import type { createPrimaryOrchestrator } from './primary-orchestrator.ts'
import { routineService } from './routine-service.ts'

type Context = {
  db: ReturnType<typeof openDatabase>; events: GatewayEvents; executor: AgentExecutor; wake: () => void; shutdown: AbortSignal
  sessionId: string; runEpoch: string; workspace: string; primary: ReturnType<typeof createPrimaryOrchestrator>
  remindersEnabled: boolean; heartbeatOptions?: HeartbeatOptions; resetHeartbeat: boolean
}

export function gatewayProactivity(ctx: Context) {
  const { db, events, executor, sessionId, primary, workspace, heartbeatOptions } = ctx

  function updateSession(id: string) {
    const session = getSession(db, id)
    if (session) events.persistent({ type: 'session.updated', session })
    ctx.wake()
  }

  function heartbeatChanged() {
    events.persistent({ type: 'heartbeat.updated' })
  }

  const reminders = createCronService(db, ({ runId, message }) => {
    events.persistent({ type: 'scheduled_reminder', runId, message })
    updateSession(message.sessionId)
  }, Date.now, () => events.persistent({ type: 'reminder.updated' }))
  const routines = routineService(db, sessionId, ctx.runEpoch, events, primary)
  const heartbeatApi = createHeartbeatService(db, workspace, heartbeatOptions, ctx.resetHeartbeat, heartbeatChanged, () => heartbeat?.start())
  const heartbeat = heartbeatOptions && createHeartbeat(heartbeatOptions, {
    readState: () => readHeartbeatState(db),
    saveState(state) {
      saveHeartbeatState(db, state)
      heartbeatChanged()
    },
    readTasks: heartbeatApi.tasks,
    userEnabled: () => readHeartbeatPreference(db),
    target: () => sessionId,
    defer: primary.deferHeartbeat,
    async execute(sessionId, prompt, signal) {
      let providerStatus: number | undefined
      let text = ''
      const collapser = new EventCollapser()
      const result = await executor.execute({
        sessionId, text: prompt, signal: AbortSignal.any([signal, ctx.shutdown]), transient: true,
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
      heartbeatChanged()
      updateSession(sessionId)
    },
  })
  routines.start()
  if (ctx.remindersEnabled) reminders.start()
  heartbeat?.start()

  return { reminders, routines, heartbeat: heartbeatApi, async close() {
    routines.stop()
    reminders.stop()
    await heartbeat?.close()
  } }
}
