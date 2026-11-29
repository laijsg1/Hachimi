import { z } from 'zod'
import type { AmbientRows } from './broker-projection.ts'

type Fields = Readonly<Partial<Record<keyof AmbientRows[number], string>>>
const packet = z.record(z.string(), z.unknown())
const pageToken = z.string().regex(/^[A-Za-z0-9_+=./-]{1,1024}$/u)
const rows = z.array(z.unknown()).max(20)
export const inboxSentScope = 'gmail_inbox_sent_v2'
export const starredSentScope = 'gmail_starred_sent_v1'
export const starredSentHint = 'Gmail 仅增量读取已加星标的已发送邮件正文与主题。'

const gmailPacket = z.object({ messages: rows, nextPageToken: z.union([pageToken, z.literal('')]).nullish() })
const slackPacket = z.object({ messages: z.object({
  matches: rows, paging: z.object({ page: z.int().positive(), pages: z.int().nonnegative() }),
}) })
const drivePacket = z.object({ files: rows, nextPageToken: z.union([pageToken, z.literal('')]).nullish() })
export const ambientCursor = z.object({
  after: z.int().nonnegative().optional(), until: z.int().positive().optional(),
  token: pageToken.optional(),
})
type Cursor = z.infer<typeof ambientCursor>
export type ReadWindow = Required<Pick<Cursor, 'after' | 'until'>> & Pick<Cursor, 'token'>
type ProviderPage = { rows: unknown[]; next?: string }
type Adapter = {
  tool: string; scope: string; hint: string; fields: Fields
  documentTool?: string; conversationTool?: string
  args: (window: ReadWindow, scope: string) => object
  parse: (input: unknown, scope: string) => ProviderPage
  timestamp: (value: string) => number
}

const instant = (ms: number) => new Date(ms).toISOString()
const day = (ms: number) => instant(ms).slice(0, 10)
const dateValue = (value: string) => /^\d{10,13}$/u.test(value)
  ? Number(value) * (value.length === 10 ? 1000 : 1) : Date.parse(value)

const gmail: Adapter = {
  tool: 'GMAIL_FETCH_EMAILS', scope: inboxSentScope, hint: 'Gmail 已发送邮件和收件箱（排除推广和社交分类），增量读取正文与主题。',
  fields: { id: 'messageId', threadId: 'threadId', from: 'sender', to: 'to', subject: 'subject',
    updatedAt: 'messageTimestamp', snippet: 'preview', bodyText: 'messageText' },
  args: ({ after, until, token }, scope) => ({
    user_id: 'me', query: (scope === starredSentScope ? 'in:sent is:starred' : '(in:inbox -category:promotions -category:social OR in:sent)')
      + ' after:' + Math.max(0, Math.floor(after / 1000) - 1) + ' before:' + Math.ceil(until / 1000),
    max_results: 20, verbose: true, include_payload: true, ...(token && { page_token: token }),
  }),
  parse: (input, scope) => {
    const { messages, nextPageToken } = gmailPacket.parse(input)
    return { rows: messages.map((value) => {
      const row = packet.safeParse(value).data
      if (!row) return
      const labels = row.labelIds
      if (scope === starredSentScope && (!Array.isArray(labels) || !labels.includes('SENT') || !labels.includes('STARRED'))) return
      if (Array.isArray(labels) && !labels.includes('SENT') && (!labels.includes('INBOX')
        || labels.includes('CATEGORY_PROMOTIONS') || labels.includes('CATEGORY_SOCIAL'))) return
      return {
        messageId: row.messageId ?? row.id, threadId: row.threadId, sender: row.sender ?? row.from, to: row.to,
        subject: row.subject, messageTimestamp: row.messageTimestamp ?? row.internalDate ?? row.updatedAt,
        preview: row.preview ?? row.snippet, messageText: row.messageText ?? row.bodyText,
      }
    }), next: nextPageToken || undefined }
  },
  timestamp: dateValue,
}

const slack: Adapter = {
  tool: 'SLACK_SEARCH_MESSAGES', scope: 'slack_participating_v2', hint: 'Slack 增量读取本人参与的频道和私信中的近期消息。',
  conversationTool: 'SLACK_RETRIEVE_CONVERSATION_INFORMATION',
  fields: { id: 'id', threadId: 'thread_ts', from: 'user', updatedAt: 'ts', bodyText: 'text' },
  args: ({ after, until, token }) => ({
    query: 'after:' + day(Math.max(0, after - 86_400_000)) + ' before:' + day(until + 86_400_000),
    count: 20, sort: 'timestamp', sort_dir: 'asc', page: token && /^\d{1,6}$/u.test(token) ? Number(token) : 1,
  }),
  parse: (input) => {
    const value = packet.parse(input)
    const { messages } = slackPacket.parse(value.data ?? value)
    return { rows: messages.matches, next: messages.paging.page < messages.paging.pages ? String(messages.paging.page + 1) : undefined }
  },
  timestamp: (value) => /^\d{10}\.\d{1,6}$/u.test(value) ? Math.floor(Number(value) * 1000) : NaN,
}

const drive: Adapter = {
  tool: 'GOOGLEDRIVE_FIND_FILE', scope: 'drive_recent_docs_v2',
  documentTool: 'GOOGLEDRIVE_GET_DOCUMENT',
  hint: 'Google Drive 增量读取有权限访问且近期更改的 Google 文档正文。',
  fields: { id: 'id', subject: 'name', updatedAt: 'modifiedTime', bodyText: 'bodyText', snippet: 'description' },
  args: ({ after, until, token }) => ({
    q: "trashed = false and mimeType = 'application/vnd.google-apps.document' and modifiedTime >= '" + instant(after)
      + "' and modifiedTime < '" + instant(until) + "'",
    page_size: 5, fields: 'nextPageToken,files(id,name,description,modifiedTime,mimeType)',
    ...(token && { page_token: token }),
  }),
  parse: (input) => {
    const { files, nextPageToken } = drivePacket.parse(input)
    return { rows: files.filter((value) => {
      const file = packet.safeParse(value).data
      return file?.mimeType === 'application/vnd.google-apps.document'
    }), next: nextPageToken || undefined }
  },
  timestamp: dateValue,
}

const adapters = new Map<string, Adapter>([['gmail', gmail], ['slack', slack], ['googledrive', drive]])
export const ambientAdapter = (toolkit: string) => adapters.get(toolkit)
export const isAmbientListTool = (name: string) => [...adapters.values()].some(({ tool }) => name === tool)
export const isAmbientReadTool = (name: string) => [...adapters.values()].some(({ tool, documentTool, conversationTool }) =>
  name === tool || name === documentTool || name === conversationTool)

export function documentPlainText(input: unknown) {
  const packetShape = z.object({ body: z.object({ content: rowsOfContent }).optional() }).passthrough()
  const root = packet.parse(input)
  const document = packetShape.parse(root.document ?? root)
  return document.body ? documentText(document.body.content, 0) : ''
}

const rowsOfContent = z.array(z.unknown()).max(4096)

function documentText(content: unknown[], depth: number): string {
  if (depth > 8) return ''
  let text = ''
  for (const item of content) {
    const entry = packet.safeParse(item).data
    if (!entry) continue
    const paragraph = z.object({ elements: rowsOfContent }).safeParse(entry.paragraph).data
    const run = z.object({ content: z.string() }).safeParse(entry.textRun).data?.content
    const table = z.object({ tableRows: rowsOfContent }).safeParse(entry.table).data
    const cells = rowsOfContent.safeParse(entry.tableCells).data
    const nested = rowsOfContent.safeParse(entry.content).data
    const children = paragraph?.elements ?? table?.tableRows ?? cells ?? nested
    text += run ?? (children ? documentText(children, depth + 1) : '')
    if (text.length >= 65_536) return text
  }
  return text
}
