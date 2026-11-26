export function activeHeartbeatTasks(content: string) {
  const lines = content.replace(/<!--[\s\S]*?(?:-->|$)/gu, (comment) => comment.replace(/[^\n]/gu, ''))
    .split(/\r?\n/u)
  const tasks: string[] = []
  let active = false
  let fence: string | undefined
  for (const line of lines) {
    const fenceMark = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line)
    const mark = fenceMark?.[1]
    if (mark) {
      if (!fence) fence = mark
      else if (fence[0] === mark[0] && mark.length >= fence.length && !fenceMark[2]?.trim()) fence = undefined
      continue
    }
    if (fence) continue
    const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/u.exec(line)
    if (heading && (heading[1]?.length ?? 0) <= 2) {
      active = heading[1] === '##' && /^Active Tasks(?:[ \t]+#+)?[ \t]*$/iu.test(heading[2] ?? '')
      continue
    }
    if (active && !heading && line.trim() && !/^\s*[-*+]\s*(?:\[\s?\]\s*)?$/u.test(line)) tasks.push(line)
  }
  return tasks.join('\n').trim()
}

export function _heartbeatHasActiveTasks(content: string) {
  return activeHeartbeatTasks(content).length > 0
}

export type ActiveHours = { startMinute: number; endMinute: number; timeZone: string }

export function localHeartbeatTime(now: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now)
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)?.value
  return { day: [part('year'), part('month'), part('day')].join('-'), minute: Number(part('hour')) * 60 + Number(part('minute')) }
}

export function duringActiveHours(now: number, hours: ActiveHours) {
  const { startMinute: start, endMinute: end, timeZone } = hours
  const { minute } = localHeartbeatTime(now, timeZone)
  if (start === end) return true
  return start < end ? minute >= start && minute < end : minute >= start || minute < end
}

export function shouldNotify(response: string) {
  return /^[\t\r\n ]*\{[\t\r\n ]*"should_notify"[\t\r\n ]*:[\t\r\n ]*true[\t\r\n ]*\}[\t\r\n ]*$/u.test(response)
}
