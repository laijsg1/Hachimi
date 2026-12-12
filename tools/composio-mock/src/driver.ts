import { createSeedWorld } from './seed-world.ts'
import type {
  ComposioWorldDriver,
  MockExecutionRecord,
  MockWorldState,
  WorldIncrementalEvent,
} from './types.ts'

export function replaceWorldState(target: MockWorldState, next: MockWorldState): void {
  target.emails = next.emails
  target.drafts = next.drafts
  target.githubRepos = next.githubRepos
  target.githubIssues = next.githubIssues
  target.driveFiles = next.driveFiles
  target.slackChannels = next.slackChannels
  target.slackMessages = next.slackMessages
  target.calendarEvents = next.calendarEvents
  target.notionPages = next.notionPages
  target.linearIssues = next.linearIssues
  target.outlookMessages = next.outlookMessages
  target.confluencePages = next.confluencePages
  target.todoistTasks = next.todoistTasks
}

function upsertBy<T>(list: T[], item: T, match: (existing: T) => boolean, prepend = true): void {
  const index = list.findIndex(match)
  if (index >= 0) {
    list[index] = item
  } else if (prepend) {
    list.unshift(item)
  } else {
    list.push(item)
  }
}

export function createWorldDriver(options: {
  world: MockWorldState
  executions: MockExecutionRecord[]
  getNow: () => number
  setNow: (nextNow: () => number) => void
  onReset?: () => void
}): ComposioWorldDriver {
  const { world, executions, getNow, setNow, onReset } = options

  return {
    seedWorld(snapshot: Partial<MockWorldState>): void {
      if (snapshot.emails) world.emails = [...snapshot.emails]
      if (snapshot.drafts) world.drafts = [...snapshot.drafts]
      if (snapshot.githubRepos) world.githubRepos = [...snapshot.githubRepos]
      if (snapshot.githubIssues) world.githubIssues = [...snapshot.githubIssues]
      if (snapshot.driveFiles) world.driveFiles = [...snapshot.driveFiles]
      if (snapshot.slackChannels) world.slackChannels = [...snapshot.slackChannels]
      if (snapshot.slackMessages) world.slackMessages = [...snapshot.slackMessages]
      if (snapshot.calendarEvents) world.calendarEvents = [...snapshot.calendarEvents]
      if (snapshot.notionPages) world.notionPages = [...snapshot.notionPages]
      if (snapshot.linearIssues) world.linearIssues = [...snapshot.linearIssues]
      if (snapshot.outlookMessages) world.outlookMessages = [...snapshot.outlookMessages]
      if (snapshot.confluencePages) world.confluencePages = [...snapshot.confluencePages]
      if (snapshot.todoistTasks) world.todoistTasks = [...snapshot.todoistTasks]
    },

    injectEvent(event: WorldIncrementalEvent): void {
      const nowMs = getNow()
      const isoNow = new Date(nowMs).toISOString()

      switch (event.toolkit) {
        case 'gmail': {
          const item = { ...event.email, timestampMs: event.email.timestampMs ?? nowMs }
          upsertBy(world.emails, item, (e) => e.id === item.id)
          break
        }
        case 'slack': {
          if (event.channel) {
            upsertBy(world.slackChannels, event.channel, (c) => c.id === event.channel!.id, false)
          }
          const ts = event.message.ts ?? `${Math.floor(nowMs / 1000)}.${String(world.slackMessages.length + 1).padStart(6, '0')}`
          const item = { ...event.message, ts }
          upsertBy(world.slackMessages, item, (m) => m.channelId === item.channelId && m.ts === item.ts, false)
          break
        }
        case 'github': {
          if (event.kind === 'repo') {
            const item = { ...event.repo, updated_at: event.repo.updated_at ?? isoNow }
            upsertBy(world.githubRepos, item, (r) => r.id === item.id || r.full_name === item.full_name)
          } else {
            const item = { ...event.issue, updated_at: event.issue.updated_at ?? isoNow }
            upsertBy(world.githubIssues, item, (i) => i.id === item.id)
          }
          break
        }
        case 'googledrive': {
          const item = { ...event.file, modifiedTime: event.file.modifiedTime ?? isoNow }
          upsertBy(world.driveFiles, item, (f) => f.id === item.id)
          break
        }
        case 'googlecalendar': {
          const item = { ...event.event, updatedIso: event.event.updatedIso ?? isoNow }
          upsertBy(world.calendarEvents, item, (e) => e.id === item.id, false)
          break
        }
        case 'notion': {
          const item = { ...event.page, lastEditedIso: event.page.lastEditedIso ?? isoNow }
          upsertBy(world.notionPages, item, (p) => p.id === item.id)
          break
        }
        case 'linear': {
          const item = { ...event.issue, updatedAtIso: event.issue.updatedAtIso ?? isoNow }
          upsertBy(world.linearIssues, item, (i) => i.id === item.id)
          break
        }
        case 'outlook': {
          const receivedAtMs = event.message.receivedAtMs ?? nowMs
          const lastModifiedAtMs = event.message.lastModifiedAtMs ?? receivedAtMs
          const item = { ...event.message, receivedAtMs, lastModifiedAtMs }
          upsertBy(world.outlookMessages, item, (m) => m.id === item.id)
          break
        }
        case 'confluence': {
          const item = { ...event.page, updatedAtIso: event.page.updatedAtIso ?? isoNow }
          upsertBy(world.confluencePages, item, (p) => p.id === item.id)
          break
        }
        case 'todoist': {
          const addedAtIso = event.task.addedAtIso ?? isoNow
          const updatedAtIso = event.task.updatedAtIso ?? addedAtIso
          const item = { ...event.task, addedAtIso, updatedAtIso }
          upsertBy(world.todoistTasks, item, (t) => t.id === item.id)
          break
        }
      }
    },

    getExecutions(): readonly MockExecutionRecord[] {
      return executions.slice()
    },

    clearExecutions(): void {
      executions.length = 0
    },

    resetWorld(): void {
      replaceWorldState(world, createSeedWorld(getNow()))
      onReset?.()
    },

    setNow(nextNow: () => number): void {
      setNow(nextNow)
    },
  }
}
