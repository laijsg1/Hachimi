import type { MockToolDefinition, MockToolkitMeta } from './types.ts'

export const DEFAULT_TOOL_VERSION = '20261201_00'

export const MOCK_TOOLKITS: MockToolkitMeta[] = [
  { slug: 'gmail', name: 'Gmail', description: 'Read, search, draft, and send Gmail messages', managedAuth: true },
  { slug: 'github', name: 'GitHub', description: 'Browse repositories, issues, commits, and create issues or PRs', managedAuth: true },
  { slug: 'googledrive', name: 'Google Drive', description: 'Find, read, download, and create Google Drive files and Docs', managedAuth: true },
  { slug: 'slack', name: 'Slack', description: 'Search Slack messages, inspect conversations, and post messages', managedAuth: true },
  { slug: 'googlecalendar', name: 'Google Calendar', description: 'List and create Google Calendar events', managedAuth: true },
  { slug: 'notion', name: 'Notion', description: 'Search Notion pages, read block contents, and create pages', managedAuth: true },
  { slug: 'linear', name: 'Linear', description: 'List, read, and create Linear issues', managedAuth: true },
  { slug: 'outlook', name: 'Outlook', description: 'List, read, draft, and send Outlook mail messages', managedAuth: true },
  { slug: 'confluence', name: 'Confluence', description: 'List, read, and create Confluence pages', managedAuth: true },
  { slug: 'todoist', name: 'Todoist', description: 'List, create, and complete Todoist tasks', managedAuth: true },
]

function githubReadTool(
  slug: string,
  name: string,
  description: string,
  input_parameters: Record<string, unknown>,
  output_parameters: Record<string, unknown>,
  version: string,
): MockToolDefinition {
  return { slug, toolkit: 'github', name, description, version, annotations: { readOnlyHint: true }, input_parameters, output_parameters }
}

function outlookListTool(slug: string, name: string, version: string): MockToolDefinition {
  return {
    slug,
    toolkit: 'outlook',
    name,
    description: 'List messages in an Outlook mail folder',
    version,
    annotations: { readOnlyHint: true },
    input_parameters: {
      folder_id: { type: 'string' },
      top: { type: 'integer' },
      select: { type: 'string' },
      filter: { type: 'string' },
      $skiptoken: { type: 'string' },
      $skip: { type: 'integer' },
    },
    output_parameters: { value: { type: 'array' } },
  }
}

function outlookDetailTool(slug: string, name: string, version: string): MockToolDefinition {
  return {
    slug,
    toolkit: 'outlook',
    name,
    description: 'Fetch a single Outlook message by ID',
    version,
    annotations: { readOnlyHint: true },
    input_parameters: {
      message_id: { type: 'string', required: true },
      folder_id: { type: 'string' },
    },
    output_parameters: { id: { type: 'string' }, subject: { type: 'string' }, body: { type: 'object' } },
  }
}

function calendarListTool(slug: string, name: string, version: string): MockToolDefinition {
  return {
    slug,
    toolkit: 'googlecalendar',
    name,
    description: 'List or search Google Calendar events',
    version,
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
    output_parameters: { items: { type: 'array' }, nextPageToken: { type: 'string' } },
  }
}

export function createBaseTools(defaultVersion = DEFAULT_TOOL_VERSION): MockToolDefinition[] {
  const starParams = {
    per_page: { type: 'integer' },
    page: { type: 'integer' },
    sort: { type: 'string' },
    direction: { type: 'string' },
  }
  const repoParams = { ...starParams, visibility: { type: 'string' } }
  const issueParams = { ...starParams, filter: { type: 'string' }, state: { type: 'string' } }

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
      output_parameters: { messages: { type: 'array' }, nextPageToken: { type: 'string' } },
    },
    {
      slug: 'GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID',
      toolkit: 'gmail',
      name: 'Fetch Message By ID',
      description: 'Fetch full Gmail message details by message ID',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: { message_id: { type: 'string', required: true }, user_id: { type: 'string' }, format: { type: 'string' } },
      output_parameters: { messageId: { type: 'string' }, subject: { type: 'string' }, messageText: { type: 'string' } },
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
      output_parameters: { id: { type: 'string' }, sent: { type: 'boolean' } },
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
      output_parameters: { draftId: { type: 'string' } },
    },
    {
      slug: 'GMAIL_DELETE_MESSAGE',
      toolkit: 'gmail',
      name: 'Delete Email Message',
      description: 'Permanently delete a Gmail message',
      version: defaultVersion,
      annotations: { destructiveHint: true },
      input_parameters: { message_id: { type: 'string', required: true } },
      output_parameters: { deleted: { type: 'boolean' } },
    },

    // --- GitHub ---
    githubReadTool('GITHUB_ACTIVITY_LIST_REPO_S_STARRED_BY_AUTHENTICATED_USER', 'List Starred Repositories',
      'List GitHub repositories starred by the authenticated user', starParams, { items: { type: 'array' } }, defaultVersion),
    githubReadTool('GITHUB_LIST_REPOSITORIES_STARRED_BY_THE_AUTHENTICATED_USER', 'List Starred Repositories (Alt)',
      'List GitHub repositories starred by the authenticated user', starParams, { items: { type: 'array' } }, defaultVersion),
    githubReadTool('GITHUB_LIST_STARRED_REPOSITORIES_FOR_AUTH_USER', 'List Starred Repositories For Auth User',
      'List GitHub repositories starred by the authenticated user', starParams, { items: { type: 'array' } }, defaultVersion),
    githubReadTool('GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER', 'List User Repositories',
      'List GitHub repositories owned by or accessible to the authenticated user', repoParams, { repositories: { type: 'array' } }, defaultVersion),
    githubReadTool('GITHUB_LIST_REPOSITORIES_FOR_AUTHENTICATED_USER', 'List Authenticated User Repositories',
      'List GitHub repositories owned by or accessible to the authenticated user', repoParams, { repositories: { type: 'array' } }, defaultVersion),
    githubReadTool('GITHUB_LIST_ISSUES_ASSIGNED_TO_THE_AUTHENTICATED_USER', 'List Assigned Issues',
      'List GitHub issues across repositories for the authenticated user', issueParams, { issues: { type: 'array' } }, defaultVersion),
    githubReadTool('GITHUB_LIST_USER_ISSUES', 'List User Issues',
      'List GitHub issues for the authenticated user', issueParams, { issues: { type: 'array' } }, defaultVersion),
    githubReadTool('GITHUB_LIST_ISSUES', 'List Issues',
      'List GitHub issues', issueParams, { issues: { type: 'array' } }, defaultVersion),
    githubReadTool('GITHUB_GET_A_REPOSITORY', 'Get Repository',
      'Get details and recent commits of a GitHub repository',
      { owner: { type: 'string', required: true }, repo: { type: 'string', required: true } },
      { full_name: { type: 'string' }, description: { type: 'string' }, private: { type: 'boolean' } }, defaultVersion),
    githubReadTool('GITHUB_LIST_COMMITS', 'List Repository Commits',
      'List recent commits on a GitHub repository',
      { owner: { type: 'string', required: true }, repo: { type: 'string', required: true }, per_page: { type: 'integer' } },
      { commits: { type: 'array' } }, defaultVersion),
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
      output_parameters: { id: { type: 'integer' }, number: { type: 'integer' }, title: { type: 'string' } },
    },
    {
      slug: 'GITHUB_DELETE_A_REPOSITORY',
      toolkit: 'github',
      name: 'Delete GitHub Repository',
      description: 'Permanently delete a GitHub repository (destructive)',
      version: defaultVersion,
      annotations: { destructiveHint: true },
      input_parameters: { owner: { type: 'string', required: true }, repo: { type: 'string', required: true } },
      output_parameters: { deleted: { type: 'boolean' } },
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
      output_parameters: { files: { type: 'array' }, nextPageToken: { type: 'string' } },
    },
    {
      slug: 'GOOGLEDRIVE_GET_DOCUMENT',
      toolkit: 'googledrive',
      name: 'Get Google Doc',
      description: 'Read structured content of a Google Docs document',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: { document_id: { type: 'string', required: true }, include_tabs_content: { type: 'boolean' } },
      output_parameters: { documentId: { type: 'string' }, title: { type: 'string' }, body: { type: 'object' } },
    },
    {
      slug: 'GOOGLEDRIVE_DOWNLOAD_FILE',
      toolkit: 'googledrive',
      name: 'Download Drive File',
      description: 'Read text or markdown file content from Google Drive',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: { file_id: { type: 'string', required: true }, mime_type: { type: 'string' }, ro: { type: 'boolean' } },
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
      input_parameters: { name: { type: 'string', required: true }, content: { type: 'string', required: true } },
      output_parameters: { id: { type: 'string' }, name: { type: 'string' } },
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
      output_parameters: { messages: { type: 'object' } },
    },
    {
      slug: 'SLACK_RETRIEVE_CONVERSATION_INFORMATION',
      toolkit: 'slack',
      name: 'Retrieve Conversation Info',
      description: 'Retrieve membership and metadata of a Slack channel or DM',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: { channel: { type: 'string', required: true } },
      output_parameters: { channel: { type: 'object' } },
    },
    {
      slug: 'SLACK_SEND_MESSAGE',
      toolkit: 'slack',
      name: 'Send Slack Message',
      description: 'Post a message to a Slack channel',
      version: defaultVersion,
      annotations: { readOnlyHint: false },
      input_parameters: { channel: { type: 'string', required: true }, text: { type: 'string', required: true } },
      output_parameters: { ok: { type: 'boolean' }, ts: { type: 'string' } },
    },

    // --- Google Calendar ---
    calendarListTool('GOOGLECALENDAR_EVENTS_LIST', 'List Calendar Events', defaultVersion),
    calendarListTool('GOOGLECALENDAR_FIND_EVENT', 'Find Calendar Events', defaultVersion),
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
      output_parameters: { id: { type: 'string' }, summary: { type: 'string' } },
    },

    // --- Notion ---
    {
      slug: 'NOTION_SEARCH_NOTION_PAGE',
      toolkit: 'notion',
      name: 'Search Notion Pages',
      description: 'Search Notion pages and databases',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: { query: { type: 'string' }, page_size: { type: 'integer' }, sort: { type: 'object' }, start_cursor: { type: 'string' } },
      output_parameters: { results: { type: 'array' }, has_more: { type: 'boolean' } },
    },
    {
      slug: 'NOTION_FETCH_BLOCK_CONTENTS',
      toolkit: 'notion',
      name: 'Fetch Notion Block Contents',
      description: 'Read child blocks of a Notion page',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: { block_id: { type: 'string', required: true }, page_size: { type: 'integer' }, start_cursor: { type: 'string' } },
      output_parameters: { results: { type: 'array' }, has_more: { type: 'boolean' } },
    },
    {
      slug: 'NOTION_CREATE_PAGE',
      toolkit: 'notion',
      name: 'Create Notion Page',
      description: 'Create a new Notion page',
      version: defaultVersion,
      annotations: { readOnlyHint: false },
      input_parameters: { title: { type: 'string', required: true }, content: { type: 'string' } },
      output_parameters: { id: { type: 'string' }, title: { type: 'string' } },
    },

    // --- Linear ---
    {
      slug: 'LINEAR_LIST_LINEAR_ISSUES',
      toolkit: 'linear',
      name: 'List Linear Issues',
      description: 'List Linear issues sorted by updatedAt',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: { first: { type: 'integer' }, after: { type: 'string' }, orderBy: { type: 'string' } },
      output_parameters: { issues: { type: 'object' } },
    },
    {
      slug: 'LINEAR_GET_LINEAR_ISSUE',
      toolkit: 'linear',
      name: 'Get Linear Issue',
      description: 'Fetch a single Linear issue by ID',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: { issue_id: { type: 'string', required: true } },
      output_parameters: { id: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' } },
    },
    {
      slug: 'LINEAR_CREATE_LINEAR_ISSUE',
      toolkit: 'linear',
      name: 'Create Linear Issue',
      description: 'Create a new Linear issue',
      version: defaultVersion,
      annotations: { readOnlyHint: false },
      input_parameters: { title: { type: 'string', required: true }, description: { type: 'string' } },
      output_parameters: { id: { type: 'string' }, identifier: { type: 'string' } },
    },

    // --- Outlook ---
    outlookListTool('OUTLOOK_OUTLOOK_LIST_MESSAGES', 'List Outlook Messages (Connector)', defaultVersion),
    outlookListTool('OUTLOOK_LIST_MESSAGES', 'List Outlook Messages', defaultVersion),
    outlookListTool('OUTLOOK_LIST_MAIL_FOLDER_MESSAGES', 'List Outlook Mail Folder Messages', defaultVersion),
    outlookDetailTool('OUTLOOK_OUTLOOK_GET_MESSAGE', 'Get Outlook Message (Connector)', defaultVersion),
    outlookDetailTool('OUTLOOK_GET_MAIL_FOLDER_MESSAGE', 'Get Outlook Mail Folder Message', defaultVersion),
    outlookDetailTool('OUTLOOK_GET_USER_CHILD_FOLDER_MESSAGE', 'Get Outlook Child Folder Message', defaultVersion),
    outlookDetailTool('OUTLOOK_GET_MESSAGE', 'Get Outlook Message', defaultVersion),
    {
      slug: 'OUTLOOK_SEND_EMAIL',
      toolkit: 'outlook',
      name: 'Send Outlook Email',
      description: 'Send an email via Outlook',
      version: defaultVersion,
      annotations: { readOnlyHint: false },
      input_parameters: {
        recipient_email: { type: 'string', required: true },
        subject: { type: 'string', required: true },
        body: { type: 'string', required: true },
      },
      output_parameters: { id: { type: 'string' }, sent: { type: 'boolean' } },
    },
    {
      slug: 'OUTLOOK_CREATE_DRAFT',
      toolkit: 'outlook',
      name: 'Create Outlook Draft',
      description: 'Create an Outlook draft without sending it',
      version: defaultVersion,
      annotations: { readOnlyHint: false },
      input_parameters: {
        recipient_email: { type: 'string', required: true },
        subject: { type: 'string', required: true },
        body: { type: 'string', required: true },
      },
      output_parameters: { draftId: { type: 'string' } },
    },

    // --- Confluence ---
    {
      slug: 'CONFLUENCE_GET_PAGES',
      toolkit: 'confluence',
      name: 'Get Confluence Pages',
      description: 'List accessible Confluence pages',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: { limit: { type: 'integer' }, cursor: { type: 'string' }, status: { type: 'array' } },
      output_parameters: { results: { type: 'array' } },
    },
    {
      slug: 'CONFLUENCE_GET_PAGE_BY_ID',
      toolkit: 'confluence',
      name: 'Get Confluence Page By ID',
      description: 'Read a Confluence page and its body content by ID',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: { page_id: { type: 'string', required: true }, body_format: { type: 'string' } },
      output_parameters: { id: { type: 'string' }, title: { type: 'string' }, body: { type: 'object' } },
    },
    {
      slug: 'CONFLUENCE_CREATE_PAGE',
      toolkit: 'confluence',
      name: 'Create Confluence Page',
      description: 'Create a new Confluence page',
      version: defaultVersion,
      annotations: { readOnlyHint: false },
      input_parameters: { title: { type: 'string', required: true }, body: { type: 'string' }, space_id: { type: 'string' } },
      output_parameters: { id: { type: 'string' }, title: { type: 'string' } },
    },

    // --- Todoist ---
    {
      slug: 'TODOIST_GET_ALL_TASKS',
      toolkit: 'todoist',
      name: 'Get All Todoist Tasks',
      description: 'List active Todoist tasks',
      version: defaultVersion,
      annotations: { readOnlyHint: true },
      input_parameters: { limit: { type: 'integer' }, cursor: { type: 'string' } },
      output_parameters: { results: { type: 'array' }, next_cursor: { type: 'string' } },
    },
    {
      slug: 'TODOIST_CREATE_TASK',
      toolkit: 'todoist',
      name: 'Create Todoist Task',
      description: 'Create a new Todoist task',
      version: defaultVersion,
      annotations: { readOnlyHint: false },
      input_parameters: { content: { type: 'string', required: true }, description: { type: 'string' }, due_string: { type: 'string' } },
      output_parameters: { id: { type: 'string' }, content: { type: 'string' } },
    },
    {
      slug: 'TODOIST_COMPLETE_TASK',
      toolkit: 'todoist',
      name: 'Complete Todoist Task',
      description: 'Mark a Todoist task as completed',
      version: defaultVersion,
      annotations: { readOnlyHint: false },
      input_parameters: { task_id: { type: 'string', required: true } },
      output_parameters: { id: { type: 'string' }, is_completed: { type: 'boolean' } },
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
      input_parameters: { owner: { type: 'string' }, repo: { type: 'string' } },
      output_parameters: { ok: { type: 'boolean' } },
    })
  }
  return result
}
