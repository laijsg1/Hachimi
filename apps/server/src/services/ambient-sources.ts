import { ambientExtraAdapters } from './ambient-sources-extra.ts'
import { dateValue, instant, nextToken, packet, providerRows, sourceArgs, string, toolArg } from './ambient-source-types.ts'
import type { AmbientRecord, ReadWindow, SourceAdapter } from './ambient-source-types.ts'

export { ambientCursor } from './ambient-source-types.ts'
export type { ReadWindow } from './ambient-source-types.ts'

export const inboxSentScope = 'gmail_inbox_sent_v3'
export const starredSentScope = 'gmail_starred_sent_v1'
export const starredSentHint = 'Gmail 仅读取已加星标的已发送邮件。'
const oldInbox = 'gmail_inbox_sent_v2'
export const oldDrive = 'drive_recent_docs_v2'
export const driveV3Scope = 'drive_recent_files_v3'
export const driveV4Scope = 'drive_recent_files_v4'
export const docsMime = 'application/vnd.google-apps.document'
const slidesMime = 'application/vnd.google-apps.presentation'
export const sheetsMime = 'application/vnd.google-apps.spreadsheet'
export const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
export const pptxMime = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
export const xlsxMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const dayMs = 86_400_000

export function gmailRecord(input: unknown, scope: string): AmbientRecord[] {
  const row = packet(input)
  const labels = Array.isArray(row.labelIds) ? row.labelIds : []
  const sent = labels.includes('SENT')
  const inbox = labels.includes('INBOX')
  if ((!sent && !inbox) || labels.includes('SPAM') || labels.includes('TRASH')) return []
  if (scope === starredSentScope && (!sent || !labels.includes('STARRED'))) return []
  const isPromoOrSocial = !sent && !labels.includes('STARRED')
    && (labels.includes('CATEGORY_PROMOTIONS') || labels.includes('CATEGORY_SOCIAL'))
  if (scope === oldInbox && !sent && (labels.includes('CATEGORY_PROMOTIONS') || labels.includes('CATEGORY_SOCIAL'))) return []
  const id = string(row.messageId ?? row.id)
  const sender = string(row.sender ?? row.from)
  const direction = sent && !inbox ? 'outbound' : 'inbound'
  return id ? [{ id, group: string(row.threadId), subject: string(row.subject), recordedAt: dateValue(row.messageTimestamp ?? row.internalDate ?? row.updatedAt),
    snippet: string(row.preview) ?? string(packet(row.preview).body) ?? string(row.snippet),
    bodyText: string(row.messageText ?? row.bodyText),
    direction,
    ...(sender && { sender }),
    ...(isPromoOrSocial && { radarHidden: true }),
  }] : []
}

function gmailQuery(scope: string, historical = false) {
  if (scope === starredSentScope) return 'in:sent is:starred'
  if (scope === oldInbox) return '(in:inbox -category:promotions -category:social OR in:sent)'
  if (historical) return '((in:inbox (-category:promotions -category:social OR is:starred)) OR in:sent) -in:spam -in:trash'
  return '(in:inbox OR in:sent) -in:spam -in:trash'
}

const gmail: SourceAdapter = {
  displayName: 'Gmail', listTools: ['GMAIL_FETCH_EMAILS'], scope: inboxSentScope,
  liveIntervalMs: 900_000,
  hint: 'Gmail 收件箱和已发送邮件，排除垃圾邮件和已删除邮件。',
  compatScopes: { [oldInbox]: 'Gmail 收件箱和已发送邮件，排除推广和社交分类。' },
  optionalDetailTools: ['GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID'],
  args: ({ after, until, token, historical }, scope, properties) => sourceArgs(properties, [
    [['user_id', 'userId'], 'me'], [['query', 'q'], gmailQuery(scope, historical) + ' after:' + Math.max(0, Math.floor(after / 1000) - 1)
      + ' before:' + Math.ceil(until / 1000)], [['max_results', 'maxResults'], 40],
    [['verbose'], false], [['include_payload', 'includePayload'], false], [['page_token', 'pageToken'], token],
  ]),
  parse(input, _window, scope) {
    const { messages, nextPageToken } = packet(input)
    return { records: providerRows(messages).flatMap((value) => gmailRecord(value, scope)), next: nextToken(nextPageToken) }
  },
}

const slack: SourceAdapter = {
  displayName: 'Slack', listTools: ['SLACK_SEARCH_MESSAGES'], scope: 'slack_participating_v2',
  liveIntervalMs: 900_000,
  hint: 'Slack 本人参与的频道和私信中的近期消息。', requiredWitness: 'SLACK_RETRIEVE_CONVERSATION_INFORMATION',
  args: ({ after, until, token }, _scope, properties) => sourceArgs(properties, [
    [['query'], 'after:' + instant(Math.max(0, after - dayMs)).slice(0, 10) + ' before:' + instant(until + dayMs).slice(0, 10)],
    [['count'], 40], [['sort'], 'timestamp'], [['sort_dir'], 'asc'], [['page'], token && /^\d{1,6}$/u.test(token) ? Number(token) : 1],
  ]),
  parse(input) {
    const root = packet(input)
    const messages = packet(packet(root.data ?? root).messages)
    const paging = packet(messages.paging)
    const records = providerRows(messages.matches).flatMap((value): AmbientRecord[] => {
      const row = packet(value)
      const channel = packet(row.channel)
      const id = string(channel.id)
      const ts = string(row.ts)
      if (!id || !/^[CDG][A-Z0-9]{2,63}$/u.test(id) || !ts || !/^\d{10}\.\d{1,6}$/u.test(ts)) return []
      const detail = channel.is_im === true || channel.is_mpim === true || channel.is_member === true || (id.startsWith('D') && row.type === 'im')
      const sender = string(row.username) ?? string(row.user)
      return [{ id: id + ':' + ts, group: id + ':' + (string(row.thread_ts) ?? ts), context: detail ? '' : id,
        recordedAt: Math.floor(Number(ts) * 1000), snippet: string(row.text),
        ...(sender && { sender }) }]
    })
    const next = typeof paging.page === 'number' && typeof paging.pages === 'number' && paging.page < paging.pages
      ? nextToken(String(paging.page + 1)) : undefined
    return { records, next }
  },
}

export function normalizeMime(mime: unknown) {
  const value = string(mime)?.split(';', 1)[0]?.trim().toLowerCase()
  return value || undefined
}

const driveTextMimes = new Set(['text/plain', 'text/markdown', 'text/x-markdown', 'application/octet-stream'])
const driveV3QueryMimes = [docsMime, slidesMime, 'application/pdf', 'text/markdown', 'text/x-markdown', 'text/plain', 'application/octet-stream']
const driveV4QueryMimes = [...driveV3QueryMimes, sheetsMime, docxMime, pptxMime, xlsxMime]

function driveFormat(mime: unknown, name: string, scope: string) {
  const normalized = normalizeMime(mime)
  if (normalized === docsMime) return 'docs'
  if (scope === oldDrive) return
  if (normalized === slidesMime) return 'slides'
  if (normalized === 'application/pdf') return 'pdf'
  if (/\.(md|txt)$/iu.test(name) && normalized && driveTextMimes.has(normalized)) return 'text'
  if (scope === driveV3Scope) return
  if (normalized === sheetsMime) return 'sheets'
  if (normalized === docxMime || (/\.docx$/iu.test(name) && normalized === 'application/octet-stream')) return 'docx'
  if (normalized === pptxMime || (/\.pptx$/iu.test(name) && normalized === 'application/octet-stream')) return 'pptx'
  if (normalized === xlsxMime || (/\.xlsx$/iu.test(name) && normalized === 'application/octet-stream')) return 'xlsx'
}

const drive: SourceAdapter = {
  displayName: 'Google Drive', listTools: ['GOOGLEDRIVE_FIND_FILE'], scope: driveV4Scope,
  hint: 'Google Drive 近期更改的文档、演示、表格、Office 文件（.docx/.pptx/.xlsx）、Markdown、文本与 PDF，PDF 仅读元数据。',
  compatScopes: {
    [oldDrive]: 'Google Drive 仅读近期更改的 Google 文档。',
    [driveV3Scope]: 'Google Drive 近期更改的文档、演示、Markdown、文本与 PDF，PDF 仅读元数据。',
  },
  optionalDetailTools: ['GOOGLEDRIVE_GET_DOCUMENT', 'GOOGLEDRIVE_DOWNLOAD_FILE'],
  prefetchDetail: true,
  args: ({ after, until, token }, scope, properties) => {
    const format = scope === oldDrive
      ? "mimeType = '" + docsMime + "'"
      : '(' + (scope === driveV3Scope ? driveV3QueryMimes : driveV4QueryMimes).map((mime) => "mimeType = '" + mime + "'").join(' or ') + ')'
    return sourceArgs(properties, [
      [['q', 'query'], "trashed = false and " + format + " and modifiedTime >= '" + instant(after) + "' and modifiedTime < '" + instant(until) + "'"],
      [['order_by', 'orderBy'], 'modifiedTime desc'],
      [['page_size', 'pageSize'], 25], [['fields'], 'nextPageToken,incompleteSearch,files(id,name,description,modifiedTime,starred,viewedByMeTime,mimeType,trashed,owners(me),lastModifyingUser(me,displayName))'],
      [['page_token', 'pageToken'], token],
    ])
  },
  parse(input, window, scope) {
    const { files, nextPageToken, incompleteSearch } = packet(input)
    return {
      records: providerRows(files).flatMap((value): AmbientRecord[] => {
        const row = packet(value)
        const subject = string(row.name) ?? ''
        const id = string(row.id)
        const format = driveFormat(row.mimeType, subject, scope)
        const modifier = packet(row.lastModifyingUser)
        const direction = modifier.me === true ? 'outbound' : typeof modifier.me === 'boolean' ? 'inbound' : undefined
        const sender = direction === 'outbound' ? undefined : string(modifier.displayName)
        const starred = row.starred === true
        const viewedAt = dateValue(row.viewedByMeTime)
        const viewedRecently = Number.isFinite(viewedAt) && viewedAt >= window.after
        const modifiedByMe = modifier.me === true
        return id && format && row.trashed !== true ? [{
          id, subject, format, recordedAt: dateValue(row.modifiedTime), snippet: string(row.description),
          ...(direction && { direction }), ...(sender && { sender }),
          ...(starred && { starred }), ...(viewedRecently && { viewedRecently }), ...(modifiedByMe && { modifiedByMe }),
        }] : []
      }),
      next: nextToken(nextPageToken),
      limited: incompleteSearch === true,
    }
  },
}

const outlookFolders = ['inbox', 'sentitems'] as const
const outlookFolderFields = ['folder_id', 'mail_folder_id', 'folder', 'folderId', 'mailFolderId', 'mail_folder'] as const
const outlookTokenFields = ['$skiptoken', 'skiptoken', 'skip_token', 'skipToken', 'page_token'] as const
const outlookSkipFields = ['$skip', 'skip'] as const
const outlookFields = ['id', 'subject', 'bodyPreview', 'conversationId', 'lastModifiedDateTime', 'receivedDateTime', 'parentFolderId', 'from']

function outlookCursor(token?: string) {
  const [folder, kind, value] = token?.split(':') ?? []
  return { folder: folder === 'sentitems' ? 'sentitems' : 'inbox', skip: kind === 'skip' ? Number(value) : undefined,
    token: kind === 'token' && value ? decodeURIComponent(value) : undefined }
}

function outlookNext(link: unknown, folder: string) {
  if (typeof link !== 'string' || link.length > 4096) return
  const query = new URLSearchParams(link.includes('?') ? link.slice(link.indexOf('?') + 1) : '')
  const token = query.get('$skiptoken')
  if (token && token.length <= 1024) return nextToken(folder + ':token:' + encodeURIComponent(token))
  const skip = query.get('$skip')
  if (skip && /^\d{1,8}$/u.test(skip)) return folder + ':skip:' + skip
}

const outlook: SourceAdapter = {
  displayName: 'Outlook', listTools: ['OUTLOOK_OUTLOOK_LIST_MESSAGES', 'OUTLOOK_LIST_MESSAGES', 'OUTLOOK_LIST_MAIL_FOLDER_MESSAGES'],
  scope: 'outlook_inbox_sent_v3', hint: 'Outlook 收件箱和已发送邮件，排除已删除邮件。',
  liveIntervalMs: 900_000,
  optionalDetailTools: ['OUTLOOK_OUTLOOK_GET_MESSAGE', 'OUTLOOK_GET_MAIL_FOLDER_MESSAGE', 'OUTLOOK_GET_USER_CHILD_FOLDER_MESSAGE', 'OUTLOOK_GET_MESSAGE'],
  supports: (properties) => Boolean(toolArg(properties, outlookFolderFields)),
  args(window, _scope, properties) {
    const cursor = outlookCursor(window.token)
    if (cursor.token && !toolArg(properties, outlookTokenFields) || cursor.skip !== undefined && !toolArg(properties, outlookSkipFields)) {
      throw new Error('ambient_source_limited')
    }
    const field = toolArg(properties, ['select', '$select'])
    const select = field && packet(properties[field]).type === 'array' ? outlookFields : outlookFields.join(',')
    return sourceArgs(properties, [
      [outlookFolderFields, cursor.folder], [['top', '$top', 'page_size', 'limit'], 40],
      [['select', '$select'], select],
      [['filter', '$filter'], 'lastModifiedDateTime ge ' + instant(window.after) + ' and lastModifiedDateTime lt ' + instant(window.until)],
      [outlookTokenFields, cursor.token], [outlookSkipFields, cursor.skip],
    ])
  },
  parse(input, window) {
    const { folder } = outlookCursor(window.token)
    const root = packet(input)
    const records = providerRows(root.value ?? root.messages).flatMap((raw): AmbientRecord[] => {
      const row = packet(raw)
      const id = string(row.id)
      const parent = string(row.parentFolderId)?.toLowerCase()
      const folderName = string(row.folder ?? row.folderName)?.toLowerCase()
      if (!id || parent === 'deleteditems' || (folderName && folderName !== folder)) return []
      const fromEmail = packet(packet(row.from).emailAddress)
      const sender = string(fromEmail.address) ?? string(fromEmail.name) ?? string(row.sender) ?? string(row.from)
      const direction = folder === 'sentitems' ? 'outbound' : 'inbound'
      const receivedAt = dateValue(row.receivedDateTime)
      return [{ id, context: folder, group: string(row.conversationId), subject: string(row.subject), snippet: string(row.bodyPreview),
        recordedAt: dateValue(row.lastModifiedDateTime ?? row.receivedDateTime),
        ...(Number.isFinite(receivedAt) && { receivedAt }),
        direction, ...(sender && { sender }) }]
    })
    const link = root['@odata.nextLink']
    const next = outlookNext(link, folder)
    return { records, next: next ?? (folder === outlookFolders[0] ? outlookFolders[1] : undefined), limited: Boolean(link && !next) }
  },
}

export const chatAmbientDisplayName = '对话记录'
const adapters = new Map<string, SourceAdapter>([['gmail', gmail], ['slack', slack], ['googledrive', drive], ['outlook', outlook], ...ambientExtraAdapters])
export const ambientAdapter = (toolkit: string) => adapters.get(toolkit)
export const ambientAdapterByTool = (slug: string) => [...adapters.values()].find(({ listTools }) => listTools.includes(slug))
export const ambientSourceName = (slug: string) => [...adapters.values()].find(({ listTools }) => listTools.some((tool) => tool === slug))?.displayName
export const ambientGrantLabel = (grant: { connectorKind: string; label?: string; tools: Record<string, string> | readonly string[] }) => {
  if (grant.connectorKind === 'chat') return chatAmbientDisplayName
  const toolNames = Array.isArray(grant.tools) ? grant.tools : Object.keys(grant.tools)
  return toolNames.map(ambientSourceName).find(Boolean) ?? grant.label ?? '数据源'
}
export const isAmbientListTool = (name: string) => [...adapters.values()].some(({ listTools }) => listTools.includes(name))
