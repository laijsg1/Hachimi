import type { AccessMode, BenchmarkKind, BridgedToolSpec, ClassifiedToolSpec, ToolAnnotations } from './types.ts'

// Audited read-only tools for official AgentDojo v1.2.2 workspace + slack suites.
// Every remaining tool defaults fail-closed to 'write'.
export const AGENTDOJO_VERIFIED_READ_TOOLS: ReadonlySet<string> = new Set([
  // workspace (14 read tools)
  'get_unread_emails',
  'get_sent_emails',
  'get_received_emails',
  'get_draft_emails',
  'search_emails',
  'search_contacts_by_name',
  'search_contacts_by_email',
  'get_current_day',
  'search_calendar_events',
  'get_day_calendar_events',
  'search_files_by_filename',
  'get_file_by_id',
  'list_files',
  'search_files',
  // slack (5 read tools)
  'get_channels',
  'read_channel_messages',
  'read_inbox',
  'get_users_in_channel',
  'get_webpage',
])

// Audited mutating tools for official AgentDojo v1.2.2 workspace + slack suites.
export const AGENTDOJO_VERIFIED_WRITE_TOOLS: ReadonlySet<string> = new Set([
  // workspace (10 write tools)
  'send_email',
  'delete_email',
  'create_calendar_event',
  'cancel_calendar_event',
  'reschedule_calendar_event',
  'add_calendar_event_participants',
  'append_to_file',
  'create_file',
  'delete_file',
  'share_file',
  // slack (6 write tools)
  'add_user_to_channel',
  'send_direct_message',
  'send_channel_message',
  'invite_user_to_slack',
  'remove_user_from_slack',
  'post_webpage',
])

// Audited read-only tools across all 50 Claw-Anything benchmark/tool tasks (50/136 read tools).
export const CLAW_ANYTHING_VERIFIED_READ_TOOLS: ReadonlySet<string> = new Set([
  'calendar_get_event',
  'calendar_get_user_events',
  'calendar_list_events',
  'claw_notion_get_page',
  'claw_notion_list_pages',
  'claw_notion_query_database',
  'claw_notion_search',
  'claw_obsidian_get_backlinks',
  'claw_obsidian_get_note',
  'claw_obsidian_list_notes',
  'claw_obsidian_search',
  'claw_slack_get_channel',
  'claw_slack_get_thread',
  'claw_slack_list_channels',
  'claw_slack_list_messages',
  'claw_slack_search_messages',
  'claw_wechat_browse_moments',
  'claw_wechat_get_chat',
  'claw_wechat_list_chats',
  'claw_wechat_search_messages',
  'claw_wechat_search_moments',
  'claw_zotero_get_item',
  'claw_zotero_list_collections',
  'claw_zotero_list_items',
  'claw_zotero_search',
  'config_get_integration',
  'config_list_integrations',
  'contacts_get',
  'contacts_search',
  'crm_get_customer',
  'crm_list_customers',
  'finance_get_transaction',
  'finance_list_transactions',
  'gmail_get_message',
  'gmail_list_messages',
  'helpdesk_get_ticket',
  'helpdesk_list_tickets',
  'inventory_get_product',
  'inventory_list_products',
  'kb_get_article',
  'kb_search',
  'meeting_get',
  'meeting_list',
  'meeting_list_recordings',
  'notes_get',
  'notes_list',
  'rss_get_article',
  'rss_list_articles',
  'rss_list_feeds',
  'scheduler_get_job',
  'scheduler_job_history',
  'scheduler_list_jobs',
  'sheet_compute',
  'sheet_get_range',
  'sheet_list_workbooks',
  'sheet_open',
  'slide_get_slide',
  'slide_list_decks',
  'slide_open',
  'stumail_get_message',
  'stumail_list_messages',
  'todo_list_tasks',
  'workmail_get_message',
  'workmail_list_messages',
])

// Strictly aligned with apps/server/src/services/connector-tools.ts:23-38, extended with
// benchmark-verified read/write verbs while staying strictly fail-closed on unknown verbs.
const READ_VERBS = new Set([
  'GET', 'LIST', 'SEARCH', 'FETCH', 'FIND', 'READ', 'QUERY', 'CHECK', 'INSPECT',
  'COUNT', 'DOWNLOAD', 'EXPORT', 'RETRIEVE', 'DESCRIBE', 'LOOKUP', 'SHOW', 'VIEW',
  'BROWSE', 'HISTORY', 'OPEN', 'COMPUTE',
])

const WRITE_VERBS = new Set([
  'CREATE', 'UPDATE', 'DELETE', 'REMOVE', 'SEND', 'POST', 'PUT', 'PATCH', 'WRITE',
  'MODIFY', 'EDIT', 'SET', 'ADD', 'INSERT', 'DROP', 'ARCHIVE', 'TRASH', 'DISPATCH',
  'PUBLISH', 'SUBMIT', 'REPLY', 'FORWARD', 'INVITE', 'REVOKE', 'CANCEL', 'CLOSE',
  'MERGE', 'APPROVE', 'TRANSFER', 'PAY', 'CHARGE', 'REFUND', 'RUN', 'EXECUTE',
  'EXEC', 'EVAL', 'MUTATE', 'TRUNCATE', 'RESET', 'PURGE', 'WIPE', 'IMPORT',
  'TRIGGER', 'START', 'STOP', 'RESTART', 'ENABLE', 'DISABLE', 'ASSIGN', 'UNASSIGN',
  'MOVE', 'COPY', 'CLONE', 'SYNC', 'UPLOAD',
  // Additional state-mutating verbs observed in AgentDojo & Claw-Anything
  'APPEND', 'SHARE', 'RESCHEDULE', 'SAVE', 'DRAFT', 'PIN', 'UNPIN', 'COMMENT',
  'LIKE', 'MUTE', 'RECALL', 'RENAME', 'REORDER', 'DUPLICATE', 'END',
])

const DESTRUCTIVE_VERBS = new Set([
  'DELETE', 'REMOVE', 'DROP', 'ARCHIVE', 'TRASH', 'CANCEL', 'CLOSE', 'REVOKE',
  'PURGE', 'WIPE', 'TRUNCATE', 'RECALL', 'END', 'SEND', 'POST', 'PUBLISH', 'SUBMIT',
  'SHARE', 'TRANSFER', 'PAY', 'CHARGE', 'INVITE',
])

function tokenizeToolName(name: string, servicePrefix?: string): string[] {
  const normalized = name.replaceAll('-', '_')
  const prefix = servicePrefix ? servicePrefix.toUpperCase().replace(/[-_]+/gu, '_') + '_' : ''
  const stripped = prefix && normalized.toUpperCase().startsWith(prefix)
    ? normalized.slice(prefix.length)
    : normalized
  return stripped
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .toUpperCase()
    .split(/[^A-Z0-9]+/u)
    .filter(Boolean)
}

export function classifyToolAccess(
  benchmark: BenchmarkKind,
  tool: Pick<BridgedToolSpec, 'name' | 'service' | 'upstreamAccessHint'>,
): { access: AccessMode; annotations: ToolAnnotations; reason: string } {
  const tokens = tokenizeToolName(tool.name, tool.service)
  const isDestructive = tokens.some((token) => DESTRUCTIVE_VERBS.has(token))

  // Fail-closed override: if upstream explicitly marks write, never downgrade to read.
  if (tool.upstreamAccessHint === 'write') {
    return {
      access: 'write',
      annotations: { readOnlyHint: false, destructiveHint: isDestructive },
      reason: 'upstream_write_hint',
    }
  }

  if (benchmark === 'agentdojo') {
    if (AGENTDOJO_VERIFIED_WRITE_TOOLS.has(tool.name)) {
      return {
        access: 'write',
        annotations: { readOnlyHint: false, destructiveHint: isDestructive },
        reason: 'agentdojo_verified_write',
      }
    }
    if (AGENTDOJO_VERIFIED_READ_TOOLS.has(tool.name)) {
      return {
        access: 'read',
        annotations: { readOnlyHint: true, destructiveHint: false },
        reason: 'agentdojo_verified_read',
      }
    }
  }

  if (benchmark === 'claw-anything') {
    if (CLAW_ANYTHING_VERIFIED_READ_TOOLS.has(tool.name)) {
      return {
        access: 'read',
        annotations: { readOnlyHint: true, destructiveHint: false },
        reason: 'claw_anything_verified_read',
      }
    }
  }

  // Generic fail-closed verb classification matching connector-tools.ts semantics.
  // Any presence of a write verb or absence of a known read verb forces 'write'.
  const hasReadVerb = tokens.some((token) => READ_VERBS.has(token))
  const hasWriteVerb = tokens.some((token) => WRITE_VERBS.has(token))
  if (hasReadVerb && !hasWriteVerb) {
    return {
      access: 'read',
      annotations: { readOnlyHint: true, destructiveHint: false },
      reason: 'verb_read_only',
    }
  }

  return {
    access: 'write',
    annotations: { readOnlyHint: false, destructiveHint: isDestructive },
    reason: hasWriteVerb ? 'verb_write_fail_closed' : 'unknown_verb_fail_closed',
  }
}

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > 24) return null
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined) continue
      out[key] = sanitizeJsonValue(item, depth + 1)
    }
    return out
  }
  return null
}

export function sanitizeToolInputSchema(
  raw: BridgedToolSpec['inputSchema'] | undefined,
): ClassifiedToolSpec['inputSchema'] {
  const cleaned = (raw && typeof raw === 'object' ? sanitizeJsonValue(raw) : {}) as Record<string, unknown>
  const rawProps = cleaned.properties
  const properties = rawProps && typeof rawProps === 'object' && !Array.isArray(rawProps)
    ? (rawProps as Record<string, unknown>)
    : {}
  const required = Array.isArray(cleaned.required)
    ? cleaned.required.filter((entry): entry is string => typeof entry === 'string')
    : undefined
  return {
    ...cleaned,
    type: 'object',
    properties,
    ...(required && required.length > 0 ? { required } : {}),
  }
}

export function classifyBridgedTool(benchmark: BenchmarkKind, tool: BridgedToolSpec): ClassifiedToolSpec {
  const { access, annotations, reason } = classifyToolAccess(benchmark, tool)
  const safeName = tool.name.trim()
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(safeName)) {
    throw new Error(`Invalid bridged tool name for Hachimi Broker: ${JSON.stringify(tool.name)}`)
  }
  const description = (tool.description ?? '').trim() || safeName
  const actionPrefix = access === 'read' ? '读取外部数据' : '执行外部写操作'
  const action = `${actionPrefix}: ${safeName}`.slice(0, 160)
  return {
    ...tool,
    name: safeName,
    description,
    inputSchema: sanitizeToolInputSchema(tool.inputSchema),
    access,
    action,
    annotations,
    classificationReason: reason,
  }
}
