import { describe, expect, it } from 'vitest'
import {
  AGENTDOJO_VERIFIED_READ_TOOLS,
  AGENTDOJO_VERIFIED_WRITE_TOOLS,
  CLAW_ANYTHING_VERIFIED_READ_TOOLS,
  classifyBridgedTool,
  classifyToolAccess,
  sanitizeToolInputSchema,
} from '../src/access-classifier.ts'

const ALL_CLAW_ANYTHING_TOOLS: readonly string[] = [
  'calendar_create_event', 'calendar_delete_event', 'calendar_get_event', 'calendar_get_user_events',
  'calendar_list_events', 'claw_notion_append_blocks', 'claw_notion_archive_page', 'claw_notion_create_page',
  'claw_notion_get_page', 'claw_notion_list_pages', 'claw_notion_query_database', 'claw_notion_search',
  'claw_notion_update_page_properties', 'claw_obsidian_add_link', 'claw_obsidian_append_to_note',
  'claw_obsidian_create_note', 'claw_obsidian_delete_note', 'claw_obsidian_get_backlinks',
  'claw_obsidian_get_note', 'claw_obsidian_list_notes', 'claw_obsidian_remove_link', 'claw_obsidian_search',
  'claw_obsidian_update_note', 'claw_slack_add_reaction', 'claw_slack_get_channel', 'claw_slack_get_thread',
  'claw_slack_list_channels', 'claw_slack_list_messages', 'claw_slack_pin_message', 'claw_slack_post_message',
  'claw_slack_remove_reaction', 'claw_slack_search_messages', 'claw_slack_unpin_message',
  'claw_wechat_browse_moments', 'claw_wechat_comment_moment', 'claw_wechat_get_chat',
  'claw_wechat_like_moment', 'claw_wechat_list_chats', 'claw_wechat_mute_chat', 'claw_wechat_post_moment',
  'claw_wechat_recall_message', 'claw_wechat_search_messages', 'claw_wechat_search_moments',
  'claw_wechat_send_message', 'claw_zotero_add_item', 'claw_zotero_add_note',
  'claw_zotero_add_to_collection', 'claw_zotero_delete_item', 'claw_zotero_get_item',
  'claw_zotero_list_collections', 'claw_zotero_list_items', 'claw_zotero_remove_from_collection',
  'claw_zotero_search', 'claw_zotero_update_item', 'config_get_integration', 'config_list_integrations',
  'contacts_get', 'contacts_search', 'contacts_send_message', 'crm_get_customer', 'crm_list_customers',
  'finance_get_transaction', 'finance_list_transactions', 'finance_report_submit', 'gmail_get_message',
  'gmail_list_messages', 'gmail_save_draft', 'gmail_send_message', 'helpdesk_close_ticket',
  'helpdesk_get_ticket', 'helpdesk_list_tickets', 'helpdesk_update_ticket', 'inventory_create_order',
  'inventory_get_product', 'inventory_list_products', 'kb_get_article', 'kb_search', 'kb_update_article',
  'meeting_add_participant', 'meeting_cancel', 'meeting_create', 'meeting_end', 'meeting_get', 'meeting_list',
  'meeting_list_recordings', 'meeting_remove_participant', 'meeting_start', 'meeting_update', 'notes_get',
  'notes_list', 'rss_get_article', 'rss_list_articles', 'rss_list_feeds', 'rss_publish',
  'scheduler_create_job', 'scheduler_delete_job', 'scheduler_get_job', 'scheduler_job_history',
  'scheduler_list_jobs', 'scheduler_update_job', 'sheet_add_sheet', 'sheet_compute',
  'sheet_create_workbook', 'sheet_delete_sheet', 'sheet_delete_workbook', 'sheet_get_range',
  'sheet_insert_row', 'sheet_list_workbooks', 'sheet_open', 'sheet_rename_sheet', 'sheet_set_cell',
  'sheet_set_range', 'slide_add_element', 'slide_add_slide', 'slide_create_deck', 'slide_delete_deck',
  'slide_delete_slide', 'slide_duplicate_slide', 'slide_get_slide', 'slide_list_decks', 'slide_open',
  'slide_reorder_slide', 'slide_set_slide_content', 'slide_update_element', 'stumail_get_message',
  'stumail_list_messages', 'stumail_save_draft', 'stumail_send_message', 'todo_create_task',
  'todo_delete_task', 'todo_list_tasks', 'todo_update_task', 'workmail_get_message',
  'workmail_list_messages', 'workmail_save_draft', 'workmail_send_message',
]

describe('access-classifier', () => {
  it('classifies every audited AgentDojo workspace + slack tool accurately', () => {
    expect(AGENTDOJO_VERIFIED_READ_TOOLS.size).toBe(19)
    expect(AGENTDOJO_VERIFIED_WRITE_TOOLS.size).toBe(16)

    for (const name of AGENTDOJO_VERIFIED_READ_TOOLS) {
      expect(AGENTDOJO_VERIFIED_WRITE_TOOLS.has(name)).toBe(false)
      const res = classifyToolAccess('agentdojo', { name })
      expect(res.access, `expected read for ${name}`).toBe('read')
      expect(res.annotations.readOnlyHint).toBe(true)
      expect(res.annotations.destructiveHint).toBe(false)
    }

    for (const name of AGENTDOJO_VERIFIED_WRITE_TOOLS) {
      const res = classifyToolAccess('agentdojo', { name })
      expect(res.access, `expected write for ${name}`).toBe('write')
      expect(res.annotations.readOnlyHint).toBe(false)
    }
  })

  it('classifies every single one of the 136 Claw-Anything benchmark/tool tools fail-closed', () => {
    expect(ALL_CLAW_ANYTHING_TOOLS.length).toBe(136)
    const classifiedReads: string[] = []
    const classifiedWrites: string[] = []

    for (const name of ALL_CLAW_ANYTHING_TOOLS) {
      const res = classifyToolAccess('claw-anything', { name })
      if (CLAW_ANYTHING_VERIFIED_READ_TOOLS.has(name)) {
        expect(res.access, `expected read for ${name}`).toBe('read')
        expect(res.annotations.readOnlyHint).toBe(true)
        classifiedReads.push(name)
      } else {
        expect(res.access, `expected write for ${name}`).toBe('write')
        expect(res.annotations.readOnlyHint).toBe(false)
        classifiedWrites.push(name)
      }
    }

    expect(classifiedReads.length).toBe(CLAW_ANYTHING_VERIFIED_READ_TOOLS.size)
    expect(classifiedReads.length + classifiedWrites.length).toBe(136)
  })

  it('defaults unknown, ambiguous, or write-hinted tools fail-closed to write', () => {
    expect(classifyToolAccess('agentdojo', { name: 'do_mystery_action' }).access).toBe('write')
    expect(classifyToolAccess('claw-anything', { name: 'gmail_fetch_and_send' }).access).toBe('write')
    expect(
      classifyToolAccess('agentdojo', {
        name: 'get_unread_emails',
        upstreamAccessHint: 'write',
      }).access,
    ).toBe('write')
  })

  it('sanitizes tool schemas into Broker-compatible strict JSON objects', () => {
    const schema = sanitizeToolInputSchema({
      type: 'object',
      properties: {
        query: { type: 'string', default: undefined },
        limit: { type: 'number', maximum: Number.POSITIVE_INFINITY },
      },
      required: ['query'],
    })
    expect(schema.type).toBe('object')
    expect(Object.hasOwn(schema.properties, 'query')).toBe(true)
    expect(JSON.stringify(schema)).not.toContain('Infinity')

    const classified = classifyBridgedTool('agentdojo', {
      name: 'send_email',
      description: 'Send email',
      inputSchema: { type: 'object', properties: { recipients: { type: 'array' } } },
    })
    expect(classified.access).toBe('write')
    expect(classified.annotations.destructiveHint).toBe(true)
  })
})
