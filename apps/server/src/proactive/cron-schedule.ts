import type { RoutinePreviewRequest, RoutinePreviewResponse } from '@hachimi/protocol'
import { CronExpressionParser } from 'cron-parser'

const dayMs = 86_400_000
const oneShotIsoPattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?$/iu

function offsetReader(timeZone: string) {
  if (!timeZone || /^[+-]/u.test(timeZone)) throw new Error('必须使用 IANA 时区')
  const formatter = new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'longOffset' })
  return (instant: number) => {
    const offset = formatter.formatToParts(instant).find(({ type }) => type === 'timeZoneName')?.value ?? ''
    const parts = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/u.exec(offset)
    if (!parts) return 0
    const [, sign, hours, minutes, seconds] = parts
    return (sign === '-' ? -1 : 1) * (Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds ?? 0)) * 1000
  }
}

export function isValidIanaTimeZone(timeZone: string) {
  try {
    offsetReader(timeZone)
    return true
  } catch {
    return false
  }
}

export function resolveSystemTimeZone() {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (typeof resolved === 'string' && isValidIanaTimeZone(resolved)) return resolved
  } catch {
    // fallback to UTC below when host runtime exposes no valid IANA time zone
  }
  return 'UTC'
}

export function formatCurrentLocalTime(now = Date.now(), timeZone = resolveSystemTimeZone()) {
  const safeZone = isValidIanaTimeZone(timeZone) ? timeZone : 'UTC'
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now)
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)?.value ?? '00'
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}（${safeZone}）`
}

export function isOneShotExpression(expression: string) {
  return /^at:/iu.test(expression.trim())
}

function resolveWallClockInstant(wall: number, offsetAt: (instant: number) => number) {
  const earlierOffset = offsetAt(wall - 2 * dayMs)
  const laterOffset = offsetAt(wall + 2 * dayMs)
  const first = wall - Math.max(earlierOffset, laterOffset)
  const last = wall - Math.min(earlierOffset, laterOffset)
  if (first + offsetAt(first) === wall) return first
  if (last + offsetAt(last) === wall) return last
  return null
}

export function parseOneShotAtMs(expression: string, timeZone: string) {
  const offsetAt = offsetReader(timeZone)
  const trimmed = expression.trim()
  if (!isOneShotExpression(trimmed)) throw new Error('一次性提醒表达式必须以 at: 开头')
  const raw = trimmed.slice(3).trim()
  const match = oneShotIsoPattern.exec(raw)
  if (!match) throw new Error('一次性提醒时间格式无效，需为 ISO-8601')
  const [, y, m, d, hh, mm, ss = '0', msRaw = '', zone] = match
  const year = Number(y)
  const month = Number(m)
  const day = Number(d)
  const hour = Number(hh)
  const minute = Number(mm)
  const second = Number(ss)
  const ms = Number(msRaw.padEnd(3, '0'))
  const wall = Date.UTC(year, month - 1, day, hour, minute, second, ms)
  const check = new Date(wall)
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day
    || check.getUTCHours() !== hour || check.getUTCMinutes() !== minute || check.getUTCSeconds() !== second) {
    throw new Error('一次性提醒日期时间无效')
  }
  if (zone) {
    if (zone.toUpperCase() === 'Z') return wall
    const sign = zone.startsWith('-') ? -1 : 1
    const offsetHours = Number(zone.slice(1, 3))
    const offsetMinutes = Number(zone.slice(4, 6))
    if (offsetHours > 23 || offsetMinutes > 59) throw new Error('一次性提醒时区偏移无效')
    return wall - sign * (offsetHours * 3600 + offsetMinutes * 60) * 1000
  }
  const instant = resolveWallClockInstant(wall, offsetAt)
  if (instant === null) throw new Error('一次性提醒时间在目标时区中不存在')
  return instant
}

function firstOffsetChange(offsetAt: (instant: number) => number, start: number, end: number) {
  const initial = offsetAt(start)
  while (end - start > 1) {
    const middle = start + Math.floor((end - start) / 2)
    if (offsetAt(middle) === initial) start = middle
    else end = middle
  }
  return end
}

function schedule(expression: string, timeZone: string) {
  const fields = expression.trim().split(/\s+/u)
  // P4: reject 6-field second-level cron expressions; only standard 5-field minute-or-coarser cron is allowed
  if (fields.length !== 5 || /\bH\b/iu.test(expression)) throw new Error('Cron 表达式无效，仅支持标准 5 字段')
  const offsetAt = offsetReader(timeZone)

  return (after: number) => {
    let cursor = after + offsetAt(after)
    for (;;) {
      const wall = CronExpressionParser.parse(fields.join(' '), { currentDate: new Date(cursor), tz: 'UTC' }).next().getTime()
      const earlierOffset = offsetAt(wall - 2 * dayMs)
      const laterOffset = offsetAt(wall + 2 * dayMs)
      const first = wall - Math.max(earlierOffset, laterOffset)
      const last = wall - Math.min(earlierOffset, laterOffset)
      const firstValid = first + offsetAt(first) === wall
      if (firstValid && first > after) return first
      if (!firstValid && last + offsetAt(last) === wall && last > after) return last

      if (last > first && offsetAt(first) !== offsetAt(last)) {
        const transition = firstOffsetChange(offsetAt, first, last)
        cursor = Math.max(wall, transition + Math.max(earlierOffset, laterOffset) - 1)
      } else cursor = wall
    }
  }
}

export function normalizeReminderExpression(input: { expression?: string; runAt?: string; timeZone: string }, now?: number) {
  if (input.runAt !== undefined) {
    const rawRunAt = input.runAt.trim().replace(/^at:/iu, '').trim()
    const normalizedAt = `at:${rawRunAt}`
    if (input.expression !== undefined) {
      const exprTrimmed = input.expression.trim()
      if (exprTrimmed.toLowerCase() !== normalizedAt.toLowerCase()) {
        throw new Error('Cron 表达式与一次性时间 runAt 不可同时冲突指定')
      }
    }
    const targetMs = parseOneShotAtMs(normalizedAt, input.timeZone)
    if (now !== undefined && targetMs <= now) throw new Error('一次性提醒时间必须晚于当前时间')
    return normalizedAt
  }
  if (input.expression !== undefined) {
    const trimmed = input.expression.trim()
    if (isOneShotExpression(trimmed)) {
      const normalizedAt = `at:${trimmed.slice(3).trim()}`
      const targetMs = parseOneShotAtMs(normalizedAt, input.timeZone)
      if (now !== undefined && targetMs <= now) throw new Error('一次性提醒时间必须晚于当前时间')
      return normalizedAt
    }
    schedule(trimmed, input.timeZone)(now ?? Date.now())
    return trimmed
  }
  throw new Error('必须提供 Cron 表达式或一次性时间 runAt')
}

export function nextCronRun(expression: string, timeZone: string, now: number): number | null {
  if (isOneShotExpression(expression)) {
    const targetMs = parseOneShotAtMs(expression, timeZone)
    return targetMs > now ? targetMs : null
  }
  return schedule(expression, timeZone)(now)
}

export function previewCron(input: RoutinePreviewRequest, now: number): RoutinePreviewResponse {
  if (isOneShotExpression(input.expression)) {
    const targetMs = parseOneShotAtMs(input.expression, input.timeZone)
    if (targetMs <= now) throw new Error('一次性提醒时间必须晚于当前时间')
    return { nextRuns: [targetMs], formattedRuns: [new Date(targetMs).toISOString()] }
  }
  const next = schedule(input.expression, input.timeZone)
  const nextRuns = Array.from({ length: 3 }, () => {
    now = next(now)
    return now
  })
  return { nextRuns, formattedRuns: nextRuns.map((instant) => new Date(instant).toISOString()) }
}
