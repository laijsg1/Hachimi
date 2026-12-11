import { taskSessionIdSchema } from '@hachimi/protocol'
import type { SupportedLocale } from '@hachimi/protocol'

const alerts = {
  'zh-CN': {
    permission: { title: '需要操作确认', body: '打开 Hachimi 查看待确认操作' },
    done: { title: '任务已完成', body: '打开 Hachimi 查看任务结果' },
    scheduled_reminder: { title: '定时提醒', body: '打开 Hachimi 查看提醒' },
    ambient: { title: '关注雷达有新进展', body: '打开 Hachimi 查看详情' },
    heartbeat: { title: '巡检通知', body: '打开 Hachimi 查看巡检' },
  },
  en: {
    permission: { title: 'Approval Required', body: 'Open Hachimi to review the pending action' },
    done: { title: 'Task Completed', body: 'Open Hachimi to view the result' },
    scheduled_reminder: { title: 'Scheduled Reminder', body: 'Open Hachimi to view the reminder' },
    ambient: { title: 'New Radar Update', body: 'Open Hachimi to view details' },
    heartbeat: { title: 'Check-in Notice', body: 'Open Hachimi to view the update' },
  },
} satisfies Record<SupportedLocale, Record<string, { title: string; body: string }>>

export type PushKind = keyof (typeof alerts)['zh-CN']

export type PushAlertPreview = {
  sourceLabel: string
  urgency: 'high' | 'medium'
  title: string
  summary?: string
  sender?: string
  subject?: string
  count: number
}

export type PushNotification = {
  id: string
  kind: PushKind
  sessionId: string
  eventId: string
  expiresAtMs?: number
  taskSessionId?: string
  locale?: SupportedLocale
  variant?: 'alert'
  alertPreview?: PushAlertPreview
}

const maxApnsPayloadBytes = 4096

function clampChars(text: string, max: number) {
  const clean = text.replace(/\s+/gu, ' ').trim()
  if (clean.length <= max) return clean
  let end = max
  if (end > 0 && clean.charCodeAt(end - 1) >= 0xd800 && clean.charCodeAt(end - 1) <= 0xdbff) end--
  return clean.slice(0, end).trim()
}

function buildAmbientAlertCopy(
  locale: SupportedLocale,
  preview: PushAlertPreview,
  titleMax = 64,
  bodyMax = 140,
) {
  const source = clampChars(preview.sourceLabel, 24)
  const titleText = clampChars(preview.title, titleMax)
  const sender = preview.sender ? clampChars(preview.sender, 48) : ''
  const detailText = preview.summary ?? preview.subject ?? ''
  if (locale === 'en') {
    const urgency = preview.urgency === 'high' ? 'Urgent' : 'Important'
    const prefix = `[${urgency} · ${source}] `
    if (preview.count > 1) {
      const detail = [titleText, sender].filter(Boolean).join(' · ')
      return {
        title: prefix + `${preview.count} important alerts`,
        body: clampChars(detail || 'Open Hachimi to view details', bodyMax),
      }
    }
    const detail = [sender, detailText].filter(Boolean).join(' · ')
    return {
      title: prefix + titleText,
      body: clampChars(detail || 'Open Hachimi to view details', bodyMax),
    }
  }
  const urgency = preview.urgency === 'high' ? '紧急' : '重要'
  const prefix = `【${urgency} · ${source}】`
  if (preview.count > 1) {
    const detail = [titleText, sender].filter(Boolean).join(' · ')
    return {
      title: prefix + `共 ${preview.count} 条重要提醒`,
      body: clampChars(detail || '打开 Hachimi 查看详情', bodyMax),
    }
  }
  const detail = [sender, detailText].filter(Boolean).join(' · ')
  return {
    title: prefix + titleText,
    body: clampChars(detail || '打开 Hachimi 查看详情', bodyMax),
  }
}

function routingId(value: string) {
  return /^[A-Za-z0-9_-]{1,128}$/u.test(value) ? value : undefined
}

export function pushPayload({ kind, sessionId: rawSession, eventId: rawEvent, taskSessionId, locale, variant, alertPreview }: PushNotification) {
  const effectiveLocale: SupportedLocale = locale ?? 'zh-CN'
  const localizedAlerts = alerts[effectiveLocale]
  if (!Object.hasOwn(localizedAlerts, kind)) return
  const sessionId = routingId(rawSession)
  const eventId = routingId(rawEvent)
  if (!sessionId || !eventId) return
  const genericAmbientAlert = effectiveLocale === 'en'
    ? { title: 'New Important Alert', body: 'Open Hachimi to view details' }
    : { title: '有新的重要提醒', body: '打开 Hachimi 查看详情' }
  const alert = kind === 'ambient' && variant === 'alert'
    ? (alertPreview ? buildAmbientAlertCopy(effectiveLocale, alertPreview) : genericAmbientAlert)
    : localizedAlerts[kind]
  const route = kind === 'permission' ? { permissionId: eventId }
    : kind === 'scheduled_reminder' ? { runId: eventId }
      : kind === 'done' ? { turnId: eventId } : {}
  const taskRoute = (kind === 'permission' || kind === 'done') && taskSessionId === sessionId && taskSessionIdSchema.safeParse(taskSessionId).success
    ? { taskSessionId } : {}
  const serialize = (value: { title: string; body: string }) => JSON.stringify({
    aps: { alert: value, sound: 'default', 'thread-id': sessionId },
    body: { kind, sessionId, ...route, ...taskRoute },
  })
  const encoded = serialize(alert)
  if (Buffer.byteLength(encoded, 'utf8') <= maxApnsPayloadBytes) return encoded
  if (kind === 'ambient' && variant === 'alert' && alertPreview) {
    const compact = serialize(buildAmbientAlertCopy(effectiveLocale, alertPreview, 40, 60))
    if (Buffer.byteLength(compact, 'utf8') <= maxApnsPayloadBytes) return compact
    return serialize(genericAmbientAlert)
  }
  return encoded
}
