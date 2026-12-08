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

export type PushNotification = {
  id: string
  kind: PushKind
  sessionId: string
  eventId: string
  expiresAtMs?: number
  taskSessionId?: string
  locale?: SupportedLocale
  variant?: 'alert'
}

function routingId(value: string) {
  return /^[A-Za-z0-9_-]{1,128}$/u.test(value) ? value : undefined
}

export function pushPayload({ kind, sessionId: rawSession, eventId: rawEvent, taskSessionId, locale, variant }: PushNotification) {
  const localizedAlerts = alerts[locale ?? 'zh-CN']
  if (!Object.hasOwn(localizedAlerts, kind)) return
  const sessionId = routingId(rawSession)
  const eventId = routingId(rawEvent)
  if (!sessionId || !eventId) return
  const alert = kind === 'ambient' && variant === 'alert'
    ? (locale === 'en'
      ? { title: 'New Important Alert', body: 'Open Hachimi to view details' }
      : { title: '有新的重要提醒', body: '打开 Hachimi 查看详情' })
    : localizedAlerts[kind]
  const route = kind === 'permission' ? { permissionId: eventId }
    : kind === 'scheduled_reminder' ? { runId: eventId }
      : kind === 'done' ? { turnId: eventId } : {}
  const taskRoute = (kind === 'permission' || kind === 'done') && taskSessionId === sessionId && taskSessionIdSchema.safeParse(taskSessionId).success
    ? { taskSessionId } : {}
  return JSON.stringify({
    aps: { alert, sound: 'default', 'thread-id': sessionId },
    body: { kind, sessionId, ...route, ...taskRoute },
  })
}
