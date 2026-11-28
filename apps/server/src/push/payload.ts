import { taskSessionIdSchema } from '@hachimi/protocol'

const alerts = {
  permission: { title: '需要操作确认', body: '打开 Dot 查看待确认操作' },
  done: { title: '任务已完成', body: '打开 Dot 查看任务结果' },
  scheduled_reminder: { title: '定时提醒', body: '打开 Dot 查看提醒' },
  ambient: { title: '关注雷达有新进展', body: '打开 Dot 查看详情' },
  heartbeat: { title: '巡检通知', body: '打开 Dot 查看巡检' },
}

export type PushNotification = {
  id: string; kind: keyof typeof alerts; sessionId: string; eventId: string; expiresAtMs?: number; taskSessionId?: string
}

function routingId(value: string) {
  return /^[A-Za-z0-9_-]{1,128}$/u.test(value) ? value : undefined
}

export function pushPayload({ kind, sessionId: rawSession, eventId: rawEvent, taskSessionId }: PushNotification) {
  if (!Object.hasOwn(alerts, kind)) return
  const sessionId = routingId(rawSession)
  const eventId = routingId(rawEvent)
  if (!sessionId || !eventId) return
  const route = kind === 'permission' ? { permissionId: eventId }
    : kind === 'scheduled_reminder' ? { runId: eventId }
      : kind === 'done' ? { turnId: eventId } : {}
  const taskRoute = (kind === 'permission' || kind === 'done') && taskSessionId === sessionId && taskSessionIdSchema.safeParse(taskSessionId).success
    ? { taskSessionId } : {}
  return JSON.stringify({
    aps: { alert: alerts[kind], sound: 'default', 'thread-id': sessionId },
    body: { kind, sessionId, ...route, ...taskRoute },
  })
}
