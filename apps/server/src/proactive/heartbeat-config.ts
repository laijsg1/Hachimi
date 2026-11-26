import type { HeartbeatOptions } from './heartbeat.ts'

function integer(value: string | undefined, fallback: number, min: number, max: number) {
  if (value === undefined) return fallback
  const number = Number(value)
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error('Heartbeat 数值配置无效')
  }
  return number
}

export function heartbeatFromEnvironment(env: NodeJS.ProcessEnv, workspace: string, isolated: boolean): HeartbeatOptions | undefined {
  if ((env.HACHIMI_HEARTBEAT_ENABLED ?? 'false') === 'false') return
  if (env.HACHIMI_HEARTBEAT_ENABLED !== 'true') throw new Error('Heartbeat 开关必须为 true 或 false')
  const window = env.HACHIMI_HEARTBEAT_ACTIVE_HOURS ?? '08:00-22:00'
  const hours = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/u.exec(window)
  const timeZone = env.HACHIMI_HEARTBEAT_TIME_ZONE ?? 'UTC'
  if (!hours || /^[+-]/u.test(timeZone)) throw new Error('Heartbeat 活动时段配置无效')
  new Intl.DateTimeFormat('en', { timeZone })
  const interval = isolated ? env.HACHIMI_TEST_HEARTBEAT_INTERVAL_MS : undefined
  return {
    workspace,
    intervalMs: interval === undefined ? integer(env.HACHIMI_HEARTBEAT_INTERVAL_MS, 1_800_000, 60_000, 86_400_000)
      : integer(interval, 1000, 100, 60_000),
    activeHours: { startMinute: Number(hours[1]) * 60 + Number(hours[2]), endMinute: Number(hours[3]) * 60 + Number(hours[4]), timeZone },
    dailyLimit: integer(env.HACHIMI_HEARTBEAT_DAILY_LIMIT, 12, 2, 100),
    errorLimit: integer(env.HACHIMI_HEARTBEAT_ERROR_LIMIT, 3, 1, 10),
  }
}
