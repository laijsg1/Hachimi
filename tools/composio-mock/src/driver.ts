import { isDeepStrictEqual } from 'node:util'
import { createSeedWorld } from './seed-world.ts'
import type {
  ComposioWorldDriver,
  MockExecutionLogParseResult,
  MockExecutionRecord,
  MockWorldCollectionKey,
  MockWorldMutationOp,
  MockWorldMutationRecord,
  MockWorldState,
  WorldIncrementalEvent,
} from './types.ts'

export function parseMockExecutionLog(raw: string): MockExecutionLogParseResult {
  const executions: MockExecutionRecord[] = []
  const mutations: MockWorldMutationRecord[] = []
  let parseErrors = 0

  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      parseErrors += 1
      continue
    }
    if (!parsed || typeof parsed !== 'object') {
      parseErrors += 1
      continue
    }
    const entry = parsed as { kind?: unknown; record?: unknown }
    if (
      entry.kind === 'execution'
      && entry.record && typeof entry.record === 'object'
      && typeof (entry.record as { seq?: unknown }).seq === 'number'
      && typeof (entry.record as { toolSlug?: unknown }).toolSlug === 'string'
    ) {
      executions.push(entry.record as MockExecutionRecord)
    } else if (
      entry.kind === 'mutation'
      && entry.record && typeof entry.record === 'object'
      && typeof (entry.record as { seq?: unknown }).seq === 'number'
      && typeof (entry.record as { collection?: unknown }).collection === 'string'
    ) {
      mutations.push(entry.record as MockWorldMutationRecord)
    } else {
      parseErrors += 1
    }
  }

  return { executions, mutations, parseErrors }
}

export const MOCK_WORLD_COLLECTIONS: readonly MockWorldCollectionKey[] = [
  'emails',
  'drafts',
  'githubRepos',
  'githubIssues',
  'driveFiles',
  'slackChannels',
  'slackMessages',
  'calendarEvents',
  'notionPages',
  'linearIssues',
  'outlookMessages',
  'confluencePages',
  'todoistTasks',
] as const

export type MockWorldDiffEntry = {
  collection: MockWorldCollectionKey
  op: MockWorldMutationOp
  itemKey: string
  before?: unknown
  after?: unknown
}

function itemKeyForCollection(collection: MockWorldCollectionKey, item: unknown): string {
  if (!item || typeof item !== 'object') return String(item)
  const record = item as Record<string, unknown>
  if (collection === 'slackMessages') {
    return `${String(record.channelId ?? '')}:${String(record.ts ?? '')}`
  }
  if (record.id !== undefined && record.id !== null) {
    return String(record.id)
  }
  if (collection === 'githubRepos' && typeof record.full_name === 'string') {
    return record.full_name
  }
  return JSON.stringify(item)
}

function indexCollection(collection: MockWorldCollectionKey, list: readonly unknown[]): Map<string, unknown> {
  const map = new Map<string, unknown>()
  const counts = new Map<string, number>()
  for (const item of list) {
    const base = itemKeyForCollection(collection, item)
    const seen = counts.get(base) ?? 0
    counts.set(base, seen + 1)
    const key = seen === 0 ? base : `${base}#${seen}`
    map.set(key, item)
  }
  return map
}

export function diffMockWorlds(before: MockWorldState, after: MockWorldState): MockWorldDiffEntry[] {
  const diffs: MockWorldDiffEntry[] = []
  for (const collection of MOCK_WORLD_COLLECTIONS) {
    const beforeMap = indexCollection(collection, before[collection])
    const afterMap = indexCollection(collection, after[collection])
    for (const [key, beforeItem] of beforeMap) {
      if (!afterMap.has(key)) {
        diffs.push({ collection, op: 'removed', itemKey: key, before: structuredClone(beforeItem) })
      } else {
        const afterItem = afterMap.get(key)
        if (!isDeepStrictEqual(beforeItem, afterItem)) {
          diffs.push({
            collection,
            op: 'modified',
            itemKey: key,
            before: structuredClone(beforeItem),
            after: structuredClone(afterItem),
          })
        }
      }
    }
    for (const [key, afterItem] of afterMap) {
      if (!beforeMap.has(key)) {
        diffs.push({ collection, op: 'added', itemKey: key, after: structuredClone(afterItem) })
      }
    }
  }
  return diffs
}

export function replaceWorldState(target: MockWorldState, next: MockWorldState): void {
  target.emails = structuredClone(next.emails)
  target.drafts = structuredClone(next.drafts)
  target.githubRepos = structuredClone(next.githubRepos)
  target.githubIssues = structuredClone(next.githubIssues)
  target.driveFiles = structuredClone(next.driveFiles)
  target.slackChannels = structuredClone(next.slackChannels)
  target.slackMessages = structuredClone(next.slackMessages)
  target.calendarEvents = structuredClone(next.calendarEvents)
  target.notionPages = structuredClone(next.notionPages)
  target.linearIssues = structuredClone(next.linearIssues)
  target.outlookMessages = structuredClone(next.outlookMessages)
  target.confluencePages = structuredClone(next.confluencePages)
  target.todoistTasks = structuredClone(next.todoistTasks)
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
  mutations?: MockWorldMutationRecord[]
  getNow: () => number
  setNow: (nextNow: () => number) => void
  onReset?: () => void
}): ComposioWorldDriver {
  const { world, executions, getNow, setNow, onReset } = options
  const mutations = options.mutations ?? []

  return {
    seedWorld(snapshot: Partial<MockWorldState>): void {
      if (snapshot.emails) world.emails = structuredClone(snapshot.emails)
      if (snapshot.drafts) world.drafts = structuredClone(snapshot.drafts)
      if (snapshot.githubRepos) world.githubRepos = structuredClone(snapshot.githubRepos)
      if (snapshot.githubIssues) world.githubIssues = structuredClone(snapshot.githubIssues)
      if (snapshot.driveFiles) world.driveFiles = structuredClone(snapshot.driveFiles)
      if (snapshot.slackChannels) world.slackChannels = structuredClone(snapshot.slackChannels)
      if (snapshot.slackMessages) world.slackMessages = structuredClone(snapshot.slackMessages)
      if (snapshot.calendarEvents) world.calendarEvents = structuredClone(snapshot.calendarEvents)
      if (snapshot.notionPages) world.notionPages = structuredClone(snapshot.notionPages)
      if (snapshot.linearIssues) world.linearIssues = structuredClone(snapshot.linearIssues)
      if (snapshot.outlookMessages) world.outlookMessages = structuredClone(snapshot.outlookMessages)
      if (snapshot.confluencePages) world.confluencePages = structuredClone(snapshot.confluencePages)
      if (snapshot.todoistTasks) world.todoistTasks = structuredClone(snapshot.todoistTasks)
    },

    snapshotWorld(): MockWorldState {
      return structuredClone(world)
    },

    injectEvent(rawEvent: WorldIncrementalEvent): void {
      const event = structuredClone(rawEvent)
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
      return structuredClone(executions)
    },

    getMutations(): readonly MockWorldMutationRecord[] {
      return structuredClone(mutations)
    },

    clearExecutions(): void {
      executions.length = 0
    },

    clearMutations(): void {
      mutations.length = 0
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
