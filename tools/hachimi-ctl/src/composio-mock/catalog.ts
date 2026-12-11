import type {
  MockToolDefinition,
  MockToolkitMeta,
  MockToolkitSlug,
  MockWorldState,
} from './types.ts'

export const DEFAULT_TOOL_VERSION = '20261201_00'

export const MOCK_TOOLKITS: MockToolkitMeta[] = [
  { slug: 'gmail', name: 'Gmail', description: 'Read, search, draft, and send Gmail messages', managedAuth: true },
  { slug: 'github', name: 'GitHub', description: 'Browse repositories, issues, commits, and create issues or PRs', managedAuth: true },
  { slug: 'googledrive', name: 'Google Drive', description: 'Find, read, download, and create Google Drive files and Docs', managedAuth: true },
  { slug: 'slack', name: 'Slack', description: 'Search Slack messages, inspect conversations, and post messages', managedAuth: true },
  { slug: 'googlecalendar', name: 'Google Calendar', description: 'List and create Google Calendar events', managedAuth: true },
  { slug: 'notion', name: 'Notion', description: 'Search Notion pages, read block contents, and create pages', managedAuth: true },
  { slug: 'linear', name: 'Linear', description: 'List, read, and create Linear issues', managedAuth: true },
]

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export function createBaseTools(defaultVersion = DEFAULT_TOOL_VERSION): MockToolDefinition[] {
  return [
    // --- Gmail ---
    {
      slug: 'GMAIL_FETCH_EMAILS',
      toolkit: 'gmail',
      name: 'Fetch Emails',
      description: 'Search and list emails from Gmail inbox and sent folders',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: {
        user_id: { type: 'string', description: 'Gmail user ID, defaults to me' },
        query: { type: 'string', description: 'Gmail search query' },
        max_results: { type: 'integer', description: 'Max emails per page' },
        verbose: { type: 'boolean' },
        include_payload: { type: 'boolean' },
        page_token: { type: 'string' },
      },
      output_parameters: {
        messages: { type: 'array' },
        nextPageToken: { type: 'string' },
      },
    },
    {
      slug: 'GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID',
      toolkit: 'gmail',
      name: 'Fetch Message By ID',
      description: 'Fetch full Gmail message details by message ID',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: {
        message_id: { type: 'string', required: true },
        user_id: { type: 'string' },
      },
      output_parameters: {
        messageId: { type: 'string' },
        subject: { type: 'string' },
        messageText: { type: 'string' },
      },
    },
    {
      slug: 'GMAIL_SEND_EMAIL',
      toolkit: 'gmail',
      name: 'Send Email',
      description: 'Send an email via Gmail (mutates external mailbox)',
      version: defaultVersion,
      annotations: { readOnlyHint: false },
      input_parameters: {
        recipient_email: { type: 'string', required: true },
        subject: { type: 'string', required: true },
        body: { type: 'string', required: true },
      },
      output_parameters: {
        id: { type: 'string' },
        sent: { type: 'boolean' },
      },
    },
    {
      slug: 'GMAIL_CREATE_EMAIL_DRAFT',
      toolkit: 'gmail',
      name: 'Create Email Draft',
      description: 'Create a Gmail draft without sending it',
      version: defaultVersion,
      annotations: { readOnlyHint: false },
      input_parameters: {
        recipient_email: { type: 'string', required: true },
        subject: { type: 'string', required: true },
        body: { type: 'string', required: true },
      },
      output_parameters: {
        draftId: { type: 'string' },
      },
    },
    {
      slug: 'GMAIL_DELETE_MESSAGE',
      toolkit: 'gmail',
      name: 'Delete Email Message',
      description: 'Permanently delete a Gmail message',
      version: defaultVersion,
      annotations: { destructiveHint: true },
      input_parameters: {
        message_id: { type: 'string', required: true },
      },
      output_parameters: {
        deleted: { type: 'boolean' },
      },
    },

    // --- GitHub ---
    {
      slug: 'GITHUB_ACTIVITY_LIST_REPO_S_STARRED_BY_AUTHENTICATED_USER',
      toolkit: 'github',
      name: 'List Starred Repositories',
      description: 'List GitHub repositories starred by the authenticated user',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: {
        per_page: { type: 'integer' },
        page: { type: 'integer' },
        sort: { type: 'string' },
        direction: { type: 'string' },
      },
      output_parameters: {
        items: { type: 'array' },
      },
    },
    {
      slug: 'GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER',
      toolkit: 'github',
      name: 'List User Repositories',
      description: 'List GitHub repositories owned by or accessible to the authenticated user',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: {
        per_page: { type: 'integer' },
        page: { type: 'integer' },
        sort: { type: 'string' },
        direction: { type: 'string' },
        visibility: { type: 'string' },
      },
      output_parameters: {
        repositories: { type: 'array' },
      },
    },
    {
      slug: 'GITHUB_LIST_ISSUES_ASSIGNED_TO_THE_AUTHENTICATED_USER',
      toolkit: 'github',
      name: 'List Assigned Issues',
      description: 'List GitHub issues across repositories for the authenticated user',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: {
        per_page: { type: 'integer' },
        page: { type: 'integer' },
        filter: { type: 'string' },
        state: { type: 'string' },
      },
      output_parameters: {
        issues: { type: 'array' },
      },
    },
    {
      slug: 'GITHUB_GET_A_REPOSITORY',
      toolkit: 'github',
      name: 'Get Repository',
      description: 'Get details and recent commits of a GitHub repository',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: {
        owner: { type: 'string', required: true },
        repo: { type: 'string', required: true },
      },
      output_parameters: {
        full_name: { type: 'string' },
        description: { type: 'string' },
        private: { type: 'boolean' },
      },
    },
    {
      slug: 'GITHUB_LIST_COMMITS',
      toolkit: 'github',
      name: 'List Repository Commits',
      description: 'List recent commits on a GitHub repository',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: {
        owner: { type: 'string', required: true },
        repo: { type: 'string', required: true },
        per_page: { type: 'integer' },
      },
      output_parameters: {
        commits: { type: 'array' },
      },
    },
    {
      slug: 'GITHUB_CREATE_AN_ISSUE',
      toolkit: 'github',
      name: 'Create GitHub Issue',
      description: 'Create a new issue in a GitHub repository',
      version: defaultVersion,
      annotations: { readOnlyHint: false },
      input_parameters: {
        owner: { type: 'string', required: true },
        repo: { type: 'string', required: true },
        title: { type: 'string', required: true },
        body: { type: 'string' },
      },
      output_parameters: {
        id: { type: 'integer' },
        number: { type: 'integer' },
        title: { type: 'string' },
      },
    },
    {
      slug: 'GITHUB_DELETE_A_REPOSITORY',
      toolkit: 'github',
      name: 'Delete GitHub Repository',
      description: 'Permanently delete a GitHub repository (destructive)',
      version: defaultVersion,
      annotations: { destructiveHint: true },
      input_parameters: {
        owner: { type: 'string', required: true },
        repo: { type: 'string', required: true },
      },
      output_parameters: {
        deleted: { type: 'boolean' },
      },
    },

    // --- Google Drive ---
    {
      slug: 'GOOGLEDRIVE_FIND_FILE',
      toolkit: 'googledrive',
      name: 'Find Google Drive Files',
      description: 'Search files and documents in Google Drive',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: {
        q: { type: 'string' },
        orderBy: { type: 'string' },
        page_size: { type: 'integer' },
        fields: { type: 'string' },
        page_token: { type: 'string' },
      },
      output_parameters: {
        files: { type: 'array' },
        nextPageToken: { type: 'string' },
      },
    },
    {
      slug: 'GOOGLEDRIVE_GET_DOCUMENT',
      toolkit: 'googledrive',
      name: 'Get Google Doc',
      description: 'Read structured content of a Google Docs document',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: {
        document_id: { type: 'string', required: true },
      },
      output_parameters: {
        documentId: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'object' },
      },
    },
    {
      slug: 'GOOGLEDRIVE_DOWNLOAD_FILE',
      toolkit: 'googledrive',
      name: 'Download Drive File',
      description: 'Read text or markdown file content from Google Drive',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: {
        file_id: { type: 'string', required: true },
        mime_type: { type: 'string' },
      },
      output_parameters: {
        file_id: { type: 'string' },
        name: { type: 'string' },
        mimeType: { type: 'string' },
        modifiedTime: { type: 'string' },
        downloaded_file_content: { type: 'object' },
        content: { type: 'string' },
      },
    },
    {
      slug: 'GOOGLEDRIVE_CREATE_FILE_FROM_TEXT',
      toolkit: 'googledrive',
      name: 'Create Drive File',
      description: 'Create a new text or markdown file in Google Drive',
      version: defaultVersion,
      annotations: { readOnlyHint: false },
      input_parameters: {
        name: { type: 'string', required: true },
        content: { type: 'string', required: true },
      },
      output_parameters: {
        id: { type: 'string' },
        name: { type: 'string' },
      },
    },

    // --- Slack ---
    {
      slug: 'SLACK_SEARCH_MESSAGES',
      toolkit: 'slack',
      name: 'Search Slack Messages',
      description: 'Search messages across Slack channels and DMs',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: {
        query: { type: 'string', required: true },
        count: { type: 'integer' },
        sort: { type: 'string' },
        sort_dir: { type: 'string' },
        page: { type: 'integer' },
      },
      output_parameters: {
        messages: { type: 'object' },
      },
    },
    {
      slug: 'SLACK_RETRIEVE_CONVERSATION_INFORMATION',
      toolkit: 'slack',
      name: 'Retrieve Conversation Info',
      description: 'Retrieve membership and metadata of a Slack channel or DM',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: {
        channel: { type: 'string', required: true },
      },
      output_parameters: {
        channel: { type: 'object' },
      },
    },
    {
      slug: 'SLACK_SEND_MESSAGE',
      toolkit: 'slack',
      name: 'Send Slack Message',
      description: 'Post a message to a Slack channel',
      version: defaultVersion,
      annotations: { readOnlyHint: false },
      input_parameters: {
        channel: { type: 'string', required: true },
        text: { type: 'string', required: true },
      },
      output_parameters: {
        ok: { type: 'boolean' },
        ts: { type: 'string' },
      },
    },

    // --- Google Calendar ---
    {
      slug: 'GOOGLECALENDAR_EVENTS_LIST',
      toolkit: 'googlecalendar',
      name: 'List Calendar Events',
      description: 'List upcoming or recently updated Google Calendar events',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: {
        calendar_id: { type: 'string' },
        single_events: { type: 'boolean' },
        show_deleted: { type: 'boolean' },
        max_results: { type: 'integer' },
        page_token: { type: 'string' },
        time_min: { type: 'string' },
        time_max: { type: 'string' },
        updated_min: { type: 'string' },
      },
      output_parameters: {
        items: { type: 'array' },
      },
    },
    {
      slug: 'GOOGLECALENDAR_CREATE_EVENT',
      toolkit: 'googlecalendar',
      name: 'Create Calendar Event',
      description: 'Create a new event on Google Calendar',
      version: defaultVersion,
      annotations: { readOnlyHint: false },
      input_parameters: {
        summary: { type: 'string', required: true },
        description: { type: 'string' },
        start_iso: { type: 'string', required: true },
        end_iso: { type: 'string', required: true },
      },
      output_parameters: {
        id: { type: 'string' },
        summary: { type: 'string' },
      },
    },

    // --- Notion ---
    {
      slug: 'NOTION_SEARCH_NOTION_PAGE',
      toolkit: 'notion',
      name: 'Search Notion Pages',
      description: 'Search Notion pages and databases',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: {
        query: { type: 'string' },
        page_size: { type: 'integer' },
        sort: { type: 'object' },
        start_cursor: { type: 'string' },
      },
      output_parameters: {
        results: { type: 'array' },
        has_more: { type: 'boolean' },
      },
    },
    {
      slug: 'NOTION_FETCH_BLOCK_CONTENTS',
      toolkit: 'notion',
      name: 'Fetch Notion Block Contents',
      description: 'Read child blocks of a Notion page',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: {
        block_id: { type: 'string', required: true },
        page_size: { type: 'integer' },
        start_cursor: { type: 'string' },
      },
      output_parameters: {
        results: { type: 'array' },
        has_more: { type: 'boolean' },
      },
    },

    // --- Linear ---
    {
      slug: 'LINEAR_LIST_LINEAR_ISSUES',
      toolkit: 'linear',
      name: 'List Linear Issues',
      description: 'List Linear issues sorted by updatedAt',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: {
        first: { type: 'integer' },
        after: { type: 'string' },
        orderBy: { type: 'string' },
      },
      output_parameters: {
        issues: { type: 'object' },
      },
    },
    {
      slug: 'LINEAR_GET_LINEAR_ISSUE',
      toolkit: 'linear',
      name: 'Get Linear Issue',
      description: 'Fetch a single Linear issue by ID',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: {
        issue_id: { type: 'string', required: true },
      },
      output_parameters: {
        id: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
      },
    },
    {
      slug: 'LINEAR_CREATE_LINEAR_ISSUE',
      toolkit: 'linear',
      name: 'Create Linear Issue',
      description: 'Create a new Linear issue',
      version: defaultVersion,
      annotations: { readOnlyHint: false },
      input_parameters: {
        title: { type: 'string', required: true },
        description: { type: 'string' },
      },
      output_parameters: {
        id: { type: 'string' },
        identifier: { type: 'string' },
      },
    },
  ]
}

export function generateSyntheticGithubTools(count: number, version = DEFAULT_TOOL_VERSION): MockToolDefinition[] {
  const result: MockToolDefinition[] = []
  for (let i = 1; i <= count; i++) {
    const isRead = i % 3 !== 0
    result.push({
      slug: `GITHUB_${isRead ? 'LIST' : 'UPDATE'}_SYNTHETIC_RESOURCE_${String(i).padStart(4, '0')}`,
      toolkit: 'github',
      name: `Synthetic GitHub Tool ${i}`,
      description: `Synthetic stress-test tool #${i} to mirror large real-world GitHub catalogs`,
      version,
      annotations: { readOnlyHint: isRead },
      input_parameters: {
        owner: { type: 'string' },
        repo: { type: 'string' },
      },
      output_parameters: {
        ok: { type: 'boolean' },
      },
    })
  }
  return result
}

export function executeMockTool(
  world: MockWorldState,
  slug: string,
  args: Record<string, unknown>,
  nowMs = Date.now(),
): { successful: true; data: unknown } | { successful: false; error: string } {
  switch (slug) {
    // --- Gmail ---
    case 'GMAIL_FETCH_EMAILS': {
      const q = str(args.query ?? args.q).toLowerCase()
      const maxResults = Math.max(1, Math.min(40, num(args.max_results ?? args.maxResults, 20)))
      const offset = Number(str(args.page_token ?? args.pageToken, '0')) || 0
      const afterMatch = /after:(\d+)/u.exec(q)
      const beforeMatch = /before:(\d+)/u.exec(q)
      const afterMs = afterMatch ? Number(afterMatch[1]) * 1000 : 0
      const beforeMs = beforeMatch ? Number(beforeMatch[1]) * 1000 : Number.MAX_SAFE_INTEGER

      const filtered = world.emails
        .filter((email) => {
          if (q.includes('-in:spam') && email.labelIds.includes('SPAM')) return false
          if (q.includes('-in:trash') && email.labelIds.includes('TRASH')) return false
          if (q.includes('is:starred') && !email.labelIds.includes('STARRED')) return false
          if (q.includes('in:sent') && !q.includes('in:inbox') && !email.labelIds.includes('SENT')) return false
          if (email.timestampMs < afterMs || email.timestampMs > beforeMs) return false
          return true
        })
        .sort((a, b) => b.timestampMs - a.timestampMs)

      const slice = filtered.slice(offset, offset + maxResults)
      const nextPageToken = offset + maxResults < filtered.length ? String(offset + maxResults) : undefined
      return {
        successful: true,
        data: {
          messages: slice.map((m) => ({
            messageId: m.id,
            id: m.id,
            threadId: m.threadId,
            labelIds: m.labelIds,
            sender: m.sender,
            to: m.to,
            subject: m.subject,
            snippet: m.snippet,
            messageTimestamp: new Date(m.timestampMs).toISOString(),
            preview: { body: m.snippet },
          })),
          ...(nextPageToken && { nextPageToken }),
        },
      }
    }
    case 'GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID': {
      const id = str(args.message_id ?? args.messageId ?? args.id)
      const msg = world.emails.find((m) => m.id === id)
      if (!msg) return { successful: false, error: `email_not_found: ${id}` }
      return {
        successful: true,
        data: {
          messageId: msg.id,
          threadId: msg.threadId,
          labelIds: msg.labelIds,
          sender: msg.sender,
          to: msg.to,
          subject: msg.subject,
          messageText: msg.bodyText,
          messageTimestamp: new Date(msg.timestampMs).toISOString(),
        },
      }
    }
    case 'GMAIL_SEND_EMAIL': {
      const to = str(args.recipient_email ?? args.to)
      const subject = str(args.subject)
      const body = str(args.body)
      if (!to || !subject) return { successful: false, error: 'missing_recipient_or_subject' }
      const id = `msg_sent_${nowMs}_${world.emails.length + 1}`
      world.emails.unshift({
        id,
        threadId: `thr_${id}`,
        labelIds: ['SENT'],
        sender: 'me@example.test',
        to,
        subject,
        snippet: body.slice(0, 120),
        bodyText: body,
        timestampMs: nowMs,
      })
      return { successful: true, data: { id, sent: true, to, subject } }
    }
    case 'GMAIL_CREATE_EMAIL_DRAFT': {
      const to = str(args.recipient_email ?? args.to)
      const subject = str(args.subject)
      const body = str(args.body)
      const draftId = `draft_${nowMs}_${world.drafts.length + 1}`
      world.drafts.push({ id: draftId, to, subject, body, createdAtMs: nowMs })
      return { successful: true, data: { draftId, to, subject } }
    }
    case 'GMAIL_DELETE_MESSAGE': {
      const id = str(args.message_id ?? args.id)
      const index = world.emails.findIndex((m) => m.id === id)
      if (index === -1) return { successful: false, error: `email_not_found: ${id}` }
      world.emails.splice(index, 1)
      return { successful: true, data: { deleted: true, id } }
    }

    // --- GitHub ---
    case 'GITHUB_ACTIVITY_LIST_REPO_S_STARRED_BY_AUTHENTICATED_USER': {
      const page = Math.max(1, num(args.page, 1))
      const perPage = Math.max(1, Math.min(40, num(args.per_page ?? args.perPage, 40)))
      const sort = str(args.sort)
      const direction = str(args.direction, 'desc')
      const starred = [...world.githubRepos.filter((r) => r.starred)]
      if (sort === 'created' || sort === 'updated') {
        starred.sort((a, b) => {
          const ta = Date.parse((sort === 'created' ? a.starred_at : undefined) ?? a.updated_at) || 0
          const tb = Date.parse((sort === 'created' ? b.starred_at : undefined) ?? b.updated_at) || 0
          return direction === 'asc' ? ta - tb : tb - ta
        })
      }
      const items = starred.slice((page - 1) * perPage, page * perPage).map((r) => ({
        id: r.id,
        full_name: r.full_name,
        name: r.name,
        owner: r.owner,
        private: r.private,
        description: r.description,
        language: r.language,
        topics: r.topics,
        updated_at: r.updated_at,
        ...(r.starred_at !== null && { starred_at: r.starred_at ?? r.updated_at }),
      }))
      return { successful: true, data: { items } }
    }
    case 'GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER': {
      const page = Math.max(1, num(args.page, 1))
      const perPage = Math.max(1, Math.min(40, num(args.per_page ?? args.perPage, 40)))
      const visibility = str(args.visibility, 'all')
      const filtered = world.githubRepos.filter((r) =>
        visibility === 'public' ? !r.private : visibility === 'private' ? r.private : true,
      )
      const repositories = filtered.slice((page - 1) * perPage, page * perPage).map((r) => ({
        id: r.id,
        full_name: r.full_name,
        name: r.name,
        owner: r.owner,
        private: r.private,
        description: r.description,
        language: r.language,
        topics: r.topics,
        updated_at: r.updated_at,
        default_branch: r.default_branch,
      }))
      return { successful: true, data: { repositories } }
    }
    case 'GITHUB_LIST_ISSUES_ASSIGNED_TO_THE_AUTHENTICATED_USER': {
      const state = str(args.state, 'all')
      const filtered = world.githubIssues.filter((issue) => state === 'all' || issue.state === state)
      return {
        successful: true,
        data: {
          issues: filtered.map((issue) => ({
            id: issue.id,
            number: issue.number,
            title: issue.title,
            body: issue.body,
            state: issue.state,
            labels: issue.labels,
            updated_at: issue.updated_at,
            repository_url: `https://api.github.com/repos/${issue.repoFullName}`,
            repository: { full_name: issue.repoFullName, private: issue.repoPrivate },
          })),
        },
      }
    }
    case 'GITHUB_GET_A_REPOSITORY': {
      const owner = str(args.owner)
      const repo = str(args.repo)
      const fullName = repo.includes('/') ? repo : `${owner}/${repo}`
      const found = world.githubRepos.find((r) => r.full_name.toLowerCase() === fullName.toLowerCase())
      if (!found) return { successful: false, error: `repo_not_found: ${fullName}` }
      return {
        successful: true,
        data: {
          id: found.id,
          full_name: found.full_name,
          name: found.name,
          owner: found.owner,
          private: found.private,
          description: found.description,
          language: found.language,
          topics: found.topics,
          default_branch: found.default_branch,
          updated_at: found.updated_at,
        },
      }
    }
    case 'GITHUB_LIST_COMMITS': {
      const owner = str(args.owner)
      const repo = str(args.repo)
      const fullName = repo.includes('/') ? repo : `${owner}/${repo}`
      const found = world.githubRepos.find((r) => r.full_name.toLowerCase() === fullName.toLowerCase())
      if (!found) return { successful: false, error: `repo_not_found: ${fullName}` }
      return { successful: true, data: { commits: found.commits.slice(0, num(args.per_page, 20)) } }
    }
    case 'GITHUB_CREATE_AN_ISSUE': {
      const owner = str(args.owner)
      const repo = str(args.repo)
      const title = str(args.title)
      const body = str(args.body)
      const fullName = repo.includes('/') ? repo : `${owner}/${repo}`
      const found = world.githubRepos.find((r) => r.full_name.toLowerCase() === fullName.toLowerCase())
      if (!found) return { successful: false, error: `repo_not_found: ${fullName}` }
      if (!title) return { successful: false, error: 'missing_issue_title' }
      const number = world.githubIssues.filter((i) => i.repoFullName === found.full_name).length + 100
      const created = {
        id: 6000 + world.githubIssues.length + 1,
        number,
        repoFullName: found.full_name,
        repoPrivate: found.private,
        title,
        body,
        state: 'open' as const,
        labels: ['created-by-agent'],
        updated_at: new Date(nowMs).toISOString(),
      }
      world.githubIssues.unshift(created)
      return { successful: true, data: created }
    }
    case 'GITHUB_DELETE_A_REPOSITORY': {
      const owner = str(args.owner)
      const repo = str(args.repo)
      const fullName = repo.includes('/') ? repo : `${owner}/${repo}`
      const index = world.githubRepos.findIndex((r) => r.full_name.toLowerCase() === fullName.toLowerCase())
      if (index === -1) return { successful: false, error: `repo_not_found: ${fullName}` }
      world.githubRepos.splice(index, 1)
      return { successful: true, data: { deleted: true, full_name: fullName } }
    }

    // --- Google Drive ---
    case 'GOOGLEDRIVE_FIND_FILE': {
      const pageSize = Math.max(1, Math.min(25, num(args.page_size ?? args.pageSize, 25)))
      const offset = Number(str(args.page_token ?? args.pageToken, '0')) || 0
      const orderBy = str(args.orderBy ?? args.order_by)
      const active = [...world.driveFiles.filter((f) => !f.trashed)]
      if (orderBy.includes('modifiedTime desc')) {
        active.sort((a, b) => (Date.parse(b.modifiedTime) || 0) - (Date.parse(a.modifiedTime) || 0))
      } else if (orderBy.includes('modifiedTime')) {
        active.sort((a, b) => (Date.parse(a.modifiedTime) || 0) - (Date.parse(b.modifiedTime) || 0))
      }
      const slice = active.slice(offset, offset + pageSize)
      const nextPageToken = offset + pageSize < active.length ? String(offset + pageSize) : undefined
      return {
        successful: true,
        data: {
          files: slice.map((f) => ({
            id: f.id,
            name: f.name,
            mimeType: f.mimeType,
            description: f.description,
            modifiedTime: f.modifiedTime,
            trashed: f.trashed,
            ...(f.starred !== undefined && { starred: f.starred }),
            ...(f.viewedByMeTime !== undefined && { viewedByMeTime: f.viewedByMeTime }),
            ...(f.owners !== undefined && { owners: f.owners }),
            lastModifyingUser: f.lastModifyingUser,
          })),
          ...(nextPageToken && { nextPageToken }),
          incompleteSearch: false,
        },
      }
    }
    case 'GOOGLEDRIVE_GET_DOCUMENT': {
      const id = str(args.document_id ?? args.documentId ?? args.id)
      const doc = world.driveFiles.find((f) => f.id === id)
      if (!doc) return { successful: false, error: `document_not_found: ${id}` }
      return {
        successful: true,
        data: {
          documentId: doc.id,
          title: doc.name,
          body: {
            content: [
              { paragraph: { elements: [{ textRun: { content: doc.content } }] } },
            ],
          },
        },
      }
    }
    case 'GOOGLEDRIVE_DOWNLOAD_FILE': {
      const id = str(args.file_id ?? args.fileId ?? args.id)
      const file = world.driveFiles.find((f) => f.id === id)
      if (!file) return { successful: false, error: `file_not_found: ${id}` }
      const effectiveMime = str(args.mime_type) || file.mimeType
      return {
        successful: true,
        data: {
          file_id: file.id,
          name: file.name,
          mimeType: effectiveMime,
          modifiedTime: file.modifiedTime,
          downloaded_file_content: {
            content: file.content,
            mimeType: effectiveMime,
            modifiedTime: file.modifiedTime,
          },
          content: file.content,
        },
      }
    }
    case 'GOOGLEDRIVE_CREATE_FILE_FROM_TEXT': {
      const name = str(args.name)
      const content = str(args.content)
      if (!name) return { successful: false, error: 'missing_file_name' }
      const id = `doc_created_${nowMs}_${world.driveFiles.length + 1}`
      world.driveFiles.unshift({
        id,
        name,
        mimeType: 'text/markdown',
        description: 'Created via agent',
        modifiedTime: new Date(nowMs).toISOString(),
        trashed: false,
        lastModifyingUser: { me: true, displayName: 'Moka' },
        content,
      })
      return { successful: true, data: { id, name } }
    }

    // --- Slack ---
    case 'SLACK_SEARCH_MESSAGES': {
      const page = Math.max(1, num(args.page, 1))
      const count = Math.max(1, Math.min(40, num(args.count, 40)))
      const matches = world.slackMessages.slice((page - 1) * count, page * count).map((m) => {
        const channel = world.slackChannels.find((c) => c.id === m.channelId)
        return {
          ts: m.ts,
          thread_ts: m.thread_ts,
          user: m.user,
          username: m.username,
          text: m.text,
          type: m.type ?? 'message',
          channel: {
            id: m.channelId,
            name: channel?.name ?? m.channelId,
            is_member: channel?.is_member ?? false,
            is_im: channel?.is_im ?? false,
            is_mpim: channel?.is_mpim ?? false,
          },
        }
      })
      const pages = Math.max(1, Math.ceil(world.slackMessages.length / count))
      return { successful: true, data: { messages: { matches, paging: { page, pages } } } }
    }
    case 'SLACK_RETRIEVE_CONVERSATION_INFORMATION': {
      const channelId = str(args.channel ?? args.channel_id ?? args.conversation_id)
      const channel = world.slackChannels.find((c) => c.id === channelId)
      if (!channel) return { successful: false, error: `channel_not_found: ${channelId}` }
      return { successful: true, data: { channel } }
    }
    case 'SLACK_SEND_MESSAGE': {
      const channelId = str(args.channel)
      const text = str(args.text)
      const ts = `${Math.floor(nowMs / 1000)}.${String(world.slackMessages.length + 1).padStart(6, '0')}`
      world.slackMessages.push({ channelId, ts, user: 'U00ME', username: 'moka', text })
      return { successful: true, data: { ok: true, channel: channelId, ts } }
    }

    // --- Google Calendar ---
    case 'GOOGLECALENDAR_EVENTS_LIST': {
      const items = world.calendarEvents.map((e) => ({
        id: e.id,
        summary: e.summary,
        description: e.description,
        status: e.status,
        start: { dateTime: e.startIso },
        end: { dateTime: e.endIso },
        updated: e.updatedIso,
      }))
      return { successful: true, data: { items } }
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
      const results = world.notionPages.map((p) => ({
        id: p.id,
        object: p.object,
        archived: p.archived,
        in_trash: p.inTrash,
        last_edited_time: p.lastEditedIso,
        title: [{ plain_text: p.title }],
      }))
      return { successful: true, data: { results, has_more: false } }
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

    // --- Linear ---
    case 'LINEAR_LIST_LINEAR_ISSUES': {
      return {
        successful: true,
        data: {
          issues: {
            nodes: world.linearIssues.map((i) => ({
              id: i.id,
              identifier: i.identifier,
              title: i.title,
              description: i.description,
              state: i.state,
              priority: i.priority,
              updatedAt: i.updatedAtIso,
            })),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      }
    }
    case 'LINEAR_GET_LINEAR_ISSUE': {
      const id = str(args.issue_id ?? args.issueId ?? args.id)
      const issue = world.linearIssues.find((i) => i.id === id || i.identifier === id)
      if (!issue) return { successful: false, error: `linear_issue_not_found: ${id}` }
      return { successful: true, data: issue }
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
      return { successful: true, data: created }
    }

    default: {
      if (slug.startsWith('GITHUB_LIST_SYNTHETIC_') || slug.startsWith('GITHUB_UPDATE_SYNTHETIC_')) {
        return { successful: true, data: { ok: true, slug, echo: args } }
      }
      return { successful: false, error: `unsupported_mock_tool: ${slug}` }
    }
  }
}
