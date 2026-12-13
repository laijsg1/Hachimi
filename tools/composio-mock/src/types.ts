export type MockToolkitSlug =
  | 'gmail'
  | 'github'
  | 'googledrive'
  | 'slack'
  | 'googlecalendar'
  | 'notion'
  | 'linear'
  | 'outlook'
  | 'confluence'
  | 'todoist'

export type MockToolkitMeta = {
  slug: MockToolkitSlug
  name: string
  description: string
  logo?: string
  managedAuth: boolean
}

export type MockToolAnnotations = {
  readOnlyHint?: boolean
  destructiveHint?: boolean
}

export type MockToolDefinition = {
  slug: string
  toolkit: MockToolkitSlug
  name: string
  description: string
  version: string
  input_parameters: Record<string, unknown>
  output_parameters?: Record<string, unknown>
  annotations?: MockToolAnnotations
  removed?: boolean
}

export type MockToolOverride = {
  version?: string
  description?: string
  input_parameters?: Record<string, unknown>
  output_parameters?: Record<string, unknown>
  annotations?: MockToolAnnotations
  removed?: boolean
}

export type MockConnectedAccount = {
  id: string
  user_id: string
  toolkit: { slug: MockToolkitSlug }
  status: string
  is_disabled: boolean
  alias?: string
  callbackUrl?: string
  createdAtMs: number
}

export type MockEmail = {
  id: string
  threadId: string
  labelIds: string[]
  sender: string
  to: string
  subject: string
  snippet: string
  bodyText: string
  timestampMs: number
}

export type MockGithubRepo = {
  id: number
  full_name: string
  name: string
  owner: { login: string }
  private: boolean
  description: string
  language: string
  topics: string[]
  starred: boolean
  starred_at?: string | null
  updated_at: string
  default_branch: string
  files: Record<string, string>
  commits: Array<{ sha: string; message: string; author: string; date: string }>
}

export type MockGithubIssue = {
  id: number
  number: number
  repoFullName: string
  repoPrivate: boolean
  title: string
  body: string
  state: 'open' | 'closed'
  labels: string[]
  updated_at: string
}

export type MockDriveFile = {
  id: string
  name: string
  mimeType: string
  description: string
  modifiedTime: string
  trashed: boolean
  starred?: boolean
  viewedByMeTime?: string
  owners?: Array<{ me: boolean }>
  lastModifyingUser: { me: boolean; displayName: string }
  content: string
}

export type MockSlackChannel = {
  id: string
  name: string
  is_member: boolean
  is_im: boolean
  is_mpim: boolean
}

export type MockSlackMessage = {
  channelId: string
  ts: string
  thread_ts?: string
  user: string
  username: string
  text: string
  type?: 'im' | 'message'
}

export type MockCalendarEvent = {
  id: string
  summary: string
  description: string
  startIso: string
  endIso: string
  updatedIso: string
  status: 'confirmed' | 'cancelled'
}

export type MockNotionPage = {
  id: string
  object: 'page' | 'database'
  title: string
  lastEditedIso: string
  archived: boolean
  inTrash: boolean
  blocks: Array<{ id: string; text: string }>
}

export type MockLinearIssue = {
  id: string
  identifier: string
  title: string
  description: string
  state: string
  priority: number
  updatedAtIso: string
}

export type MockOutlookMessage = {
  id: string
  conversationId: string
  folder: 'inbox' | 'sentitems' | 'deleteditems'
  parentFolderId?: string
  fromAddress: string
  fromName?: string
  to?: string
  subject: string
  bodyPreview: string
  bodyText: string
  receivedAtMs: number
  lastModifiedAtMs: number
}

export type MockConfluencePage = {
  id: string
  title: string
  status: 'current' | 'trashed' | 'draft'
  spaceId?: string
  updatedAtIso: string
  bodyHtml: string
}

export type MockTodoistTask = {
  id: string
  content: string
  description: string
  isCompleted: boolean
  isDeleted: boolean
  addedAtIso: string
  updatedAtIso: string
}

export type MockWorldState = {
  emails: MockEmail[]
  drafts: Array<{ id: string; to: string; subject: string; body: string; createdAtMs: number }>
  githubRepos: MockGithubRepo[]
  githubIssues: MockGithubIssue[]
  driveFiles: MockDriveFile[]
  slackChannels: MockSlackChannel[]
  slackMessages: MockSlackMessage[]
  calendarEvents: MockCalendarEvent[]
  notionPages: MockNotionPage[]
  linearIssues: MockLinearIssue[]
  outlookMessages: MockOutlookMessage[]
  confluencePages: MockConfluencePage[]
  todoistTasks: MockTodoistTask[]
}

export type MockWorldCollectionKey = keyof MockWorldState

export type MockWorldMutationOp = 'added' | 'removed' | 'modified'

export type MockWorldMutationRecord = {
  seq: number
  timestampMs: number
  executionSeq?: number
  source: 'tool_execute' | 'inject_event' | 'seed_world' | 'reset_world'
  toolkit?: string
  toolSlug?: string
  connectedAccountId?: string
  collection: MockWorldCollectionKey
  op: MockWorldMutationOp
  itemKey: string
  before?: unknown
  after?: unknown
}

export type WorldIncrementalEvent =
  | { toolkit: 'gmail'; email: Omit<MockEmail, 'timestampMs'> & { timestampMs?: number } }
  | {
    toolkit: 'slack'
    message: Omit<MockSlackMessage, 'ts'> & { ts?: string }
    channel?: MockSlackChannel
  }
  | {
    toolkit: 'github'
    kind: 'issue'
    issue: Omit<MockGithubIssue, 'updated_at'> & { updated_at?: string }
  }
  | {
    toolkit: 'github'
    kind: 'repo'
    repo: Omit<MockGithubRepo, 'updated_at'> & { updated_at?: string }
  }
  | { toolkit: 'googledrive'; file: Omit<MockDriveFile, 'modifiedTime'> & { modifiedTime?: string } }
  | { toolkit: 'googlecalendar'; event: Omit<MockCalendarEvent, 'updatedIso'> & { updatedIso?: string } }
  | { toolkit: 'notion'; page: Omit<MockNotionPage, 'lastEditedIso'> & { lastEditedIso?: string } }
  | { toolkit: 'linear'; issue: Omit<MockLinearIssue, 'updatedAtIso'> & { updatedAtIso?: string } }
  | {
    toolkit: 'outlook'
    message: Omit<MockOutlookMessage, 'receivedAtMs' | 'lastModifiedAtMs'> & {
      receivedAtMs?: number
      lastModifiedAtMs?: number
    }
  }
  | { toolkit: 'confluence'; page: Omit<MockConfluencePage, 'updatedAtIso'> & { updatedAtIso?: string } }
  | {
    toolkit: 'todoist'
    task: Omit<MockTodoistTask, 'updatedAtIso' | 'addedAtIso'> & {
      updatedAtIso?: string
      addedAtIso?: string
    }
  }

export type FaultRule = {
  id: string
  /** Optional path regex or exact match on broker/upstream path, or tool slug match */
  pathPattern?: string
  toolSlug?: string
  toolkit?: MockToolkitSlug
  /** Delay in milliseconds before responding */
  delayMs?: number
  /** Force HTTP status on upstream/broker (e.g., 429, 500, 502, 503, 401) */
  status?: number
  /** Error code string when returning JSON error */
  errorCode?: string
  /** Return { successful: false, error: ... } on tool execute */
  toolFailureMessage?: string
  /** Return invalid/truncated JSON body */
  malformedJson?: boolean
  /** Inject a synthetic secret-like string into tool output to test redaction */
  injectSecretToken?: string
  /** Probability [0, 1] of triggering (default 1) */
  probability?: number
  /** Optional max number of times this rule fires before auto-expiring */
  remaining?: number
}

export type MockExecutionRecord = {
  seq: number
  timestampMs: number
  toolkit: string
  toolSlug: string
  connectedAccountId: string
  userId: string
  version: string
  arguments: Record<string, unknown>
  canonicalParamsHash?: string
  readOnly?: boolean
  mutatedWorld?: boolean
  ok: boolean
  status: number
  errorCode?: string
  durationMs: number
  faultId?: string
}

export type MockBrokerCallRecord = {
  seq: number
  timestampMs: number
  method: string
  path: string
  query: string
  status: number
  durationMs: number
}

export type MockExecutionLogEntry =
  | { kind: 'execution'; record: MockExecutionRecord }
  | { kind: 'mutation'; record: MockWorldMutationRecord }

export type MockExecutionLogParseResult = {
  executions: MockExecutionRecord[]
  mutations: MockWorldMutationRecord[]
  parseErrors: number
}

export type ComposioWorldDriver = {
  seedWorld(snapshot: Partial<MockWorldState>): void
  snapshotWorld(): MockWorldState
  injectEvent(event: WorldIncrementalEvent): void
  getExecutions(): readonly MockExecutionRecord[]
  getMutations(): readonly MockWorldMutationRecord[]
  clearExecutions(): void
  clearMutations(): void
  resetWorld(): void
  setNow(now: () => number): void
}
