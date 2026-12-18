import type { AgyUsageResponse, MessageV2 } from '@hachimi/protocol'
import { ambientAlertBlocked, ambientAlertWithinLimits } from '../db/ambient-alerts.ts'
import { createAmbientRepeatThemePort } from '../db/ambient-alert-themes.ts'
import { ambientClusters, ambientCrossSourcePublicQueries, ambientNoticeGrant, ambientObjectSeen } from '../db/ambient-watch.ts'
import { captureAmbientPrivacy, type CompareAmbientContext } from '../db/ambient-patrol-context.ts'
import { currentAmbientGrant, isChatAmbientGrant } from '../db/ambient.ts'
import type { AmbientDatabase, AmbientGrant } from '../db/ambient.ts'
import { namesPrivateRepository, rememberPrivateRepositories } from '../db/ambient-repositories.ts'
import { transaction } from '../db/database.ts'
import { activeMemoryItems } from '../db/memory-items.ts'
import { getSession } from '../db/sessions.ts'
import { readUserLocale } from '../db/workbench-state.ts'
import { createAmbientScheduler } from '../proactive/ambient-scheduler.ts'
import { duringActiveHours } from '../proactive/heartbeat-policy.ts'
import type { ActiveHours } from '../proactive/heartbeat-policy.ts'
import type { OutboundHttp } from '../security/outbound-http.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { compareAmbient, sanitizePriorAlertSummary } from './ambient-comparison.ts'
import type { AmbientInference } from './ambient-inference.ts'
import { ambientConnectorPort } from './ambient-composio.ts'
import { publishPendingInvites, writeBackfillSummary } from './ambient-timeline.ts'
import { cleanPublicUrl, projectAmbientText, safeSearchText, sanitizePrivateAlertText, sensitiveQueryKey } from './ambient-public-data.ts'
import { stripHtmlCssToText } from './ambient-text.ts'
import { ambientGrantLabel } from './ambient-sources.ts'
import type { AmbientRepeatThemePort } from './ambient-alerts.ts'
import { IngestWorker } from './ambient-ingest.ts'
import type { IngestAlertOptions } from './ambient-ingest.ts'
import { ambientOnboarding } from './ambient-onboarding.ts'
import { PatrolWorker, publicLookup } from './ambient-patrol.ts'
import type { createApps } from './apps.ts'
import { withRedactor } from './connector-redaction.ts'
import type { GatewayEvents } from './gateway-events.ts'

export type GatewayAmbientOptions = {
  activeHours?: ActiveHours
  now?: () => number
  pollEveryMs?: number
  quota?: () => Promise<AgyUsageResponse | undefined>
}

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
  composio: Pick<ReturnType<typeof createApps>['composio'], 'ambientAccounts' | 'observeAmbient'>; signal: AbortSignal; wake: () => void
  onChanged?: () => void
  quota: () => Promise<AgyUsageResponse | undefined>; options?: GatewayAmbientOptions; channel?: AmbientInference; credentials: readonly string[]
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
  const scrub = <T>(use: (redact: (text: string) => string) => T) =>
    withRedactor(vault, use, { allowUnconfigured: true, credentials: ctx.credentials })
  const connector = ambientConnectorPort(vault, composio.ambientAccounts, () => audit('read_denied'), ctx.credentials, outbound)
  const changed = () => {
    ctx.onChanged?.()
    events.persistent({ type: 'ambient.updated' })
  }
  function publish(message: MessageV2) {
    events.persistent({ type: 'message.created', message })
    const session = getSession(db, sessionId)
    if (session) events.persistent({ type: 'session.updated', session })
  }
  function allowPublic(text: string) {
    return scrub((redact) => {
      const safe = (value: string) => !value.includes('[链接已隐藏]') && safeSearchText(value)
        && redact(value) === value && !namesPrivateRepository(db, value)
      if (!safe(text) || projectAmbientText(text, redact).includes('[链接已隐藏]')) return false
      for (const [raw] of text.matchAll(/(?:https?:\/\/|www\.)[^\s<>"'|（）【】「」『』，。！？；：、]*/giu)) {
        const stripped = raw.replace(/[)\]}]+$/u, '')
        const clean = cleanPublicUrl(stripped)
        if (!clean || stripped.includes('#')) return false
        try {
          if (!safe(decodeURIComponent(clean))) return false
          const parsed = new URL(/^www\./iu.test(stripped) ? 'https://' + stripped : stripped)
          for (const [key, val] of parsed.searchParams.entries()) {
            if (sensitiveQueryKey.test(key) || !safe(key) || !safe(val)) return false
          }
        } catch (error) {
          if (error instanceof URIError || error instanceof TypeError) return false
          throw error
        }
      }
      return true
    })
  }
  const isLiveGrant = (grant: AmbientGrant) => isChatAmbientGrant(grant) || Boolean(connector.match(grant))
  const onboarding = ambientOnboarding(db, composio.ambientAccounts, connector.match, now, hoursLabel(activeHours), changed, () => {
    const messages = publishPendingInvites(db, sessionId, now())
    messages.forEach(publish)
    return messages.length > 0
  }, allowPublic)
  const sourceLabel = (grant: AmbientGrant) => ambientGrantLabel(grant)
  const alertConfig: IngestAlertOptions & {
    repeatThemes?: (grant: AmbientGrant) => AmbientRepeatThemePort
  } = {
    sourceLabel,
    locale: () => readUserLocale(db),
    isBlocked: (grant, id, version) => ambientAlertBlocked(db, grant.id, id, version, now()),
    canAlert: (grant, time) => ambientAlertWithinLimits(db, grant.id, time),
    repeatThemes: (grant) => createAmbientRepeatThemePort(db, grant, {
      sanitizeLabel: (text) => scrub((redact) => sanitizePrivateAlertText(stripHtmlCssToText(text), redact)),
    }),
    onError: () => audit('alert_failed'),
  }
  const ingestOptions = {
    channel: ctx.channel!,
    memory: () => activeMemoryItems(db),
    scrub,
    privacyRevision: () => captureAmbientPrivacy(db),
    observeRepositories: (grant: AmbientGrant, privateRepos: readonly string[], publicRepos: readonly string[]) => {
      if (!privateRepos.length && !publicRepos.length) return
      transaction(db, () => {
        if (currentAmbientGrant(db, grant)) rememberPrivateRepositories(db, grant.id, privateRepos, publicRepos)
      })
    },
    blocksRepository: (query: string) => namesPrivateRepository(db, query),
    seen: (grant: AmbientGrant, id: string, version: string) => ambientObjectSeen(db, grant, id, version),
    clusters: (grant: AmbientGrant, time: number) => ambientClusters(db, grant, time),
    otherSources: (grant: AmbientGrant, time: number) => ambientCrossSourcePublicQueries(db, grant.id, time),
    alerts: alertConfig,
  }
  const scheduler = createAmbientScheduler({
    db, sessionId, now, activeHours, pollEveryMs: ctx.options?.pollEveryMs, signal: ctx.signal, quota: ctx.options?.quota ?? ctx.quota, live: isLiveGrant,
    vaultReady: () => vault.status().status !== 'locked',
    scrub,
    alertSourceLabel: sourceLabel,
    alertLocale: () => readUserLocale(db),
    ingest: ctx.channel && new IngestWorker(connector.read, ingestOptions),
    summarize: (grant, state, time) => writeBackfillSummary(db, sessionId, grant, state, time),
    patrol: new PatrolWorker(publicLookup(outbound)), changed, audit,
    allowPublic: ({ resolvedPublicQuery, publicSearchQuery, entityId }) => scrub((redact) =>
      !namesPrivateRepository(db, publicSearchQuery ?? entityId)
      && [resolvedPublicQuery, publicSearchQuery ?? entityId].every((text) => redact(text) === text)),
    compare: (anchor, previous, snapshot, signal, watchTarget, compareContext, beforePrompt) => {
      const [before, after, cleanAnchor, cleanContext] = scrub((redact) => {
        const clean = ({ version, text, fingerprint, seenItems }: typeof snapshot) => ({
          version: redact(version),
          text: redact(text),
          fingerprint,
          ...(seenItems && { seenItems }),
        })
        const cleanAlerts = compareContext?.priorAlerts?.map((alert) => ({
          ...alert,
          summary: sanitizePriorAlertSummary(alert.summary, redact),
        })).filter((alert) => alert.summary.length > 0)
        const nextContext: CompareAmbientContext | undefined = compareContext
          ? {
              ...(compareContext.firstPollCheck && { firstPollCheck: true }),
              ...(cleanAlerts && cleanAlerts.length > 0 && { priorAlerts: cleanAlerts }),
            }
          : undefined
        return [previous && clean(previous), clean(snapshot), projectAmbientText(anchor, redact), nextContext] as const
      })
      return compareAmbient(
        ctx.channel,
        cleanAnchor,
        before,
        after,
        signal,
        (text) => scrub((redact) => redact(text)),
        now(),
        watchTarget,
        cleanContext,
        beforePrompt ? { beforePrompt } : undefined,
      )
    },
    publish(message) {
      if (!message) return
      publish(message)
      ctx.wake()
    },
  })
  composio.observeAmbient(onboarding.reconcile)
  onboarding.reconcile()
  scheduler.start()
  return {
    ...onboarding, close: scheduler.close,
    tick: scheduler.tick,
    ingestEnabled: Boolean(ctx.channel),
    pushLive(messageId: string) {
      const time = now()
      if (!duringActiveHours(time, activeHours)) return false
      const grant = ambientNoticeGrant(db, messageId, time)
      return Boolean(grant && isLiveGrant(grant))
    },
  }
}
