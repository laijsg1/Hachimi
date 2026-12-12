import { dateValue, instant, nextToken, packet, providerRows, sourceArgs, string, toolArg } from './ambient-source-types.ts'
import type { AmbientRecord, SourceAdapter } from './ambient-source-types.ts'

export function notionText(value: unknown) {
  return (Array.isArray(value) ? value : []).slice(0, 100).map((item: unknown) => {
    const segment = packet(item)
    return string(segment.plain_text ?? packet(segment.text).content) ?? ''
  }).join('')
}

function notionTitle(row: Record<string, unknown>) {
  if (Array.isArray(row.title)) return notionText(row.title)
  return notionText(Object.values(packet(row.properties)).map(packet).find((value) => value.type === 'title')?.title)
}

const notion: SourceAdapter = {
  displayName: 'Notion', listTools: ['NOTION_SEARCH_NOTION_PAGE'], scope: 'notion_recent_pages_v3',
  hint: 'Notion 工作区搜索可见的近期编辑页面与数据库条目，覆盖范围受搜索索引约束。',
  optionalDetailTools: ['NOTION_FETCH_BLOCK_CONTENTS'],
  prefetchDetail: true,
  args: ({ token }, _scope, properties) => sourceArgs(properties, [
    [['page_size', 'pageSize'], 25], [['sort'], { direction: 'descending', timestamp: 'last_edited_time' }],
    [['start_cursor', 'startCursor'], token],
  ]),
  parse(input, window) {
    const root = packet(input)
    const rows = providerRows(root.results).map(packet)
    const records = rows.flatMap((row): AmbientRecord[] => {
      const id = string(row.id)
      const format = string(row.object)
      return id && format && ['page', 'database', 'data_source'].includes(format) && row.archived !== true && row.in_trash !== true
        ? [{ id, subject: notionTitle(row), format, recordedAt: dateValue(row.last_edited_time) }] : []
    })
    const last = rows.at(-1)
    const older = last && dateValue(last.last_edited_time) < window.after
    const next = root.has_more === true && !older ? nextToken(root.next_cursor) : undefined
    return { records, next, limited: !older && root.has_more === true && !next }
  },
}

const calendarIdFields = ['calendar_id', 'calendarId'] as const
const updatedFields = ['updated_min', 'updatedMin'] as const
const calendar: SourceAdapter = {
  displayName: 'Google Calendar', listTools: ['GOOGLECALENDAR_EVENTS_LIST', 'GOOGLECALENDAR_FIND_EVENT'], scope: 'googlecalendar_primary_v3',
  hint: 'Google Calendar 主日历的近期变更与未来日程。',
  supports: (properties) => !Object.keys(properties).length || Boolean(toolArg(properties, calendarIdFields) && toolArg(properties, updatedFields)),
  args: ({ after, until, token, historical }, _scope, properties) => sourceArgs(properties, [
    [calendarIdFields, 'primary'], [['single_events', 'singleEvents'], true], [['show_deleted', 'showDeleted'], false],
    [['max_results', 'maxResults'], 40], [['page_token', 'pageToken'], token],
    [['time_min', 'timeMin'], historical ? instant(after) : undefined], [['time_max', 'timeMax'], historical ? instant(until) : undefined],
    [updatedFields, historical ? undefined : instant(after)],
  ]),
  parse(input, window) {
    const root = packet(input)
    return {
      records: providerRows(root.items ?? root.events).flatMap((raw): AmbientRecord[] => {
        const row = packet(raw)
        const id = string(row.id)
        const start = packet(row.start)
        return id && row.status !== 'cancelled' ? [{
          id, subject: string(row.summary), snippet: string(row.description),
          recordedAt: dateValue(window.historical ? start.dateTime ?? start.date : row.updated),
        }] : []
      }),
      next: nextToken(root.nextPageToken ?? root.next_page_token),
    }
  },
}

const githubStarTools = [
  'GITHUB_ACTIVITY_LIST_REPO_S_STARRED_BY_AUTHENTICATED_USER',
  'GITHUB_LIST_REPOSITORIES_STARRED_BY_THE_AUTHENTICATED_USER',
  'GITHUB_LIST_STARRED_REPOSITORIES_FOR_AUTH_USER',
]
const githubOwnTools = [
  'GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER', 'GITHUB_LIST_REPOSITORIES_FOR_AUTHENTICATED_USER',
  'GITHUB_LIST_ISSUES_ASSIGNED_TO_THE_AUTHENTICATED_USER',
  'GITHUB_LIST_USER_ISSUES', 'GITHUB_LIST_ISSUES',
]

function githubRows(input: unknown) {
  const root = packet(input)
  return providerRows(Array.isArray(input) ? input : root.items ?? root.repositories ?? root.issues ?? root.starred_repositories ?? root.data)
}

function githubRepository(value: Record<string, unknown>, name: string | undefined) {
  if (name && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(name)) {
    return value.private === false ? { publicRepository: name } : { privateRepository: name }
  }
  return {}
}

const github: SourceAdapter = {
  displayName: 'GitHub', listTools: githubStarTools, moreListTools: githubOwnTools, scope: 'github_account_v3',
  hint: 'GitHub 账号可见的星标、仓库与 Issue。公开巡航只使用公开仓库名和公开技术主题。',
  args: ({ token }, _scope, properties, tool) => {
    const isStarTool = githubStarTools.includes(tool)
    return sourceArgs(properties, [
      [['per_page', 'page_size', 'perPage'], 40], [['page'], token && /^\d{1,6}$/u.test(token) ? Number(token) : 1],
      [['sort'], isStarTool ? 'created' : 'updated'], [['direction'], 'desc'],
      [['visibility'], isStarTool ? undefined : 'all'],
      [['filter'], tool.includes('ISSUES') ? 'all' : undefined],
    ])
  },
  parse(input, window, _scope, tool) {
    const rows = githubRows(input)
    const isStarTool = githubStarTools.includes(tool)
    const pageNum = Number(window.token ?? 1)
    const pageIndex = Number.isInteger(pageNum) && pageNum > 0 ? pageNum : 1
    let starCountWithTimestamp = 0
    let starLastTimestamp = Infinity
    let anyStarMissingTimestamp = false
    const records = rows.flatMap((raw, idx): AmbientRecord[] => {
      const wrapper = packet(raw)
      const row = tool.includes('ISSUES') ? wrapper : packet(wrapper.repo ?? wrapper.repository ?? wrapper)
      if (tool.includes('ISSUES')) {
        const id = typeof row.id === 'number' ? String(row.id) : string(row.id)
        const repoPath = /\/repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/u.exec(string(row.repository_url) ?? '')?.[1]
        const repository = packet(row.repository)
        return id ? [{
          id: 'issue:' + id, sourceKind: 'github_issue', subject: string(row.title), snippet: string(row.body),
          recordedAt: dateValue(row.updated_at),
          ...githubRepository(repository, string(repository.full_name) ?? repoPath),
        }] : []
      }
      const owner = string(packet(row.owner).login)
      const repo = string(row.name)
      const name = string(row.full_name) ?? (owner && repo ? owner + '/' + repo : undefined)
      const id = typeof row.id === 'number' ? String(row.id) : string(row.id)
      const topics = Array.isArray(row.topics) ? row.topics.filter((topic): topic is string => typeof topic === 'string').slice(0, 20) : []
      if (!id) return []
      const snippet = [string(row.description), string(row.language), ...topics].filter(Boolean).join(' · ')
      if (isStarTool) {
        const starredAt = dateValue(wrapper.starred_at)
        const repoUpdatedAt = dateValue(row.updated_at ?? row.pushed_at ?? row.created_at)
        const hasStarredAt = Number.isFinite(starredAt)
        if (hasStarredAt) {
          starCountWithTimestamp++
          starLastTimestamp = starredAt
        } else {
          anyStarMissingTimestamp = true
        }
        return [{
          id: 'star:' + id,
          sourceKind: 'github_star',
          subject: name,
          snippet,
          recordedAt: hasStarredAt ? starredAt : (Number.isFinite(repoUpdatedAt) ? repoUpdatedAt : window.until - 1),
          ...(hasStarredAt ? { timeUnknown: false } : {
            timeUnknown: true,
            ...(Number.isFinite(repoUpdatedAt) && { repoUpdatedAt }),
            listRank: (pageIndex - 1) * 40 + idx + 1,
          }),
          ...githubRepository(row, name),
        }]
      }
      return [{
        id: 'repo:' + id,
        sourceKind: 'github_own_repo',
        subject: name,
        snippet,
        recordedAt: dateValue(row.updated_at ?? row.pushed_at ?? row.created_at),
        ...githubRepository(row, name),
      }]
    })
    const explicitNext = nextToken(packet(input).next_page ?? packet(input).nextPage)
    let next = explicitNext ?? (rows.length >= 40 && Number.isInteger(pageNum) && pageNum > 0 ? String(pageNum + 1) : undefined)
    let limited = false
    if (isStarTool) {
      if (anyStarMissingTimestamp) {
        const maxPages = window.historical ? 2 : 1
        if (pageIndex >= maxPages) {
          if (next) limited = true
          next = undefined
        } else if (rows.length >= 40) {
          limited = true
        }
      } else if (window.acceptsSort && starCountWithTimestamp > 0 && starLastTimestamp < window.after) {
        next = undefined
      }
    }
    return { records, next, ...(limited && { limited: true }) }
  },
}

const linear: SourceAdapter = {
  displayName: 'Linear', listTools: ['LINEAR_LIST_LINEAR_ISSUES'], scope: 'linear_recent_issues_v3',
  hint: 'Linear 近期更新的 Issue，覆盖连接器可见的结果页。',
  optionalDetailTools: ['LINEAR_GET_LINEAR_ISSUE'],
  args: ({ token }, _scope, properties) => sourceArgs(properties, [
    [['first', 'limit', 'page_size'], 40], [['after', 'cursor'], token], [['orderBy', 'order_by'], 'updatedAt'],
  ]),
  parse(input) {
    const root = packet(input)
    const issues = packet(root.issues ?? packet(root.data).issues)
    const page = packet(issues.pageInfo ?? root.pageInfo)
    const rows = providerRows(Array.isArray(root.issues) ? root.issues : issues.nodes ?? root.nodes ?? root.results)
    const next = nextToken(page.endCursor ?? root.endCursor)
    const hasNext = page.hasNextPage ?? root.hasNextPage
    return {
      records: rows.flatMap((raw): AmbientRecord[] => {
        const row = packet(raw)
        const id = string(row.id)
        return id ? [{ id, subject: string(row.title), snippet: string(row.description), recordedAt: dateValue(row.updatedAt) }] : []
      }),
      next: hasNext === false ? undefined : next,
      limited: hasNext === true ? !next : hasNext === undefined && !next,
    }
  },
}

function confluenceNext(link: unknown) {
  if (typeof link !== 'string' || link.length > 4096 || !link.includes('?')) return
  return nextToken(new URLSearchParams(link.slice(link.indexOf('?') + 1)).get('cursor'))
}

const confluence: SourceAdapter = {
  displayName: 'Confluence', listTools: ['CONFLUENCE_GET_PAGES'], scope: 'confluence_recent_pages_v3',
  hint: 'Confluence 可访问的近期更新页面。',
  optionalDetailTools: ['CONFLUENCE_GET_PAGE_BY_ID'],
  prefetchDetail: true,
  args: ({ token }, _scope, properties) => sourceArgs(properties, [
    [['limit', 'page_size'], 40], [['cursor'], token], [['status'], ['current']],
  ]),
  parse(input) {
    const root = packet(input)
    const links = packet(root._links)
    const next = nextToken(root.cursor ?? root.next_cursor) ?? confluenceNext(links.next)
    return { records: providerRows(root.results ?? root.pages).flatMap((raw): AmbientRecord[] => {
      const row = packet(raw)
      const id = string(row.id)
      return id && (row.status === undefined || row.status === 'current') ? [{
        id, subject: string(row.title), recordedAt: dateValue(packet(row.version).createdAt ?? row.updatedAt),
      }] : []
    }), next, limited: Boolean(links.next && !next) }
  },
}

const todoist: SourceAdapter = {
  displayName: 'Todoist', listTools: ['TODOIST_GET_ALL_TASKS'], scope: 'todoist_active_tasks_v3',
  hint: 'Todoist 当前活跃待办任务有界快照。',
  args: ({ token }, _scope, properties) => sourceArgs(properties, [
    [['limit', 'page_size'], 40], [['cursor', 'next_cursor'], token],
  ]),
  parse(input) {
    const root = packet(input)
    return { records: providerRows(Array.isArray(input) ? input : root.results ?? root.tasks).flatMap((raw): AmbientRecord[] => {
      const row = packet(raw)
      const id = typeof row.id === 'number' ? String(row.id) : string(row.id)
      return id && row.is_completed !== true && row.is_deleted !== true && row.checked !== true ? [{
        id, subject: string(row.content), snippet: string(row.description), recordedAt: dateValue(row.updated_at ?? row.added_at ?? row.created_at),
      }] : []
    }), next: nextToken(root.next_cursor), limited: true }
  },
}

export const ambientExtraAdapters = [
  ['notion', notion], ['googlecalendar', calendar], ['github', github], ['linear', linear], ['confluence', confluence], ['todoist', todoist],
] as const
