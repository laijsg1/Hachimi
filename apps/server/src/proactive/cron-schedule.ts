import type { RoutinePreviewRequest, RoutinePreviewResponse } from '@hachimi/protocol'
import { CronExpressionParser } from 'cron-parser'

const dayMs = 86_400_000

function offsetReader(timeZone: string) {
  if (/^[+-]/u.test(timeZone)) throw new Error('必须使用 IANA 时区')
  const formatter = new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'longOffset' })
  return (instant: number) => {
    const offset = formatter.formatToParts(instant).find(({ type }) => type === 'timeZoneName')?.value ?? ''
    const parts = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/u.exec(offset)
    if (!parts) return 0
    const [, sign, hours, minutes, seconds] = parts
    return (sign === '-' ? -1 : 1) * (Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds ?? 0)) * 1000
  }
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
  if (![5, 6].includes(fields.length) || /\bH\b/iu.test(expression)) throw new Error('Cron 表达式无效')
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

export function nextCronRun(expression: string, timeZone: string, now: number) {
  return schedule(expression, timeZone)(now)
}

export function previewCron(input: RoutinePreviewRequest, now: number): RoutinePreviewResponse {
  const next = schedule(input.expression, input.timeZone)
  const nextRuns = Array.from({ length: 3 }, () => {
    now = next(now)
    return now
  })
  return { nextRuns, formattedRuns: nextRuns.map((instant) => new Date(instant).toISOString()) }
}
