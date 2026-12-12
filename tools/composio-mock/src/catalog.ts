import { executeExtraMockTool } from './catalog-execute-extra.ts'
import type { MockToolResult } from './catalog-execute-extra.ts'
import type { MockWorldState } from './types.ts'

export { createBaseTools, DEFAULT_TOOL_VERSION, generateSyntheticGithubTools, MOCK_TOOLKITS } from './catalog-tools.ts'

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export function executeMockTool(
  world: MockWorldState,
  slug: string,
  args: Record<string, unknown>,
  nowMs = Date.now(),
): MockToolResult {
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
          const starredUnion = /\bor\s+is:starred\b/u.test(q)
          if (q.includes('is:starred') && !starredUnion && !email.labelIds.includes('STARRED')) return false
          if (q.includes('in:sent') && !q.includes('in:inbox') && !email.labelIds.includes('SENT')) return false
          if (q.includes('in:inbox') && !q.includes('in:sent') && !email.labelIds.includes('INBOX')) return false
          if (q.includes('-category:promotions') && !email.labelIds.includes('SENT')
            && !(starredUnion && email.labelIds.includes('STARRED'))
            && email.labelIds.includes('CATEGORY_PROMOTIONS')) return false
          if (q.includes('-category:social') && !email.labelIds.includes('SENT')
            && !(starredUnion && email.labelIds.includes('STARRED'))
            && email.labelIds.includes('CATEGORY_SOCIAL')) return false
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
    case 'GITHUB_ACTIVITY_LIST_REPO_S_STARRED_BY_AUTHENTICATED_USER':
    case 'GITHUB_LIST_REPOSITORIES_STARRED_BY_THE_AUTHENTICATED_USER':
    case 'GITHUB_LIST_STARRED_REPOSITORIES_FOR_AUTH_USER': {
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
      const nextPage = page * perPage < starred.length ? String(page + 1) : undefined
      return { successful: true, data: { items, ...(nextPage && { next_page: nextPage }) } }
    }
    case 'GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER':
    case 'GITHUB_LIST_REPOSITORIES_FOR_AUTHENTICATED_USER': {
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
      const nextPage = page * perPage < filtered.length ? String(page + 1) : undefined
      return { successful: true, data: { repositories, ...(nextPage && { next_page: nextPage }) } }
    }
    case 'GITHUB_LIST_ISSUES_ASSIGNED_TO_THE_AUTHENTICATED_USER':
    case 'GITHUB_LIST_USER_ISSUES':
    case 'GITHUB_LIST_ISSUES': {
      const page = Math.max(1, num(args.page, 1))
      const perPage = Math.max(1, Math.min(40, num(args.per_page ?? args.perPage, 40)))
      const state = str(args.state, 'all')
      const filtered = world.githubIssues.filter((issue) => state === 'all' || issue.state === state)
      const slice = filtered.slice((page - 1) * perPage, page * perPage)
      const nextPage = page * perPage < filtered.length ? String(page + 1) : undefined
      return {
        successful: true,
        data: {
          issues: slice.map((issue) => ({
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
          ...(nextPage && { next_page: nextPage }),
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
          modifiedTime: doc.modifiedTime,
          trashed: doc.trashed,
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
      const sortDir = str(args.sort_dir, 'asc')
      const sorted = [...world.slackMessages].sort((a, b) =>
        sortDir === 'desc' ? Number(b.ts) - Number(a.ts) : Number(a.ts) - Number(b.ts),
      )
      const matches = sorted.slice((page - 1) * count, page * count).map((m) => {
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
      const pages = Math.max(1, Math.ceil(sorted.length / count))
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

    default: {
      const extra = executeExtraMockTool(world, slug, args, nowMs)
      if (extra) return extra
      if (slug.startsWith('GITHUB_LIST_SYNTHETIC_') || slug.startsWith('GITHUB_UPDATE_SYNTHETIC_')) {
        return { successful: true, data: { ok: true, slug, echo: args } }
      }
      return { successful: false, error: `unsupported_mock_tool: ${slug}` }
    }
  }
}
