import type { MockWorldState } from './types.ts'

export type MockToolResult = { successful: true; data: unknown } | { successful: false; error: string }

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export function executeExtraMockTool(
  world: MockWorldState,
  slug: string,
  args: Record<string, unknown>,
  nowMs: number,
): MockToolResult | undefined {
  switch (slug) {
    // --- Google Calendar ---
    case 'GOOGLECALENDAR_EVENTS_LIST':
    case 'GOOGLECALENDAR_FIND_EVENT': {
      const maxResults = Math.max(1, Math.min(40, num(args.max_results ?? args.maxResults, 40)))
      const offset = Number(str(args.page_token ?? args.pageToken, '0')) || 0
      const slice = world.calendarEvents.slice(offset, offset + maxResults)
      const nextPageToken = offset + maxResults < world.calendarEvents.length ? String(offset + maxResults) : undefined
      const items = slice.map((e) => ({
        id: e.id,
        summary: e.summary,
        description: e.description,
        status: e.status,
        start: { dateTime: e.startIso },
        end: { dateTime: e.endIso },
        updated: e.updatedIso,
      }))
      return { successful: true, data: { items, ...(nextPageToken && { nextPageToken }) } }
    }
    case 'GOOGLECALENDAR_CREATE_EVENT': {
      const summary = str(args.summary)
      if (!summary) return { successful: false, error: 'missing_summary' }
      const id = `evt_${nowMs}_${world.calendarEvents.length + 1}`
      world.calendarEvents.push({
        id,
        summary,
        description: str(args.description),
        startIso: str(args.start_iso, new Date(nowMs + 3_600_000).toISOString()),
        endIso: str(args.end_iso, new Date(nowMs + 7_200_000).toISOString()),
        updatedIso: new Date(nowMs).toISOString(),
        status: 'confirmed',
      })
      return { successful: true, data: { id, summary } }
    }

    // --- Notion ---
    case 'NOTION_SEARCH_NOTION_PAGE': {
      const pageSize = Math.max(1, Math.min(25, num(args.page_size ?? args.pageSize, 25)))
      const offset = Number(str(args.start_cursor ?? args.startCursor, '0')) || 0
      const sorted = [...world.notionPages].sort((a, b) => (Date.parse(b.lastEditedIso) || 0) - (Date.parse(a.lastEditedIso) || 0))
      const slice = sorted.slice(offset, offset + pageSize)
      const hasMore = offset + pageSize < sorted.length
      const nextCursor = hasMore ? String(offset + pageSize) : undefined
      const results = slice.map((p) => ({
        id: p.id,
        object: p.object,
        archived: p.archived,
        in_trash: p.inTrash,
        last_edited_time: p.lastEditedIso,
        title: [{ plain_text: p.title }],
      }))
      return { successful: true, data: { results, has_more: hasMore, ...(nextCursor && { next_cursor: nextCursor }) } }
    }
    case 'NOTION_FETCH_BLOCK_CONTENTS': {
      const blockId = str(args.block_id ?? args.blockId ?? args.id)
      const page = world.notionPages.find((p) => p.id === blockId)
      if (!page) return { successful: false, error: `page_not_found: ${blockId}` }
      return {
        successful: true,
        data: {
          block_id: page.id,
          has_more: false,
          results: page.blocks.map((b) => ({
            id: b.id,
            type: 'paragraph',
            archived: false,
            in_trash: false,
            parent: { page_id: page.id },
            paragraph: { rich_text: [{ plain_text: b.text }] },
          })),
        },
      }
    }
    case 'NOTION_CREATE_PAGE': {
      const title = str(args.title)
      if (!title) return { successful: false, error: 'missing_title' }
      const id = `notion_${nowMs}_${world.notionPages.length + 1}`
      const content = str(args.content)
      world.notionPages.unshift({
        id,
        object: 'page',
        title,
        lastEditedIso: new Date(nowMs).toISOString(),
        archived: false,
        inTrash: false,
        blocks: content ? [{ id: `blk_${id}_1`, text: content }] : [],
      })
      return { successful: true, data: { id, title } }
    }

    // --- Linear ---
    case 'LINEAR_LIST_LINEAR_ISSUES': {
      const first = Math.max(1, Math.min(40, num(args.first ?? args.limit ?? args.page_size, 40)))
      const offset = Number(str(args.after ?? args.cursor, '0')) || 0
      const sorted = [...world.linearIssues].sort((a, b) => (Date.parse(b.updatedAtIso) || 0) - (Date.parse(a.updatedAtIso) || 0))
      const slice = sorted.slice(offset, offset + first)
      const hasNextPage = offset + first < sorted.length
      const endCursor = hasNextPage ? String(offset + first) : null
      return {
        successful: true,
        data: {
          issues: {
            nodes: slice.map((i) => ({
              id: i.id,
              identifier: i.identifier,
              title: i.title,
              description: i.description,
              state: i.state,
              priority: i.priority,
              updatedAt: i.updatedAtIso,
            })),
            pageInfo: { hasNextPage, endCursor },
          },
        },
      }
    }
    case 'LINEAR_GET_LINEAR_ISSUE': {
      const id = str(args.issue_id ?? args.issueId ?? args.id)
      const issue = world.linearIssues.find((i) => i.id === id || i.identifier === id)
      if (!issue) return { successful: false, error: `linear_issue_not_found: ${id}` }
      return { successful: true, data: { ...issue, updatedAt: issue.updatedAtIso } }
    }
    case 'LINEAR_CREATE_LINEAR_ISSUE': {
      const title = str(args.title)
      if (!title) return { successful: false, error: 'missing_title' }
      const id = `lin_${nowMs}_${world.linearIssues.length + 1}`
      const identifier = `HAC-${200 + world.linearIssues.length}`
      const created = {
        id,
        identifier,
        title,
        description: str(args.description),
        state: 'Backlog',
        priority: 3,
        updatedAtIso: new Date(nowMs).toISOString(),
      }
      world.linearIssues.unshift(created)
      return { successful: true, data: { ...created, updatedAt: created.updatedAtIso } }
    }

    // --- Outlook ---
    case 'OUTLOOK_OUTLOOK_LIST_MESSAGES':
    case 'OUTLOOK_LIST_MESSAGES':
    case 'OUTLOOK_LIST_MAIL_FOLDER_MESSAGES': {
      const folder = str(args.folder_id ?? args.mail_folder_id ?? args.folder ?? args.folderId ?? args.mailFolderId ?? args.mail_folder, 'inbox').toLowerCase()
      const top = Math.max(1, Math.min(40, num(args.top ?? args.$top ?? args.page_size ?? args.limit, 40)))
      const skipTokenVal = str(args.$skiptoken ?? args.skiptoken ?? args.skip_token ?? args.skipToken ?? args.page_token)
      const skip = Number(args.$skip ?? args.skip ?? (skipTokenVal || '0')) || 0
      const filtered = world.outlookMessages
        .filter((m) => m.folder === folder)
        .sort((a, b) => b.lastModifiedAtMs - a.lastModifiedAtMs)
      const slice = filtered.slice(skip, skip + top)
      const hasMore = skip + top < filtered.length
      return {
        successful: true,
        data: {
          value: slice.map((m) => ({
            id: m.id,
            subject: m.subject,
            bodyPreview: m.bodyPreview,
            conversationId: m.conversationId,
            lastModifiedDateTime: new Date(m.lastModifiedAtMs).toISOString(),
            receivedDateTime: new Date(m.receivedAtMs).toISOString(),
            parentFolderId: m.parentFolderId ?? m.folder,
            folder: m.folder,
            from: { emailAddress: { address: m.fromAddress, ...(m.fromName && { name: m.fromName }) } },
          })),
          ...(hasMore && { '@odata.nextLink': `https://graph.microsoft.com/v1.0/me/messages?$skip=${skip + top}` }),
        },
      }
    }
    case 'OUTLOOK_OUTLOOK_GET_MESSAGE':
    case 'OUTLOOK_GET_MAIL_FOLDER_MESSAGE':
    case 'OUTLOOK_GET_USER_CHILD_FOLDER_MESSAGE':
    case 'OUTLOOK_GET_MESSAGE': {
      const id = str(args.message_id ?? args.messageId ?? args.id)
      const msg = world.outlookMessages.find((m) => m.id === id)
      if (!msg) return { successful: false, error: `outlook_message_not_found: ${id}` }
      return {
        successful: true,
        data: {
          id: msg.id,
          subject: msg.subject,
          conversationId: msg.conversationId,
          folder: msg.folder,
          parentFolderId: msg.parentFolderId ?? msg.folder,
          lastModifiedDateTime: new Date(msg.lastModifiedAtMs).toISOString(),
          receivedDateTime: new Date(msg.receivedAtMs).toISOString(),
          from: { emailAddress: { address: msg.fromAddress, ...(msg.fromName && { name: msg.fromName }) } },
          body: { contentType: 'text', content: msg.bodyText },
        },
      }
    }
    case 'OUTLOOK_SEND_EMAIL': {
      const to = str(args.recipient_email ?? args.to)
      const subject = str(args.subject)
      const body = str(args.body)
      if (!to || !subject) return { successful: false, error: 'missing_recipient_or_subject' }
      const id = `outlook_sent_${nowMs}_${world.outlookMessages.length + 1}`
      world.outlookMessages.unshift({
        id,
        conversationId: `conv_${id}`,
        folder: 'sentitems',
        parentFolderId: 'sentitems',
        fromAddress: 'me@example.test',
        fromName: 'Moka',
        to,
        subject,
        bodyPreview: body.slice(0, 120),
        bodyText: body,
        receivedAtMs: nowMs,
        lastModifiedAtMs: nowMs,
      })
      return { successful: true, data: { id, sent: true, to, subject } }
    }
    case 'OUTLOOK_CREATE_DRAFT': {
      const to = str(args.recipient_email ?? args.to)
      const subject = str(args.subject)
      const body = str(args.body)
      const draftId = `outlook_draft_${nowMs}_${world.drafts.length + 1}`
      world.drafts.push({ id: draftId, to, subject, body, createdAtMs: nowMs })
      return { successful: true, data: { draftId, to, subject } }
    }

    // --- Confluence ---
    case 'CONFLUENCE_GET_PAGES': {
      const limit = Math.max(1, Math.min(40, num(args.limit ?? args.page_size, 40)))
      const offset = Number(str(args.cursor, '0')) || 0
      const statuses = Array.isArray(args.status) ? args.status.map((s) => String(s)) : undefined
      const filtered = world.confluencePages.filter((p) => !statuses || statuses.includes(p.status))
      const slice = filtered.slice(offset, offset + limit)
      const nextCursor = offset + limit < filtered.length ? String(offset + limit) : undefined
      return {
        successful: true,
        data: {
          results: slice.map((p) => ({
            id: p.id,
            title: p.title,
            status: p.status,
            version: { createdAt: p.updatedAtIso },
            updatedAt: p.updatedAtIso,
          })),
          ...(nextCursor && { cursor: nextCursor }),
        },
      }
    }
    case 'CONFLUENCE_GET_PAGE_BY_ID': {
      const id = str(args.page_id ?? args.pageId ?? args.id)
      const page = world.confluencePages.find((p) => p.id === id)
      if (!page) return { successful: false, error: `confluence_page_not_found: ${id}` }
      return {
        successful: true,
        data: {
          id: page.id,
          title: page.title,
          status: page.status,
          version: { createdAt: page.updatedAtIso },
          body: { storage: { value: page.bodyHtml } },
        },
      }
    }
    case 'CONFLUENCE_CREATE_PAGE': {
      const title = str(args.title)
      if (!title) return { successful: false, error: 'missing_title' }
      const id = `conf_${nowMs}_${world.confluencePages.length + 1}`
      const page = {
        id,
        title,
        status: 'current' as const,
        spaceId: str(args.space_id, 'ENG'),
        updatedAtIso: new Date(nowMs).toISOString(),
        bodyHtml: str(args.body),
      }
      world.confluencePages.unshift(page)
      return { successful: true, data: { id: page.id, title: page.title } }
    }

    // --- Todoist ---
    case 'TODOIST_GET_ALL_TASKS': {
      const limit = Math.max(1, Math.min(40, num(args.limit ?? args.page_size, 40)))
      const offset = Number(str(args.cursor ?? args.next_cursor, '0')) || 0
      const slice = world.todoistTasks.slice(offset, offset + limit)
      const nextCursor = offset + limit < world.todoistTasks.length ? String(offset + limit) : undefined
      return {
        successful: true,
        data: {
          results: slice.map((t) => ({
            id: t.id,
            content: t.content,
            description: t.description,
            is_completed: t.isCompleted,
            is_deleted: t.isDeleted,
            checked: t.isCompleted,
            added_at: t.addedAtIso,
            updated_at: t.updatedAtIso,
          })),
          ...(nextCursor && { next_cursor: nextCursor }),
        },
      }
    }
    case 'TODOIST_CREATE_TASK': {
      const content = str(args.content)
      if (!content) return { successful: false, error: 'missing_content' }
      const id = `todo_${nowMs}_${world.todoistTasks.length + 1}`
      const isoNow = new Date(nowMs).toISOString()
      world.todoistTasks.unshift({
        id,
        content,
        description: str(args.description),
        isCompleted: false,
        isDeleted: false,
        addedAtIso: isoNow,
        updatedAtIso: isoNow,
      })
      return { successful: true, data: { id, content } }
    }
    case 'TODOIST_COMPLETE_TASK': {
      const id = str(args.task_id ?? args.id)
      const task = world.todoistTasks.find((t) => t.id === id)
      if (!task) return { successful: false, error: `todoist_task_not_found: ${id}` }
      task.isCompleted = true
      task.updatedAtIso = new Date(nowMs).toISOString()
      return { successful: true, data: { id: task.id, is_completed: true } }
    }

    default:
      return undefined
  }
}
