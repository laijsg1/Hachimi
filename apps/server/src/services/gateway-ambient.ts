import type { AgyUsageResponse } from '@hachimi/protocol'
import { ambientNoticeGrant } from '../db/ambient-watch.ts'
import type { AmbientDatabase } from '../db/ambient.ts'
import { getSession } from '../db/sessions.ts'
import { createAmbientScheduler } from '../proactive/ambient-scheduler.ts'
import { duringActiveHours } from '../proactive/heartbeat-policy.ts'
import type { ActiveHours } from '../proactive/heartbeat-policy.ts'
import type { OutboundHttp } from '../security/outbound-http.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { ambientConnectorPort } from './ambient-composio.ts'
import { IngestWorker } from './ambient-ingest.ts'
import { ambientOnboarding } from './ambient-onboarding.ts'
import { PatrolWorker, publicLookup } from './ambient-patrol.ts'
import type { createApps } from './apps.ts'
import { withRedactor } from './connector-redaction.ts'
import type { GatewayEvents } from './gateway-events.ts'

export type GatewayAmbientOptions = { activeHours?: ActiveHours; now?: () => number; pollEveryMs?: number }

export function ambientHoursFromEnvironment(env: NodeJS.ProcessEnv): ActiveHours | undefined {
  if (env.HACHIMI_AMBIENT_ACTIVE_HOURS === undefined && env.HACHIMI_AMBIENT_TIME_ZONE === undefined) return
  const input = env.HACHIMI_AMBIENT_ACTIVE_HOURS ?? '08:00-22:00'
  const window = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/u.exec(input)
  const timeZone = env.HACHIMI_AMBIENT_TIME_ZONE ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  if (!window) throw new Error('ambient_active_hours_invalid')
  new Intl.DateTimeFormat('en', { timeZone })
  return { startMinute: Number(window[1]) * 60 + Number(window[2]), endMinute: Number(window[3]) * 60 + Number(window[4]), timeZone }
}

type Context = {
  db: AmbientDatabase; events: GatewayEvents; outbound: OutboundHttp; vault: VaultStore; sessionId: string
  composio: ReturnType<typeof createApps>['composio']; signal: AbortSignal; wake: () => void
  quota: () => Promise<AgyUsageResponse | undefined>; options?: GatewayAmbientOptions
}

function hoursLabel({ startMinute, endMinute, timeZone }: ActiveHours) {
  const clock = (minute: number) => [Math.floor(minute / 60), minute % 60].map((part) => String(part).padStart(2, '0')).join(':')
  return startMinute === endMinute ? '全天' : clock(startMinute) + '–' + clock(endMinute) + ' · ' + timeZone
}

export function gatewayAmbient(ctx: Context) {
  const { db, events, vault, composio, sessionId, outbound } = ctx
  const now = ctx.options?.now ?? Date.now
  const activeHours = ctx.options?.activeHours ?? {
    startMinute: 480, endMinute: 1320, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }
  const audit = (reason: string) => process.stderr.write('ambient:' + reason + '\n')
  const connector = ambientConnectorPort(vault, composio.ambientAccounts, () => audit('read_denied'))
  const changed = () => events.persistent({ type: 'ambient.updated' })
  const onboarding = ambientOnboarding(db, composio.ambientAccounts, connector.match, now, hoursLabel(activeHours), changed)
  const scheduler = createAmbientScheduler({
    db, sessionId, now, activeHours, pollEveryMs: ctx.options?.pollEveryMs, signal: ctx.signal, quota: ctx.quota, live: (grant) => Boolean(connector.match(grant)),
    ingest: new IngestWorker(connector.read), patrol: new PatrolWorker(publicLookup(outbound)), changed, audit,
    cleanPublic: (snapshot) => withRedactor(vault, (redact) => ({ version: redact(snapshot.version), text: redact(snapshot.text) })),
    publish(message) {
      if (!message) return
      events.persistent({ type: 'message.created', message })
      const session = getSession(db, sessionId)
      if (session) events.persistent({ type: 'session.updated', session })
      ctx.wake()
    },
  })
  composio.observeAmbient(onboarding.reconcile)
  onboarding.reconcile()
  scheduler.start()
  return {
    ...onboarding, close: scheduler.close,
    pushLive(messageId: string) {
      const time = now()
      if (!duringActiveHours(time, activeHours)) return false
      const grant = ambientNoticeGrant(db, messageId, time)
      return Boolean(grant && connector.match(grant))
    },
  }
}
